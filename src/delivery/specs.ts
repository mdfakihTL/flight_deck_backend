import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, fence, joinPrompt, type Asked } from './askAgent.js';
import type { StoryDetail } from './deliveryRepo.js';
import { modelOf } from './deliveryRules.js';
import type { Gathered } from './gather.js';
import { screenKeys } from './looks.js';
import type { Research } from './research.js';
import { sharedBlocks } from './shared.js';
import { bullets, cell, line, lines, maybe, QUESTION_SHAPE, QuestionSchema, table } from './words.js';

/**
 * The Specs & Architect agent: the BRD, then the tech spec with the stories, the unit tests to write first and the
 * test plan. The BRD Readiness Check scores the BRD on ten points. The model proposes; the checks here decide, and the
 * documents are put together by code, so no section is ever missing.
 */

const SPECS = modelOf('specs');

// ------------------------------------------------------------------ the BRD

export const RequirementSchema = z.object({
  id: z.string().regex(/^R\d{1,2}$/, 'must look like R1'),
  text: line(500),
  /** The exact words of the request it comes from; empty when the agent worked it out. */
  quote: z.string().max(1_200).default(''),
  priority: z.enum(['must', 'should', 'could']),
  acceptance: z.array(line(500)).min(1, 'needs at least one acceptance criterion').max(8),
  exists: z.enum(['exists', 'partial', 'new', 'unknown']).default('unknown'),
  evidence: maybe(600),
});

const BrdSchema = z.object({
  summary: line(700),
  kind: z.enum(['change', 'new_app']),
  goal: line(900),
  users: z.array(line(200)).min(1).max(8),
  requirements: z.array(RequirementSchema).min(1).max(20),
  rules: lines(15),
  data: lines(12, 300),
  edge_cases: lines(15),
  non_functional: lines(10, 300),
  in_scope: lines(12, 300),
  out_of_scope: lines(12, 300),
  assumptions: lines(12),
  risks: lines(12),
  projects: z.array(z.object({ name: line(100), why: line(300) })).max(8).default([]),
  fence: z.object({ new_table: z.boolean(), new_column: z.boolean(), new_repository: z.boolean(), new_project: z.boolean(), why: maybe(600) }),
  /** `today`: the screen TLE already has that this changes, as <screens> names it. Empty for a new one, and then `like` is the one to take its look from. */
  screens: z.array(z.object({ name: line(100), purpose: line(300), today: z.string().trim().max(270).default(''), like: z.string().trim().max(270).default('') })).max(6).default([]),
  question: QuestionSchema,
});
type RawBrd = z.output<typeof BrdSchema>;
export type Requirement = RawBrd['requirements'][number] & { source: 'stated' | 'inferred' };
export type Analysis = Omit<RawBrd, 'requirements' | 'question'> & { requirements: Requirement[]; memoryChecked: boolean };

const BRD_SHAPE = `{
 "summary": "one or two sentences", "kind": "change | new_app (an application of its own)",
 "goal": "what is wrong today, and what is true when this works, with a number where there is one",
 "users": ["who uses it"],
 "requirements": [{"id": "R1", "text": "one need", "quote": "the exact words from <request>, copied character for character, or empty if you worked it out", "priority": "must | should | could", "acceptance": ["Given ... When ... Then ..."], "exists": "exists | partial | new | unknown", "evidence": "what <memory> or a tool shows, or empty"}],
 "rules": ["business rule"], "data": ["a field: where it comes from, what it may hold"], "edge_cases": [], "non_functional": ["a number, not an adjective: opens within 2 seconds"],
 "in_scope": [], "out_of_scope": [], "assumptions": [], "risks": [],
 "projects": [{"name": "project it touches", "why": "reason"}],
 "fence": {"new_table": false, "new_column": false, "new_repository": false, "new_project": false, "why": "reason"},
 "screens": [{"name": "screen that is new or changes", "purpose": "what it is for", "today": "library /books if <screens> has the screen this changes, copied; else empty", "like": "only for a new screen: the one in <screens> it should resemble, copied; else empty"}],
 ${QUESTION_SHAPE}
}`;

