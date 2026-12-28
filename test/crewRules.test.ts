import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { loadWords, percentile, runLoad, runSmoke, smokeWords } from '../src/checks/run.js';
import { createGitHubHost } from '../src/delivery/githubHome.js';
import { codeProblems, readFilesOf, type CodeChange, type CodeFile } from '../src/delivery/coder.js';
import { releasePlanProblems, ReleasePlanSchema } from '../src/delivery/devops.js';
import type { Analysis } from '../src/delivery/specs.js';
import type { StoryRow } from '../src/delivery/deliveryRepo.js';
import { isPrivate, isTestFile } from '../src/delivery/repoRules.js';
import { ALIKE, likeness, wordsOf } from '../src/delivery/similar.js';
import { codeCheckProblems, feedbackFrom, isInFile, judge, testPlanProblems, TestPlanSchema, type TestCase } from '../src/delivery/tester.js';
import { brd as analysis, releasePlan, testPlan } from './deliveryFakes.js';

const story = (over: Partial<StoryRow> = {}): StoryRow => ({ ref: 'S1', title: 'Send the reminder', status: 'doing', detail: { acceptance: ['It is sent'], requirements: ['R1'] }, ...over }) as StoryRow;
const file = (path: string, content: string, action: CodeFile['action'] = 'new'): CodeFile => ({ path, content, action });
const good: CodeChange = {
  summary: 's', notes: [], packages: [], covers: [{ criterion: 1, test: 'sends one' }],
  files: [file('src/a.ts', 'export const a = 1;\n'), file('src/a.test.ts', "it('sends one', () => undefined);\n")],
};
const problems = (over: Partial<CodeChange>, repo: Parameters<typeof codeProblems>[2] = null): string => codeProblems({ ...good, ...over }, story(), repo).join('\n');
const withFile = (path: string, content = 'export const x = 12345;\n'): string => problems({ files: [...good.files, file(path, content)] });

