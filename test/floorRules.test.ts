import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import { findPublicUserBySeat } from '../src/users/usersRepo.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { fakeChat } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';
import { call, pgliteDb } from './helpers.js';

let k: Kit;
afterEach(async () => {
  await k?.app.close();
});
const last = (r: { messages: { text: string }[] }): string => r.messages.at(-1)?.text ?? '';

describe('walls', () => {
  it('keep hidden tests, prompts and code from seats that may not see them', async () => {
    k = await floorKit();
    const r = await k.to('h4');
    const body = async (who: 'kabir' | 'ishita' | 'rohan' | 'farah', kind: string) => {
      const a = (await k.see(who, r.id)).artifacts.find((x) => x.kind === kind);
      return { preview: a?.preview, status: (await call(k.app, 'GET', `/api/floor/requests/${r.id}/documents/${a?.id}`, { token: k.tokens[who] })).status };
    };
    for (const who of ['kabir', 'farah', 'rohan'] as const) expect(await body(who, 'hidden_tests')).toEqual({ preview: 'Behind a wall for your role.', status: 403 });
    expect((await body('ishita', 'hidden_tests')).status).toBe(200);
    expect((await body('ishita', 'agent_prompts')).status).toBe(403);
    expect((await body('kabir', 'agent_prompts')).status).toBe(200);
    expect((await body('rohan', 'code_diff')).status).toBe(403);
    // Nothing that anybody can read holds a hidden test.
    const { rows } = await k.db.query<{ kind: string; body: string }>("SELECT kind, body FROM delivery_documents WHERE kind <> 'hidden_tests'");
    expect(rows.filter((d) => d.body.includes('hidden case of a paid fee'))).toEqual([]);
    expect(k.chat.asked('code').concat(k.chat.asked('readback'), k.chat.asked('pack')).some((p) => p.includes('hidden case of a paid fee'))).toBe(false);
  });

  it('let nobody approve their own work, and write the try down', async () => {
    k = await floorKit();
    const r = await k.to('h4');
    const own = await k.tryGate('kabir', r.id, 'Approve and merge');
    expect(own).toMatchObject({ status: 403, body: { error: { code: 'own_work' } } });
    expect(last(await k.see('rohan', r.id))).toContain('Blocked by the wall');
    expect((await k.floor('sam')).audit[0]).toMatchObject({ actor: 'kabir', result: 'blocked', target: r.id });
  });

  it('show a requester their own requests and nobody else’s', async () => {
    k = await floorKit();
    const mine = await k.raise('asha');
    const other = await k.raise('rohan');
    expect((await k.floor('asha')).requests.map((x) => x.id)).toEqual([mine.id]);
    expect((await call(k.app, 'GET', `/api/floor/requests/${other.id}`, { token: k.tokens.asha })).status).toBe(404);
    expect((await k.floor('asha')).audit).toEqual([]);
    await k.ok('asha', mine.id, 'pick', { ids: mine.candidates?.map((c) => c.id) });
    expect((await k.floor('asha')).auditCounts).toMatchObject({ total: 1, decisions: 1, blocked: 0 });
  });

  it('take each gate from the right people only', async () => {
    k = await floorKit();
    let r = await k.to('h0');
    expect((await k.act('rohan', r.id, 'pick', { ids: [r.candidates?.[0]?.id] })).status).toBe(403);
    r = await k.ok('asha', r.id, 'pick', { ids: [r.candidates?.[0]?.id] });
    for (const who of ['asha', 'kabir', 'vikram'] as const) expect((await k.tryGate(who, r.id, 'Open it')).status).toBeGreaterThanOrEqual(403);
    r = await k.gate('rohan', r.id, 'Open it');
    expect((await k.tryGate('kabir', r.id, 'Approve')).status).toBe(403);
    await k.gate('rohan', r.id, 'Approve');
    expect((await k.tryGate('rohan', r.id, 'Approve')).status).toBe(409);
    // A page from before the gate opened again decides nothing.
    expect((await k.act('farah', r.id, 'gate', { choice: 'Approve', gate: 'H2', since: r.stepStartedAt - 60_000 })).status).toBe(409);
  });

  it('let whoever asked accept it, also when that is a product owner', async () => {
    k = await floorKit();
    let r = await k.raise('rohan');
    r = await k.ok('rohan', r.id, 'pick', { ids: [r.candidates?.[0]?.id] });
    await k.gate('rohan', r.id, 'Open it');
    await k.gate('rohan', r.id, 'Approve');
    await k.gate('farah', r.id, 'Approve');
    await k.ok('kabir', r.id, 'build');
    await k.ok('kabir', r.id, 'confirm');
    await k.gate('farah', r.id, 'Approve and merge');
    expect((await k.tryGate('asha', r.id, 'Accept')).status).toBe(404);
    await k.gate('rohan', r.id, 'Accept');
    expect((await k.gate('ishita', r.id, 'Accept')).stepId).toBe('h6');
  });

  it('let only the super admin sit in another seat, and say so in the log', async () => {
    k = await floorKit();
    const r = await k.to('h1');
    const g = { choice: 'Open it', gate: 'H1', since: r.stepStartedAt };
    // The header does nothing for anybody else.
    expect((await k.act('kabir', r.id, 'gate', g, 'rohan')).status).toBe(403);
    expect((await k.act('superadmin', r.id, 'gate', g, 'kabir')).status).toBe(403);
    expect((await k.act('superadmin', r.id, 'gate', g, 'nobody')).status).toBe(400);
    const done = await k.act('superadmin', r.id, 'gate', g, 'rohan');
    expect(done.status).toBe(200);
    expect((await k.floor('sam')).audit.find((a) => a.action === 'H1 · Open it')).toMatchObject({ actor: 'rohan', detail: expect.stringContaining('super admin') });
  });
});

