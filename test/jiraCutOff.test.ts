import { describe, expect, it } from 'vitest';
import { listEvents, listStories, updateStory } from '../src/delivery/deliveryRepo.js';
import { isDropped } from '../src/jira/jiraClient.js';
import { OWNER } from './fakeJira.js';
import { ASKED, DEV, GUEST, ID, jiraStage, LEAD, OTHER, PO } from './jiraFakes.js';

/** Jira does what it was asked but the answer never comes, says no for good, or stops showing an item. FlightDeck's own token belongs to a product owner here, as it may in life. */

const s = jiraStage();
const { at, actor, pass, sync, request, events, stories, items, item, fullLook } = s;

/** The token's account is this person's own. */
const ownerIs = (name: string): Promise<void> => s.link(OWNER, name);
const later = (minutes: number): Promise<unknown> => at.db.query('UPDATE jira_links SET making_at = making_at - make_interval(mins => $1)', [minutes]);
const stop = (): Promise<void> => at.app.delivery.cancel(ID, actor('farah'), 'Not now');
const reopen = (): Promise<void> => at.app.delivery.reopen(ID, actor('farah'));
const moveStory = (ref: string, status: 'todo' | 'doing' | 'done'): Promise<void> => at.app.delivery.moveStory(ID, actor('kabir'), ref, status);
/** In Jira, by hand, with an epic of its own. */
const madeInJira = async (): Promise<string> => {
  const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
  await sync();
  return key;
};

describe('Jira did it, but the answer was lost', () => {
  it('FlightDeck’s own move is never read as the approval of the person whose token it uses', async () => {
    await ownerIs('rohan');
    await s.atH1();
    const gate = item('H1').key;
    await stop();
    at.jira.loseNext(new RegExp(`POST .*${gate}/transitions`));
    expect(await pass()).toHaveLength(1);
    expect(item('H1').status).toBe('done');
    await reopen();
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(await events()).not.toContain('jira:rohan:signed');
    expect(item('H1').status).toBe('new');

    // By hand, from the same account, it is an approval.
    at.jira.person.move(OWNER, gate, 'done');
    await sync();
    expect(await events()).toContain('jira:rohan:signed');
  });

  it('the same when search does not show the move yet', async () => {
    await ownerIs('rohan');
    await s.atH1();
    await stop();
    at.jira.searchLags(true);
    at.jira.loseNext(new RegExp(`POST .*${item('H1').key}/transitions`));
    await pass();
    await reopen();
    await sync();
    at.jira.searchLags(false);
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(item('H1').status).toBe('new');
  });

  it('a newer story status here is not undone by the older one that got through', async () => {
    await ownerIs('kabir');
    await s.byHand();
    await moveStory('S1', 'done');
    at.jira.loseNext(/POST .*transitions/);
    await pass();
    await moveStory('S1', 'todo');
    await sync();
    expect((await stories())[0]).toBe('S1 todo');
    expect(item('S1:').status).toBe('new');
    expect(await events()).not.toContain('jira:kabir:story_moved');
  });

  it('an item is made once, though search is slow to show it', async () => {
    await s.raise();
    await s.researched();
    at.jira.searchLags(true);
    at.jira.loseNext(/POST \/rest\/api\/3\/issue$/);
    await pass();
    await pass();
    expect(at.jira.issues.size).toBe(1);
    at.jira.searchLags(false);
    await sync();
    expect([...at.jira.issues.values()].filter((i) => i.type.name === 'Epic')).toHaveLength(1);
    expect(items().map((i) => i.summary)).toContain('REQ-1001: H1 · Triage');
  });

  it('one that really was not made is made again after a while', async () => {
    await s.raise();
    await s.researched();
    at.jira.failNext(/POST \/rest\/api\/3\/issue$/, 500);
    await pass();
    await pass();
    expect(at.jira.issues.size).toBe(0);
    await later(4);
    await sync();
    expect(items()).not.toEqual([]);
  });

  it('a second copy FlightDeck made is not taken for a person’s words or request', async () => {
    await s.atH3();
    const s1 = at.jira.issues.get(item('S1:').key);
    at.jira.person.create(OWNER, { summary: s1?.summary ?? '', type: 'Story', parent: 'FDT-1', labels: s1?.labels ?? [] });
    await sync();
    expect(await events()).not.toContain('jira:Token Owner:comment');
    at.jira.person.create(OWNER, { summary: `CLONE - ${s1?.summary}`, type: 'Story', parent: 'FDT-1', labels: s1?.labels ?? [] });
    await sync();
    expect((await events()).filter((e) => e === 'jira:Token Owner:comment')).toHaveLength(1);
    expect(await stories()).toHaveLength(2);
  });

  it('a comment that got through is not posted twice', async () => {
    await s.atH1();
    await at.app.delivery.comment(ID, actor('asha'), 'Any news?');
    at.jira.loseNext(/POST .*comment/);
    await pass();
    await sync();
    expect(at.jira.said('FDT-1').filter((t) => t.includes('Any news?'))).toHaveLength(1);
  });

  it('a failed welcome is sent later, and is never a refusal', async () => {
    const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    at.jira.failNext(/POST .*comment/, 500);
    expect(await pass()).toHaveLength(1);
    await sync();
    const said = at.jira.said(key);
    expect(said.filter((t) => t.includes('did not count'))).toEqual([]);
    expect(said.filter((t) => t.includes('REQ-1001'))).toHaveLength(1);
    expect(await request()).toMatchObject({ stage: 'intake', source_text: ASKED.text });
  });
});

