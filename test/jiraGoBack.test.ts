import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { findRequest, listDocs, listEvents, listQuestions, listStories, type RequestRow } from '../src/delivery/deliveryRepo.js';
import type { Actor } from '../src/delivery/deliveryRules.js';
import { createJiraClient } from '../src/jira/jiraClient.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { findUserByUsername, toPublicUser } from '../src/users/usersRepo.js';
import { analysis, ASKED, blockingQuestion, clearRequests, fakeChat, testPlan, type FakeChat } from './deliveryFakes.js';
import { fakeJira, OWNER, type FakeJira, type Who } from './fakeJira.js';
import { addUser, testApp, testConfig, testDb } from './helpers.js';

/** An approval taken back, seen from Jira: its item waits again, stories set aside are closed, and /back does the same from there. */

const PO: Who = { accountId: 'acc-rohan', displayName: 'Rohan M' };
const LEAD: Who = { accountId: 'acc-farah', displayName: 'Farah S' };
const GUEST: Who = { accountId: 'acc-guest', displayName: 'Guest Person' };
const CFG = { base: 'https://team.example', email: 'a@b.example', token: 't', projectKey: 'FDT', syncSeconds: 0 };
const ID = 'REQ-1001';
const SMALL = { fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' }, screens: [] };

let db: Db;
let app: FastifyInstance;
let jira: FakeJira;
let chat: FakeChat;
const seats: Record<string, Actor> = {};

beforeAll(async () => {
  db = await testDb();
  for (const [username, role] of [['asha', 'requester'], ['rohan', 'product_owner'], ['kabir', 'developer'], ['farah', 'tech_lead']] as const) {
    await addUser(db, { username, password: 'pass-word-123', role });
    const row = await findUserByUsername(db, username);
    if (row) seats[username] = { user: toPublicUser(row), name: username, via: 'flightdeck' };
  }
});
afterAll(() => db.close());
beforeEach(async () => {
  await clearRequests(db);
  jira = fakeJira([OWNER, PO, LEAD, GUEST]);
  jira.cancelledColumn(true);
  chat = fakeChat({ read: analysis(SMALL) });
  app = await testApp({ db, openWebUI: chat, config: testConfig({ jira: CFG, appUrl: 'https://app.example' }), jira: createJiraClient(CFG, jira.fetch, async () => undefined), delivery: { retryDelayMs: 0, settleMs: 3_600_000 } });
  for (const [who, name] of [[PO, 'rohan'], [LEAD, 'farah']] as const) await linkPerson(db, who.accountId, who.displayName, seats[name]?.user?.id ?? 0, 1);
  await app.jiraSync?.syncNow();
});
afterEach(() => app.close());

const sync = async (): Promise<void> => {
  for (let i = 0; i < 2; i += 1) {
    await app.delivery.settle();
    expect((await app.jiraSync?.syncNow())?.problems).toEqual([]);
  }
};
const actor = (name: string): Actor => seats[name] as Actor;
const request = async (): Promise<RequestRow> => (await findRequest(db, ID)) as RequestRow;
const stories = async (): Promise<string[]> => (await listStories(db, ID)).map((s) => `${s.ref} ${s.status}`);
const item = (words: string) => {
  const found = jira.under('FDT-1').find((i) => i.summary.includes(words));
  if (!found) throw new Error(`no item "${words}"`);
  return found;
};
const lastEvent = async () => (await listEvents(db, ID)).at(-1);
/** So what comes next is later on every clock. */
const pause = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
/** The design questions and the readback are answered, and the architecture is written. */
const designed = async (): Promise<void> => {
  for (let i = 0; i < 2; i += 1) {
    await app.delivery.settle();
    const open = (await listQuestions(db, ID)).filter((q) => q.answered_at === null);
    await app.delivery.answer(ID, actor('kabir'), { answers: open.map((q) => ({ questionId: q.id, selected: [q.options[0]?.label ?? ''] })) });
  }
  await app.delivery.settle();
};
const inBuild = async (): Promise<void> => {
  await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
  await sync();
  await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
  await sync();
};

describe('taken back in FlightDeck', () => {
  it('the approval waits in Jira again, the stories go to Cancelled, and it can be approved there', async () => {
    await inBuild();
    expect([item('Approve the BRD').status, item('S1:').status]).toEqual(['done', 'new']);
    await app.delivery.goBack(ID, actor('rohan'), { to: 'brd_review', note: 'Clicked by mistake' });
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect([item('Approve the BRD').status, item('S1:').status, item('S2:').status]).toEqual(['new', 'cancelled', 'cancelled']);
    expect(await stories()).toEqual(['S1 removed', 'S2 removed']);
    expect(jira.said('FDT-1').some((t) => t.includes('Took back the approval of the BRD, version 1') && t.includes('Clicked by mistake'))).toBe(true);
    const moves = jira.calls.filter((c) => c.startsWith('POST') && c.includes('/transitions')).length;
    await sync();
    expect(jira.calls.filter((c) => c.startsWith('POST') && c.includes('/transitions'))).toHaveLength(moves);

    jira.person.move(PO, item('Approve the BRD').key, 'done');
    await app.delivery.settle();
    await app.jiraSync?.syncNow();
    expect((await listDocs(db, ID)).find((d) => d.kind === 'brd')).toMatchObject({ status: 'approved', decided_via: 'jira' });
  });

  it('a board without a Cancelled status keeps the stories where they are, never as done', async () => {
    jira.cancelledColumn(false);
    await inBuild();
    await app.delivery.goBack(ID, actor('rohan'), { to: 'brd_review' });
    await sync();
    expect([item('Approve the BRD').status, item('S1:').status, item('S2:').status]).toEqual(['new', 'new', 'new']);
    // Somebody who missed it and moves one there changes nothing here.
    jira.person.move(LEAD, item('S1:').key, 'done');
    await sync();
    expect(await stories()).toEqual(['S1 removed', 'S2 removed']);
    expect(jira.said(item('S1:').key).at(-1)).toMatch(/S1 belongs to a plan that was set aside/);
  });

  it('an architecture that was set aside is worked on again, or closed when none is needed any more', async () => {
    chat.set('read', analysis());
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await app.delivery.settle();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await designed();
    await sync();
    expect(item('Approve the architecture').status).toBe('new');
    await app.delivery.goBack(ID, actor('rohan'), { to: 'brd_review' });
    await sync();
    expect(item('Approve the architecture').status).toBe('indeterminate');
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true, needsDesign: false });
    await sync();
    expect((await request()).stage).toBe('build');
    expect(item('Approve the architecture').status).toBe('cancelled');
  });

  it('makes no item for an architecture Jira never heard of', async () => {
    chat.set('read', analysis());
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await sync();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await designed();
    await app.delivery.goBack(ID, actor('rohan'), { to: 'brd_review' });
    await sync();
    expect((await listDocs(db, ID)).find((d) => d.kind === 'architecture')?.status).toBe('superseded');
    expect(jira.under('FDT-1').filter((i) => i.summary.includes('architecture'))).toEqual([]);
  });

  it('an approval of code written in Jira before that does not count for the second look', async () => {
    await inBuild();
    await app.delivery.askForCode(ID, actor('kabir'), { refs: ['S1'] });
    await sync();
    const s1 = item('S1:').key;
    jira.person.comment(LEAD, s1, '/approve');
    await pause();
    await app.delivery.decideCode(ID, actor('farah'), { ref: 'S1', version: 1, approve: true });
    await app.delivery.undoCode(ID, actor('farah'), { ref: 'S1', version: 1 });
    await sync();
    expect((await stories())[0]).toBe('S1 doing');
    expect(jira.said(s1).some((t) => t.includes('was taken back after you wrote this'))).toBe(true);
  });

  it('an approval written in Jira before that does not count for the second look', async () => {
    await inBuild();
    const written = new Date();
    await pause();
    await app.delivery.goBack(ID, actor('rohan'), { to: 'brd_review' });
    await expect(app.delivery.decide(ID, { ...actor('rohan'), via: 'jira' }, { doc: 'brd', version: 1, approve: true, decidedAt: written })).rejects.toThrow(/came back for a decision after you wrote this/);
  });
});

