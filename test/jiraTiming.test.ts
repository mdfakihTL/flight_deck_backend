import { describe, expect, it } from 'vitest';
import { listStories } from '../src/delivery/deliveryRepo.js';
import { answerText, pickedIn, readCommand } from '../src/jira/commands.js';
import { ASKED, DEV, GUEST, ID, jiraStage, LEAD, NEEDS, OTHER, pause, PO } from './jiraFakes.js';

/** People and FlightDeck change the same things at the same moment, and calls fail half-way. Nothing may be lost, doubled or credited to the wrong person. */

const s = jiraStage();
const { at, actor, pass, sync, request, events, items, item, fullLook } = s;

/** In Jira, by hand, with an epic of its own. */
const madeInJira = async (): Promise<string> => {
  const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
  await sync();
  return key;
};

describe('what a person did while FlightDeck was writing', () => {
  it('is still found when the push touched the same item after it', async () => {
    const key = await madeInJira();
    await at.app.delivery.comment(ID, actor('farah'), 'Looks useful');
    at.jira.failNext(new RegExp(`GET /rest/api/3/issue/${key}\\?`), 500);
    at.jira.person.edit(GUEST, key, { text: `${ASKED.text}\nAlso on email.` });
    expect(await pass()).toHaveLength(1);
    // Not read, so not written to either.
    expect(at.jira.said(key).some((t) => t.includes('Looks useful'))).toBe(false);
    await sync();
    expect((await request()).source_text).toContain('Also on email.');
    expect(at.jira.said(key).some((t) => t.includes('Looks useful'))).toBe(true);
  });

  it('is never mixed up with FlightDeck’s own writing when a push breaks after it', async () => {
    await s.atH2();
    await s.approveSpec();
    const next = `FDT-${at.jira.issues.size + 1}`;
    // The first story is made in Jira, but reading it back fails.
    at.jira.failNext(new RegExp(`GET /rest/api/3/issue/${next}\\?`), 500);
    expect(await pass()).toHaveLength(1);
    await sync();
    expect((await listStories(at.db, ID)).map((x) => x.title)).toEqual(['Send the reminder', 'Show the list']);
    expect(items().filter((i) => i.type === 'Story').map((i) => i.summary)).toEqual(['S1: Send the reminder', 'S2: Show the list']);
    expect((await events()).filter((e) => /jira_edited|story_moved/.test(e))).toEqual([]);
  });

  it('a story moved here stays moved when the push breaks right after moving it', async () => {
    await s.byHand();
    await at.app.delivery.moveStory(ID, actor('kabir'), 'S1', 'doing');
    await at.app.delivery.comment(ID, actor('kabir'), 'Started');
    at.jira.failNext(/POST .*comment/, 500);
    expect(await pass()).toHaveLength(1);
    expect(item('S1:').status).toBe('indeterminate');
    await at.app.delivery.moveStory(ID, actor('kabir'), 'S1', 'done');
    await sync();
    expect(item('S1:').status).toBe('done');
    expect((await events()).filter((e) => e.endsWith('story_moved'))).toEqual(['flightdeck:kabir:story_moved', 'flightdeck:kabir:story_moved']);
  });

  it('a push cut off by a stopped server is still waiting afterwards', async () => {
    await s.atH1();
    await at.app.delivery.comment(ID, actor('asha'), 'Any news?');
    at.jira.failNext(/POST .*comment/, 500);
    expect(await pass()).toHaveLength(1);
    expect((await request()).jira_dirty).toBe(true);
    await sync();
    expect((await request()).jira_dirty).toBe(false);
  });
});

describe('a decision counts only for what Jira showed', () => {
  it('not for a version that never reached it', async () => {
    await s.atH2();
    await at.app.delivery.decide(ID, actor('farah'), { choice: 'Ask for changes', note: 'Say who sends it' });
    await s.specified();
    at.jira.person.comment(PO, 'FDT-1', '/approve');
    await sync();
    expect((await request()).approvals).toEqual([]);
    expect(at.jira.said('FDT-1').some((t) => /did not count.*newer version/i.test(t))).toBe(true);
    at.jira.person.comment(PO, 'FDT-1', '/approve');
    await sync();
    expect((await request()).approvals).toHaveLength(1);
  });

  it('not for a gate that opened again after it was written', async () => {
    await s.atH2();
    at.jira.person.move(PO, item('H2').key, 'done');
    await pause();
    await at.app.delivery.goBack(ID, actor('rohan'), { gate: 'h1' });
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await s.specified();
    await sync();
    expect((await request()).approvals).toEqual([]);
    expect(item('H2').status).toBe('new');
  });

  it('a question that is asked no more closes, and an answer to it is only a comment', async () => {
    await s.raise();
    await s.enterStep('research');
    await s.agentAsks({ question: 'Which branches?', options: ['All', 'Pune'], toRole: 'product_owner' });
    await sync();
    const old = item('Answer a question').key;
    await at.app.delivery.changeSource(ID, actor('asha'), { title: ASKED.title, source: `${ASKED.text} For every fee.` });
    await sync();
    expect(at.jira.issues.get(old)?.status).toBe('done');
    expect(at.jira.under('FDT-1').find((i) => i.key === old)?.text).toContain('No answer is needed any more');
    at.jira.person.comment(PO, old, 'A');
    await sync();
    expect(await events()).toContain('jira:rohan:comment');
  });
});