describe('two names on a gate are two people', () => {
  it('also for the super admin without a seat', async () => {
    k = await floorKit();
    const r = await k.to('h2');
    const g = { choice: 'Approve', gate: 'H2', since: r.stepStartedAt };
    expect((await k.act('superadmin', r.id, 'gate', g)).status).toBe(200);
    expect((await k.act('superadmin', r.id, 'gate', g)).status).toBe(409);
    await k.gate('farah', r.id, 'Approve');
    await k.act('superadmin', r.id, 'build');
    await k.act('superadmin', r.id, 'confirm');
    const built = await k.see('rohan', r.id);
    expect(built.stepId).toBe('h4');
    expect((await k.act('superadmin', r.id, 'gate', { choice: 'Approve and merge', gate: 'H4', since: built.stepStartedAt })).status).toBe(403);
  });
});

describe('taking a decision back', () => {
  it('offers a bug no gate it never had', async () => {
    k = await floorKit({}, fakeChat({ sort: { kind: 'bug', title: 'Wrong total', needs: ['The total is wrong'], answer: '', answered: false } }));
    const r = await k.raise();
    expect(r.stepId).toBe('h3');
    expect((await k.see('farah', r.id)).live.takeBack).toBeNull();
  });

  it('files new needs again when what was asked changes after the pick', async () => {
    k = await floorKit({}, fakeChat({ sort: (_p: string, n: number) => ({ kind: 'change', title: 'Two', needs: n === 1 ? ['Need one', 'Need two'] : ['Need three', 'Need four'], answer: '', answered: false }) }));
    let r = await k.raise();
    r = await k.ok('asha', r.id, 'pick', { ids: r.candidates?.map((c) => c.id) });
    const rohan = await findPublicUserBySeat(k.db, 'rohan');
    await k.app.delivery.changeSource(r.id, { user: rohan, name: 'Rohan', via: 'flightdeck' }, { title: 'Other', source: 'Need three and need four' });
    await k.app.delivery.settle();
    r = await k.see('rohan', r.id);
    await k.ok('asha', r.id, 'pick', { ids: r.candidates?.map((c) => c.id) });
    expect((await k.floor('rohan')).requests.map((x) => x.title).sort()).toEqual(['Need four', 'Need three', 'Need two']);
  });

  it('brings the gate back, and what came after no longer counts', async () => {
    k = await floorKit();
    let r = await k.to('h3');
    expect((await k.see('kabir', r.id)).live.takeBack).toBeNull();
    expect((await k.see('farah', r.id)).live.takeBack).toEqual({ gate: 'H2', stage: 'h2' });
    r = await k.ok('farah', r.id, 'back', { stage: 'h2', note: 'I meant to ask for changes' });
    expect(r).toMatchObject({ stepId: 'h2', approvals: [] });
    expect(r.artifacts.some((a) => a.kind === 'branch')).toBe(false);
    expect(r.artifacts.some((a) => a.kind === 'spec')).toBe(true);
    // One signature is taken back by the one who gave it.
    await k.gate('rohan', r.id, 'Approve');
    expect((await k.act('farah', r.id, 'back', { stage: 'h2' })).status).toBe(403);
    expect((await k.ok('rohan', r.id, 'back', { stage: 'h2' })).approvals).toEqual([]);
  });

  it('is over once a change is merged', async () => {
    k = await floorKit();
    const r = await k.to('h5');
    expect((await k.see('farah', r.id)).live.takeBack).toBeNull();
    expect((await k.act('farah', r.id, 'back', { stage: 'h4' })).status).toBe(403);
  });
});

