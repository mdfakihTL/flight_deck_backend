import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { findRequest, listEvents, listStories, type RequestRow } from '../src/delivery/deliveryRepo.js';
import type { Actor } from '../src/delivery/deliveryRules.js';
import { createJiraClient, isDropped } from '../src/jira/jiraClient.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { findUserByUsername, toPublicUser } from '../src/users/usersRepo.js';
import { analysis, ASKED, blockingQuestion, clearRequests, fakeChat, type FakeChat } from './deliveryFakes.js';
import { fakeJira, OWNER, type FakeJira, type Who } from './fakeJira.js';
import { addUser, testApp, testConfig, testDb } from './helpers.js';

/** Jira does what it was asked but the answer never comes, says no for good, or stops showing an item. FlightDeck's own token belongs to a product owner here, as it may in life. */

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

/** The token's account is the product owner's own. */
const ownerApproves = (): Promise<void> => linkPerson(db, OWNER.accountId, OWNER.displayName, seats.rohan?.user?.id ?? 0, 1);
const stories = async (): Promise<string[]> => (await listStories(db, ID)).map((s) => `${s.ref} ${s.status}`);
const later = (minutes: number): Promise<unknown> => db.query("UPDATE jira_links SET making_at = making_at - make_interval(mins => $1)", [minutes]);
const fullLook = async (): Promise<void> => {
  await db.query('UPDATE jira_sync SET last_full_at = NULL');
  await sync();
};

describe('Jira did it, but the answer was lost', () => {
  it('FlightDeck’s own move is never read as the approval of the person whose token it uses', async () => {
    await ownerApproves();
    await raised();
    const brd = item('Approve the BRD').key;
    await app.delivery.cancel(ID, actor('farah'), 'Not now');
    jira.loseNext(new RegExp(`POST .*${brd}/transitions`));
    expect(await pass()).toHaveLength(1);
    expect(item('Approve the BRD').status).toBe('done');
    await app.delivery.reopen(ID, actor('farah'));
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(await events()).not.toContain('jira:rohan:approved');
    expect(item('Approve the BRD').status).toBe('new');

    // By hand, from the same account, it is an approval.
    jira.person.move(OWNER, brd, 'done');
    await sync();
    expect(await events()).toContain('jira:rohan:approved');
  });

  it('the same when search does not show the move yet', async () => {
    await ownerApproves();
    await raised();
    await app.delivery.cancel(ID, actor('farah'), 'Not now');
    jira.searchLags(true);
    jira.loseNext(new RegExp(`POST .*${item('Approve the BRD').key}/transitions`));
    await pass();
    await app.delivery.reopen(ID, actor('farah'));
    await sync();
    jira.searchLags(false);
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(item('Approve the BRD').status).toBe('new');
  });

  it('a newer story status here is not undone by the older one that got through', async () => {
    await ownerApproves();
    await inBuild();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'done');
    jira.loseNext(/POST .*transitions/);
    await pass();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'todo');
    await sync();
    expect((await stories())[0]).toBe('S1 todo');
    expect(item('S1:').status).toBe('new');
    expect(await events()).not.toContain('jira:rohan:story_moved');
  });

  it('an item is made once, though search is slow to show it', async () => {
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    jira.searchLags(true);
    jira.loseNext(/POST \/rest\/api\/3\/issue$/);
    await pass();
    await pass();
    expect(jira.issues.size).toBe(1);
    jira.searchLags(false);
    await sync();
    expect([...jira.issues.values()].filter((i) => i.type.name === 'Epic')).toHaveLength(1);
    expect(jira.under('FDT-1').map((i) => i.summary)).toContain('REQ-1001: Approve the BRD (version 1)');
  });

  it('one that really was not made is made again after a while', async () => {
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    jira.failNext(/POST \/rest\/api\/3\/issue$/, 500);
    await pass();
    await pass();
    expect(jira.issues.size).toBe(0);
    await later(4);
    await sync();
    expect(jira.under('FDT-1')).not.toEqual([]);
  });

  it('a second copy FlightDeck made is not taken for a person’s story or request', async () => {
    await inBuild();
    const s1 = jira.issues.get(item('S1:').key);
    jira.person.create(OWNER, { summary: s1?.summary ?? '', type: 'Story', parent: 'FDT-1', labels: s1?.labels ?? [] });
    jira.person.create(OWNER, { summary: `CLONE - ${s1?.summary}`, type: 'Story', parent: 'FDT-1', labels: s1?.labels ?? [] });
    await sync();
    expect((await stories()).filter((s) => s.startsWith('FDT-'))).toHaveLength(1);
  });

  it('a comment that got through is not posted twice', async () => {
    await raised();
    await app.delivery.comment(ID, actor('asha'), 'Any news?');
    jira.loseNext(/POST .*comment/);
    await pass();
    await sync();
    expect(jira.said('FDT-1').filter((t) => t.includes('Any news?'))).toHaveLength(1);
  });

  it('a failed welcome is sent later, and is never a refusal', async () => {
    const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    jira.failNext(/POST .*comment/, 500);
    expect(await pass()).toHaveLength(1);
    await sync();
    const said = jira.said(key);
    expect(said.filter((t) => t.includes('did not count'))).toEqual([]);
    expect(said.filter((t) => t.includes('REQ-1001'))).toHaveLength(1);
    expect(await request()).toMatchObject({ stage: 'brd_review', source_text: ASKED.text });
  });
});

