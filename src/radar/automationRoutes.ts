import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { writeAudit } from '../audit/auditRepo.js';
import type { Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { runAutomation } from './automationRunner.js';
import { claimScheduleDay, enabledAutomations, findAutomation, listAutomations, runsToday, setEnabled } from './automationsRepo.js';
import { AUTOMATION_IDS, type AutomationId } from './cardBuilder.js';
import type { OpenWebUIClient } from './openWebUI.js';
import type { ProjectMemoryClient } from './projectMemory.js';
import { actorOf, auditFor, parseOr400, reasonOf } from './routeHelpers.js';
import { inRunWindow, istDay, nextRunAt, SCHEDULE_TEXT } from './schedule.js';
import type { Fetch } from './upstream.js';

/**
 * The live Radar's automations: the Card Builder makes cards from new outside signals or from what
 * project memory finds in TLE's apps. The super admin tests, switches on, runs and pauses them. The
 * server's own timer (dailyScheduler.ts) runs each switched-on automation that has not made a real run
 * today, at 7:00 AM IST and at no other time. GitHub Actions calls the tick route to wake the server.
 */

export interface AutomationDeps {
  db: Db;
  guards: Guards;
  openWebUI?: OpenWebUIClient;
  projectMemory?: ProjectMemoryClient;
  cronToken?: string;
  now?: () => number;
  fetchNews?: Fetch;
}

export interface AutomationControl {
  /** Resolves when the scheduled runs started by the last tick have finished (for tests). */
  idle: () => Promise<void>;
  /** The timer's call: starts the day's runs at 7:00 AM IST, once; nothing at any other time. */
  runDue: () => Promise<AutomationId[]>;
  anyEnabled: () => Promise<boolean>;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Set by registerAutomationRoutes: lets tests wait for scheduled runs. */
    radarAutomations: AutomationControl;
  }
}

const IdParam = z.object({ id: z.enum(AUTOMATION_IDS, { error: 'No such automation.' }) });
const SwitchBody = z.object({ on: z.boolean() });

/** How often a scheduled run looks whether the person's test or run before it has finished. */
const BUSY_CHECK_MS = 1_000;

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

function cronAllowed(req: FastifyRequest, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const sent = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return sent.length > 0 && timingSafeEqual(digest(sent), digest(token));
}

