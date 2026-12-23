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
import { addUser, call, login, testApp, testConfig, testDb } from './helpers.js';

const PO: Who = { accountId: 'acc-rohan', displayName: 'Rohan M' };
const LEAD: Who = { accountId: 'acc-farah', displayName: 'Farah S' };
const GUEST: Who = { accountId: 'acc-guest', displayName: 'Guest Person' };
const SECRET = 'webhook-secret-0123456789abcdef-xyz';
const CFG = { base: 'https://team.example', email: 'a@b.example', token: 't', projectKey: 'FDT', syncSeconds: 0, webhookSecret: SECRET };
const ID = 'REQ-1001';

let db: Db;
let app: FastifyInstance;
let jira: FakeJira;
let chat: FakeChat;
let admin: string;
const seats: Record<string, Actor> = {};

beforeAll(async () => {
  db = await testDb();
  for (const [username, role] of [['asha', 'requester'], ['rohan', 'product_owner'], ['farah', 'tech_lead'], ['ishita', 'qa'], ['root', 'super_admin']] as const) {
    await addUser(db, { username, password: 'pass-word-123', role });
    const row = await findUserByUsername(db, username);
    if (row) seats[username] = { user: toPublicUser(row), name: username, via: 'flightdeck' };
  }
  const door = await testApp({ db });
  admin = await login(door, 'root', 'pass-word-123');
  await door.close();
});
afterAll(() => db.close());

beforeEach(async () => {
  await clearRequests(db);
  jira = fakeJira([OWNER, PO, LEAD, GUEST]);
  chat = fakeChat();
  app = await testApp({
    db, openWebUI: chat, config: testConfig({ jira: CFG, appUrl: 'https://app.example' }), jira: createJiraClient(CFG, jira.fetch, async () => undefined),
    // Passes run only when a test asks, so each step is seen on its own.
    delivery: { retryDelayMs: 0, settleMs: 3_600_000 },
  });
  for (const [who, name] of [[PO, 'rohan'], [LEAD, 'farah']] as const) await linkPerson(db, who.accountId, who.displayName, seats[name]?.user?.id ?? 0, 1);
  // FlightDeck joins the project: only items made after this become requests.
  await app.jiraSync?.syncNow();
});
afterEach(() => app.close());

/** One pass, then the agents finish, then another pass shows what they did. */
async function sync(): Promise<void> {
  for (let i = 0; i < 2; i += 1) {
    await app.delivery.settle();
    const out = await app.jiraSync?.syncNow();
    expect(out?.problems).toEqual([]);
  }
}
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

