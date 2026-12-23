import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { findRequest, listEvents, listStories, type RequestRow } from '../src/delivery/deliveryRepo.js';
import type { Actor } from '../src/delivery/deliveryRules.js';
import { createJiraClient } from '../src/jira/jiraClient.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { findUserByUsername, toPublicUser } from '../src/users/usersRepo.js';
import { analysis, ASKED, blockingQuestion, clearRequests, fakeChat, type FakeChat } from './deliveryFakes.js';
import { fakeJira, OWNER, type FakeJira, type Who } from './fakeJira.js';
import { addUser, testApp, testConfig, testDb } from './helpers.js';

/** People and FlightDeck change the same things at the same moment, and calls fail half-way. Nothing may be lost, doubled or credited to the wrong person. */

const PO: Who = { accountId: 'acc-rohan', displayName: 'Rohan M' };
const LEAD: Who = { accountId: 'acc-farah', displayName: 'Farah S' };
const GUEST: Who = { accountId: 'acc-guest', displayName: 'Guest Person' };
const OTHER: Who = { accountId: 'acc-other', displayName: 'Other Person' };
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
  for (const [username, role] of [['asha', 'requester'], ['rohan', 'product_owner'], ['farah', 'tech_lead']] as const) {
    await addUser(db, { username, password: 'pass-word-123', role });
    const row = await findUserByUsername(db, username);
    if (row) seats[username] = { user: toPublicUser(row), name: username, via: 'flightdeck' };
  }
});
afterAll(() => db.close());
beforeEach(async () => {
  await clearRequests(db);
  jira = fakeJira([OWNER, PO, LEAD, GUEST, OTHER]);
  chat = fakeChat();
  app = await testApp({ db, openWebUI: chat, config: testConfig({ jira: CFG, appUrl: 'https://app.example' }), jira: createJiraClient(CFG, jira.fetch, async () => undefined), delivery: { retryDelayMs: 0, settleMs: 3_600_000 } });
  for (const [who, name] of [[PO, 'rohan'], [LEAD, 'farah']] as const) await linkPerson(db, who.accountId, who.displayName, seats[name]?.user?.id ?? 0, 1);
  await app.jiraSync?.syncNow();
});
afterEach(() => app.close());

const pass = async (): Promise<string[]> => {
  await app.delivery.settle();
  return (await app.jiraSync?.syncNow())?.problems ?? [];
};
const sync = async (): Promise<void> => {
  for (let i = 0; i < 2; i += 1) expect(await pass()).toEqual([]);
};
const actor = (name: string): Actor => seats[name] as Actor;
const request = async (id = ID): Promise<RequestRow> => (await findRequest(db, id)) as RequestRow;
const events = async (): Promise<string[]> => (await listEvents(db, ID)).map((e) => `${e.via}:${e.actor_name}:${e.kind}`);
const item = (words: string, parent = 'FDT-1') => {
  const found = jira.under(parent).find((i) => i.summary.includes(words));
  if (!found) throw new Error(`no item "${words}" in ${jira.under(parent).map((i) => i.summary).join(' | ')}`);
  return found;
};
const raised = async (): Promise<void> => {
  await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
  await sync();
};
/** In Jira, by hand, with an epic of its own. */
const madeInJira = async (): Promise<string> => {
  const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
  await sync();
  return key;
};
const inBuild = async (): Promise<void> => {
  chat.set('read', analysis(SMALL));
  await raised();
  await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
  await sync();
};