describe('a person was there a moment earlier', () => {
  it('a move made after the look is not written over', async () => {
    await inBuild();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'doing');
    const key = item('S1:').key;
    jira.before(new RegExp(`GET .*/${key}\\?`), () => jira.person.move(LEAD, key, 'done'));
    expect(await pass()).toEqual([]);
    expect(item('S1:').status).toBe('done');
    await sync();
    expect((await stories())[0]).toBe('S1 done');
    expect(await events()).toContain('jira:farah:story_moved');
  });

  it('nor an edit, which is on record before the new version is written', async () => {
    await raised();
    const key = item('Approve the BRD').key;
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: false, note: 'Say who sends it' });
    await app.delivery.settle();
    jira.before(new RegExp(`GET .*/${key}\\?`), () => jira.person.edit(LEAD, key, { text: 'My notes' }));
    await pass();
    expect(item('Approve the BRD').text).toBe('My notes');
    await sync();
    expect(await events()).toContain('jira:farah:jira_edited');
    expect(item('Approve the BRD (version 2)').text).toContain('Say who');
  });

  it('nor what could not be read after many tries', async () => {
    await inBuild();
    const key = item('S1:').key;
    jira.person.move(LEAD, key, 'done');
    for (let i = 0; i < 10; i += 1) {
      jira.failNext(new RegExp(`GET .*/${key}\\?`), 400);
      await pass();
    }
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'doing');
    await pass();
    expect(item('S1:').status).toBe('done');
  });
});

describe('what a status and a text mean', () => {
  it('“Rejected” is not a yes', async () => {
    await raised();
    const brd = item('Approve the BRD').key;
    jira.person.move(PO, brd, 'rejected');
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(jira.said(brd).at(-1)).toMatch(/“Rejected” is not an approval.*\/changes/);
    expect(item('Approve the BRD').status).toBe('new');
  });

  it('a rejected story is dropped, not done, and counts again when it is moved back', async () => {
    await inBuild();
    jira.person.move(LEAD, item('S1:').key, 'rejected');
    await sync();
    expect((await stories())[0]).toBe('S1 removed');
    jira.person.move(LEAD, item('S1:').key, 'new');
    await sync();
    expect((await stories())[0]).toBe('S1 todo');
  });

  it('a stranger’s refused words stay out when the asker changes only the name', async () => {
    const key = await madeInJira();
    jira.person.edit(OTHER, key, { text: 'Delete every fee record instead.' });
    await sync();
    jira.person.edit(GUEST, key, { summary: 'Fee reminder, renamed' });
    await sync();
    expect(await request()).toMatchObject({ title: 'Fee reminder, renamed', source_text: ASKED.text });
  });
});