describe('from FlightDeck to Jira', () => {
  it('makes the epic, and the BRD to approve with its files', async () => {
    await raised();
    const epic = jira.issues.get('FDT-1');
    expect(epic).toMatchObject({ type: { name: 'Epic' }, summary: `${ID}: ${ASKED.title}`, status: 'indeterminate' });
    const brd = item('Approve the BRD');
    expect(brd).toMatchObject({ type: 'Task', status: 'new', files: [`${ID} BRD v1.docx`, `${ID} Mockup v1.html`] });
    expect(brd.text).toContain('Acceptance criteria');
    expect(jira.said('FDT-1').some((t) => t.includes('POA:') && t.includes('Wrote the BRD'))).toBe(true);
  });

  it('changes nothing on a second pass', async () => {
    await raised();
    await sync();
    const writes = (): number => jira.calls.filter((c) => /^(POST|PUT)/.test(c) && !c.includes('/search/jql')).length;
    const before = writes();
    await sync();
    expect(writes()).toBe(before);
  });

  it('shows an approval, the stories, what blocks what, and Done, when all of it happens here', async () => {
    chat.set('read', analysis({ fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' } }));
    await raised();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await sync();
    expect(item('Approve the BRD').status).toBe('done');
    const s1 = item('S1:');
    expect(s1).toMatchObject({ type: 'Story', status: 'new' });
    expect(s1.text).toContain('Given a fee When due Then remind');
    expect(jira.links).toEqual([{ from: s1.key, to: item('S2:').key }]);
    for (const ref of ['S1', 'S2']) await app.delivery.moveStory(ID, actor('farah'), ref, 'done');
    await sync();
    expect(item('S1:').status).toBe('done');
    expect(jira.issues.get('FDT-1')?.status).toBe('indeterminate');
    expect(item('Accept the result').status).toBe('new');
    await app.delivery.decideRelease(ID, actor('ishita'), { version: 1, approve: true });
    await sync();
    expect(item('Accept the result').status).toBe('done');
    expect(jira.issues.get('FDT-1')?.status).toBe('done');
  });

  it('writes the next version into the same item, with its new files', async () => {
    await raised();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: false, note: 'Add holidays' });
    await sync();
    expect(item('Approve the BRD')).toMatchObject({ summary: `${ID}: Approve the BRD (version 2)`, status: 'new' });
    expect(item('Approve the BRD').files).toContain(`${ID} BRD v2.docx`);
  });

  it('finishes a push that broke half-way, without making anything twice', async () => {
    await app.delivery.raise(actor('asha'), { title: ASKED.title, source: ASKED.text });
    await app.delivery.settle();
    jira.failNext(/attachments/, 500);
    expect((await app.jiraSync?.syncNow())?.problems).toHaveLength(1);
    await sync();
    expect(jira.under('FDT-1')).toHaveLength(1);
    expect(item('Approve the BRD').files).toHaveLength(2);
  });

  it('finds an item it made but never heard back about', async () => {
    await raised();
    await db.query("UPDATE jira_links SET issue_key = NULL WHERE role = 'brd'");
    await app.delivery.comment(ID, actor('asha'), 'Any news?');
    await sync();
    expect(jira.under('FDT-1')).toHaveLength(1);
  });
});

describe('approvals in Jira', () => {
  it('counts a linked product owner’s move to Done, as them', async () => {
    await raised();
    jira.person.move(PO, item('Approve the BRD').key, 'done');
    await sync();
    expect(await request()).toMatchObject({ stage: 'interview' });
    expect(await events()).toContain('jira:rohan:approved');
    expect(item('Data').text).toContain('Where are reminders kept?');
  });

  it('puts anyone else’s move back, and says who can', async () => {
    await raised();
    const { key } = item('Approve the BRD');
    for (const who of [GUEST, LEAD, OWNER]) {
      jira.person.move(who, key, 'done');
      await sync();
      expect(jira.issues.get(key)?.status).toBe('new');
      expect(jira.said(key).at(-1)).toMatch(/did not count.*product owner/i);
    }
    expect((await request()).stage).toBe('brd_review');
  });

  it('takes /approve and /changes in a comment', async () => {
    await raised();
    const { key } = item('Approve the BRD');
    jira.person.comment(PO, key, '/changes Say what happens on holidays');
    await sync();
    expect(item('version 2')).toBeTruthy();
    jira.person.comment(PO, 'FDT-1', '/approve');
    await sync();
    expect(await request()).toMatchObject({ stage: 'interview' });
  });

  it('keeps an approved item Done when somebody reopens it', async () => {
    await raised();
    const { key } = item('Approve the BRD');
    jira.person.move(PO, key, 'done');
    await sync();
    jira.person.move(GUEST, key, 'new');
    await sync();
    expect(jira.issues.get(key)?.status).toBe('done');
    expect(jira.said(key).at(-1)).toMatch(/already approved/);
  });

  it('answers design questions by letter, confirms by moving to Done, and approves the architecture', async () => {
    await raised();
    jira.person.move(PO, item('Approve the BRD').key, 'done');
    await sync();
    const round = item('Design questions').key;
    jira.person.move(LEAD, round, 'done');
    await sync();
    expect(jira.said(round).at(-1)).toMatch(/no answers yet/);
    jira.person.comment(LEAD, round, '1B');
    await sync();
    expect(jira.issues.get(round)?.status).toBe('done');
    const readback = item('Confirm the design');
    expect(readback.text).toContain('New database');
    jira.person.move(LEAD, readback.key, 'done');
    await sync();
    const design = item('Approve the architecture');
    expect(design.files).toEqual([`${ID} Architecture v1.docx`, `${ID} Architecture v1.md`]);
    jira.person.comment(LEAD, design.key, '/approve Good');
    await sync();
    expect(await request()).toMatchObject({ stage: 'build' });
    expect(jira.under('FDT-1').filter((i) => i.type === 'Story')).toHaveLength(2);
  });
});

describe('work that starts in Jira', () => {
  it('takes a person’s item and its file as a request, and leaves their words alone', async () => {
    const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text });
    jira.person.attach(GUEST, key, 'rules.txt', 'Never remind on Sundays');
    await sync();
    const r = await request();
    expect(r).toMatchObject({ origin: 'jira', asked_by: null, asked_by_name: 'Guest Person', asked_by_account: GUEST.accountId, stage: 'brd_review' });
    expect(r.source_text).toContain('Never remind on Sundays');
    expect(jira.issues.get(key)).toMatchObject({ summary: ASKED.title, type: { name: 'Task' } });
    expect(jira.said(key)[0]).toContain(ID);
    expect(item('Approve the BRD', key).type).toBe('Subtask');
    // Linking them to a seat makes the request theirs, so they cannot approve it.
    await linkPerson(db, GUEST.accountId, GUEST.displayName, seats.rohan?.user?.id ?? 0, 1);
    expect((await request()).asked_by).toBe(seats.rohan?.user?.id);
    jira.person.move(GUEST, item('Approve the BRD', key).key, 'done');
    await sync();
    expect(jira.said(item('Approve the BRD', key).key).at(-1)).toMatch(/own request/);
  });

  it('lets the asker answer POA in a comment, with no seat at all', async () => {
    chat.set('read', (_p, n) => analysis(n === 1 ? { questions: [blockingQuestion, { ...blockingQuestion, question: 'From when?', options: [] }] } : {}));
    const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    await sync();
    const q = item('Answer POA', key).key;
    jira.person.comment(GUEST, q, '1. B\n2. From January,\nfor new fees only');
    await sync();
    expect(chat.prompts.filter((p) => p.job === 'read').at(-1)?.prompt).toMatch(/Pune only[\s\S]*From January,\s+for new fees only/);
    expect(jira.issues.get(q)?.status).toBe('done');
    expect((await request()).stage).toBe('brd_review');
  });

  it('reads the request again when its text or files change before approval, and only notes it after', async () => {
    const key = jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text, type: 'Epic' });
    await sync();
    jira.person.edit(GUEST, key, { text: `${ASKED.text}\nAlso on email.` });
    await sync();
    expect((await request()).source_text).toContain('Also on email.');
    expect(item('Approve the BRD', key).summary).toContain('version 2');
    jira.person.move(PO, item('Approve the BRD', key).key, 'done');
    await sync();
    jira.person.edit(GUEST, key, { text: 'Something else entirely, please.' });
    await sync();
    expect((await request()).source_text).toContain('Also on email.');
    expect(await events()).toContain('jira:Guest Person:request_changed');
  });

  it('leaves items alone that were there before FlightDeck joined', async () => {
    await db.query("UPDATE jira_sync SET joined_at = now() + interval '1 hour'");
    jira.person.create(GUEST, { summary: ASKED.title, text: ASKED.text });
    await app.jiraSync?.syncNow();
    expect(await findRequest(db, ID)).toBeNull();
  });

  it('puts comments in the case file, and knows its own', async () => {
    await raised();
    jira.person.comment(GUEST, 'FDT-1', 'Please think of learners without WhatsApp');
    await sync();
    expect(await events()).toContain('jira:Guest Person:comment');
    expect((await events()).filter((e) => e.endsWith(':comment'))).toHaveLength(1);
  });

  it('holds, resumes and cancels by comment, and says when a command is unknown', async () => {
    await raised();
    jira.person.comment(LEAD, 'FDT-1', '/hold Budget');
    await sync();
    expect((await request()).on_hold).toBe(true);
    jira.person.comment(LEAD, 'FDT-1', '/resume');
    jira.person.comment(GUEST, 'FDT-1', '/dance');
    await sync();
    expect((await request()).on_hold).toBe(false);
    expect(jira.said('FDT-1').some((t) => t.includes('does not know “/dance”'))).toBe(true);
    jira.person.comment(LEAD, 'FDT-1', '/cancel Not needed now');
    await sync();
    expect(await request()).toMatchObject({ stage: 'cancelled' });
    expect(jira.issues.get('FDT-1')?.status).toBe('done');
    jira.person.move(LEAD, 'FDT-1', 'indeterminate');
    await sync();
    expect(await request()).toMatchObject({ stage: 'brd_review' });
  });

  it('puts the request’s own item back when it is not finished', async () => {
    await raised();
    jira.person.move(PO, 'FDT-1', 'done');
    await sync();
    expect(jira.issues.get('FDT-1')?.status).toBe('indeterminate');
    expect(jira.said('FDT-1').some((t) => t.includes('not finished'))).toBe(true);
  });
});

