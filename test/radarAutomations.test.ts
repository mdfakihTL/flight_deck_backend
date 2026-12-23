import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import type { Db } from '../src/db/db.js';
import type { RadarAutomation } from '../src/radar/automationsRepo.js';
import type { RadarIdea } from '../src/radar/ideasRepo.js';
import type { OpenWebUIClient } from '../src/radar/openWebUI.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import type { RadarRun } from '../src/radar/runsRepo.js';
import { istDay } from '../src/radar/schedule.js';
import type { RadarSignal } from '../src/radar/signalsRepo.js';
import { addUser, call, login, testApp, testConfig, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';
const CRON = 'c'.repeat(40);
/** Automatic runs start only at 7:00 AM IST, so these servers think it is just past it today. */
const atSeven = () => Date.parse(`${istDay(Date.now())}T07:01:00+05:30`);

interface Listed {
  automations: RadarAutomation[];
  schedule: { configured: boolean; when: string };
}
interface Board {
  ideas: RadarIdea[];
  signals: RadarSignal[];
  runs: RadarRun[];
}

/** The Card Builder answers with whatever the test sets; other agents are not used here. */
function fakeOpenWebUI(seen: { prompts: string[] }, answer: { next: string }): OpenWebUIClient {
  return {
    listModels: async () => [],
    chat: async (model, prompt) => {
      seen.prompts.push(`${model}: ${prompt}`);
      return answer.next;
    },
  };
}

const memory: ProjectMemoryClient = {
  projects: ['alumni'],
  ask: async (_p, question, task) => ({ text: `Mentors area has no booking (asked: ${question.slice(0, 20)}, ${task}).`, verdict: 'partial', confidence: 'unconfirmed', current: true }),
  freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false,
};

const SIGNAL = { watch: 'M4', tone: 'opportunity', headline: 'State skill mission tender', means: 'A bid we could make.', sourceName: 'GeM', sourceUrl: 'https://gem.gov.in/t/1', publishedOn: '2026-12-15' };

describe('the live Radar’s card-building automations', () => {
  let db: Db;
  let app: FastifyInstance;
  let boss: string;
  let rajiv: string;
  const seen = { prompts: [] as string[] };
  const answer = { next: '{"cards":[]}' };
  const auto = async (id: string) => ((await call<Listed>(app, 'GET', '/api/radar/automations', { token: boss })).body.data as Listed).automations.find((a) => a.id === id) as RadarAutomation;
  const board = async () => (await call<Board>(app, 'GET', '/api/radar/board', { token: boss })).body.data as Board;

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'rajiv', password: PW, role: 'head_of_tech' });
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    app = await testApp({ db, config: testConfig({ radarCronToken: CRON }), openWebUI: fakeOpenWebUI(seen, answer), projectMemory: memory, now: atSeven });
    boss = await login(app, 'superadmin', PW);
    rajiv = await login(app, 'rajiv', PW);
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('is the super admin’s only, and starts untested and off', async () => {
    for (const [method, url] of [['GET', '/api/radar/automations'], ['POST', '/api/radar/automations/outside_cards/test'], ['POST', '/api/radar/automations/inside_cards/switch']] as const) {
      expect((await call(app, method, url, { token: rajiv, body: {} })).status, url).toBe(403);
    }
    const r = await call<Listed>(app, 'GET', '/api/radar/automations', { token: boss });
    expect(r.body.data?.schedule).toEqual({ configured: true, when: 'once a day at 7:00 AM IST' });
    expect(r.body.data?.automations.map((a) => [a.id, a.enabled, a.testedAt ?? null, a.realRunsToday])).toEqual([['news_signals', false, null, 0], ['outside_cards', false, null, 0], ['inside_cards', false, null, 0]]);
    expect((await call(app, 'POST', '/api/radar/automations/nope/test', { token: boss, body: {} })).status).toBe(400);
  });

  it('cannot switch on before a test; with no fresh signal a run says so, and a test still counts', async () => {
    expect((await call(app, 'POST', '/api/radar/automations/outside_cards/switch', { token: boss, body: { on: true } })).body.error?.code).toBe('not_tested');
    const run = await call(app, 'POST', '/api/radar/automations/outside_cards/run', { token: boss, body: {} });
    expect(run.body.error).toMatchObject({ code: 'nothing_to_do', message: expect.stringContaining('Add a signal first') });
    // A quiet test is still a test: kept as a run with a note, and it unlocks switching on.
    const empty = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/automations/outside_cards/test', { token: boss, body: {} });
    expect(empty.body.data?.run).toMatchObject({ status: 'ok', dry: true, result: { cards: [], note: expect.stringContaining('Add a signal first') } });
    expect((await auto('outside_cards')).testedAt).toBeDefined();
    await db.query("UPDATE radar_automations SET tested_at = NULL WHERE id = 'outside_cards'");
  });

  it('tests outside: says which cards it would build from the signal, and builds nothing', async () => {
    const s = await call<{ signal: RadarSignal }>(app, 'POST', '/api/radar/signals', { token: boss, body: SIGNAL });
    const sigId = s.body.data?.signal.id as string;
    answer.next = `Here you go:\n\`\`\`json\n{"cards":[{"title":"Skill mission bid kit","plain":"Answer state skill tenders in days.","kind":"bet","from":["${sigId}"]},{"title":"Made up","kind":"gap","from":["nope"]}]}\n\`\`\``;
    const t = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/automations/outside_cards/test', { token: boss, body: {} });
    expect(t.body.data?.run).toMatchObject({ job: 'build_outside', agent: 'flightdeck-card-builder', status: 'ok', dry: true, automation: 'outside_cards' });
    expect(t.body.data?.run.result).toEqual({ cards: [{ title: 'Skill mission bid kit', kind: 'bet' }], skipped: [{ title: 'Made up', reason: 'named no signal it comes from' }] });
    expect(seen.prompts.at(-1)).toContain(`TEST: nothing will be posted`);
    expect(seen.prompts.at(-1)).toContain(`Signal ${sigId} (M4, opportunity)`);
    expect((await board()).ideas).toEqual([]);
    expect((await auto('outside_cards')).testedAt).toBeDefined();
  });

  it('runs outside for real: makes spotted cards built by the agent, and links the signal', async () => {
    const r = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/automations/outside_cards/run', { token: boss, body: {} });
    const run = r.body.data?.run as RadarRun;
    expect(run).toMatchObject({ status: 'ok', by: 'superadmin' });
    expect(run.dry).toBeUndefined();
    const made = run.result?.cards[0];
    expect(made).toMatchObject({ id: expect.stringMatching(/^skill-mission-bid-kit-[0-9a-f]{4}$/), title: 'Skill mission bid kit', kind: 'bet' });
    const b = await board();
    expect(b.ideas).toHaveLength(1);
    expect(b.ideas[0]).toMatchObject({ id: made?.id, stage: 'spotted', scout: 'market', origin: 'agent', originRun: run.id, watches: ['M4'], otherSources: ['GeM'], sample: false });
    expect(b.signals[0]?.ideaId).toBe(made?.id);
    expect((await auto('outside_cards')).realRunsToday).toBe(1);
    // The signal now feeds a card, so there is nothing fresh left to build from.
    expect((await call(app, 'POST', '/api/radar/automations/outside_cards/run', { token: boss, body: {} })).body.error?.code).toBe('nothing_to_do');
  });

  it('runs inside from project memory, skips what is already on the Radar, and keeps a bad answer as a failed run', async () => {
    answer.next = '{"cards":[{"title":"Mentor booking","plain":"Let alumni book mentors.","kind":"gap"},{"title":"Skill mission bid kit","kind":"bet"}]}';
    expect((await call<{ run: RadarRun }>(app, 'POST', '/api/radar/automations/inside_cards/test', { token: boss, body: {} })).body.data?.run.status).toBe('ok');
    const r = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/automations/inside_cards/run', { token: boss, body: {} });
    expect(r.body.data?.run).toMatchObject({ job: 'build_inside', task: 'RADAR-inside-scan', memory: { used: true, verdict: 'partial' } });
    expect(r.body.data?.run.result?.skipped).toEqual([{ title: 'Skill mission bid kit', reason: 'already on the Radar' }]);
    expect(seen.prompts.at(-1)).toContain('<memory>\n[alumni] (unconfirmed: a lead to check, not a fact)');
    const mentor = (await board()).ideas.find((i) => i.title === 'Mentor booking');
    expect(mentor).toMatchObject({ scout: 'product', kind: 'gap', otherSources: ['Project memory: alumni'], origin: 'agent' });

    answer.next = 'I could not do JSON today.';
    const bad = await call<{ run: RadarRun }>(app, 'POST', '/api/radar/automations/inside_cards/run', { token: boss, body: {} });
    expect(bad.body.data?.run).toMatchObject({ status: 'error', error: 'The Card Builder did not answer in JSON.', reply: 'I could not do JSON today.' });
    expect((await auto('inside_cards')).realRunsToday).toBe(2);
    await call(app, 'POST', '/api/radar/automations/inside_cards/run', { token: boss, body: {} });
    const capped = await call(app, 'POST', '/api/radar/automations/inside_cards/run', { token: boss, body: {} });
    expect(capped.body.error).toMatchObject({ code: 'daily_cap', message: expect.stringContaining('3 runs today') });
  });

  it('switches on and off, and the scheduler runs only switched-on automations, once a day, with its own key', async () => {
    const on = await call<Listed>(app, 'POST', '/api/radar/automations/outside_cards/switch', { token: boss, body: { on: true } });
    expect(on.body.data?.automations.find((a) => a.id === 'outside_cards')?.enabled).toBe(true);
    expect((await call(app, 'POST', '/api/radar/automations/tick', {})).status).toBe(401);
    expect((await call(app, 'POST', '/api/radar/automations/tick', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await call(app, 'POST', '/api/radar/automations/tick', { token: boss })).status).toBe(401);
    // outside_cards already made a real run today: nothing is due.
    const tick = await call<{ started: string[]; enabled: string[] }>(app, 'POST', '/api/radar/automations/tick', { token: CRON });
    expect(tick.status).toBe(202);
    expect(tick.body.data).toEqual({ started: [], enabled: ['outside_cards'], nextRunAt: expect.any(String) });
    await call(app, 'POST', '/api/radar/automations/outside_cards/switch', { token: boss, body: { on: false } });
    expect((await auto('outside_cards')).enabled).toBe(false);
  });

  it('deletes a card with its runs and history, unlinks its signal, and keeps what it was in the audit log', async () => {
    const card = (await board()).ideas.find((i) => i.title === 'Skill mission bid kit') as RadarIdea;
    expect((await call(app, 'POST', `/api/radar/ideas/${card.id}/delete`, { token: rajiv, body: { version: card.version } })).status).toBe(403);
    expect((await call(app, 'POST', `/api/radar/ideas/${card.id}/delete`, { token: boss, body: { version: card.version + 1 } })).body.error?.code).toBe('stale');
    const d = await call(app, 'POST', `/api/radar/ideas/${card.id}/delete`, { token: boss, body: { version: card.version } });
    expect(d.body.data).toEqual({ deleted: card.id });
    const b = await board();
    expect(b.ideas.some((i) => i.id === card.id)).toBe(false);
    expect(b.signals[0]?.ideaId).toBeUndefined();
    // Read once: the unlinked signal is not fresh again, so the outside automation will not rebuild the card.
    expect(b.signals[0]?.builtFrom).toBe(true);
    const rejected = await db.query<{ title: string }>('SELECT title FROM radar_rejected_cards');
    expect(rejected.rows.map((r) => r.title)).toEqual(['Skill mission bid kit']);
    const left = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM radar_idea_events WHERE idea_id = $1', [card.id]);
    expect(left.rows[0]?.n).toBe(0);
    expect((await recentAudit(db, 5)).find((a) => a.action === 'radar.idea_deleted')?.detail).toMatchObject({ idea: card.id, title: 'Skill mission bid kit', origin: 'agent' });
    expect((await call(app, 'POST', `/api/radar/ideas/${card.id}/delete`, { token: boss, body: { version: 1 } })).status).toBe(404);
  });
});

