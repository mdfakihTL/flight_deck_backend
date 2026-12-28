import { describe, expect, it } from 'vitest';
import { findRequest, listDocs, patchRequest } from '../src/delivery/deliveryRepo.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { OWNER } from './fakeJira.js';
import { call, login, testApp } from './helpers.js';
import { ASKED, ASKER, CODE, DEV, GUEST, HIDDEN, ID, jiraStage, LEAD, PO, QA, SECRET } from './jiraFakes.js';

const s = jiraStage();
const { at, actor, sync, request, events, lines, items, item, stories } = s;

describe('from FlightDeck to Jira', () => {
  it('makes the epic, and an item for the gate that waits, with its files', async () => {
    await s.atH1();
    expect(at.jira.issues.get('FDT-1')).toMatchObject({ type: { name: 'Epic' }, summary: `${ID}: ${ASKED.title}`, status: 'indeterminate' });
    const gate = item('H1 · Triage');
    expect(gate).toMatchObject({ type: 'Task', status: 'new', files: [`${ID} Write-up v1.docx`] });
    expect(gate.text).toContain('Learners pay late.');
    expect(gate.text).toMatch(/\/close[\s\S]*\/merge/);
  });

  it('changes nothing on a second pass', async () => {
    await s.atH3();
    const writes = (): number => at.jira.calls.filter((c) => /^(POST|PUT)/.test(c) && !c.includes('/search/jql')).length;
    const before = writes();
    await sync();
    expect(writes()).toBe(before);
  });

  it('walks a whole request to live, when all of it happens in FlightDeck', async () => {
    await s.atH0();
    expect(item('H0 · Pick').text).toMatch(/1\s+\. \[ticked\]|\[ticked\]/);
    await at.app.delivery.pick(ID, actor('asha'), ['c1']);
    await s.researched();
    await sync();
    expect([item('H0').status, item('H1').status]).toEqual(['done', 'new']);
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await sync();
    expect(item('H1').status).toBe('done');
    await s.specified();
    await sync();
    expect(item('H2').files).toEqual([`${ID} BRD v1.docx`, `${ID} Tech spec v1.docx`, `${ID} Acceptance criteria v1.docx`, `${ID} Test plan v1.docx`, `${ID} Mockup v1.html`]);
    expect(items().filter((i) => i.type === 'Story')).toEqual([]);
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Approve' });
    await sync();
    expect(item('H2')).toMatchObject({ status: 'indeterminate' });
    expect(item('H2').text).toMatch(/Product owner:\s+rohan signed\.[\s\S]*Tech lead:\s+waiting/);
    await at.app.delivery.decide(ID, actor('farah'), { choice: 'Approve' });
    await sync();
    const s1 = item('S1:');
    expect(s1).toMatchObject({ type: 'Story', status: 'new' });
    expect(s1.text).toContain('Given a fee When due Then remind');
    expect(at.jira.links).toEqual([{ from: s1.key, to: item('S2:').key }]);
    await s.branched();
    await sync();
    await at.app.delivery.buildMyself(ID, actor('kabir'));
    await sync();
    for (const ref of ['S1', 'S2']) await at.app.delivery.moveStory(ID, actor('kabir'), ref, 'done');
    await s.built();
    await sync();
    expect([item('S1:').status, item('H3').status, item('H4').status]).toEqual(['done', 'done', 'new']);
    expect(item('H4').text).toContain('https://github.com/tle/fees/pull/7');
    await at.app.delivery.decide(ID, actor('farah'), { choice: 'Approve and merge' });
    await s.tested();
    await sync();
    expect(item('H5').files).toEqual([`${ID} Test evidence v1.docx`, `${ID} How to check it v1.docx`]);
    for (const [name, choice] of [['ishita', 'Accept'], ['asha', 'Accept'], ['kabir', 'Release'], ['vikram', 'Release']] as const) await at.app.delivery.decide(ID, actor(name), { choice });
    await s.releasePrepared();
    await sync();
    expect(item('Answer a question from AWS DevOps')).toMatchObject({ status: 'new', files: [`${ID} Release notes v1.docx`, `${ID} Rollback point v1.docx`] });
    expect(at.jira.issues.get('FDT-1')?.status).toBe('indeterminate');
    await at.app.delivery.answer(ID, actor('kabir'), 'It is live and healthy');
    await sync();
    expect((await request()).stage).toBe('closed');
    expect(at.jira.issues.get('FDT-1')?.status).toBe('done');
    expect(items().map((i) => i.status)).toEqual(items().map(() => 'done'));
    // The walls hold in Jira too.
    expect(s.everything()).not.toContain(HIDDEN);
    expect(s.everything()).not.toContain(CODE);
  });

  it('brings the next version into the same item, with its new files', async () => {
    await s.atH2();
    const { key } = item('H2');
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Ask for changes', note: 'Add holidays' });
    await sync();
    expect(item('H2')).toMatchObject({ key, status: 'indeterminate' });
    expect(item('H2').text).toMatch(/Nothing waits here now[\s\S]*Add holidays/);
    await s.specified();
    await sync();
    expect(item('H2')).toMatchObject({ key, status: 'new' });
    expect(item('H2').text).not.toContain('Nothing waits here');
    expect(item('H2').files).toContain(`${ID} BRD v2.docx`);
  });

  it('finishes a push that broke half-way, without making anything twice', async () => {
    await s.raise();
    await s.researched();
    at.jira.failNext(/attachments/, 500);
    expect(await s.pass()).toHaveLength(1);
    await sync();
    expect(items()).toHaveLength(1);
    expect(item('H1').files).toHaveLength(1);
  });

  it('finds an item it made but never heard back about', async () => {
    await s.atH1();
    await at.db.query("UPDATE jira_links SET issue_key = NULL WHERE role = 'gate'");
    await at.app.delivery.comment(ID, actor('asha'), 'Any news?');
    await sync();
    expect(items()).toHaveLength(1);
  });
});

