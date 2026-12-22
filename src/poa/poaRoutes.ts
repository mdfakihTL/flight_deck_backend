import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Guards } from '../auth/guard.js';
import { userOf } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { auditFor, parseOr400 } from '../radar/routeHelpers.js';
import { cleanText } from '../radar/contextRules.js';
import { cleanField } from '../radar/memoryRules.js';
import { UpstreamError } from '../radar/upstream.js';
import type { PublicUser } from '../users/usersRepo.js';
import { PoaRefused, type PoaAgent, type ToolName } from './poaAgent.js';
import { findPoaRequest, insertPoaRequest, listPoaRequests, notePoaStatus, type PoaRequest } from './poaRepo.js';
import { canCancel, canDecide, canRaise, canSee, canSeeAll, DECISION_RULES, ruleFor } from './poaRules.js';

/**
 * Requests to POA from FlightDeck. A signed-in person raises a request, follows it and answers or decides what
 * POA waits for; FlightDeck's server passes each action to POA's agent in Open WebUI (see poaAgent.ts) on that
 * person's behalf (POA records their name) after checking FlightDeck's rules (poaRules.ts). POA runs the same
 * process as from anywhere else: its questions, plan approval, then the team's agents.
 */

export interface PoaDeps {
  db: Db;
  guards: Guards;
  poa?: PoaAgent;
  now?: () => number;
}

const RID = z.string().regex(/^RUN-[A-Z0-9]{4,16}$/, 'That is not a POA request id (RUN-…).');
const QID = z.string().regex(/^[A-Za-z0-9._@:-]{1,120}$/, 'That is not a question id.');
const OPTION = z.string().regex(/^[A-Za-z0-9._:-]{1,60}$/, 'That is not an option id.');
const words = (max: number) => z.string().trim().max(max, `Keep it under ${max} characters.`);
/** Free text for POA, line breaks kept, without email addresses, phone numbers, Aadhaar or PAN (cleanText). */
const cleanWords = (s: string): string => cleanText(s).text;

/** A live address is shown as a link, so only a plain https:// address passes (never javascript: and the like). */
export function safeLiveUrl(raw: string): string {
  if (!/^https:\/\//i.test(raw)) return '';
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : '';
  } catch {
    return '';
  }
}

const RaiseBody = z.object({
  title: z.string().trim().min(3, 'Give the request a short name (3+ characters).').max(200, 'Keep the name under 200 characters.'),
  description: z.string().trim().min(20, 'Describe what you need in a sentence or more (20+ characters).').max(24_000, 'Keep the description under 24,000 characters.'),
});
const AnswerBody = z.object({ questionId: QID, choices: z.array(OPTION).max(200).default([]), text: words(4_000).default('') });
const DecideBody = z.object({ questionId: QID, decision: z.string().regex(/^[a-z_]{2,40}$/, 'That is not a decision.'), note: words(12_000).default('') });
const CancelBody = z.object({ reason: z.string().trim().min(3, 'Say why (3+ characters).').max(500) });
const Params = z.object({ id: RID });

/** What a person may do with one question, worked out on the server. */
export interface PoaQuestion {
  id: string;
  /** team: the team pipeline's question (answer with choices/text); gate: one of POA's own decisions. */
  source: 'team' | 'gate';
  kind: string;
  prompt: string;
  options: { id: string; label: string; detail: string; suggested: boolean }[];
  multi: boolean;
  allowText: boolean;
  context: Record<string, unknown>;
  who: string;
  canAnswer: boolean;
}

export interface PoaView {
  request: PoaRequest;
  status: string;
  stage: string;
  summary: string;
  error: string;
  liveUrl: string;
  costUsd: number;
  problems: unknown[];
  agents: { agent: string; state: string; message: string; task: string }[];
  scope: Record<string, unknown>;
  questions: PoaQuestion[];
  trimmed: string;
  can: { cancel: boolean };
  fetchedAt: string;
}

const CACHE_MS = 20_000;
/**
 * POA questions FlightDeck does not show: which output formats an API client wants. POA goes on with its defaults
 * when nobody answers, and a decision cannot answer it, so it would only sit there open forever.
 */
const NOT_SHOWN = new Set(['deliverables']);
const MAX_IN_FLIGHT = 6;

const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));

/** Statuses after which nothing waits for people and nothing can be cancelled (as the app's isOver). */
const OVER = new Set(['COMPLETED', 'DELIVERED', 'DEPLOYED', 'CANCELLED']);

/** POA's overview (from the tool), in FlightDeck's words, with what this person may do. */

/** The round details of an Architecture agent question, and nothing else POA might add. */
function roundOf(c: Record<string, unknown>): Record<string, unknown> {
  return {
    round: str(c.round), questionRef: str(c.question_ref), readback: c.readback === true, header: str(c.header),
    text: str(c.text), roundTitle: str(c.round_title), agentMessage: str(c.agent_message), multi: c.multi === true,
    order: typeof c.order === 'number' ? c.order : 0,
  };
}

