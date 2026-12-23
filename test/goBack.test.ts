import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { savePull } from '../src/delivery/codeRepo.js';
import type { RequestDetail } from '../src/delivery/view.js';
import { analysis, ASKED, askNothing, askOne, clearRequests, fakeChat, releasePlan, testPlan, type FakeChat } from './deliveryFakes.js';
import { addUser, call, login, testApp, testDb, type Answer } from './helpers.js';

/** An approval that was not meant can be taken back: the request waits there again, and what came after is set aside. */

const PASSWORD = 'correct-horse-battery';
const PEOPLE = [['asha', 'requester'], ['rohan', 'product_owner'], ['kabir', 'developer'], ['farah', 'tech_lead'], ['ishita', 'qa'], ['root', 'super_admin']] as const;
const ID = 'REQ-1001';
/** Small enough that no design is needed: straight from the BRD to the stories. */
const SMALL = analysis({ fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' }, screens: [] });

let db: Db;
let app: FastifyInstance;
let chat: FakeChat;
const tokens: Record<string, string> = {};

beforeAll(async () => {
  db = await testDb();
  for (const [username, role] of PEOPLE) await addUser(db, { username, password: PASSWORD, role });
  const door = await testApp({ db });
  for (const [username] of PEOPLE) tokens[username] = await login(door, username, PASSWORD);
  await door.close();
});
afterAll(() => db.close());
beforeEach(async () => {
  await clearRequests(db);
  chat = fakeChat();
  app = await testApp({ db, openWebUI: chat, delivery: { retryDelayMs: 0 } });
});
afterEach(() => app.close());

type Got = Answer<{ request: RequestDetail }>;
const as = (who: string) => ({ token: tokens[who] ?? '' });
/** Sends it and lets the agents finish. */
const on = async (who: string, path: string, body: unknown = {}): Promise<Got> => {
  const r = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery/requests${path === '' ? '' : `/${ID}${path}`}`, { ...as(who), body });
  await app.delivery.settle();
  return r;
};
const look = async (who = 'root'): Promise<RequestDetail> => {
  const r = await call<{ request: RequestDetail }>(app, 'GET', `/api/delivery/requests/${ID}`, as(who));
  if (!r.body.data) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.request;
};
const seen = (r: RequestDetail): string => r.activity.at(-1)?.id ?? '0';
const why = (r: Got): string => r.body.error?.message ?? '';
const docs = (r: RequestDetail, kind: string) => r.documents.filter((d) => d.kind === kind).map((d) => `${d.version} ${d.status}`);
const stories = (r: RequestDetail) => r.stories.map((s) => `${s.ref} ${s.status}`);
const targets = (r: RequestDetail) => r.back.map((b) => b.to);

const approve = (who: string, doc: 'brd' | 'architecture', version = 1): Promise<Got> => on(who, '/decide', { doc, version, approve: true });
const firstOption = async (): Promise<Got> =>
  on('kabir', '/answer', { answers: (await look()).questions.filter((q) => !q.answeredAt).map((q) => ({ questionId: q.id, selected: [q.options[0]?.label] })) });
/** The BRD is approved and the design question is open. */
async function inInterview(): Promise<void> {
  await on('asha', '', ASKED);
  await approve('rohan', 'brd');
}
async function inDesignReview(): Promise<void> {
  await inInterview();
  await firstOption();
  await firstOption();
}
async function inBuild(): Promise<void> {
  await inDesignReview();
  await approve('farah', 'architecture');
}
async function smallInBuild(): Promise<void> {
  chat = fakeChat({ read: SMALL, releasePlan: { ...releasePlan, database: [] } });
  await app.close();
  app = await testApp({ db, openWebUI: chat, delivery: { retryDelayMs: 0 } });
  await on('asha', '', ASKED);
  await approve('rohan', 'brd');
}

describe('an approval pressed by mistake', () => {
  it('goes back to the BRD, and the changes that were meant can be asked for', async () => {
    await inInterview();
    const before = await look('rohan');
    expect(before).toMatchObject({ stage: 'interview', back: [{ to: 'brd_review', label: 'Approve the BRD', by: 'rohan', drops: [], needsReason: false }] });
    const r = await on('rohan', '/back', { to: 'brd_review', seen: seen(before) });
    expect(r.status).toBe(200);
    const now = await look('rohan');
    expect(now).toMatchObject({ stage: 'brd_review', yourTurn: true, needsDesign: true, back: [], can: { decide: true } });
    expect(docs(now, 'brd')).toEqual(['1 draft']);
    expect(docs(now, 'mockup')).toEqual(['1 draft']);
    expect(now.documents.find((d) => d.kind === 'brd')).toMatchObject({ decidedBy: null, decidedAt: null });
    expect(now.questions).toEqual([]);
    expect(now.activity.at(-1)).toMatchObject({ kind: 'taken_back', name: 'rohan', from: 'interview', to: 'brd_review', text: 'Took back the approval of the BRD, version 1. It waits for a decision again.' });
    expect(now.lifecycle.find((s) => s.stage === 'brd_review')).toMatchObject({ state: 'now', visits: 2 });

    await on('rohan', '/decide', { doc: 'brd', version: 1, approve: false, note: 'Say what happens on holidays' });
    expect(docs(await look(), 'brd')).toEqual(['2 draft', '1 changes_requested']);
    expect(chat.prompts.filter((p) => p.job === 'read').at(-1)?.prompt).toContain('Say what happens on holidays');
  });

  it('stops the agent that had already started, and never uses its answer', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => { release = done; });
    chat.set('interview', async (_p, n) => { if (n === 1) await held; return n === 1 ? askOne : askNothing; });
    await on('asha', '', ASKED);
    await call(app, 'POST', `/api/delivery/requests/${ID}/decide`, { ...as('rohan'), body: { doc: 'brd', version: 1, approve: true } });
    await expect.poll(() => chat.prompts.some((p) => p.job === 'interview')).toBe(true);
    const back = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery/requests/${ID}/back`, { ...as('rohan'), body: { to: 'brd_review', seen: seen(await look()) } });
    expect(back.body.data?.request).toMatchObject({ stage: 'brd_review', waiting: { by: 'people', working: false } });
    release();
    await app.delivery.settle();
    const now = await look();
    expect(now).toMatchObject({ stage: 'brd_review', questions: [] });
    expect(now.runs.at(-1)).toMatchObject({ job: 'interview', status: 'not_used' });
  });

  it('keeps the design decisions people made, and asks nobody the same twice', async () => {
    // Starting over, the agent settles the rest again and has nothing left to ask.
    chat.set('interview', (_p, n) => (n === 1 ? askOne : n === 2 ? askNothing : { ...askOne, ask: [], round_title: '' }));
    await inDesignReview();
    const before = await look('rohan');
    expect(before.back).toMatchObject([{ to: 'brd_review', drops: ['the architecture, version 1'], keeps: ['1 design decision a person made'], needsReason: false }]);
    await on('rohan', '/back', { to: 'brd_review', seen: seen(before) });
    let now = await look();
    expect(docs(now, 'architecture')).toEqual(['1 superseded']);
    expect(now.design).toMatchObject({ confirmed: false, decisions: [{ id: 'database', by: 'person' }] });

    await approve('rohan', 'brd');
    now = await look();
    expect(now.questions).toMatchObject([{ kind: 'readback', answeredAt: null }]);
    expect(now.design.decisions.find((d) => d.id === 'database')).toMatchObject({ choice: 'Same database', by: 'person', person: 'kabir' });
    await firstOption();
    expect(docs(await look(), 'architecture')).toEqual(['2 draft', '1 superseded']);
    // It starts from the decisions, not from a document nobody asked to change.
    expect(chat.prompts.filter((p) => p.job === 'facts').at(-1)?.prompt).not.toContain('changed as <feedback> asks');
  });

  it('reads the design decisions back again when they were confirmed too early', async () => {
    chat.set('facts', () => new Promise(() => undefined));
    await inInterview();
    await firstOption();
    const open = (await look()).questions.filter((q) => !q.answeredAt);
    await call(app, 'POST', `/api/delivery/requests/${ID}/answer`, { ...as('kabir'), body: { answers: open.map((q) => ({ questionId: q.id, selected: [q.options[0]?.label] })) } });
    const before = await look('kabir');
    expect(before).toMatchObject({ stage: 'design', back: [{ to: 'interview', by: 'kabir' }] });
    const back = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery/requests/${ID}/back`, { ...as('kabir'), body: { to: 'interview', seen: seen(before) } });
    expect(back.body.data?.request).toMatchObject({ stage: 'interview', yourTurn: true, design: { confirmed: false }, can: { answer: true } });
    expect(back.body.data?.request.questions.filter((q) => !q.answeredAt)).toMatchObject([{ kind: 'readback' }]);
  });
});

describe('from the build', () => {
  it('goes back to the architecture; the stories are set aside, and new ones get ids of their own', async () => {
    chat.set('testPlan', (p) => (p.includes('S3') ? JSON.stringify(testPlan).replaceAll('"S1"', '"S3"').replaceAll('"S2"', '"S4"') : testPlan));
    await inBuild();
    const before = await look('farah');
    expect(before).toMatchObject({ stage: 'build', back: [{ to: 'design_review', by: 'farah', drops: ['2 stories, with the test plan and the release plan'], needsReason: false }] });
    expect((await on('farah', '/back', { to: 'design_review', seen: seen(before) })).status).toBe(200);
    let now = await look('farah');
    expect(now).toMatchObject({ stage: 'design_review', yourTurn: true, storyCount: { done: 0, total: 0 } });
    expect([docs(now, 'architecture'), docs(now, 'test_plan'), docs(now, 'release_plan')]).toEqual([['1 draft'], ['1 superseded'], ['1 superseded']]);
    expect(stories(now)).toEqual(['S1 removed', 'S2 removed']);

    await approve('farah', 'architecture');
    now = await look();
    expect(now.stage).toBe('build');
    expect(stories(now)).toEqual(['S1 removed', 'S2 removed', 'S3 todo', 'S4 todo']);
    expect(now.stories.at(-1)?.detail.dependsOn).toEqual(['S3']);
    expect(docs(now, 'test_plan')).toEqual(['2 draft', '1 superseded']);
    // The code for a new story is checked against its own hidden tests.
    await on('kabir', '/code', { refs: ['S3'] });
    expect((await look()).code).toMatchObject([{ ref: 'S3', status: 'checked', tests: { total: 2 } }]);
  });

  it('leaves no trace of stories nobody has seen yet', async () => {
    chat.set('releasePlan', () => new Promise(() => undefined));
    await inDesignReview();
    await call(app, 'POST', `/api/delivery/requests/${ID}/decide`, { ...as('farah'), body: { doc: 'architecture', version: 1, approve: true } });
    await expect.poll(async () => (await look()).stage).toBe('release_plan');
    await call(app, 'POST', `/api/delivery/requests/${ID}/back`, { ...as('farah'), body: { to: 'design_review', seen: seen(await look()) } });
    expect(await look()).toMatchObject({ stage: 'design_review', stories: [] });
  });

  it('asks why when somebody’s work or approval goes with it, and stops that work', async () => {
    await inBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    const before = await look('root');
    expect(before.back).toMatchObject([
      { to: 'design_review', drops: ['2 stories, with the test plan and the release plan', 'the work on S1, which has started'], needsReason: true },
      { to: 'brd_review', drops: ['the architecture, version 1, which was approved', '2 stories, with the test plan and the release plan', 'the work on S1, which has started'], needsReason: true },
    ]);
    const bare = await on('root', '/back', { to: 'brd_review', seen: seen(before) });
    expect([bare.status, why(bare)]).toEqual([400, expect.stringMatching(/^Say why\. .*the work on S1/)]);
    expect((await look()).stage).toBe('build');
    await on('root', '/back', { to: 'brd_review', seen: seen(before), note: 'The BRD misses the hostel fees.' });
    const now = await look();
    expect(now).toMatchObject({ stage: 'brd_review', toReview: 0, code: [{ ref: 'S1', status: 'stopped' }] });
    expect(now.activity.at(-1)?.text).toMatch(/Set aside: the architecture, version 1, which was approved; 2 stories.*The BRD misses the hostel fees\.$/);
  });

  it('keeps stories people added by hand', async () => {
    await smallInBuild();
    await app.delivery.addStory(ID, { user: null, name: 'Guest', via: 'jira', account: 'acc' }, { ref: 'FDT-9', title: 'Ask the bank', description: '', status: 'todo' });
    await on('rohan', '/back', { to: 'brd_review', seen: seen(await look()) });
    expect(stories(await look())).toEqual(['S1 removed', 'S2 removed', 'FDT-9 todo']);
  });

  it('stops the agents on those too, and says so: what they write follows the plan that is set aside', async () => {
    await smallInBuild();
    await app.delivery.addStory(ID, { user: null, name: 'Guest', via: 'jira', account: 'acc' }, { ref: 'FDT-9', title: 'Ask the bank', description: '', status: 'todo' });
    await on('kabir', '/code', { refs: ['FDT-9'] });
    const before = await look('rohan');
    expect(before.back).toMatchObject([{ drops: ['2 stories, with the test plan and the release plan', 'the Coding agent’s work on FDT-9'], keeps: ['1 story people added by hand'], needsReason: true }]);
    expect((await on('rohan', '/back', { to: 'brd_review', seen: seen(before) })).status).toBe(400);
    await on('rohan', '/back', { to: 'brd_review', seen: seen(before), note: 'The fees are missing.' });
    const now = await look();
    expect(stories(now)).toEqual(['S1 removed', 'S2 removed', 'FDT-9 doing']);
    expect(now.code).toMatchObject([{ ref: 'FDT-9', status: 'stopped' }]);
  });

  it('names a pull request that stays open', async () => {
    await smallInBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true });
    const { rows } = await db.query<{ id: string }>('SELECT id::text AS id FROM delivery_code');
    await savePull(db, rows[0]?.id ?? '', 'https://github.example/pull/1');
    await on('kabir', '/story', { ref: 'S1', status: 'doing' });
    expect((await look('rohan')).back[0]?.drops).toContain('the pull request for S1, which somebody has to close by hand');
  });

  it('brings no story of the plan that was set aside back into the new one', async () => {
    chat.set('testPlan', (p) => (p.includes('S3') ? JSON.stringify(testPlan).replaceAll('"S1"', '"S3"').replaceAll('"S2"', '"S4"') : testPlan));
    await inBuild();
    await on('farah', '/back', { to: 'design_review', seen: seen(await look()) });
    await approve('farah', 'architecture');
    const r = await on('kabir', '/story', { ref: 'S1', status: 'todo' });
    expect([r.status, why(r)]).toEqual([409, expect.stringMatching(/^S1 belongs to a plan that was set aside/)]);
    // One that a person took out of the plan that counts can come back.
    await app.delivery.moveStory(ID, { user: null, name: 'Guest', via: 'jira' }, 'S3', 'removed');
    await on('kabir', '/story', { ref: 'S3', status: 'todo' });
    expect(stories(await look())).toEqual(['S1 removed', 'S2 removed', 'S3 todo', 'S4 todo']);
  });

  it('is over once a planned story is finished: the approval was built on', async () => {
    await smallInBuild();
    await on('kabir', '/story', { ref: 'S1', status: 'done' });
    const now = await look('rohan');
    expect(targets(now)).toEqual([]);
    const r = await on('rohan', '/back', { to: 'brd_review', seen: seen(now) });
    expect([r.status, why(r)]).toEqual([409, expect.stringMatching(/S1 is finished already/)]);
  });
});

describe('the result, and the code of a story', () => {
  it('waits for QA again when it was accepted by mistake', async () => {
    await smallInBuild();
    for (const ref of ['S1', 'S2']) await on('kabir', '/story', { ref, status: 'done' });
    await on('ishita', '/release', { version: 1, since: (await look()).waiting.since, approve: true });
    const done = await look('ishita');
    expect(done).toMatchObject({ stage: 'done', back: [{ to: 'release', by: 'ishita', needsReason: false }] });
    await on('ishita', '/back', { to: 'release', seen: seen(done) });
    const now = await look('ishita');
    expect(now).toMatchObject({ stage: 'release', yourTurn: true, storyCount: { done: 2, total: 2 } });
    expect(docs(now, 'release_plan')).toEqual(['1 draft']);
  });

  it('takes back the approval of code, also when it was the last story', async () => {
    await smallInBuild();
    await on('kabir', '/story', { ref: 'S2', status: 'done' });
    await on('kabir', '/code', { refs: ['S1'] });
    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true });
    let now = await look('farah');
    expect(now).toMatchObject({ stage: 'release', code: [{ status: 'approved', canTakeBack: true }] });
    // Whoever asked for the code neither approves it nor takes that back.
    expect((await look('kabir')).code[0]?.canTakeBack).toBe(false);
    expect((await on('kabir', '/code/back', { ref: 'S1', version: 1 })).status).toBe(403);
    expect((await on('farah', '/code/back', { ref: 'S1', version: 1 })).status).toBe(200);
    now = await look('farah');
    expect(now).toMatchObject({ stage: 'build', toReview: 1, code: [{ status: 'checked', decidedBy: null, canDecide: true, canTakeBack: false }] });
    expect(stories(now)).toEqual(['S1 doing', 'S2 done']);
    expect((await on('farah', '/code/back', { ref: 'S1', version: 1 })).status).toBe(409);
  });

  it('leaves code alone that is in the repository already', async () => {
    await smallInBuild();
    await on('kabir', '/code', { refs: ['S1'] });
    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true });
    const { rows } = await db.query<{ id: string }>('SELECT id::text AS id FROM delivery_code');
    await savePull(db, rows[0]?.id ?? '', 'https://github.example/pull/1');
    expect((await look('farah')).code[0]?.canTakeBack).toBe(false);
    expect(why(await on('farah', '/code/back', { ref: 'S1', version: 1 }))).toMatch(/pull request/);
  });
});

describe('who may, and when', () => {
  it('is for whoever could take that decision, and shows to nobody else', async () => {
    await inInterview();
    for (const who of ['asha', 'kabir', 'farah', 'ishita']) {
      const r = await look(who);
      expect(r.back, who).toEqual([]);
      expect((await on(who, '/back', { to: 'brd_review', seen: seen(r) })).status, who).toBe(403);
    }
    expect((await look('root')).back).toHaveLength(1);
  });

  it('is never used on something else than the person saw', async () => {
    await inInterview();
    const old = await look('rohan');
    await firstOption();
    const r = await on('rohan', '/back', { to: 'brd_review', seen: seen(old) });
    expect([r.status, why(r)]).toEqual([409, expect.stringMatching(/kabir did something here/)]);
    // A comment takes nothing away, so it does not stand in the way.
    const now = await look('rohan');
    await on('kabir', '/comment', { text: 'Fees are in the ledger.' });
    expect((await on('rohan', '/back', { to: 'brd_review', seen: seen(now) })).status).toBe(200);
    expect((await on('rohan', '/back', { to: 'brd_review', seen: seen(await look()) })).status).toBe(409);
  });

  it('waits while the request is on hold, and is not for a cancelled one', async () => {
    await inInterview();
    await on('farah', '/hold', { on: true });
    let r = await look('rohan');
    expect(r.back).toEqual([]);
    expect(why(await on('rohan', '/back', { to: 'brd_review', seen: seen(r) }))).toMatch(/on hold/);
    await on('farah', '/hold', { on: false });
    await on('asha', '/cancel', { reason: 'Not needed' });
    r = await look('rohan');
    expect(r.back).toEqual([]);
    expect(why(await on('rohan', '/back', { to: 'brd_review', seen: seen(r) }))).toMatch(/cancelled/);
  });
});