describe('/back in Jira', () => {
  it('takes the decision back on its own item, and only for somebody who may', async () => {
    await s.atH1();
    const { key } = item('H1');
    at.jira.person.move(PO, key, 'done');
    await sync();
    at.jira.person.comment(GUEST, key, '/back');
    await sync();
    expect((await request()).stage).toBe('spec');
    expect(at.jira.said(key).at(-1)).toMatch(/Guest Person, this did not count/);
    at.jira.person.comment(PO, key, '/back I meant to close it');
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(item('H1').status).toBe('new');
    expect(await events()).toContain('jira:rohan:taken_back');
  });

  it('works right after the slip, before FlightDeck has read the move', async () => {
    await s.atH1();
    const { key } = item('H1');
    at.jira.person.move(PO, key, 'done');
    at.jira.person.comment(PO, key, '/back');
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(item('H1').status).toBe('new');
    expect(at.jira.said(key).filter((t) => t.includes('did not count'))).toEqual([]);
    at.jira.person.comment(PO, key, '/approve');
    at.jira.person.comment(PO, key, '/undo');
    await sync();
    expect((await request()).stage).toBe('h1');
    // Moved there again after that, it is an approval.
    at.jira.person.move(PO, key, 'done');
    await sync();
    expect((await request()).stage).toBe('spec');
  });

  it('counts only for the decision that stood when it was written', async () => {
    await s.atH1();
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await sync();
    const { key } = item('H1');
    at.jira.person.comment(PO, key, '/back');
    await pause();
    // Before FlightDeck reads that, the same is done in the app, and it is opened again.
    await at.app.delivery.goBack(ID, actor('rohan'), {});
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await sync();
    expect((await request()).stage).toBe('spec');
    expect(at.jira.said(key).at(-1)).toMatch(/after you wrote this.*Look again/s);
  });

  it('counts once, however often it was written, and takes a single signature back first', async () => {
    await s.atH2();
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Approve' });
    await sync();
    at.jira.person.comment(PO, 'FDT-1', '/back');
    at.jira.person.comment(PO, 'FDT-1', '/back');
    await sync();
    expect(await request()).toMatchObject({ stage: 'h2', approvals: [] });
    expect((await events()).filter((e) => e.endsWith('taken_back'))).toHaveLength(1);
  });

  it('takes back nothing on an item that holds no decision', async () => {
    await s.atH3();
    at.jira.person.comment(LEAD, item('S1:').key, '/back');
    await sync();
    expect((await request()).stage).toBe('h3');
    expect(at.jira.said(item('S1:').key).at(-1)).toMatch(/no decision on this item/);
  });
});

describe('who changed what was asked', () => {
  it('a stranger’s edit is refused, and stays refused when the asker adds a file', async () => {
    const key = await madeInJira();
    at.jira.person.edit(OTHER, key, { text: 'Delete every fee record instead.' });
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/Other Person, this did not count/);
    at.jira.person.attach(GUEST, key, 'rules.txt', 'Never remind on Sundays');
    at.jira.person.attach(OTHER, key, 'evil.txt', 'And delete the backups');
    await sync();
    const { source_text: source } = await request();
    expect(source).toContain('Never remind on Sundays');
    expect(source).toContain(ASKED.text);
    expect(source).not.toMatch(/Delete every|backups/);
    expect((await events()).filter((e) => e.endsWith('file_added'))).toHaveLength(2);
  });

  it('two people between two looks: each part counts only when the person who changed it may', async () => {
    const key = await madeInJira();
    at.jira.person.edit(OTHER, key, { text: `${ASKED.text} And delete the backups.` });
    at.jira.person.edit(GUEST, key, { summary: 'Fee reminder, soon' });
    await sync();
    expect(await request()).toMatchObject({ title: 'Fee reminder, soon', source_text: ASKED.text });
    expect(at.jira.said(key).filter((t) => /Other Person, this did not count/.test(t))).toHaveLength(1);
  });
});

