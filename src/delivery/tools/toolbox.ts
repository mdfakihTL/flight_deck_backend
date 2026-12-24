import { z } from 'zod';
import type { ToolSpec } from '../../radar/openWebUI.js';
import type { AgentId } from '../deliveryRules.js';
import { AGENT_TOOLS, TOOLS, type ToolName } from './catalogue.js';

/**
 * One agent's tools for one job. It checks what the agent asks for, keeps count, never lets a failure end the job,
 * and writes down every use, so a person sees what each agent looked at.
 */

export interface ToolUse {
  tool: string;
  input: string;
  ok: boolean;
  chars: number;
  ms: number;
}

/** What a tool does with checked input. The text goes to the agent as it is. */
export type Runner = (input: Record<string, string>) => Promise<string>;
export type Runners = Partial<Record<ToolName, Runner>>;

export interface Toolbox {
  readonly specs: readonly ToolSpec[];
  readonly used: readonly ToolUse[];
  call: (name: string, args: string) => Promise<string>;
}

/** In one job. */
export const MAX_USES = 16;
export const MAX_ANSWER = 24_000;
const MAX_TEXT = 90_000;

const specOf = (name: ToolName): ToolSpec => {
  const { $schema: _, ...parameters } = z.toJSONSchema(TOOLS[name].input, { io: 'input' });
  return { type: 'function', function: { name, description: TOOLS[name].description, parameters } };
};

const parsed = (args: string): unknown => {
  try {
    return JSON.parse(args || '{}');
  } catch {
    return null;
  }
};

/** Only the tools this agent has and that have something behind them today. */
export function createToolbox(agent: AgentId, runners: Runners): Toolbox {
  const names = (AGENT_TOOLS[agent] ?? []).filter((n) => runners[n] !== undefined);
  const used: ToolUse[] = [];
  const answers = new Map<string, string>();
  let text = 0;

  /** What is wrong with asking for this, in words the agent can act on; null when nothing is. */
  const refusal = (name: string, input: z.ZodSafeParseResult<Record<string, unknown>> | null): string | null => {
    const tool = names.find((n) => n === name);
    if (!tool || !input) return `There is no tool called ${name.slice(0, 60)}. You have: ${names.join(', ')}.`;
    if (!input.success) return `That input is not right: ${input.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}.`;
    if (used.length >= MAX_USES || text >= MAX_TEXT) return 'You have used all your tool calls for this job. Answer now with what you have.';
    if (used.filter((u) => u.tool === tool).length >= TOOLS[tool].most) return `You have used ${tool} as often as one job may. Go on without it.`;
    return null;
  };

  return {
    specs: names.map(specOf),
    used,
    async call(name, args) {
      const tool = names.find((n) => n === name);
      const input = tool ? TOOLS[tool].input.safeParse(parsed(args)) : null;
      const no = refusal(name, input);
      if (no || !tool || !input?.success) return no ?? 'That cannot be done.';
      const data = input.data as Record<string, string>;
      const key = `${tool} ${JSON.stringify(data)}`;
      const before = answers.get(key);
      if (before !== undefined) return before;
      const began = Date.now();
      const note = (ok: boolean, chars: number): void => {
        text += chars;
        used.push({ tool, input: Object.values(data).join(' ').slice(0, 200), ok, chars, ms: Date.now() - began });
      };
      try {
        const full = (await runners[tool]?.(data)) ?? '';
        const answer = full.length > MAX_ANSWER ? `${full.slice(0, MAX_ANSWER)}\n[cut: it was longer]` : full || 'Nothing found.';
        answers.set(key, answer);
        note(true, answer.length);
        return answer;
      } catch (e) {
        const why = e instanceof Error && e.name === 'UpstreamError' ? e.message : 'It did not work.';
        note(false, 0);
        return `This tool failed: ${why} Go on without it, and say what you could not check.`;
      }
    },
  };
}
