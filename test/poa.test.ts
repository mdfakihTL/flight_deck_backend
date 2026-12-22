import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import type { Db } from '../src/db/db.js';
import { PoaRefused, type PoaAgent, type ToolName } from '../src/poa/poaAgent.js';
import { canDecide, ROLE_PERMISSIONS } from '../src/poa/poaRules.js';
import { safeLiveUrl, viewOf } from '../src/poa/poaRoutes.js';
import type { PublicUser } from '../src/users/usersRepo.js';
import type { Role } from '../src/users/seats.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

/** A stand-in for POA behind its Open WebUI agent: one request at a time, with its questions and gates. */
class FakePoa implements PoaAgent {
  calls: { tool: ToolName; args: Record<string, string> }[] = [];
  n = 0;
  status = 'AWAITING_REQUESTER';
  team: Record<string, unknown>[] = [];
  gates: Record<string, unknown>[] = [];
  refuseNext: PoaRefused | undefined;
  hold: Promise<void> | undefined;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.status = 'AWAITING_REQUESTER';
    this.team = [{
      id: 'ASK-1', kind: 'scope', question: 'What should we build now?', multi: true, allow_text: true, blocking: true, answered: null,
      options: [{ id: 'R-001', label: 'Orders', detail: 'MUST', suggested: false }, { id: 'R-002', label: 'Invoices', detail: 'MUST', suggested: true }],
    }];
    // the Requester API's output-format question is open on every request; FlightDeck never shows it
    this.gates = [{ id: 'Q-deliverables', kind: 'deliverables', status: 'open', prompt: 'Which outputs?', options: ['spec', 'plan'], context: {} }];
  }

  planReady(): void {
    this.team = [];
    this.status = 'AWAITING_PLAN_APPROVAL';
    this.gates = [...this.gates, { id: 'Q-plan-v1', kind: 'plan_approval', status: 'open', prompt: 'Approve the plan', options: ['approve', 'reject'], context: { tasks: 3 } }];
  }

  async run(tool: ToolName, args: Readonly<Record<string, string>>): Promise<unknown> {
    this.calls.push({ tool, args: { ...args } });
    if (this.hold) await this.hold;
    if (this.refuseNext) {
      const e = this.refuseNext;
      this.refuseNext = undefined;
      throw e;
    }
    switch (tool) {
      case 'submit_request':
        this.n += 1;
        return { request_id: `RUN-TEST0${this.n}`, status: 'INTAKE_DONE', stage: 'Understanding your request', summary: 'POA is reading it.' };
      case 'request_overview':
        return {
          pipeline: { request_id: args.request_id, status: this.status, stage: 'Understanding your request', summary: `Now: ${this.status}`,
            open_problems: [], agents: { memory: { state: 'done', message: 'checked', task_key: '' } }, live_url: '', poa_ai_cost_usd: 0.12 },
          request: { request_id: args.request_id, status: this.status, error: null, needs_you: true },
          decisions: this.gates, team_questions: this.team,
        };
      case 'answer_question':
        this.team = this.team.map((q) => (q.id === args.question_id ? { ...q, answered: { by: args.for_person } } : q));
        return { accepted: true, question_id: args.question_id, status: this.status };
      case 'decide':
        this.gates = this.gates.map((q) => (q.id === args.question_id ? { ...q, status: 'answered' } : q));
        if (args.decision === 'approve') this.status = 'HANDED_OFF';
        return { accepted: true, question_id: args.question_id, outcome: args.decision === 'approve' ? 'plan approved; agents start' : 're-planning' };
      case 'cancel_request':
        this.status = 'CANCELLED';
        return { request_id: args.request_id, status: 'CANCELLED', error: null };     // POA's view has its own empty error field
    }
  }
}

const SEATS: { username: string; role: Role }[] = [
  { username: 'asha', role: 'requester' }, { username: 'arun', role: 'requester' }, { username: 'rohan', role: 'product_owner' },
  { username: 'kabir', role: 'developer' }, { username: 'farah', role: 'tech_lead' }, { username: 'vikram', role: 'manager' },
  { username: 'imran', role: 'security' }, { username: 'neha', role: 'finance' }, { username: 'superadmin', role: 'super_admin' },
  { username: 'hari', role: 'head_of_tech' },
];
const PASSWORD = 'a-long-test-password-1';
const OMS = 'Build a secure, scalable Order Management System for internal operations: orders, inventory, payments.';

