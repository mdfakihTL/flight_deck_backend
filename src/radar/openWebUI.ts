import type { OpenWebUIConfig } from '../config.js';
import { isTimeout, readCapped, UpstreamError, type Fetch } from './upstream.js';

/**
 * TLE's Open WebUI, where the Radar agents run. The API key stays on the server; the app gets
 * only the agent's reply text, never anything else Open WebUI sends.
 */

export interface OpenWebUIClient {
  /** Ids of the models Open WebUI has. Cached for a minute. */
  listModels(): Promise<readonly string[]>;
  /** One question to one agent; its reply text. */
  chat(model: string, prompt: string, opts?: ChatOptions): Promise<string>;
  /** One turn of a longer talk, in which the agent may ask for a tool instead of answering. Absent where nothing uses tools. */
  converse?: (model: string, messages: readonly ChatMessage[], opts?: ConverseOptions) => Promise<Turn>;
}

/** A tool as the model is told about it. FlightDeck runs it, never Open WebUI. */
export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ToolCall {
  id: string;
  name: string;
  /** JSON, as the model wrote it. */
  arguments: string;
}
export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'tool'; tool_call_id: string; name: string; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: readonly unknown[] };
export interface Turn {
  content: string;
  toolCalls: ToolCall[];
  /** Goes back unchanged in the next turn: the model signs its own tool calls and refuses them without. */
  message: ChatMessage;
  /** What the model says this turn used, when it says so. */
  tokens?: number;
}

export interface ChatOptions {
  timeoutMs?: number;
  /** For long answers: the reply comes in pieces, so the gateway in front of Open WebUI, which drops a silent call after 60 seconds, keeps it open. */
  stream?: boolean;
  /** This answer needs no looking up: it is written from what the prompt holds. */
  noTools?: boolean;
  /** Think less before the first word. Streaming does not help while a model thinks: nothing is sent, and the gateway drops the call. */
  effort?: 'low';
}
export interface ConverseOptions extends ChatOptions {
  tools?: readonly ToolSpec[];
}

const CHAT_TIMEOUT_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;
const MODELS_TTL_MS = 60_000;
const MAX_REPLY_BYTES = 512_000;
/** Each streamed piece comes in its own envelope, and the last one carries the model's own long signature. */
const MAX_STREAM_BYTES = 6_000_000;

const parse = (s: string | null): unknown => {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
};

/**
 * Open WebUI says "Model not found" both when the agent is missing and when the AI model behind it is gone
 * (switched off, or no longer allowed for this key). It still lists the agent in the second case.
 */
class AgentNotFound extends UpstreamError {}

const NOT_FOUND = {
  agent: 'This agent is not in Open WebUI yet. Run npm run agents:sync on the server.',
  model: 'This agent is in Open WebUI, but the AI model it runs on is not available. Ask an Open WebUI admin to switch the model back on, or pick another in radarAgents.json and run npm run agents:sync.',
  unknown: 'Open WebUI could not find this agent or the AI model it runs on. Run npm run agents:check on the server.',
} as const;

function failure(status: number, body: unknown): UpstreamError {
  if (status === 401 || status === 403) return new UpstreamError('openwebui', 'Open WebUI refused FlightDeck’s key. Check OPENWEBUI_API_KEY on the server.', status);
  const detail = typeof body === 'object' && body !== null ? (body as { detail?: unknown }).detail : undefined;
  if (status === 404 || (typeof detail === 'string' && /not found/i.test(detail))) {
    return new AgentNotFound('openwebui', NOT_FOUND.unknown, status);
  }
  return new UpstreamError('openwebui', `Open WebUI answered with an error (HTTP ${status}).`, status);
}

interface RawCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}
interface Usage {
  total_tokens?: unknown;
}
interface RawMessage {
  content?: unknown;
  tool_calls?: RawCall[];
  usage?: Usage;
}
interface Piece {
  usage?: Usage | null;
  choices?: { delta?: RawMessage }[];
  error?: unknown;
}

/** A tool call can come in pieces: the same place in the list, more of its input each time. */
function joinCalls(pieces: readonly RawCall[]): RawCall[] {
  const calls = new Map<string, RawCall>();
  pieces.forEach((c, n) => {
    const key = c.index !== undefined ? `at ${c.index}` : (c.id ?? `piece ${n}`);
    const was = calls.get(key);
    // Two whole calls can carry the same place in the list: a new id starts a new call.
    const same = was !== undefined && (!c.id || c.id === was.id);
    if (was && same) calls.set(key, { ...was, ...c, id: was.id ?? c.id, function: { name: was.function?.name ?? c.function?.name, arguments: `${was.function?.arguments ?? ''}${c.function?.arguments ?? ''}` } });
    else calls.set(was ? `${key} ${n}` : key, c);
  });
  return [...calls.values()];
}

