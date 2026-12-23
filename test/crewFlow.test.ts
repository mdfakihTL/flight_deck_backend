import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import type { CodeHost } from '../src/delivery/codeHost.js';
import type { Crew } from '../src/delivery/crew.js';
import { patchRequest } from '../src/delivery/deliveryRepo.js';
import type { RequestDetail } from '../src/delivery/view.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import { analysis, ASKED, checkReply, clearRequests, codeReply, fakeChat, type FakeChat } from './deliveryFakes.js';
import { addUser, call, login, testApp, testConfig, testDb, type Answer } from './helpers.js';

const PASSWORD = 'correct-horse-battery';
const PEOPLE = [
  ['asha', 'requester'], ['neha', 'finance'], ['rohan', 'product_owner'], ['kabir', 'developer'], ['farah', 'tech_lead'], ['ishita', 'qa'], ['vikram', 'manager'], ['root', 'super_admin'],
] as const;
const ID = 'REQ-1001';
const SITE = 'https://uat.example';
/** Small enough that no design is needed: straight from the BRD to the stories. */
const SMALL = { fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' }, screens: [] };
const noDatabase = async (): Promise<object> => ({ ...(await import('./deliveryFakes.js')).releasePlan, database: [] });

const memory: ProjectMemoryClient = {
  projects: ['alumni'],
  ask: async (_p, question) => ({ text: `Memory was asked: ${question.slice(0, 400)}`, confidence: 'checked', verdict: 'partial' }),
  freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false,
};

let db: Db;
let app: FastifyInstance;
let chat: FakeChat;
let site: (url: string) => Response;
let proposed: Parameters<CodeHost['propose']>[0][] = [];
const tokens: Record<string, string> = {};

beforeAll(async () => {
  db = await testDb();
  for (const [username, role] of PEOPLE) await addUser(db, { username, password: PASSWORD, role });
  const door = await testApp({ db });
  for (const [username] of PEOPLE) tokens[username] = await login(door, username, PASSWORD);
  await door.close();
});
afterAll(() => db.close());

const start = async (over: Parameters<typeof testApp>[0] | object = {}): Promise<void> => {
  app = await testApp({
    db, openWebUI: chat, projectMemory: memory, delivery: { retryDelayMs: 0 }, config: testConfig({ checkTargets: [SITE] }), fetchSite: async (url) => site(String(url)), ...over,
  });
};
beforeEach(async () => {
  await clearRequests(db);
  chat = fakeChat({ read: analysis(SMALL), releasePlan: await noDatabase() });
  site = () => new Response('{"status":"ok"}', { status: 200 });
  proposed = [];
  await start();
});
afterEach(() => app.close());

type Got = Answer<{ request: RequestDetail }>;
const as = (who: string) => ({ token: tokens[who] ?? '' });
const post = async (who: string, path: string, body: unknown = {}): Promise<Got> => {
  const r = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery/requests${path}`, { ...as(who), body });
  await app.delivery.settle();
  return r;
};
const on = (who: string, path: string, body: unknown = {}): Promise<Got> => post(who, `/${ID}${path}`, body);
const look = async (who: string, id = ID): Promise<RequestDetail> => {
  const r = await call<{ request: RequestDetail }>(app, 'GET', `/api/delivery/requests/${id}`, as(who));
  if (!r.body.data) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.request;
};
const get = <T>(who: string, path: string) => call<T>(app, 'GET', `/api/delivery${path}`, as(who));
/** Decides on the result as the page shows it now. */
const release = async (who: string, body: object): Promise<Got> => on(who, '/release', { version: 1, since: (await look(who)).waiting.since, ...body });
const why = (r: Got): string => r.body.error?.message ?? '';
const codeOf = (r: RequestDetail, ref = 'S1') => r.code.filter((c) => c.ref === ref);

async function inBuild(): Promise<void> {
  await post('asha', '', ASKED);
  await on('rohan', '/decide', { doc: 'brd', version: 1, approve: true });
}
async function inRelease(): Promise<void> {
  await inBuild();
  for (const ref of ['S1', 'S2']) await on('kabir', '/story', { ref, status: 'done' });
}

describe('before any code', () => {
  it('writes hidden tests and a release plan, and shows the hidden ones to QA only', async () => {
    await inBuild();
    const r = await look('kabir');
    expect(r.stage).toBe('build');
    expect(r.documents.filter((d) => d.kind.endsWith('_plan')).map((d) => `${d.kind} ${d.version}`).sort()).toEqual(['release_plan 1', 'test_plan 1']);
    expect(JSON.stringify(r)).not.toMatch(/hidden case of a paid fee/);
    const plan = async (who: string): Promise<string> => (await get<{ body: string }>(who, `/requests/${ID}/documents/test_plan/1`)).body.data?.body ?? '';
    expect(await plan('ishita')).toMatch(/hidden case of a paid fee/);
    expect(await plan('kabir')).toMatch(/4 hidden acceptance tests/);
    expect(await plan('kabir')).not.toMatch(/hidden case of a paid fee/);
    expect(await plan('kabir')).toMatch(/Smoke test/);
    const file = await app.inject({ method: 'GET', url: `/api/delivery/requests/${ID}/documents/test_plan/1/file?format=md`, headers: { authorization: `Bearer ${tokens.kabir}` } });
    expect(file.body).not.toMatch(/hidden case of a paid fee/);
    expect((await get<{ body: string }>('asha', `/requests/${ID}/documents/release_plan/1`)).body.data?.body).toMatch(/FlightDeck has no access to AWS[\s\S]*feature\/REQ-1001-S1/);
  });

  it('gives every agent the same four sources, and records what each one read', async () => {
    const { rows } = await db.query<{ id: string }>("INSERT INTO radar_context_sources (kind, title, topic, pinned, text_chars, created_by) SELECT 'note', 'How TLE works', 'business', TRUE, 32, id FROM users WHERE username = 'root' RETURNING id::text AS id");
    await db.query("INSERT INTO radar_context_chunks (source_id, seq, text) VALUES ($1, 0, 'TLE runs degrees with employers.')", [rows[0]?.id]);
    await post('rohan', '', { title: 'Fee reminder by email', text: 'Learners forget to pay their fees on time. Send an email reminder before the due date.' });
    await db.query("UPDATE delivery_requests SET stage = 'done'");
    await post('asha', '', ASKED);
    const second = 'REQ-1002';
    await post('rohan', `/${second}/answer`, { answers: (await look('rohan', second)).questions.map((q) => ({ questionId: q.id, selected: [q.options[1]?.label] })) });
    await post('kabir', `/${second}/comment`, { text: 'Fees are in the ledger service.' });
    await post('rohan', `/${second}/decide`, { doc: 'brd', version: 1, approve: false, note: 'Name the fee' });
    await post('rohan', `/${second}/decide`, { doc: 'brd', version: 2, approve: true, needsDesign: true });
    for (let round = 0; round < 2; round += 1) {
      const open = (await look('kabir', second)).questions.filter((q) => !q.answeredAt);
      await post('kabir', `/${second}/answer`, { answers: open.map((q) => ({ questionId: q.id, selected: [q.options[0]?.label] })) });
    }
    await post('farah', `/${second}/decide`, { doc: 'architecture', version: 1, approve: true });
    await post('kabir', `/${second}/code`, { refs: ['S1'] });
    // The mockup is only drawn from what POA just read; everything else gets all four.
    const jobs = ['read', 'interview', 'facts', 'part', 'plan', 'testPlan', 'releasePlan', 'code', 'check'] as const;
    for (const job of ['code', 'check'] as const) expect(chat.prompts.find((p) => p.job === job)?.prompt).toMatch(/runs as a formula/);
    for (const job of jobs) {
      const prompt = chat.prompts.filter((p) => p.job === job).at(-1)?.prompt ?? '';
      expect(prompt, job).toMatch(/<case_file>[\s\S]*Fees are in the ledger service/);
      expect(prompt, job).toMatch(/<memory>[\s\S]*Memory was asked/);
      expect(prompt, job).toMatch(/<context>[\s\S]*TLE runs degrees with employers/);
      expect(prompt, job).toMatch(/<past_requests>[\s\S]*REQ-1001/);
    }
    // About a story, project memory is asked about that story.
    expect(chat.prompts.find((p) => p.job === 'code')?.prompt).toMatch(/Memory was asked:[\s\S]*Send the reminder/);
    const runs = (await look('kabir', second)).runs;
    expect(runs.slice(-2).map((x) => [x.agent, x.job, x.status])).toEqual([['flightdeck-coder', 'code', 'ok'], ['flightdeck-tester', 'check', 'ok']]);
    for (const x of runs) expect(x).toMatchObject({ memory: { asked: true, confidence: 'checked' }, past: { requests: [{ id: 'REQ-1001' }] }, context: { sources: [{ title: 'How TLE works' }] } });
    await db.query('DELETE FROM radar_context_sources');
  });
});

describe('the Coding agent on a story', () => {
  it('writes when a developer asks, is checked, and is done when somebody else approves', async () => {
    await inBuild();
    expect((await on('rohan', '/code', { refs: ['S1'] })).status).toBe(403);
    expect((await on('kabir', '/code', { refs: ['S1'], note: 'Use the ledger' })).status).toBe(200);
    let r = await look('farah');
    expect(codeOf(r)).toMatchObject([{ version: 1, status: 'checked', verdict: 'pass', askedBy: 'kabir', canDecide: true, tests: { met: 2, total: 2 }, inside: { feedback: 'Use the ledger', readRepository: false, findings: { summary: expect.stringMatching(/without seeing the project’s own code/) } } }]);
    expect(r).toMatchObject({ yourTurn: true, toReview: 1, waiting: { by: 'people' }, stories: [{ ref: 'S1', status: 'doing' }, {}] });
    expect((await look('kabir')).yourTurn).toBe(false);
    expect(why(await on('kabir', '/code/decide', { ref: 'S1', version: 1, approve: true }))).toMatch(/somebody else reviews/);
    expect((await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true })).status).toBe(200);
    r = await look('farah');
    expect(r.stories[0]).toMatchObject({ ref: 'S1', status: 'done' });
    // The second story builds on the first, whose files it was given.
    await on('kabir', '/code', { refs: ['S2'] });
    expect(chat.prompts.filter((p) => p.job === 'code').at(-1)?.prompt).toContain('src/s1/work.ts');
    await on('farah', '/code/decide', { ref: 'S2', version: 1, approve: true });
    expect((await look('ishita'))).toMatchObject({ stage: 'release', yourTurn: true });
    expect((await look('farah')).activity.map((a) => a.kind).slice(-6)).toEqual(['started', 'code_written', 'started', 'code_checked', 'code_approved', 'built']);
  });

  it('gets its code back twice from the Testing agent, never hears of the hidden test, then a person decides', async () => {
    chat.set('check', (p) => checkReply(p, ['T2']));
    await inBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    const r = await look('farah');
    expect(codeOf(r).map((c) => [c.version, c.status, c.verdict, c.autoRound])).toEqual([[1, 'changes_requested', 'fail', 0], [2, 'changes_requested', 'fail', 1], [3, 'checked', 'fail', 2]]);
    const again = chat.prompts.filter((p) => p.job === 'code').at(-1)?.prompt ?? '';
    expect(again).toMatch(/<feedback>[\s\S]*A paid fee still gets a message/);
    expect(again).not.toMatch(/hidden case of a paid fee|\bT2\b/);
    expect(why(await on('farah', '/code/decide', { ref: 'S1', version: 3, approve: true }))).toMatch(/found something wrong/);
    expect((await on('farah', '/code/decide', { ref: 'S1', version: 3, approve: true, note: 'Paid fees are filtered before this job.' })).status).toBe(200);
    expect((await look('farah')).stories[0]?.status).toBe('done');
  });

  it('writes again when a person asks for changes, and stops when one takes the story back', async () => {
    await inBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    expect(why(await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: false }))).toMatch(/what should change/);
    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: false, note: 'Name the job after the fee' });
    expect(why(await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true }))).toMatch(/newer version/);
    expect(chat.prompts.filter((p) => p.job === 'code').at(-1)?.prompt).toMatch(/Name the job after the fee[\s\S]*your last version/);
    expect(why(await on('kabir', '/code', { refs: ['S1'] }))).toMatch(/waits for a review/);
    await on('kabir', '/code/stop', { ref: 'S1' });
    expect(codeOf(await look('farah')).at(-1)).toMatchObject({ version: 2, status: 'stopped', canDecide: false });
    expect(why(await on('kabir', '/code/stop', { ref: 'S1' }))).toMatch(/not at work/);
    expect((await on('kabir', '/story', { ref: 'S1', status: 'done' })).status).toBe(200);
    expect(why(await on('kabir', '/code', { refs: ['S1'] }))).toMatch(/done/);
  });

  it('drops an answer nobody wants any more', async () => {
    await inBuild();
    chat.set('code', async (p) => {
      await app.delivery.moveStory(ID, { user: null, name: 'Somebody in Jira', via: 'jira' }, 'S1', 'done');
      return codeReply(p);
    });
    await on('kabir', '/code', { refs: ['S1'] });
    const r = await look('kabir');
    expect(codeOf(r)[0]).toMatchObject({ status: 'asked', canDecide: false });
    expect(r.runs.at(-1)).toMatchObject({ job: 'code', status: 'not_used' });
    expect(r.waiting.by).toBe('people');
  });

  it('refuses code that holds a key or is not finished, and says after three tries that a person must act', async () => {
    chat.set('code', (p) => codeReply(p, "const password = 'hunter2hunter2'; // TODO: implement"));
    await inBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    const r = await look('kabir');
    expect(r).toMatchObject({ waiting: { by: 'agent', who: 'Coding agent', stopped: true }, can: { retry: true } });
    expect(r.waiting.problem).toMatch(/password or a key|left out/);
    chat.set('code', (p) => codeReply(p));
    expect((await on('kabir', '/retry')).status).toBe(200);
    expect(codeOf(await look('kabir'))[0]).toMatchObject({ status: 'checked' });
  });

  it('shows the code to those who read code, and what each hidden test found to QA', async () => {
    await inBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    const full = (who: string) => get<{ files: { path: string }[]; hiddenResults: unknown[] | null }>(who, `/requests/${ID}/code/S1/1`);
    expect((await full('asha')).status).toBe(403);
    expect(codeOf(await look('asha'))[0]?.inside).toBeNull();
    expect((await full('kabir')).body.data).toMatchObject({ files: [{ path: 'src/s1/work.ts' }, {}], hiddenResults: null });
    expect((await full('ishita')).body.data?.hiddenResults).toHaveLength(2);
    expect((await get('kabir', `/requests/${ID}/code/S1/9`)).status).toBe(404);
  });
});

describe('with a repository connected', () => {
  const host = (): CodeHost => ({
    home: 'github',
    repo: 'tle/alumni',
    tree: async () => ({ commit: 'abc123', paths: ['src/fees/ledger.ts', 'README.md'], taken: ['src/fees/ledger.ts', 'README.md', 'poetry.lock'] }),
    read: async (path) => (path === 'src/fees/ledger.ts' ? 'export const ledger = 1;\n' : null),
    propose: async (p) => {
      proposed.push(p);
      return 'https://github.com/tle/alumni/pull/7';
    },
  });
  beforeEach(async () => {
    await app.close();
    await start({ codeHost: host() });
  });

  it('reads the files the agent picks, and opens one draft pull request after the approval', async () => {
    chat.set('pick', { files: ['src/fees/ledger.ts'] });
    await inBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    expect(chat.prompts.find((p) => p.job === 'code')?.prompt).toContain('export const ledger = 1;');
    expect(codeOf(await look('farah'))[0]?.inside?.findings?.summary).toBe('Read in full.');
    expect(why(await on('farah', '/code/pull', { ref: 'S1' }))).toMatch(/not approved/);
    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true });
    expect(await look('farah')).toMatchObject({ repository: 'tle/alumni', can: { openPull: true } });
    expect((await on('asha', '/code/pull', { ref: 'S1' })).status).toBe(403);
    await on('farah', '/code/pull', { ref: 'S1' });
    await on('farah', '/code/pull', { ref: 'S1' });
    expect(proposed).toHaveLength(1);
    expect(proposed[0]).toMatchObject({ branch: 'feature/REQ-1001-S1', commit: 'abc123', body: expect.stringMatching(/Nothing here has been run yet/) });
    expect(codeOf(await look('farah'))[0]?.pullUrl).toBe('https://github.com/tle/alumni/pull/7');
    expect((await look('farah')).can.openPull).toBe(false);
  });
});

describe('the release gate', () => {
  it('is QA’s, sends stories back with a reason, and needs a smoke test that did not fail', async () => {
    await inRelease();
    expect((await release('farah', { approve: true })).status).toBe(403);
    expect(why(await release('ishita', { approve: false, note: 'The total is wrong' }))).toMatch(/which stories/);
    await release('ishita', { approve: false, note: 'The total is wrong', reopen: ['S1'] });
    expect(await look('kabir')).toMatchObject({ stage: 'build', stories: [{ ref: 'S1', status: 'doing' }, { ref: 'S2', status: 'done' }] });
    await on('kabir', '/story', { ref: 'S1', status: 'done' });
    site = () => new Response('oops', { status: 500 });
    await on('ishita', '/check', { kind: 'smoke', target: SITE });
    expect((await look('ishita')).checks[0]).toMatchObject({ kind: 'smoke', passed: false, runBy: 'ishita', result: { steps: [{ problem: 'answered 500, not 200' }] } });
    expect(why(await release('ishita', { approve: true }))).toMatch(/last smoke test of https:\/\/uat\.example failed/);
    site = () => new Response('ok');
    await on('ishita', '/check', { kind: 'smoke', target: SITE });
    expect(why(await release('ishita', { version: 2, approve: true }))).toMatch(/Something changed/);
    await release('ishita', { approve: true, note: 'Looks right' });
    expect(await look('asha')).toMatchObject({ stage: 'done' });
  });

  it('takes no decision from a page that is older than a rebuild', async () => {
    await inRelease();
    const old = (await look('ishita')).waiting.since;
    await release('ishita', { approve: false, note: 'The total is wrong', reopen: ['S1'] });
    await on('kabir', '/story', { ref: 'S1', status: 'done' });
    expect(why(await on('ishita', '/release', { version: 1, since: old, approve: true }))).toMatch(/Something changed/);
    expect((await on('ishita', '/release', { version: 1, approve: true })).status).toBe(400);
    expect((await look('ishita')).stage).toBe('release');
  });

  it('remembers a failed smoke test behind any number of other tests, and says when none ran since the rebuild', async () => {
    const run = (kind: string, passed: boolean) => db.query("INSERT INTO delivery_checks (request_id, kind, target, passed, result, run_by) VALUES ($1, $2, $3, $4, '{}', 'kabir')", [ID, kind, SITE, passed]);
    await inBuild();
    await run('smoke', true);
    for (const ref of ['S1', 'S2']) await on('kabir', '/story', { ref, status: 'done' });
    await run('smoke', false);
    for (let i = 0; i < 22; i += 1) await run('load', true);
    expect(why(await release('ishita', { approve: true }))).toMatch(/last smoke test/);
    // A test site that is no longer in use holds nobody up.
    await db.query("UPDATE delivery_checks SET target = 'https://gone.example' WHERE kind = 'smoke' AND NOT passed");
    await release('ishita', { approve: true });
    expect((await look('ishita')).activity.at(-1)).toMatchObject({ kind: 'accepted', text: expect.stringMatching(/No smoke test was run from FlightDeck since this came to QA/) });
  });

  it('sends back finished stories only', async () => {
    await inBuild();
    // Its item in Jira is gone.
    await db.query("UPDATE delivery_stories SET status = 'removed' WHERE request_id = $1 AND ref = 'S1'", [ID]);
    await on('kabir', '/story', { ref: 'S2', status: 'done' });
    expect(why(await release('ishita', { approve: false, note: 'Not right', reopen: ['S1'] }))).toMatch(/S1 is not a finished story/);
    expect((await look('ishita')).stage).toBe('release');
  });

  it('runs the small load test of the plan on an allowed site only', async () => {
    chat.set('testPlan', { ...(await import('./deliveryFakes.js')).testPlan, load: { paths: ['/healthz'], users: 3, seconds: 5, p95_ms: 900, max_error_rate: 0, why: 'x' } });
    await inBuild();
    expect((await on('asha', '/check', { kind: 'load', target: SITE })).status).toBe(403);
    expect(why(await on('kabir', '/check', { kind: 'load', target: 'https://live.example' }))).toMatch(/not one of the test sites/);
    const first = on('kabir', '/check', { kind: 'load', target: SITE });
    await new Promise((r) => setTimeout(r, 300));
    expect(why(await on('farah', '/check', { kind: 'smoke', target: SITE }))).toMatch(/Another test is running/);
    await first;
    const [c] = (await look('kabir')).checks;
    expect(c).toMatchObject({ kind: 'load', passed: true, result: { users: 3, failed: 0 } });
    expect(Number(c?.result.requests)).toBeGreaterThan(10);
  }, 15_000);
});

describe('a request that was raised before', () => {
  const again = { title: 'WhatsApp fee reminder', text: 'Learners forget to pay their fees. Send a WhatsApp reminder three days before the due date.' };
  const similar = async (who: string, body: object) => (await call<{ similar: { id: string; mayOpen: boolean; score: number }[] }>(app, 'POST', '/api/delivery/similar', { ...as(who), body })).body.data?.similar;

  it('is shown while the person still types, without opening what is not theirs', async () => {
    await inBuild();
    expect(await similar('rohan', again)).toMatchObject([{ id: ID, stageLabel: 'Build', mayOpen: true }]);
    expect(await similar('neha', again)).toMatchObject([{ id: ID, mayOpen: false, askedByName: '' }]);
    expect(await similar('neha', { text: 'WhatsApp' })).toEqual([]);
    expect(await similar('neha', { title: 'New laptops', text: 'The sales team needs ten new laptops with more memory.' })).toEqual([]);
    expect(await similar('neha', {})).toEqual([]);
  });

  it('makes POA stop and ask, and a yes ends it and points to the first one', async () => {
    await inBuild();
    chat.set('read', analysis({ ...SMALL, same_as: [ID] }));
    await post('neha', '', again);
    const r = await look('neha', 'REQ-1002');
    expect(r).toMatchObject({ stage: 'clarify', yourTurn: true, questions: [{ question: expect.stringMatching(/looks like REQ-1001/), mustPick: true }] });
    await post('neha', '/REQ-1002/answer', { answers: [{ questionId: r.questions[0]?.id, selected: [r.questions[0]?.options[0]?.label] }] });
    expect(await look('neha', 'REQ-1002')).toMatchObject({ stage: 'cancelled', duplicateOf: ID, duplicateMayOpen: false });
    expect((await look('vikram', 'REQ-1002')).duplicateMayOpen).toBe(true);
    expect((await look('asha')).activity.at(-1)).toMatchObject({ kind: 'asked_again', text: expect.stringMatching(/REQ-1002/) });
    // They were wrong: it comes back, and is not asked the same thing twice.
    await post('neha', '/REQ-1002/reopen');
    expect(await look('neha', 'REQ-1002')).toMatchObject({ stage: 'brd_review', duplicateOf: null });
  });

  it('never lets two requests end for the sake of each other', async () => {
    await post('asha', '', ASKED);
    await post('neha', '', { title: ASKED.title, text: ASKED.text });
    expect((await look('neha', 'REQ-1002')).questions[0]?.question).toMatch(/looks like REQ-1001/);
    // The first one is read again: the later one is no reason to stop it, even if POA says so.
    chat.set('read', analysis({ ...SMALL, same_as: ['REQ-1002'] }));
    await on('rohan', '/decide', { doc: 'brd', version: 1, approve: false, note: 'Name the late fee too' });
    expect(await look('asha')).toMatchObject({ stage: 'brd_review', questions: [] });
    // And a request that was cancelled is not one to follow.
    await on('asha', '/cancel', { reason: 'Not needed any more' });
    const q = (await look('neha', 'REQ-1002')).questions[0];
    expect(why(await post('neha', '/REQ-1002/answer', { answers: [{ questionId: q?.id, selected: [q?.options[0]?.label] }] }))).toMatch(/REQ-1001 was cancelled/);
  });

  it('keeps what an agent said when it was refused, so somebody can see why', async () => {
    chat.set('read', 'Sorry, I cannot do that.');
    await post('asha', '', ASKED);
    const { rows } = await db.query<{ status: string; reply: string; tries: number }>('SELECT status, reply, tries FROM delivery_runs WHERE request_id = $1', [ID]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({ status: 'error', reply: 'Sorry, I cannot do that.', tries: 3 });
  });

  it('is never read out of somebody’s words', async () => {
    await inBuild();
    chat.set('read', analysis({ ...SMALL, same_as: [ID] }));
    await post('neha', '', again);
    const q = (await look('neha', 'REQ-1002')).questions[0];
    expect(why(await post('neha', '/REQ-1002/answer', { answers: [{ questionId: q?.id, selected: [], other: 'Yes, it is the same' }] }))).toMatch(/Pick one of the options/);
    expect((await look('neha', 'REQ-1002')).stage).toBe('clarify');
  });

  it('goes on when it is different, also when nobody knows', async () => {
    await inBuild();
    chat.set('read', analysis({ ...SMALL, same_as: [ID] }));
    await post('neha', '', again);
    await post('neha', '/REQ-1002/answer', { assumeRest: true });
    expect((await look('neha', 'REQ-1002')).stage).toBe('brd_review');
  });

  it('asks too when TLE already has all of it', async () => {
    const has = (analysis().requirements as object[]).map((x) => ({ ...x, exists: 'exists', evidence: 'fee_reminders in alumni' }));
    chat.set('read', analysis({ ...SMALL, requirements: has }));
    await post('asha', '', ASKED);
    const r = await look('asha');
    expect(r.questions[0]?.question).toMatch(/already has all of this/);
    await on('asha', '/answer', { answers: [{ questionId: r.questions[0]?.id, selected: [r.questions[0]?.options[0]?.label] }] });
    expect(await look('asha')).toMatchObject({ stage: 'cancelled', duplicateOf: null });
  });
});

describe('what the orchestrator sees', () => {
  const crew = async (who = 'vikram'): Promise<Crew> => {
    const r = await get<Crew>(who, '/crew');
    if (!r.body.data) throw new Error(JSON.stringify(r.body));
    return r.body.data;
  };

  it('knows every agent, what it did and what it read', async () => {
    await inBuild();
    expect((await get('asha', '/crew')).status).toBe(403);
    const c = await crew();
    expect(c.agents.filter((a) => a.team === 'delivery').map((a) => [a.name, a.connected])).toEqual([['POA', true], ['Architecture agent', true], ['Testing agent', true], ['AWS DevOps agent', true], ['Coding agent', false]]);
    expect(c.agents.filter((a) => a.team === 'radar').length).toBeGreaterThan(4);
    expect(c.agents[0]?.does).toMatch(/^Turns a request/);
    expect(c.agents.every((a) => /^[A-Z0-9]/.test(a.does))).toBe(true);
    expect(c.agents[0]).toMatchObject({ today: { ok: 2, failed: 0 }, read: { jobs: 2, memory: 2 }, last: { ok: true, request: ID } });
    expect(c.orchestrator).toMatchObject({ name: 'Flight Control', running: 0, limits: { jobsToday: 4 } });
    expect(c.watch).toEqual([]);
  });

  it('points at what is stuck, silent or forgotten', async () => {
    await inBuild();
    chat.set('read', (p) => analysis({ ...SMALL, requirements: [{ ...(analysis().requirements as object[])[0], quote: p.includes('Visitors cannot') ? 'Visitors cannot find where to park' : 'ten new laptops' }] }));
    await post('asha', '', { title: 'Laptops for sales', text: 'The sales team needs ten new laptops with more memory.' });
    await post('asha', '', { title: 'Parking spaces', text: 'Visitors cannot find where to park at the Pune office.' });
    await db.query("UPDATE delivery_requests SET stage_since = now() - interval '3 days' WHERE id = 'REQ-1002'");
    await patchRequest(db, 'REQ-1003', { stage: 'analyse', attempts: 3, last_error: 'HTTP 504.' });
    expect((await crew()).watch.filter((w) => w.request === 'REQ-1002').map((w) => w.text)).toEqual([expect.stringMatching(/has waited 3 days/)]);
    await db.query("UPDATE delivery_requests SET stage = 'plan', busy_since = now() - interval '9 minutes', busy_token = 'x' WHERE id = 'REQ-1001'");
    expect((await crew()).watch.map((w) => [w.kind, w.request])).toEqual([['failed', 'REQ-1003'], ['silent', 'REQ-1001'], ['waiting', 'REQ-1002']]);
  });

  it('says since when a job runs, not when it last gave a sign of life or when the stage began', async () => {
    await inBuild();
    await db.query("INSERT INTO delivery_code (request_id, story_ref, version, asked_by_name, created_at) VALUES ('REQ-1001', 'S1', 1, 'Kabir Rao', now() - interval '7 minutes')");
    await db.query("UPDATE delivery_requests SET stage_since = now() - interval '2 days', busy_since = now(), busy_token = 'x' WHERE id = 'REQ-1001'");
    await db.query("UPDATE delivery_events SET at = at - interval '2 days'");
    const began = new Date(Date.now() - 6 * 60_000).toISOString();
    await db.query("INSERT INTO delivery_events (request_id, at, kind, actor_type, actor_name, text) VALUES ('REQ-1001', $1, 'started', 'agent', 'Coding agent', 'Writing the code for S1, version 1.')", [began]);
    expect((await crew()).agents.flatMap((a) => a.now)).toEqual([expect.objectContaining({ request: 'REQ-1001', since: began })]);
    expect((await look('kabir')).waiting).toMatchObject({ by: 'agent', working: true, since: began });
  });

  it('takes back a job that went silent, and stops after three', async () => {
    await inBuild();
    const silent = () => db.query("UPDATE delivery_requests SET stage = 'release_plan', busy_since = now() - interval '9 minutes', busy_token = 'x' WHERE id = 'REQ-1001'");
    await silent();
    await app.delivery.resumeWaiting();
    await app.delivery.settle();
    let r = await look('kabir');
    expect(r.stage).toBe('build');
    expect(r.activity.some((a) => a.data.silent === true)).toBe(true);
    await patchRequest(db, ID, { attempts: 2 });
    await silent();
    await app.delivery.resumeWaiting();
    await app.delivery.settle();
    r = await look('kabir');
    expect(r).toMatchObject({ stage: 'release_plan', waiting: { by: 'agent', stopped: true, problem: expect.stringMatching(/went silent/) } });
  });
});