/** Letters and digits only, so line breaks, quotes and look-alike brackets never decide whether words match. */
const bare = (s: string): string => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** The quote is really in the text. Shorter than 3 words proves nothing. */
export function isQuoted(quote: string, source: string): boolean {
  const q = bare(quote);
  return q.split(' ').length >= 3 && ` ${bare(source)} `.includes(` ${q} `);
}
export const isGivenWhenThen = (c: string): boolean => /\bgiven\b[\s\S]*\bwhen\b[\s\S]*\bthen\b/i.test(c);

export function brdProblems(a: RawBrd, source: string, mayAsk: boolean, screens = ''): string[] {
  const ids = a.requirements.map((r) => r.id);
  const known = screenKeys(screens);
  return [
    ...a.screens.flatMap((s) => [s.today, s.like]).filter((x) => x && !known.has(x)).map((x) => `screens: "${x}" is not in <screens>. Copy it from there, or leave it empty`),
    ...(new Set(ids).size !== ids.length ? ['requirements: every id must be different'] : []),
    ...a.requirements.filter((r) => r.quote.trim() && !isQuoted(r.quote, source)).map((r) => `${r.id}: its quote is not in the request. Copy the exact words, or leave the quote empty`),
    ...(a.requirements.every((r) => !r.quote.trim()) ? ['requirements: at least one must quote the request'] : []),
    ...a.requirements.filter((r) => !r.acceptance.every(isGivenWhenThen)).map((r) => `${r.id}: write each acceptance criterion as Given ... When ... Then ...`),
    ...(!mayAsk && a.question ? ['question: no more questions, set it to null and write what is unknown as an assumption'] : []),
  ];
}

export interface BrdInputs {
  title: string;
  source: string;
  research: Research | null;
  answers: string;
  got: Gathered;
  screens: string;
  feedback: string;
  previous: string;
  mayAsk: boolean;
}

export async function writeBrd(chat: OpenWebUIClient, i: BrdInputs): Promise<Asked<Analysis & { question: RawBrd['question'] }>> {
  const prompt = joinPrompt([
    `REAL RUN. Job (1): write the BRD for this request${i.feedback ? ' again, and fix what the feedback says' : ''}.`,
    `Reply with one JSON object only, no code fence, in this shape:\n${BRD_SHAPE}`,
    [
      i.got.memory ? 'Judge "exists" from <memory> and your tools and quote what they show in "evidence". An unconfirmed line is a lead, not a fact: use "partial" or "unknown" for it.' : 'Project memory did not answer: set "exists" to "unknown" unless a tool shows it.',
      'Numbers, not adjectives. Say what happens with nothing, with too much, twice, and for somebody who may not. List a screen only if a person will see something new or changed.',
      i.screens ? 'When that is a screen in <screens>, name it in "today": the mockup starts from it. For a new screen in one of those applications leave "today" empty and name in "like" the screen it should resemble.' : '',
      'Set new_project (and kind "new_app") only for an application of its own.',
      i.mayAsk ? 'Ask only when a BRD cannot be written without the answer; the product owner gets it. Never ask what the request, the case file or your tools can tell you, nor where new code should live.' : 'No more questions: set "question" to null and write what is still open as an assumption.',
    ].filter(Boolean).join(' '),
    fence('request', `${i.title}\n\n${i.source}`, 40_000),
    fence('request', i.answers, 4_000),
    fence('documents', i.research ? `Problem: ${i.research.problem}\nToday: ${i.research.today}\nProjects: ${i.research.projects.map((p) => `${p.name} (${p.why})`).join('; ')}\n${i.research.findings.map((f) => `- ${f.what} (${f.source})`).join('\n')}` : '', 6_000),
    fence('screens', i.screens, 9_000),
    i.feedback ? fence('documents', i.previous, 14_000) : '',
    fence('feedback', i.feedback, 6_000),
    ...sharedBlocks(i.got),
  ]);
  const source = `${i.title}\n${i.source}\n${i.answers}\n${i.feedback}`;
  const got = await askJson(chat, SPECS, prompt, BrdSchema, (a) => brdProblems(a, source, i.mayAsk, i.screens));
  const requirements = got.value.requirements.map((r): Requirement => ({
    ...r,
    source: r.quote.trim() ? 'stated' : 'inferred',
    // Nothing behind it: then nobody checked whether it is there.
    ...(r.exists !== 'new' && !r.evidence.trim() ? { exists: 'unknown' as const } : {}),
  }));
  return { ...got, value: { ...got.value, requirements, memoryChecked: i.got.memory !== null } };
}