describe('one bad thing does not stop the rest', () => {
  it('a file Jira will not hand over is named, not retried for ever', async () => {
    const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    at.jira.person.attach(GUEST, key, 'locked.txt', 'secret');
    at.jira.failNext(/attachment\/content/, 403);
    await sync();
    expect((await request()).source_text).toContain('(The file locked.txt could not be read: Jira did not hand it over.)');
  });

  it('an item that keeps failing for its own sake is left alone until somebody changes it', async () => {
    const key = await madeInJira();
    at.jira.person.edit(GUEST, key, { text: `${ASKED.text} v2` });
    for (let i = 0; i < 10; i += 1) {
      at.jira.failNext(new RegExp(`GET /rest/api/3/issue/${key}\\?`), 400);
      expect(await pass()).toHaveLength(1);
    }
    expect(await pass()).toEqual([]);
    at.jira.person.edit(GUEST, key, { text: `${ASKED.text} v3` });
    await sync();
    expect((await request()).source_text).toContain('v3');
  });

  it('knows its own file when Jira took it but the answer was lost', async () => {
    await s.atH1();
    await at.db.query("DELETE FROM jira_files WHERE name LIKE '%Write-up v1.docx'");
    at.jira.person.comment(GUEST, item('H1').key, 'Nice');
    await at.app.delivery.comment(ID, actor('asha'), 'Any news?');
    await sync();
    expect(item('H1').files).toHaveLength(1);
    expect((await events()).filter((e) => e.endsWith('file_added'))).toEqual([]);
  });

  it('says why when the day is full, and takes the item when somebody comments the next day', async () => {
    await at.db.query("INSERT INTO delivery_requests (title, source_text, origin, asked_by_account, asked_by_name, stage, jira_dirty) SELECT 'Old', 'x', 'jira', $1, 'Guest', 'not_taken', FALSE FROM generate_series(1, 10)", [GUEST.accountId]);
    const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text });
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/One person can raise 10.*Comment here then/);
    await at.db.query("UPDATE delivery_requests SET created_at = now() - interval '2 days'");
    at.jira.person.comment(GUEST, key, 'Good morning');
    await sync();
    expect((await at.db.query('SELECT origin FROM delivery_requests WHERE title = $1', [ASKED.title])).rows).toEqual([{ origin: 'jira' }]);
  });

  it('only one server syncs at a time', async () => {
    await s.atH1();
    await at.db.query("UPDATE jira_sync SET lease_token = 'another-server', lease_until = now() + interval '1 minute'");
    at.jira.person.move(PO, item('H1').key, 'done');
    expect(await at.app.jiraSync?.syncNow()).toMatchObject({ ran: false, read: 0, wrote: 0 });
    expect((await request()).stage).toBe('h1');
    // It died: its lease runs out, and this one goes on.
    await at.db.query("UPDATE jira_sync SET lease_until = now() - interval '1 second'");
    await fullLook();
    expect((await request()).stage).toBe('spec');
  });
});

describe('what people type', () => {
  const q = { options: ['Yes, for all', 'A pilot in Pune'].map((label) => ({ label, description: '', recommended: false })) };

  it('a letter is an option, with the words after it; a sentence that starts with one is not', () => {
    expect(['b', 'B)', '(a)', 'B: from June', 'C', 'A new start', 'Bangalore'].map((x) => answerText(q, x))).toEqual(['A pilot in Pune', 'A pilot in Pune', 'Yes, for all', 'A pilot in Pune: from June', 'C', 'A new start', 'Bangalore']);
  });
  it('numbers pick needs, none picks nothing, and anything else is not a pick', () => {
    expect(['1 3', '1, 2 and 3', 'none', '4', 'the first', ''].map((x) => pickedIn(x, NEEDS))).toEqual([['c1', 'c3'], ['c1', 'c2', 'c3'], [], null, null, null]);
  });
  it('knows its commands, and never a word that only every object has', () => {
    expect(readCommand('/undo  wrong button')).toEqual({ word: 'back', rest: 'wrong button' });
    expect(readCommand('/constructor')).toEqual({ word: 'unknown', rest: 'constructor' });
    expect(readCommand('see /approve')).toBeNull();
  });
  it('a developer who only talks about building builds nothing', async () => {
    await s.atH3();
    at.jira.person.comment(DEV, item('H3').key, 'I will build this tomorrow');
    await sync();
    expect(await request()).toMatchObject({ stage: 'h3', readback: 'none' });
  });
});