describe('when something is in the way', () => {
  it('tries three times, stops, says why, and goes on when a person resumes it', async () => {
    k = await floorKit({}, fakeChat({ research: () => { throw new UpstreamError('openwebui', 'Open WebUI could not be reached.'); } }));
    let r = await k.raise();
    r = await k.ok('asha', r.id, 'pick', { ids: [r.candidates?.[0]?.id] });
    expect(r).toMatchObject({ stepId: 'research', stepState: 'hold', holdReason: 'Stopped after 3 tries: Open WebUI could not be reached.' });
    const { research } = await import('./deliveryFakes.js');
    k.chat.set('research', research);
    expect((await k.act('kabir', r.id, 'hold', { on: false })).status).toBe(403);
    expect((await k.ok('rohan', r.id, 'hold', { on: false })).stepId).toBe('h1');
  });

  it('sends an answer back that does not pass the checks', async () => {
    const { brd } = await import('./deliveryFakes.js');
    k = await floorKit({}, fakeChat({ brd: (_p: string, n: number) => (n === 1 ? brd({ requirements: [{ id: 'R1', text: 'x', quote: 'words nobody wrote here', priority: 'must', acceptance: ['Given a When b Then c'], exists: 'new', evidence: '' }] }) : brd()) }));
    expect((await k.to('h2')).stepId).toBe('h2');
    expect(k.chat.asked('brd')[1]).toContain('its quote is not in the request');
  });

  it('holds, resumes, and switches the agents off for one request', async () => {
    k = await floorKit();
    let r = await k.to('h1');
    r = await k.ok('rohan', r.id, 'hold', { on: true, reason: 'Waiting for the budget' });
    expect(r).toMatchObject({ stepState: 'hold', holdReason: 'Held by Rohan: Waiting for the budget' });
    expect((await k.tryGate('rohan', r.id, 'Open it')).status).toBe(409);
    await k.ok('rohan', r.id, 'hold', { on: false });
    await k.ok('kabir', r.id, 'agents', { on: false });
    r = await k.gate('rohan', r.id, 'Open it');
    expect(r).toMatchObject({ stepId: 'spec', pipelineOn: false });
    expect(k.chat.asked('brd')).toHaveLength(0);
    expect((await k.ok('kabir', r.id, 'agents', { on: true })).stepId).toBe('h2');
  });

  it('pauses an agent for everybody, and stops at a budget until there is more', async () => {
    k = await floorKit();
    const set = async (who: 'sam' | 'neha' | 'kabir', body: object): Promise<number> => {
      const s = (await call(k.app, 'POST', '/api/floor/settings', { token: k.tokens[who], body })).status;
      await k.app.delivery.settle();
      return s;
    };
    expect(await set('kabir', { what: 'agent_paused', agent: 'specs', paused: true })).toBe(403);
    expect(await set('sam', { what: 'agent_paused', agent: 'specs', paused: true })).toBe(200);
    let r = await k.to('h2');
    expect(r).toMatchObject({ stepId: 'spec', stepState: 'working' });
    expect((await k.floor('rohan')).agents.find((a) => a.id === 'specs')?.status).toBe('paused');
    expect(await set('sam', { what: 'agent_paused', agent: 'specs', paused: false })).toBe(200);
    r = await k.see('rohan', r.id);
    expect(r.stepId).toBe('h2');
    expect(await set('neha', { what: 'request_cap', dept: 'ops', cap: 1 })).toBe(200);
    await k.db.query('UPDATE delivery_runs SET cost = 5');
    await k.gate('rohan', r.id, 'Approve');
    r = await k.gate('farah', r.id, 'Approve');
    expect(r).toMatchObject({ stepId: 'branch', stepState: 'hold', holdReason: expect.stringContaining('cap of ₹1') });
    expect(await set('neha', { what: 'request_cap', dept: 'ops', cap: 5_000 })).toBe(200);
    expect((await k.see('rohan', r.id)).stepId).toBe('h3');
  });

  it('raises one request for a double click, and masks personal details before anything is kept', async () => {
    k = await floorKit();
    const body = { text: 'Please call 98765 43210 about the export of the lead list to Excel.', key: 'same-form-1' };
    const [a, b] = [await k.raise('asha', body), await k.raise('asha', body)];
    expect(a.id).toBe(b.id);
    expect(a.piiRedacted).toBe(1);
    expect(JSON.stringify(k.chat.prompts)).not.toContain('43210');
    expect((await k.floor('sam')).audit.find((x) => x.control === 'E1')?.target).toBe(a.id);
  });

  it('runs /agent test only on a site that is set up', async () => {
    k = await floorKit();
    const r = await k.to('h5');
    expect((await k.act('ishita', r.id, 'test', { scope: 'smoke' })).body.error?.message).toContain('No test site is connected');
    expect((await k.act('asha', r.id, 'test', { scope: 'smoke' })).status).toBe(403);
  });
});

