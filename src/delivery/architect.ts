import { z } from 'zod';
import { cleanText } from '../radar/contextRules.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import knowledge from './architectureKnowledge.json' with { type: 'json' };
import { askJson, fence, joinPrompt, type Asked } from './askAgent.js';
import { answerWords } from './brd.js';
import type { NewQuestion, QuestionRow } from './deliveryRepo.js';

/**
 * The Architecture agent's interview: which decisions to ask, in rounds, and the readback. The limits, the
 * catalogue and the readback are enforced here, not left to the model. The document is architectureDoc.ts.
 */

export const ARCHITECT = 'flightdeck-architect';
export const STANDARDS: readonly { id: string; text: string }[] = knowledge.standards;
export const STANDARD_GROUPS: readonly { id: string; name: string; agreed: number }[] = knowledge.groups;
export const AGREED_STANDARDS: number = knowledge.agreedTotal;
export const DECISIONS: readonly { id: string; group: string; name: string; ask: string; always?: boolean }[] = knowledge.decisions;

export const MAX_ROUNDS = 5;
export const MAX_QUESTIONS = 16;
export const MAX_PER_ROUND = 4;
export const WRITE = 'Write the architecture';
export const CHANGE = 'Change something first';

export interface Decision {
  id: string;
  name: string;
  choice: string;
  why: string;
  /** Who settled it: the BRD or standards, the house default, or a person in the interview. */
  by: 'requirements' | 'default' | 'person';
  person?: string;
}

export interface DesignState {
  digest: string[];
  decisions: Decision[];
  assumptions: string[];
  openQuestions: string[];
  /** A person said "write it" after the readback. No document without it. */
  confirmed: boolean;
  /** What people asked to change, newest last. */
  feedback: string[];
  /** The newest of those, until the agent has taken it in. While it is here, any decision may be opened again. */
  change: { text: string; by: string } | null;
}

export const EMPTY_DESIGN: DesignState = { digest: [], decisions: [], assumptions: [], openQuestions: [], confirmed: false, feedback: [], change: null };
export const designOf = (d: Partial<DesignState>): DesignState => ({ ...EMPTY_DESIGN, ...d });
/** A design that starts, or starts over after an approval was taken back: nobody is asked again what a person has decided. */
export const startDesign = (was: DesignState): DesignState => ({ ...EMPTY_DESIGN, decisions: was.decisions.filter((d) => d.by === 'person') });

const line = (max: number) => z.string().trim().min(1).max(max * 2).transform((s) => cleanText(s).text.slice(0, max));

const OptionSchema = z.object({ label: line(90), description: line(400), recommended: z.boolean().default(false) });
const AskSchema = z.object({
  decision: z.string(),
  question: line(400),
  multi: z.boolean().default(false),
  options: z.array(OptionSchema).min(2, 'needs 2 to 4 options').max(4, 'needs 2 to 4 options'),
});
export const InterviewSchema = z.object({
  digest: z.array(line(300)).max(20).default([]),
  settled: z.array(z.object({ decision: z.string(), choice: line(300), why: line(400), by: z.enum(['requirements', 'default']) })).max(20).default([]),
  round_title: z.string().max(120).default(''),
  ask: z.array(AskSchema).max(MAX_PER_ROUND, `at most ${MAX_PER_ROUND} questions a round`).default([]),
  assumptions: z.array(line(300)).max(15).default([]),
  open_questions: z.array(line(300)).max(10).default([]),
});
export type Interview = z.infer<typeof InterviewSchema>;

const KNOWN = new Map(DECISIONS.map((d) => [d.id, d]));

export function interviewProblems(v: Interview, settledIds: ReadonlySet<string>, asksLeft: number, reopened = false): string[] {
  const all = [...v.ask.map((q) => q.decision), ...v.settled.map((s) => s.decision)];
  const covered = new Set([...settledIds, ...all]);
  return [
    ...[...new Set(all)].filter((id) => !KNOWN.has(id)).map((id) => `"${id}" is not a decision in the catalogue`),
    ...(reopened ? [] : v.ask.filter((q) => settledIds.has(q.decision))).map((q) => `${q.decision} is already settled: do not ask it again`),
    ...(new Set(v.ask.map((q) => q.decision)).size !== v.ask.length ? ['ask: one question per decision'] : []),
    ...v.ask.filter((q) => q.options.filter((o) => o.recommended).length !== 1).map((q) => `${q.decision}: mark exactly one option as recommended`),
    ...(v.ask.length > asksLeft ? [`ask: only ${asksLeft} questions are left`] : []),
    // Finishing without a word on a decision everyone must see would hide it from the readback.
    ...(v.ask.length === 0 ? DECISIONS.filter((d) => d.always && !covered.has(d.id)).map((d) => `${d.id} is always decided: settle it or ask it`) : []),
  ];
}

export interface InterviewInputs {
  title: string;
  brd: string;
  caseFile: string;
  state: DesignState;
  rounds: number;
  asked: number;
  memory: string | null;
  context: string | null;
  past: string | null;
  projects: string;
}