describe('what the Coding agent may hand in', () => {
  it('reads whole files, with or without a code fence', () => {
    const reply = '{}\n=== FILE new src/a.ts ===\n```ts\nconst a = 1;\n```\n=== END FILE ===\nwords\n=== FILE change src/b.ts ===\nconst b = "=== not a mark";\n=== END FILE ===';
    expect(readFilesOf(reply)).toEqual({ files: [file('src/a.ts', 'const a = 1;\n'), file('src/b.ts', 'const b = "=== not a mark";\n', 'change')], cut: null });
  });

  it.each([
    ['a space after the mark', '=== FILE new src/a.ts === \nconst a = 1;\n=== END FILE === '],
    ['the word FILE left out', '=== NEW src/a.ts ===\nconst a = 1;\n=== END FILE ==='],
    ['the word FILE at the wrong place', '=== NEW FILE: src/a.ts ===\nconst a = 1;\n=== END FILE ==='],
    ['bold marks', '**=== FILE new src/a.ts ===**\nconst a = 1;\n**=== END FILE ===**'],
    ['no word for new', '=== FILE src/a.ts ===\r\nconst a = 1;\r\n=== END FILE ===\r\n'],
    ['no end before the next file', '=== FILE new src/a.ts ===\nconst a = 1;\n=== FILE new src/z.ts ===\nconst z = 1;\n=== END FILE ==='],
  ])('reads marks that are not drawn exactly: %s', (_, reply) => expect(readFilesOf(reply).files[0]).toEqual(file('src/a.ts', 'const a = 1;\n')));

  it('reads a change without the word FILE, with brackets in its path, and takes no comment for a mark', () => {
    const reply = '{"summary": "x"}\n=== CHANGE jest.config.js ===\n# === New section ===\n=== New rules ===\nmodule.exports = {};\n=== END FILE ===\n=== NEW src/app/(dashboard)/plan/page.tsx ===\nconst a = 1;\n=== END FILE ===';
    expect(readFilesOf(reply)).toEqual({ files: [file('jest.config.js', '# === New section ===\n=== New rules ===\nmodule.exports = {};\n', 'change'), file('src/app/(dashboard)/plan/page.tsx', 'const a = 1;\n')], cut: null });
  });

  it('knows an answer that stops in the middle of a file', () => {
    expect(readFilesOf('{}\n=== FILE new src/a.ts ===\nconst a = 1;\n=== END FILE ===\n=== FILE new src/b.ts ===\nconst b')).toEqual({ files: [file('src/a.ts', 'const a = 1;\n')], cut: 'src/b.ts' });
  });

  it('takes a finished change with a unit test for every criterion', () => {
    expect(problems({})).toBe('');
    expect(problems({ files: [good.files[0] as CodeFile] })).toMatch(/no unit test file/);
    expect(problems({ covers: [{ criterion: 1, test: 'something else' }] })).toMatch(/no test file has a test named/);
    expect(codeProblems(good, story({ detail: { acceptance: ['a', 'b'] } }), null).join()).toMatch(/criterion 2 has no unit test/);
    expect(problems({ files: [] })).toMatch(/no files/);
    expect(['a.test.ts', 'tests/Feature/FeeTest.php', 'x/fee_test.dart', 'src/fee.ts'].map(isTestFile)).toEqual([true, true, true, false]);
  });

  it.each(['../secrets.ts', '/etc/passwd', 'src/../../x.ts', 'C:\\x.ts'])('keeps every path inside the repository: %s', (path) => expect(withFile(path)).toMatch(/inside the repository/));
  it('lets the first story of a new project name many packages, and other stories only a few', () => {
    const packages = Array.from({ length: 14 }, (_, i) => ({ name: `package-${i}`, why: 'The first stones need it.' }));
    const repo = { paths: new Set(['README.md']), read: [] };
    expect(problems({ packages }, { ...repo, fresh: true })).toBe('');
    expect(problems({ packages }, repo)).toMatch(/14 new packages is too many for one story: at most 8/);
    expect(problems({ packages: Array.from({ length: 31 }, () => ({ name: 'x', why: 'y' })) }, { ...repo, fresh: true })).toMatch(/at most 30/);
  });

  it.each(['.github/workflows/x.yml', '.env', 'app/.env.production', 'package-lock.json', 'keys/server.pem', 'buildspec.yml', 'vendor/x.php', 'package.json', 'api/composer.json', 'poetry.lock', 'Cargo.lock', 'Dockerfile', 'azure-pipelines.yml', '.husky/pre-commit'])('leaves pipelines, secrets and lock files to people: %s', (path) => expect(withFile(path)).toMatch(/are for people/));
  it.each(['// ... existing code', 'TODO: implement the rest', '// rest of the function'])('refuses unfinished files: %s', (line) => expect(withFile('src/x.ts', `const x = 1;\n${line}\n`)).toMatch(/left out or still to do/));
  it.each(['const k = "AKIAABCDEFGHIJKLMNOP";', "password: 'correct-horse'", 'postgres://me:secret123@db/x', 'KEY = os.getenv("WEBHOOK_SECRET", "default-key")', "'key' => env('MAIL_API_KEY', 'abc'),", "const t = process.env.JWT_SECRET || 'dev';"])('refuses anything that looks like a secret', (line) => expect(withFile('src/x.ts', `${line}\n`)).toMatch(/password or a key/));
  it.each(['url = os.getenv("API_URL", "http://x")', "const t = process.env.JWT_SECRET;", "env('MAIL_API_KEY', '')", 'os.getenv("WEBHOOK_SECRET", "")'])('allows a setting without a secret to fall back on: %s', (line) => expect(withFile('src/x.ts', `${line}\n`)).toBe(''));
  it('allows an example env file and made-up passwords in tests', () => {
    expect(withFile('.env.example', 'REMINDER_DAYS=3\n')).toBe('');
    expect(withFile('src/x.test.ts', "const password = 'correct-horse';\n")).toBe('');
  });
  it('allows a database on the reader’s own computer in tests and examples, and no other', () => {
    const url = (host: string): string => `DATABASE_URL = 'postgresql://test:test@${host}/visitor_log_test'\n`;
    for (const path of ['tests/auth.test.ts', '.env.example']) for (const host of ['localhost:5432', '127.0.0.1']) expect(withFile(path, url(host))).toBe('');
    for (const host of ['db.tle.example:5432', 'localhost.evil.example', '10.0.0.4']) expect(withFile('tests/auth.test.ts', url(host)), host).toMatch(/plainly made up, eg "test-only", or an address on localhost/);
    expect(withFile('src/db.ts', url('localhost:5432'))).toMatch(/Read it from a setting/);
    expect(withFile('tests/auth.test.ts', `${url('localhost')}const k = 'AKIAABCDEFGHIJKLMNOP';\n`)).toMatch(/shape of a real key/);
  });

  it.each(['.env', 'api/.env.live', 'credentials.json', 'infra/prod.tfvars', 'keys/id_rsa', 'src/secrets/mail.php', 'credentials.local.json', 'firebase-service-account.json'])('never sees where secrets live: %s', (path) => expect(isPrivate(path)).toBe(true));
  it.each(['.env.example', 'src/auth/password.ts', 'docs/credentials-policy.md', 'src/key.ts'])('still reads ordinary files: %s', (path) => expect(isPrivate(path)).toBe(false));

  it('may only replace a file it was given', () => {
    const repo = { paths: new Set(['src/a.ts', 'src/b.ts']), read: [file('src/b.ts', 'old')] };
    expect(problems({}, repo)).toMatch(/src\/a\.ts is there already/);
    expect(problems({ files: [file('src/b.ts', 'export const b = 2;\n', 'change'), good.files[1] as CodeFile] }, repo)).toBe('');
    expect(problems({ files: [file('src/c.ts', 'export const c = 2;\n', 'change'), good.files[1] as CodeFile] }, repo)).toMatch(/you have not read this file/);
    expect(problems({ files: [file('src/b.ts', 'export const b = 2;\n', 'change'), good.files[1] as CodeFile] })).toMatch(/no repository is connected/);
  });
});