describe('an item of an older request with the same number (the numbers started again)', () => {
  const OLD = 'REQ-1001: List of certificate holders';
  const MAKE = /POST \/rest\/api\/3\/issue$/;
  /** What an earlier database left in the project: an epic with the label the next REQ-1001 uses too. */
  const leftover = (): string => at.jira.person.create(OWNER, { summary: OLD, text: 'The older words', type: 'Epic', labels: ['flightdeck', 'fd-req-1001'], daysAgo: 1 });
  const epics = (): { key: string; summary: string }[] => [...at.jira.issues.values()].filter((i) => i.type.name === 'Epic').map(({ key, summary }) => ({ key, summary }));

  it.each([
    ['was made, but the answer was lost', () => at.jira.loseNext(MAKE)],
    ['was not made', () => at.jira.failNext(MAKE, 500)],
  ])('is not taken for the new one, which %s', async (_, goesWrong) => {
    const old = leftover();
    const before = structuredClone(at.jira.issues.get(old));
    await s.raise();
    await s.researched();
    goesWrong();
    await pass();
    await pass();
    await later(4);
    await sync();
    expect(epics()).toEqual([{ key: old, summary: OLD }, { key: 'FDT-2', summary: `REQ-1001: ${ASKED.title}` }]);
    expect(at.jira.issues.get(old)).toEqual(before);
    expect(items(old)).toEqual([]);
    expect(items('FDT-2').map((i) => i.summary)).toContain('REQ-1001: H1 · Triage');
  });

  it('nor when somebody changes it while the new one is still to be made', async () => {
    const old = leftover();
    await s.raise();
    await s.researched();
    at.jira.failNext(MAKE, 500);
    await pass();
    at.jira.person.move(GUEST, old, 'done');
    await pass();
    await later(4);
    await sync();
    expect(epics()).toEqual([{ key: old, summary: OLD }, { key: 'FDT-2', summary: `REQ-1001: ${ASKED.title}` }]);
    expect(at.jira.issues.get(old)).toMatchObject({ status: 'done', comments: [] });
    expect(await events()).not.toContainEqual(expect.stringMatching(/^jira:/));
    expect((await request()).stage).toBe('h1');
  });

  it('but a copy of it that a person made to ask again is still taken as their request', async () => {
    await at.db.query("UPDATE jira_sync SET joined_at = joined_at - interval '2 days'");
    const copy = at.jira.person.create(GUEST, { summary: `CLONE - ${OLD}`, text: 'We need this again', type: 'Epic', labels: ['flightdeck', 'fd-req-1001'], daysAgo: 1 });
    await s.atH1();
    at.jira.person.edit(GUEST, copy, { text: 'We need this again, for 2027' });
    await sync();
    expect(await request('REQ-1002')).toMatchObject({ title: `CLONE - ${OLD}`, stage: 'intake' });
    expect(at.jira.said(copy).join()).toContain('REQ-1002');
    expect((await request()).stage).toBe('h1');
  });

  it('and a story made again keeps clear of the older story too', async () => {
    await s.atH2();
    const old = at.jira.person.create(OWNER, { summary: 'S1: Export the holders', type: 'Story', labels: ['flightdeck', 'fd-req-1001-story-s1'], daysAgo: 1 });
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Approve' });
    await at.app.delivery.decide(ID, actor('farah'), { choice: 'Approve' });
    at.jira.failNext(MAKE, 500);
    await pass();
    await later(4);
    await sync();
    expect(at.jira.issues.get(old)).toMatchObject({ summary: 'S1: Export the holders', parent: null });
    expect(items().filter((i) => i.summary.startsWith('S1:'))).toHaveLength(1);
  });
});

