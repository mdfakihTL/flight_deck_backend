import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, askText, fence, joinPrompt, type Asked } from './askAgent.js';
import { modelOf } from './deliveryRules.js';
import type { Gathered } from './gather.js';
import { sharedBlocks } from './shared.js';
import { bullets, line, lines, maybe, QUESTION_SHAPE, QuestionSchema, table } from './words.js';

/** The Requirements agent: a write-up people can decide on in one read. Plain Words says it for a reader who is not technical. */

const ResearchSchema = z.object({
  title: line(90),
  problem: line(900),
  today: line(700),
  findings: z.array(z.object({ what: line(400), source: line(120) })).max(8).default([]),
  owner: z.object({ who: line(120), why: line(300) }),
  size: z.enum(['S', 'M', 'L']),
  days: z.tuple([z.number().min(0.5).max(120), z.number().min(0.5).max(180)]),
  projects: z.array(z.object({ name: line(100), why: line(300) })).min(1, 'name at least one: what TLE has, or the new one').max(6),
  /** It needs an application of its own. */
  new_project: z.boolean(),
  new_project_name: maybe(80),
  if_not: line(400),
  risks: lines(6, 300),
  question: QuestionSchema,
});
export type Research = Omit<z.output<typeof ResearchSchema>, 'question'>;

const SHAPE = `{
 "title": "at most ten words",
 "problem": "what is wrong today, for whom, and what good looks like",
 "today": "how people get by now",
 "findings": [{"what": "one fact that helps to decide", "source": "project memory | business context | an earlier request | the request itself"}],
 "owner": {"who": "the role or team that should own it", "why": "..."},
 "size": "S (up to 2 days) | M (3 to 5) | L (more)", "days": [3, 5],
 "projects": [{"name": "the application it touches, as <memory> or <projects> names it", "why": "what changes there"}],
 "new_project": false, "new_project_name": "only for an application of its own: like visitor-log",
 "if_not": "what happens if nobody does this",
 "risks": [],
 ${QUESTION_SHAPE}
}`;

export function doResearch(chat: OpenWebUIClient, i: { title: string; text: string; given: readonly string[]; answers: string; got: Gathered; mayAsk: boolean }): Promise<Asked<z.output<typeof ResearchSchema>>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: research this request, so a product owner can decide on it in one read.',
    `Reply with one JSON object only, no code fence, in this shape:\n${SHAPE}`,
    'Write what you found, not what you would like. Every finding says where it is from. Never change what the person asked for. Set new_project only when it is an application of its own, not a part of one TLE has. "days" is a guess for one developer with the Coding agent: say the lower and the higher end.',
    i.mayAsk ? 'Ask only when a product owner could not decide without the answer. Never ask what the request, the case file or your tools can tell you. Never ask where the code of a new project should live: FlightDeck asks that itself.' : 'No more questions: set "question" to null and write what is still unknown as a risk.',
    fence('request', `${i.title}\n\n${i.text}`, 45_000),
    fence('request', i.given.length ? `The person said it is about: ${i.given.join(', ')}` : ''),
    fence('request', i.answers, 4_000),
    ...sharedBlocks(i.got),
  ]);
  return askJson(chat, modelOf('requirements'), prompt, ResearchSchema, (r) => [
    ...(r.days[0] > r.days[1] ? ['days: the lower number comes first'] : []),
    ...(!i.mayAsk && r.question ? ['question: no more questions, set it to null'] : []),
    ...(r.new_project && !r.new_project_name ? ['new_project_name: give the new application a short name'] : []),
  ]);
}

/** Said again for somebody who is not technical, without changing a fact. */
export const plainWords = (chat: OpenWebUIClient, r: Research): Promise<Asked<string>> =>
  askText(chat, modelOf('plain-writer'), joinPrompt([
    'REAL RUN. Job: say this for a business reader, in two or three short sentences.',
    'Reply with the sentences only. Keep every fact and number, add none. No headings, no lists, no technical words.',
    fence('documents', `${r.title}\nProblem: ${r.problem}\nToday: ${r.today}\nIf nobody does it: ${r.if_not}`),
  ]), (reply) => reply.replace(/\s+/g, ' ').trim(), (s) => [...(s.length < 20 ? ['It is empty.'] : []), ...(s.length > 700 ? ['At most three short sentences.'] : [])]);

const SIZE = { S: 'S (up to 2 days)', M: 'M (3 to 5 days)', L: 'L (more than a week)' } as const;
export const sizeWords = (r: Research): string => `${SIZE[r.size]}, about ${r.days[0]} to ${r.days[1]} days of work`;

export function researchText(r: Research, about: { id: string; askedBy: string; version: number; source: string; plain: string; memoryAsked: boolean }): string {
  return [
    `# ${r.title}`,
    `**${about.id}** · version ${about.version} · asked by ${about.askedBy} · researched by the Requirements agent`,
    '## In plain words', about.plain,
    '## The problem', r.problem,
    '## How it is done today', r.today,
    '## What the research found', r.findings.length ? table(['Finding', 'From'], r.findings.map((f) => [f.what, f.source])) : 'Nothing beyond the request itself.',
    ...(about.memoryAsked ? [] : ['> Project memory did not answer for this, so what TLE already has was not checked.']),
    '## Projects it touches', r.projects.map((p) => `- **${p.name}**${r.new_project ? ' (new)' : ''}: ${p.why}`).join('\n'),
    '## Owner', `**${r.owner.who}**: ${r.owner.why}`,
    '## Size', sizeWords(r),
    '## If nobody does it', r.if_not,
    '## Risks', bullets(r.risks, 'None found.'),
    '## What was asked, word for word', about.source.split('\n').map((l) => `> ${l}`).join('\n'),
  ].join('\n\n');
}