// ------------------------------------------------------------------ is it ready?

/** The ten points of the BRD Readiness Check. Eight are needed. */
export const POINTS = ['users', 'goal', 'scope', 'given_when_then', 'numbers', 'data', 'edge_cases', 'non_functional', 'screens', 'sign_off'] as const;
export const POINT_NAME: Readonly<Record<(typeof POINTS)[number], string>> = {
  users: 'Who uses it', goal: 'The goal can be checked', scope: 'In and out of scope', given_when_then: 'Given / When / Then for every need', numbers: 'Numbers, not adjectives', data: 'Every field has a source',
  edge_cases: 'Edge cases', non_functional: 'Speed, access and privacy', screens: 'Screens that change', sign_off: 'Clear enough to sign',
};
export const POINTS_NEEDED = 8;
const ReadinessSchema = z.object({ points: z.array(z.object({ point: z.enum(POINTS), ok: z.boolean(), why: line(300) })) });
export interface Readiness {
  score: number;
  points: { point: (typeof POINTS)[number]; ok: boolean; why: string }[];
}

export async function checkReadiness(chat: OpenWebUIClient, brd: string): Promise<Asked<Readiness>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: score this BRD on ten points.',
    `Reply with one JSON object only, no code fence: {"points": [{"point": "users", "ok": true, "why": "one sentence; when it is not ok, what exactly is missing"}]}. One line for each point: ${POINTS.map((p) => `${p} (${POINT_NAME[p]})`).join(', ')}.`,
    'A point is ok when a developer and a tester could work from it without asking. A point that does not apply, eg no screen changes and the BRD says so, is ok.',
    fence('documents', brd, 30_000),
  ]);
  const got = await askJson(chat, modelOf('brd-check'), prompt, ReadinessSchema, (r) => POINTS.filter((p) => r.points.filter((x) => x.point === p).length !== 1).map((p) => `points: ${p} needs exactly one line`));
  return { ...got, value: { points: got.value.points, score: got.value.points.filter((p) => p.ok).length } };
}
export const missingIn = (r: Readiness): string[] => r.points.filter((p) => !p.ok).map((p) => `${POINT_NAME[p.point]}: ${p.why}`);

const EXISTS_WORDS = { exists: 'Already there', partial: 'Partly there', new: 'New', unknown: 'Not checked' } as const;
const PRIORITY = { must: 'Must', should: 'Should', could: 'Could' } as const;
const fenceWords = (f: Analysis['fence']): string => [f.new_table && 'a new table', f.new_column && 'a new column', f.new_repository && 'a new repository', f.new_project && 'a new project'].filter(Boolean).join(', ');

