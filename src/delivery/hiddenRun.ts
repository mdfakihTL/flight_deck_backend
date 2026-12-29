import { createDecipheriv, randomBytes } from 'node:crypto';
import { Script } from 'node:vm';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askJson, dataBlock, fence, joinPrompt, type Asked } from './askAgent.js';
import type { CodeFile } from './coder.js';
import { copiedFrom } from './copiedCode.js';
import { modelOf } from './deliveryRules.js';
import { codeText, countOf, echoes, isSerious, type Findings, type TestCase, type TestResult, type Verdict } from './tester.js';
import { line } from './words.js';

/**
 * The hidden tests, run for real. The Testing agent turns each one into a small program, GitHub Actions runs them
 * against the started project and its database, and the answer comes back sealed: whoever builds never sees a test,
 * not in the repository and not in a log. A test that fails is looked at once more, since the test itself may be wrong.
 */

const TESTER = modelOf('testing');
/** GitHub takes about 65,000 signs with a call that starts a run. */
const MAX_SENT = 60_000;
const MAX_CODE = 60_000;
/** What one agent can write, and one run can go through. */
export const MAX_TRIES_SENT = 40;

/** One hidden test of one story, under a name of its own: two stories may both have a T1. */
export interface Try {
  id: string;
  ref: string;
  test: TestCase;
}
export const triesOf = (stories: readonly { ref: string; tests: readonly TestCase[] }[]): Try[] =>
  stories.flatMap((s) => s.tests.map((test) => ({ ref: s.ref, test }))).map((t, n) => ({ id: `A${n + 1}`, ...t }));

const ProgramSchema = z.object({
  shared: z.string().max(12_000).default(''),
  tests: z.array(z.object({ id: z.string().max(6), code: z.string().max(8_000) })).max(60),
  left_out: z.array(z.object({ id: z.string().max(6), why: line(300) })).max(60).default([]),
});
export type Program = z.output<typeof ProgramSchema>;

const GIVEN = '{ api, db, page, settings, assert }';
const REACHES_OUT = /\b(?:import|require|eval|Function|fetch)\s*\(|\b(?:process|globalThis)\s*[.[]/;
const ASSERTS = /\bassert(?:\.\w+)*\s*\(/;
/** What it does, without what stands in quotes or in a remark: "/api/import" is an address. */
const bare = (code: string): string => code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''").replace(/\/\*[\s\S]*?\*\/|(?<![:'"])\/\/[^\n]*/g, '');
/** Read by the compiler and never started here. */
function doesNotRead(code: string): string | null {
  try {
    new Script(code);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'it cannot be read';
  }
}

export function programProblems(p: Program, tries: readonly Try[]): string[] {
  const named = [...p.tests.map((t) => t.id), ...p.left_out.map((t) => t.id)];
  const each = p.tests.flatMap((t) => {
    const wrong = doesNotRead(`(async (${GIVEN}) => {\n${t.code}\n})`);
    return [
      ...(wrong ? [`${t.id}: this is not JavaScript that can run: ${wrong}`] : []),
      ...(REACHES_OUT.test(bare(t.code)) ? [`${t.id}: use only what you are given (${GIVEN}): no import, require, process or fetch`] : []),
      ...(ASSERTS.test(bare(t.code)) ? [] : [`${t.id} asserts nothing`]),
    ];
  });
  // Together they are one module, and what they share has to fit there too.
  const together = each.length ? null : doesNotRead(`(${moduleOf(p).replace(/^export default /, '').replace(/;\s*$/, '')})`);
  return [
    ...(together ? [`shared: the tests cannot be started with it: ${together}. It may define functions, and it may not await anything itself`] : []),
    ...(REACHES_OUT.test(bare(p.shared)) ? [`shared: use only what you are given (${GIVEN}): no import, require, process or fetch`] : []),
    ...tries.filter((t) => !named.includes(t.id)).map((t) => `${t.id} is neither in tests nor in left_out`),
    ...named.filter((id) => !tries.some((t) => t.id === id)).map((id) => `${id} is not one of the tests`),
    ...named.filter((id, n) => named.indexOf(id) !== n).map((id) => `${id} is there twice`), ...each,
  ];
}

/** As runner/run.mjs starts them. */
export const moduleOf = (p: Program): string =>
  [`export default ({ test, api, db, page, settings, assert }) => {`, p.shared, ...p.tests.map((t) => `test(${JSON.stringify(t.id)}, async () => {\n${t.code}\n});`), '};'].filter(Boolean).join('\n');