export function viewOf(raw: unknown, record: PoaRequest, user: PublicUser, fetchedAt: string): PoaView {
  const o = obj(raw);
  const pipeline = obj(o.pipeline);
  const req = obj(o.request);
  const decide = (kind: string) => canDecide(user, kind, record.askedBy);
  const team: PoaQuestion[] = arr(o.team_questions).map(obj).filter((q) => q.answered === null || q.answered === undefined).map((q) => ({
    id: str(q.id),
    source: 'team',
    kind: str(q.kind),
    prompt: str(q.question),
    options: arr(q.options).map(obj).map((x) => ({ id: str(x.id), label: str(x.label) || str(x.id), detail: str(x.detail), suggested: x.suggested === true })),
    multi: q.multi === true,
    allowText: q.allow_text === true,
    // an Architecture agent question carries its round, so the page shows the round together, as the agent asked it
    context: str(q.kind) === 'arch_question' ? roundOf(obj(q.context)) : {},
    who: ruleFor(str(q.kind)).who,
    canAnswer: decide(str(q.kind)),
  }));
  const gates: PoaQuestion[] = arr(o.decisions).map(obj).filter((q) => (str(q.status) === 'open' || q.status === undefined) && !NOT_SHOWN.has(str(q.kind))).map((q) => ({
    id: str(q.id),
    source: 'gate',
    kind: str(q.kind),
    prompt: str(q.prompt),
    options: arr(q.options).map((x) => ({ id: str(x), label: str(x), detail: '', suggested: false })),
    multi: false,
    allowText: true,
    context: obj(q.context),
    who: ruleFor(str(q.kind)).who,
    canAnswer: decide(str(q.kind)),
  }));
  const agents = Object.entries(obj(pipeline.agents)).map(([agent, v]) => {
    const a = obj(v);
    return { agent, state: str(a.state), message: str(a.message), task: str(a.task) };
  });
  const status = str(pipeline.status) || str(req.status);
  const over = OVER.has(status);
  return {
    request: record,
    status,
    stage: str(pipeline.stage),
    summary: str(pipeline.summary),
    error: typeof req.error === 'string' ? req.error : req.error ? str(obj(req.error).message ?? JSON.stringify(req.error)) : '',
    liveUrl: safeLiveUrl(str(pipeline.live_url)),
    costUsd: typeof pipeline.poa_ai_cost_usd === 'number' ? pipeline.poa_ai_cost_usd : 0,
    problems: arr(pipeline.open_problems),
    agents,
    scope: obj(pipeline.scope),
    // a question left open on a finished request can no longer be answered (POA refuses it)
    questions: over ? [] : [...gates, ...team],
    trimmed: str(o.trimmed),
    can: { cancel: !over && canCancel(user, record.askedBy) },
    fetchedAt,
  };
}

/** POA's or Open WebUI's no, for the person: POA's own message where it gave one. */
function failureToHttp(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof PoaRefused) {
    const status = e.status === 404 ? 404 : e.status === 409 ? 409 : e.status === 422 || e.status === 400 ? 422 : 502;
    return new HttpError(status, status === 502 ? 'poa_failed' : 'poa_refused', e.message.replace(/^POA answered \d{3}: ?/, '') || 'POA said no.');
  }
  if (e instanceof UpstreamError && /too long/.test(e.message)) return new HttpError(504, 'poa_slow', e.message);
  if (e instanceof UpstreamError) return new HttpError(502, 'openwebui_failed', e.message);
  return new HttpError(502, 'poa_failed', 'POA could not be reached through Open WebUI.');
}