describe('a person was there a moment earlier', () => {
  it('a move made after the look is not written over', async () => {
    await s.byHand();
    await moveStory('S1', 'doing');
    const { key } = item('S1:');
    at.jira.before(new RegExp(`GET .*/${key}\\?`), () => at.jira.person.move(DEV, key, 'done'));
    expect(await pass()).toEqual([]);
    expect(item('S1:').status).toBe('done');
    await sync();
    expect((await stories())[0]).toBe('S1 done');
    expect(await events()).toContain('jira:kabir:story_moved');
  });

  it('nor an edit, which is on record before the new text is written', async () => {
    await s.atH2();
    const { key } = item('H2');
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Ask for changes', note: 'Say who sends it' });
    at.jira.before(new RegExp(`GET .*/${key}\\?`), () => at.jira.person.edit(LEAD, key, { text: 'My notes' }));
    await pass();
    expect(item('H2').text).toBe('My notes');
    await sync();
    expect(await events()).toContain('jira:farah:jira_edited');
    expect(item('H2').text).toContain('Say who');
  });

  it('nor what could not be read after many tries', async () => {
    await s.byHand();
    const { key } = item('S1:');
    at.jira.person.move(DEV, key, 'done');
    for (let i = 0; i < 10; i += 1) {
      at.jira.failNext(new RegExp(`GET .*/${key}\\?`), 400);
      await pass();
    }
    await moveStory('S1', 'doing');
    await pass();
    expect(item('S1:').status).toBe('done');
  });
});

describe('what a status and a text mean', () => {
  it('“Rejected” is not a yes', async () => {
    await s.atH2();
    const { key } = item('H2');
    at.jira.person.move(PO, key, 'rejected');
    await sync();
    expect((await request()).approvals).toEqual([]);
    expect(at.jira.said(key).at(-1)).toMatch(/“Rejected” decides nothing.*\/changes/);
    expect(item('H2').status).toBe('new');
  });

  it('a stranger’s refused words stay out when the asker changes only the name', async () => {
    const key = await madeInJira();
    at.jira.person.edit(OTHER, key, { text: 'Delete every fee record instead.' });
    await sync();
    at.jira.person.edit(GUEST, key, { summary: 'Fee reminder, renamed' });
    await sync();
    expect(await request()).toMatchObject({ title: 'Fee reminder, renamed', source_text: ASKED.text });
  });

  it.each(['Rejected', 'Denied', 'Not approved', 'Disapproved', 'Refused', 'Won’t do', 'Canceled', 'Withdrawn', 'Failed review'])('“%s” is not a yes', (name) => expect(isDropped(name)).toBe(true));
  it.each(['Done', 'Approved', 'Closed', 'Resolved', 'Released', 'Complete'])('“%s” is', (name) => expect(isDropped(name)).toBe(false));
});