const KIT = `Each "code" is the body of an async function. It gets ${GIVEN}, and nothing else:
- await api(method, path, { json, headers, cookies }) calls the started project and gives { status, headers, text, json, cookies }. Redirects are not followed. To stay signed in, hand the "cookies" of the sign-in answer to the next call.
- await db(sql, [values]) asks the project's own Postgres and gives the rows. Use it to prepare what a test needs, and to see what was stored.
- await page() gives a Playwright page at the project's address. Only for what can only be seen on a page; prefer api and db.
- settings holds the environment the project runs with, by name.
- assert is node:assert/strict.`;

export function writeProgram(chat: OpenWebUIClient, i: { tries: readonly Try[]; files: readonly CodeFile[]; paths: readonly string[] }): Promise<Asked<Program>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: turn the hidden acceptance tests into programs. They are run against the started project, on a machine that is thrown away, with an empty Postgres on which only the project’s own migrations and seed ran.',
    'Reply with one JSON object only, no code fence: {"shared": "JavaScript that every test needs, eg a function that signs in, or empty", "tests": [{"id": "A1", "code": "JavaScript"}], "left_out": [{"id": "A2", "why": "why no program can check this here"}]}',
    KIT,
    'Test what the hidden test promises, not what this code happens to do: when the code does something else, the program has to fail. Take addresses, field names, tables, roles and sign-in from the code, and read the files you need with read_code_file: never guess one. Every test stands alone: it makes its own data with names of its own and needs no other test. Leave out only what truly cannot be checked here, eg a message to an outside service.',
    fence('documents', i.tries.map((t) => `${t.id} (${t.ref}, ${t.test.kind}): Given ${t.test.given} When ${t.test.when} Then ${t.test.then}`).join('\n'), 30_000),
    dataBlock('the code of this change', codeText(i.files, 34_000)),
    dataBlock('every file in the repository', i.paths.join('\n').slice(0, 10_000)),
  ]);
  return askJson(chat, TESTER, prompt, ProgramSchema, (p) => programProblems(p, i.tries));
}

// ------------------------------------------------------------------ there and back

export interface Sent { mark: string; key: string; tests: string }
/** Null: too long for GitHub. */
export function pack(p: Program): Sent | null {
  const tests = gzipSync(moduleOf(p)).toString('base64');
  return tests.length > MAX_SENT ? null : { mark: randomBytes(8).toString('hex'), key: randomBytes(32).toString('hex'), tests };
}
const programIn = (tests: string): string => gunzipSync(Buffer.from(tests, 'base64'), { maxOutputLength: 1_000_000 }).toString('utf8').slice(0, MAX_CODE);

const AnswerSchema = z.object({ results: z.array(z.object({ id: z.string().max(10), passed: z.boolean(), error: z.string().max(2_000).optional() })).max(80), server: z.string().max(10_000).default('') });
export type RunAnswer = z.output<typeof AnswerSchema>;
/** What the run says, out of its log. Null: there is no answer in it, or it is not from this run. */
export function answerIn(log: string, key: string): RunAnswer | null {
  const all = log.split('\n').flatMap((l) => /^(?:\S{1,40}Z )?FD-SEALED ([A-Za-z0-9+/=]+)\s*$/.exec(l)?.[1] ?? []);
  return all.reduceRight<RunAnswer | null>((found, sealed) => found ?? opened(sealed, key), null);
}
function opened(sealed: string, key: string): RunAnswer | null {
  try {
    const all = Buffer.from(sealed, 'base64');
    const open = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), all.subarray(0, 12), { authTagLength: 16 });
    open.setAuthTag(all.subarray(12, 28));
    return AnswerSchema.parse(JSON.parse(Buffer.concat([open.update(all.subarray(28)), open.final()]).toString('utf8')));
  } catch {
    return null;
  }
}

const CauseSchema = z.object({ results: z.array(z.object({ id: z.string().max(6), cause: z.enum(['code', 'test', 'cannot_tell']), why: line(400) })).max(60) });
export type Cause = z.output<typeof CauseSchema>['results'][number];

