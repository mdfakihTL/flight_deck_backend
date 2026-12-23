import { UpstreamError } from '../../radar/upstream.js';
import type { ChatMessage, OpenWebUIClient, ToolCall, Turn } from '../../radar/openWebUI.js';
import { MAX_USES, type Toolbox } from './toolbox.js';

/**
 * A chat in which the agent may use its tools before it answers. Everything that asks an agent stays as it was: it
 * sends one prompt and gets one answer, and what happened in between is in the toolbox's list.
 */

/** One look-up a turn, until all are used, and then the answer. An agent that still looks after that is stuck. */
export const MAX_TURNS = MAX_USES + 4;
/** An agent may ask for several things at once, but not for hundreds. */
export const MAX_AT_ONCE = 8;
const MAX_REFUSALS = 2;

const ENOUGH = 'No more look-ups in this job. Answer now with what you have, in the form the job asks for.';
const ABOVE = 'You asked exactly this before: the answer is above.';
const TOO_MANY = `At most ${MAX_AT_ONCE} look-ups at once. Read these first, then ask again for what you still need.`;

const said = (turn: Turn, results: readonly string[]): ChatMessage[] => [turn.message, ...turn.toolCalls.map((c, i): ChatMessage => ({ role: 'tool', tool_call_id: c.id, name: c.name, content: results[i] ?? '' }))];
const askedAs = (c: Pick<ToolCall, 'name' | 'arguments'>): string => `${c.name} ${c.arguments}`;

interface Conversation {
  prompt: string;
  messages: ChatMessage[];
  /** What was looked up in it: an answer is given once, so a repeated question costs nothing. */
  asked: ReadonlySet<string>;
}

/** `refuse`: what is wrong with an answer whatever the job is, in words the agent can act on. */
export function withTools(chat: OpenWebUIClient, box: Toolbox, refuse: (answer: string) => string | null = () => null): OpenWebUIClient {
  const { converse } = chat;
  if (!converse || box.specs.length === 0) return chat;
  /** The last conversation. A refused answer comes back as the same prompt with more at its end: what the tools said still holds. */
  let last: Conversation | null = null;
  /** Where a call failed. The same prompt again goes on from there. */
  let dropped: { prompt: string; at: Conversation } | null = null;

  const opening = (prompt: string): Conversation =>
    dropped?.prompt === prompt ? dropped.at : last && prompt.startsWith(last.prompt) && prompt.length > last.prompt.length
      ? { ...last, messages: [...last.messages, { role: 'user', content: prompt.slice(last.prompt.length).trim() }] }
      : { prompt, messages: [{ role: 'user', content: prompt }], asked: new Set() };

  async function lookUp(calls: readonly ToolCall[], before: ReadonlySet<string>): Promise<{ results: string[]; asked: ReadonlySet<string> }> {
    const asked = new Set(before);
    const results: string[] = [];
    for (const [n, c] of calls.entries()) {
      const known = asked.has(askedAs(c));
      if (n < MAX_AT_ONCE) asked.add(askedAs(c));
      results.push(n >= MAX_AT_ONCE ? TOO_MANY : known ? ABOVE : await box.call(c.name, c.arguments));
    }
    return { results, asked };
  }

  return {
    listModels: chat.listModels,
    converse,
    async chat(model, prompt, opts) {
      if (opts?.noTools) return chat.chat(model, prompt, opts);
      let now = opening(prompt);
      let refusals = 0;
      for (let turns = 1; turns <= MAX_TURNS; turns += 1) {
        const so = now;
        const turn = await converse(model, so.messages, { ...opts, tools: box.specs }).catch((e: unknown) => {
          dropped = { prompt, at: so };
          throw e;
        });
        if (turn.toolCalls.length === 0) {
          // The next try starts from what the tools said, without the answer that may be refused.
          last = now;
          if (!turn.content.trim()) throw new UpstreamError('openwebui', 'Open WebUI answered, but not with a chat reply.', 502);
          const no = refuse(turn.content);
          if (no === null) return turn.content;
          refusals += 1;
          if (refusals > MAX_REFUSALS) throw new UpstreamError('openwebui', `The agent’s answer could not be used: ${no}`, 502);
          now = { ...now, messages: [...now.messages, { role: 'user', content: `APP ERROR: ${no} Write the whole answer again.` }] };
          continue;
        }
        const { results, asked } = await lookUp(turn.toolCalls, now.asked);
        const end: ChatMessage[] = turns === MAX_TURNS - 1 ? [{ role: 'user', content: ENOUGH }] : [];
        now = { ...now, asked, messages: [...now.messages, ...said(turn, results), ...end] };
      }
      throw new UpstreamError('openwebui', 'The agent kept using its tools and gave no answer.', 502);
    },
  };
}