describe('the scheduler on a fresh day', () => {
  it('runs a switched-on automation that has not run today, as “schedule”', async () => {
    const db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    const seen = { prompts: [] as string[] };
    const app = await testApp({ db, config: testConfig({ radarCronToken: CRON }), openWebUI: fakeOpenWebUI(seen, { next: '{"cards":[{"title":"Mentor booking","kind":"gap"}]}' }), projectMemory: memory, now: atSeven });
    const boss = await login(app, 'superadmin', PW);
    // Tested yesterday (as far as today's cap knows): mark it tested and on, with no run today.
    await db.query("UPDATE radar_automations SET tested_at = now() - interval '2 days', enabled = TRUE WHERE id = 'inside_cards'");
    const tick = await call<{ started: string[] }>(app, 'POST', '/api/radar/automations/tick', { token: CRON });
    expect(tick.body.data?.started).toEqual(['inside_cards']);
    await app.radarAutomations.idle();
    const b = (await call<Board>(app, 'GET', '/api/radar/board', { token: boss })).body.data as Board;
    expect(b.ideas.map((i) => [i.title, i.origin])).toEqual([['Mentor booking', 'agent']]);
    expect(b.runs[0]).toMatchObject({ job: 'build_inside', status: 'ok', automation: 'inside_cards' });
    expect(b.runs[0]?.by).toBeUndefined();
    expect((await recentAudit(db, 3)).find((a) => a.action === 'radar.automation_run')).toMatchObject({ username: 'schedule', outcome: 'ok' });
    const again = await call<{ started: string[] }>(app, 'POST', '/api/radar/automations/tick', { token: CRON });
    expect(again.body.data?.started).toEqual([]);
    await app.close();
    await db.close();
  });

  it('is refused when no scheduler key is set', async () => {
    const db = await testDb();
    const app = await testApp({ db });
    expect((await call(app, 'POST', '/api/radar/automations/tick', { token: CRON })).body.error?.code).toBe('not_configured');
    await app.close();
    await db.close();
  });
});