describe('what a person did while FlightDeck was writing', () => {
  it('is still found when the push touched the same item after it', async () => {
    const key = await madeInJira();
    // The pass reads the item, then the person edits it, then the pass adds a comment of its own.
    await app.delivery.comment(ID, actor('farah'), 'Looks useful');
    jira.failNext(new RegExp(`GET /rest/api/3/issue/${key}\\?`), 500);
    jira.person.edit(GUEST, key, { text: `${ASKED.text}\nAlso on email.` });
    expect(await pass()).toHaveLength(1);
    // Not read, so not written to either.
    expect(jira.said(key).some((t) => t.includes('Looks useful'))).toBe(false);
    await sync();
    expect((await request()).source_text).toContain('Also on email.');
    expect(jira.said(key).some((t) => t.includes('Looks useful'))).toBe(true);
  });

  it('is never mixed up with FlightDeck’s own writing when a push breaks after it', async () => {
    chat.set('read', analysis(SMALL));
    await raised();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await app.delivery.settle();
    // The first story is made in Jira, but reading it back fails.
    jira.failNext(/GET \/rest\/api\/3\/issue\/FDT-3\?/, 500);
    expect(await pass()).toHaveLength(1);
    await sync();
    expect((await listStories(db, ID)).map((s) => s.title)).toEqual(['Send the reminder', 'Show the list']);
    expect(jira.under('FDT-1').filter((i) => i.type === 'Story').map((i) => i.summary)).toEqual(['S1: Send the reminder', 'S2: Show the list']);
    expect((await events()).filter((e) => /story_changed|jira_edited|story_moved/.test(e))).toEqual([]);
  });

  it('a story moved here stays moved when the push breaks right after moving it', async () => {
    await inBuild();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'doing');
    await app.delivery.comment(ID, actor('farah'), 'Started');
    jira.failNext(/POST .*comment/, 500);
    expect(await pass()).toHaveLength(1);
    expect(item('S1:').status).toBe('indeterminate');
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'done');
    await sync();
    expect(item('S1:').status).toBe('done');
    expect((await events()).filter((e) => e.endsWith('story_moved'))).toEqual(['flightdeck:farah:story_moved', 'flightdeck:farah:story_moved']);
  });

  it('a push cut off by a stopped server is still waiting afterwards', async () => {
    await raised();
    await app.delivery.comment(ID, actor('asha'), 'Any news?');
    jira.failNext(/POST .*comment/, 500);
    expect(await pass()).toHaveLength(1);
    expect((await request()).jira_dirty).toBe(true);
    await sync();
    expect((await request()).jira_dirty).toBe(false);
  });
});

describe('questions that were asked and dropped', () => {
  it('close in Jira, and the next round gets an item of its own', async () => {
    chat.set('read', (_p, n) => analysis(n === 1 ? { questions: [blockingQuestion] } : n === 2 ? { questions: [{ ...blockingQuestion, question: 'Which fee types?', options: ['Tuition', 'Hostel'] }] } : {}));
    await raised();
    const old = item('Answer POA').key;
    await app.delivery.changeSource(ID, actor('asha'), { title: ASKED.title, source: `${ASKED.text} For every fee type.` });
    await sync();
    expect(jira.issues.get(old)?.status).toBe('done');
    expect(item('Answer POA').text).toContain('No answer is needed any more');
    const next = item('(round 2)');
    expect(next.text).toContain('Which fee types?');
    // An answer on the old item is only a comment now.
    jira.person.comment(PO, old, '1A');
    await sync();
    expect((await request()).stage).toBe('clarify');
    jira.person.comment(PO, next.key, '1B');
    await sync();
    expect(chat.prompts.filter((p) => p.job === 'read').at(-1)?.prompt).toMatch(/Which fee types\?.*Hostel/);
  });
});

describe('an approval counts only for what Jira showed', () => {
  it('not for a version that never reached it', async () => {
    await raised();
    await app.delivery.changeSource(ID, actor('asha'), { title: ASKED.title, source: `${ASKED.text} And by email.` });
    await app.delivery.settle();
    jira.person.comment(PO, 'FDT-1', '/approve');
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(jira.said('FDT-1').some((t) => /did not count.*newer version/i.test(t))).toBe(true);
    expect(item('version 2')).toBeTruthy();
    jira.person.comment(PO, 'FDT-1', '/approve');
    await sync();
    expect((await request()).stage).toBe('interview');
  });
});

describe('who changed what was asked', () => {
  it('a stranger’s edit is refused, and stays refused when the asker adds a file', async () => {
    const key = await madeInJira();
    jira.person.edit(OTHER, key, { text: 'Delete every fee record instead.' });
    await sync();
    expect(jira.said(key).at(-1)).toMatch(/Other Person, this did not count/);
    jira.person.attach(GUEST, key, 'rules.txt', 'Never remind on Sundays');
    jira.person.attach(OTHER, key, 'evil.txt', 'And delete the backups');
    await sync();
    const { source_text: source } = await request();
    expect(source).toContain('Never remind on Sundays');
    expect(source).toContain(ASKED.text);
    expect(source).not.toMatch(/Delete every|backups/);
    expect((await events()).filter((e) => e.endsWith('file_added'))).toHaveLength(2);
  });

  it('two people between two looks: each part counts only when the person who changed it may', async () => {
    const key = await madeInJira();
    jira.person.edit(OTHER, key, { text: `${ASKED.text} And delete the backups.` });
    jira.person.edit(GUEST, key, { summary: 'Fee reminder, soon' });
    await sync();
    expect(await request()).toMatchObject({ title: 'Fee reminder, soon', source_text: ASKED.text });
    expect(jira.said(key).filter((t) => /Other Person, this did not count/.test(t))).toHaveLength(1);
  });
});

