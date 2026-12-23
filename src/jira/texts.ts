import type { DocRow, QuestionRow, RequestRow, StoryRow } from '../delivery/deliveryRepo.js';
import { RULES } from '../delivery/deliveryRules.js';
import type { Analysis } from '../delivery/poa.js';
import { TestPlanSchema } from '../delivery/tester.js';

/** The words FlightDeck puts into Jira, as markdown. Pure. */

/** Every comment FlightDeck writes starts with this, so it never reads its own words as a person's. */
export const MARK = 'FlightDeck · ';

const letter = (n: number): string => String.fromCharCode(65 + n);
const openIn = (url: string | null): string => (url ? `[Open this request in FlightDeck](${url})` : '');
const parts = (...p: (string | false | null | undefined)[]): string => p.filter(Boolean).join('\n\n');
const list = (items: readonly string[] | undefined): string => (items ?? []).map((i) => `- ${i}`).join('\n');
/** What was asked, cut when it is very long: a Jira description has a limit. */
const verbatim = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}\n\n(cut: the whole text is in FlightDeck)` : s);

export const COMMANDS = [
  '`/hold` or `/resume`: pause the request, or go on.',
  '`/cancel` and the reason: stop it. `/reopen` brings it back.',
  '`/back`: take back the last approval, if it was not meant. Whoever may give it may take it back; say why if work goes with it.',
  '`/retry`: let an agent that failed try again.',
  'Any other comment joins the case file, and the agents read it.',
];

export function rootText(r: RequestRow, url: string | null): string {
  return parts(
    `**${r.id}**, asked by ${r.asked_by_name} in FlightDeck. FlightDeck’s agents write the BRD, the architecture and the stories here as items under this one. Work in Jira or in FlightDeck: each shows what happens in the other.`,
    openIn(url),
    '## What was asked',
    verbatim(r.source_text, 20_000),
    '## What you can write in a comment here',
    list(COMMANDS),
  );
}

export const welcome = (r: RequestRow, url: string | null): string =>
  parts(
    `${MARK}This is now request **${r.id}**. POA reads it and writes a BRD as an item under this one; every step shows here and in FlightDeck. Your text stays as you wrote it.`,
    `Until the BRD is approved, editing this item or attaching a file makes POA read it again.`,
    list(COMMANDS),
    openIn(url),
  );

const questionBlock = (q: QuestionRow): string =>
  parts(
    `### ${q.seq}. ${q.question}`,
    q.why && `Why it matters: ${q.why}`,
    q.options.length > 0 && list(q.options.map((o, n) => `**${letter(n)}.** ${o.label}${o.recommended ? ' (recommended)' : ''}${o.description ? `: ${o.description}` : ''}`)),
    q.multi && 'You can pick more than one.',
  );

export function clarifyText(questions: readonly QuestionRow[], url: string | null): string {
  return parts(
    'POA needs these answers before it can write the BRD.',
    '## How to answer',
    list([
      'Comment with one numbered line for each question, eg `1. Only for the Pune branch`. An option’s letter is enough, eg `2B`.',
      'Or comment `/assume`: POA goes on with assumptions and lists them in the BRD.',
      `Who can answer: ${RULES.clarify.who}.`,
      'This item moves to Done by itself once the questions are answered.',
    ]),
    '## Questions',
    ...questions.map(questionBlock),
    openIn(url),
  );
}

export function designQuestionsText(questions: readonly QuestionRow[], r: RequestRow, url: string | null): string {
  if (questions[0]?.kind === 'readback') return readbackText(r, url);
  return parts(
    `The Architecture agent asks ${questions.length} question${questions.length > 1 ? 's' : ''}. The recommended option is always A.`,
    '## How to answer',
    list([
      'Comment the letters, eg `1A 2C`. Or answer in your own words on a numbered line, eg `2. We already use Redis`.',
      'Or comment `/recommended` to take the recommended option everywhere.',
      `Who can answer: ${RULES.answer_design.who}.`,
    ]),
    '## Questions',
    ...questions.map(questionBlock),
    openIn(url),
  );
}