describe('deciding in Jira', () => {
  it('picks the needs by number, and moving the item to Done takes the ticked ones', async () => {
    await s.atH0();
    const { key } = item('H0');
    at.jira.person.comment(ASKER, key, '/pick the first');
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/Write the numbers/);
    at.jira.person.comment(ASKER, key, '/pick 1, 2');
    await sync();
    expect((await request()).stage).toBe('research');
    expect(await request('REQ-1002')).toMatchObject({ stage: 'research', split_from: ID });
    expect(item('H0').status).toBe('done');

    await s.raise(ASKED.text, 'Another wish');
    await s.sorted('REQ-1003');
    await sync();
    const other = [...at.jira.issues.values()].find((i) => i.summary.startsWith('REQ-1003:') && !i.parent)?.key ?? '';
    at.jira.person.move(PO, item('H0', other).key, 'done');
    await sync();
    expect((await request('REQ-1003')).stage).toBe('h0');
    expect(at.jira.said(item('H0', other).key).at(-1)).toMatch(/Only the person who asked/);
    at.jira.person.move(ASKER, item('H0', other).key, 'done');
    await sync();
    expect((await request('REQ-1003')).stage).toBe('research');
  });

  it('counts a linked product owner’s move to Done, as them', async () => {
    await s.atH1();
    at.jira.person.move(PO, item('H1').key, 'done');
    await sync();
    expect((await request()).stage).toBe('spec');
    expect(await events()).toContain('jira:rohan:signed');
    expect(item('H1').status).toBe('done');
  });

  it('puts anyone else’s move back, and says who can', async () => {
    await s.atH1();
    const { key } = item('H1');
    for (const who of [GUEST, LEAD, OWNER]) {
      at.jira.person.move(who, key, 'done');
      await sync();
      expect(at.jira.issues.get(key)?.status).toBe('new');
      expect(at.jira.said(key).at(-1)).toMatch(/did not count.*Product owner/);
    }
    expect((await request()).stage).toBe('h1');
  });

  it('closes with a reason and merges with another request, at triage only', async () => {
    await s.atH1();
    at.jira.person.comment(PO, item('H1').key, '/changes Make it shorter');
    await sync();
    expect(at.jira.said(item('H1').key).at(-1)).toMatch(/\/close and the reason|`?\/close/);
    at.jira.person.comment(PO, 'FDT-1', '/close We buy a tool for this');
    await sync();
    expect(await request()).toMatchObject({ stage: 'not_taken', outcome: 'Closed with a reason' });

    await s.raise(ASKED.text, 'The same again');
    await s.researched('REQ-1002');
    await sync();
    const root = [...at.jira.issues.values()].find((i) => i.summary.startsWith('REQ-1002:') && !i.parent)?.key ?? '';
    at.jira.person.comment(PO, root, '/merge');
    await sync();
    expect(at.jira.said(root).at(-1)).toMatch(/\/merge REQ-1001/);
    at.jira.person.comment(PO, root, '/merge req-1001 the same wish');
    await sync();
    expect(await request('REQ-1002')).toMatchObject({ stage: 'closed', duplicate_of: ID });
  });

  it('needs both signatures at H2: after the first the item goes back, and says who is missing', async () => {
    await s.atH2();
    const { key } = item('H2');
    at.jira.person.move(PO, key, 'done');
    await sync();
    expect((await request()).stage).toBe('h2');
    expect(at.jira.issues.get(key)?.status).toBe('indeterminate');
    expect(at.jira.said(key).at(-1)).toMatch(/your signature is in.*still needs tech lead/i);
    at.jira.person.move(LEAD, key, 'done');
    await sync();
    expect((await request()).stage).toBe('branch');
    expect(item('H2').status).toBe('done');
    expect((await listDocs(at.db, ID)).find((d) => d.kind === 'brd')).toMatchObject({ status: 'approved', decided_via: 'jira', decided_by: 'rohan and farah' });
  });

  it('takes /changes with a reason, and never without', async () => {
    await s.atH2();
    at.jira.person.comment(PO, item('H2').key, '/changes');
    await sync();
    expect(at.jira.said(item('H2').key).at(-1)).toMatch(/Say why/);
    at.jira.person.comment(PO, item('H2').key, '/changes Say what happens on holidays');
    await sync();
    expect((await request()).facts.feedback).toEqual(['rohan: Say what happens on holidays']);
  });

  it('hands the build to the Coding agent: /build, its plan, /confirm by the same person', async () => {
    await s.atH3();
    const { key } = item('H3');
    at.jira.person.move(DEV, key, 'done');
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/\/build.*\/mine/);
    expect(item('H3').status).toBe('new');
    at.jira.person.comment(DEV, key, '/confirm');
    at.jira.person.comment(DEV, key, '/build');
    await sync();
    expect((await request()).readback).toBe('asked');
    await s.readBack();
    await sync();
    expect(item('H3').text).toMatch(/add a daily job[\s\S]*\/confirm/);
    at.jira.person.comment(LEAD, key, '/confirm');
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/Only the person who typed \/agent build/);
    at.jira.person.comment(DEV, key, '/confirm');
    await sync();
    expect(await request()).toMatchObject({ stage: 'build', build_way: 'B', builder: 'kabir' });
  });

  it('a merge over serious security findings needs its reason here too: moving the item is not enough', async () => {
    await s.byHand();
    await s.built();
    const serious = [{ severity: 'critical' as const, file: 'src/auth.ts', problem: 'Anybody can sign in.' }];
    await patchRequest(at.db, ID, { facts: { ...(await request()).facts, serious } });
    await sync();
    const review = item('H4').key;
    expect(item('H4').text).toMatch(/1 serious finding/);
    expect(item('H4').text).not.toMatch(/move this item to Done, or comment/);
    at.jira.person.move(LEAD, review, 'done');
    await sync();
    expect(at.jira.said(review).at(-1)).toMatch(/did not count.*1 serious finding.*\/approve/);
    expect((await request()).stage).toBe('h4');
    expect(item('H4').status).not.toBe('done');
    at.jira.person.comment(LEAD, review, '/approve A trial with made-up data only');
    await sync();
    expect((await request()).stage).toBe('test');
  });

  it('nobody reviews what they built, and QA alone does not accept', async () => {
    await s.atH4();
    const review = item('H4').key;
    at.jira.person.comment(DEV, review, '/approve');
    await sync();
    expect(at.jira.said(review).at(-1)).toMatch(/Nobody approves their own work/);
    at.jira.person.comment(LEAD, review, '/approve Good');
    await sync();
    await s.tested();
    await sync();
    at.jira.person.move(QA, item('H5').key, 'done');
    await sync();
    expect((await request()).stage).toBe('h5');
    at.jira.person.comment(ASKER, item('H5').key, '/changes The total is wrong');
    await sync();
    expect(await request()).toMatchObject({ stage: 'build', rework_count: 1 });
    expect([item('H4').status, item('H5').status]).toEqual(['indeterminate', 'indeterminate']);
    // The stories are in work again, so a developer can move them once more.
    expect(item('S1:').status).toBe('indeterminate');
    at.jira.person.move(QA, item('H5').key, 'done');
    await sync();
    expect(at.jira.said(item('H5').key).at(-1)).toMatch(/nothing to decide here yet/);
    expect(item('H5').status).toBe('indeterminate');
  });

  it('“Not yet” at H6 keeps it ready, and a decided gate stays Done when somebody opens it', async () => {
    await s.atH6();
    at.jira.person.comment(DEV, item('H6').key, '/changes After the exams');
    await sync();
    expect((await request()).stage).toBe('h6');
    expect(await lines()).toContain('Release held for now');
    const old = item('H1').key;
    at.jira.person.move(GUEST, old, 'new');
    await sync();
    expect(at.jira.issues.get(old)?.status).toBe('done');
    expect(at.jira.said(old).at(-1)).toMatch(/already decided.*\/back/);
  });
});

describe('questions in Jira', () => {
  const asked = async (): Promise<string> => {
    await s.atH1();
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await s.agentAsks({ question: 'Which branches is it for?', options: ['All branches', 'Pune only'], toRole: 'product_owner' });
    await sync();
    return item('Answer a question').key;
  };

  it('take a letter in a plain comment from whoever may answer; anybody else’s words join the case file', async () => {
    const key = await asked();
    expect(item('Answer a question').text).toMatch(/A\.\s+All branches[\s\S]*B\.\s+Pune only/);
    at.jira.person.move(PO, key, 'done');
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/no answer yet/);
    expect(item('Answer a question').status).toBe('new');
    at.jira.person.comment(GUEST, key, 'I think Pune');
    await sync();
    expect(await events()).toContain('jira:Guest Person:comment');
    expect(item('Answer a question').status).toBe('new');
    at.jira.person.comment(PO, key, 'B');
    await sync();
    expect(await lines()).toContain('rohan: Answer: Pune only');
    expect(item('Answer a question').status).toBe('done');
  });

  it('take /answer on the request itself, in one’s own words', async () => {
    await asked();
    at.jira.person.comment(PO, 'FDT-1', '/answer Pune first, then the rest');
    await sync();
    expect(await lines()).toContain('rohan: Answer: Pune first, then the rest');
  });

  it('a question FlightDeck acts on itself takes one of its options, with words after it', async () => {
    await s.atH6();
    for (const [name, choice] of [['kabir', 'Release'], ['vikram', 'Release']] as const) await at.app.delivery.decide(ID, actor(name), { choice });
    await s.releasePrepared();
    await sync();
    const { key } = item('Answer a question');
    at.jira.person.comment(DEV, key, 'Went fine');
    await sync();
    expect(at.jira.said(key).at(-1)).toMatch(/Pick one of/);
    at.jira.person.comment(DEV, key, 'B: the alarms went off');
    await sync();
    expect((await request()).stage).toBe('build');
    expect(await lines()).toContain('the alarms went off');
  });
});

describe('work that starts in Jira', () => {
  it('takes a person’s item and its file as a request, and leaves their words alone', async () => {
    const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text });
    at.jira.person.attach(GUEST, key, 'rules.txt', 'Never remind on Sundays');
    await sync();
    const r = await request();
    expect(r).toMatchObject({ origin: 'jira', channel: 'jira', asked_by: null, asked_by_name: 'Guest Person', asked_by_account: GUEST.accountId, stage: 'intake' });
    expect(r.source_text).toContain('Never remind on Sundays');
    expect(at.jira.issues.get(key)).toMatchObject({ summary: ASKED.title, type: { name: 'Task' } });
    expect(at.jira.said(key)[0]).toContain(ID);
    await s.sorted();
    await sync();
    expect(item('H0', key).type).toBe('Subtask');
    // Their own request, though no seat is linked: they pick.
    at.jira.person.comment(GUEST, item('H0', key).key, '/pick 1');
    await sync();
    expect((await request()).stage).toBe('research');
    await linkPerson(at.db, GUEST.accountId, GUEST.displayName, actor('asha').user?.id ?? 0, 1);
    expect((await request()).asked_by).toBe(actor('asha').user?.id);
  });

  it('reads it again when its text changes before it is opened, and only notes it after', async () => {
    const key = at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    await sync();
    await s.researched();
    await sync();
    at.jira.person.edit(GUEST, key, { text: `${ASKED.text}\nAlso on email.` });
    await sync();
    expect(await request()).toMatchObject({ stage: 'intake' });
    expect((await request()).source_text).toContain('Also on email.');
    await s.researched();
    await sync();
    at.jira.person.move(PO, item('H1', key).key, 'done');
    await sync();
    at.jira.person.edit(GUEST, key, { text: 'Something else entirely, please.' });
    await sync();
    expect((await request()).source_text).toContain('Also on email.');
    expect((await request()).stage).toBe('spec');
    expect(await events()).toContain('jira:Guest Person:source_changed');
  });

  it('leaves items alone that were there before FlightDeck joined', async () => {
    await at.db.query("UPDATE jira_sync SET joined_at = now() + interval '1 hour'");
    at.jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text });
    await s.pass();
    expect(await findRequest(at.db, ID)).toBeNull();
  });

  it('puts comments in the case file, and knows its own', async () => {
    await s.atH1();
    at.jira.person.comment(GUEST, 'FDT-1', 'Please think of learners without WhatsApp');
    await sync();
    expect((await events()).filter((e) => e.endsWith(':comment'))).toEqual(['jira:Guest Person:comment']);
  });

  it('something added under a request joins the case file once; it is no story and no request', async () => {
    await s.atH3();
    const extra = at.jira.person.create(LEAD, { summary: 'Write the help page', type: 'Story', parent: 'FDT-1' });
    await sync();
    at.jira.person.edit(LEAD, extra, { text: 'With screenshots' });
    await sync();
    expect((await lines()).match(/added FDT-\d+ “Write the help page”/g)).toHaveLength(1);
    expect(at.jira.said(extra).at(-1)).toMatch(/not a story of its own/);
    expect(await stories()).toEqual(['S1 todo', 'S2 todo']);
    expect(await findRequest(at.db, 'REQ-1002')).toBeNull();
  });

  it('holds, resumes and stops by comment, and says when a command is unknown', async () => {
    await s.atH1();
    at.jira.person.comment(LEAD, 'FDT-1', '/hold Budget');
    await sync();
    expect((await request()).on_hold).toBe(true);
    at.jira.person.comment(LEAD, 'FDT-1', '/resume');
    at.jira.person.comment(GUEST, 'FDT-1', '/dance');
    await sync();
    expect((await request()).on_hold).toBe(false);
    expect(at.jira.said('FDT-1').some((t) => t.includes('does not know “/dance”'))).toBe(true);
    await patchRequest(at.db, ID, { attempts: 3, last_error: 'It broke.' });
    at.jira.person.comment(LEAD, 'FDT-1', '/retry');
    await sync();
    expect((await request()).attempts).toBe(0);
    at.jira.person.comment(LEAD, 'FDT-1', '/cancel Not needed now');
    await sync();
    expect((await request()).stage).toBe('not_taken');
    expect(at.jira.issues.get('FDT-1')?.status).toBe('done');
    at.jira.person.move(LEAD, 'FDT-1', 'indeterminate');
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(item('H1').status).toBe('new');
  });

  it('puts the request’s own item back when it is not finished', async () => {
    await s.atH1();
    at.jira.person.move(PO, 'FDT-1', 'done');
    await sync();
    expect(at.jira.issues.get('FDT-1')?.status).toBe('indeterminate');
    expect(at.jira.said('FDT-1').some((t) => t.includes('not finished'))).toBe(true);
  });
});

describe('stories in Jira', () => {
  it('follow a developer’s moves while somebody builds by hand, and the last one says it is pushed', async () => {
    await s.byHand();
    at.jira.person.move(DEV, item('S1:').key, 'indeterminate');
    await sync();
    expect(await stories()).toEqual(['S1 doing', 'S2 todo']);
    for (const ref of ['S1:', 'S2:']) at.jira.person.move(DEV, item(ref).key, 'done');
    await sync();
    expect((await request()).facts.done).toContain('pushed');
    expect(await events()).toContain('jira:kabir:pushed');
  });

  it.each([['somebody without a seat', GUEST, 'done'], ['QA', QA, 'done'], ['a developer who rejects it', DEV, 'rejected']] as const)('%s: the move is answered and put back', async (_who, who, to) => {
    await s.byHand();
    const { key } = item('S1:');
    at.jira.person.move(who, key, to);
    await sync();
    expect(await stories()).toEqual(['S1 todo', 'S2 todo']);
    expect(item('S1:').status).toBe('new');
    expect(at.jira.said(key)).toHaveLength(1);
  });

  it('move by themselves at any other time', async () => {
    await s.atH3();
    at.jira.person.move(DEV, item('S1:').key, 'done');
    await sync();
    expect(item('S1:').status).toBe('new');
    expect(at.jira.said(item('S1:').key).at(-1)).toMatch(/moves by itself/);
  });

  it('a new name in Jira changes nothing here, and the person hears it', async () => {
    await s.atH3();
    at.jira.person.edit(DEV, item('S2:').key, { summary: 'S2: Something else' });
    await sync();
    expect(await events()).toContain('jira:kabir:jira_edited');
    expect(at.jira.said(item('S2:').key).at(-1)).toMatch(/does not change the story here/);
  });
});

describe('items of the flow before this one', () => {
  it('are left as they are, and whoever does something there hears once where the request goes on', async () => {
    await s.atH1();
    const old = at.jira.person.create(OWNER, { summary: `${ID}: Approve the BRD (version 1)`, parent: 'FDT-1', labels: ['flightdeck', 'fd-req-1001-brd'] });
    await at.db.query("INSERT INTO jira_links (request_id, role, ref, label, issue_key, category, status_name, jira_updated, shown_at) VALUES ($1, 'brd', '', 'fd-req-1001-brd', $2, 'new', 'To Do', '', now())", [ID, old]);
    await sync();
    at.jira.person.move(PO, old, 'done');
    await sync();
    at.jira.person.comment(PO, old, '/approve');
    at.jira.person.comment(PO, old, 'Anybody?');
    await sync();
    expect((await request()).stage).toBe('h1');
    expect(at.jira.issues.get(old)?.status).toBe('done');
    expect(at.jira.said(old).filter((t) => t.includes('earlier flow'))).toHaveLength(1);
  });
});

describe('the link itself', () => {
  it('goes on with the rest when one item fails, and reads that one again', async () => {
    await s.atH1();
    const { key } = item('H1');
    at.jira.person.move(PO, key, 'done');
    at.jira.failNext(new RegExp(`GET /rest/api/3/issue/${key}\\?`), 500);
    expect(await s.pass()).toHaveLength(1);
    expect((await at.app.jiraSync?.state())?.last_error).toMatch(/HTTP 500/);
    await sync();
    expect((await request()).stage).toBe('spec');
    expect((await at.app.jiraSync?.state())?.last_error).toBeNull();
  });

  it('shows the super admin who is linked, and links people who are on the project', async () => {
    const door = await testApp({ db: at.db });
    const admin = await login(door, 'root', 'pass-word-123');
    await door.close();
    const get = await call<{ people: { accountId: string; userId: number | null }[] }>(at.app, 'GET', '/api/delivery/jira', { token: admin });
    expect(get.body.data).toMatchObject({ connected: true, projectKey: 'FDT', webhook: true });
    expect(get.body.data?.people).toContainEqual({ accountId: GUEST.accountId, name: GUEST.displayName, userId: null });
    expect(get.body.data?.people.some((p) => p.accountId === 'bot')).toBe(false);
    const link = (accountId: string, userId: number | null) => call(at.app, 'POST', '/api/delivery/jira/people', { token: admin, body: { accountId, userId } });
    expect((await link(GUEST.accountId, actor('asha').user?.id ?? 0)).status).toBe(200);
    expect((await link('acc-nobody', 1)).status).toBe(404);
    expect((await link(GUEST.accountId, 99_999)).status).toBe(404);
    expect((await link(GUEST.accountId, null)).status).toBe(200);
    expect((await call(at.app, 'POST', '/api/delivery/jira/sync', { token: admin })).status).toBe(200);
  });

  it('listens to Jira only with the secret', async () => {
    const send = (secret?: string) => call(at.app, 'POST', '/api/jira/webhook', { body: {}, ...(secret ? { headers: { 'x-flightdeck-secret': secret } } : {}) });
    expect((await send()).status).toBe(401);
    expect((await send('wrong')).status).toBe(401);
    expect((await send(SECRET)).status).toBe(202);
  });
});
