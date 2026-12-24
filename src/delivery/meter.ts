import { UpstreamError } from '../radar/upstream.js';
import type { ChatMessage, OpenWebUIClient } from '../radar/openWebUI.js';
import { agentOfModel, type AgentId } from './deliveryRules.js';
import { tokensIn } from './money.js';

/** One agent's part in a job: what it was asked, what it answered, and what that used. */
export interface Call {
  agent: AgentId;
  prompt: string;
  reply: string;
  /** Answers it gave: more than one when the first was refused. */
  tries: number;
  tokens: number;
  ms: number;
}

export interface Meter {
  chat: OpenWebUIClient;
  /** By agent, in the order they were first called. */
  calls: () => readonly Call[];
}

const size = (messages: readonly ChatMessage[]): number => messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0) + ('tool_calls' in m && m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);

/**
 * Counts every call of a job, whichever agent it goes to. Each agent gets its own tools: `dress` puts them on the
 * first time the agent is called. Without the model's own count, tokens are worked out from the text.
 */
export function metered(chat: OpenWebUIClient, dress: (agent: AgentId, chat: OpenWebUIClient) => OpenWebUIClient): Meter {
  const calls = new Map<AgentId, Call>();
  const dressed = new Map<AgentId, OpenWebUIClient>();
  const note = (agent: AgentId, by: Partial<Omit<Call, 'agent'>>): void => {
    const was = calls.get(agent) ?? { agent, prompt: '', reply: '', tries: 0, tokens: 0, ms: 0 };
    calls.set(agent, { ...was, prompt: by.prompt ?? was.prompt, reply: by.reply ?? was.reply, tries: was.tries + (by.tries ?? 0), tokens: was.tokens + (by.tokens ?? 0), ms: was.ms + (by.ms ?? 0) });
  };
  const { converse } = chat;
  /** The real calls, with what each used. */
  const counted: OpenWebUIClient = {
    listModels: chat.listModels,
    chat: async (model, prompt, opts) => {
      const reply = await chat.chat(model, prompt, opts);
      note(agentOfModel(model), { tokens: tokensIn(prompt.length + reply.length) });
      return reply;
    },
    ...(converse ? { converse: async (model, messages, opts) => {
      const turn = await converse(model, messages, opts);
      note(agentOfModel(model), { tokens: turn.tokens ?? tokensIn(size(messages) + turn.content.length + JSON.stringify(turn.toolCalls).length) });
      return turn;
    } } : {}),
  };
  return {
    calls: () => [...calls.values()],
    chat: {
      listModels: chat.listModels,
      chat: async (model, prompt, opts) => {
        const agent = agentOfModel(model);
        const mine = dressed.get(agent) ?? dress(agent, counted);
        dressed.set(agent, mine);
        const began = Date.now();
        try {
          const reply = await mine.chat(model, prompt, opts);
          note(agent, { prompt, reply, tries: 1, ms: Date.now() - began });
          return reply;
        } catch (e) {
          note(agent, { prompt, ms: Date.now() - began, ...(e instanceof UpstreamError ? {} : { tries: 1 }) });
          throw e;
        }
      },
    },
  };
}