describe('what the Testing agent may say', () => {
  const plan = TestPlanSchema.parse(testPlan);
  const a = analysis() as unknown as Analysis;
  const stories = [story(), story({ ref: 'S2', detail: { requirements: ['R2'] } })];
  const tests = plan.tests.slice(0, 2) as TestCase[];
  const files = [file('src/a.ts', 'if (fee.paid) {\n  return;\n}\nsend(fee);\n')];
  const met = { test: 'T1', verdict: 'met' as const, file: 'src/a.ts', quote: 'send(fee);', why: 'It sends.' };
  const read = (over: object = {}) => ({ results: [met, { ...met, test: 'T2', quote: 'if (fee.paid) { return; }' }], security: [], unasked: [], summary: 'Fine.', ...over });

  it('has a test for all that was promised, and one of what must not happen', () => {
    expect(testPlanProblems(plan, a, stories)).toEqual([]);
    expect(testPlanProblems({ ...plan, tests: plan.tests.slice(0, 1) }, a, stories).join('\n')).toMatch(/R2 \(should\) has no test[\s\S]*S2 has no acceptance test[\s\S]*S1 has no test of what must not happen/);
    expect(testPlanProblems({ ...plan, tests: [...plan.tests, { ...(plan.tests[0] as TestCase), story: 'S9', requirement: 'R9' }] }, a, stories).join('\n')).toMatch(/every id must be different[\s\S]*S9 is not a story[\s\S]*R9 is not a requirement/);
  });

  it.each(['https://evil.example/', '//evil.example', 'healthz', '/a b'])('smoke-tests paths, never addresses: %s', (path) => {
    expect(TestPlanSchema.safeParse({ ...testPlan, smoke: [{ ...testPlan.smoke[0], path }] }).success).toBe(false);
  });

  it('proves every "met" with code that is really there', () => {
    expect(codeCheckProblems(read(), tests, files)).toEqual([]);
    expect(isInFile('if (fee.paid) {   return; }', 'src/a.ts', files)).toBe(true);
    expect(codeCheckProblems(read({ results: [{ ...met, quote: 'sendNothing()' }] }), tests, files).join('\n')).toMatch(/T2 has no result[\s\S]*"met" needs a quote/);
    expect(codeCheckProblems(read({ summary: 'T2 is not met.' }), tests, files).join()).toMatch(/never name a test/);
    expect(codeCheckProblems(read({ security: [{ severity: 'high', file: 'src/a.ts', quote: 'eval(x)', problem: 'p', fix: 'f' }] }), tests, files).join()).toMatch(/quote the exact code/);
  });

  it('never passes on the words of a hidden test, wherever it puts them', () => {
    const t = { ...(tests[0] as TestCase), given: 'a fee that is due in exactly three days from now', when: 'the job runs', then: 'one message goes out' };
    const said = (over: object, open = ''): string => codeCheckProblems(read(over), [t, tests[1] as TestCase], files, open).join('\n');
    const leak = 'It was given a fee that is due in exactly three days.';
    expect(said({ summary: leak })).toMatch(/repeats the words of a hidden test/);
    expect(said({ results: [{ ...met, why: leak }, { ...met, test: 'T2' }] })).toMatch(/repeats the words/);
    expect(said({ security: [{ severity: 'low', file: 'src/a.ts', quote: 'send(fee);', problem: leak, fix: 'f' }] })).toMatch(/repeats the words/);
    expect(said({ unasked: [{ file: 'src/a.ts', what: leak }] })).toMatch(/repeats the words/);
    // The story says it too, so it is no secret.
    expect(said({ summary: leak }, 'Criterion 1: a fee that is due in exactly three days from now gets a message')).toBe('');
  });

  it('has its verdict worked out by rule', () => {
    expect(judge(read(), tests, files).verdict).toBe('pass');
    expect(judge(read({ results: [met, { ...met, test: 'T2', verdict: 'cannot_tell', why: 'Not given.' }] }), tests, files).verdict).toBe('unsure');
    const bad = judge(read({ results: [met, { ...met, test: 'T2', verdict: 'not_met', why: 'A paid fee gets one too.' }] }), tests, files);
    expect(bad).toMatchObject({ verdict: 'fail', findings: { tests: { met: 1, notMet: 1, total: 2 }, requirements: [{ id: 'R1', verdict: 'not_met' }] } });
    expect(feedbackFrom(bad.findings)).toBe('R1 is not met: A paid fee gets one too.');
    expect(judge(read({ security: [{ severity: 'high', file: 'src/a.ts', quote: 'send(fee);', problem: 'No check', fix: 'Check' }] }), tests, files).verdict).toBe('fail');
    // A story added by hand: nothing to check against is not a pass.
    expect(judge(read({ results: [] }), [], files).verdict).toBe('unsure');
  });
});

