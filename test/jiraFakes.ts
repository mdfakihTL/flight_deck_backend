import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import type { Db } from '../src/db/db.js';
import { findRequest, insertDoc, insertStory, listEvents, listStories, patchRequest, type Candidate, type RequestPatch, type RequestRow } from '../src/delivery/deliveryRepo.js';
import type { Actor, DocKind, Stage } from '../src/delivery/deliveryRules.js';
import { IS_LIVE, LIVE_OPTIONS } from '../src/delivery/jobs/finish.js';
import { ask, enter } from '../src/delivery/moves.js';
import { agentSays } from '../src/delivery/say.js';
import { createJiraClient } from '../src/jira/jiraClient.js';
import { linkPerson } from '../src/jira/jiraRepo.js';
import { findUserByUsername, toPublicUser } from '../src/users/usersRepo.js';
import type { Role } from '../src/users/seats.js';
import { fakeJira, OWNER, type FakeJira, type Who } from './fakeJira.js';
import { addUser, testApp, testConfig, testDb } from './helpers.js';

/**
 * A stage for the Jira tests: a real database and app, a Jira in memory, and no agents. Where an agent would finish a
 * step, `floor` writes what it would have made and opens the next step, the same way its job does.
 */

export const PO: Who = { accountId: 'acc-rohan', displayName: 'Rohan M' };
export const LEAD: Who = { accountId: 'acc-farah', displayName: 'Farah S' };
export const DEV: Who = { accountId: 'acc-kabir', displayName: 'Kabir R' };
export const QA: Who = { accountId: 'acc-ishita', displayName: 'Ishita B' };
export const ASKER: Who = { accountId: 'acc-asha', displayName: 'Asha M' };
export const GUEST: Who = { accountId: 'acc-guest', displayName: 'Guest Person' };
export const OTHER: Who = { accountId: 'acc-other', displayName: 'Other Person' };
export const SECRET = 'webhook-secret-0123456789abcdef-xyz';
export const ID = 'REQ-1001';
export const ASKED = { title: 'Fee reminder on WhatsApp', text: 'Learners forget to pay their fees on time. Send a WhatsApp reminder three days before the due date, and show the team who was reminded.' };
/** Words that must never reach Jira. */
export const HIDDEN = 'hidden case of a paid fee';
export const CODE = 'const reminderDays = 3;';

const CFG = { base: 'https://team.example', email: 'a@b.example', token: 't', projectKey: 'FDT', syncSeconds: 0, webhookSecret: SECRET };
const SEATS: readonly [string, Role, Who][] = [['asha', 'requester', ASKER], ['rohan', 'product_owner', PO], ['farah', 'tech_lead', LEAD], ['kabir', 'developer', DEV], ['ishita', 'qa', QA], ['vikram', 'manager', { accountId: 'acc-vikram', displayName: 'Vikram N' }]];
export const NEEDS: readonly Candidate[] = [
  { id: 'c1', text: 'Send a reminder', tag: 'new', evidence: 'Nothing like it.', picked: true },
  { id: 'c2', text: 'Show who was reminded', tag: 'new', evidence: 'Nothing like it.', picked: false },
  { id: 'c3', text: 'Download a receipt', tag: 'exists', evidence: 'Payments, Receipts.', picked: false },
];

export interface Item {
  key: string;
  type: string;
  summary: string;
  status: string;
  text: string;
  files: string[];
}

