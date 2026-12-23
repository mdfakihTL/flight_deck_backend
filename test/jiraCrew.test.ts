import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { listCode } from '../src/delivery/codeRepo.js';
import { findRequest, listStories, type RequestRow } from '../src/delivery/deliveryRepo.js';
import type { Actor } from '../src/delivery/deliveryRules.js';
import { createJiraClient } from '../src/jira/jiraClient.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { findUserByUsername, toPublicUser } from '../src/users/usersRepo.js';
import { analysis, ASKED, checkReply, clearRequests, fakeChat, releasePlan, type FakeChat } from './deliveryFakes.js';
import { fakeJira, OWNER, type FakeJira, type Who } from './fakeJira.js';
import { addUser, testApp, testConfig, testDb } from './helpers.js';

/** The Coding agent and the release gate, worked from Jira. */

const DEV: Who = { accountId: 'acc-kabir', displayName: 'Kabir R' };
const LEAD: Who = { accountId: 'acc-farah', displayName: 'Farah S' };
const QA: Who = { accountId: 'acc-ishita', displayName: 'Ishita B' };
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
  for (const [username, role] of [['asha', 'requester'], ['rohan', 'product_owner'], ['kabir', 'developer'], ['farah', 'tech_lead'], ['ishita', 'qa']] as const) {
    await addUser(db, { username, password: 'pass-word-123', role });
    const row = await findUserByUsername(db, username);
    if (row) seats[username] = { user: toPublicUser(row), name: username, via: 'flightdeck' };
  }
});
afterAll(() => db.close());

const actor = (who: string): Actor => seats[who] as Actor;
beforeEach(async () => {
  await clearRequests(db);
  jira = fakeJira([OWNER, DEV, LEAD, QA, GUEST]);
  chat = fakeChat({ read: analysis(SMALL), releasePlan: { ...releasePlan, database: [] } });
  app = await testApp({ db, openWebUI: chat, config: testConfig({ jira: CFG, appUrl: 'https://app.example' }), jira: createJiraClient(CFG, jira.fetch, async () => undefined), delivery: { retryDelayMs: 0, settleMs: 3_600_000 } });
  for (const [who, name] of [[DEV, 'kabir'], [LEAD, 'farah'], [QA, 'ishita']] as const) await linkPerson(db, who.accountId, who.displayName, actor(name).user?.id ?? 0, 1);
  await app.jiraSync?.syncNow();
  await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
  await app.delivery.settle();
  await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
  await sync();
});
afterEach(() => app.close());

async function sync(): Promise<void> {
  for (let i = 0; i < 2; i += 1) {
    await app.delivery.settle();
    expect((await app.jiraSync?.syncNow())?.problems).toEqual([]);
  }
  await app.delivery.settle();
}
const request = async (): Promise<RequestRow> => (await findRequest(db, ID)) as RequestRow;
const item = (part: string): ReturnType<FakeJira['under']>[number] => {
  const found = jira.under('FDT-1').find((i) => i.summary.includes(part));
  if (!found) throw new Error(`no item ${part}: ${jira.under('FDT-1').map((i) => i.summary).join(' | ')}`);
  return found;
};
const stories = async (): Promise<string[]> => (await listStories(db, ID)).map((s) => s.status);
const codes = async (): Promise<string[]> => (await listCode(db, ID)).map((c) => `${c.story_ref} v${c.version} ${c.status}`);
const allDone = async (): Promise<void> => {
  for (const s of ['S1:', 'S2:']) jira.person.move(GUEST, item(s).key, 'done');
  await sync();
};

describe('the Coding agent from Jira', () => {
  it('starts on /build, and its work is approved by somebody else on the same item', async () => {
    const key = item('S1:').key;
    jira.person.comment(GUEST, key, '/build');
    await sync();
    expect(await codes()).toEqual([]);
    expect(jira.said(key).at(-1)).toMatch(/not linked to a FlightDeck seat/);
    jira.person.comment(DEV, key, '/build use the ledger');
    await sync();
    expect(await codes()).toEqual(['S1 v1 checked']);
    expect(chat.prompts.find((p) => p.job === 'code')?.prompt).toMatch(/<feedback>\s*use the ledger/);
    expect(item('S1:').status).toBe('indeterminate');
    expect(jira.said('FDT-1').join('\n')).toMatch(/Wrote the code for S1[\s\S]*Read the code for S1/);
    jira.person.comment(DEV, key, '/approve');
    await sync();
    expect(jira.said(key).at(-1)).toMatch(/somebody else reviews/);
    jira.person.comment(LEAD, key, '/changes name it after the fee');
    await sync();
    expect(await codes()).toEqual(['S1 v1 changes_requested', 'S1 v2 checked']);
    jira.person.comment(LEAD, key, '/approve');
    await sync();
    expect(await stories()).toEqual(['done', 'todo']);
    expect(item('S1:').status).toBe('done');
  });

  it('never tells Jira what a hidden test looks for', async () => {
    chat.set('check', (p) => checkReply(p, ['T2']));
    jira.person.comment(DEV, item('S1:').key, '/build');
    await sync();
    await allDone();
    const everything = JSON.stringify(jira.under('FDT-1')) + [...jira.issues.keys()].flatMap((k) => jira.said(k)).join('\n');
    expect(everything).not.toMatch(/hidden case of a paid fee/);
    expect(item('Accept the result').text).toMatch(/4 hidden acceptance tests in FlightDeck/);
  });

  it('says where /build belongs', async () => {
    jira.person.comment(DEV, 'FDT-1', '/build');
    await sync();
    expect(jira.said('FDT-1').at(-1)).toMatch(/on the item of the story/);
    jira.person.comment(LEAD, item('S1:').key, '/approve');
    await sync();
    expect(jira.said(item('S1:').key).at(-1)).toMatch(/No code for S1 waits for a review/);
  });
});

describe('the release gate from Jira', () => {
  it('waits on its own item, with the release plan attached, and QA’s move to Done is the yes', async () => {
    await allDone();
    expect((await request()).stage).toBe('release');
    const gate = item('Accept the result');
    expect(gate).toMatchObject({ status: 'new', files: ['REQ-1001 Release plan v1.docx'] });
    jira.person.move(LEAD, gate.key, 'done');
    await sync();
    expect((await request()).stage).toBe('release');
    expect(item('Accept the result').status).toBe('new');
    jira.person.move(QA, gate.key, 'done');
    await sync();
    expect((await request()).stage).toBe('done');
    expect(jira.issues.get('FDT-1')?.status).toBe('done');
    jira.person.move(QA, gate.key, 'new');
    await sync();
    expect(jira.said(gate.key).at(-1)).toMatch(/accepted already/);
    expect(item('Accept the result').status).toBe('done');
  });

  it('sends stories back by their id or their item, and waits for them', async () => {
    await allDone();
    const gate = item('Accept the result').key;
    jira.person.comment(QA, gate, '/changes The total is wrong');
    await sync();
    expect(jira.said(gate).at(-1)).toMatch(/Say which stories/);
    jira.person.comment(QA, gate, `/changes ${item('S2:').key} The total is wrong`);
    await sync();
    expect(await stories()).toEqual(['done', 'doing']);
    expect((await request()).stage).toBe('build');
    expect(item('S2:').status).toBe('indeterminate');
    jira.person.move(QA, gate, 'done');
    await sync();
    expect(jira.said(gate).at(-1)).toMatch(/nothing to accept yet/);
    jira.person.move(GUEST, item('S2:').key, 'done');
    await sync();
    jira.person.comment(QA, 'FDT-1', '/approve');
    await sync();
    expect((await request()).stage).toBe('done');
  });
});
