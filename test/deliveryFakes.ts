import { buildFrom, type BuildCheck } from '../src/delivery/builds.js';
import type { CodeFile } from '../src/delivery/coder.js';
import type { BranchCommit, CodeHome, CodeHost } from '../src/delivery/codeHost.js';
import type { ChatOptions, OpenWebUIClient } from '../src/radar/openWebUI.js';
import { runFiles } from '../src/delivery/runFiles.js';
import { POINTS } from '../src/delivery/specs.js';
import { UpstreamError } from '../src/radar/upstream.js';

/** Stand-ins for the agents: good answers by default, any of them replaceable per test. */

export const ASKED = 'Learners forget to pay their fees on time. Send a WhatsApp reminder three days before the due date, and show the team who was reminded.';

export const sorted = { kind: 'change', title: 'Fee reminder on WhatsApp', needs: ['Send a WhatsApp reminder three days before the due date, and show who was reminded'], answer: '', answered: false };
export const research = {
  title: 'Fee reminder on WhatsApp', problem: 'Learners forget to pay on time.', today: 'The fee team calls each learner.', findings: [{ what: 'WhatsApp messages are sent for other things', source: 'the request itself' }], owner: { who: 'Product owner, Learner apps', why: 'It is about learners' },
  size: 'M', days: [3, 5], projects: [{ name: 'fees_api', why: 'It holds the fees' }], new_project: false, new_project_name: '', if_not: 'Late fees go on.', risks: [], question: null,
};
export const brd = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  summary: 'Remind learners about fees on WhatsApp.', kind: 'change', goal: 'Learners forget to pay on time. Good looks like fewer late fees.', users: ['Learners', 'Fee team'],
  requirements: [
    { id: 'R1', text: 'Send a reminder', quote: 'Send a WhatsApp reminder three days before the due date', priority: 'must', acceptance: ['Given a fee due in 3 days When the job runs Then a reminder is sent'], exists: 'new', evidence: '' },
    { id: 'R2', text: 'Show who was reminded', quote: '', priority: 'should', acceptance: ['Given reminders were sent When I open the list Then I see who got one'], exists: 'new', evidence: '' },
  ],
  rules: ['One reminder a fee'], data: ['due date: from the fee'], edge_cases: ['No phone number'], non_functional: ['The list opens within 2 seconds'], in_scope: ['WhatsApp'], out_of_scope: ['SMS'], assumptions: [], risks: [], projects: [{ name: 'fees_api', why: 'It holds the fees' }],
  fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: 'Reminders are logged where messages are.' }, screens: [{ name: 'Reminders', purpose: 'See who was reminded', today: '', like: '' }], question: null, ...over,
});
export const readiness = (bad: readonly string[] = []): object => ({ points: POINTS.map((point) => ({ point, ok: !bad.includes(point), why: bad.includes(point) ? 'It is missing.' : 'It is there.' })) });
export const design = { screens: [{ name: 'Reminders', shows: ['Learner', 'Sent on'], actions: ['Search'], empty: 'No reminders yet', error: 'Could not load. Try again', phone: 'Cards instead of a table' }], notes: [] };
export const techSpec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  approach: 'A daily job sends reminders with the message service that is there.', ui: [{ screen: 'Reminders', change: 'New list', states: 'empty, error' }], api: [{ route: 'GET /reminders', what: 'Lists them', input: '', output: 'a list', errors: '403', who: 'the fee team, checked by role' }],
  data: [{ table: 'messages', use: 'reads and writes', change: 'none', undo: '' }], decisions: [], security: ['Only the fee team opens the list'], standards: [], architecture: '',
  stories: [
    { id: 'S1', title: 'Send the reminder', project: 'fees_api', description: 'A daily job', requirements: ['R1'], acceptance: ['Given a fee When due Then remind'], tests: ['sends one'], depends_on: [], size: 'medium' },
    { id: 'S2', title: 'Show the list', project: 'fees_api', description: 'A screen', requirements: ['R2'], acceptance: ['Given reminders When opened Then listed'], tests: ['lists them'], depends_on: ['S1'], size: 'small' },
  ],
  test_plan: { dev: ['unit and smoke'], uat: ['the list'], load: 'Ten people at once', security: 'A learner is refused' }, risks: [], ...over,
});
export const testPlan = {
  tests: [
    { id: 'T1', story: 'S1', requirement: 'R1', kind: 'acceptance', title: 'A reminder goes out', given: 'a fee due in 3 days', when: 'the job runs', then: 'one reminder is sent' },
    { id: 'T2', story: 'S1', requirement: 'R1', kind: 'negative', title: 'Paid fees stay quiet', given: 'the hidden case of a paid fee', when: 'the job runs', then: 'no reminder is sent' },
    { id: 'T3', story: 'S2', requirement: 'R2', kind: 'acceptance', title: 'The list shows them', given: 'reminders were sent', when: 'the team opens the list', then: 'each learner is there' },
    { id: 'T4', story: 'S2', requirement: 'R2', kind: 'permission', title: 'Learners cannot open it', given: 'a learner', when: 'they open the list', then: 'they are refused' },
  ],
  smoke: [{ name: 'The site answers', path: '/healthz', expect_status: 200, expect_text: 'ok' }], load: { paths: ['/healthz'], users: 1, seconds: 5, p95_ms: 800, max_error_rate: 0.01, why: 'A small team uses it.' }, uat: ['Open the reminder list and check one learner'], not_testable: [],
};
export const releasePlan = {
  summary: 'The job goes out with the next API release.', changes: [{ service: 'ECS service', what: 'A new daily task', kind: 'change', why: 'It sends the reminders' }], settings: [{ name: 'REMINDER_DAYS', secret: false, why: 'How many days before' }], database: [],
  steps: (['dev', 'uat', 'prod'] as const).map((env) => ({ env, what: `Deploy to ${env}`, who: 'DevOps', check: 'The task runs once', undo: 'Deploy the last version' })), rollback: { when: ['More than 1% of reminders fail'], how: ['Deploy the last version'] },
  watch: [{ what: 'Failed reminders', limit: 'More than 1% in an hour', tell: 'The fee team' }], cost: 'About ₹200 a month, assumed.', risks: [], assumptions: [],
};
export const vercelStep = (env: 'dev' | 'uat' | 'prod', what: string) => ({ env, what, who: 'Tech lead', check: 'The page opens', undo: 'Instant Rollback' });
/** The same for a project that runs on Vercel. */
export const vercelPlan = {
  ...releasePlan, summary: 'Vercel builds main, and a person promotes it.', changes: [{ service: 'Vercel project', what: 'Connect the repository', kind: 'new', why: 'It runs there' }], database: [{ step: 'Add the table', undo: 'Drop it' }],
  steps: [vercelStep('uat', 'Open the preview'), vercelStep('prod', 'Promote to Production')], rollback: { when: ['More than 1% of requests fail'], how: ['Instant Rollback to the deployment before'] },
};
const bug = { title: 'Receipt shows the wrong total', project: 'fees_api', steps: ['Open a receipt'], expected: 'The sum of the fees', actual: 'The late fee is missing', traced: 'likely', cause: 'The late fee is added after the total.', evidence: ['ReceiptService.total'], acceptance: ['Given a late fee When the receipt opens Then the total holds it'] };

