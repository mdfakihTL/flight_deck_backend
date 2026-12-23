import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import type { RequestDetail } from '../src/delivery/view.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import { fileText } from '../src/radar/fileText.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { analysis, ASKED, askNothing, askOne, blockingQuestion, clearRequests, fakeChat, type FakeChat } from './deliveryFakes.js';
import { DRAWN, look as libraryLook } from './lookFakes.js';
import { addUser, call, login, testApp, testDb, type Answer } from './helpers.js';

const PASSWORD = 'correct-horse-battery';
const PEOPLE = [
  ['asha', 'requester'], ['neha', 'finance'], ['rohan', 'product_owner'], ['kabir', 'developer'], ['farah', 'tech_lead'], ['ishita', 'qa'], ['root', 'super_admin'],
] as const;

const memory: ProjectMemoryClient = {
  projects: ['alumni'],
  ask: async (_p, question) => ({ text: question.includes('Fee reminder') ? 'Fees live in fee_schedules.' : 'Nothing.', confidence: 'checked', verdict: 'partial' }),
  freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false,
};

let db: Db;
let app: FastifyInstance;
let chat: FakeChat;
const tokens: Record<string, string> = {};

// One database and one sign-in per seat for the whole file; each test starts with no requests.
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
  app = await testApp({ db, openWebUI: chat, projectMemory: memory, delivery: { retryDelayMs: 0 } });
});
afterEach(() => app.close());