describe('what the AWS DevOps agent may plan', () => {
  const plan = ReleasePlanSchema.parse(releasePlan);
  const a = analysis() as unknown as Analysis;
  const said = (over: object): string => releasePlanProblems({ ...plan, ...over }, a).join('\n');
  it('goes through dev, UAT and production, in India, and claims nothing', () => {
    expect(said({})).toBe('');
    expect(said({ steps: plan.steps.slice(0, 2) })).toMatch(/no step for prod/);
    expect(said({ steps: [...plan.steps].reverse() })).toMatch(/dev, then uat, then prod/);
    expect(said({ cost: 'Runs in us-east-1' })).toMatch(/keeps its data in India/);
    expect(said({ cost: 'Runs in ap-south-1' })).toBe('');
    expect(said({ summary: 'The queue has been created.' })).toMatch(/no access to what runs/);
    expect(said({ database: [{ step: 'Add a table', undo: 'Drop it' }] })).toMatch(/no new table or column/);
    expect(releasePlanProblems(plan, { fence: { ...a.fence, new_table: true } }).join()).toMatch(/BRD adds a table/);
  });
});

describe('two requests about the same thing', () => {
  const a = { title: 'Fee reminder on WhatsApp', text: 'Learners forget to pay their fees on time. Send a WhatsApp reminder.' };
  it('share most of their words', () => {
    expect(likeness(a, a)).toBe(1);
    expect(likeness(a, { title: 'WhatsApp reminders for fees', text: 'Send learners a reminder on WhatsApp before the fee is due.' })).toBeGreaterThan(0.5);
    expect(likeness(a, { title: 'New laptops', text: 'The sales team needs ten new laptops.' })).toBeLessThan(0.1);
    expect(likeness(a, { title: '', text: '' })).toBe(0);
    // One word is a guess, not a request.
    expect(likeness({ title: '', text: 'reminder' }, a)).toBeLessThan(ALIKE);
    expect([...wordsOf('The reminders, reminding a reminder')]).toEqual(['remind']);
  });
});

