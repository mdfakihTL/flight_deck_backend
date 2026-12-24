import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, fence, joinPrompt, type Asked } from './askAgent.js';
import type { Candidate, RequestKind } from './deliveryRepo.js';
import { modelOf } from './deliveryRules.js';
import type { Gathered } from './gather.js';
import { sharedBlocks } from './shared.js';
import { line, maybe } from './words.js';

/**
 * The Intake agent and its Duplicate Finder. Intake sorts one message into a change, a bug or a question and splits
 * it into needs. The Duplicate Finder checks each need against what TLE has and what was asked before.
 */

const MAX_NEEDS = 5;
const SortSchema = z.object({
  kind: z.enum(['change', 'bug', 'question']),
  title: line(90),
  needs: z.array(line(400)).max(MAX_NEEDS).default([]),
  answer: maybe(1_200),
  answered: z.boolean().default(false),
});
export type Sorted = z.output<typeof SortSchema> & { kind: RequestKind };

export function sortMessage(chat: OpenWebUIClient, text: string, got: Gathered): Promise<Asked<Sorted>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: sort this message.',
    'Reply with one JSON object only, no code fence: {"kind": "change | bug | question", "title": "at most eight words", "needs": ["one separate need, in the person\'s own meaning, starting with a verb"], "answer": "only for a question", "answered": true}',
    `change: something new or different is wanted. List every separate need, at most ${MAX_NEEDS}: two things that could be built and approved apart are two needs; details of one thing are one need. bug: something that exists does not work as it should; "needs" holds the one thing that is wrong. question: they only want to know something. Then answer it in plain words from <context> and <memory> alone and set "answered" to true. When those do not hold the answer set "answered" to false and say in "answer" who could know.`,
    'Never add a need the person did not name. When a message holds a question and a wish, it is a change.',
    fence('request', text, 45_000),
    ...sharedBlocks(got, 5_000),
  ]);
  return askJson(chat, modelOf('intake'), prompt, SortSchema, (s) => [
    ...(s.kind !== 'question' && s.needs.length === 0 ? ['needs: there is at least one'] : []),
    ...(s.kind === 'bug' && s.needs.length > 1 ? ['needs: a bug is one thing that is wrong. Name the main one, or call it a change'] : []),
    ...(s.kind === 'question' && !s.answer ? ['answer: a question needs an answer, or who could know'] : []),
  ]);
}

const CheckSchema = z.object({
  needs: z.array(z.object({ n: z.number().int().min(1).max(MAX_NEEDS), tag: z.enum(['exists', 'partly', 'requested', 'new']), same_as: z.string().max(20).default(''), evidence: line(400) })).max(MAX_NEEDS),
});
const REQUEST_ID = /^REQ-\d{1,9}$/;

/** What each need is, with the proof. "Already there" and "asked for already" count only with something behind them. */
export async function findDuplicates(chat: OpenWebUIClient, needs: readonly string[], got: Gathered, idFor: (n: number) => string): Promise<Asked<Candidate[]>> {
  const known = new Map([...got.pastRequests, ...got.alike].map((p) => [p.id, p]));
  const prompt = joinPrompt([
    'REAL RUN. Job: for each need, say whether TLE has it already or somebody asked for it before.',
    'Reply with one JSON object only, no code fence: {"needs": [{"n": 1, "tag": "exists | partly | requested | new", "same_as": "REQ-1001, only for requested", "evidence": "one plain sentence: where it is, or what is missing"}]}',
    `exists: it is there today, all of it. partly: a part is there. requested: a request in <past_requests> asks for the same thing and is not over. new: neither. ${got.memory ? 'Use exists and partly only when <memory> or a tool shows it, and say where. An unconfirmed line is a lead, not a fact.' : 'Project memory did not answer, so nothing can be called exists or partly unless a tool shows it.'} Sharing a few words is not the same thing: the person must get what they need from it.`,
    fence('request', needs.map((n, i) => `${i + 1}. ${n}`).join('\n'), 4_000),
    ...sharedBlocks(got, 5_000),
  ]);
  const asked = await askJson(chat, modelOf('dup-finder'), prompt, CheckSchema, (c) => [
    ...needs.map((_, i) => i + 1).filter((n) => c.needs.filter((x) => x.n === n).length !== 1).map((n) => `needs: ${n} needs exactly one line`),
    ...c.needs.filter((x) => x.tag === 'requested' && (!REQUEST_ID.test(x.same_as) || !known.has(x.same_as))).map((x) => `need ${x.n}: "requested" needs the id of a request in <past_requests>. Else call it new`),
  ]);
  const candidates = needs.map((text, i): Candidate => {
    const c = asked.value.needs.find((x) => x.n === i + 1);
    const earlier = c?.tag === 'requested' ? known.get(c.same_as) : undefined;
    return {
      id: idFor(i + 1), text, tag: c?.tag ?? 'new', picked: c?.tag !== 'exists' && c?.tag !== 'requested',
      evidence: earlier ? `Already asked for: ${earlier.id}${got.whole ? ` “${earlier.title}”` : ''}. You can join it.` : (c?.evidence ?? 'Nothing like this was found.'),
      ...(earlier ? { joins: earlier.id } : {}),
    };
  });
  return { ...asked, value: candidates };
}