function readbackText(r: RequestRow, url: string | null): string {
  const d = r.design;
  const table = (d.decisions ?? []).map((x) => `| ${cell(x.name)} | ${cell(x.choice)} | ${x.by === 'person' ? cell(x.person ?? 'A person') : x.by === 'default' ? 'House default' : 'BRD or standards'} |`).join('\n');
  return parts(
    'Every design decision, read back. The architecture is written only after a person confirms them.',
    '## What to do',
    list(['They are right: move this item to Done, or comment `/approve`.', 'Something is wrong: comment `/changes` and say what.', `Who can confirm: ${RULES.answer_design.who}.`]),
    '## Decisions',
    `| Decision | Choice | Settled by |\n|---|---|---|\n${table}`,
    (d.assumptions?.length ?? 0) > 0 && `## Assumptions\n\n${list(d.assumptions)}`,
    (d.openQuestions?.length ?? 0) > 0 && `## Still open\n\n${list(d.openQuestions)}`,
    openIn(url),
  );
}
const cell = (s: string): string => s.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim() || '–';

export function documentText(doc: DocRow, url: string | null, hasMockup: boolean): string {
  const isBrd = doc.kind === 'brd';
  return parts(
    `This item is the approval of the ${isBrd ? 'BRD' : 'architecture'}, version ${doc.version}.`,
    list([
      'To approve: move this item to Done, or comment `/approve`.',
      'To ask for changes: comment `/changes` and say what should be different. The agent writes the next version here.',
      `Who can decide: ${isBrd ? RULES.approve_brd.who : RULES.approve_design.who}. Anyone else’s move is put back.`,
      `Attached: the document as a Word file${isBrd ? (hasMockup ? ', and the mockup as a web page (download it and open it in a browser)' : '') : ', and as markdown, whose diagrams are written in Mermaid'}.`,
      'Editing the text here does not change the document.',
    ]),
    openIn(url),
    '---',
    doc.body,
  );
}

/** What QA reads before they accept the result. The hidden tests stay in FlightDeck: only their number is here. */
export function releaseText(plan: DocRow | null, tests: DocRow | null, url: string | null): string {
  const t = TestPlanSchema.safeParse(tests?.data);
  return parts(
    'Every story is done. This item is QA’s yes to the result, before it goes to production.',
    list([
      'To accept: move this item to Done, or comment `/approve`.',
      'Something is not right: comment `/changes`, the stories that go back to build, and why, eg `/changes S1 The total is wrong`.',
      `Who can decide: ${RULES.approve_release.who}. Anyone else’s move is put back.`,
      'The smoke test and the load test run from FlightDeck, and their results show on the request.',
      ...(t.success ? [`QA can read the ${t.data.tests.length} hidden acceptance tests in FlightDeck.`] : []),
    ]),
    openIn(url),
    t.success && `## How to accept it\n\n${t.data.uat.map((u, n) => `${n + 1}. ${u}`).join('\n')}`,
    plan !== null && '---',
    plan?.body,
  );
}

export function storyText(s: StoryRow, a: Analysis | null, url: string | null): string {
  const d = s.detail;
  const req = new Map((a?.requirements ?? []).map((r) => [r.id, r.text]));
  return parts(
    d.description,
    list([d.project ? `**Project:** ${d.project}` : '', d.size ? `**Size:** ${d.size}` : '', d.dependsOn?.length ? `**Starts after:** ${d.dependsOn.join(', ')}` : ''].filter(Boolean)),
    (d.requirements?.length ?? 0) > 0 && `## Requirements it covers\n\n${list(d.requirements?.map((r) => `**${r}** ${req.get(r) ?? ''}`.trim()))}`,
    (d.acceptance?.length ?? 0) > 0 && `## Acceptance criteria\n\n${list(d.acceptance)}`,
    (d.tests?.length ?? 0) > 0 && `## Tests to write first\n\n${list(d.tests)}`,
    `## Who writes it\n\n${list(['A developer: move this item as you go.', 'The Coding agent: comment `/build`, with anything it should know. The Testing agent checks the code, then somebody other than the person who asked comments `/approve`, or `/changes` and what is wrong. The code itself is in FlightDeck.'])}`,
    openIn(url),
  );
}
