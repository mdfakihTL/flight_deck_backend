import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, dataBlock, fence, joinPrompt, type Asked } from './askAgent.js';
import type { CodeFile } from './coder.js';
import { copiedFrom } from './copiedCode.js';
import type { StoryRow } from './deliveryRepo.js';
import { modelOf } from './deliveryRules.js';
import { SECURITY_LIST, sharedBlocks, type Shared } from './shared.js';
import type { Analysis } from './specs.js';
import { line } from './words.js';

/**
 * The Testing agent and its Hidden Test Writer. Before any code, the acceptance tests are written from the BRD, and the
 * build side never sees them. After a code change each test is judged by reading the code. The model proposes; the
 * checks here decide: a "met" must quote code that is really there, in the change or in a file the agent read, and the
 * verdict is worked out from the answers.
 */

const TESTER = modelOf('testing');
const TEST_WRITER = modelOf('hidden-test-writer');

/** A path on the test site, never an address: where it is checked is FlightDeck's to decide. */
const SitePath = z.string().trim().max(200).regex(/^\/(?!\/)[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*$/, 'must be a path like /api/health');

// ------------------------------------------------------------------ the test plan

export const TestCaseSchema = z.object({
  id: z.string().regex(/^T\d{1,3}$/, 'must look like T1'),
  story: z.string().max(20),
  requirement: z.string().max(10),
  kind: z.enum(['acceptance', 'negative', 'permission', 'edge']),
  title: line(160),
  given: line(400),
  when: line(400),
  then: line(400),
});
export type TestCase = z.infer<typeof TestCaseSchema>;

export const SmokeStepSchema = z.object({ name: line(120), path: SitePath, expect_status: z.number().int().min(200).max(499), expect_text: z.string().max(120).default('') });
export const LoadGoalSchema = z.object({
  paths: z.array(SitePath).min(1).max(4),
  users: z.number().int().min(1).max(20),
  seconds: z.number().int().min(5).max(30),
  p95_ms: z.number().int().min(50).max(10_000),
  max_error_rate: z.number().min(0).max(0.2),
  why: line(300),
});
export type SmokeStep = z.infer<typeof SmokeStepSchema>;
export type LoadGoal = z.infer<typeof LoadGoalSchema>;

export const TestPlanSchema = z.object({
  tests: z.array(TestCaseSchema).min(1).max(60),
  smoke: z.array(SmokeStepSchema).min(1, 'needs at least one step').max(8),
  load: LoadGoalSchema,
  uat: z.array(line(300)).min(1, 'needs at least one step').max(12),
  not_testable: z.array(line(300)).max(8).default([]),
});
export type TestPlan = z.infer<typeof TestPlanSchema>;

const PLAN_SHAPE = `{
 "tests": [{"id": "T1", "story": "S1", "requirement": "R1", "kind": "acceptance | negative | permission | edge", "title": "...", "given": "...", "when": "...", "then": "..."}],
 "smoke": [{"name": "what it shows", "path": "/path/on/the/site", "expect_status": 200, "expect_text": "words that must be on the page, or empty"}],
 "load": {"paths": ["/path"], "users": 10, "seconds": 20, "p95_ms": 800, "max_error_rate": 0.01, "why": "why these numbers"},
 "uat": ["one step for the person who accepts the work, in plain words"],
 "not_testable": ["what cannot be tested this way, and why"]
}`;

export function testPlanProblems(p: TestPlan, a: Analysis, stories: readonly StoryRow[]): string[] {
  const ids = p.tests.map((t) => t.id);
  const refs = new Set(stories.map((s) => s.ref));
  const known = new Set(a.requirements.map((r) => r.id));
  const planned = new Set(stories.flatMap((s) => s.detail.requirements ?? []));
  const tested = new Set(p.tests.map((t) => t.requirement));
  return [
    ...(new Set(ids).size !== ids.length ? ['tests: every id must be different'] : []),
    ...p.tests.filter((t) => !refs.has(t.story)).map((t) => `${t.id}: ${t.story} is not a story here`),
    ...p.tests.filter((t) => !known.has(t.requirement)).map((t) => `${t.id}: ${t.requirement} is not a requirement in the BRD`),
    ...a.requirements.filter((r) => r.priority !== 'could' && planned.has(r.id) && !tested.has(r.id)).map((r) => `${r.id} (${r.priority}) has no test`),
    ...stories.filter((s) => !p.tests.some((t) => t.story === s.ref && t.kind === 'acceptance')).map((s) => `${s.ref} has no acceptance test`),
    ...stories.filter((s) => !p.tests.some((t) => t.story === s.ref && t.kind !== 'acceptance')).map((s) => `${s.ref} has no test of what must not happen, who may not do it, or an edge case`),
  ];
}

const storyLines = (s: StoryRow): string =>
  [`${s.ref}: ${s.title}`, s.detail.description ?? '', `Requirements: ${(s.detail.requirements ?? []).join(', ') || 'none given'}`, ...(s.detail.acceptance ?? []).map((c, i) => `  Criterion ${i + 1}: ${c}`)].filter(Boolean).join('\n');

export function writeTestPlan(chat: OpenWebUIClient, i: { brd: string; analysis: Analysis; stories: readonly StoryRow[]; shared: Shared }): Promise<Asked<TestPlan>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: write the hidden acceptance tests, before any code exists.',
    `Reply with one JSON object only, no code fence, in this shape:\n${PLAN_SHAPE}`,
    'Every must and should requirement that a story builds has a test. Every story has an acceptance test and at least one test of what must not happen, who may not do it, or an edge case. Test what the BRD promises, not how it might be built. The smoke test is at most five pages or addresses that open with a plain GET and no sign-in; use only paths that <memory> or <documents> name, and otherwise "/". The load test is small: it runs against the test site only.',
    fence('documents', i.brd, 26_000),
    fence('documents', i.stories.map(storyLines).join('\n\n'), 20_000),
    ...sharedBlocks(i.shared),
  ]);
  return askJson(chat, TEST_WRITER, prompt, TestPlanSchema, (p) => testPlanProblems(p, i.analysis, i.stories));
}