describe('items that go away and come back', () => {
  it('a deleted approval item is made again when the next version waits', async () => {
    chat.set('read', (_p: string, n: number) => analysis(n === 2 ? { questions: [blockingQuestion] } : {}));
    await raised();
    const old = item('Approve the BRD').key;
    await app.delivery.changeSource(ID, actor('asha'), { title: ASKED.title, source: `${ASKED.text} And by email.` });
    await sync();
    jira.person.remove(old);
    await fullLook();
    jira.person.comment(PO, item('Answer POA').key, '1A');
    await sync();
    const again = item('Approve the BRD (version 2)');
    expect(again.files).toContain('REQ-1001 BRD v2.docx');
    jira.person.move(PO, again.key, 'done');
    await sync();
    expect(await events()).toContain('jira:rohan:approved');
  });

  it('a story that was only hidden comes back with what happened to it', async () => {
    await inBuild();
    const key = item('S1:').key;
    jira.hide(key, true);
    await fullLook();
    expect((await stories())[0]).toBe('S1 removed');
    jira.person.move(LEAD, key, 'indeterminate');
    jira.hide(key, false);
    await fullLook();
    expect((await stories())[0]).toBe('S1 doing');
    expect(await events()).toContain('jira:Someone in Jira:jira_back');
  });

  it('nothing is taken as deleted when Jira shows none of the items at all', async () => {
    await inBuild();
    for (const key of jira.issues.keys()) jira.hide(key, true);
    await db.query('UPDATE jira_sync SET last_full_at = NULL');
    expect((await pass()).join()).toContain('Jira shows none of the items any more');
    expect(await stories()).not.toContain('S1 removed');
  });
});

describe('Jira says no for good', () => {
  it('one refused piece never holds up the rest, and the reason stays to be read', async () => {
    jira.refuse(/POST .*attachments/, 413);
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    const first = await pass();
    expect(first.join()).toContain('REQ-1001 BRD v1.docx');
    expect(jira.under('FDT-1').map((i) => i.summary)).toContain('REQ-1001: Approve the BRD (version 1)');
    expect(jira.said('FDT-1').join()).toContain('Wrote the BRD');

    // After a few tries it rests: no more calls for it, but the reason is still there.
    await pass();
    await pass();
    const before = jira.calls.filter((c) => c.includes('attachments')).length;
    expect((await pass()).join()).toContain('REQ-1001 BRD v1.docx');
    expect(jira.calls.filter((c) => c.includes('attachments')).length).toBe(before);

    jira.refuse(null);
    await app.delivery.comment(ID, actor('asha'), 'Files should work now');
    await sync();
    expect(item('Approve the BRD').files).toContain('REQ-1001 BRD v1.docx');
  });

  it('no link type for “blocks”: the stories still move both ways', async () => {
    jira.refuse(/issueLink/, 404);
    chat.set('read', analysis(SMALL));
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await pass();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await pass();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'doing');
    await pass();
    expect(item('S1:').status).toBe('indeterminate');
    jira.person.move(LEAD, item('S2:').key, 'done');
    await pass();
    expect((await stories())[1]).toBe('S2 done');
  });
});

