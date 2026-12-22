import { randomUUID } from 'node:crypto';
import type { OpenWebUIConfig } from '../config.js';
import { isTimeout, readCapped, UpstreamError, type Fetch } from '../radar/upstream.js';
import { SIGNATURE_ARG, signAction } from './poaSignature.js';

/**
 * POA through Open WebUI. POA's agent lives in TLE's Open WebUI (model `delulu-poa`) with its tool
 * (`delulu_poa`), which calls POA's Requester API. FlightDeck never calls POA itself and holds no POA token:
 * it asks the agent, in a short Open WebUI chat, to run one named tool with exact arguments.
 *
 * Open WebUI runs a model's tools only inside a chat (a plain /api/chat/completions call hands the tool call
 * back instead of running it), so each action:
 *   1. opens a chat, 2. asks for the completion in that chat, 3. waits until the answer is done,
 *   4. reads the tool's own result from the stored message (`output`: function_call + function_call_output),
 *   5. deletes the chat.
 * The model's prose is never used: only the tool's exact result, and only if the model called exactly that tool
 * with exactly the arguments FlightDeck asked for. Anything else is refused, so a model slip can never answer a
 * question for someone or touch another request.
 */

export type ToolName = 'submit_request' | 'request_overview' | 'answer_question' | 'decide' | 'cancel_request';

export interface PoaAgentSettings {
  /** The Open WebUI model of POA's agent. */
  model: string;
  /** Its tool's id in Open WebUI. */
  toolId: string;
  /** Shared with the tool (valve flightdeck_secret): every action is signed with it. */
  secret: string;
}

export interface PoaAgent {
  run(tool: ToolName, args: Readonly<Record<string, string>>): Promise<unknown>;
}

/** POA (through the tool) said no: its status and message, for the person. */
/** The model ran no POA function at all: nothing reached POA, so asking again is safe, even for a write. */
export class NotRun extends UpstreamError {
  override name = 'NotRun';
}

export class PoaRefused extends Error {
  override name = 'PoaRefused';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const WRITE_TIMEOUT_MS = 290_000;
const READ_TIMEOUT_MS = 150_000;
const STEP_MS = 1_500;
/** One read of the chat while the tool runs; a slower one is retried until the action's deadline. */
const READ_CHAT_MS = 45_000;
const MAX_CHAT_BYTES = 4_000_000;
const SESSION = 'flightdeck-server';

const TIMEOUT_OF: Readonly<Record<ToolName, number>> = {
  submit_request: WRITE_TIMEOUT_MS,
  request_overview: READ_TIMEOUT_MS,
  answer_question: WRITE_TIMEOUT_MS,
  decide: WRITE_TIMEOUT_MS,
  cancel_request: READ_TIMEOUT_MS,
};

interface OutputItem {
  type?: string;
  name?: string;
  call_id?: string;
  tool_id?: string;
  arguments?: unknown;
  output?: unknown;
  status?: string;
}

interface StoredMessage {
  done?: boolean;
  error?: unknown;
  content?: unknown;
  output?: OutputItem[];
}

const parse = (s: string | null): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/** The one instruction FlightDeck ever sends: run this tool with these arguments, nothing else. */
export function instructionFor(tool: ToolName, args: Readonly<Record<string, string>>): string {
  return [
    'FlightDeck (TLE’s delivery app) is calling you from its server on behalf of a signed-in person.',
    `Call the tool function \`${tool}\` exactly once, with exactly these arguments (JSON):`,
    JSON.stringify(args),
    'Do not call any other POA function. Do not change, add or drop any argument. Do not ask questions.',
    `The person already decided; the request text is final. Only after \`${tool}\` itself has returned, reply with the single word: done.`,
  ].join('\n');
}

/** The text of a tool result: Open WebUI stores it as [{type: 'input_text', text}] or as plain text. */
export function resultText(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const texts = output.map((p) => (typeof p === 'object' && p !== null ? (p as { text?: unknown }).text : undefined));
    if (texts.every((t): t is string => typeof t === 'string')) return texts.join('');
  }
  return undefined;
}

const sameArgs = (asked: Readonly<Record<string, string>>, raw: unknown): boolean => {
  const got = typeof raw === 'string' ? parse(raw) : raw;
  if (typeof got !== 'object' || got === null) return false;
  const g = got as Record<string, unknown>;
  // every argument FlightDeck asked for, unchanged; no extra non-empty ones
  return Object.entries(asked).every(([k, v]) => (g[k] ?? '') === v)
    && Object.entries(g).every(([k, v]) => k in asked || v === '' || v === null || v === undefined);
};

/**
 * The tool's result from a finished message, or why it cannot be trusted. Hidden helper calls Open WebUI makes
 * by itself (eg list_available_skills) are ignored; any other call to POA's tool is refused.
 */
