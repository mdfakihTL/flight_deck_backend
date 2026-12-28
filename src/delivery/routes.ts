import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { userOf, type Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { auditFor, parseOr400, upstreamToHttp } from '../radar/routeHelpers.js';
import { UpstreamError, type Fetch } from '../radar/upstream.js';
import { findPublicUserBySeat, type PublicUser } from '../users/usersRepo.js';
import { toDocx } from './docx.js';
import { findDoc, findRequest, type DocRow, type RequestRow } from './deliveryRepo.js';
import { canSee, Refused, seesDoc, STAGES, type Actor } from './deliveryRules.js';
import type { Engine } from './engine.js';
import { DEPTS } from './money.js';
import { changeSetting, SettingBody } from './settings.js';
import { siteChecks } from './siteChecks.js';
import { floorNow, requestInFull, type Browse } from './view.js';

/**
 * The floor's API: the pipeline every seat sees. What each may see and do is decided by the rules in deliveryRules.ts
 * and actions.ts, the same as for a move made in Jira. The super admin sits in a seat to act, as in the app.
 */

export interface FloorDeps {
  db: Db;
  guards: Guards;
  engine: Engine;
  /** Turns a Jira key into its address. Null when Jira is not set up. */
  browse: Browse;
  /** The test sites /agent test may call. */
  sites: readonly string[];
  fetchSite?: Fetch;
  now?: () => number;
}

const words = (max: number) => z.string().trim().max(max, `Keep it under ${max.toLocaleString('en-IN')} characters.`);
const Id = z.object({ id: z.string().regex(/^REQ-[0-9]{1,9}$/, 'That is not a request id (REQ-…).') });
const DocId = Id.extend({ doc: z.string().regex(/^a\d{1,18}$/, 'That is not a document.') });
const Seat = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const Nothing = z.object({});
const RaiseBody = z.object({
  text: words(60_000).pipe(z.string().min(8, 'Say what you need in a few words.')),
  channel: z.enum(['email', 'gchat', 'request_app', 'meeting_notes', 'mochi']).default('request_app'),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  projects: z.array(z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/)).max(8).default([]),
  dept: z.enum(DEPTS).default('tech'),
  /** Made by the page once for each message, so a double click raises one request. */
  key: z.string().regex(/^[A-Za-z0-9-]{8,80}$/).optional(),
});
const GateBody = z.object({ choice: words(80), note: words(4_000).default(''), gate: z.enum(['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']), since: z.number().int().positive() });
const FileQuery = z.object({ format: z.enum(['docx', 'md', 'html']).default('docx') });

