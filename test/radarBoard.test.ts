import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import type { Db } from '../src/db/db.js';
import type { RadarIdea, RadarIdeaEvent } from '../src/radar/ideasRepo.js';
import type { MemoryAnswer } from '../src/radar/memoryRules.js';
import type { OpenWebUIClient } from '../src/radar/openWebUI.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import type { RadarRun } from '../src/radar/runsRepo.js';
import type { RadarSignal } from '../src/radar/signalsRepo.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { MIGRATIONS_DIR } from '../src/db/migrate.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

/**
 * A migrated database is empty (004 removes 003's starter rows). These tests reuse those starter
 * rows as their fixture: the same SQL, loaded again after the migrations.
 */
async function radarDb(): Promise<Db> {
  const db = await testDb();
  await db.exec(await readFile(`${MIGRATIONS_DIR}/003_radar_starter.sql`, 'utf8'));
  return db;
}

const PW = 'kQm7-xP4r-Zt9w-Hb2n';

interface Seen {
  chats: { model: string; prompt: string }[];
  asks: { project: string; question: string; task: string }[];
}

interface Board {
  ideas: RadarIdea[];
  signals: RadarSignal[];
  runs: RadarRun[];
}

const fakeOpenWebUI = (seen: Seen): OpenWebUIClient => ({
  listModels: async () => [],
  chat: async (model, prompt) => {
    seen.chats.push({ model, prompt });
    if (prompt.includes('Broken card')) throw new UpstreamError('openwebui', 'Open WebUI took too long to answer.');
    return `Reply from ${model}.`;
  },
});

function fakeMemory(seen: Seen, answers: Record<string, MemoryAnswer | Error>, gate?: { wait: Promise<void> }): ProjectMemoryClient {
  return {
    projects: Object.keys(answers),
    ask: async (project, question, task) => {
      seen.asks.push({ project, question, task });
      await gate?.wait;
      const a = answers[project];
      if (!a || a instanceof Error) throw a ?? new Error('no such project');
      return a;
    },
    freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false,
  };
}