const KIND_WORDS: Readonly<Record<TestCase['kind'], string>> = { acceptance: 'Works as asked', negative: 'Must not happen', permission: 'Who may do it', edge: 'Edge case' };

/** The plan as a document. Written by code, so nothing is ever left out. */
export function testPlanText(p: TestPlan, about: { id: string; title: string; version: number; brdVersion: number; stories: readonly StoryRow[] }): string {
  const byStory = about.stories.map((s) => {
    const tests = p.tests.filter((t) => t.story === s.ref);
    return [`### ${s.ref}: ${s.title}`, ...tests.map((t) => `**${t.id} · ${t.title}** (${KIND_WORDS[t.kind]}, ${t.requirement})\n\n- Given ${t.given}\n- When ${t.when}\n- Then ${t.then}`)].join('\n\n');
  });
  return [
    `# Hidden acceptance tests: ${about.title}`,
    `${about.id}, version ${about.version}, written from the BRD version ${about.brdVersion} before any code. ${p.tests.length} tests.`,
    '> For QA only. The people and the agent who write the code never see them.',
    ...byStory,
    publicPlanText(p),
  ].join('\n\n');
}

/** The part everybody may read. */
export const publicPlanText = (p: Omit<TestPlan, 'tests'>): string =>
  [
    '## Smoke test',
    p.smoke.map((s) => `- ${s.name}: \`GET ${s.path}\` answers ${s.expect_status}${s.expect_text ? ` and shows “${s.expect_text}”` : ''}`).join('\n'),
    '## Load test',
    `${p.load.users} users for ${p.load.seconds} seconds on ${p.load.paths.map((x) => `\`${x}\``).join(', ')}. It passes when 95 of 100 answers come within ${p.load.p95_ms} ms and at most ${(p.load.max_error_rate * 100).toFixed(1)}% fail. ${p.load.why}`,
    '## How to accept it',
    p.uat.map((u, i) => `${i + 1}. ${u}`).join('\n'),
    ...(p.not_testable.length ? ['## Not covered', p.not_testable.map((x) => `- ${x}`).join('\n')] : []),
  ].join('\n\n');

// ------------------------------------------------------------------ checking a code change

const CodeCheckSchema = z.object({
  results: z.array(z.object({ test: z.string().max(10), verdict: z.enum(['met', 'not_met', 'cannot_tell']), file: z.string().max(300).default(''), quote: z.string().max(1_500).default(''), why: line(500) })).max(60),
  security: z.array(z.object({ severity: z.enum(['critical', 'high', 'medium', 'low']), file: z.string().max(300), quote: z.string().max(1_500).default(''), problem: line(400), fix: line(400) })).max(20).default([]),
  unasked: z.array(z.object({ file: z.string().max(300), what: line(300) })).max(12).default([]),
  summary: line(600),
});
type RawCheck = z.infer<typeof CodeCheckSchema>;

export type Verdict = 'pass' | 'fail' | 'unsure';
export interface TestResult {
  test: string;
  requirement: string;
  title: string;
  verdict: 'met' | 'not_met' | 'cannot_tell';
  file: string;
  quote: string;
  why: string;
  /** It was run against the started project, not only read. */
  ran?: boolean;
}
/** What everybody who may see the code reads. It names requirements, never a hidden test. */
export interface Findings {
  summary: string;
  /** `ran`: how many of them were run against the started project. */
  tests: { met: number; notMet: number; cannotTell: number; total: number; ran?: number };
  /** Requirement by requirement, the worst result of its tests. */
  requirements: { id: string; verdict: TestResult['verdict']; why: string }[];
  security: RawCheck['security'];
  unasked: RawCheck['unasked'];
  /** A serious worry about code outside this change. The summary names it, and only a person can settle it. */
  elsewhere?: boolean;
}

const squeeze = (s: string): string => s.replace(/\s+/g, ' ').trim();
/** The quoted code is really in that file, whatever its indentation. */
export function isInFile(quote: string, path: string, files: readonly CodeFile[]): boolean {
  const q = squeeze(quote);
  return q.length >= 4 && files.some((f) => f.path === path && squeeze(f.content).includes(q));
}

/** This many words in a row are never the same by chance. */
const ECHO = 7;
const runsOf = (text: string): string[] => {
  const w = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return w.slice(0, Math.max(0, w.length - ECHO + 1)).map((_, i) => w.slice(i, i + ECHO).join(' '));
};
/** Words of a hidden test that are not also in the story, which everybody may read. */
export function echoes(said: readonly string[], tests: readonly TestCase[], open: string): boolean {
  const known = new Set(runsOf(open));
  const hidden = new Set(tests.flatMap((t) => [t.title, t.given, t.when, t.then, `${t.given} ${t.when} ${t.then}`]).flatMap(runsOf).filter((x) => !known.has(x)));
  return said.some((s) => runsOf(s).some((x) => hidden.has(x)));
}

/** All that goes on to the people and the agent who write the code. */
const passedOn = (c: RawCheck): string[] => [c.summary, ...c.results.map((r) => r.why), ...c.security.flatMap((s) => [s.problem, s.fix]), ...c.unasked.map((u) => u.what)];

/** What may be quoted: this change, and the other files the agent opened. A file of this change counts only as this change has it. */
const quotable = (files: readonly CodeFile[], also: readonly CodeFile[]): CodeFile[] => [...files, ...also.filter((f) => !files.some((x) => x.path === f.path))];

/** The file an agent means, when it leaves out the start of the path. Unknown or unclear: as it wrote it. */
function pathIn(path: string, known: readonly CodeFile[]): string {
  if (known.some((f) => f.path === path)) return path;
  const end = path.replace(/^(\.?\/)+/, '');
  const like = [...new Set(known.map((f) => f.path).filter((p) => p === end || p.endsWith(`/${end}`)))];
  return end && like.length === 1 && like[0] ? like[0] : path;
}
const withPaths = (c: RawCheck, known: readonly CodeFile[]): RawCheck => ({
  ...c,
  results: c.results.map((r) => ({ ...r, file: pathIn(r.file, known) })),
  security: c.security.map((s) => ({ ...s, file: pathIn(s.file, known) })),
  unasked: c.unasked.map((u) => ({ ...u, file: pathIn(u.file, known) })),
});

/** What is wrong with a quote: the file, or the words. The agent can only put right what it is told. */
function noProof(path: string, files: readonly CodeFile[], known: readonly CodeFile[]): string {
  if (!known.some((f) => f.path === path)) return `${path.slice(0, 200) || 'no file'} is neither in this change nor a file you read whole with read_code_file: name the file the code is in`;
  return `these words are not in ${path}${files.some((f) => f.path === path) ? ' as this change has it' : ''}: quote the exact code`;
}

/** Quotes that are not there. `known`: this change, and what else the agent read. */
const proofProblems = (c: RawCheck, files: readonly CodeFile[], known: readonly CodeFile[]): string[] => [
  ...c.results.filter((r) => r.verdict === 'met' && !isInFile(r.quote, r.file, known)).map((r) => `${r.test}: "met" needs a quote from the code, and ${noProof(r.file, files, known)}. Or say cannot_tell`),
  ...c.security.filter((s) => !isInFile(s.quote, s.file, known)).map((s) => `security, ${s.file.slice(0, 200)}: keep this worry, but ${noProof(s.file, files, known)}`),
];

/** Everything else that an answer must keep to, with or without proof. */
function answerProblems(c: RawCheck, tests: readonly TestCase[], files: readonly CodeFile[], open: string, known: readonly CodeFile[]): string[] {
  const given = c.results.map((r) => r.test);
  return [
    ...tests.filter((t) => !given.includes(t.id)).map((t) => `${t.id} has no result`),
    ...given.filter((g, i) => given.indexOf(g) !== i).map((g) => `${g} has two results`),
    ...c.results.filter((r) => !tests.some((t) => t.id === r.test)).map((r) => `${r.test} is not one of the tests`),
    ...(passedOn(c).some((t) => /\bT\d{1,3}\b/.test(t)) ? ['never name a test (T1, T2…) in why, summary, problem, fix or what. Say what the code gets wrong'] : []),
    ...(echoes(passedOn(c), tests, open) ? ['why, summary, problem, fix or what repeats the words of a hidden test. Say in your own short words what the code gets wrong'] : []),
    ...c.unasked.filter((u) => !files.some((f) => f.path === u.file)).map((u) => `unasked: ${u.file} is not a file of this change`),
    ...(copiedFrom(passedOn(c).join('\n'), known) ? ['why, summary, problem, fix and what are read by people who may not see the code: say it in words, without copying lines'] : []),
  ];
}

/** `also`: files that are not of this change, and that the agent opened while it judged. */
export function codeCheckProblems(raw: RawCheck, tests: readonly TestCase[], files: readonly CodeFile[], open = '', also: readonly CodeFile[] = []): string[] {
  const known = quotable(files, also);
  const c = withPaths(raw, known);
  return [...answerProblems(c, tests, files, open, [...files, ...also]), ...proofProblems(c, files, known)];
}

const NOT_SHOWN = 'The Testing agent thinks so, but could not show the code that does it. A person must look.';
/**
 * Asked every time and still without proof. Then "met" becomes a question for a person, so nothing counts as met that
 * was not shown, and one bad quote does not hold up the request. A security worry stays, without its quote.
 */
const withoutProof = (c: RawCheck, known: readonly CodeFile[]): RawCheck => ({
  ...c,
  results: c.results.map((r) => (r.verdict === 'met' && !isInFile(r.quote, r.file, known) ? { ...r, verdict: 'cannot_tell' as const, file: '', quote: '', why: NOT_SHOWN } : r)),
  security: c.security.map((s) => (isInFile(s.quote, s.file, known) ? s : { ...s, quote: '' })),
});

const WORST = { met: 0, cannot_tell: 1, not_met: 2 } as const;

export const isSerious = (s: { severity: string }): boolean => s.severity === 'critical' || s.severity === 'high';

/** How many tests are met, and requirement by requirement the worst of its tests. */
export function countOf(results: readonly TestResult[]): Pick<Findings, 'tests' | 'requirements'> {
  const count = (v: TestResult['verdict']): number => results.filter((r) => r.verdict === v).length;
  const ran = results.filter((r) => r.ran).length;
  const requirements = [...new Set(results.map((r) => r.requirement))].map((id) => {
    const worst = results.filter((r) => r.requirement === id).reduce((a, b) => (WORST[b.verdict] > WORST[a.verdict] ? b : a));
    return { id, verdict: worst.verdict, why: worst.verdict === 'met' ? '' : worst.why };
  });
  return { tests: { met: count('met'), notMet: count('not_met'), cannotTell: count('cannot_tell'), total: results.length, ...(ran ? { ran } : {}) }, requirements };
}

/**
 * The verdict, by rule. A worry about a file that is not in this change cannot send the story back: its author did not
 * write that file. It is written into the evidence, and a serious one means that a person must look.
 */
export function judge(c: RawCheck, tests: readonly TestCase[], files: readonly CodeFile[]): { verdict: Verdict; findings: Findings; results: TestResult[] } {
  const results = tests.map((t): TestResult => {
    const r = c.results.find((x) => x.test === t.id);
    return { test: t.id, requirement: t.requirement, title: t.title, verdict: r?.verdict ?? 'cannot_tell', file: r?.file ?? '', quote: r?.quote ?? '', why: r?.why ?? 'No result.' };
  });
  const { tests: counted, requirements } = countOf(results);
  const ours = c.security.filter((s) => files.some((f) => f.path === s.file));
  const elsewhere = c.security.filter((s) => !ours.includes(s));
  const summary = [c.summary, ...elsewhere.map((s) => `A ${s.severity} worry about ${s.file.slice(0, 200)}, which is not part of this change: ${s.problem}${isSerious(s) ? ' A person must look.' : ''}`)].join(' ');
  const verdict: Verdict = counted.notMet > 0 || ours.some(isSerious) ? 'fail' : counted.cannotTell > 0 || tests.length === 0 || elsewhere.some(isSerious) ? 'unsure' : 'pass';
  return { verdict, results, findings: { summary, tests: counted, requirements, security: ours, unasked: c.unasked, ...(elsewhere.some(isSerious) ? { elsewhere: true } : {}) } };
}

/** What the Coding agent hears when its code goes back: what is wrong, never the test that found it. */
export const feedbackFrom = (f: Findings): string =>
  [
    ...f.requirements.filter((r) => r.verdict === 'not_met').map((r) => `${r.id} is not met: ${r.why}`),
    ...f.security.filter(isSerious).map((s) => `Unsafe (${s.severity}) in ${s.file}: ${s.problem} Fix: ${s.fix}`),
    ...f.unasked.map((u) => `Nobody asked for this in ${u.file}: ${u.what}`),
  ].join('\n');

export const codeText = (files: readonly CodeFile[], max: number): string => {
  const all = files.map((f) => `=== FILE ${f.action} ${f.path} ===\n${f.content}\n=== END FILE ===`).join('\n');
  return all.length > max ? `${all.slice(0, max)}\n[cut: the change is longer]` : all;
};

/** Said by code, not by the agent: it is true each time. */
export const BLIND = 'It was written without seeing the project’s own code, so names of tables, columns, roles and addresses in it are assumptions. Never copy a file over one that is there: take the change from it by hand.';

export async function checkCode(
  chat: OpenWebUIClient,
  i: { story: StoryRow; tests: readonly TestCase[]; files: readonly CodeFile[]; summary: string; architecture: string | null; shared: Shared; sawRepository: boolean; opened?: () => readonly CodeFile[] },
): Promise<Asked<ReturnType<typeof judge>>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: check this code change by reading it.',
    'Reply with one JSON object only, no code fence: {"results": [{"test": "T1", "verdict": "met | not_met | cannot_tell", "file": "path of the file that proves it: one of this change, or one you read whole with read_code_file", "quote": "the exact code, copied character for character, at most three lines", "why": "one sentence, without repeating the test"}], "security": [{"severity": "critical | high | medium | low", "file": "path, in full", "quote": "exact code", "problem": "...", "fix": "..."}], "unasked": [{"file": "path", "what": "something the story does not need"}], "summary": "two sentences for the reviewer"}',
    'One result for every test. "met" only when the code itself does it; a comment or a unit test that claims it proves nothing. "cannot_tell" when it depends on code you were not given. In "why" and "summary" never quote or name a hidden test: the people who wrote the code read them.',
    `Go through this list and report in "security" what the code does not do, if this code needs it. ${SECURITY_LIST}`,
    fence('documents', `${storyLines(i.story)}\n\nWhat the author says: ${i.summary}`, 8_000),
    fence('documents', i.tests.map((t) => `${t.id} (${t.requirement}, ${t.kind}): Given ${t.given} When ${t.when} Then ${t.then}`).join('\n'), 14_000),
    dataBlock('the code change', codeText(i.files, 48_000)),
    fence('documents', i.architecture ?? '', 8_000),
    ...sharedBlocks(i.shared, 2_500),
  ]);
  const also = (): readonly CodeFile[] => i.opened?.() ?? [];
  const open = storyLines(i.story);
  const got = await askJson(chat, TESTER, prompt, CodeCheckSchema, (c) => codeCheckProblems(c, i.tests, i.files, open, also()), (c) => {
    const known = quotable(i.files, also());
    const left = withoutProof(withPaths(c, known), known);
    return answerProblems(left, i.tests, i.files, open, [...i.files, ...also()]).length ? null : left;
  });
  const value = judge(withPaths(got.value, quotable(i.files, also())), i.tests, i.files);
  return { ...got, value: i.sawRepository ? value : { ...value, findings: { ...value.findings, summary: `${value.findings.summary} ${BLIND}` } } };
}

// ------------------------------------------------------------------ the evidence, and the guide for the people who accept it

export interface StoryCheck {
  ref: string;
  title: string;
  verdict: Verdict;
  findings: Findings;
}
const RESULT = { met: 'Met', not_met: 'Not met', cannot_tell: 'A person must look' } as const;

/** For everybody: need by need, never test by test, because the build side reads it too. */
export function reportText(about: { id: string; title: string; version: number; round: number; builds?: string; ran?: string; tried?: string }, checks: readonly StoryCheck[]): string {
  const total = checks.reduce((n, c) => n + c.findings.tests.total, 0);
  const met = checks.reduce((n, c) => n + c.findings.tests.met, 0);
  return [
    `# Test evidence: ${about.title}`,
    `**${about.id}** · version ${about.version} · ${met} of ${total} hidden acceptance tests met`,
    `> ${about.tried ?? 'The Testing agent read the code against the hidden tests, and ran none of them.'} FlightDeck has no dev or UAT environment of this application: run the test plan there before you accept.`,
    ...(about.ran ? [`**${about.ran}**`] : []),
    ...(about.builds ? [`**${about.builds}** That is what the repository’s own checks say.`] : []),
    ...checks.flatMap((c) => [
      `## ${c.ref}: ${c.title}`,
      c.findings.summary,
      c.findings.requirements.length ? `| Need | Result | Why |\n|---|---|---|\n${c.findings.requirements.map((r) => `| ${r.id} | ${RESULT[r.verdict]} | ${r.why.replace(/\|/g, '/') || '–'} |`).join('\n')}` : 'There was nothing to check it against.',
      ...(c.findings.unasked.length ? [`Nobody asked for:\n${c.findings.unasked.map((u) => `- \`${u.file}\`: ${u.what}`).join('\n')}`] : []),
    ]),
  ].join('\n\n');
}

const GuideSchema = z.object({ steps: z.array(z.object({ do: line(300), see: line(300) })).min(2).max(10), ask: z.array(line(200)).max(5).default([]) });
export type UatGuide = z.output<typeof GuideSchema>;

export function writeGuide(chat: OpenWebUIClient, i: { title: string; needs: string; uat: readonly string[]; report: string }): Promise<Asked<UatGuide>> {
  return askJson(chat, modelOf('uat-guide'), joinPrompt([
    'REAL RUN. Job: write the “how to check it” guide for the person who asked.',
    'Reply with one JSON object only, no code fence: {"steps": [{"do": "one thing to do", "see": "what they should see"}], "ask": ["a question they should be able to answer yes to"]}',
    'They are not technical and have ten minutes. Start where they start their day. No codes, no file names, no technical words. Include one thing that must not work, if there is one.',
    fence('documents', `${i.title}\n\n${i.needs}`, 12_000),
    fence('documents', i.uat.join('\n'), 4_000),
  ]), GuideSchema);
}
export const guideText = (g: UatGuide, title: string): string =>
  [`# How to check it: ${title}`, 'Do this on the test site, once your team has put it there.', g.steps.map((s, i) => `${i + 1}. ${s.do}\n   You should see: ${s.see}`).join('\n'), ...(g.ask.length ? ['Then ask yourself:', g.ask.map((a) => `- ${a}`).join('\n')] : []), 'All fine: press **Accept**. Anything else: press **Found a problem** and say what you saw.'].join('\n\n');