describe('the smoke and the load test', () => {
  const step = { name: 'Home', path: '/', expect_status: 200, expect_text: 'Welcome' };
  const goal = { paths: ['/'], users: 3, seconds: 1, p95_ms: 500, max_error_rate: 0, why: 'x' };
  it('says for each step what is wrong', async () => {
    const answers: Record<string, () => Response> = {
      '/': () => new Response('<h1>welcome</h1>'), '/gone': () => new Response('', { status: 404 }), '/words': () => new Response('nothing'), '/in': () => new Response(null, { status: 302, headers: { location: '/' } }),
      '/away': () => new Response(null, { status: 302, headers: { location: 'https://login.example/x' } }), '/down': () => { throw new TypeError('fetch failed'); },
    };
    const visit = vi.fn(async (url: string | URL | Request) => (answers[new URL(String(url)).pathname] as () => Response)());
    const r = await runSmoke(visit, 'https://uat.example', ['/', '/in', '/gone', '/words', '/away', '/down'].map((path) => ({ ...step, path })));
    expect(r.passed).toBe(false);
    expect(r.steps.map((s) => s.problem)).toEqual([null, null, 'answered 404, not 200', '“Welcome” is not on it', 'it sends people on to https://login.example, which is not checked', 'could not be reached']);
    expect(visit.mock.calls.every(([url]) => String(url).startsWith('https://uat.example/'))).toBe(true);
    expect(smokeWords('https://uat.example', r)).toMatch(/failed: Home \(\/gone\) answered 404/);
    expect(smokeWords('x', { passed: true, steps: r.steps.slice(0, 2) })).toMatch(/passed: 2 of 2/);
  });

  it('measures how fast answers come and how many fail', async () => {
    expect([percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), percentile([1, 2, 3, 4], 0.5), percentile([], 0.95)]).toEqual([10, 2, 0]);
    const ok = await runLoad(async () => new Response('x'), 'https://uat.example', goal, { pauseMs: 20 });
    expect(ok).toMatchObject({ passed: true, failed: 0, users: 3, seconds: 1, problems: [] });
    expect(ok.requests).toBeGreaterThan(20);
    let n = 0;
    const bad = await runLoad(async () => new Response('x', { status: (n += 1) % 2 ? 200 : 503 }), 'https://uat.example', { ...goal, users: 500, seconds: 1 }, { pauseMs: 50 });
    expect(bad).toMatchObject({ passed: false, users: 20 });
    expect(loadWords('x', bad)).toMatch(/failed: \d+ requests from 20 users in 1 seconds[\s\S]*50\.\d% failed; at most 0\.0% may|failed/);
    const slow = await runLoad(async () => { await new Promise((r) => setTimeout(r, 60)); return new Response('x'); }, 'https://uat.example', { ...goal, p95_ms: 50 }, { pauseMs: 20 });
    expect(slow.problems[0]).toMatch(/the goal is 50 ms/);
  });
});