describe('stories in Jira', () => {
  beforeEach(async () => {
    chat.set('read', analysis({ fence: { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' }, screens: [] }));
    await raised();
    await app.delivery.decide(ID, actor('rohan'), { doc: 'brd', version: 1, approve: true });
    await sync();
  });
  const stories = async (): Promise<Record<string, string>> => Object.fromEntries((await listStories(db, ID)).map((s) => [s.ref, s.status]));

  it('follow moves by anyone on the project, new ones, new names and deletions', async () => {
    jira.person.move(GUEST, item('S1:').key, 'indeterminate');
    const extra = jira.person.create(GUEST, { summary: 'Write the help page', type: 'Story', parent: 'FDT-1' });
    await sync();
    expect(await stories()).toEqual({ S1: 'doing', S2: 'todo', [extra]: 'todo' });
    jira.person.edit(GUEST, item('S2:').key, { summary: 'S2: Show who was reminded' });
    jira.person.remove(extra);
    await db.query('UPDATE jira_sync SET last_full_at = NULL');
    await sync();
    expect((await listStories(db, ID)).map((s) => s.title)).toContain('Show who was reminded');
    expect(item('S2:').summary).toBe('S2: Show who was reminded');
    expect(await stories()).toMatchObject({ [extra]: 'removed' });
    for (const s of ['S1:', 'S2:']) jira.person.move(GUEST, item(s).key, 'done');
    await sync();
    expect((await request()).stage).toBe('release');
    expect(jira.issues.get('FDT-1')?.status).toBe('indeterminate');
    expect(item('Accept the result')).toMatchObject({ status: 'new' });
  });

  it('hold a linked seat to its rights', async () => {
    await linkPerson(db, GUEST.accountId, GUEST.displayName, seats.asha?.user?.id ?? 0, 1);
    jira.person.move(GUEST, item('S1:').key, 'done');
    await sync();
    expect(await stories()).toMatchObject({ S1: 'todo' });
    expect(item('S1:').status).toBe('new');
  });

  it('bring back a deleted approval that is still needed', async () => {
    await app.delivery.raise(actor('asha'), { title: 'Another request', source: ASKED.text });
    await sync();
    const root = [...jira.issues.values()].find((i) => i.summary.includes('Another request'))?.key ?? '';
    jira.person.remove(item('Approve the BRD', root).key);
    await db.query('UPDATE jira_sync SET last_full_at = NULL');
    await sync();
    expect(item('Approve the BRD', root)).toMatchObject({ status: 'new' });
  });
});

describe('the link itself', () => {
  it('goes on with the rest when one item fails, and reads that one again', async () => {
    await raised();
    const { key } = item('Approve the BRD');
    jira.person.move(PO, key, 'done');
    jira.failNext(new RegExp(`GET /rest/api/3/issue/${key}\\?`), 500);
    expect((await app.jiraSync?.syncNow())?.problems).toHaveLength(1);
    expect((await app.jiraSync?.state())?.last_error).toMatch(/HTTP 500/);
    await sync();
    expect((await request()).stage).toBe('interview');
    expect((await app.jiraSync?.state())?.last_error).toBeNull();
  });

  it('shows the super admin who is linked, and links people who are on the project', async () => {
    const get = await call<{ people: { accountId: string; userId: number | null }[] }>(app, 'GET', '/api/delivery/jira', { token: admin });
    expect(get.body.data).toMatchObject({ connected: true, projectKey: 'FDT', webhook: true });
    expect(get.body.data?.people).toContainEqual({ accountId: GUEST.accountId, name: GUEST.displayName, userId: null });
    expect(get.body.data?.people.some((p) => p.accountId === 'bot')).toBe(false);
    const link = (accountId: string, userId: number | null) => call(app, 'POST', '/api/delivery/jira/people', { token: admin, body: { accountId, userId } });
    expect((await link(GUEST.accountId, seats.asha?.user?.id ?? 0)).status).toBe(200);
    expect((await link('acc-nobody', 1)).status).toBe(404);
    expect((await link(GUEST.accountId, 99_999)).status).toBe(404);
    expect((await link(GUEST.accountId, null)).status).toBe(200);
    expect((await call(app, 'POST', '/api/delivery/jira/sync', { token: admin })).status).toBe(200);
  });

  it('listens to Jira only with the secret', async () => {
    const send = (secret?: string) => call(app, 'POST', '/api/jira/webhook', { body: {}, ...(secret ? { headers: { 'x-flightdeck-secret': secret } } : {}) });
    expect((await send()).status).toBe(401);
    expect((await send('wrong')).status).toBe(401);
    expect((await send(SECRET)).status).toBe(202);
  });
});