/** The whole message from a stream of `data: {…}` lines. Null when it broke off or carried an error. */
function streamedMessage(body: string): RawMessage | null {
  const lines = body.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  if (!lines.includes('[DONE]')) return null;
  const pieces = lines.filter((l) => l !== '[DONE]').map((l) => parse(l) as Piece | null);
  if (pieces.some((p) => p === null || (typeof p === 'object' && p.error))) return null;
  const deltas = pieces.map((p) => p?.choices?.[0]?.delta);
  const calls = joinCalls(deltas.flatMap((d) => d?.tool_calls ?? []));
  const usage = pieces.map((p) => p?.usage).filter((u) => u !== null && u !== undefined).at(-1);
  return { ...(usage ? { usage } : {}), content: deltas.map((d) => d?.content).filter((c): c is string => typeof c === 'string').join(''), ...(calls.length ? { tool_calls: calls } : {}) };
}

const wholeMessage = (body: unknown): RawMessage | undefined => {
  const b = body as { choices?: { message?: RawMessage }[]; usage?: Usage } | null;
  const m = b?.choices?.[0]?.message;
  return m && b?.usage ? { ...m, usage: b.usage } : m;
};
const tokensOf = (m: RawMessage | undefined): number | undefined => (typeof m?.usage?.total_tokens === 'number' && m.usage.total_tokens > 0 ? m.usage.total_tokens : undefined);

export function createOpenWebUIClient(cfg: OpenWebUIConfig, fetchImpl: Fetch = fetch, now: () => number = Date.now): OpenWebUIClient {
  const auth = { Authorization: `Bearer ${cfg.key}` };
  let cache: { at: number; ids: readonly string[] } | undefined;

  /** One call: its answer as JSON, or the text of a streamed one. */
  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<{ json: unknown } | { streamed: RawMessage }> {
    let res: Response;
    let text: string | null;
    try {
      res = await fetchImpl(`${cfg.base}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      const streaming = res.ok && (res.headers.get('content-type') ?? '').includes('text/event-stream');
      text = await readCapped(res, streaming ? MAX_STREAM_BYTES : MAX_REPLY_BYTES);
      if (streaming) {
        const streamed = text === null ? null : streamedMessage(text);
        if (streamed === null) throw new UpstreamError('openwebui', 'Open WebUI’s answer broke off before the end.', 502);
        return { streamed };
      }
    } catch (e) {
      if (e instanceof UpstreamError) throw e;
      throw new UpstreamError('openwebui', isTimeout(e) ? 'Open WebUI took too long to answer.' : 'Open WebUI could not be reached.');
    }
    const json = parse(text);
    if (!res.ok) throw failure(res.status, json);
    return { json };
  }

  async function fetchModels(): Promise<readonly string[]> {
    const got = await call('/api/models', { headers: auth }, MODELS_TIMEOUT_MS);
    const body = 'json' in got ? got.json : null;
    const data = typeof body === 'object' && body !== null ? (body as { data?: unknown }).data : undefined;
    const ids = Array.isArray(data) ? data.map((m) => (m as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === 'string') : [];
    cache = { at: now(), ids };
    return ids;
  }

  const listModels = async (): Promise<readonly string[]> => (cache && now() - cache.at < MODELS_TTL_MS ? cache.ids : fetchModels());

  /** Which of the two "not found" cases it is, from a fresh list: agents:sync may have run since the cached one. The general wording when the list does not answer either. */
  async function explainNotFound(agent: string, e: AgentNotFound): Promise<UpstreamError> {
    try {
      const listed = (await fetchModels()).includes(agent);
      return new UpstreamError('openwebui', listed ? NOT_FOUND.model : NOT_FOUND.agent, e.status);
    } catch {
      return e;
    }
  }

  async function converse(model: string, messages: readonly ChatMessage[], opts?: ConverseOptions): Promise<Turn> {
    const got = await call(
      '/api/chat/completions',
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, stream: opts?.stream ?? false, messages, ...(opts?.stream ? { stream_options: { include_usage: true } } : {}), ...(opts?.tools?.length ? { tools: opts.tools } : {}), ...(opts?.effort ? { reasoning_effort: opts.effort } : {}) }),
      },
      opts?.timeoutMs ?? CHAT_TIMEOUT_MS,
    ).catch(async (e: unknown) => {
      throw e instanceof AgentNotFound ? await explainNotFound(model, e) : e;
    });
    const m = 'streamed' in got ? got.streamed : wholeMessage(got.json);
    const content = typeof m?.content === 'string' ? m.content : '';
    const raw = (m?.tool_calls ?? []).map((c, n) => ({ ...c, id: c.id ?? `call_${n}` }));
    const toolCalls = raw.flatMap((c) => (c.function?.name ? [{ id: c.id, name: c.function.name, arguments: c.function.arguments ?? '' }] : []));
    // An empty answer now and then is the model stumbling: it may well work the next time.
    if (!content.trim() && toolCalls.length === 0) throw new UpstreamError('openwebui', 'Open WebUI answered, but not with a chat reply.', 502);
    const tokens = tokensOf(m);
    return { content, toolCalls, ...(tokens !== undefined ? { tokens } : {}), message: { role: 'assistant', content: content || null, ...(raw.length ? { tool_calls: raw } : {}) } };
  }

  return {
    listModels,
    converse,
    chat: async (model, prompt, opts) => {
      const { content } = await converse(model, [{ role: 'user', content: prompt }], opts);
      // It wanted to use a tool where none was offered: asked again, it answers.
      if (!content.trim()) throw new UpstreamError('openwebui', 'Open WebUI answered, but not with a chat reply.', 502);
      return content;
    },
  };
}