it('moves requests of the earlier flow over without losing any', async () => {
  const db = pgliteDb(await PGlite.create());
  const dir = 'migrations';
  const older = readdirSync(dir).filter((f) => f.endsWith('.sql') && f < '016').sort();
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  for (const f of older) {
    await db.exec(readFileSync(`${dir}/${f}`, 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
  }
  await db.exec(`INSERT INTO delivery_requests (title, source_text, origin, asked_by_name, stage) VALUES ('Done one', 'words', 'flightdeck', 'Asha', 'done'), ('Open one', 'words', 'flightdeck', 'Asha', 'build'), ('Stopped one', 'words', 'flightdeck', 'Asha', 'cancelled');
    INSERT INTO delivery_documents (request_id, kind, version, title, format, body, status) VALUES ('REQ-1002', 'test_plan', 1, 'Tests', 'markdown', 'hidden', 'draft'), ('REQ-1001', 'architecture', 1, 'A', 'markdown', 'a', 'approved');
    INSERT INTO delivery_events (request_id, kind, actor_type, actor_name, text) VALUES ('REQ-1002', 'raised', 'person', 'Asha', 'Raised it');`);
  await migrate(db);
  const rows = (await db.query<{ title: string; stage: string; on_hold: boolean }>('SELECT title, stage, on_hold FROM delivery_requests ORDER BY id')).rows;
  expect(rows).toEqual([{ title: 'Done one', stage: 'closed', on_hold: false }, { title: 'Open one', stage: 'intake', on_hold: true }, { title: 'Stopped one', stage: 'not_taken', on_hold: false }]);
  expect((await db.query<{ kind: string }>('SELECT kind FROM delivery_documents ORDER BY kind')).rows.map((d) => d.kind)).toEqual(['hidden_tests', 'spec']);
  k = await floorKit({ db });
  // Nothing starts by itself; a person resumes it, and it begins again from Intake.
  await k.app.delivery.resumeWaiting();
  await k.app.delivery.settle();
  expect(k.chat.prompts).toHaveLength(0);
  expect((await k.see('rohan', 'REQ-1002')).messages[0]).toMatchObject({ from: 'Asha', text: 'Raised it' });
  expect((await k.ok('rohan', 'REQ-1002', 'hold', { on: false })).stepId).toBe('h0');
});