describe('requests to POA from FlightDeck', () => {
  let db: Db;
  let app: FastifyInstance;
  let poa: FakePoa;
  const token: Record<string, string> = {};

  // Accounts and sign-ins once (password hashing is slow); each test gets a fresh app, fake POA and empty records.
  beforeAll(async () => {
    db = await testDb();
    for (const s of SEATS) await addUser(db, { username: s.username, password: PASSWORD, role: s.role, displayName: s.username.toUpperCase() });
    const signIn = await testApp({ db });
    for (const s of SEATS) token[s.username] = await login(signIn, s.username, PASSWORD);
    await signIn.close();
  });
  beforeEach(async () => {
    await db.query('DELETE FROM poa_requests');
    await db.query('DELETE FROM audit_log');
    poa = new FakePoa();
    app = await testApp({ db, poa });
  });
  afterEach(async () => {
    await app.close();
  });
  afterAll(async () => {
    await db.close();
  });

  const raise = (who: string, title = '[FlightDeck test] OMS') =>
    call<{ request: { requestId: string } }>(app, 'POST', '/api/poa/requests', { token: token[who]!, body: { title, description: OMS } });

  it('needs a sign-in, and says when POA is not connected', async () => {
    expect((await call(app, 'GET', '/api/poa/requests')).status).toBe(401);
    const bare = await testApp({ db });
    const r = await call(bare, 'POST', '/api/poa/requests', { token: token.asha!, body: { title: 'OMS', description: OMS } });
    expect(r.status).toBe(503);
    expect(r.body.error?.code).toBe('poa_not_connected');
    await bare.close();
  });

  it('lets every seat with “Raise a request” ask POA in its own name, and no one else', async () => {
    const r = await raise('asha');
    expect(r.status).toBe(200);
    expect(r.body.data?.request.requestId).toBe('RUN-TEST01');
    expect(poa.calls[0]).toMatchObject({ tool: 'submit_request', args: { title: '[FlightDeck test] OMS', description: OMS, for_person: 'ASHA' } });
    const key = poa.calls[0]!.args.idempotency_key!;
    expect(key).toMatch(/^flightdeck-[0-9a-f]{40}$/);
    await raise('asha');
    expect(poa.calls[1]!.args.idempotency_key).toBe(key);                                     // a retry: same key, same request in POA
    await raise('asha', 'Another request');
    expect(poa.calls[2]!.args.idempotency_key).not.toBe(key);
    const refused = await raise('imran');
    expect(refused.status).toBe(403);
    expect(poa.calls).toHaveLength(3);
    const audit = await recentAudit(db);
    expect(audit.map((a) => [a.username, a.action, a.outcome])).toEqual(expect.arrayContaining([['asha', 'poa.raise', 'ok'], ['imran', 'poa.raise', 'refused']]));
  });

  it('tells the person to send again when POA is slow to start a request, promising no duplicate', async () => {
    poa.refuseNext = undefined;
    const slow = { run: async () => { throw new (await import('../src/radar/upstream.js')).UpstreamError('openwebui', 'POA’s agent in Open WebUI took too long.'); } };
    const slowApp = await testApp({ db, poa: slow });
    const r = await call(slowApp, 'POST', '/api/poa/requests', { token: token.asha!, body: { title: 'OMS', description: OMS } });
    expect(r.status).toBe(504);
    expect(r.body.error?.message).toContain('not a second one');
    await slowApp.close();
  });

  it('checks the request before asking POA: name, description and ids', async () => {
    const short = await call(app, 'POST', '/api/poa/requests', { token: token.asha!, body: { title: 'x', description: OMS } });
    expect(short.status).toBe(400);
    const thin = await call(app, 'POST', '/api/poa/requests', { token: token.asha!, body: { title: 'OMS', description: 'build it' } });
    expect(thin.status).toBe(400);
    expect((await call(app, 'GET', '/api/poa/requests/not-a-run', { token: token.asha! })).status).toBe(400);
    expect(poa.calls).toHaveLength(0);
  });

  it('shows people their own requests; people who see every request see all; others get “no such request”', async () => {
    await raise('asha');
    await raise('arun', 'Arun’s request');
    const own = await call<{ requests: { requestId: string }[] }>(app, 'GET', '/api/poa/requests', { token: token.asha! });
    expect(own.body.data?.requests.map((r) => r.requestId)).toEqual(['RUN-TEST01']);
    const po = await call<{ requests: unknown[] }>(app, 'GET', '/api/poa/requests', { token: token.rohan! });
    expect(po.body.data?.requests).toHaveLength(2);
    const peek = await call(app, 'GET', '/api/poa/requests/RUN-TEST01', { token: token.arun! });
    expect(peek.status).toBe(404);
    expect((await call(app, 'GET', '/api/poa/requests/RUN-NOPE99', { token: token.superadmin! })).status).toBe(404);
  });

  it('shows the overview with what this person may answer, and keeps the last status for the list', async () => {
    await raise('asha');
    const v = await call<{ view: { status: string; questions: { id: string; canAnswer: boolean; who: string }[]; costUsd: number } }>(
      app, 'GET', '/api/poa/requests/RUN-TEST01', { token: token.asha! });
    expect(v.status).toBe(200);
    expect(v.body.data?.view.questions).toEqual([expect.objectContaining({ id: 'ASK-1', canAnswer: true, who: 'The person who asked, or a product owner' })]);
    expect(v.body.data?.view.costUsd).toBe(0.12);
    const dev = await call<{ view: { questions: { canAnswer: boolean }[] } }>(app, 'GET', '/api/poa/requests/RUN-TEST01', { token: token.kabir! });
    expect(dev.body.data?.view.questions[0]?.canAnswer).toBe(false);
    const list = await call<{ requests: { status: string; needsPeople: boolean }[] }>(app, 'GET', '/api/poa/requests', { token: token.asha! });
    expect(list.body.data?.requests[0]).toMatchObject({ status: 'AWAITING_REQUESTER', needsPeople: true });
    const reads = poa.calls.filter((c) => c.tool === 'request_overview').length;
    await call(app, 'GET', '/api/poa/requests/RUN-TEST01', { token: token.asha! });
    expect(poa.calls.filter((c) => c.tool === 'request_overview').length).toBe(reads);         // served from the short cache
    await call(app, 'GET', '/api/poa/requests/RUN-TEST01?fresh=1', { token: token.asha! });
    expect(poa.calls.filter((c) => c.tool === 'request_overview').length).toBe(reads + 1);
  });

  it('lets the asker or a product owner answer what to build, not a developer, and only with real options', async () => {
    await raise('asha');
    const dev = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.kabir!, body: { questionId: 'ASK-1', choices: ['R-001'] } });
    expect(dev.status).toBe(403);
    expect(dev.body.error?.message).toContain('The person who asked, or a product owner');
    const bad = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.asha!, body: { questionId: 'ASK-1', choices: ['R-999'] } });
    expect(bad.status).toBe(400);
    const empty = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.asha!, body: { questionId: 'ASK-1', choices: [] } });
    expect(empty.status).toBe(400);
    const ok = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.asha!, body: { questionId: 'ASK-1', choices: ['R-001', 'R-002'] } });
    expect(ok.status).toBe(200);
    expect(poa.calls.at(-1)).toEqual({ tool: 'answer_question', args: { request_id: 'RUN-TEST01', question_id: 'ASK-1', choices: 'R-001,R-002', text: '', for_person: 'ASHA' } });
    const again = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.rohan!, body: { questionId: 'ASK-1', choices: ['R-001'] } });
    expect(again.status).toBe(409);                                                             // already answered: stale
  });

  it('lets only H2 approvers approve or reject the plan; a rejection needs words; the decision is POA’s option', async () => {
    await raise('asha');
    poa.planReady();
    const asker = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.asha!, body: { questionId: 'Q-plan-v1', decision: 'approve' } });
    expect(asker.status).toBe(403);
    const mgr = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.vikram!, body: { questionId: 'Q-plan-v1', decision: 'approve' } });
    expect(mgr.status).toBe(403);
    const silent = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.farah!, body: { questionId: 'Q-plan-v1', decision: 'reject' } });
    expect(silent.status).toBe(400);
    const odd = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.farah!, body: { questionId: 'Q-plan-v1', decision: 'maybe' } });
    expect(odd.status).toBe(400);
    const wrongWay = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.farah!, body: { questionId: 'Q-plan-v1', choices: ['approve'] } });
    expect(wrongWay.status).toBe(400);
    expect(poa.calls.some((c) => c.tool === 'decide')).toBe(false);
    const ok = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.rohan!, body: { questionId: 'Q-plan-v1', decision: 'approve', note: 'Fine for the pilot' } });
    expect(ok.status).toBe(200);
    expect(poa.calls.at(-1)?.args).toMatchObject({ question_id: 'Q-plan-v1', decision: 'approve', note: 'Fine for the pilot', for_person: 'ROHAN' });
    const v = await call<{ view: { status: string } }>(app, 'GET', '/api/poa/requests/RUN-TEST01', { token: token.asha! });
    expect(v.body.data?.view.status).toBe('HANDED_OFF');                                         // the write cleared the cache
  });

  it('keeps unknown kinds of question for the super admin, and the architecture for the tech lead and the Head of Technology', async () => {
    await raise('asha');
    poa.team = [{ id: 'ASK-7', kind: 'something_new', question: '?', multi: false, allow_text: true, options: [{ id: 'yes', label: 'Yes' }], answered: null },
      { id: 'ASK-8', kind: 'arch_approval', question: 'Approve the architecture?', multi: false, allow_text: true, options: [{ id: 'approve', label: 'Approve' }], answered: null }];
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.rohan!, body: { questionId: 'ASK-7', choices: ['yes'] } })).status).toBe(403);
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.superadmin!, body: { questionId: 'ASK-7', choices: ['yes'] } })).status).toBe(200);
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.rohan!, body: { questionId: 'ASK-8', choices: ['approve'] } })).status).toBe(403);
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.vikram!, body: { questionId: 'ASK-8', choices: ['approve'] } })).status).toBe(403);   // a manager: no
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.hari!, body: { questionId: 'ASK-8', choices: ['approve'] } })).status).toBe(200);     // Head of Technology
  });

  it('lets only the tech lead, the Head of Technology or the super admin approve the architecture, as the Architecture screen', () => {
    const seat = (role: PublicUser['role'], id = 50): PublicUser => ({ id, username: role, displayName: role, role, personaId: null, superAdmin: role === 'super_admin' } as PublicUser);
    const who = (['requester', 'product_owner', 'developer', 'tech_lead', 'qa', 'manager', 'head_of_tech', 'finance', 'admin', 'security', 'cloud', 'super_admin'] as const)
      .filter((r) => canDecide(seat(r), 'arch_approval', 1));
    expect(who).toEqual(['tech_lead', 'head_of_tech', 'super_admin']);
  });

  it('never lets the person who asked approve their own request (the super admin excepted)', async () => {
    const seat = (role: PublicUser['role'], id: number): PublicUser => ({ id, username: role, displayName: role, role, personaId: null, superAdmin: role === 'super_admin' } as PublicUser);
    for (const kind of ['plan_approval', 'arch_approval', 'jira_confirm', 'design_review']) {
      for (const role of ['product_owner', 'tech_lead', 'head_of_tech'] as const) expect(canDecide(seat(role, 7), kind, 7)).toBe(false);
      expect(canDecide(seat('super_admin', 7), kind, 7)).toBe(true);
    }
    expect(canDecide(seat('requester', 7), 'scope', 7)).toBe(true);              // questions about the request stay the asker's
    // through the API: a product owner raises, then may not approve the plan; a tech lead may
    await raise('rohan');
    poa.planReady();
    const approve = (who: string) => call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token[who]!, body: { questionId: 'Q-plan-v1', decision: 'approve' } });
    const own = await approve('rohan');
    expect(own.status).toBe(403);
    expect(own.body.error?.message).toMatch(/not the person who asked/);
    expect((await approve('farah')).status).toBe(200);
  });

  it('removes personal details from everything sent to POA: name, description, answers, notes and reasons', async () => {
    const pii = 'Call me on 9876543210 or asha.menon@example.com, PAN ABCDE1234F, Aadhaar 1234 5678 9012';
    await call(app, 'POST', '/api/poa/requests', { token: token.asha!, body: { title: 'Card for asha.menon@example.com', description: `Line one.\n${pii}` } });
    const sent = poa.calls.find((c) => c.tool === 'submit_request')!.args;
    expect(sent.title).toBe('Card for [email removed]');
    expect(sent.description).toContain('Line one.\n');                                        // line breaks kept
    for (const v of [sent.title, sent.description]) expect(v).not.toMatch(/9876543210|asha\.menon@|ABCDE1234F|1234 5678 9012/);
    await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.asha!, body: { questionId: 'ASK-1', choices: [], text: pii } });
    expect(poa.calls.find((c) => c.tool === 'answer_question')!.args.text).not.toMatch(/9876543210|@example/);
    poa.planReady();
    await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.farah!, body: { questionId: 'Q-plan-v1', decision: 'reject', note: pii } });
    expect(poa.calls.find((c) => c.tool === 'decide')!.args.note).not.toMatch(/9876543210|@example/);
    await call(app, 'POST', '/api/poa/requests/RUN-TEST01/cancel', { token: token.asha!, body: { reason: `Ask 9876543210` } });
    expect(poa.calls.find((c) => c.tool === 'cancel_request')!.args.reason).toBe('Ask [number removed]');
  });

  it('passes on a live address only when it is a plain https:// link', () => {
    expect(safeLiveUrl('https://oms.vercel.app/x?y=1')).toBe('https://oms.vercel.app/x?y=1');
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'http://oms.example', 'data:text/html,hi', ' https://x.example', 'https://user:pw@x.example', 'https://', 'vbscript:x'])
      expect(safeLiveUrl(bad)).toBe('');
    const record = { requestId: 'RUN-TEST01', title: 't', askedBy: 1, askedByName: 'A', status: '', stage: '', summary: '', needsPeople: false, createdAt: '', seenAt: '' };
    const user = { id: 1, username: 'a', displayName: 'A', role: 'requester', personaId: null, superAdmin: false } as PublicUser;
    expect(viewOf({ pipeline: { live_url: 'javascript:alert(document.cookie)' } }, record, user, '').liveUrl).toBe('');
    expect(viewOf({ pipeline: { live_url: 'https://oms.vercel.app' } }, record, user, '').liveUrl).toBe('https://oms.vercel.app/');
  });

  it('shows the Architecture agent’s questions as one round, for developers and tech leads, never its own page', async () => {
    await raise('asha');
    const ctx = (ref: string, order: number) => ({ round: 'r-1', question_ref: ref, readback: false, header: ref === 'B1' ? 'Style' : 'Data',
      text: `Question ${ref}?`, round_title: '', agent_message: order === 1 ? 'I read the brief.' : '', multi: false, order, ui: 'https://arch.test/x' });
    poa.team = [
      { id: 'ASK-2', kind: 'arch_question', question: 'Architecture question 1 of 2 [B1]', multi: false, allow_text: true, answered: null,
        options: [{ id: '1', label: 'Modular monolith (Recommended)', detail: 'one deployable', suggested: true }], context: ctx('B1', 1) },
      { id: 'ASK-3', kind: 'arch_question', question: 'Architecture question 2 of 2 [D1]', multi: false, allow_text: true, answered: null,
        options: [{ id: '1', label: 'Existing Postgres', detail: '', suggested: false }], context: ctx('D1', 2) }];
    const v = await call<{ view: { questions: { id: string; canAnswer: boolean; context: Record<string, unknown> }[] } }>(
      app, 'GET', '/api/poa/requests/RUN-TEST01?fresh=1', { token: token.kabir! });
    const qs = v.body.data?.view.questions ?? [];
    expect(qs.map((q) => [q.id, q.canAnswer, q.context.questionRef, q.context.round])).toEqual([['ASK-2', true, 'B1', 'r-1'], ['ASK-3', true, 'D1', 'r-1']]);
    expect(qs[0]?.context).toMatchObject({ header: 'Style', text: 'Question B1?', agentMessage: 'I read the brief.', readback: false });
    expect(JSON.stringify(qs)).not.toContain('arch.test');                                        // answered here, not on the agent's page
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.asha!, body: { questionId: 'ASK-2', choices: ['1'] } })).status).toBe(403);
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.kabir!, body: { questionId: 'ASK-2', choices: ['1'] } })).status).toBe(200);
  });

  it('passes POA’s refusal on in its words, and lets one change through at a time', async () => {
    await raise('asha');
    poa.refuseNext = new PoaRefused(422, 'POA answered 422: unknown option R-009');
    await call(app, 'GET', '/api/poa/requests/RUN-TEST01', { token: token.asha! });            // the refusal hits the read
    poa.refuseNext = undefined;
    let release!: () => void;
    poa.hold = new Promise((r) => (release = r));
    const first = call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.asha!, body: { questionId: 'ASK-1', choices: ['R-001'] } });
    await new Promise((r) => setTimeout(r, 20));
    const second = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/answer', { token: token.rohan!, body: { questionId: 'ASK-1', choices: ['R-002'] } });
    expect(second.status).toBe(409);
    release();
    poa.hold = undefined;
    expect((await first).status).toBe(200);
    poa.refuseNext = new PoaRefused(422, 'POA answered 422: a rejection needs feedback');
    poa.planReady();
    const r = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/decide', { token: token.rohan!, body: { questionId: 'Q-plan-v1', decision: 'approve' } });
    expect(r.status).toBe(422);
  });

  it('lets the asker or someone who can hold requests cancel, with a reason', async () => {
    await raise('asha');
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/cancel', { token: token.kabir!, body: { reason: 'not mine' } })).status).toBe(403);
    expect((await call(app, 'POST', '/api/poa/requests/RUN-TEST01/cancel', { token: token.asha!, body: { reason: '' } })).status).toBe(400);
    const ok = await call(app, 'POST', '/api/poa/requests/RUN-TEST01/cancel', { token: token.asha!, body: { reason: 'test over' } });
    expect(ok.status).toBe(200);
    expect(poa.calls.at(-1)).toEqual({ tool: 'cancel_request', args: { request_id: 'RUN-TEST01', reason: 'test over', for_person: 'ASHA' } });
    const list = await call<{ requests: { status: string }[] }>(app, 'GET', '/api/poa/requests', { token: token.asha! });
    expect(list.body.data?.requests[0]?.status).toBe('CANCELLED');
    // POA leaves the scope question open on the cancelled run: nothing is shown to answer, and there is nothing to cancel
    const after = await call<{ view: { status: string; questions: unknown[]; can: { cancel: boolean } } }>(app, 'GET', '/api/poa/requests/RUN-TEST01?fresh=1', { token: token.asha! });
    expect(after.body.data?.view).toMatchObject({ status: 'CANCELLED', questions: [], can: { cancel: false } });
  });

  it('tells each seat what it may do', async () => {
    const me = await call<{ connected: boolean; can: { raise: boolean; seeAll: boolean }; rules: Record<string, { you: boolean }> }>(
      app, 'GET', '/api/poa/me', { token: token.farah! });
    expect(me.body.data).toMatchObject({ connected: true, can: { raise: true, seeAll: true } });
    expect(me.body.data?.rules.plan_approval?.you).toBe(true);
    expect(me.body.data?.rules.design_review?.you).toBe(false);
  });

  it('copies the app’s permission names for every seat (keep in step with FlightDeck’s DEFAULT_PERMISSIONS)', () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(['admin', 'cloud', 'developer', 'finance', 'head_of_tech', 'manager', 'product_owner', 'qa', 'requester', 'security', 'tech_lead']);
    expect(ROLE_PERMISSIONS.security).not.toContain('request.create');
    expect(ROLE_PERMISSIONS.requester).not.toContain('gate.H2.business');
  });
});