export function brdText(a: Analysis, about: { id: string; title: string; askedBy: string; version: number; answers: readonly string[]; feedback: readonly string[]; readiness: Readiness | null; code: string }): string {
  const crossed = fenceWords(a.fence);
  return [
    `# BRD: ${about.title}`,
    `**${about.id}** · version ${about.version} · asked by ${about.askedBy} · written by the Specs & Architect agent · a draft until the product owner approves it`,
    '## 1. Summary', a.summary,
    '## 2. Problem and goal', a.goal,
    '## 3. Who uses it', bullets(a.users),
    '## 4. What is needed', table(['ID', 'Need', 'Priority', 'From', 'In TLE today'], a.requirements.map((r) => [r.id, r.text, PRIORITY[r.priority], r.source === 'stated' ? 'The request' : 'Worked out', EXISTS_WORDS[r.exists]])),
    '## 5. Acceptance criteria', a.requirements.map((r) => `### ${r.id}: ${cell(r.text)}\n\n${r.source === 'stated' ? `> ${r.quote.replace(/\s+/g, ' ').trim()}\n\n` : ''}${bullets(r.acceptance)}`).join('\n\n'),
    '## 6. Scope', `In:\n${bullets(a.in_scope, '- What section 4 lists.')}\n\nOut:\n${bullets(a.out_of_scope, '- Nothing was ruled out.')}`,
    '## 7. Business rules', bullets(a.rules, 'None stated.'),
    '## 8. Data', bullets(a.data, 'No data beyond what the screens show today.'),
    '## 9. Edge cases', bullets(a.edge_cases, 'None found.'),
    '## 10. Speed, access and privacy', bullets(a.non_functional, 'As the application is today.'),
    '## 11. Screens', bullets(a.screens.map((s) => `**${s.name}**: ${s.purpose}`), 'No screen changes.'),
    '## 12. What TLE already has', a.requirements.some((r) => r.evidence) ? bullets(a.requirements.filter((r) => r.evidence).map((r) => `**${r.id}** ${EXISTS_WORDS[r.exists]}: ${r.evidence}`)) : a.memoryChecked ? 'Project memory found nothing that covers this.' : 'Not checked: project memory did not answer.',
    '## 13. Projects it touches', bullets(a.projects.map((p) => `**${p.name}**: ${p.why}`), 'None named.'), ...(about.code ? [`**Where its code lives:** ${about.code}.`] : []),
    '## 14. The fence', crossed ? `This needs ${crossed}. ${a.fence.why} The tech spec says how, and the tech lead decides.` : `No new table, column, repository or project. ${a.fence.why}`.trim(),
    '## 15. Assumptions', bullets(a.assumptions),
    '## 16. Risks', bullets(a.risks, 'None found.'),
    ...(about.answers.length ? ['## 17. Questions and answers', bullets(about.answers)] : []),
    ...(about.feedback.length ? ['## 18. Changes asked for on earlier versions', bullets(about.feedback)] : []),
    ...(about.readiness ? ['## Readiness check', `**${about.readiness.score} of 10** (${POINTS_NEEDED} needed)\n\n${table(['Point', 'Ready', 'Why'], about.readiness.points.map((p) => [POINT_NAME[p.point], p.ok ? 'Yes' : 'No', p.why]))}`] : []),
  ].join('\n\n');
}

export const acceptanceText = (a: Analysis, title: string): string =>
  [`# Acceptance criteria: ${title}`, ...a.requirements.map((r) => `## ${r.id}: ${cell(r.text)} (${PRIORITY[r.priority].toLowerCase()})\n\n${bullets(r.acceptance)}`)].join('\n\n');

// ------------------------------------------------------------------ the tech spec

const StorySchema = z.object({
  id: z.string().regex(/^S\d{1,2}$/, 'must look like S1'),
  title: line(160),
  project: maybe(100),
  description: line(1_500),
  requirements: z.array(z.string()).min(1, 'must trace to at least one requirement').max(12),
  acceptance: z.array(line(500)).min(1).max(8),
  tests: z.array(line(300)).min(1, 'needs a unit test to write first').max(10),
  depends_on: z.array(z.string()).max(8).default([]),
  size: z.enum(['small', 'medium', 'large']),
});
const MAX_STORIES = 6;
const SpecSchema = z.object({
  approach: line(1_500),
  ui: z.array(z.object({ screen: line(120), change: line(600), states: maybe(400) })).max(10).default([]),
  api: z.array(z.object({ route: line(200), what: line(500), input: maybe(500), output: maybe(500), errors: maybe(400), who: line(200) })).max(12).default([]),
  data: z.array(z.object({ table: line(120), use: line(500), change: z.enum(['none', 'new_column', 'new_table']), undo: maybe(400) })).max(12).default([]),
  decisions: z.array(z.object({ what: line(200), choice: line(300), why: line(400) })).max(12).default([]),
  security: z.array(line(400)).min(1, 'say who may do it and how that is checked').max(12),
  standards: z.array(z.object({ id: z.string().regex(/^[A-Z]{2,5}-[a-z0-9]{1,3}$/, 'must look like SEC-a'), how: line(300) })).max(40).default([]),
  /** Only for an application of its own. */
  architecture: maybe(6_000),
  stories: z.array(StorySchema).min(1).max(MAX_STORIES),
  test_plan: z.object({ dev: z.array(line(300)).min(1).max(12), uat: z.array(line(300)).min(1).max(12), load: line(400), security: line(400) }),
  risks: lines(10, 300),
});
export type TechSpec = z.output<typeof SpecSchema>;

