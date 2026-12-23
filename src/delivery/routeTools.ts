import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { userOf, type Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { auditFor, parseOr400, upstreamToHttp } from '../radar/routeHelpers.js';
import { UpstreamError } from '../radar/upstream.js';
import { findRequest, type RequestRow } from './deliveryRepo.js';
import { canSee, Refused, type Actor } from './deliveryRules.js';
import type { Engine } from './engine.js';
import { detailOf, type Browse, type RequestDetail } from './view.js';

/** What every route on one request shares: may this person see it, do it, write it down, and send it back as it is now. */

export interface DeliveryDeps {
  db: Db;
  guards: Guards;
  engine: Engine;
  /** Turns a Jira key into its address. Null when Jira is not set up. */
  browse: Browse;
  /** The test sites the smoke and load tests may call. */
  checkTargets?: readonly string[];
  now?: () => number;
}

export const words = (max: number) => z.string().trim().max(max, `Keep it under ${max.toLocaleString('en-IN')} characters.`);
export const Id = z.object({ id: z.string().regex(/^REQ-[0-9]{1,9}$/, 'That is not a request id (REQ-…).') });
export const Ref = z.string().regex(/^[A-Z][A-Z0-9-]{0,20}$/, 'That is not a story.');

const STATUS = { forbidden: 403, stale: 409, bad_request: 400, not_found: 404, daily_cap: 429 } as const;
/** The rules' own no, or another service's, as an answer the page can show. */
export const refusedToHttp = (e: unknown): never => {
  if (e instanceof Refused) throw new HttpError(STATUS[e.code], e.code, e.message);
  throw e instanceof UpstreamError ? upstreamToHttp(e) : e;
};

export const actorOf = (req: FastifyRequest): Actor => {
  const user = userOf(req);
  return { user, name: user.displayName, via: 'flightdeck' };
};

export interface RouteTools {
  /** The request, if this person may see it. Somebody else's request looks the same as none at all. */
  seen: (req: FastifyRequest) => Promise<RequestRow>;
  detail: (req: FastifyRequest, id: string) => Promise<{ success: true; data: { request: RequestDetail } }>;
  action: <S extends z.ZodType>(path: string, schema: S, name: string, work: (id: string, actor: Actor, body: z.infer<S>) => Promise<unknown>, limit?: number) => void;
  acts: { preHandler: Guards['requireUser']; config: { rateLimit: { max: number; timeWindow: string } } };
}

export function routeTools(app: FastifyInstance, deps: DeliveryDeps): RouteTools {
  const { db, guards, engine, browse } = deps;
  const now = deps.now ?? Date.now;
  const audit = auditFor(db);
  const acts: RouteTools['acts'] = { preHandler: guards.requireUser, config: { rateLimit: { max: 40, timeWindow: '1 minute' } } };

  const seen: RouteTools['seen'] = async (req) => {
    const { id } = parseOr400(Id, req.params);
    const r = await findRequest(db, id);
    if (!r || !canSee(userOf(req), r.asked_by)) throw new HttpError(404, 'not_found', 'No such request.');
    return r;
  };
  const detail: RouteTools['detail'] = async (req, id) => {
    const r = await findRequest(db, id);
    if (!r) throw new HttpError(404, 'not_found', 'No such request.');
    return ok({ request: await detailOf(db, r, userOf(req), browse, new Date(now()), { place: await engine.place(r), homes: engine.homes, targets: deps.checkTargets ?? [] }) });
  };
  const action: RouteTools['action'] = (path, schema, name, work, limit) => {
    app.post(`/api/delivery/requests/:id/${path}`, { ...acts, ...(limit ? { bodyLimit: limit } : {}) }, async (req) => {
      const { id } = await seen(req);
      const body = parseOr400(schema, req.body ?? {});
      try {
        await work(id, actorOf(req), body);
      } catch (e) {
        if (e instanceof Refused) await audit(req, { action: `delivery.${name}`, outcome: 'refused', detail: { request: id, reason: e.code } });
        refusedToHttp(e);
      }
      await audit(req, { action: `delivery.${name}`, outcome: 'ok', detail: { request: id } });
      return detail(req, id);
    });
  };
  return { seen, detail, action, acts };
}
