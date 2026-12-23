import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Guards } from '../auth/guard.js';
import { userOf } from '../auth/guard.js';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { auditFor, parseOr400, upstreamToHttp } from '../radar/routeHelpers.js';
import { listAccounts } from '../users/usersRepo.js';
import type { JiraClient } from './jiraClient.js';
import { linkedPeople, linkPerson } from './jiraRepo.js';
import type { JiraSync } from './sync.js';

/** The Jira link's own settings (super admin), and the call Jira makes when something changed there. */

export interface JiraRouteDeps {
  db: Db;
  guards: Guards;
  config: Config;
  jira?: JiraClient;
  sync?: JiraSync;
}

const LinkBody = z.object({ accountId: z.string().min(1).max(128), userId: z.number().int().positive().nullable() });
const digest = (s: string): Buffer => createHash('sha256').update(s).digest();
const NOT_SET = 'Jira is not connected: set JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN on the server.';

export function registerJiraRoutes(app: FastifyInstance, deps: JiraRouteDeps): void {
  const { db, guards, config, jira, sync } = deps;
  const audit = auditFor(db);
  const admin = { preHandler: guards.requireSuperAdmin };
  const asks = { preHandler: guards.requireSuperAdmin, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.get('/api/delivery/jira', admin, async () => {
    const seats = (await listAccounts(db)).filter((u) => u.active).map((u) => ({ id: u.id, name: u.displayName, role: u.role }));
    if (!jira || !sync) return ok({ connected: false, missing: config.jiraMissing, seats, people: [], state: null });
    const linked = await linkedPeople(db);
    const seatOf = new Map(linked.map((p) => [p.accountId, p.user.id]));
    let problem: string | null = null;
    const found = await jira.people().catch((e: unknown) => {
      problem = upstreamToHttp(e).message;
      return linked.map((p) => ({ accountId: p.accountId, name: p.jiraName }));
    });
    const s = await sync.state();
    return ok({
      connected: true, missing: [], problem, seats, projectKey: jira.projectKey, projectUrl: jira.browse(jira.projectKey), webhook: Boolean(config.jira?.webhookSecret), everySeconds: config.jira?.syncSeconds ?? 0,
      people: found.map((p) => ({ ...p, userId: seatOf.get(p.accountId) ?? null })),
      state: s ? { lastOkAt: s.last_ok_at?.toISOString() ?? null, lastError: s.last_error, lastErrorAt: s.last_error ? (s.last_error_at?.toISOString() ?? null) : null } : null,
    });
  });

  /** Whose Jira account is which seat: from then on their moves in Jira count with that seat's rights. */
  app.post('/api/delivery/jira/people', asks, async (req) => {
    const body = parseOr400(LinkBody, req.body);
    if (!jira) throw new HttpError(503, 'not_configured', NOT_SET);
    const known = await linkedPeople(db);
    const person = body.userId === null
      ? { accountId: body.accountId, name: known.find((p) => p.accountId === body.accountId)?.jiraName ?? '' }
      : (await jira.people().catch((e: unknown) => { throw upstreamToHttp(e); })).find((p) => p.accountId === body.accountId);
    if (!person) throw new HttpError(404, 'not_found', 'No such person on the Jira project.');
    if (body.userId !== null && !(await listAccounts(db)).some((u) => u.id === body.userId && u.active)) throw new HttpError(404, 'not_found', 'No such seat.');
    await db.transaction((tx) => linkPerson(tx, person.accountId, person.name, body.userId, userOf(req).id));
    await audit(req, { action: 'delivery.jira_person', outcome: 'ok', detail: { account: person.accountId, seat: body.userId } });
    return ok({ accountId: person.accountId, userId: body.userId });
  });

  app.post('/api/delivery/jira/sync', asks, async (req) => {
    if (!sync) throw new HttpError(503, 'not_configured', NOT_SET);
    const out = await sync.syncNow(true);
    await audit(req, { action: 'delivery.jira_sync', outcome: out.problems.length ? 'error' : 'ok', detail: { read: out.read, wrote: out.wrote } });
    return ok(out);
  });

  /**
   * Called by an automation rule in Jira. It only says "look now": nothing in the call is read, so a forged one
   * could at most make FlightDeck look at Jira sooner.
   */
  app.post('/api/jira/webhook', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const secret = config.jira?.webhookSecret;
    if (!sync || !secret) throw new HttpError(503, 'not_configured', 'The Jira webhook is not set up.');
    const sent = req.headers['x-flightdeck-secret'];
    if (typeof sent !== 'string' || !timingSafeEqual(digest(sent), digest(secret))) throw new HttpError(401, 'unauthenticated', 'Wrong webhook secret.');
    sync.nudge();
    return reply.status(202).send(ok({ looking: true }));
  });
}