const storyIn = (prompt: string): string => /^(S\d+): /m.exec(prompt)?.[1] ?? 'S1';
/** Good code for whatever story is asked. `line` goes into the source file, so a test can put something there. */
export const codeReply = (prompt: string, line = 'return true;'): string => {
  const ref = storyIn(prompt).toLowerCase();
  return `${JSON.stringify({ summary: `Builds ${ref}.`, notes: ['Set REMINDER_DAYS'], covers: [{ criterion: 1, test: `${ref} works` }], packages: [] })}
=== FILE new src/${ref}/work.ts ===
export function work(): boolean {
  ${line}
}
=== END FILE ===
=== FILE new src/${ref}/work.test.ts ===
it('${ref} works', () => expect(work()).toBe(true));
=== END FILE ===`;
};
/** A verdict on every test in the prompt. `bad` names the ones that are not met. */
export const checkReply = (prompt: string, bad: readonly string[] = [], over: Record<string, unknown> = {}): object => ({
  results: [...prompt.matchAll(/^(T\d+) \(/gm)].map((m) => ({ test: m[1], verdict: bad.includes(m[1] ?? '') ? 'not_met' : 'met', file: `src/${storyIn(prompt).toLowerCase()}/work.ts`, quote: 'export function work(): boolean {', why: bad.includes(m[1] ?? '') ? 'A paid fee still gets a message.' : 'The code does it.' })),
  security: [], unasked: [], summary: 'Read in full.', ...over,
});

/** A small program for every hidden test in the prompt. */
export const programReply = (prompt: string): object => ({ shared: '', tests: [...prompt.matchAll(/^(A\d+) \(/gm)].map((m) => ({ id: m[1], code: "const r = await api('GET', '/'); assert.equal(r.status, 200);" })), left_out: [] });
/** The same cause for every test that failed. */
export const causeReply = (prompt: string, cause: 'code' | 'test' | 'cannot_tell'): object => ({ results: [...prompt.matchAll(/^(A\d+) \(/gm)].map((m) => ({ id: m[1], cause, why: 'Nothing is stored.' })) });

export type JobName = 'sort' | 'duplicates' | 'bug' | 'research' | 'plain' | 'brd' | 'readiness' | 'design' | 'mockup' | 'spec' | 'hidden' | 'schematic' | 'pack' | 'readback' | 'pick' | 'code' | 'selfdiff' | 'scan' | 'check' | 'program' | 'cause' | 'guide' | 'release' | 'notes';
/** Which job a call is, by the agent it goes to and, where one agent has two, by the words of the job. */
const JOB_OF: Readonly<Record<string, JobName | ((p: string) => JobName)>> = {
  'fd-intake': 'sort', 'fd-sub-dup-finder': 'duplicates', 'fd-sub-bug-repro': 'bug', 'fd-requirements': 'research', 'fd-sub-plain-writer': 'plain', 'fd-specs': (p) => (p.includes('Job (1)') ? 'brd' : 'spec'), 'fd-sub-brd-check': 'readiness', 'fd-uxui': 'design',
  'fd-sub-mockup-maker': 'mockup', 'fd-sub-hidden-test-writer': 'hidden', 'fd-sub-ctx-schematic': 'schematic', 'fd-devops': (p) => (p.includes('Job (1)') ? 'pack' : 'release'), 'fd-coding': (p) => (p.includes('Job (1)') ? 'readback' : 'pick'), 'fd-sub-coding-engine': 'code',
  'fd-sub-build-selfdiff': 'selfdiff', 'fd-sub-scan-explainer': 'scan', 'fd-testing': (p) => (p.includes('into programs') ? 'program' : p.includes('were run against') ? 'cause' : 'check'), 'fd-sub-uat-guide': 'guide', 'fd-sub-release-scribe': 'notes',
};

export type Reply = string | object | ((prompt: string, n: number) => string | object | Promise<string | object>);
export interface FakeChat extends OpenWebUIClient {
  prompts: { job: JobName; model: string; prompt: string; opts?: ChatOptions }[];
  /** Replaces one job's answer from now on. */
  set: (job: JobName, reply: Reply) => void;
  asked: (job: JobName) => string[];
}

export function fakeChat(over: Partial<Record<JobName, Reply>> = {}): FakeChat {
  const replies: Record<JobName, Reply> = {
    sort: sorted, bug, research, plain: 'Learners forget to pay their fees. A message three days before would help them and the fee team.', brd: brd(), readiness: readiness(), design, spec: techSpec(), hidden: testPlan, release: releasePlan,
    duplicates: (p) => ({ needs: [...(/<request>([\s\S]*?)<\/request>/.exec(p)?.[1] ?? '').matchAll(/^(\d+)\. /gm)].map((m) => ({ n: Number(m[1]), tag: 'new', same_as: '', evidence: 'Nothing like this was found.' })) }),
    mockup: `<!DOCTYPE html><html><head><title>x</title></head><body><script>alert(1)</script><h1>Reminders</h1>${'<p onclick="x()">Row</p>'.repeat(30)}</body></html>`,
    schematic: '# What it is\n\nThe fees API. '.repeat(20), pack: { edit: [{ file: 'src/fees', why: 'The job goes there' }], conventions: ['Small files'], tables: ['messages: id'], others: [], keep_green: [], unknown: [] },
    readback: { will_do: ['Add a daily job'], will_not_do: ['Touch other branches'], files: ['src/s1/work.ts'], unsure: [] }, pick: { files: [] }, code: (p) => codeReply(p), selfdiff: { summary: 'A job and a list. Look at the job first.', odd: [] },
    scan: { findings: [], summary: 'Nothing unsafe.' }, check: (p) => checkReply(p), program: (p) => programReply(p), cause: (p) => causeReply(p, 'code'), guide: { steps: [{ do: 'Open the list', see: 'Who was reminded' }, { do: 'Sign in as a learner', see: 'You are refused' }], ask: [] },
    notes: { headline: 'Fee reminders on WhatsApp', what: ['Learners get a message three days before'], who: 'Learners and the fee team', how_to_start: 'Nothing to do' }, ...over,
  };
  const prompts: FakeChat['prompts'] = [];
  return {
    prompts,
    asked: (job) => prompts.filter((p) => p.job === job).map((p) => p.prompt),
    set: (job, reply) => {
      replies[job] = reply;
    },
    listModels: async () => Object.keys(JOB_OF),
    chat: async (model, prompt, opts) => {
      const j = JOB_OF[model];
      if (!j) throw new Error(`nobody stands in for ${model}`);
      const job = typeof j === 'function' ? j(prompt) : j;
      prompts.push({ job, model, prompt, ...(opts ? { opts } : {}) });
      const r = replies[job];
      const out = typeof r === 'function' ? await r(prompt, prompts.filter((p) => p.job === job).length) : r;
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}

/** A repository in memory: a base branch, branches, one pull request each. */
export interface FakeRepo extends CodeHost {
  files: Map<string, string>;
  branches: Map<string, Map<string, string>>;
  commits: BranchCommit[];
  merged: string[];
  refuseMerge?: Error;
  /** What the repository's own checks say about a branch and about the base branch. Nobody checks anything by default. */
  checks: (at: 'branch' | 'base') => BuildCheck[];
  refuseChecks?: Error;
  /** What GitHub says to a token without the right to add workflows. */
  refuseWorkflow?: Error;
  /** Files on a branch that nobody is shown. */
  closed: Set<string>;
  /** The head of a branch, as it is now. */
  headOf: (branch: string) => string;
  /** Somebody else changes the base branch: null takes a file away. */
  push: (files: Record<string, string | null>) => void;
}
export function fakeRepo(repo = 'tle/fees-api', files: Record<string, string> = { 'README.md': '# Fees\n', 'src/app.ts': 'export const app = 1;\n', 'package.json': '{"name":"fees"}\n' }): FakeRepo {
  const base = new Map(Object.entries(files));
  const branches = new Map<string, Map<string, string>>();
  let n = 1;
  const now = (): string => `c${n}`.padEnd(12, '0');
  /** The base branch as it was at each earlier commit, and where each branch began. */
  const earlier = new Map<string, Map<string, string>>();
  const began = new Map<string, Map<string, string>>();
  const origins = new Map<string, { from: string; head: string }>();
  const step = (change: () => void): void => {
    earlier.set(now(), new Map(base));
    change();
    n += 1;
  };
  const headOf = (branch: string): string => `h${[...(branches.get(branch) ?? [])].map(([p, c]) => `${p}:${c.length}`).join()}`;
  const me: FakeRepo = {
    home: 'github', repo, files: base, branches, commits: [], merged: [], closed: new Set(), headOf, checks: () => [],
    build: async (commit) => {
      if (me.refuseChecks) throw me.refuseChecks;
      return buildFrom(commit ?? now(), me.checks(commit === undefined ? 'base' : 'branch'));
    },
    push: (changed) => step(() => Object.entries(changed).forEach(([p, c]) => (c === null ? base.delete(p) : base.set(p, c)))),
    tree: async () => ({ commit: now(), paths: [...base.keys()], taken: [...base.keys()] }),
    read: async (path, commit) => (earlier.get(commit) ?? [...branches].find(([b]) => headOf(b) === commit)?.[1] ?? base).get(path) ?? null,
    commit: async (c) => {
      if (me.refuseWorkflow && c.files.some((f) => f.path.startsWith('.github/'))) throw me.refuseWorkflow;
      if (!branches.has(c.branch)) began.set(c.branch, new Map(base));
      const b = branches.get(c.branch) ?? new Map(base);
      c.files.forEach((f) => b.set(f.path, f.content));
      c.remove?.forEach((p) => b.delete(p));
      branches.set(c.branch, b);
      me.commits.push(c);
      origins.set(c.branch, { from: origins.get(c.branch)?.from ?? c.from, head: headOf(c.branch) });
      return headOf(c.branch);
    },
    changes: async (branch) => {
      const b = branches.get(branch);
      if (!b) return null;
      const all = [...b].filter(([p, c]) => !p.startsWith('.pipeline/') && base.get(p) !== c && !runFiles('main').some((f) => f.path === p && f.content === c));
      return { head: headOf(branch), files: all.filter(([p]) => !me.closed.has(p)).map(([path, content]): CodeFile => ({ action: base.has(path) ? 'change' : 'new', path, content })), unread: all.filter(([p]) => me.closed.has(p)).map(([path]) => ({ path, secret: true })) };
    },
    // Whoever changes a branch without a commit of FlightDeck is somebody else.
    origin: async (branch) => (branches.has(branch) ? { from: origins.get(branch)?.from ?? now(), ours: origins.get(branch)?.head === headOf(branch) } : null),
    openPull: async (p) => `https://github.test/${repo}/pull/${[...branches.keys()].indexOf(p.branch) + 1}`,
    merge: async (branch, head) => {
      if (me.merged.includes(branch)) return;
      if (me.refuseMerge) throw me.refuseMerge;
      if (headOf(branch) !== head) throw new UpstreamError('github', 'The branch changed after it was reviewed.', 409);
      const [mine, start] = [branches.get(branch) ?? new Map<string, string>(), began.get(branch) ?? new Map<string, string>()];
      const both = [...new Set([...mine.keys(), ...start.keys()])].filter((p) => mine.get(p) !== start.get(p) && base.get(p) !== start.get(p) && base.get(p) !== mine.get(p));
      if (both.length) throw new UpstreamError('github', `Conflict in ${both.join()}`, 405);
      // Like git: only what the branch changed since it began, files it took away too.
      step(() => {
        mine.forEach((c, p) => (start.get(p) === c ? undefined : base.set(p, c)));
        start.forEach((_, p) => (mine.has(p) ? undefined : base.delete(p)));
      });
      me.merged.push(branch);
    },
  };
  return me;
}
export function fakeHome(): CodeHome & { repos: Map<string, FakeRepo> } {
  const repos = new Map<string, FakeRepo>();
  return {
    id: 'github', repos,
    open: (repo) => repos.get(repo) ?? fakeRepo(repo),
    make: async (r) => {
      const repo = `tle/${r.name}`;
      if (!repos.has(repo)) repos.set(repo, fakeRepo(repo, { 'README.md': `# ${r.name}\n` }));
      return { repo, url: `https://github.test/${repo}`, baseBranch: 'main' };
    },
  };
}