describe('items that go away and come back', () => {
  it('a deleted gate item that still waits is made again; one that is decided is not, until the gate opens again', async () => {
    await s.atH2();
    const old = item('H2').key;
    at.jira.person.remove(old);
    at.jira.person.remove(item('H1').key);
    await fullLook();
    const again = item('H2');
    expect(again.key).not.toBe(old);
    expect(again.files).toContain('REQ-1001 BRD v1.docx');
    expect(items().filter((i) => i.summary.includes('H1'))).toEqual([]);
    await at.app.delivery.goBack(ID, actor('rohan'), { gate: 'h1' });
    await sync();
    at.jira.person.move(PO, item('H1').key, 'done');
    await sync();
    expect((await request()).stage).toBe('spec');
  });

  it('a story that was only hidden comes back, and what happened on it meanwhile is read', async () => {
    await s.byHand();
    const { key } = item('S1:');
    at.jira.hide(key, true);
    await fullLook();
    // The spec's story goes on here, and no second item is made for it.
    expect((await stories())[0]).toBe('S1 todo');
    expect(await events()).toContain('jira:Someone in Jira:jira_gone');
    expect(items().filter((i) => i.summary.startsWith('S1:'))).toHaveLength(1);
    at.jira.person.move(DEV, key, 'indeterminate');
    at.jira.hide(key, false);
    await fullLook();
    expect((await stories())[0]).toBe('S1 doing');
    expect(await events()).toContain('jira:Someone in Jira:jira_back');
  });

  it('nothing is taken as deleted when Jira shows none of the items at all', async () => {
    await s.atH3();
    for (const key of at.jira.issues.keys()) at.jira.hide(key, true);
    await at.db.query('UPDATE jira_sync SET last_full_at = NULL');
    expect((await pass()).join()).toContain('Jira shows none of the items any more');
    expect(await events()).not.toContain('jira:Someone in Jira:jira_gone');
  });

  it('a comment and an edit from that time are read, and the request can be written again', async () => {
    await s.atH1();
    at.jira.hide('FDT-1', true);
    await fullLook();
    at.jira.person.comment(LEAD, 'FDT-1', 'Written while it was away');
    at.jira.person.edit(LEAD, 'FDT-1', { text: 'My own words' });
    // Too long ago for the search of recent changes to show it.
    const root = at.jira.issues.get('FDT-1');
    if (root) root.updated -= 3_600_000;
    at.jira.hide('FDT-1', false);
    await fullLook();
    expect((await listEvents(at.db, ID)).map((e) => e.text).join()).toContain('Written while it was away');
    expect(await events()).toContain('jira:farah:jira_edited');
    await at.app.delivery.changeSource(ID, actor('asha'), { title: 'A new name', source: ASKED.text });
    await sync();
    expect(at.jira.issues.get('FDT-1')?.summary).toBe('REQ-1001: A new name');
  });

  it('an item of FlightDeck’s it no longer knows is not taken for a person’s', async () => {
    await s.atH3();
    at.jira.person.create(OWNER, { summary: 'REQ-1001: Answer a question from specs', type: 'Task', parent: 'FDT-1', labels: ['flightdeck', 'fd-req-1001-questions-spec-9'] });
    await sync();
    expect((await events()).filter((e) => e.endsWith(':comment'))).toEqual([]);
  });
});

describe('Jira says no for good', () => {
  it('one refused piece never holds up the rest, and the reason stays to be read', async () => {
    at.jira.refuse(/POST .*attachments/, 413);
    await s.raise();
    await s.researched();
    expect((await pass()).join()).toContain('REQ-1001 Write-up v1.docx');
    expect(item('H1').status).toBe('new');
    // After a few tries it rests: no more calls for it, but the reason is still there.
    await pass();
    await pass();
    const before = at.jira.calls.filter((c) => c.includes('attachments')).length;
    expect((await pass()).join()).toContain('REQ-1001 Write-up v1.docx');
    expect(at.jira.calls.filter((c) => c.includes('attachments')).length).toBe(before);
    at.jira.refuse(null);
    await at.app.delivery.comment(ID, actor('asha'), 'Files should work now');
    await sync();
    expect(item('H1').files).toContain('REQ-1001 Write-up v1.docx');
  });

  it('no link type for “blocks”: the stories still move both ways', async () => {
    at.jira.refuse(/issueLink/, 404);
    await s.atH2();
    await s.approveSpec();
    await s.branched();
    await at.app.delivery.buildMyself(ID, actor('kabir'));
    await pass();
    await moveStory('S1', 'doing');
    await pass();
    expect(item('S1:').status).toBe('indeterminate');
    at.jira.person.move(DEV, item('S2:').key, 'done');
    await pass();
    expect((await stories())[1]).toBe('S2 done');
  });
});