describe('after a move or a write that failed', () => {
  it.each([500, 429, 400])('a second move that fails (%i) does not make the first look like a person’s', async (status) => {
    await linkPerson(db, OWNER.accountId, OWNER.displayName, seats.farah?.user?.id ?? 0, 1);
    await inBuild();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'done');
    jira.searchLags(true);
    jira.loseNext(/POST .*transitions/);
    await pass();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'doing');
    jira.refuse(/POST .*transitions/, status);
    await pass();
    jira.refuse(null);
    jira.searchLags(false);
    await sync();
    expect((await stories())[0]).toBe('S1 doing');
    expect(item('S1:').status).toBe('indeterminate');
    expect(await events()).not.toContain('jira:farah:story_moved');
  });

  it('a move to Done it cannot tell from its own does not count, and the person hears how to approve', async () => {
    await ownerApproves();
    await raised();
    const brd = item('Approve the BRD').key;
    await app.delivery.cancel(ID, actor('farah'), 'Not now');
    jira.failNext(new RegExp(`POST .*${brd}/transitions`), 500);
    await pass();
    await app.delivery.reopen(ID, actor('farah'));
    await sync();
    jira.person.move(OWNER, brd, 'done');
    await sync();
    expect((await request()).stage).toBe('brd_review');
    expect(jira.said(brd).at(-1)).toMatch(/cannot tell.*\/approve/);
    jira.person.comment(OWNER, brd, '/approve');
    await sync();
    expect(await events()).toContain('jira:rohan:approved');
  });

  it('an edit made after a refused rewrite is on record before it is written over', async () => {
    await raised();
    const key = item('Approve the BRD').key;
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: false, note: 'Say who sends it' });
    jira.refuse(new RegExp(`PUT .*/${key}$`));
    await pass();
    jira.person.edit(LEAD, key, { text: 'My notes' });
    await pass();
    expect(item('Approve the BRD').text).toBe('My notes');
    jira.refuse(null);
    await app.delivery.comment(ID, actor('asha'), 'Try again');
    await sync();
    expect(await events()).toContain('jira:farah:jira_edited');
    expect(item('Approve the BRD (version 2)').text).toContain('Say who');
  });

  it('waiting for search to show a new item is not a refusal: it goes on as soon as the item shows', async () => {
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    jira.searchLags(true);
    jira.loseNext(/POST \/rest\/api\/3\/issue$/);
    for (let i = 0; i < 5; i += 1) await pass();
    jira.searchLags(false);
    await sync();
    expect(jira.under('FDT-1').map((i) => i.summary)).toContain('REQ-1001: Approve the BRD (version 1)');
  });
});

describe('two statuses that Jira both calls done', () => {
  it('from Done to Rejected drops a story, and back again counts it as done', async () => {
    await inBuild();
    const key = item('S1:').key;
    jira.person.move(LEAD, key, 'done');
    await sync();
    expect((await stories())[0]).toBe('S1 done');
    jira.person.move(LEAD, key, 'rejected');
    await sync();
    expect((await stories())[0]).toBe('S1 removed');
    jira.person.move(LEAD, key, 'done');
    await sync();
    expect((await stories())[0]).toBe('S1 done');
  });

  it('an approval that could not be put back from Rejected still counts when it moves on to Done', async () => {
    await raised();
    const brd = item('Approve the BRD').key;
    jira.refuse(new RegExp(`POST .*${brd}/transitions`));
    jira.person.move(PO, brd, 'rejected');
    await pass();
    expect((await request()).stage).toBe('brd_review');
    jira.person.move(PO, brd, 'done');
    await pass();
    jira.refuse(null);
    await sync();
    expect(await events()).toContain('jira:rohan:approved');
  });

  it('an approved document moved to Rejected goes back to Done, with the reason', async () => {
    await inBuild();
    const brd = item('Approve the BRD').key;
    jira.person.move(PO, brd, 'rejected');
    await sync();
    expect(item('Approve the BRD').status).toBe('done');
    expect(jira.said(brd).at(-1)).toContain('already approved');
  });

  it('a story done in FlightDeck does not stay Rejected in Jira', async () => {
    await inBuild();
    jira.person.move(LEAD, item('S1:').key, 'rejected');
    await sync();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'done');
    await sync();
    expect(item('S1:').status).toBe('done');
    expect((await stories())[0]).toBe('S1 done');
  });

  it.each(['Rejected', 'Denied', 'Not approved', 'Disapproved', 'Refused', 'Won’t do', 'Canceled', 'Withdrawn', 'Failed review'])('“%s” is not a yes', (name) => expect(isDropped(name)).toBe(true));
  it.each(['Done', 'Approved', 'Closed', 'Resolved', 'Released', 'Complete'])('“%s” is', (name) => expect(isDropped(name)).toBe(false));
});