const SPEC_SHAPE = `{
 "approach": "how it is built, and what of today is reused",
 "ui": [{"screen": "...", "change": "...", "states": "empty, error, loading, phone"}],
 "api": [{"route": "POST /api/leads/:id/snooze", "what": "...", "input": "...", "output": "...", "errors": "...", "who": "who may call it, and how that is checked"}],
 "data": [{"table": "...", "use": "columns read and written", "change": "none | new_column | new_table", "undo": "how to take it back"}],
 "decisions": [{"what": "...", "choice": "...", "why": "..."}],
 "security": ["..."], "standards": [{"id": "SEC-a", "how": "how this meets it"}],
 "architecture": "only for an application of its own: parts, stack, folders, environments, in plain markdown; else empty",
 "stories": [{"id": "S1", "title": "starts with a verb", "project": "which project", "description": "what to build and how it fits", "requirements": ["R1"], "acceptance": ["Given ... When ... Then ..."], "tests": ["a unit test to write first"], "depends_on": [], "size": "small | medium | large"}],
 "test_plan": {"dev": ["what runs in dev"], "uat": ["what runs in UAT"], "load": "...", "security": "..."},
 "risks": []
}`;

/** Stories in an order that respects what each waits for; null when they wait for each other in a circle. */
export function buildOrder(stories: readonly { id: string; depends_on: readonly string[] }[]): string[] | null {
  const done: string[] = [];
  let left = [...stories];
  while (left.length > 0) {
    const ready = left.filter((s) => s.depends_on.every((d) => done.includes(d)));
    if (ready.length === 0) return null;
    done.push(...ready.map((s) => s.id));
    left = left.filter((s) => !ready.includes(s));
  }
  return done;
}

export function specProblems(p: TechSpec, a: Analysis, standards: ReadonlySet<string>): string[] {
  const ids = new Set(p.stories.map((s) => s.id));
  const known = new Set(a.requirements.map((r) => r.id));
  const covered = new Set(p.stories.flatMap((s) => s.requirements));
  const lost = p.stories.flatMap((s) => s.depends_on.filter((d) => !ids.has(d) || d === s.id).map((d) => `${s.id}: depends on ${d}, which is not another story here`));
  const changes = p.data.filter((d) => d.change !== 'none');
  return [
    ...(ids.size !== p.stories.length ? ['stories: every id must be different'] : []),
    ...p.stories.flatMap((s) => s.requirements.filter((r) => !known.has(r)).map((r) => `${s.id}: ${r} is not a need in the BRD`)),
    ...lost,
    ...(lost.length === 0 && buildOrder(p.stories) === null ? ['stories: some wait for each other in a circle'] : []),
    ...a.requirements.filter((r) => r.priority !== 'could' && r.exists !== 'exists' && !covered.has(r.id)).map((r) => `${r.id} (${r.priority}) has no story`),
    ...changes.filter((d) => !d.undo).map((d) => `data, ${d.table}: say how the change is taken back`),
    ...(changes.length > 0 && !(a.fence.new_table || a.fence.new_column || a.fence.new_project) ? ['data: the BRD says no new table or column. Stay inside that fence'] : []),
    ...p.standards.filter((s) => !standards.has(s.id)).map((s) => `standards: ${s.id} is not one of TLE’s. Read them with read_standards, or leave it out`),
    ...(a.kind === 'new_app' && p.architecture.length < 200 ? ['architecture: an application of its own needs one: its parts, stack, folders and environments'] : []),
  ];
}