describe('the live Radar board', () => {
  let db: Db;
  let app: FastifyInstance;
  let seen: Seen;
  let boss: string;
  let rajiv: string;

  const board = async () => (await call<Board>(app, 'GET', '/api/radar/board', { token: boss })).body.data as Board;
  const cardOf = async (id: string) => (await board()).ideas.find((i) => i.id === id) as RadarIdea;

  beforeAll(async () => {
    db = await radarDb();
    await addUser(db, { username: 'rajiv', password: PW, role: 'head_of_tech' });
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    seen = { chats: [], asks: [] };
    app = await testApp({
      db,
      openWebUI: fakeOpenWebUI(seen),
      projectMemory: fakeMemory(seen, {
        alumni: { text: 'Jobs area and jobs table exist.', verdict: 'partial', confidence: 'unconfirmed', commit: 'wt-1', current: true },
        trainers_portal_android: new Error('Project memory took too long to answer.'),
      }),
    });
    boss = await login(app, 'superadmin', PW);
    rajiv = await login(app, 'rajiv', PW);
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('is closed to everyone but the super admin', async () => {
    for (const [method, url] of [
      ['GET', '/api/radar/board'],
      ['POST', '/api/radar/ideas'],
      ['POST', '/api/radar/ideas/employer-desk/move'],
      ['POST', '/api/radar/ideas/employer-desk/run'],
      ['POST', '/api/radar/scan'],
      ['POST', '/api/radar/signals'],
      ['GET', '/api/radar/ideas/employer-desk/history'],
    ] as const) {
      expect((await call(app, method, url, { token: rajiv, body: {} })).status, url).toBe(403);
      expect((await call(app, method, url, { body: {} })).status, url).toBe(401);
    }
  });

  it('loads the fixture cards (marked as samples) and outside signals', async () => {
    const b = await board();
    expect(b.ideas.length).toBe(20);
    expect(b.ideas.every((i) => i.sample && i.version === 1)).toBe(true);
    expect(b.signals.length).toBe(12);
    expect(b.signals.every((s) => s.sourceUrl.startsWith('https://'))).toBe(true);
    expect((b.signals[0]?.publishedAt ?? '') >= (b.signals[1]?.publishedAt ?? '')).toBe(true);
    expect(b.runs).toEqual([]);
    const pwdu = b.ideas.find((i) => i.id === 'pwdu-kit');
    expect(pwdu).toMatchObject({ kind: 'bet', watches: ['M8'], windowCloses: expect.stringMatching(/^2027-03-31T18:30/) });
  });

  it('adds a spotted card, cleans what was typed, and keeps its history', async () => {
    const r = await call<{ idea: RadarIdea }>(app, 'POST', '/api/radar/ideas', {
      token: boss,
      body: { title: 'Alumni mentors\n for employers', plain: 'Mail mentor@tle.in or call 9876543210', kind: 'gap', scout: 'inside', watches: ['M5', 'M5'], otherSources: ['Alumni app'], windowCloses: '2027-02-01' },
    });
    expect(r.status).toBe(201);
    const idea = r.body.data?.idea as RadarIdea;
    expect(idea).toMatchObject({ title: 'Alumni mentors for employers', stage: 'spotted', sample: false, watches: ['M5'], version: 1 });
    expect(idea.id).toMatch(/^alumni-mentors-for-employers-[0-9a-f]{4}$/);
    expect(idea.plain).toBe('Mail [email removed] or call [number removed]');
    expect(idea.windowCloses).toBe('2027-01-31T18:30:00.000Z');
    const h = await call<{ events: RadarIdeaEvent[] }>(app, 'GET', `/api/radar/ideas/${idea.id}/history`, { token: boss });
    expect(h.body.data?.events.map((e) => [e.action, e.toStage, e.by])).toEqual([['created', 'spotted', 'superadmin']]);
    expect((await call(app, 'POST', '/api/radar/ideas', { token: boss, body: { title: '', kind: 'gap', scout: 'inside' } })).status).toBe(400);
    expect((await call(app, 'POST', '/api/radar/ideas', { token: boss, body: { title: 'x', kind: 'gap', scout: 'inside', watches: ['M0'] } })).body.error?.message).toContain('M1–M9');
  });

  it('scores a card: no longer a sample, spotted becomes scored, and the old numbers are kept in its history', async () => {
    const before = await cardOf('programs-from-chat');
    expect(before.stage).toBe('spotted');
    const score = { extraEnrolmentsPerMonth: 6, hoursSavedPerMonth: 10, confidence: 'estimated', risk: 'low', buildPeopleDays: 5, runCostPerYear: 20_000, weeksToProof: 4 };
    const r = await call<{ idea: RadarIdea }>(app, 'POST', '/api/radar/ideas/programs-from-chat/score', { token: boss, body: { ...score, version: before.version } });
    expect(r.status).toBe(200);
    expect(r.body.data?.idea).toMatchObject({ ...score, stage: 'scored', sample: false, version: 2 });
    const h = await call<{ events: RadarIdeaEvent[] }>(app, 'GET', '/api/radar/ideas/programs-from-chat/history', { token: boss });
    expect(h.body.data?.events[0]).toMatchObject({ action: 'scored', fromStage: 'spotted', toStage: 'scored', detail: { wasSample: true, before: { extraEnrolmentsPerMonth: 10 } } });
    const bad = await call(app, 'POST', '/api/radar/ideas/programs-from-chat/score', { token: boss, body: { ...score, weeksToProof: 0.5, version: 2 } });
    expect(bad.status).toBe(400);
  });

  it('refuses a change made from a stale page, and moves only along the loop', async () => {
    const stale = await call(app, 'POST', '/api/radar/ideas/programs-from-chat/move', { token: boss, body: { to: 'board_pick', version: 1 } });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('stale');
    const skip = await call(app, 'POST', '/api/radar/ideas/programs-from-chat/move', { token: boss, body: { to: 'testing', version: 2 } });
    expect(skip.body.error).toMatchObject({ code: 'not_allowed', message: expect.stringContaining('can’t go from scored') });
    const outside = await cardOf('pw-plan-b');
    const waits = await call(app, 'POST', '/api/radar/ideas/pw-plan-b/move', { token: boss, body: { to: 'board_pick', version: outside.version } });
    expect(waits.body.error?.message).toContain('PhysicsWallah');
    const pick = await call<{ idea: RadarIdea }>(app, 'POST', '/api/radar/ideas/programs-from-chat/move', { token: boss, body: { to: 'board_pick', version: 2 } });
    expect(pick.body.data?.idea).toMatchObject({ stage: 'board_pick', version: 3 });
    expect((await call(app, 'POST', '/api/radar/ideas/nope-nope/move', { token: boss, body: { to: 'killed', version: 1 } })).status).toBe(404);
  });

  it('parks and brings back a scored card only', async () => {
    const c = await cardOf('apply-followup');
    const parked = await call<{ idea: RadarIdea }>(app, 'POST', '/api/radar/ideas/apply-followup/park', { token: boss, body: { parked: true, version: c.version } });
    expect(parked.body.data?.idea).toMatchObject({ parked: true, version: c.version + 1 });
    const back = await call<{ idea: RadarIdea }>(app, 'POST', '/api/radar/ideas/apply-followup/park', { token: boss, body: { parked: false, version: c.version + 1 } });
    expect(back.body.data?.idea.parked).toBe(false);
    const building = await cardOf('hindi-disha');
    const no = await call(app, 'POST', '/api/radar/ideas/hindi-disha/park', { token: boss, body: { parked: true, version: building.version } });
    expect(no.body.error?.message).toContain('Only a scored card');
  });

  it('adds an outside signal with an https link only', async () => {
    const body = { watch: 'M4', tone: 'opportunity', headline: 'State skill mission tender', means: 'A bid we could make.', sourceName: 'GeM', sourceUrl: 'https://gem.gov.in/t/1', publishedOn: '2026-12-15', ideaId: 'tender-desk' };
    const r = await call<{ signal: RadarSignal }>(app, 'POST', '/api/radar/signals', { token: boss, body });
    expect(r.status).toBe(201);
    expect(r.body.data?.signal).toMatchObject({ watch: 'M4', ideaId: 'tender-desk', onLabel: '15 Dec 2026', publishedAt: '2026-12-14T18:30:00.000Z' });
    for (const sourceUrl of ['http://gem.gov.in', 'javascript:alert(1)', 'https://user:pw@gem.gov.in', 'HTTPS://gem.gov.in', 'https:/gem.gov.in']) {
      expect((await call(app, 'POST', '/api/radar/signals', { token: boss, body: { ...body, sourceUrl } })).status, sourceUrl).toBe(400);
    }
    expect((await call(app, 'POST', '/api/radar/signals', { token: boss, body: { ...body, ideaId: 'no-such-card' } })).status).toBe(400);
    expect((await call(app, 'POST', '/api/radar/signals', { token: boss, body: { ...body, publishedOn: '2026-02-31' } })).status).toBe(400);
  });

  it('sizes a card with Fit & Size after asking project memory, and keeps the whole run', async () => {
    seen.chats.length = 0;
    seen.asks.length = 0;
    const r = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/ideas/employer-desk/run', { token: boss, body: { job: 'size' } });
    expect(r.status).toBe(200);
    const run = r.body.data?.run as RadarRun;
    expect(run).toMatchObject({ ideaId: 'employer-desk', job: 'size', agent: 'flightdeck-fit-size', status: 'ok', reply: 'Reply from flightdeck-fit-size.', task: 'RADAR-employer-desk', by: 'superadmin' });
    expect(run.memory).toMatchObject({ used: true, verdict: 'partial', confidence: 'unconfirmed', failed: [{ project: 'trainers_portal_android' }] });
    expect(seen.asks.map((a) => [a.project, a.task])).toEqual([['alumni', 'RADAR-employer-desk'], ['trainers_portal_android', 'RADAR-employer-desk']]);
    expect(seen.asks[0]?.question).toContain('- Same-day employer desk: Answer an employer the same day');
    expect(seen.chats[0]?.model).toBe('flightdeck-fit-size');
    expect(seen.chats[0]?.prompt).toContain('<memory>\n[alumni] (unconfirmed: a lead to check, not a fact)');
    expect(run.prompt).toBe(seen.chats[0]?.prompt);
    const b = await board();
    expect(b.runs[0]).toMatchObject({ id: run.id, job: 'size' });
    expect(b.runs[0]?.prompt).toBeUndefined();
    const h = await call<{ runs: RadarRun[] }>(app, 'GET', '/api/radar/ideas/employer-desk/history', { token: boss });
    expect(h.body.data?.runs[0]?.prompt).toContain('REAL RUN.');
  });

  it('checks project memory on its own, and drafts with Proposal only where it fits', async () => {
    seen.chats.length = 0;
    const m = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/ideas/hindi-disha/run', { token: boss, body: { job: 'memory' } });
    expect(m.body.data?.run).toMatchObject({ job: 'memory', agent: null, status: 'ok', memory: { used: true, text: expect.stringContaining('Jobs area') } });
    expect(seen.chats).toEqual([]);
    const p = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/ideas/programs-from-chat/run', { token: boss, body: { job: 'propose' } });
    expect(p.body.data?.run).toMatchObject({ agent: 'flightdeck-proposal', status: 'ok' });
    expect(seen.chats[0]?.prompt).toContain('Job now: outline a proposal');
    const no = await call(app, 'POST', '/api/radar/ideas/programs-from-chat/run', { token: boss, body: { job: 'size' } });
    expect(no.body.error).toMatchObject({ code: 'not_allowed', message: expect.stringContaining('Can’t size') });
    expect((await call(app, 'POST', '/api/radar/ideas/employer-desk/run', { token: boss, body: { job: 'build' } })).status).toBe(400);
  });

  it('writes a lesson from the card’s history, and keeps a failed run with its reason', async () => {
    seen.chats.length = 0;
    const c = await cardOf('hindi-disha');
    await call(app, 'POST', '/api/radar/ideas/hindi-disha/move', { token: boss, body: { to: 'testing', version: c.version } });
    const l = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/ideas/hindi-disha/run', { token: boss, body: { job: 'lesson' } });
    expect(l.body.data?.run).toMatchObject({ agent: 'flightdeck-win-loss', status: 'ok' });
    expect(seen.chats[0]?.prompt).toMatch(/History: \d{4}-\d{2}-\d{2}: created[\s\S]*History: \d{4}-\d{2}-\d{2}: moved from building to in a 30-day test/);
    expect(l.body.data?.run.memory).toBeUndefined();

    const added = await call<{ idea: RadarIdea }>(app, 'POST', '/api/radar/ideas', { token: boss, body: { title: 'Broken card', kind: 'leak', scout: 'product' } });
    const f = await call<{ run: RadarRun }>(app, 'POST', `/api/radar/ideas/${added.body.data?.idea.id}/run`, { token: boss, body: { job: 'size' } });
    expect(f.status).toBe(200);
    expect(f.body.data?.run).toMatchObject({ status: 'error', error: 'Open WebUI took too long to answer.', memory: { used: true } });
    const audit = await recentAudit(db, 20);
    expect(audit.find((a) => a.action === 'radar.run' && a.outcome === 'error')?.detail).toMatchObject({ job: 'size', reason: 'Open WebUI took too long to answer.' });
  });

  it('runs the Market Scout over open signals', async () => {
    seen.chats.length = 0;
    const s = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/scan', { token: boss, body: {} });
    expect(s.body.data?.run).toMatchObject({ ideaId: null, job: 'scan', agent: 'flightdeck-market-scout', status: 'ok' });
    expect(seen.chats[0]?.prompt).toContain('Signal (M4, opportunity): State skill mission tender');
    expect(seen.chats[0]?.prompt).not.toContain('SIDH');
  });
});

describe('the live Radar without its outside services', () => {
  it('starts empty on a fresh database: no starter cards or signals', async () => {
    const db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    const app = await testApp({ db });
    const boss = await login(app, 'superadmin', PW);
    expect((await call<Board>(app, 'GET', '/api/radar/board', { token: boss })).body.data).toEqual({ ideas: [], signals: [], runs: [] });
    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM radar_idea_events');
    expect(rows[0]?.n).toBe(0);
    await app.close();
    await db.close();
  });

  it('still shows the board, and says what is not set up', async () => {
    const db = await radarDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    const app = await testApp({ db });
    const boss = await login(app, 'superadmin', PW);
    expect((await call(app, 'GET', '/api/radar/board', { token: boss })).status).toBe(200);
    const size = await call(app, 'POST', '/api/radar/ideas/employer-desk/run', { token: boss, body: { job: 'size' } });
    expect(size.body.error).toMatchObject({ code: 'not_configured', message: expect.stringContaining('Open WebUI') });
    const mem = await call(app, 'POST', '/api/radar/ideas/employer-desk/run', { token: boss, body: { job: 'memory' } });
    expect(mem.body.error?.message).toContain('Project memory');
    expect((await call(app, 'POST', '/api/radar/scan', { token: boss, body: {} })).status).toBe(503);
    await app.close();
    await db.close();
  });

  it('runs the agent from the card alone when project memory does not answer, and lets one run out per card and three in all', async () => {
    const db = await radarDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    const seen: Seen = { chats: [], asks: [] };
    let open: () => void = () => undefined;
    const gate = { wait: new Promise<void>((r) => { open = r; }) };
    const app = await testApp({ db, openWebUI: fakeOpenWebUI(seen), projectMemory: fakeMemory(seen, { alumni: new Error('Project memory’s AI service had a problem.') }, gate) });
    const boss = await login(app, 'superadmin', PW);
    const first = call<{ run: RadarRun }>(app, 'POST', '/api/radar/ideas/employer-desk/run', { token: boss, body: { job: 'size' } });
    await new Promise((r) => setTimeout(r, 50));
    const second = await call(app, 'POST', '/api/radar/ideas/employer-desk/run', { token: boss, body: { job: 'size' } });
    expect(second.status).toBe(429);
    const others = ['apply-followup', 'content-qa'].map((id) => call(app, 'POST', `/api/radar/ideas/${id}/run`, { token: boss, body: { job: 'size' } }));
    await new Promise((r) => setTimeout(r, 50));
    const fourth = await call(app, 'POST', '/api/radar/ideas/notify-intakes/run', { token: boss, body: { job: 'size' } });
    expect(fourth.body.error).toMatchObject({ code: 'busy', message: expect.stringContaining('3 agent runs are already out') });
    open();
    await Promise.all(others);
    const r = await first;
    expect(r.body.data?.run).toMatchObject({ status: 'ok', memory: { used: false, reason: 'Project memory’s AI service had a problem.' } });
    expect(seen.chats[0]?.prompt).not.toContain('<memory>');
    await app.close();
    await db.close();
  });
});