describe('a board with a Cancelled column', () => {
  const root = (): string | undefined => jira.issues.get('FDT-1')?.status;
  const cancel = (): Promise<void> => app.delivery.cancel(ID, actor('farah'), 'Not now');
  const reopen = (): Promise<void> => app.delivery.reopen(ID, actor('farah'));

  it('a cancelled request goes there with all that was still open, and comes back when it is reopened', async () => {
    jira.cancelledColumn(true);
    await inBuild();
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'done');
    await sync();
    const before = await stories();
    await cancel();
    await sync();
    expect(root()).toBe('cancelled');
    expect(item('S2:').status).toBe('cancelled');
    // What was finished before stays finished.
    expect(item('S1:').status).toBe('done');
    expect(item('Approve the BRD').status).toBe('done');
    const writes = jira.calls.filter((c) => c.startsWith('POST') && c.includes('/transitions')).length;
    await sync();
    expect(jira.calls.filter((c) => c.startsWith('POST') && c.includes('/transitions'))).toHaveLength(writes);
    await reopen();
    await sync();
    expect(root()).toBe('indeterminate');
    expect(item('S2:').status).toBe('new');
    expect(await stories()).toEqual(before);
  });

  it('an approval that waited goes there too, and FlightDeck does not answer its own move', async () => {
    jira.cancelledColumn(true);
    await raised();
    const brd = item('Approve the BRD').key;
    await cancel();
    await sync();
    expect([root(), item('Approve the BRD').status]).toEqual(['cancelled', 'cancelled']);
    expect(jira.said(brd)).toEqual([]);
    await reopen();
    await sync();
    expect(item('Approve the BRD').status).toBe('new');
    expect((await request()).stage).toBe('brd_review');
  });

  it('questions nobody answered go there, and moving one about says nothing', async () => {
    jira.cancelledColumn(true);
    chat.set('read', analysis({ questions: [blockingQuestion] }));
    await raised();
    const asked = item('Answer POA').key;
    await cancel();
    await sync();
    expect(item('Answer POA').status).toBe('cancelled');
    jira.person.move(PO, asked, 'done');
    await sync();
    expect(item('Answer POA').status).toBe('cancelled');
    expect(jira.said(asked)).toEqual([]);
  });

  it('its own move there, whose answer was lost, never removes a story', async () => {
    jira.cancelledColumn(true);
    await linkPerson(db, OWNER.accountId, OWNER.displayName, seats.farah?.user?.id ?? 0, 1);
    await inBuild();
    const before = await stories();
    await cancel();
    jira.loseNext(new RegExp(`POST .*${item('S1:').key}/transitions`));
    expect(await pass()).toHaveLength(1);
    expect(item('S1:').status).toBe('cancelled');
    await reopen();
    await sync();
    expect(await stories()).toEqual(before);
    expect(item('S1:').status).toBe('new');
    expect(await events()).not.toContain('jira:farah:story_moved');
  });

  it('nor is it read as somebody’s word on a document', async () => {
    jira.cancelledColumn(true);
    await ownerApproves();
    await raised();
    const brd = item('Approve the BRD').key;
    await cancel();
    jira.loseNext(new RegExp(`POST .*${brd}/transitions`));
    expect(await pass()).toHaveLength(1);
    await reopen();
    await sync();
    expect(item('Approve the BRD').status).toBe('new');
    expect((await request()).stage).toBe('brd_review');
    expect(jira.said(brd)).toEqual([]);
  });

  it('a person’s own move of a story there still drops it', async () => {
    jira.cancelledColumn(true);
    await inBuild();
    jira.person.move(LEAD, item('S1:').key, 'cancelled');
    await sync();
    expect((await stories())[0]).toBe('S1 removed');
  });

  it('stories that never reached Jira are not made there just to be cancelled', async () => {
    jira.cancelledColumn(true);
    chat.set('read', analysis(SMALL));
    await raised();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await app.delivery.settle();
    expect(await stories()).toContain('S1 todo');
    await db.query("UPDATE delivery_requests SET stage = 'test_plan'");
    await cancel();
    await sync();
    expect(root()).toBe('cancelled');
    expect(jira.under('FDT-1').filter((i) => i.type === 'Story')).toEqual([]);
    await reopen();
    await sync();
    expect(root()).toBe('indeterminate');
    expect(jira.under('FDT-1').filter((i) => i.status === 'cancelled')).toEqual([]);
  });

  it('a finished request does not stay there', async () => {
    jira.cancelledColumn(true);
    await inBuild();
    await db.query("UPDATE delivery_requests SET stage = 'done', jira_dirty = TRUE");
    await sync();
    jira.person.move(LEAD, 'FDT-1', 'cancelled');
    await sync();
    expect(root()).toBe('done');
  });

  it('without that column the request goes to Done and open stories stay where they are, until there is one', async () => {
    await inBuild();
    await cancel();
    await sync();
    expect([root(), item('S1:').status]).toEqual(['done', 'new']);
    jira.cancelledColumn(true);
    await db.query("UPDATE delivery_requests SET jira_dirty = TRUE WHERE stage = 'cancelled'");
    await sync();
    expect([root(), item('S1:').status, item('Approve the BRD').status]).toEqual(['cancelled', 'cancelled', 'done']);
  });
});