export function writeTechSpec(chat: OpenWebUIClient, i: { analysis: Analysis; brd: string; feedback: string; previous: string; standards: ReadonlySet<string>; got: Gathered }): Promise<Asked<TechSpec>> {
  const prompt = joinPrompt([
    `REAL RUN. Job (2): write the tech spec for this BRD${i.feedback ? ' again, and fix what the feedback says' : ''}.`,
    `Reply with one JSON object only, no code fence, in this shape:\n${SPEC_SHAPE}`,
    `Look up the tables and routes you name; what you could not see is a risk, not a fact. Each story is finished by one developer in at most three days. Use as few as the work needs, at most ${MAX_STORIES}: a small change is one story. depends_on only when a story truly cannot start before another ends. Say how each standard that matters here is met: read its wording first.`,
    fence('documents', i.brd, 30_000),
    i.feedback ? fence('documents', i.previous, 14_000) : '',
    fence('feedback', i.feedback, 6_000),
    ...sharedBlocks(i.got),
  ]);
  return askJson(chat, SPECS, prompt, SpecSchema, (p) => specProblems(p, i.analysis, i.standards));
}

export const storyDetail = (s: TechSpec['stories'][number]): StoryDetail => ({ description: s.description, project: s.project, size: s.size, requirements: s.requirements, acceptance: s.acceptance, tests: s.tests, dependsOn: s.depends_on });

export function specText(p: TechSpec, about: { id: string; title: string; version: number; brdVersion: number; standardsKnown: number; standardsAgreed: number }): string {
  return [
    `# Tech spec: ${about.title}`,
    `**${about.id}** · version ${about.version} · for the BRD version ${about.brdVersion} · written by the Specs & Architect agent · a draft until the tech lead approves it`,
    '## 1. Approach', p.approach,
    ...(p.architecture ? ['## 2. Architecture', p.architecture.replace(/^#{1,2} /gm, '### ')] : []),
    '## 3. ui/', p.ui.length ? table(['Screen', 'Change', 'States'], p.ui.map((u) => [u.screen, u.change, u.states])) : 'No change.',
    '## 4. api/', p.api.length ? p.api.map((x) => `### \`${x.route.replace(/`/g, '')}\`\n\n${x.what}\n\n- **Who:** ${x.who}\n- **Input:** ${x.input || 'none'}\n- **Output:** ${x.output || 'none'}\n- **Errors:** ${x.errors || 'as the API does today'}`).join('\n\n') : 'No change.',
    '## 5. Data', p.data.length ? table(['Table', 'Use', 'Change', 'Undo'], p.data.map((d) => [d.table, d.use, { none: 'None', new_column: 'New column', new_table: 'New table' }[d.change], d.undo])) : 'No table is touched.',
    '## 6. Decisions', p.decisions.length ? table(['Decision', 'Choice', 'Why'], p.decisions.map((d) => [d.what, d.choice, d.why])) : 'None worth writing down.',
    '## 7. Security', bullets(p.security),
    '## 8. TLE’s standards', `${p.standards.length ? table(['Standard', 'How it is met'], p.standards.map((s) => [s.id, s.how])) : 'None was named.'}\n\n${about.standardsAgreed - about.standardsKnown} of the ${about.standardsAgreed} standards were not checked: their wording is not in FlightDeck.`,
    '## 9. Stories', p.stories.map((s) => `### ${s.id}: ${s.title}\n\n${s.description}\n\n- **Covers:** ${s.requirements.join(', ')}\n- **Waits for:** ${s.depends_on.join(', ') || 'nothing'}\n- **Size:** ${s.size}\n\n${bullets(s.acceptance)}`).join('\n\n'),
    '## 10. Unit tests to write first', p.stories.map((s) => `**${s.id}**\n\n${bullets(s.tests)}`).join('\n\n'),
    '## 11. Risks', bullets(p.risks, 'None found.'),
  ].join('\n\n');
}

export const testPlanText = (p: TechSpec, title: string): string =>
  [`# Test plan: ${title}`, '## In dev', bullets(p.test_plan.dev), '## In UAT', bullets(p.test_plan.uat), '## Load', p.test_plan.load, '## Security', p.test_plan.security, '> The hidden acceptance tests are written apart from this, by the Testing agent, and only QA sees them.'].join('\n\n');