export function registerAutomationRoutes(app: FastifyInstance, deps: AutomationDeps): AutomationControl {
  const { db, guards, cronToken } = deps;
  const now = deps.now ?? Date.now;
  const runner = {
    db,
    now,
    ...(deps.openWebUI ? { openWebUI: deps.openWebUI } : {}),
    ...(deps.projectMemory ? { projectMemory: deps.projectMemory } : {}),
    ...(deps.fetchNews ? { fetchNews: deps.fetchNews } : {}),
  };
  const audit = auditFor(db);
  const admin = { preHandler: guards.requireSuperAdmin };
  const asks = { preHandler: guards.requireSuperAdmin, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  let busy: ReadonlySet<AutomationId> = new Set();
  let lastTick: Promise<void> = Promise.resolve();

  const claim = (id: AutomationId): void => {
    if (busy.has(id)) throw new HttpError(429, 'busy', 'This automation is still running. Wait for it to finish.');
    busy = new Set([...busy, id]);
  };
  const release = (id: AutomationId): void => {
    busy = new Set([...busy].filter((b) => b !== id));
  };

  const listed = async () => ok({ automations: await listAutomations(db, now()), schedule: { configured: Boolean(cronToken), when: SCHEDULE_TEXT } });

  app.get('/api/radar/automations', admin, listed);

  const pressed = (dry: boolean) => async (req: FastifyRequest) => {
    const { id } = parseOr400(IdParam, req.params);
    claim(id);
    try {
      const run = await runAutomation(runner, id, { dry, actor: actorOf(req) });
      await audit(req, {
        action: dry ? 'radar.automation_test' : 'radar.automation_run',
        outcome: run.status === 'ok' ? 'ok' : 'error',
        detail: { automation: id, cards: run.result?.cards.length ?? 0, ...(run.error ? { reason: run.error } : {}) },
      });
      return ok({ run });
    } finally {
      release(id);
    }
  };
  app.post('/api/radar/automations/:id/test', asks, pressed(true));
  app.post('/api/radar/automations/:id/run', asks, pressed(false));

  app.post('/api/radar/automations/:id/switch', admin, async (req) => {
    const { id } = parseOr400(IdParam, req.params);
    const { on } = parseOr400(SwitchBody, req.body);
    const auto = await findAutomation(db, id);
    if (!auto) throw new HttpError(404, 'not_found', 'No such automation.');
    if (on && !auto.tested_at) throw new HttpError(409, 'not_tested', 'Test it first, then switch it on.');
    await setEnabled(db, id, on, actorOf(req));
    await audit(req, { action: 'radar.automation_switch', outcome: 'ok', detail: { automation: id, on } });
    return listed();
  });

  /** One scheduled run. Whatever happened, a run, a refusal or a fault, is written to the audit log. */
  const runScheduled = async (id: AutomationId, ip: string | null): Promise<void> => {
    let claimed = false;
    try {
      // Someone is testing or running it right now: let that finish first.
      while (busy.has(id) && inRunWindow(now())) await sleep(BUSY_CHECK_MS);
      // Paused, or run by a person, since 7:00.
      if (!(await findAutomation(db, id))?.enabled || (await runsToday(db, id, now())).real > 0) return;
      claim(id);
      claimed = true;
      const run = await runAutomation(runner, id, { dry: false, actor: null });
      await writeAudit(db, { action: 'radar.automation_run', outcome: run.status === 'ok' ? 'ok' : 'error', username: 'schedule', ip, detail: { automation: id, cards: run.result?.cards.length ?? 0, ...(run.error ? { reason: run.error } : {}) } });
    } catch (e) {
      // A 409 (nothing new to read) or a daily cap is not a fault: it is written down and skipped.
      await writeAudit(db, { action: 'radar.automation_run', outcome: 'refused', username: 'schedule', ip, detail: { automation: id, reason: reasonOf(e) } }).catch(() => undefined);
      app.log.info({ automation: id, reason: reasonOf(e) }, 'scheduled radar automation skipped');
    } finally {
      if (claimed) release(id);
    }
  };

  /**
   * Starts the day's runs if it is 7:00 AM IST and nobody has started them; at any other time it starts
   * nothing. Answers with what it started; the runs carry on in the background, one after another.
   */
  const runDue = async (ip: string | null = null): Promise<AutomationId[]> => {
    if (!inRunWindow(now())) return [];
    // One transaction: if the database drops halfway, the day is not marked as done and the next try gets it.
    const due = await db.transaction(async (tx) => {
      const out: AutomationId[] = [];
      for (const id of await claimScheduleDay(tx, istDay(now()))) if ((await runsToday(tx, id, now())).real === 0) out.push(id);
      // If the server stops halfway, the log still shows what this morning was meant to run.
      if (out.length > 0) await writeAudit(tx, { action: 'radar.schedule_started', outcome: 'ok', username: 'schedule', ip, detail: { automations: out } });
      return out;
    });
    if (due.length === 0) return due;
    const before = lastTick;
    lastTick = (async () => {
      await before;
      for (const id of due) await runScheduled(id, ip).catch((err: unknown) => app.log.error({ err, automation: id }, 'scheduled radar automation failed'));
    })();
    return due;
  };

  /**
   * The wake-up call (GitHub Actions, during the night). Not a person: it uses the cron key, never a
   * sign-in. GitHub is often hours late, so a call at any time but 7:00 AM IST runs nothing.
   */
  app.post('/api/radar/automations/tick', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!cronToken) throw new HttpError(503, 'not_configured', 'Scheduled runs are not set up (RADAR_CRON_TOKEN).');
    if (!cronAllowed(req, cronToken)) throw new HttpError(401, 'unauthenticated', 'Wrong scheduler key.');
    const started = await runDue(req.clientIp);
    return reply.status(202).send(ok({ started, enabled: await enabledAutomations(db), nextRunAt: new Date(nextRunAt(now())).toISOString() }));
  });

  return { idle: () => lastTick, runDue: () => runDue(), anyEnabled: async () => (await enabledAutomations(db)).length > 0 };
}