export function toolResultOf(message: StoredMessage, tool: ToolName, args: Readonly<Record<string, string>>, toolId: string): unknown {
  const items = Array.isArray(message.output) ? message.output : [];
  const calls = items.filter((i) => i.type === 'function_call' && (i.tool_id === toolId || i.name === tool));
  const ours = calls.filter((c) => c.name === tool);
  if (calls.length !== 1 || ours.length !== 1) {
    if (calls.length === 0) throw new NotRun('openwebui', 'POA’s agent in Open WebUI did not run its tool. Try again.');
    throw new UpstreamError('openwebui', 'POA’s agent in Open WebUI did more than FlightDeck asked, so its answer was not used. Try again.');
  }
  const call = ours[0]!;
  if (!sameArgs(args, call.arguments)) {
    throw new UpstreamError('openwebui', 'POA’s agent in Open WebUI changed what FlightDeck asked, so its answer was not used. Try again.');
  }
  const out = items.find((i) => i.type === 'function_call_output' && i.call_id === call.call_id);
  const text = out ? resultText(out.output) : undefined;
  if (text === undefined) throw new UpstreamError('openwebui', 'POA’s tool ran in Open WebUI but gave no result. Try again.');
  const data = parse(text);
  if (data === null) throw new UpstreamError('openwebui', 'POA’s tool gave a result FlightDeck could not read.');
  // The tool reports a failure as {"error": "<text>", "detail"?}. POA's own results can carry an empty `error` field
  // (a request's view has "error": null), which is not a failure.
  const failure = typeof data === 'object' && !Array.isArray(data) ? (data as { error?: unknown }).error : undefined;
  if (typeof failure === 'string' && failure.trim()) {
    const e = data as { error?: unknown; detail?: unknown };
    const status = /\b(\d{3})\b/.exec(String(e.error))?.[1];
    const detail = typeof e.detail === 'string' ? e.detail : e.detail !== undefined ? JSON.stringify(e.detail) : '';
    throw new PoaRefused(status ? Number(status) : 502, [String(e.error), detail].filter(Boolean).join(': ').slice(0, 600));
  }
  return data;
}

export function createPoaAgent(
  cfg: OpenWebUIConfig,
  settings: PoaAgentSettings,
  fetchImpl: Fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): PoaAgent {
  const auth = { Authorization: `Bearer ${cfg.key}` };

  async function call(path: string, init: RequestInit, timeoutMs = 30_000): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${cfg.base}${path}`, {
        ...init,
        headers: { ...auth, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new UpstreamError('openwebui', isTimeout(e) ? 'Open WebUI took too long to answer.' : 'Open WebUI could not be reached.');
    }
    const body = parse(await readCapped(res, MAX_CHAT_BYTES));
    if (res.status === 401 || res.status === 403) throw new UpstreamError('openwebui', 'Open WebUI refused FlightDeck’s key. Check OPENWEBUI_API_KEY on the server.', res.status);
    if (!res.ok) throw new UpstreamError('openwebui', `Open WebUI answered with an error (HTTP ${res.status}).`, res.status);
    return body;
  }

  const MAX_TRIES = 2;

  return {
    async run(tool, args) {
      for (let attempt = 1; ; attempt += 1) {
        // signed for exactly this tool and these arguments: the tool refuses any other call from FlightDeck's account
        const signed = { ...args, [SIGNATURE_ARG]: signAction(settings.secret, tool, args, Math.floor(now() / 1000)) };
        try {
          return await runOnce(tool, signed);
        } catch (e) {
          if (!(e instanceof NotRun) || attempt >= MAX_TRIES) throw e;
        }
      }
    },
  };

  async function runOnce(tool: ToolName, args: Readonly<Record<string, string>>): Promise<unknown> {
    {
      const prompt = instructionFor(tool, args);
      const userId = randomUUID();
      const replyId = randomUUID();
      const at = Math.floor(now() / 1000);
      const user = { id: userId, parentId: null, childrenIds: [replyId], role: 'user', content: prompt, timestamp: at, models: [settings.model] };
      const reply = { id: replyId, parentId: userId, childrenIds: [], role: 'assistant', content: '', model: settings.model, timestamp: at };
      const created = await call('/api/v1/chats/new', {
        method: 'POST',
        body: JSON.stringify({
          chat: { title: `FlightDeck · ${tool}`, models: [settings.model], messages: [user, reply], history: { messages: { [userId]: user, [replyId]: reply }, currentId: replyId } },
        }),
      });
      const chatId = (created as { id?: unknown } | null)?.id;
      if (typeof chatId !== 'string') throw new UpstreamError('openwebui', 'Open WebUI did not open a chat for POA’s agent.');
      try {
        // Open WebUI may hold this call open while the tool runs (a big request takes POA a while). The stored chat is
        // the source of truth, so a slow answer here is not a failure: keep reading the chat until the deadline.
        const started = call('/api/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: settings.model,
            stream: true,
            chat_id: chatId,
            id: replyId,
            session_id: SESSION,
            tool_ids: [settings.toolId],
            params: { function_calling: 'native' },
            background_tasks: {},
            messages: [{ role: 'user', content: prompt }],
          }),
        }, TIMEOUT_OF[tool]).then(() => undefined, (e: unknown) => e);
        const early = await Promise.race([started, sleep(STEP_MS).then(() => 'waiting' as const)]);
        if (early instanceof UpstreamError && early.status !== undefined) throw early;
        const deadline = now() + TIMEOUT_OF[tool];
        for (;;) {
          await sleep(STEP_MS);
          // While the tool runs, Open WebUI can be slow to answer this read: that is "still working", not a failure.
          const chat = await call(`/api/v1/chats/${encodeURIComponent(chatId)}`, { method: 'GET' }, READ_CHAT_MS).catch((e: unknown) => {
            if (e instanceof UpstreamError && e.status === undefined && now() <= deadline) return null;
            throw e;
          });
          const message = (chat as { chat?: { history?: { messages?: Record<string, StoredMessage> } } } | null)?.chat?.history?.messages?.[replyId];
          if (message?.error) throw new UpstreamError('openwebui', 'POA’s agent in Open WebUI hit an error. Try again.');
          if (message?.done) return toolResultOf(message, tool, args, settings.toolId);
          if (now() > deadline) throw new UpstreamError('openwebui', 'POA’s agent in Open WebUI took too long. The request may still have moved on: reload in a minute.');
        }
      } finally {
        await call(`/api/v1/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' }).catch(() => undefined);
      }
    }
  }
}