describe('/back in Jira', () => {
  it('takes the approval back on its own item, and only for somebody who may', async () => {
    await inBuild();
    const brd = item('Approve the BRD').key;
    jira.person.comment(GUEST, brd, '/back');
    await sync();
    expect((await request()).stage).toBe('build');
    expect(jira.said(brd).at(-1)).toMatch(/not linked to a FlightDeck seat/);
    jira.person.comment(PO, brd, '/back I meant to ask for changes');
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(await lastEvent()).toMatchObject({ kind: 'taken_back', via: 'jira', actor_name: 'rohan' });
    expect(item('Approve the BRD').status).toBe('new');
  });

  it('on the request itself it takes back the nearest one, and asks why when work goes with it', async () => {
    await inBuild();
    await app.delivery.moveStory(ID, actor('kabir'), 'S1', 'doing');
    await sync();
    jira.person.comment(PO, 'FDT-1', '/back');
    await sync();
    expect((await request()).stage).toBe('build');
    expect(jira.said('FDT-1').at(-1)).toMatch(/Say why.*the work on S1/s);
    jira.person.comment(PO, 'FDT-1', '/back The BRD misses the hostel fees');
    await sync();
    expect((await request()).stage).toBe('brd_review');
  });

  it('on a story it takes back the approval of its code', async () => {
    await inBuild();
    await app.delivery.askForCode(ID, actor('kabir'), { refs: ['S1'] });
    await sync();
    const s1 = item('S1:').key;
    jira.person.comment(LEAD, s1, '/approve');
    await sync();
    expect((await stories())[0]).toBe('S1 done');
    jira.person.comment(LEAD, s1, '/back');
    await sync();
    expect((await stories())[0]).toBe('S1 doing');
    expect(item('S1:').status).toBe('indeterminate');
  });

  it('counts only for the approval that stood when it was written', async () => {
    chat.set('testPlan', (p) => (p.includes('S3') ? JSON.stringify(testPlan).replaceAll('"S1"', '"S3"').replaceAll('"S2"', '"S4"') : testPlan));
    await inBuild();
    const brd = item('Approve the BRD').key;
    jira.person.comment(PO, brd, '/back');
    await pause();
    // Before FlightDeck reads that, the same is done in the app, and the BRD is approved again.
    await app.delivery.goBack(ID, actor('rohan'), { to: 'brd_review' });
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await sync();
    expect((await request()).stage).toBe('build');
    expect(jira.said(brd).at(-1)).toMatch(/after you wrote this.*Look again/s);
  });

  it('counts once, however many people write it before FlightDeck reads it', async () => {
    chat.set('read', analysis());
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await sync();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await designed();
    await app.delivery.decide(ID, actor('farah'), { doc: 'architecture', version: 1, approve: true });
    await sync();
    expect((await request()).stage).toBe('build');
    jira.person.comment(LEAD, 'FDT-1', '/back Wrong button');
    jira.person.comment(PO, 'FDT-1', '/back Wrong button');
    await pause();
    await sync();
    expect((await request()).stage).toBe('design_review');
    expect(jira.said('FDT-1').at(-1)).toMatch(/^.*rohan, this did not count\. farah did something here after you wrote this/);
  });

  it('works right after the slip, before FlightDeck has read the approval', async () => {
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await sync();
    const brd = item('Approve the BRD').key;
    jira.person.move(PO, brd, 'done');
    jira.person.comment(PO, brd, '/back');
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(item('Approve the BRD').status).toBe('new');
    jira.person.comment(PO, brd, '/approve');
    jira.person.comment(PO, brd, '/back');
    await sync();
    expect((await request()).stage).toBe('brd_review');
    // Moved there again after that, it is an approval.
    jira.person.move(PO, brd, 'done');
    await sync();
    expect((await request()).stage).toBe('build');
  });

  it('takes back nothing on an item that holds no approval', async () => {
    chat.set('read', (_p, n) => (n === 1 ? analysis({ ...SMALL, questions: [blockingQuestion] }) : analysis(SMALL)));
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await sync();
    const asked = item('Answer POA').key;
    const open = (await listQuestions(db, ID)).filter((q) => q.answered_at === null);
    await app.delivery.answer(ID, actor('rohan'), { answers: open.map((q) => ({ questionId: q.id, selected: [q.options[0]?.label ?? ''] })) });
    await sync();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await sync();
    expect((await request()).stage).toBe('build');
    jira.person.comment(PO, asked, '/back');
    await sync();
    expect((await request()).stage).toBe('build');
    expect(jira.said(asked).at(-1)).toMatch(/no approval on this item/);
  });

  it('on a story does not undo an approval given after it was written', async () => {
    await inBuild();
    await app.delivery.askForCode(ID, actor('kabir'), { refs: ['S1'] });
    await sync();
    const s1 = item('S1:').key;
    jira.person.comment(LEAD, s1, '/back');
    await pause();
    await app.delivery.decideCode(ID, actor('farah'), { ref: 'S1', version: 1, approve: true });
    await sync();
    expect((await stories())[0]).toBe('S1 done');
    expect(jira.said(s1).at(-1)).toMatch(/after you wrote this/);
  });

  it('is what FlightDeck names when somebody reopens an approval by hand', async () => {
    await inBuild();
    const brd = item('Approve the BRD').key;
    jira.person.move(PO, brd, 'new');
    await sync();
    expect(jira.said(brd).at(-1)).toMatch(/comment \/back/);
    expect(item('Approve the BRD').status).toBe('done');
  });
});