/** `open`: what everybody may read, so repeating it gives nothing away. */
export function causeProblems(c: readonly Cause[], failed: readonly Try[], open: string, files: readonly CodeFile[] = []): string[] {
  const why = c.map((x) => x.why);
  return [
    ...failed.filter((t) => c.filter((x) => x.id === t.id).length !== 1).map((t) => `${t.id} needs exactly one result`),
    ...c.filter((x) => !failed.some((t) => t.id === x.id)).map((x) => `${x.id} is not one of the tests that failed`),
    ...(why.some((w) => /\b[AT]\d{1,3}\b/.test(w)) ? ['never name a test (A1, T1…) in why. Say what the project does wrong'] : []),
    ...(echoes(why, failed.map((t) => t.test), open) ? ['why repeats the words of a hidden test. Say in your own short words what the project does wrong'] : []),
    ...(copiedFrom(why.join('\n'), files) ? ['why is read by people who may not see the code: say it in words, without copying lines of it'] : []),
  ];
}

/** The project does not do what it should, or the program was wrong about the project. */
export function whyItFailed(chat: OpenWebUIClient, i: { failed: readonly (Try & { error: string })[]; tests: string; server: string; files: readonly CodeFile[]; open: string }): Promise<Asked<Cause[]>> {
  const prompt = joinPrompt([
    'REAL RUN. Job: these hidden tests were run against the started project and failed. Say of each whether the code is wrong or the test program is.',
    'Reply with one JSON object only, no code fence: {"results": [{"id": "A1", "cause": "code | test | cannot_tell", "why": "one sentence on what the project does wrong, without repeating the test"}]}',
    '"code": the project does not do what the test promises. "test": the program used an address, a field, a role or data that the project does not have, though the project does what was promised. Read the code before you decide. In "why" never quote or name a hidden test: the people who wrote the code read it.',
    fence('documents', i.failed.map((t) => `${t.id} (${t.ref}): Given ${t.test.given} When ${t.test.when} Then ${t.test.then}`).join('\n'), 24_000),
    dataBlock('what went wrong', i.failed.map((t) => `${t.id}: ${t.error}`).join('\n').slice(0, 10_000)),
    dataBlock('the test programs', programIn(i.tests).slice(0, 22_000)),
    dataBlock('what the project printed meanwhile', i.server.slice(-4_000)),
    dataBlock('the code of this change', codeText(i.files, 24_000)),
  ]);
  return askJson(chat, TESTER, prompt, CauseSchema, (c) => causeProblems(c.results, i.failed, i.open, i.files)).then((a) => ({ ...a, value: a.value.results }));
}

// ------------------------------------------------------------------ what it comes to

const SPLIT = 'Reading the code says it is not met, and a test of the running project says it is. A person must look.';
const DOUBT = 'A test of the running project failed, and it is not clear whether the test or the code is wrong. A person must look.';
/** What a run adds to what reading found. A pass is proof; a failure counts once it is clear that the code is at fault. */
function withOutcome(was: TestResult, passed: boolean, cause: Cause | undefined): TestResult {
  if (passed) return was.verdict === 'not_met' ? { ...was, ran: true, verdict: 'cannot_tell', why: SPLIT } : { ...was, ran: true, verdict: 'met', why: was.verdict === 'met' ? was.why : 'It was run, and it did what it should.' };
  if (cause?.cause === 'code') return { ...was, ran: true, verdict: 'not_met', why: cause.why };
  // A wrong test says nothing about the project: what was read still counts.
  if (cause?.cause === 'test') return was;
  return { ...was, ran: true, ...(was.verdict === 'met' ? { verdict: 'cannot_tell' as const, why: DOUBT } : {}) };
}

export interface Checked { verdict: Verdict; findings: Findings; results: TestResult[] }
export function withRun(was: Checked, tries: readonly Try[], answer: RunAnswer, causes: readonly Cause[]): Checked {
  // `ran` of an earlier round was about earlier code.
  const results = was.results.map(({ ran: _, ...r }): TestResult => {
    const t = tries.find((x) => x.test.id === r.test);
    const got = t && answer.results.find((x) => x.id === t.id);
    return t && got ? withOutcome(r, got.passed, causes.find((c) => c.id === t.id)) : r;
  });
  const { tests, requirements } = countOf(results);
  // A worry that only a person can settle stays one.
  const worry = was.findings.elsewhere === true || (was.verdict === 'unsure' && was.findings.tests.cannotTell === 0);
  const verdict: Verdict = tests.notMet > 0 || was.findings.security.some(isSerious) ? 'fail' : tests.cannotTell > 0 || worry ? 'unsure' : 'pass';
  return { verdict, results, findings: { ...was.findings, tests, requirements } };
}