type Got = Answer<{ request: RequestDetail }>;
const as = (who: string) => ({ token: tokens[who] ?? '' });
const post = async (who: string, path: string, body: unknown = {}): Promise<Got> => {
  const r = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery/requests${path}`, { ...as(who), body });
  await app.delivery.settle();
  return r;
};
const look = async (who: string, id = 'REQ-1001'): Promise<RequestDetail> => {
  const r = await call<{ request: RequestDetail }>(app, 'GET', `/api/delivery/requests/${id}`, as(who));
  if (!r.body.data) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.request;
};
const raise = (who = 'asha', over: object = {}): Promise<Got> => post(who, '', { ...ASKED, ...over });
const openAnswers = (r: RequestDetail, pick: (q: RequestDetail['questions'][number]) => object) => r.questions.filter((q) => !q.answeredAt).map((q) => ({ questionId: q.id, ...pick(q) }));

/** From a new request to the readback, the way people would do it. */
async function toBuild(): Promise<RequestDetail> {
  await raise();
  await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true });
  await post('kabir', '/REQ-1001/answer', { answers: openAnswers(await look('kabir'), (q) => ({ selected: [q.options[0]?.label] })) });
  await post('kabir', '/REQ-1001/answer', { answers: openAnswers(await look('kabir'), (q) => ({ selected: [q.options[0]?.label] })) });
  await post('farah', '/REQ-1001/decide', { doc: 'architecture', version: 1, approve: true });
  return look('kabir');
}

describe('a request from first message to done', () => {
  it('writes the BRD and mockup, interviews, designs, plans, builds and leaves a full history', async () => {
    const raised = await raise();
    expect(raised.status).toBe(201);
    let r = await look('asha');
    expect(r).toMatchObject({ id: 'REQ-1001', stage: 'brd_review', mine: true, yourTurn: false, waiting: { by: 'people', working: false } });
    expect(r.documents.map((d) => [d.kind, d.version, d.status])).toEqual(expect.arrayContaining([['brd', 1, 'draft'], ['mockup', 1, 'draft']]));

    expect((await look('rohan')).yourTurn).toBe(true);
    expect((await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true })).status).toBe(200);
    r = await look('kabir');
    expect(r).toMatchObject({ stage: 'interview', yourTurn: true, needsDesign: true });
    expect(r.questions.at(-1)).toMatchObject({ question: 'Where are reminders kept?', roundTitle: 'Data' });

    await post('kabir', '/REQ-1001/answer', { answers: openAnswers(r, () => ({ selected: ['Same database'] })) });
    r = await look('kabir');
    expect(r.questions.at(-1)?.kind).toBe('readback');
    expect(r.design.decisions.find((d) => d.id === 'database')).toMatchObject({ choice: 'Same database', by: 'person', person: 'kabir' });
    expect(chat.prompts.some((p) => p.job === 'facts')).toBe(false);

    await post('kabir', '/REQ-1001/answer', { answers: openAnswers(r, () => ({ selected: ['Write the architecture'] })) });
    r = await look('farah');
    expect(r).toMatchObject({ stage: 'design_review', yourTurn: true });
    const compliance = r.documents.find((d) => d.kind === 'architecture')?.meta.compliance as { met: number; exceptions: number; agreed: number };
    expect(compliance).toMatchObject({ exceptions: 1, agreed: 62 });

    await post('farah', '/REQ-1001/decide', { doc: 'architecture', version: 1, approve: true });
    r = await look('kabir');
    expect(r).toMatchObject({ stage: 'build', stories: [{ ref: 'S1', status: 'todo' }, { ref: 'S2' }] });

    await post('kabir', '/REQ-1001/story', { ref: 'S1', status: 'done' });
    await post('kabir', '/REQ-1001/story', { ref: 'S2', status: 'done' });
    r = await look('ishita');
    expect(r).toMatchObject({ stage: 'release', yourTurn: true, can: { release: true } });
    expect((await post('kabir', '/REQ-1001/release', { version: 1, since: r.waiting.since, approve: true })).status).toBe(403);
    expect((await post('ishita', '/REQ-1001/release', { version: 1, since: r.waiting.since, approve: true })).status).toBe(200);
    r = await look('asha');
    expect(r).toMatchObject({ stage: 'done', storyCount: { done: 2, total: 2 } });

    expect(r.lifecycle.map((s) => [s.stage, s.state])).toEqual([
      ['analyse', 'done'], ['clarify', 'skipped'], ['brd_review', 'done'], ['interview', 'done'], ['design', 'done'], ['design_review', 'done'], ['plan', 'done'], ['test_plan', 'done'], ['release_plan', 'done'], ['build', 'done'], ['release', 'done'], ['done', 'done'],
    ]);
    expect(r.lifecycle.find((s) => s.stage === 'brd_review')).toMatchObject({ finishedBy: 'rohan', visits: 1 });
    expect(r.activity.map((e) => e.kind)).toEqual([
      'raised', 'started', 'wrote', 'approved', 'started', 'asked', 'answered', 'started', 'asked', 'confirmed', 'started', 'wrote', 'approved', 'started', 'planned', 'started', 'wrote', 'started', 'wrote', 'story_moved', 'story_moved', 'built', 'accepted',
    ]);
    // What each agent read is on record: project memory, asked under this request's id.
    expect(r.runs.map((x) => [x.job, x.status])).toEqual([['analyse', 'ok'], ['interview', 'ok'], ['interview', 'ok'], ['design', 'ok'], ['plan', 'ok'], ['test_plan', 'ok'], ['release_plan', 'ok']]);
    expect((await look('kabir')).runs[0]?.memory).toMatchObject({ asked: true, confidence: 'checked' });
    expect(chat.prompts[0]?.prompt).toContain('fee_schedules');

    await post('farah', '/REQ-1001/story', { ref: 'S2', status: 'doing' });
    expect(await look('asha')).toMatchObject({ stage: 'build' });
  });

  it('asks first when something is missing, and reads the answers', async () => {
    chat.set('read', (_p, n) => analysis(n === 1 ? { questions: [blockingQuestion] } : { fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' }, screens: [] }));
    await raise();
    let r = await look('asha');
    expect(r).toMatchObject({ stage: 'clarify', yourTurn: true });
    expect((await post('neha', '/REQ-1001/answer', {})).status).toBe(404);
    expect((await post('asha', '/REQ-1001/answer', {})).body.error?.message).toMatch(/no answer yet/);
    await post('asha', '/REQ-1001/answer', { answers: openAnswers(r, () => ({ other: 'Pune and Mumbai' })) });
    r = await look('asha');
    expect(r.stage).toBe('brd_review');
    expect(chat.prompts.filter((p) => p.job === 'read')[1]?.prompt).toContain('Pune and Mumbai');
    // No fence broken and no screen: no mockup, and straight to stories once approved.
    expect(chat.prompts.some((p) => p.job === 'mockup')).toBe(false);
    await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true });
    r = await look('kabir');
    expect(r.stage).toBe('build');
    expect(r.lifecycle.filter((s) => s.state === 'skipped').map((s) => s.stage)).toEqual(['interview', 'design', 'design_review']);
  });

  it('goes on with assumptions when nobody knows', async () => {
    chat.set('read', (_p, n) => analysis(n === 1 ? { questions: [blockingQuestion] } : {}));
    await raise();
    await post('asha', '/REQ-1001/answer', { assumeRest: true });
    expect(await look('asha')).toMatchObject({ stage: 'brd_review' });
  });
});

describe('changes', () => {
  it('writes the next BRD version from what the product owner asked for', async () => {
    await raise();
    expect((await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: false })).status).toBe(400);
    await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: false, note: 'Say what happens on holidays' });
    const r = await look('rohan');
    expect(r.stage).toBe('brd_review');
    expect(r.documents.filter((d) => d.kind === 'brd').map((d) => [d.version, d.status])).toEqual([[2, 'draft'], [1, 'changes_requested']]);
    expect(chat.prompts.filter((p) => p.job === 'read')[1]?.prompt).toContain('Say what happens on holidays');
    // The version that was read is the one that is decided.
    expect((await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true })).status).toBe(409);
  });

  it('takes a reviewer’s change into the design, and reads back only if a decision is different', async () => {
    await raise();
    await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true });
    await post('kabir', '/REQ-1001/answer', { assumeRest: true });
    await post('kabir', '/REQ-1001/answer', { answers: openAnswers(await look('kabir'), () => ({ other: 'Use a new database after all' })) });
    expect(chat.prompts.filter((p) => p.job === 'interview').at(-1)?.prompt).toContain('Use a new database after all');
    await post('kabir', '/REQ-1001/answer', { answers: openAnswers(await look('kabir'), () => ({ selected: ['Write the architecture'] })) });
    await post('farah', '/REQ-1001/decide', { doc: 'architecture', version: 1, approve: false, note: 'Explain the retry' });
    let r = await look('farah');
    expect(r.stage).toBe('design_review');
    expect(r.documents.filter((d) => d.kind === 'architecture').map((d) => d.version)).toEqual([2, 1]);
    chat.set('interview', { ...askNothing, settled: [{ decision: 'database', choice: 'New database', why: 'Asked for', by: 'default' }] });
    await post('farah', '/REQ-1001/decide', { doc: 'architecture', version: 2, approve: false, note: 'Use a new database' });
    r = await look('kabir');
    expect(r).toMatchObject({ stage: 'interview' });
    expect(r.questions.at(-1)).toMatchObject({ kind: 'readback', answer: null });
  });

  it('reads the request again when its words change, and never uses an answer to the old words', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    chat.set('read', async (p, n) => {
      if (n === 1) await held;
      return p.includes('Send an email reminder') ? analysis({ summary: 'Email', requirements: [{ id: 'R1', text: 'Email', quote: 'Send an email reminder', priority: 'must', acceptance: ['Given a fee When due Then email'] }] }) : analysis();
    });
    await call(app, 'POST', '/api/delivery/requests', { ...as('asha'), body: ASKED });
    await expect.poll(() => chat.prompts.length).toBe(1);
    await call(app, 'POST', '/api/delivery/requests/REQ-1001/change', { ...as('asha'), body: { title: 'Fee reminder by email', text: 'Send an email reminder three days before fees are due, please.' } });
    release();
    await app.delivery.settle();
    const r = await look('asha');
    expect(r).toMatchObject({ title: 'Fee reminder by email', stage: 'brd_review', analysis: { summary: 'Email' } });
    expect(r.runs.map((x) => x.status)).toEqual(['not_used', 'ok']);
    expect(r.documents.filter((d) => d.kind === 'brd')).toHaveLength(1);
  });
});

describe('who may do what', () => {
  it('keeps a request to its asker and the seats that see all, and approvals to the right seat', async () => {
    await raise();
    expect((await call(app, 'GET', '/api/delivery/requests/REQ-1001', as('neha'))).status).toBe(404);
    const list = await call<{ requests: unknown[]; activity: unknown[] }>(app, 'GET', '/api/delivery/requests', as('neha'));
    expect(list.body.data).toMatchObject({ requests: [], activity: [], can: { raise: true, seeAll: false } });
    const all = await call<{ requests: unknown[]; activity: unknown[] }>(app, 'GET', '/api/delivery/requests', as('kabir'));
    expect(all.body.data?.requests).toHaveLength(1);
    expect(all.body.data?.activity.length).toBeGreaterThan(1);
    for (const who of ['asha', 'kabir', 'farah']) expect((await post(who, '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true })).status).toBe(403);
    expect((await call(app, 'GET', '/api/delivery/requests')).status).toBe(401);
  });

  it('lets nobody approve their own request, except the super admin', async () => {
    await raise('rohan');
    expect((await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true })).body.error?.message).toMatch(/own request/);
    expect((await post('root', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true })).status).toBe(200);
  });

  it('raises once for a double click', async () => {
    expect((await raise('asha', { key: 'form-12345678' })).status).toBe(201);
    expect((await raise('asha', { key: 'form-12345678' })).status).toBe(200);
    expect((await call<{ requests: unknown[] }>(app, 'GET', '/api/delivery/requests', as('asha'))).body.data?.requests).toHaveLength(1);
  });
});

describe('when things go wrong', () => {
  it('tries three times, says why, and goes on when a person presses Try again', async () => {
    chat.set('read', () => { throw new UpstreamError('openwebui', 'Open WebUI took too long to answer.'); });
    await raise();
    let r = await look('asha');
    expect(r.waiting).toMatchObject({ by: 'agent', working: false, problem: 'Open WebUI took too long to answer.' });
    expect(r.can.retry).toBe(true);
    expect(r.activity.filter((e) => e.kind === 'failed')).toHaveLength(3);
    chat.set('read', analysis());
    await post('asha', '/REQ-1001/retry');
    r = await look('asha');
    expect(r.stage).toBe('brd_review');
  });

  it('refuses an answer with a made-up quote, and tells the agent why', async () => {
    chat.set('read', (_p, n) => (n === 1 ? analysis({ requirements: [{ id: 'R1', text: 'x', quote: 'words nobody ever wrote here', priority: 'must', acceptance: ['Given a When b Then c'] }] }) : analysis()));
    await raise();
    expect(chat.prompts[1]?.prompt).toMatch(/APP ERROR[\s\S]*quote is not in the request/);
    expect(await look('asha')).toMatchObject({ stage: 'brd_review', runs: [{ tries: 2 }] });
  });

  it('writes the BRD even when the mockup fails', async () => {
    chat.set('mockup', 'sorry');
    await raise();
    const r = await look('asha');
    expect(r.documents.map((d) => d.kind)).toEqual(['brd']);
    expect(r.activity.at(-1)?.text).toMatch(/mockup could not be drawn/);
  });

  it('draws the mockup on the screen it changes, and says so', async () => {
    chat = fakeChat({ read: analysis({ screens: [{ name: 'Fees', purpose: 'x', today: 'library /fees' }] }), mockup: DRAWN });
    await app.close();
    app = await testApp({ db, openWebUI: chat, delivery: { retryDelayMs: 0 }, looks: async () => [libraryLook] });
    await raise();
    const r = await look('asha');
    expect(r.documents.find((d) => d.kind === 'mockup')?.meta).toMatchObject({ look: { app: 'library', commit: 'abc1234', screens: ['/fees'], changed: true } });
    expect(r.activity.at(-1)?.text).toMatch(/mockup drawn on the library screen as it is today \(\/fees\)/);
    expect(chat.prompts.find((p) => p.job === 'mockup')?.prompt).toMatch(/Fees and reminders/);
  });

  it('says when a mockup is only a sketch', async () => {
    await raise();
    expect((await look('asha')).activity.at(-1)?.text).toMatch(/rough mockup, not in the application’s own look/);
  });

  it('pauses, resumes, cancels and reopens', async () => {
    await raise();
    expect((await post('kabir', '/REQ-1001/hold', { on: true })).status).toBe(403);
    await post('farah', '/REQ-1001/hold', { on: true, reason: 'Budget' });
    expect((await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true })).body.error?.message).toMatch(/on hold/);
    await post('farah', '/REQ-1001/hold', { on: false });
    expect((await post('asha', '/REQ-1001/cancel', { reason: '' })).status).toBe(400);
    await post('asha', '/REQ-1001/cancel', { reason: 'Not needed' });
    let r = await look('asha');
    expect(r).toMatchObject({ stage: 'cancelled', can: { reopen: true, cancel: false } });
    expect(r.lifecycle.at(-1)).toMatchObject({ stage: 'cancelled', state: 'now' });
    await post('asha', '/REQ-1001/reopen');
    r = await look('asha');
    expect(r.stage).toBe('brd_review');
  });

  it('says so when the agents are not connected', async () => {
    const bare = await testApp({ db });
    const r = await call(bare, 'POST', '/api/delivery/requests', { ...as('asha'), body: ASKED });
    expect(r).toMatchObject({ status: 503 });
    await bare.close();
  });

  it('gives a job back when the server stops', async () => {
    chat.set('read', () => new Promise(() => undefined));
    await call(app, 'POST', '/api/delivery/requests', { ...as('asha'), body: ASKED });
    await expect.poll(() => chat.prompts.length).toBe(1);
    await app.delivery.stop();
    const { rows } = await db.query<{ busy_token: string | null }>('SELECT busy_token FROM delivery_requests');
    expect(rows[0]?.busy_token).toBeNull();
    const next = await testApp({ db, openWebUI: fakeChat(), delivery: { retryDelayMs: 0 } });
    expect(await next.delivery.resumeWaiting()).toBe(1);
    await next.delivery.settle();
    expect(await look('asha')).toMatchObject({ stage: 'brd_review' });
    await next.close();
  });
});

describe('documents and files', () => {
  it('serves each version to read, and as a file that opens in Word', async () => {
    await toBuild();
    const brd = await call<{ body: string }>(app, 'GET', '/api/delivery/requests/REQ-1001/documents/brd/1', as('asha'));
    expect(brd.body.data?.body).toContain('# BRD: Fee reminder on WhatsApp');
    const word = await app.inject({ method: 'GET', url: '/api/delivery/requests/REQ-1001/documents/architecture/1/file?format=docx', headers: { authorization: `Bearer ${tokens.asha}` } });
    expect(word.headers['content-disposition']).toContain('REQ-1001-architecture-v1.docx');
    expect(await fileText('docx', new Uint8Array(word.rawPayload))).toContain('Mandatory standards');
    const page = await app.inject({ method: 'GET', url: '/api/delivery/requests/REQ-1001/documents/mockup/1/file?format=html', headers: { authorization: `Bearer ${tokens.asha}` } });
    expect(page.headers['content-security-policy']).toBe('sandbox');
    expect(page.body).not.toMatch(/<script|onclick/);
    expect((await call(app, 'GET', '/api/delivery/requests/REQ-1001/documents/mockup/1/file?format=docx', as('asha'))).status).toBe(400);
    expect((await call(app, 'GET', '/api/delivery/requests/REQ-1001/documents/brd/1', as('neha'))).status).toBe(404);
  });

  it('reads uploaded files into words, without personal details', async () => {
    const form = new FormData();
    form.append('files', new Blob(['Call Ravi on 98765 43210 about fees']), 'notes.txt');
    form.append('files', new Blob(['x']), 'photo.png');
    const body = new Response(form);
    const r = await app.inject({ method: 'POST', url: '/api/delivery/read-files', headers: { authorization: `Bearer ${tokens.asha}`, 'content-type': body.headers.get('content-type') ?? '' }, payload: Buffer.from(await body.arrayBuffer()) });
    expect(r.json().data).toMatchObject({ files: [{ name: 'notes.txt', text: 'Call Ravi on [number removed] about fees', masked: 1 }], failed: [{ name: 'photo.png' }] });
  });

  it('asks in rounds, and refuses an option that is not on offer', async () => {
    await raise();
    await post('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true });
    const r = await look('kabir');
    expect((await post('kabir', '/REQ-1001/answer', { answers: openAnswers(r, () => ({ selected: ['A blockchain'] })) })).status).toBe(400);
    expect(askOne.ask[0]?.options).toHaveLength(2);
  });
});
