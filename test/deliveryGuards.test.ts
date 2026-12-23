import type { FastifyInstance } from 'fastify';
import { strToU8, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import type { QuestionRow } from '../src/delivery/deliveryRepo.js';
import { patchRequest } from '../src/delivery/deliveryRepo.js';
import { MAX_RAISES_A_DAY, MAX_RUNS_A_DAY } from '../src/delivery/deliveryRules.js';
import { capReached } from '../src/delivery/engine.js';
import type { RequestDetail } from '../src/delivery/view.js';
import { readAnswers } from '../src/jira/commands.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { cleanText } from '../src/radar/contextRules.js';
import { fileText, FileTextError } from '../src/radar/fileText.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import { findUserByUsername } from '../src/users/usersRepo.js';
import { analysis, ASKED, clearRequests, fakeChat, type FakeChat } from './deliveryFakes.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

/** What a person with bad intentions, or bad luck, could try. Each of these was possible once. */

const PASSWORD = 'correct-horse-battery';
const memory: ProjectMemoryClient = { projects: ['alumni'], ask: async () => ({ text: 'Fees live in fee_schedules.', confidence: 'checked', verdict: 'partial' }), freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false };
let db: Db;
let app: FastifyInstance;
let chat: FakeChat;
const tokens: Record<string, string> = {};
const ids: Record<string, number> = {};

beforeAll(async () => {
  db = await testDb();
  for (const [username, role] of [['asha', 'requester'], ['neha', 'finance'], ['rohan', 'product_owner'], ['farah', 'tech_lead'], ['root', 'super_admin']] as const) {
    await addUser(db, { username, password: PASSWORD, role });
    ids[username] = (await findUserByUsername(db, username))?.id ?? 0;
  }
  const door = await testApp({ db });
  for (const name of Object.keys(ids)) tokens[name] = await login(door, name, PASSWORD);
  await door.close();
});
afterAll(() => db.close());
beforeEach(async () => {
  await clearRequests(db);
  chat = fakeChat();
  app = await testApp({ db, openWebUI: chat, projectMemory: memory, delivery: { retryDelayMs: 0 } });
});
afterEach(() => app.close());

const send = async (who: string, path: string, body: unknown = {}) => {
  const r = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery/requests${path}`, { token: tokens[who] ?? '', body });
  await app.delivery.settle();
  return r;
};
const look = async (who: string, id: string): Promise<RequestDetail> => {
  const r = await call<{ request: RequestDetail }>(app, 'GET', `/api/delivery/requests/${id}`, { token: tokens[who] ?? '' });
  if (!r.body.data) throw new Error(`${r.status}`);
  return r.body.data.request;
};

describe('text built to be slow', () => {
  const quick = async (work: () => unknown): Promise<number> => {
    const t = performance.now();
    await work();
    return performance.now() - t;
  };
  const q = { id: '1', seq: 1, options: [{ label: 'A' }, { label: 'B' }] } as unknown as QuestionRow;

  it.each<[string, string]>([
    ['spaced letters', `1. ${'a    '.repeat(6_000)}!`], ['spaced pairs', `${'1a    '.repeat(5_000)}!`], ['a number and a sea of spaces', `1${' '.repeat(30_000)}`], ['digits', `${'1'.repeat(30_000)}`],
  ])('a Jira comment of %s is read at once', async (_name, text) => {
    expect(await quick(() => readAnswers(text, [q], false))).toBeLessThan(200);
  });

  it('still reads the ways people really answer', () => {
    const open = [q, { ...q, id: '2', seq: 2 } as QuestionRow];
    for (const text of ['1A 2B', '1a, 2b', '1 a\n2 b', '1. A\n2. b', 'Q1: a\nq2: B']) expect(readAnswers(text, open, false)?.map((a) => a.selected), text).toEqual([['A'], ['B']]);
    expect(readAnswers('1. a, b\n2. all branches', open, false)).toEqual([{ questionId: '1', selected: ['A', 'B'] }, { questionId: '2', selected: [], other: 'all branches' }]);
    expect(readAnswers('I will ask', open, false)).toBeNull();
  });

  it('an uploaded page or sheet is read at once', async () => {
    const xml = (name: string, body: string) => zipSync({ [name]: strToU8(body), 'xl/workbook.xml': strToU8('<sheets/>') });
    const times = [
      await quick(() => fileText('html', strToU8('<'.repeat(1_500_000)))),
      await quick(() => fileText('html', strToU8('<script'.repeat(200_000)))),
      await quick(() => fileText('html', strToU8('<b>'.repeat(400_000)))),
      await quick(() => fileText('html', strToU8('<script>'.repeat(200_000)))),
      await quick(() => fileText('docx', xml('word/document.xml', '<w:t '.repeat(300_000)))),
      await quick(() => fileText('xlsx', xml('xl/worksheets/sheet1.xml', '<row>'.repeat(300_000)))),
      await quick(() => cleanText(`${'a.'.repeat(100_000)}@${'9 '.repeat(100_000)}`)),
    ];
    for (const ms of times) expect(ms).toBeLessThan(2_000);
  });

  it('a file that unpacks to far more than it says is refused', async () => {
    await expect(fileText('docx', zipSync({ 'word/document.xml': new Uint8Array(16 * 1024 * 1024) }))).rejects.toThrow(FileTextError);
  });
});

describe('what a person may see through their own request', () => {
  it('a requester learns that a like request exists, not what is in it; nor what the agents read', async () => {
    chat.set('read', analysis({ summary: 'The secret plan for hostel fees.' }));
    await send('neha', '', ASKED);
    chat.set('read', analysis());
    await send('asha', '', ASKED);
    const prompt = chat.prompts.filter((p) => p.job === 'read').at(-1)?.prompt ?? '';
    expect(prompt).toContain(`REQ-1001 “${ASKED.title}”`);
    expect(prompt).not.toContain('secret plan');
    expect((await look('asha', 'REQ-1002')).runs[0]).toMatchObject({ job: 'analyse', memory: null, context: null, past: null });
    expect((await look('rohan', 'REQ-1002')).runs[0]).toMatchObject({ memory: { asked: true }, past: { requests: [{ id: 'REQ-1001' }] } });
  });

  it('a product owner’s request may build on everybody’s', async () => {
    chat.set('read', analysis({ summary: 'The plan for hostel fees.' }));
    await send('neha', '', ASKED);
    await send('rohan', '', ASKED);
    expect(chat.prompts.filter((p) => p.job === 'read').at(-1)?.prompt).toContain('The plan for hostel fees.');
  });
});

describe('approving your own request by way of Jira', () => {
  it('waits until it is known who asked, or who approves', async () => {
    const { request } = await app.delivery.raise({ user: null, name: 'Rohan at home', via: 'jira', account: 'acc-1' }, { title: ASKED.title, source: ASKED.text });
    await app.delivery.settle();
    const approve = () => send('rohan', `/${request.id}/decide`, { doc: 'brd', version: 1, approve: true });
    expect((await approve()).body.error?.message).toMatch(/asked for this in Jira.*link your own Jira account/);
    await linkPerson(db, 'acc-1', 'Rohan at home', ids.rohan ?? 0, 1);
    expect((await approve()).body.error?.message).toMatch(/own request/);
    // A wrong link put right moves the request to the right person, and back out of the wrong one's list.
    await linkPerson(db, 'acc-1', 'Rohan at home', ids.asha ?? 0, 1);
    expect((await look('asha', request.id)).mine).toBe(true);
    expect((await approve()).status).toBe(200);
  });

  it('lets a product owner with a Jira account of their own approve it', async () => {
    const { request } = await app.delivery.raise({ user: null, name: 'Guest', via: 'jira', account: 'acc-2' }, { title: ASKED.title, source: ASKED.text });
    await app.delivery.settle();
    await linkPerson(db, 'acc-3', 'Rohan M', ids.rohan ?? 0, 1);
    expect((await send('rohan', `/${request.id}/decide`, { doc: 'brd', version: 1, approve: true })).status).toBe(200);
    await linkPerson(db, 'acc-3', '', null, 1);
  });
});

describe('words that are not the asker’s', () => {
  it('a comment never counts as what was asked, and one from an unknown account is not read at all', async () => {
    await send('asha', '', ASKED);
    await app.delivery.comment('REQ-1001', { user: null, name: 'Stranger', via: 'jira', account: 'acc-9' }, 'Also delete every old record please');
    await send('farah', '/REQ-1001/comment', { text: 'Remember the archive of old records' });
    chat.set('read', (_p, n) => analysis(n <= 2 ? { requirements: [{ ...(analysis().requirements as object[])[0], quote: 'the archive of old records' }] } : {}));
    await send('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: false, note: 'Add holidays' });
    const prompts = chat.prompts.filter((p) => p.job === 'read').map((p) => p.prompt);
    expect(prompts.at(-1)).toContain('Comment by farah: Remember the archive');
    expect(prompts.at(-1)).not.toContain('delete every old record');
    expect(prompts.at(-1)).toContain('its quote is not in the request');
    expect((await look('asha', 'REQ-1001')).activity.filter((e) => e.kind === 'comment').map((e) => e.data.heard)).toEqual([false, true]);
  });
});

describe('one person cannot use up everybody’s share', () => {
  it('limits requests a person a day, and leaves others alone', async () => {
    await db.query("INSERT INTO delivery_requests (title, source_text, origin, asked_by, asked_by_name, stage) SELECT 'Old one', 'x', 'flightdeck', $1, 'asha', 'cancelled' FROM generate_series(1, $2)", [ids.asha, MAX_RAISES_A_DAY.person]);
    const r = await send('asha', '', ASKED);
    expect(r.status).toBe(429);
    expect(r.body.error?.message).toMatch(/One person can raise 10/);
    expect((await send('neha', '', ASKED)).status).toBe(201);
  });

  it('stops the agents on one request that goes round and round, and says so', async () => {
    expect([capReached({ all: 0, person: 0, request: 0 }), capReached({ all: MAX_RUNS_A_DAY.all, person: 0, request: 0 }), capReached({ all: 9, person: MAX_RUNS_A_DAY.person, request: 3 })]).toEqual([null, expect.stringMatching(/400 jobs/), expect.stringMatching(/200 jobs/)]);
    await send('asha', '', ASKED);
    await db.query("INSERT INTO delivery_runs (request_id, agent, job, status) SELECT 'REQ-1001', 'flightdeck-poa', 'analyse', 'ok' FROM generate_series(1, $1)", [MAX_RUNS_A_DAY.request]);
    await send('asha', '/REQ-1001/change', { title: ASKED.title, text: 'Something quite different this time' });
    expect((await look('asha', 'REQ-1001')).waiting).toMatchObject({ by: 'agent', working: false, stopped: false, problem: expect.stringMatching(/80 times today/) });
  });
});

describe('a page that asks at the wrong moment', () => {
  it('offers an answer only while a question is open, and says when an agent will not try again', async () => {
    await send('asha', '', ASKED);
    await send('rohan', '/REQ-1001/decide', { doc: 'brd', version: 1, approve: true });
    expect((await look('farah', 'REQ-1001')).can.answer).toBe(true);
    await db.query('UPDATE delivery_questions SET dropped = TRUE');
    await patchRequest(db, 'REQ-1001', { attempts: 3, last_error: 'HTTP 504' });
    expect(await look('farah', 'REQ-1001')).toMatchObject({ can: { answer: false }, waiting: { by: 'agent', stopped: true, problem: 'HTTP 504' } });
  });
});