export function nextRound(chat: OpenWebUIClient, i: InterviewInputs): Promise<Asked<Interview>> {
  const settled = new Set(i.state.decisions.map((d) => d.id));
  const roundsLeft = Math.max(0, MAX_ROUNDS - i.rounds);
  const asksLeft = roundsLeft === 0 ? 0 : Math.max(0, MAX_QUESTIONS - i.asked);
  const { change } = i.state;
  const prompt = joinPrompt([
    `REAL RUN. Job (1): the ${i.rounds === 0 ? 'first' : 'next'} step of the design interview for “${i.title.replace(/[<>]/g, '')}”.`,
    'Reply with one JSON object only, no code fence: {"digest": ["fact [stated] or [inferred]"], "settled": [{"decision": "id", "choice": "...", "why": "...", "by": "requirements | default"}], "round_title": "...", "ask": [{"decision": "id", "question": "...", "multi": false, "options": [{"label": "short", "description": "what it means and why, from this project", "recommended": true}]}], "assumptions": ["..."], "open_questions": ["..."]}',
    [
      'Sort every decision in the catalogue that is not settled yet. Already answered by the BRD, the case file, project memory or a standard: put it in "settled" by requirements. Not relevant here: "settled" by default, choice "Not relevant", with the reason. Open and important: "ask", in catalogue order.',
      `At most ${MAX_PER_ROUND} questions now, and ${asksLeft} in all from here. ${asksLeft === 0 ? 'Ask nothing: settle the rest by default.' : 'When nothing important is open, leave "ask" empty.'}`,
      change ? 'A person asked for the change in <feedback>. Put every decision it alters in "settled" again with the new choice, even if it is marked SETTLED; ask about one only if the change is not clear. Leave the others alone.' : '',
      'Exactly one option in each question is recommended. "digest" only on the first step: actors, data, integrations, numbers, gaps.',
    ].filter(Boolean).join(' '),
    `Decision catalogue:\n${DECISIONS.map((d) => `- ${d.id} (${d.group}: ${d.name}). ${d.ask}.${settled.has(d.id) ? ' SETTLED.' : ''}`).join('\n')}`,
    `TLE's mandatory standards. Never ask about them and never offer an option that breaks one:\n${STANDARDS.map((s) => `- ${s.text}`).join('\n')}`,
    fence('documents', i.brd, 26_000),
    fence('case_file', [i.state.decisions.map((d) => `${d.name}: ${d.choice} (${d.by === 'person' ? `decided by ${d.person ?? 'a person'}` : d.by})`).join('\n'), i.caseFile].filter(Boolean).join('\n'), 14_000),
    fence('projects', i.projects, 4_000),
    fence('memory', i.memory ?? '', 6_000),
    fence('context', i.context ?? '', 5_000),
    fence('past_requests', i.past ?? '', 5_000),
    fence('feedback', change?.text ?? '', 4_000),
  ]);
  return askJson(chat, ARCHITECT, prompt, InterviewSchema, (v) => interviewProblems(v, settled, asksLeft, change !== null));
}

const upsert = (all: readonly Decision[], next: Decision): Decision[] => [...all.filter((d) => d.id !== next.id), next];

/**
 * The interview's state after the agent's step. A decision a person made is never overwritten by the agent on
 * its own: only when a person has just asked for a change, and then it stays that person's decision.
 */
export function afterStep(state: DesignState, v: Interview): DesignState {
  const { change } = state;
  const decisions = v.settled.reduce<Decision[]>((all, s) => {
    const was = all.find((d) => d.id === s.decision);
    if (was?.by === 'person' && (!change || was.choice === s.choice)) return all;
    const base = { id: s.decision, name: KNOWN.get(s.decision)?.name ?? s.decision, choice: s.choice, why: s.why };
    return upsert(all, was?.by === 'person' && change ? { ...base, by: 'person', person: change.by } : { ...base, by: s.by });
  }, state.decisions);
  return {
    ...state,
    decisions,
    digest: v.digest.length ? v.digest : state.digest,
    assumptions: v.assumptions.length ? v.assumptions : state.assumptions,
    openQuestions: v.open_questions,
    change: null,
  };
}

/** Whether two states hold the same choices: a change of wording alone needs no new readback. */
export const sameDecisions = (a: DesignState, b: DesignState): boolean => {
  const key = (s: DesignState): string => s.decisions.map((d) => `${d.id}=${d.choice}`).sort().join('\n');
  return key(a) === key(b);
};

export const roundQuestions = (v: Interview): NewQuestion[] =>
  v.ask.map((q) => ({
    question: q.question,
    decision: q.decision,
    multi: q.multi,
    // The recommended option always comes first.
    options: [...q.options].sort((a, b) => Number(b.recommended) - Number(a.recommended)),
  }));

/** A person's answers folded into the decisions. */
export function afterAnswers(state: DesignState, answered: readonly QuestionRow[]): DesignState {
  const decisions = answered.reduce<Decision[]>((all, q) => {
    if (!q.decision || !q.answer) return all;
    const chosen = q.options.filter((o) => q.answer?.selected.includes(o.label));
    return upsert(all, {
      id: q.decision,
      name: KNOWN.get(q.decision)?.name ?? q.decision,
      choice: answerWords(q),
      why: chosen.map((o) => o.description).join(' ') || 'In the person’s own words.',
      by: q.answer.byDefault ? 'default' : 'person',
      ...(q.answered_by ? { person: q.answered_by } : {}),
    });
  }, state.decisions);
  return { ...state, decisions };
}

/** Flight Control's own question after the last round: every decision was shown, so may the agent write? */
export const READBACK: NewQuestion = {
  question: 'Read every decision back. Is this what the architecture should be written from?',
  why: 'The agent writes nothing until a person confirms.',
  options: [
    { label: WRITE, description: 'The decisions, assumptions and open questions are right.', recommended: true },
    { label: CHANGE, description: 'Say what is wrong in your own words. The agent takes it in and reads the decisions back again.', recommended: false },
  ],
};