export function jiraStage() {
  const at = {} as { db: Db; app: FastifyInstance; jira: FakeJira };
  const seats: Record<string, Actor> = {};

  beforeAll(async () => {
    at.db = await testDb();
    for (const [username, role] of [...SEATS.map(([u, r]) => [u, r] as const), ['root', 'super_admin'] as const]) {
      await addUser(at.db, { username, password: 'pass-word-123', role });
      const row = await findUserByUsername(at.db, username);
      if (row) seats[username] = { user: toPublicUser(row), name: username, via: 'flightdeck' };
    }
  });
  afterAll(() => at.db.close());
  beforeEach(async () => {
    await at.db.exec('TRUNCATE delivery_requests, delivery_audit, jira_people, jira_sync CASCADE; ALTER SEQUENCE delivery_request_no RESTART WITH 1001;');
    at.jira = fakeJira([OWNER, ...SEATS.map(([, , w]) => w), GUEST, OTHER]);
    at.app = await testApp({
      db: at.db, config: testConfig({ jira: CFG, appUrl: 'https://app.example' }), jira: createJiraClient(CFG, at.jira.fetch, async () => undefined),
      // Passes run only when a test asks, so each step is seen on its own.
      delivery: { retryDelayMs: 0, settleMs: 3_600_000 },
    });
    for (const [username, , who] of SEATS) await link(who, username);
    // FlightDeck joins the project: only items made after this become requests.
    await at.app.jiraSync?.syncNow();
  });
  afterEach(() => at.app.close());

  const actor = (name: string): Actor => seats[name] as Actor;
  const link = (who: Who, name: string): Promise<void> => linkPerson(at.db, who.accountId, who.displayName, seats[name]?.user?.id ?? 0, 1);
  const pass = async (): Promise<string[]> => (await at.app.jiraSync?.syncNow())?.problems ?? [];
  /** What a person did in Jira, and what FlightDeck then writes there. */
  const sync = async (): Promise<void> => {
    for (let i = 0; i < 2; i += 1) expect(await pass()).toEqual([]);
  };
  const request = async (id = ID): Promise<RequestRow> => (await findRequest(at.db, id)) as RequestRow;
  const events = async (id = ID): Promise<string[]> => (await listEvents(at.db, id)).map((e) => `${e.via}:${e.actor_name}:${e.kind}`);
  const lines = async (id = ID): Promise<string> => (await listEvents(at.db, id)).map((e) => `${e.actor_name}: ${e.text}`).join('\n');
  const stories = async (): Promise<string[]> => (await listStories(at.db, ID)).map((s) => `${s.ref} ${s.status}`);
  const items = (parent = 'FDT-1'): Item[] => at.jira.under(parent);
  const item = (words: string, parent = 'FDT-1'): Item => {
    const found = items(parent).find((i) => i.summary.includes(words));
    if (!found) throw new Error(`no item "${words}" in ${items(parent).map((i) => i.summary).join(' | ')}`);
    return found;
  };
  const fullLook = async (): Promise<void> => {
    await at.db.query('UPDATE jira_sync SET last_full_at = NULL');
    await sync();
  };

  // ---------------------------------------------------------------- what the agents would do

  /** An agent finished its step: `patch` is what it changed on the request. */
  const enterStep = async (stage: Stage, patch: RequestPatch = {}, id = ID): Promise<void> => {
    await at.db.transaction(async (tx) => enter(tx, (await findRequest(tx, id, true)) as RequestRow, stage, patch));
  };
  const write = async (kind: DocKind, body: string, format: 'markdown' | 'html' = 'markdown', id = ID): Promise<void> => void (await insertDoc(at.db, { requestId: id, kind, title: kind, format, body, preview: kind, by: 'specs' }));
  const raise = (text: string = ASKED.text, title: string = ASKED.title): Promise<unknown> => at.app.delivery.raise(actor('asha'), { title, text, channel: 'request_app', priority: 'normal', projects: [], dept: 'ops' });
  const sorted = (id = ID): Promise<void> => enterStep('h0', { candidates: [...NEEDS] }, id);
  const researched = async (id = ID): Promise<void> => {
    await write('tdrf_item', '# Write-up\n\nLearners pay late.', 'markdown', id);
    await enterStep('h1', {}, id);
  };
  const specified = async (id = ID): Promise<void> => {
    await write('brd', '# BRD\n\nRemind learners three days before.', 'markdown', id);
    await write('mockup', '<!DOCTYPE html><html><body>Reminders</body></html>', 'html', id);
    for (const kind of ['spec', 'acceptance', 'test_plan'] as const) await write(kind, `# ${kind}`, 'markdown', id);
    await write('hidden_tests', `# Hidden\n\n${HIDDEN}`, 'markdown', id);
    if ((await listStories(at.db, id)).length === 0) {
      await insertStory(at.db, id, { ref: 'S1', title: 'Send the reminder', origin: 'flightdeck', detail: { description: 'A daily job.', acceptance: ['Given a fee When due Then remind'], requirements: ['R1'], tests: ['sends one'] } });
      await insertStory(at.db, id, { ref: 'S2', title: 'Show the list', origin: 'flightdeck', detail: { description: 'A page.', acceptance: ['Given reminders When opened Then listed'], dependsOn: ['S1'] } });
    }
    await enterStep('h2', {}, id);
  };
  const branched = (): Promise<void> => enterStep('h3', { branch: 'feature/req-1001-fee-reminder' });
  const readBack = async (): Promise<void> => {
    await patchRequest(at.db, ID, { readback: 'ready', jira_dirty: true });
    await agentSays(at.db, await request(), 'coding', 'READBACK', 'I will: add a daily job. I won’t: touch payments. Type /confirm to start.', { kind: 'readback', tellJira: true });
  };
  const built = async (): Promise<void> => {
    await write('code_diff', CODE);
    await write('agent_prompts', `The agent’s own notes. ${CODE}`);
    await write('scan_summary', '# Scan\n\nSecrets: none.');
    await enterStep('h4', { pull_url: 'https://github.com/tle/fees/pull/7' });
  };
  const tested = async (): Promise<void> => {
    await write('test_report', '# Test evidence\n\n4 of 4 met.');
    await write('uat_guide', '# How to check it\n\n1. Open the list.');
    await enterStep('h5');
  };
  const releasePrepared = async (): Promise<void> => {
    await write('release_notes', '# Reminders are here');
    await write('rollback_point', '# Rollback point');
    await at.db.transaction(async (tx) => ask(tx, (await findRequest(tx, ID, true)) as RequestRow, { decision: IS_LIVE, from: 'devops', toRole: 'developer', options: LIVE_OPTIONS, question: 'How did it go?' }));
  };
  const agentAsks = (q: { question: string; options?: readonly string[]; toRole: Role }): Promise<void> => at.db.transaction(async (tx) => ask(tx, (await findRequest(tx, ID, true)) as RequestRow, { from: 'specs', ...q }));

  // ---------------------------------------------------------------- a request at a step, and Jira in step with it

  const atH0 = async (): Promise<void> => {
    await raise();
    await sorted();
    await sync();
  };
  const atH1 = async (): Promise<void> => {
    await raise();
    await researched();
    await sync();
  };
  const atH2 = async (): Promise<void> => {
    await atH1();
    await at.app.delivery.decide(ID, actor('rohan'), { choice: 'Open it' });
    await specified();
    await sync();
  };
  const approveSpec = async (): Promise<void> => {
    for (const name of ['rohan', 'farah']) await at.app.delivery.decide(ID, actor(name), { choice: 'Approve' });
  };
  const atH3 = async (): Promise<void> => {
    await atH2();
    await approveSpec();
    await branched();
    await sync();
  };
  /** Kabir builds it by hand. */
  const byHand = async (): Promise<void> => {
    await atH3();
    await at.app.delivery.buildMyself(ID, actor('kabir'));
    await sync();
  };
  const atH4 = async (): Promise<void> => {
    await byHand();
    await built();
    await sync();
  };
  const atH5 = async (): Promise<void> => {
    await atH4();
    await at.app.delivery.decide(ID, actor('farah'), { choice: 'Approve and merge' });
    await tested();
    await sync();
  };
  const atH6 = async (): Promise<void> => {
    await atH5();
    await at.app.delivery.decide(ID, actor('ishita'), { choice: 'Accept' });
    await at.app.delivery.decide(ID, actor('asha'), { choice: 'Accept' });
    await sync();
  };
  /** Everything a person can read in Jira about the first request. */
  const everything = (): string => JSON.stringify(items()) + [...at.jira.issues.keys()].flatMap((k) => at.jira.said(k)).join('\n');

  return {
    at, actor, link, pass, sync, request, events, lines, stories, items, item, fullLook, everything,
    raise, sorted, researched, specified, branched, readBack, built, tested, releasePrepared, agentAsks, enterStep, write, approveSpec, atH0, atH1, atH2, atH3, byHand, atH4, atH5, atH6,
  };
}
/** So what comes next is later on every clock. */
export const pause = (ms = 20): Promise<void> => new Promise((done) => setTimeout(done, ms));