describe('what happened while an item was away', () => {
  /** Too long ago for the search of recent changes to show it. */
  const anHourAgo = (key: string): void => {
    const i = jira.issues.get(key);
    if (!i) throw new Error(`no ${key}`);
    i.updated -= 3_600_000;
  };

  it('a story that comes back while the request is on hold counts again after it', async () => {
    await inBuild();
    const key = item('S1:').key;
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'doing');
    await sync();
    jira.hide(key, true);
    await fullLook();
    expect((await stories())[0]).toBe('S1 removed');
    await app.delivery.hold(ID, actor('farah'), true, 'Waiting for a date');
    jira.hide(key, false);
    await fullLook();
    await app.delivery.hold(ID, actor('farah'), false);
    await sync();
    expect((await stories())[0]).toBe('S1 doing');
    expect(item('S1:').status).toBe('indeterminate');
  });

  it('a story removed before its item went away stays removed', async () => {
    await inBuild();
    const key = item('S1:').key;
    await app.delivery.moveStory(ID, actor('farah'), 'S1', 'removed');
    await sync();
    jira.hide(key, true);
    await fullLook();
    jira.hide(key, false);
    await fullLook();
    expect((await stories())[0]).toBe('S1 removed');
  });

  it('a comment and an edit from that time are read, and the request can be written again', async () => {
    await raised();
    jira.hide('FDT-1', true);
    await fullLook();
    jira.person.comment(LEAD, 'FDT-1', 'Written while it was away');
    jira.person.edit(LEAD, 'FDT-1', { text: 'My own words' });
    anHourAgo('FDT-1');
    jira.hide('FDT-1', false);
    await fullLook();
    expect((await listEvents(db, ID)).map((e) => e.text).join()).toContain('Written while it was away');
    expect(await events()).toContain('jira:farah:jira_edited');
    await app.delivery.changeSource(ID, actor('asha'), { title: 'A new name', source: ASKED.text });
    await sync();
    expect(jira.issues.get('FDT-1')?.summary).toBe('REQ-1001: A new name');
  });

  it('an item of FlightDeck’s it no longer knows is not taken for a person’s story', async () => {
    await inBuild();
    jira.person.create(OWNER, { summary: 'REQ-1001: Answer POA’s questions', type: 'Task', parent: 'FDT-1', labels: ['flightdeck', 'fd-req-1001-questions-9'] });
    await sync();
    expect((await stories()).filter((s) => s.startsWith('FDT-'))).toEqual([]);
  });
});
