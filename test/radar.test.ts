import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import type { Db } from '../src/db/db.js';
import type { Freshness, MemoryAnswer } from '../src/radar/memoryRules.js';
import type { OpenWebUIClient } from '../src/radar/openWebUI.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import { RADAR_AGENT_IDS } from '../src/radar/spec.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';

interface Seen {
  chats: { model: string; prompt: string }[];
  asks: { project: string; question: string; task: string }[];
}

function fakeOpenWebUI(seen: Seen, models: string[] = ['gpt-4.1', ...RADAR_AGENT_IDS.slice(0, 3)]): OpenWebUIClient {
  return {
    listModels: async () => models,
    chat: async (model, prompt) => {
      seen.chats.push({ model, prompt });
      if (prompt.includes('FAIL')) throw new UpstreamError('openwebui', 'Open WebUI took too long to answer.');
      return `Reply from ${model}.`;
    },
  };
}

function fakeMemory(seen: Seen, answers: Record<string, MemoryAnswer | Error>, gate?: Promise<void>): ProjectMemoryClient {
  return {
    projects: Object.keys(answers),
    ask: async (project, question, task) => {
      seen.asks.push({ project, question, task });
      await gate;
      const a = answers[project];
      if (a instanceof Error) throw a;
      if (!a) throw new Error('no such project');
      return a;
    },
    freshness: async (project): Promise<Freshness> => {
      const a = answers[project];
      if (a instanceof Error) throw a;
      return { current: true, commit: `c-${project}` };
    },
    lookUp: async () => '',
    knows: async () => false,
  };
}

const IDEA = { title: 'Employer desk', plain: 'Employers post internships. Call 9876543210 or a@b.co' };

describe('the Radar API', () => {
  let db: Db;
  let app: FastifyInstance;
  let seen: Seen;
  let boss: string;
  let dev: string;

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'kabir', password: PW, role: 'developer' });
    await addUser(db, { username: 'rajiv', password: PW, role: 'head_of_tech' });
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    seen = { chats: [], asks: [] };
    app = await testApp({
      db,
      openWebUI: fakeOpenWebUI(seen),
      projectMemory: fakeMemory(seen, {
        alumni: { text: 'Jobs area and jobs table exist.', verdict: 'partial', confidence: 'unconfirmed', commit: 'wt-1', current: true },
        trainers_portal_android: { text: 'App screens only.', verdict: 'missing', confidence: 'checked', commit: 'c-2', current: true },
      }),
    });
    boss = await login(app, 'superadmin', PW);
    dev = await login(app, 'kabir', PW);
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('is closed to everyone but the super admin, even the Head of Technology', async () => {
    const head = await login(app, 'rajiv', PW);
    for (const token of [dev, head]) {
      expect((await call(app, 'GET', '/api/radar/agents', { token })).status).toBe(403);
      expect((await call(app, 'POST', '/api/radar/agents/ask', { token, body: { agent: RADAR_AGENT_IDS[0], prompt: 'hi' } })).status).toBe(403);
      expect((await call(app, 'POST', '/api/radar/memory/ask', { token, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } })).status).toBe(403);
      expect((await call(app, 'GET', '/api/radar/memory/status', { token })).status).toBe(403);
    }
    expect((await call(app, 'GET', '/api/radar/agents')).status).toBe(401);
  });

  it('lists which Radar agents Open WebUI has, and nothing else it holds', async () => {
    const r = await call<{ ready: string[]; missing: string[] }>(app, 'GET', '/api/radar/agents', { token: boss });
    expect(r.status).toBe(200);
    expect(r.body.data?.ready).toEqual(RADAR_AGENT_IDS.slice(0, 3));
    expect(r.body.data?.missing).toEqual(RADAR_AGENT_IDS.slice(3));
    expect(JSON.stringify(r.body)).not.toContain('gpt-4.1');
  });

  it('hands one job to one agent and passes back only its reply, logged without the prompt', async () => {
    const r = await call<{ text: string }>(app, 'POST', '/api/radar/agents/ask', { token: boss, body: { agent: 'flightdeck-market-scout', prompt: 'TEST: read these signals' } });
    expect(r).toEqual({ status: 200, body: { success: true, data: { text: 'Reply from flightdeck-market-scout.' } } });
    expect(seen.chats.at(-1)).toEqual({ model: 'flightdeck-market-scout', prompt: 'TEST: read these signals' });
    const entry = (await recentAudit(db, 1))[0];
    expect(entry).toMatchObject({ action: 'radar.agent_ask', outcome: 'ok', username: 'superadmin' });
    expect(JSON.stringify(entry)).not.toContain('read these signals');
  });

  it('calls only the Radar agents, with one sensible question', async () => {
    const bad = [
      { agent: 'gpt-4.1', prompt: 'hi' },
      { agent: 'flightdeck-market-scout', prompt: '' },
      { agent: 'flightdeck-market-scout', prompt: 'x'.repeat(8_001) },
      { agent: 'flightdeck-market-scout' },
    ];
    for (const body of bad) expect((await call(app, 'POST', '/api/radar/agents/ask', { token: boss, body })).status).toBe(400);
  });

  it('says plainly when Open WebUI fails', async () => {
    const r = await call(app, 'POST', '/api/radar/agents/ask', { token: boss, body: { agent: 'flightdeck-win-loss', prompt: 'FAIL please' } });
    expect(r.status).toBe(502);
    expect(r.body.error).toEqual({ code: 'openwebui_failed', message: 'Open WebUI took too long to answer.' });
    expect((await recentAudit(db, 1))[0]).toMatchObject({ action: 'radar.agent_ask', outcome: 'error' });
  });

  it('asks every project the agent’s fixed question about the cards, with no personal data, and combines the answers', async () => {
    const r = await call<Record<string, unknown>>(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA], task: 'RADAR-employer-desk' } });
    expect(r.status).toBe(200);
    const asks = seen.asks.slice(-2);
    expect(asks.map((a) => a.project).sort()).toEqual(['alumni', 'trainers_portal_android']);
    for (const a of asks) {
      expect(a.task).toBe('RADAR-employer-desk');
      expect(a.question).toMatch(/^A Radar idea to size\./);
      expect(a.question).toContain('- Employer desk: Employers post internships.');
      expect(a.question).not.toContain('9876543210');
      expect(a.question).not.toContain('a@b.co');
    }
    expect(r.body.data).toMatchObject({ verdict: 'partial', confidence: 'unconfirmed', current: true, failed: [] });
    expect(r.body.data?.text).toContain('[alumni] (unconfirmed: a lead to check, not a fact)');
    expect(r.body.data?.text).toContain('[trainers_portal_android]\nApp screens only.');
  });

  it('tags the call with the agent when no story key is sent', async () => {
    await call(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-proposal', ideas: [{ title: 'AEDP kit' }] } });
    expect(seen.asks.at(-1)?.task).toBe('RADAR-proposal');
  });

  it('lets only memory agents ask it, about one to three short cards, with a story key of the right shape', async () => {
    const bad = [
      { agent: 'flightdeck-market-scout', ideas: [IDEA] },
      { agent: 'flightdeck-fit-size', ideas: [] },
      { agent: 'flightdeck-fit-size', ideas: [IDEA, IDEA, IDEA, IDEA] },
      { agent: 'flightdeck-fit-size', ideas: [{ title: 'x'.repeat(121), plain: '' }] },
      { agent: 'flightdeck-fit-size', ideas: [IDEA], task: 'DROP TABLE users' },
    ];
    for (const body of bad) expect((await call(app, 'POST', '/api/radar/memory/ask', { token: boss, body })).status).toBe(400);
  });

  it('says how fresh each project’s memory is', async () => {
    const r = await call<{ projects: unknown[] }>(app, 'GET', '/api/radar/memory/status', { token: boss });
    expect(r.body.data?.projects).toEqual([
      { project: 'alumni', ok: true, current: true, commit: 'c-alumni' },
      { project: 'trainers_portal_android', ok: true, current: true, commit: 'c-trainers_portal_android' },
    ]);
  });
});