describe('the link to GitHub', () => {
  type Call = { method: string; path: string; body: Record<string, unknown> | null };
  const github = (answers: Record<string, unknown>) => {
    const calls: Call[] = [];
    const host = createGitHubHost({ repo: 'tle/alumni', token: 'tok', baseBranch: 'main' }, async (url, init) => {
      const path = String(url).replace('https://api.github.com/repos/tle/alumni', '');
      const method = init?.method ?? 'GET';
      calls.push({ method, path, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
      const a = answers[`${method} ${path}`];
      return a === undefined ? new Response('{"message":"Not Found"}', { status: 404 }) : a instanceof Response ? a : Response.json(a);
    });
    return { host, calls };
  };
  const change = { branch: 'feature/REQ-1001-S1', from: 'base1', message: 'feat(REQ-1001): S1 Send the reminder', files: [file('src/a.ts', 'x\n')] };
  const pull = { branch: 'feature/REQ-1001-S1', title: 'S1', body: 'b', draft: true };
  const writes = { 'POST /git/trees': { sha: 'tree1' }, 'POST /git/commits': { sha: 'commit1' }, 'POST /git/refs': {}, 'POST /pulls': { html_url: 'https://github.com/tle/alumni/pull/1' }, 'GET /pulls?state=open&head=tle%3Afeature%2FREQ-1001-S1': [] };

  it('lists and reads source files, not pictures or packages', async () => {
    const { host } = github({
      'GET /git/ref/heads/main': { object: { sha: 'c1' } },
      'GET /git/trees/c1?recursive=1': { tree: [{ type: 'blob', path: 'src/a.ts' }, { type: 'blob', path: 'logo.png' }, { type: 'blob', path: 'node_modules/x/i.js' }, { type: 'blob', path: '.env' }, { type: 'blob', path: 'poetry.lock' }, { type: 'tree', path: 'src' }] },
      'GET /contents/src/mail.ts?ref=c1': { type: 'file', size: 60, content: Buffer.from('const key = "AKIAABCDEFGHIJKLMNOP";').toString('base64') },
      'GET /contents/.env?ref=c1': { type: 'file', size: 5, content: Buffer.from('A=b').toString('base64') },
      'GET /contents/src/a.ts?ref=c1': { type: 'file', size: 5, content: Buffer.from('hello').toString('base64') },
      'GET /contents/big.ts?ref=c1': { type: 'file', size: 9_000_000, content: '' },
    });
    expect(await host.tree()).toEqual({ commit: 'c1', paths: ['src/a.ts'], taken: ['src/a.ts', 'logo.png', 'node_modules/x/i.js', '.env', 'poetry.lock'] });
    expect(await host.read('.env', 'c1')).toBeNull();
    expect(await host.read('src/mail.ts', 'c1')).toBeNull();
    expect(await host.read('src/a.ts', 'c1')).toBe('hello');
    expect(await host.read('big.ts', 'c1')).toBeNull();
    expect(await host.read('gone.ts', 'c1')).toBeNull();
  });

  it('works on a branch of its own and opens one pull request, and never forces', async () => {
    const { host, calls } = github(writes);
    await host.commit(change);
    expect(await host.openPull(pull)).toBe('https://github.com/tle/alumni/pull/1');
    expect(calls.find((c) => c.path === '/git/refs')?.body).toEqual({ ref: 'refs/heads/feature/REQ-1001-S1', sha: 'commit1' });
    expect(calls.find((c) => c.path === '/pulls')?.body).toMatchObject({ draft: true, base: 'main', head: 'feature/REQ-1001-S1' });
    await expect(host.commit({ ...change, branch: 'main' })).rejects.toThrow(/never writes to the base branch/);
  });

  it('adds to its own branch and to the pull request that is open already', async () => {
    const { host, calls } = github({
      ...writes, 'GET /git/ref/heads/feature/REQ-1001-S1': { object: { sha: 'old1' } }, 'PATCH /git/refs/heads/feature/REQ-1001-S1': {},
      'GET /git/commits/old1': { message: 'chore(REQ-1001): spec pack\n\nMade-by: FlightDeck' }, 'GET /contents/.pipeline/a.md?ref=old1': { type: 'file', size: 1, content: '' },
      'GET /pulls?state=open&head=tle%3Afeature%2FREQ-1001-S1': [{ html_url: 'https://github.com/tle/alumni/pull/9', number: 9 }], 'PUT /pulls/9/merge': {}, 'GET /compare/main...old1': { ahead_by: 1 },
    });
    expect(await host.commit({ ...change, remove: ['.pipeline/a.md', '.pipeline/gone.md'] })).toBe('commit1');
    expect(calls.find((c) => c.path === '/git/trees')?.body?.tree).toEqual([{ path: 'src/a.ts', mode: '100644', type: 'blob', content: 'x\n' }, { path: '.pipeline/a.md', mode: '100644', type: 'blob', sha: null }]);
    expect(await host.openPull(pull)).toBe('https://github.com/tle/alumni/pull/9');
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ sha: 'commit1', force: false });
    await host.merge(change.branch, 'old1', 'REQ-1001: S1');
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', path: '/pulls/9/merge', body: { sha: 'old1' } });
    await expect(host.merge(change.branch, 'seen-before', 'x')).rejects.toMatchObject({ status: 409 });
  });

  it('reads what somebody pushed by hand, without the spec pack and without secrets', async () => {
    const { host } = github({
      'GET /git/ref/heads/feature/x': { object: { sha: 'h1' } }, 'GET /compare/main...h1': { files: [{ filename: 'src/a.ts', status: 'added' }, { filename: '.pipeline/REQ-1/prd.md', status: 'added' }, { filename: '.env', status: 'added' }, { filename: 'old.ts', status: 'removed' }] },
      'GET /contents/src/a.ts?ref=h1': { type: 'file', size: 5, content: Buffer.from('hello').toString('base64') },
    });
    expect(await host.changes('feature/x')).toEqual({ head: 'h1', files: [{ action: 'new', path: 'src/a.ts', content: 'hello' }], unread: [{ path: '.env', secret: true }] });
    expect(await host.changes('nope')).toBeNull();
  });

  it('knows where a branch began, and whether anybody else worked on it', async () => {
    const own = { commit: { message: 'feat: x\n\nMade-by: FlightDeck' } };
    const origin = async (commits: object[], total = commits.length) =>
      github({ 'GET /git/ref/heads/feature/x': { object: { sha: 'h1' } }, 'GET /compare/main...h1': { merge_base_commit: { sha: 'base0' }, total_commits: total, commits } }).host.origin('feature/x');
    expect(await origin([own, own])).toEqual({ from: 'base0', ours: true });
    expect(await origin([])).toEqual({ from: 'base0', ours: true });
    expect(await origin([own, { commit: { message: 'fix: the total' } }, own])).toEqual({ from: 'base0', ours: false });
    expect(await origin([own], 300)).toEqual({ from: 'base0', ours: false });
    expect(await github({}).host.origin('nope')).toBeNull();
  });

  it('writes over nobody: not over people’s commits, and not over a file it takes for new', async () => {
    const branch = { 'GET /git/ref/heads/feature/REQ-1001-S1': { object: { sha: 'old1' } }, 'GET /git/commits/old1': { message: 'fix(REQ-1001): the total' } };
    const mine = github({ ...writes, ...branch });
    await expect(mine.host.commit(change)).rejects.toThrow(/People have worked on the branch/);
    const taken = github({ ...writes, 'GET /contents/src/a.ts?ref=base1': { type: 'file', size: 1, content: '' } });
    await expect(taken.host.commit(change)).rejects.toThrow(/src\/a\.ts is in the repository already/);
    expect([...mine.calls, ...taken.calls].filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('says why GitHub would not merge', async () => {
    const { host } = github({ 'GET /git/ref/heads/feature/REQ-1001-S1': { object: { sha: 'h1' } }, 'GET /pulls?state=open&head=tle%3Afeature%2FREQ-1001-S1': [{ number: 9 }], 'PUT /pulls/9/merge': new Response('{"message":"Review required"}', { status: 405 }) });
    await expect(host.merge('feature/REQ-1001-S1', 'h1', 'm')).rejects.toThrow(/would not merge it: Review required/);
    // Merged already, by us before something broke or by a person: fine.
    await github({ 'GET /compare/main...h1': { ahead_by: 0 } }).host.merge('feature/REQ-1001-S1', 'h1', 'm');
  });

  it.each([[401, /Check GITHUB_TOKEN/], [403, /may not do this/], [500, /HTTP 500/]])('says in plain words what GitHub refused: %i', async (status, words) => {
    const { host } = github({ 'GET /git/ref/heads/main': new Response('{}', { status }) });
    await expect(host.tree()).rejects.toThrow(words);
  });
  it('says so when the branch is not there', async () => {
    await expect(github({}).host.tree()).rejects.toThrow(/no branch “main”/);
  });
});

describe('settings for code and test sites', () => {
  const env = { DATABASE_URL: 'postgres://x' };
  it('keeps in-house code in India', () => {
    expect(loadConfig(env).codeCommit).toBeUndefined();
    expect(loadConfig({ ...env, CODECOMMIT_REGION: 'ap-south-1' }).codeCommit).toEqual({ region: 'ap-south-1' });
    expect(() => loadConfig({ ...env, CODECOMMIT_REGION: 'us-east-1' })).toThrow(/in India/);
  });
  it('takes no GitHub repository without a token', () => {
    expect(loadConfig(env).github).toBeUndefined();
    expect(loadConfig({ ...env, GITHUB_REPO: 'tle/alumni', GITHUB_TOKEN: 't' }).github).toEqual({ token: 't', usual: { repo: 'tle/alumni', baseBranch: 'main' } });
    // A token alone is enough for new projects.
    expect(loadConfig({ ...env, GITHUB_TOKEN: 't', GITHUB_OWNER: 'tle' }).github).toEqual({ token: 't', owner: 'tle' });
    expect(() => loadConfig({ ...env, GITHUB_REPO: 'tle/alumni' })).toThrow(/GITHUB_TOKEN is missing/);
    expect(() => loadConfig({ ...env, GITHUB_REPO: 'https://github.com/tle/alumni', GITHUB_TOKEN: 't' })).toThrow(/owner\/name/);
  });
  it('takes test sites by address only', () => {
    expect(loadConfig({ ...env, CHECK_TARGETS: 'https://uat.example, http://localhost:8080' }).checkTargets).toEqual(['https://uat.example', 'http://localhost:8080']);
    expect(() => loadConfig({ ...env, NODE_ENV: 'production', CHECK_TARGETS: 'http://localhost:8080' })).toThrow(/CHECK_TARGETS/);
    for (const bad of ['http://uat.example', 'uat.example', 'https://uat.example/path', 'https://me:x@uat.example']) expect(() => loadConfig({ ...env, CHECK_TARGETS: bad })).toThrow(/CHECK_TARGETS/);
  });
});