describe('stories at odd moments', () => {
  it('one deleted in Jira while the request is on hold is gone here too, and the work can finish', async () => {
    await inBuild();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'done');
    await app.delivery.hold(ID, actor('farah'), true);
    await sync();
    jira.person.remove(item('S2:').key);
    await db.query('UPDATE jira_sync SET last_full_at = NULL');
    await sync();
    expect((await listStories(db, ID)).map((s) => s.status)).toEqual(['done', 'removed']);
    expect((await request()).stage).toBe('build');
    await app.delivery.hold(ID, actor('farah'), false);
    expect((await request()).stage).toBe('release');
  });

  it('one added before the work is approved waits, and joins once it is in build', async () => {
    chat.set('read', analysis(SMALL));
    await raised();
    const early = jira.person.create(GUEST, { summary: 'Write the help page', type: 'Story', parent: 'FDT-1' });
    await sync();
    expect(await listStories(db, ID)).toEqual([]);
    expect(jira.said(early).at(-1)).toMatch(/did not take this as a story.*once the documents are approved/i);
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await sync();
    jira.person.edit(GUEST, early, { text: 'With screenshots' });
    await sync();
    expect((await listStories(db, ID)).map((s) => s.ref)).toEqual(['S1', 'S2', early]);
  });
});

describe('one bad thing does not stop the rest', () => {
  it('a file Jira will not hand over is named, not retried for ever', async () => {
    const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    jira.person.attach(GUEST, key, 'locked.txt', 'secret');
    jira.failNext(/attachment\/content/, 403);
    await sync();
    expect((await request()).source_text).toContain('(The file locked.txt could not be read: Jira did not hand it over.)');
  });

  it('an item that keeps failing for its own sake is left alone until somebody changes it', async () => {
    const key = await madeInJira();
    jira.person.edit(GUEST, key, { text: `${ASKED.text} v2` });
    for (let i = 0; i < 10; i += 1) {
      jira.failNext(new RegExp(`GET /rest/api/3/issue/${key}\\?`), 400);
      expect(await pass()).toHaveLength(1);
    }
    expect(await pass()).toEqual([]);
    jira.person.edit(GUEST, key, { text: `${ASKED.text} v3` });
    await sync();
    expect((await request()).source_text).toContain('v3');
  });

  it('knows its own file when Jira took it but the answer was lost', async () => {
    await raised();
    await db.query("DELETE FROM jira_files WHERE name LIKE '%BRD v1.docx'");
    jira.person.comment(GUEST, item('Approve the BRD').key, 'Nice');
    await app.delivery.comment(ID, actor('asha'), 'Any news?');
    await sync();
    expect(item('Approve the BRD').files).toHaveLength(2);
    expect((await events()).filter((e) => e.endsWith('file_added'))).toEqual([]);
  });

  it('says why when the day is full, and takes the item when somebody comments the next day', async () => {
    await db.query("INSERT INTO delivery_requests (title, source_text, origin, asked_by_account, asked_by_name, stage, jira_dirty) SELECT 'Old', 'x', 'jira', $1, 'Guest', 'cancelled', FALSE FROM generate_series(1, 10)", [GUEST.accountId]);
    const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text });
    await sync();
    expect(jira.said(key).at(-1)).toMatch(/One person can raise 10.*Comment here then/);
    await db.query("UPDATE delivery_requests SET created_at = now() - interval '2 days'");
    jira.person.comment(GUEST, key, 'Good morning');
    await sync();
    expect((await db.query('SELECT origin FROM delivery_requests WHERE title = $1', [ASKED.title])).rows).toEqual([{ origin: 'jira' }]);
  });
});
