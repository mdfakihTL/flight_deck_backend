import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/db.js';
import type { OpenWebUIClient } from '../src/radar/openWebUI.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import { startDailyScheduler, visitor, type SchedulerDeps } from '../src/radar/dailyScheduler.js';
import { inRunWindow, istDay, nextRunAt } from '../src/radar/schedule.js';
import { addUser, call, login, testApp, testConfig, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';
const CRON = 'c'.repeat(40);
const MIN = 60_000;
const HOUR = 60 * MIN;
/** An IST wall-clock moment. */
const ist = (day: string, time: string): number => Date.parse(`${day}T${time}+05:30`);

describe('the 7:00 AM IST rule', () => {
  it('is open from 7:00:00 for five minutes and shut at every other time', () => {
    const open = ['07:00:00', '07:00:01', '07:04:59'];
    const shut = ['00:00:00', '06:59:59.999', '07:05:00', '12:21:00', '13:22:00', '19:00:00', '23:59:59'];
    for (const t of open) expect(inRunWindow(ist('2026-12-23', t)), t).toBe(true);
    for (const t of shut) expect(inRunWindow(ist('2026-12-23', t)), t).toBe(false);
  });

  it('knows the next 7:00 AM and the IST day, across UTC midnight and a year end', () => {
    expect(nextRunAt(ist('2026-12-23', '06:59:59'))).toBe(ist('2026-12-23', '07:00:00'));
    expect(nextRunAt(ist('2026-12-23', '07:00:00'))).toBe(ist('2026-12-24', '07:00:00'));
    expect(nextRunAt(ist('2026-12-31', '23:30:00'))).toBe(ist('2027-01-01', '07:00:00'));
    expect(istDay(ist('2026-12-23', '00:10:00'))).toBe('2026-12-23');
    expect(istDay(ist('2026-12-23', '23:50:00'))).toBe('2026-12-23');
  });
});

describe('the server’s own timer', () => {
  const quiet = { info: () => undefined, warn: () => undefined };
  const setup = (over: Partial<SchedulerDeps> = {}) => {
    const ran: string[] = [];
    const pings: number[] = [];
    const s = startDailyScheduler({
      runDue: async () => void ran.push(new Date(Date.now()).toISOString()),
      anyEnabled: async () => true,
      keepAwake: async () => void pings.push(Date.now()),
      log: quiet,
      ...over,
    });
    return { s, ran, pings };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it('fires at exactly 7:00:00 and never before or after the window', async () => {
    vi.setSystemTime(ist('2026-12-22', '22:47:13'));
    const { s, ran } = setup();
    await vi.advanceTimersByTimeAsync(ist('2026-12-23', '06:59:59.999') - Date.now());
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ran).toEqual([new Date(ist('2026-12-23', '07:00:00')).toISOString()]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const inWindow = ran.length;
    expect(ran.every((t) => inRunWindow(Date.parse(t)))).toBe(true);
    await vi.advanceTimersByTimeAsync(ist('2026-12-24', '06:59:59.999') - Date.now());
    expect(ran).toHaveLength(inWindow);
    // And the next morning, on the dot again.
    await vi.advanceTimersByTimeAsync(1);
    expect(ran.slice(inWindow)).toEqual([new Date(ist('2026-12-24', '07:00:00')).toISOString()]);
    s.stop();
  });

  it('keeps the server awake in the 8 hours before 7:00 only, often enough for a 15-minute sleep rule', async () => {
    vi.setSystemTime(ist('2026-12-22', '12:00:00'));
    const { s, pings } = setup();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(pings[0]).toBeGreaterThanOrEqual(ist('2026-12-22', '23:00:00'));
    expect(pings[0]).toBeLessThanOrEqual(ist('2026-12-22', '23:10:00'));
    expect(pings.at(-1)).toBeLessThan(ist('2026-12-23', '07:00:00'));
    const gaps = [...pings.slice(1), ist('2026-12-23', '07:00:00')].map((p, i) => p - (pings[i] as number));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(10 * MIN);
    s.stop();
  });

  it('lets the server sleep when nothing is switched on, and notices a switch-on in the night', async () => {
    vi.setSystemTime(ist('2026-12-22', '23:30:00'));
    let on = false;
    const { s, pings } = setup({ anyEnabled: async () => on });
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(pings).toEqual([]);
    on = true;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(pings).toHaveLength(1);
    s.stop();
  });

  it('tries a failed visit again in a minute, and a database that stops answering does not end the night’s visits', async () => {
    vi.setSystemTime(ist('2026-12-22', '23:30:00'));
    let looks = 0;
    let fail = true;
    const good: number[] = [];
    const { s } = setup({
      anyEnabled: async () => {
        looks += 1;
        if (looks > 1) throw new Error('database down');
        return true;
      },
      keepAwake: async () => {
        if (fail) throw new Error('timed out');
        good.push(Date.now());
      },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    fail = false;
    await vi.advanceTimersByTimeAsync(4 * HOUR);
    expect(good[0]).toBe(ist('2026-12-22', '23:31:00'));
    expect(looks).toBeGreaterThan(1);
    expect(Math.max(...good.slice(1).map((p, i) => p - (good[i] as number)))).toBeLessThanOrEqual(10 * MIN);
    s.stop();
  });

  it('is not held past 7:00 by a check that never answers', async () => {
    vi.setSystemTime(ist('2026-12-23', '06:55:00'));
    const { s, ran } = setup({ anyEnabled: () => new Promise<boolean>(() => undefined) });
    await vi.advanceTimersByTimeAsync(5 * MIN + 1_000);
    expect(ran).toHaveLength(1);
    expect(Date.parse(ran[0] as string) - ist('2026-12-23', '07:00:00')).toBeLessThan(100);
    s.stop();
  });

  it('survives a failure at 7:00 and tries again within the window; stop() ends it', async () => {
    vi.setSystemTime(ist('2026-12-23', '06:59:00'));
    const warned: unknown[] = [];
    let calls = 0;
    const { s } = setup({
      runDue: async () => {
        calls += 1;
        if (calls === 1) throw new Error('database asleep');
      },
      log: { info: () => undefined, warn: (o: unknown) => void warned.push(o) },
    });
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(warned).toHaveLength(1);
    s.stop();
    const before = calls;
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(calls).toBe(before);
  });
});

describe('scheduled runs, end to end', () => {
  let db: Db;
  let app: FastifyInstance;
  let clock = 0;
  let asked = 0;
  // Real rows are stamped with the database's own clock, so the pretend mornings are today's and later.
  const today = istDay(Date.now());
  const tomorrow = istDay(Date.now() + 24 * HOUR);
  const openWebUI: OpenWebUIClient = { listModels: async () => [], chat: async () => ((asked += 1), '{"cards":[]}') };
  const projectMemory: ProjectMemoryClient = { projects: ['alumni'], ask: async () => ({ text: 'No booking.', verdict: 'partial', confidence: 'unconfirmed', current: true }), freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false };
  const tick = async () => (await call<{ started: string[]; enabled: string[]; nextRunAt: string }>(app, 'POST', '/api/radar/automations/tick', { token: CRON })).body.data;
  const set = (on: boolean) => db.query("UPDATE radar_automations SET tested_at = now(), enabled = $1 WHERE id = 'inside_cards'", [on]);

  beforeAll(async () => {
    db = await testDb();
    app = await testApp({ db, config: testConfig({ radarCronToken: CRON }), openWebUI, projectMemory, now: () => clock });
  });
  beforeEach(async () => {
    asked = 0;
    await db.query('DELETE FROM radar_runs');
    await db.query('UPDATE radar_automations SET enabled = FALSE, schedule_day = NULL');
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('runs nothing at any other time, even switched on: a late call only hears when the next run is', async () => {
    await set(true);
    for (const t of ['00:30:00', '06:59:59', '07:05:00', '12:21:00', '13:22:00', '22:00:00']) {
      clock = ist(today, t);
      expect(await app.radarAutomations.runDue(), t).toEqual([]);
    }
    clock = ist(today, '13:22:00');
    expect(await tick()).toEqual({ started: [], enabled: ['inside_cards'], nextRunAt: new Date(ist(tomorrow, '07:00:00')).toISOString() });
    await app.radarAutomations.idle();
    expect(asked).toBe(0);
  });

  it('runs nothing at 7:00 when it is not switched on, nor when switched on just after 7:00 that day', async () => {
    clock = ist(today, '07:00:00');
    await app.radarAutomations.runDue();
    await set(true);
    clock = ist(today, '07:02:00');
    await app.radarAutomations.runDue();
    await app.radarAutomations.idle();
    expect(asked).toBe(0);
    expect(await app.radarAutomations.anyEnabled()).toBe(true);
  });

  it('runs once at 7:00 when switched on, however many timers and calls arrive, and again the next day', async () => {
    await set(true);
    clock = ist(today, '07:00:00');
    const starts = await Promise.all([app.radarAutomations.runDue(), tick().then((t) => t?.started), app.radarAutomations.runDue()]);
    expect(starts.flat()).toEqual(['inside_cards']);
    clock = ist(today, '07:03:00');
    expect(await app.radarAutomations.runDue()).toEqual([]);
    await app.radarAutomations.idle();
    expect(asked).toBe(1);
    await db.query('DELETE FROM radar_runs');
    clock = ist(tomorrow, '07:00:00');
    expect((await tick())?.started).toEqual(['inside_cards']);
    await app.radarAutomations.idle();
    expect(asked).toBe(2);
  });
});

describe('a pause while the morning’s runs are going', () => {
  it('stops the ones that have not started yet', async () => {
    const db = await testDb();
    const asked: string[] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const app = await testApp({
      db,
      config: testConfig({ radarCronToken: CRON }),
      now: () => ist(istDay(Date.now()), '07:00:00'),
      fetchNews: async () => {
        asked.push('news');
        await held;
        throw new Error('feed down');
      },
      openWebUI: { listModels: async () => [], chat: async () => (asked.push('builder'), '{"cards":[]}') },
      projectMemory: { projects: ['alumni'], ask: async () => (asked.push('memory'), { text: 'x', verdict: 'partial', confidence: 'unconfirmed', current: true }), freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false },
    });
    await db.query("UPDATE radar_automations SET tested_at = now(), enabled = TRUE WHERE id IN ('news_signals', 'inside_cards')");
    expect(await app.radarAutomations.runDue()).toEqual(['news_signals', 'inside_cards']);
    await vi.waitFor(() => expect(asked).toContain('news'));
    await db.query("UPDATE radar_automations SET enabled = FALSE WHERE id = 'inside_cards'");
    release();
    await app.radarAutomations.idle();
    expect(asked.filter((a) => a !== 'news')).toEqual([]);
    await app.close();
    await db.close();
  });
});

describe('someone testing an automation as 7:00 comes', () => {
  it('does not cost it the day: the scheduled run follows the test', async () => {
    const db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    let asked = 0;
    const app = await testApp({
      db,
      config: testConfig({ radarCronToken: CRON }),
      now: () => ist(istDay(Date.now()), '07:00:00'),
      openWebUI: { listModels: async () => [], chat: async () => '{"cards":[]}' },
      projectMemory: {
        projects: ['alumni'],
        ask: async () => {
          asked += 1;
          if (asked === 1) await held;
          return { text: 'x', verdict: 'partial', confidence: 'unconfirmed', current: true };
        },
        freshness: async () => ({ current: true }), lookUp: async () => '', knows: async () => false,
      },
    });
    const boss = await login(app, 'superadmin', PW);
    await db.query("UPDATE radar_automations SET tested_at = now(), enabled = TRUE WHERE id = 'inside_cards'");
    const test = call(app, 'POST', '/api/radar/automations/inside_cards/test', { token: boss, body: {} });
    await vi.waitFor(() => expect(asked).toBe(1));
    expect(await app.radarAutomations.runDue()).toEqual(['inside_cards']);
    release();
    expect((await test).status).toBe(200);
    await app.radarAutomations.idle();
    const runs = (await db.query<{ dry: boolean }>("SELECT dry FROM radar_runs WHERE automation = 'inside_cards' ORDER BY id")).rows;
    expect(runs.map((r) => r.dry)).toEqual([true, false]);
    const log = await recentAudit(db, 10);
    expect(log.find((a) => a.action === 'radar.schedule_started')).toMatchObject({ username: 'schedule', detail: { automations: ['inside_cards'] } });
    await app.close();
    await db.close();
  });
});

describe('the server’s visits to itself', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('go to its public address, and a bad answer is an error', async () => {
    const seen: string[] = [];
    let status = 200;
    vi.stubGlobal('fetch', async (url: string) => (seen.push(url), new Response('ok', { status })));
    const visit = visitor('https://api.example.com');
    await visit();
    expect(seen).toEqual(['https://api.example.com/']);
    status = 502;
    await expect(visit()).rejects.toThrow('HTTP 502');
  });
});

describe('the server’s own address', () => {
  const base = { DATABASE_URL: 'postgres://x' };
  it('comes from Render, and is left out anywhere else', () => {
    expect(loadConfig({ ...base, RENDER_EXTERNAL_URL: 'https://api.example.com/' }).publicUrl).toBe('https://api.example.com');
    expect(loadConfig(base).publicUrl).toBeUndefined();
    expect(loadConfig({ ...base, RENDER_EXTERNAL_URL: 'http://inside' }).publicUrl).toBeUndefined();
  });

  it('knows its own version from Render, and starts without one', () => {
    expect(loadConfig({ ...base, RENDER_GIT_COMMIT: '387543e0c1f2a3b4c5d6e7f8091a2b3c4d5e6f70' }).version).toBe('387543e');
    // Only a commit is shown to everybody, never something else that stands there.
    for (const RENDER_GIT_COMMIT of [undefined, '', 'main', '<b>x</b>']) expect(loadConfig({ ...base, RENDER_GIT_COMMIT }).version).toBeUndefined();
  });
});