const FILES: Readonly<Record<z.infer<typeof FileQuery>['format'], { type: string; make: (body: string) => Buffer | string }>> = {
  docx: { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', make: (body) => Buffer.from(toDocx(body)) },
  md: { type: 'text/markdown; charset=utf-8', make: (body) => body },
  html: { type: 'text/html; charset=utf-8', make: (body) => body },
};
const STATUS = { forbidden: 403, stale: 409, bad_request: 400, not_found: 404, daily_cap: 429 } as const;
const toHttp = (e: unknown): never => {
  if (e instanceof Refused) throw new HttpError(STATUS[e.code], e.own ? 'own_work' : e.code, e.message);
  throw e instanceof UpstreamError ? upstreamToHttp(e) : e;
};

export function registerFloorRoutes(app: FastifyInstance, deps: FloorDeps): void {
  const { db, guards, engine, browse, sites } = deps;
  const now = deps.now ?? Date.now;
  const audit = auditFor(db);
  const user = { preHandler: guards.requireUser };
  const acts = { preHandler: guards.requireUser, config: { rateLimit: { max: 40, timeWindow: '1 minute' } } };
  const runTests = siteChecks(db, sites, deps.fetchSite ?? fetch);

  /** Who acts. Only the super admin may say in which seat; everybody else sits in their own. */
  async function whoIs(req: FastifyRequest): Promise<{ who: Actor; me: PublicUser }> {
    const account = userOf(req);
    const asked = req.headers['x-flightdeck-seat'];
    if (!account.superAdmin || typeof asked !== 'string') return { who: { user: account, name: account.displayName, via: 'flightdeck' }, me: account };
    const seat = Seat.safeParse(asked).success ? await findPublicUserBySeat(db, asked) : null;
    if (!seat) throw new HttpError(400, 'bad_request', 'There is no account for that seat.');
    return { who: { user: seat, name: seat.displayName, via: 'flightdeck', superAdmin: true }, me: seat };
  }
  /** Somebody else's request looks the same as none at all. */
  async function seen(req: FastifyRequest): Promise<{ r: RequestRow; who: Actor; me: PublicUser }> {
    const { id } = parseOr400(Id, req.params);
    const { who, me } = await whoIs(req);
    const r = await findRequest(db, id);
    if (!r || !canSee(me, r.asked_by)) throw new HttpError(404, 'not_found', 'No such request.');
    return { r, who, me };
  }
  async function full(req: FastifyRequest, id: string) {
    const { who, me } = await whoIs(req);
    const r = await findRequest(db, id);
    if (!r) throw new HttpError(404, 'not_found', 'No such request.');
    return ok(await requestInFull(db, r, who, me, browse, now()));
  }

  app.get('/api/floor', user, async (req) => {
    const { who, me } = await whoIs(req);
    return ok(await floorNow(db, who, me, engine, { browse, sites, now: now() }));
  });
  app.get('/api/floor/requests/:id', user, async (req) => full(req, (await seen(req)).r.id));

  app.post('/api/floor/requests', { ...acts, bodyLimit: 300_000 }, async (req, reply) => {
    const body = parseOr400(RaiseBody, req.body);
    if (!engine.connected) throw new HttpError(503, 'not_configured', 'The agents are not connected: Open WebUI is not set up on the server.');
    const { who } = await whoIs(req);
    const { request, created } = await engine.raise(who, { ...body, key: body.key ? `app:${who.user?.id ?? 0}:${body.key}` : null }).catch(toHttp);
    await audit(req, { action: 'floor.raised', outcome: 'ok', detail: { request: request.id, seat: who.user?.personaId ?? null } });
    return reply.status(created ? 201 : 200).send(await full(req, request.id));
  });

  function action<S extends z.ZodType>(path: string, schema: S, work: (id: string, who: Actor, body: z.infer<S>, r: RequestRow) => Promise<unknown>): void {
    app.post(`/api/floor/requests/:id/${path}`, acts, async (req) => {
      const { r, who } = await seen(req);
      const body = parseOr400(schema, req.body ?? {});
      const note = (outcome: 'ok' | 'refused', reason?: string): Promise<void> => audit(req, { action: `floor.${path}`, outcome, detail: { request: r.id, seat: who.user?.personaId ?? null, ...(reason ? { reason } : {}) } });
      try {
        await work(r.id, who, body, r);
      } catch (e) {
        if (e instanceof Refused) await note('refused', e.code);
        toHttp(e);
      }
      await note('ok');
      return full(req, r.id);
    });
  }

  action('pick', z.object({ ids: z.array(z.string().max(40)).max(8), together: z.boolean().default(false) }), (id, who, b) => engine.pick(id, who, b.ids, b.together));
  action('gate', GateBody, (id, who, b) => engine.decide(id, who, { choice: b.choice, note: b.note, gate: b.gate, since: new Date(b.since) }));
  action('answer', z.object({ text: words(2_000).pipe(z.string().min(1, 'Write an answer.')), askedAt: z.number().int().positive() }), (id, who, b) => engine.answer(id, who, b.text, new Date(b.askedAt)));
  action('build', Nothing, (id, who) => engine.askBuild(id, who));
  action('confirm', Nothing, (id, who) => engine.confirmBuild(id, who));
  action('build-myself', Nothing, (id, who) => engine.buildMyself(id, who));
  action('pushed', Nothing, (id, who) => engine.pushed(id, who));
  action('test', z.object({ scope: z.enum(['smoke', 'load', 'all']) }), async (id, who, b) => {
    await runTests(id, who, b.scope);
    engine.changed(id);
  });
  action('hold', z.object({ on: z.boolean(), reason: words(500).default('') }), (id, who, b) => engine.hold(id, who, b.on, b.reason));
  action('agents', z.object({ on: z.boolean() }), (id, who, b) => engine.setAgents(id, who, b.on));
  action('back', z.object({ stage: z.enum(STAGES), note: words(500).default('') }), (id, who, b) => engine.goBack(id, who, { gate: b.stage, note: b.note }));
  action('stop', z.object({ reason: words(500) }), (id, who, b) => engine.cancel(id, who, b.reason));
  action('reopen', Nothing, (id, who) => engine.reopen(id, who));
  action('comment', z.object({ text: words(2_000) }), (id, who, b) => engine.comment(id, who, b.text));

  app.post('/api/floor/settings', acts, async (req) => {
    const body = parseOr400(SettingBody, req.body);
    const { who, me } = await whoIs(req);
    await changeSetting(db, who, body).catch(toHttp);
    await audit(req, { action: 'floor.setting', outcome: 'ok', detail: { what: body.what } });
    // What waited for money or for this agent goes on.
    await db.query("UPDATE delivery_requests SET last_error = NULL WHERE attempts = 0 AND last_error IS NOT NULL AND busy_since IS NULL");
    await engine.resumeWaiting();
    return ok(await floorNow(db, who, me, engine, { browse, sites, now: now() }));
  });

  async function documentOf(req: FastifyRequest): Promise<DocRow> {
    const { r, me } = await seen(req);
    const { doc } = parseOr400(DocId, req.params);
    const d = await findDoc(db, r.id, doc.slice(1));
    if (!d) throw new HttpError(404, 'not_found', 'No such document.');
    if (!seesDoc(me, d.kind)) throw new HttpError(403, 'forbidden', 'This is behind a wall for your role.');
    return d;
  }
  app.get('/api/floor/requests/:id/documents/:doc', user, async (req) => {
    const d = await documentOf(req);
    return ok({ id: `a${d.id}`, format: d.format, body: d.body });
  });
  app.get('/api/floor/requests/:id/documents/:doc/file', user, async (req, reply) => {
    const d = await documentOf(req);
    const { format } = parseOr400(FileQuery, req.query);
    if ((format === 'html') !== (d.format === 'html')) throw new HttpError(400, 'bad_request', 'This document does not come in that format.');
    // Always a download, never a page of ours: an agent wrote what is inside.
    return reply.header('Content-Disposition', `attachment; filename="${d.request_id}-${d.kind}-v${d.version}.${format}"`).header('Content-Security-Policy', 'sandbox').type(FILES[format].type).send(FILES[format].make(d.body));
  });
}