describe('after a move or a write that failed', () => {
  it.each([500, 429, 400])('a second move that fails (%i) does not make the first look like a person’s', async (status) => {
    await ownerIs('kabir');
    await s.byHand();
    await moveStory('S1', 'done');
    at.jira.searchLags(true);
    at.jira.loseNext(/POST .*transitions/);
    await pass();
    await moveStory('S1', 'doing');
    at.jira.refuse(/POST .*transitions/, status);
    await pass();
    at.jira.refuse(null);
    at.jira.searchLags(false);
    await sync();
    expect((await stories())[0]).toBe('S1 doing');
    expect(item('S1:').status).toBe('indeterminate');
    expect(await events()).not.toContain('jira:kabir:story_moved');
  });

  it('a move to Done it cannot tell from its own does not count, and the person hears how to approve', async () => {
    await ownerIs('rohan');
    await s.atH1();
    const { key } = item('H1');
    await stop();
    at.jira.failNext(new RegExp(`POST .*${key}/transitions`), 500);
    await pass();
    await reopen();
    await sync();
    at.jira.person.move(OWNER, key, 'done');
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(at.jira.said(key).at(-1)).toMatch(/cannot tell.*\/approve/);
    at.jira.person.comment(OWNER, key, '/approve');
    await sync();
    expect(await events()).toContain('jira:rohan:signed');
  });

  it('an edit made after a refused rewrite is on record before it is written over', async () => {
    await s.atH2();
    const { key } = item('H2');
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Ask for changes', note: 'Say who sends it' });
    at.jira.refuse(new RegExp(`PUT .*/${key}$`));
    await pass();
    at.jira.person.edit(LEAD, key, { text: 'My notes' });
    await pass();
    expect(item('H2').text).toBe('My notes');
    at.jira.refuse(null);
    await at.app.delivery.comment(ID, actor('asha'), 'Try again');
    await sync();
    expect(await events()).toContain('jira:farah:jira_edited');
    expect(item('H2').text).toContain('Say who');
  });

  it('waiting for search to show a new item is not a refusal: it goes on as soon as the item shows', async () => {
    await s.raise();
    await s.researched();
    at.jira.searchLags(true);
    at.jira.loseNext(/POST \/rest\/api\/3\/issue$/);
    for (let i = 0; i < 5; i += 1) await pass();
    at.jira.searchLags(false);
    await sync();
    expect(item('H1').status).toBe('new');
  });
});

describe('two statuses that Jira both calls done', () => {
  it('a gate that could not be put back from Rejected still counts when it moves on to Done', async () => {
    await s.atH1();
    const { key } = item('H1');
    at.jira.refuse(new RegExp(`POST .*${key}/transitions`));
    at.jira.person.move(PO, key, 'rejected');
    await pass();
    expect((await request()).stage).toBe('h1');
    at.jira.person.move(PO, key, 'done');
    await pass();
    at.jira.refuse(null);
    await sync();
    expect(await events()).toContain('jira:rohan:signed');
  });

  it('a decided gate moved to Rejected goes back to Done, with the reason', async () => {
    await s.atH2();
    const { key } = item('H1');
    at.jira.person.move(PO, key, 'rejected');
    await sync();
    expect(item('H1').status).toBe('done');
    expect(at.jira.said(key).at(-1)).toContain('already decided');
  });

  it('a story done in FlightDeck does not stay Rejected in Jira', async () => {
    await s.byHand();
    await updateStory(at.db, ID, 'S1', { status: 'done' });
    await at.app.delivery.comment(ID, actor('kabir'), 'S1 is ready');
    await sync();
    at.jira.person.move(LEAD, item('S1:').key, 'rejected');
    await sync();
    expect(item('S1:').status).toBe('done');
    expect((await stories())[0]).toBe('S1 done');
  });
});