describe('the Radar API when outside services are missing or failing', () => {
  let db: Db;
  let boss: string;
  const PW2 = 'kQm7-xP4r-Zt9w-Hb2n';

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW2, role: 'super_admin' });
  });
  afterAll(async () => {
    await db.close();
  });

  it('says 503 not_configured when Open WebUI or project memory is not set up', async () => {
    const app = await testApp({ db });
    boss = await login(app, 'superadmin', PW2);
    const agents = await call(app, 'GET', '/api/radar/agents', { token: boss });
    expect(agents.status).toBe(503);
    expect(agents.body.error?.code).toBe('not_configured');
    expect((await call(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } })).status).toBe(503);
    expect((await call(app, 'GET', '/api/radar/memory/status', { token: boss })).status).toBe(503);
    await app.close();
  });

  it('keeps the answers that came, lists the projects that failed, and fails only when none answered', async () => {
    const seen: Seen = { chats: [], asks: [] };
    const app = await testApp({
      db,
      projectMemory: fakeMemory(seen, {
        alumni: { text: 'Jobs exist.', verdict: 'exists', confidence: 'checked', current: false },
        broken: new UpstreamError('project_memory', 'Project memory has no project called broken.', 404),
      }),
    });
    boss = await login(app, 'superadmin', PW2);
    const r = await call<Record<string, unknown>>(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ verdict: 'exists', confidence: 'checked', current: false, failed: [{ project: 'broken', reason: 'Project memory has no project called broken.' }] });
    const status = await call<{ projects: unknown[] }>(app, 'GET', '/api/radar/memory/status', { token: boss });
    expect(status.body.data?.projects).toEqual([
      { project: 'alumni', ok: true, current: true, commit: 'c-alumni' },
      { project: 'broken', ok: false, reason: 'Project memory has no project called broken.' },
    ]);
    await app.close();

    const none = await testApp({ db, projectMemory: fakeMemory(seen, { alumni: new UpstreamError('project_memory', 'Project memory took too long to answer.') }) });
    boss = await login(none, 'superadmin', PW2);
    const failed = await call(none, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } });
    expect(failed.status).toBe(502);
    expect(failed.body.error?.message).toBe('Project memory took too long to answer.');
    await none.close();
  });

  it('lets one agent have one question out at a time', async () => {
    const seen: Seen = { chats: [], asks: [] };
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const app = await testApp({ db, projectMemory: fakeMemory(seen, { alumni: { text: 'ok', verdict: 'exists', confidence: 'checked' } }, gate) });
    boss = await login(app, 'superadmin', PW2);
    const first = call(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } });
    await new Promise((r) => setTimeout(r, 50));
    const second = await call(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } });
    expect(second.status).toBe(429);
    expect(second.body.error?.code).toBe('busy');
    const other = call(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-proposal', ideas: [IDEA] } });
    open();
    expect((await first).status).toBe(200);
    expect((await other).status).toBe(200);
    expect((await call(app, 'POST', '/api/radar/memory/ask', { token: boss, body: { agent: 'flightdeck-fit-size', ideas: [IDEA] } })).status).toBe(200);
    await app.close();
  });
});