export function registerPoaRoutes(app: FastifyInstance, deps: PoaDeps): void {
  const { db, guards, poa } = deps;
  const now = deps.now ?? Date.now;
  const audit = auditFor(db);
  const signedIn = { preHandler: guards.requireUser };
  const writes = { preHandler: guards.requireUser, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  const cache = new Map<string, { at: number; raw: unknown }>();
  /** Requests with a write still out (one at a time each), and how many calls are out overall. */
  const busy = new Set<string>();
  let inFlight = 0;

  const agent = (): PoaAgent => {
    if (!poa) throw new HttpError(503, 'poa_not_connected', 'POA is not connected: the server has no Open WebUI key (OPENWEBUI_BASE_URL, OPENWEBUI_API_KEY).');
    return poa;
  };

  async function ask(tool: ToolName, args: Record<string, string>): Promise<unknown> {
    const a = agent();
    if (inFlight >= MAX_IN_FLIGHT) throw new HttpError(429, 'busy', 'POA is busy with other people’s requests. Try again in a moment.');
    inFlight += 1;
    try {
      return await a.run(tool, args);
    } catch (e) {
      throw failureToHttp(e);
    } finally {
      inFlight -= 1;
    }
  }

  async function recordFor(req: FastifyRequest, id: string): Promise<{ user: PublicUser; record: PoaRequest }> {
    const user = userOf(req);
    const record = await findPoaRequest(db, id);
    // Someone else's request looks exactly like a missing one, so ids cannot be probed.
    if (!record || !canSee(user, record.askedBy)) throw new HttpError(404, 'not_found', 'No such request, or it is not yours to see.');
    return { user, record };
  }

  async function overview(id: string, fresh: boolean): Promise<unknown> {
    const hit = cache.get(id);
    if (!fresh && hit && now() - hit.at < CACHE_MS) return hit.raw;
    const raw = await ask('request_overview', { request_id: id });
    cache.set(id, { at: now(), raw });
    return raw;
  }

  async function remember(id: string, raw: unknown): Promise<void> {
    const p = obj(obj(raw).pipeline);
    const qs = [...arr(obj(raw).decisions).map(obj).filter((q) => str(q.status) === 'open' && !NOT_SHOWN.has(str(q.kind))), ...arr(obj(raw).team_questions).map(obj).filter((q) => q.answered == null)];
    await notePoaStatus(db, id, { status: str(p.status), stage: str(p.stage), summary: str(p.summary), needsPeople: qs.length > 0 });
  }

  /** One write per request at a time: two people clicking at once must not both reach POA. */
  async function exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (busy.has(id)) throw new HttpError(409, 'busy', 'Someone is already changing this request. Wait a moment and reload.');
    busy.add(id);
    try {
      return await work();
    } finally {
      busy.delete(id);
      cache.delete(id);
    }
  }

  app.get('/api/poa/me', signedIn, async (req) => {
    const user = userOf(req);
    return ok({
      connected: Boolean(poa),
      can: { raise: canRaise(user), seeAll: canSeeAll(user) },
      rules: Object.fromEntries(Object.entries(DECISION_RULES).map(([k, r]) => [k, { who: r.who, you: canDecide(user, k, null) }])),
    });
  });

  app.get('/api/poa/requests', signedIn, async (req) => {
    const user = userOf(req);
    return ok({ requests: await listPoaRequests(db, canSeeAll(user) ? null : user.id) });
  });

  app.post('/api/poa/requests', writes, async (req) => {
    const user = userOf(req);
    if (!canRaise(user)) {
      await audit(req, { action: 'poa.raise', outcome: 'refused', detail: { why: 'no request.create' } });
      throw new HttpError(403, 'forbidden', 'Your seat cannot raise requests (it needs “Raise a request”).');
    }
    const parsed = parseOr400(RaiseBody, req.body);
    const body = { title: cleanField(parsed.title), description: cleanWords(parsed.description) };
    // The same person sending the same request again (eg after a timeout) gets the request POA already started,
    // never a second one: POA keys requests by this.
    const key = `flightdeck-${createHash('sha256').update(`${user.id}
${body.title}
${body.description}`).digest('hex').slice(0, 40)}`;
    const out = obj(await ask('submit_request', { title: body.title, description: body.description, for_person: user.displayName, idempotency_key: key }).catch(async (e: unknown) => {
      await audit(req, { action: 'poa.raise', outcome: 'error', detail: { title: body.title, reason: e instanceof Error ? e.message : '' } });
      if (e instanceof HttpError && e.status === 504) {
        throw new HttpError(504, 'poa_slow', 'POA is still starting this request. Press “Send to POA” again in a minute: you will get the same request, not a second one.');
      }
      throw e;
    }));
    const requestId = str(out.request_id);
    if (!RID.safeParse(requestId).success) throw new HttpError(502, 'poa_failed', 'POA did not say which request it started.');
    const record = await insertPoaRequest(db, {
      requestId, title: body.title, askedBy: user.id, askedByName: user.displayName,
      status: str(out.status), stage: str(out.stage), summary: str(out.summary),
    });
    await audit(req, { action: 'poa.raise', outcome: 'ok', detail: { requestId, title: body.title } });
    return ok({ request: record });
  });

  app.get('/api/poa/requests/:id', signedIn, async (req) => {
    const { id } = parseOr400(Params, req.params);
    const { user, record } = await recordFor(req, id);
    const fresh = (req.query as { fresh?: string } | undefined)?.fresh === '1';
    const raw = await overview(id, fresh);
    await remember(id, raw);
    const latest = (await findPoaRequest(db, id)) ?? record;
    return ok({ view: viewOf(raw, latest, user, new Date(cache.get(id)?.at ?? now()).toISOString()) });
  });

  /** The question as POA has it now (never as the page says it is), with who may answer it. */
  async function questionFor(id: string, questionId: string, user: PublicUser, record: PoaRequest): Promise<PoaQuestion> {
    const view = viewOf(await overview(id, true), record, user, new Date(now()).toISOString());
    const q = view.questions.find((x) => x.id === questionId);
    if (!q) throw new HttpError(409, 'stale', 'That question is no longer open: someone answered it or POA moved on. Reload to see what it waits for now.');
    return q;
  }

  app.post('/api/poa/requests/:id/answer', writes, async (req) => {
    const { id } = parseOr400(Params, req.params);
    const parsed = parseOr400(AnswerBody, req.body);
    const body = { ...parsed, text: cleanWords(parsed.text) };
    const { user, record } = await recordFor(req, id);
    return exclusive(id, async () => {
      const q = await questionFor(id, body.questionId, user, record);
      if (q.source !== 'team') throw new HttpError(400, 'bad_request', 'This one is a decision: approve, reject or answer it with a decision.');
      if (!q.canAnswer) {
        await audit(req, { action: 'poa.answer', outcome: 'refused', detail: { requestId: id, questionId: q.id, kind: q.kind } });
        throw new HttpError(403, 'forbidden', `${q.who} answers this one.`);
      }
      const known = new Set(q.options.map((o) => o.id));
      const unknown = body.choices.find((c) => !known.has(c));
      if (unknown) throw new HttpError(400, 'bad_request', `“${unknown}” is not one of this question’s options.`);
      if (!q.multi && body.choices.length > 1) throw new HttpError(400, 'bad_request', 'Pick one option for this question.');
      if (body.choices.length === 0 && !body.text) throw new HttpError(400, 'bad_request', 'Pick an option or write an answer.');
      if (body.choices.length === 0 && !q.allowText) throw new HttpError(400, 'bad_request', 'Pick from the options for this question.');
      const out = await ask('answer_question', {
        request_id: id, question_id: q.id, choices: body.choices.join(','), text: body.text, for_person: user.displayName,
      });
      await audit(req, { action: 'poa.answer', outcome: 'ok', detail: { requestId: id, questionId: q.id, kind: q.kind, choices: body.choices } });
      return ok({ result: out });
    });
  });

  app.post('/api/poa/requests/:id/decide', writes, async (req) => {
    const { id } = parseOr400(Params, req.params);
    const parsed = parseOr400(DecideBody, req.body);
    const body = { ...parsed, note: cleanWords(parsed.note) };
    const { user, record } = await recordFor(req, id);
    return exclusive(id, async () => {
      const q = await questionFor(id, body.questionId, user, record);
      if (q.source !== 'gate') throw new HttpError(400, 'bad_request', 'This one is a question: answer it with its options.');
      if (!q.canAnswer) {
        await audit(req, { action: 'poa.decide', outcome: 'refused', detail: { requestId: id, questionId: q.id, kind: q.kind, decision: body.decision } });
        throw new HttpError(403, 'forbidden', `${q.who} decides this one.`);
      }
      if (q.options.length > 0 && !q.options.some((o) => o.id === body.decision)) {
        throw new HttpError(400, 'bad_request', `Choose one of: ${q.options.map((o) => o.id).join(', ')}.`);
      }
      if (['reject', 'changes'].includes(body.decision) && !body.note) throw new HttpError(400, 'bad_request', 'Say what should change: POA works from your words.');
      if (body.decision === 'answer' && !body.note) throw new HttpError(400, 'bad_request', 'Write your answers first.');
      const out = await ask('decide', { request_id: id, question_id: q.id, decision: body.decision, note: body.note, for_person: user.displayName });
      await audit(req, { action: 'poa.decide', outcome: 'ok', detail: { requestId: id, questionId: q.id, kind: q.kind, decision: body.decision } });
      return ok({ result: out });
    });
  });

  app.post('/api/poa/requests/:id/cancel', writes, async (req) => {
    const { id } = parseOr400(Params, req.params);
    const parsed = parseOr400(CancelBody, req.body);
    const body = { reason: cleanField(parsed.reason) };
    const { user, record } = await recordFor(req, id);
    if (!canCancel(user, record.askedBy)) {
      await audit(req, { action: 'poa.cancel', outcome: 'refused', detail: { requestId: id } });
      throw new HttpError(403, 'forbidden', 'Only the person who asked, or someone who can hold requests, can cancel it.');
    }
    return exclusive(id, async () => {
      const out = await ask('cancel_request', { request_id: id, reason: body.reason, for_person: user.displayName });
      await notePoaStatus(db, id, { status: 'CANCELLED', stage: record.stage, summary: `Cancelled by ${user.displayName}: ${body.reason}`, needsPeople: false });
      await audit(req, { action: 'poa.cancel', outcome: 'ok', detail: { requestId: id } });
      return ok({ result: out });
    });
  });
}