describe('a board with a Cancelled column', () => {
  const root = (): string | undefined => at.jira.issues.get('FDT-1')?.status;

  it('a stopped request goes there with all that was still open, and comes back when it is reopened', async () => {
    at.jira.cancelledColumn(true);
    await s.byHand();
    await moveStory('S1', 'done');
    await sync();
    const before = await stories();
    await stop();
    await sync();
    expect(root()).toBe('cancelled');
    expect(item('S2:').status).toBe('cancelled');
    // What was finished before stays finished.
    expect(['S1:', 'H1', 'H2', 'H3'].map((w) => item(w).status)).toEqual(['done', 'done', 'done', 'done']);
    const writes = (): number => at.jira.calls.filter((c) => c.startsWith('POST') && c.includes('/transitions')).length;
    const was = writes();
    await sync();
    expect(writes()).toBe(was);
    await reopen();
    await sync();
    expect(root()).toBe('indeterminate');
    expect(item('S2:').status).toBe('new');
    expect(await stories()).toEqual(before);
  });

  it('a gate that waited goes there too, and FlightDeck does not answer its own move', async () => {
    at.jira.cancelledColumn(true);
    await s.atH1();
    const { key } = item('H1');
    await stop();
    await sync();
    expect([root(), item('H1').status]).toEqual(['cancelled', 'cancelled']);
    expect(at.jira.said(key)).toEqual([]);
    await reopen();
    await sync();
    expect(item('H1').status).toBe('new');
    expect((await request()).stage).toBe('h1');
  });

  it('a question nobody answered goes there, and moving it about says nothing', async () => {
    at.jira.cancelledColumn(true);
    await s.atH1();
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await s.agentAsks({ question: 'Which branches?', toRole: 'product_owner' });
    await sync();
    const { key } = item('Answer a question');
    await stop();
    await sync();
    expect(item('Answer a question').status).toBe('cancelled');
    at.jira.person.move(PO, key, 'done');
    await sync();
    expect(item('Answer a question').status).toBe('cancelled');
    expect(at.jira.said(key)).toEqual([]);
  });

  it('its own move there, whose answer was lost, is nobody’s word on a story or a gate', async () => {
    at.jira.cancelledColumn(true);
    await ownerIs('farah');
    await s.byHand();
    const before = await stories();
    await stop();
    at.jira.loseNext(new RegExp(`POST .*${item('S1:').key}/transitions`));
    expect(await pass()).toHaveLength(1);
    expect(item('S1:').status).toBe('cancelled');
    await reopen();
    await sync();
    expect(await stories()).toEqual(before);
    expect(item('S1:').status).toBe('new');
    expect(at.jira.said(item('S1:').key)).toEqual([]);
  });

  it('stories that never reached Jira are not made there just to be cancelled', async () => {
    at.jira.cancelledColumn(true);
    await s.atH2();
    await stop();
    await sync();
    expect(root()).toBe('cancelled');
    expect(items().filter((i) => i.type === 'Story')).toEqual([]);
  });

  it('a story that a new spec took the place of goes there, and stays out', async () => {
    at.jira.cancelledColumn(true);
    await s.atH3();
    await updateStory(at.db, ID, 'S2', { status: 'removed' });
    await at.app.delivery.comment(ID, actor('farah'), 'S2 is not needed');
    await sync();
    expect(item('S2:').status).toBe('cancelled');
    expect((await listStories(at.db, ID)).map((x) => x.status)).toEqual(['todo', 'removed']);
  });

  it('a finished request does not stay there', async () => {
    at.jira.cancelledColumn(true);
    await s.atH1();
    await at.db.query("UPDATE delivery_requests SET stage = 'closed', jira_dirty = TRUE");
    await sync();
    at.jira.person.move(LEAD, 'FDT-1', 'cancelled');
    await sync();
    expect(root()).toBe('done');
  });

  it('without that column the request goes to Done and open stories stay where they are, until there is one', async () => {
    await s.byHand();
    await stop();
    await sync();
    expect([root(), item('S1:').status]).toEqual(['done', 'new']);
    at.jira.cancelledColumn(true);
    await at.db.query("UPDATE delivery_requests SET jira_dirty = TRUE WHERE stage = 'not_taken'");
    await sync();
    expect([root(), item('S1:').status, item('H2').status]).toEqual(['cancelled', 'cancelled', 'done']);
  });
});
