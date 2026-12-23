import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { userOf } from '../auth/guard.js';
import { HttpError, ok } from '../http/envelope.js';
import { cleanText } from '../radar/contextRules.js';
import { fileText, FileTextError, fileTypeOf, MAX_UPLOAD_BYTES } from '../radar/fileText.js';
import { cleanField } from '../radar/memoryRules.js';
import { auditFor, parseOr400, reasonOf } from '../radar/routeHelpers.js';
import { toDocx } from './docx.js';
import { bodyFor } from './codeView.js';
import { registerCrewRoutes, type CrewRouteDeps } from './crewRoutes.js';
import { listDocs, listRequests, recentEvents, type DocRow } from './deliveryRepo.js';
import { canSeeAll, NOBODY, may } from './deliveryRules.js';
import { BACK_TO } from './goBack.js';
import { actorOf, Id, Ref, refusedToHttp, routeTools, words } from './routeTools.js';
import { activityLine, cardsFor } from './view.js';

/**
 * The delivery pipeline's API. Every signed-in seat may call it; what each may see and do is decided by the
 * rules in deliveryRules.ts, inside the engine, the same as for a move made in Jira.
 */

const RAISE_LIMIT = 900_000;
const MAX_FILES = 5;
const MAX_FILE_TEXT = 60_000;
const ACTIVITY = 120;

const RaiseBody = z.object({
  title: words(200).pipe(z.string().min(3, 'Give the request a short name (3+ characters).')),
  text: words(60_000).default(''),
  files: z.array(z.object({ name: words(200), text: z.string().max(MAX_FILE_TEXT + 100) })).max(MAX_FILES, `At most ${MAX_FILES} files.`).default([]),
  /** Made by the page once per form, so a double click raises one request. */
  key: z.string().regex(/^[A-Za-z0-9-]{8,80}$/).optional(),
}).refine((b) => b.text.length >= 20 || b.files.length > 0, 'Describe what you need in a sentence or more (20+ characters), or attach a file.');
const AnswerBody = z.object({
  answers: z.array(z.object({ questionId: z.string().regex(/^\d{1,18}$/), selected: z.array(words(200)).max(5).default([]), other: words(2_000).default('') })).max(20).default([]),
  assumeRest: z.boolean().default(false),
});
const DecideBody = z.object({ doc: z.enum(['brd', 'architecture']), version: z.number().int().min(1), approve: z.boolean(), note: words(4_000).default(''), needsDesign: z.boolean().optional() });
/** `seen`: the newest line of the history on the person's page, so nobody undoes what they have not read. */
const BackBody = z.object({ to: z.enum(BACK_TO), seen: z.string().regex(/^\d{1,18}$/), note: words(2_000).default('') });
const HoldBody = z.object({ on: z.boolean(), reason: words(500).default('') });
const CancelBody = z.object({ reason: words(500) });
const CommentBody = z.object({ text: words(2_000) });
const ChangeBody = z.object({ title: words(200), text: words(120_000) });
const StoryBody = z.object({ ref: Ref, status: z.enum(['todo', 'doing', 'done']) });
const DocParams = Id.extend({ kind: z.enum(['brd', 'mockup', 'architecture', 'test_plan', 'release_plan']), version: z.coerce.number().int().min(1) });
const FileQuery = z.object({ format: z.enum(['docx', 'md', 'html']).default('docx') });

const sourceFrom = (b: z.infer<typeof RaiseBody>): string => [b.text, ...b.files.map((f) => `From the file ${cleanField(f.name)}:\n${f.text}`)].filter((s) => s.trim()).join('\n\n');

const FILES: Readonly<Record<z.infer<typeof FileQuery>['format'], { type: string; make: (body: string) => Buffer | string }>> = {
  docx: { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', make: (body) => Buffer.from(toDocx(body)) },
  md: { type: 'text/markdown; charset=utf-8', make: (body) => body },
  html: { type: 'text/html; charset=utf-8', make: (body) => body },
};

export function registerDeliveryRoutes(app: FastifyInstance, deps: CrewRouteDeps): void {
  const { db, guards, engine, browse } = deps;
  const audit = auditFor(db);
  const user = { preHandler: guards.requireUser };
  const tools = routeTools(app, deps);
  const { seen, detail, action, acts } = tools;

  app.get('/api/delivery/requests', user, async (req) => {
    const me = userOf(req);
    const mine = canSeeAll(me) ? null : me.id;
    const rows = await listRequests(db, mine);
    const events = await recentEvents(db, mine, ACTIVITY);
    return ok({
      requests: await cardsFor(db, rows, me, browse), activity: events.map((e) => activityLine(e, me)), agentsConnected: engine.connected, jiraConnected: browse !== null,
      can: { raise: may({ user: me }, 'raise', NOBODY), seeAll: mine === null },
    });
  });

  app.get('/api/delivery/requests/:id', user, async (req) => detail(req, (await seen(req)).id));

  app.post('/api/delivery/requests', { ...acts, bodyLimit: RAISE_LIMIT }, async (req, reply) => {
    const body = parseOr400(RaiseBody, req.body);
    if (!engine.connected) throw new HttpError(503, 'not_configured', 'The agents are not connected: Open WebUI is not set up on the server.');
    const me = userOf(req);
    const { request, created } = await engine.raise(actorOf(req), { title: body.title, source: sourceFrom(body), key: body.key ? `app:${me.id}:${body.key}` : null }).catch(refusedToHttp);
    await audit(req, { action: 'delivery.raised', outcome: 'ok', detail: { request: request.id, files: body.files.length } });
    return reply.status(created ? 201 : 200).send(await detail(req, request.id));
  });

  action('answer', AnswerBody, 'answered', (id, a, b) => engine.answer(id, a, b));
  action('decide', DecideBody, 'decided', (id, a, { needsDesign, ...b }) => engine.decide(id, a, { ...b, ...(needsDesign !== undefined ? { needsDesign } : {}) }));
  action('back', BackBody, 'went_back', (id, a, b) => engine.goBack(id, a, b));
  action('hold', HoldBody, 'held', (id, a, b) => engine.hold(id, a, b.on, b.reason));
  action('cancel', CancelBody, 'cancelled', (id, a, b) => engine.cancel(id, a, b.reason));
  action('reopen', z.object({}), 'reopened', (id, a) => engine.reopen(id, a));
  action('retry', z.object({}), 'retried', (id, a) => engine.retry(id, a));
  action('comment', CommentBody, 'commented', (id, a, b) => engine.comment(id, a, b.text));
  action('change', ChangeBody, 'changed', (id, a, b) => engine.changeSource(id, a, { title: b.title, source: b.text }), RAISE_LIMIT);
  action('story', StoryBody, 'story_moved', (id, a, b) => engine.moveStory(id, a, b.ref, b.status));

  async function documentOf(req: FastifyRequest): Promise<DocRow> {
    const r = await seen(req);
    const { kind, version } = parseOr400(DocParams, req.params);
    const doc = (await listDocs(db, r.id)).find((d) => d.kind === kind && d.version === version);
    if (!doc) throw new HttpError(404, 'not_found', 'No such document.');
    return doc;
  }

  app.get('/api/delivery/requests/:id/documents/:kind/:version', user, async (req) => {
    const d = await documentOf(req);
    return ok({ kind: d.kind, version: d.version, format: d.format, body: bodyFor(d, userOf(req)) });
  });

  app.get('/api/delivery/requests/:id/documents/:kind/:version/file', user, async (req, reply) => {
    const d = await documentOf(req);
    const { format } = parseOr400(FileQuery, req.query);
    if ((format === 'html') !== (d.format === 'html')) throw new HttpError(400, 'bad_request', 'This document does not come in that format.');
    const name = `${d.request_id}-${d.kind}-v${d.version}.${format}`;
    // Always a download, never a page of ours: an agent wrote what is inside.
    return reply.header('Content-Disposition', `attachment; filename="${name}"`).header('Content-Security-Policy', 'sandbox').type(FILES[format].type).send(FILES[format].make(bodyFor(d, userOf(req))));
  });

  registerCrewRoutes(app, deps, tools);

  // Files are read here and their words go back to the form, so the person sees what POA will see before raising.
  void app.register(async (scope) => {
    await scope.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_FILES, fields: 5, parts: MAX_FILES + 5 } });
    scope.post('/api/delivery/read-files', { preHandler: guards.requireUser, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
      if (!req.isMultipart()) throw new HttpError(415, 'unsupported_media_type', 'Send the files as a form upload.');
      if (!may({ user: userOf(req) }, 'raise', NOBODY)) throw new HttpError(403, 'forbidden', 'Your seat cannot raise a request.');
      return ok(await readFiles(req));
    });
  });
}

async function readFiles(req: FastifyRequest): Promise<{ files: { name: string; text: string; cut: boolean; masked: number }[]; failed: { name: string; reason: string }[] }> {
  const files: { name: string; text: string; cut: boolean; masked: number }[] = [];
  const failed: { name: string; reason: string }[] = [];
  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const name = cleanField(part.filename || 'file').slice(0, 200) || 'file';
      try {
        const bytes = new Uint8Array(await part.toBuffer());
        const cleaned = cleanText(await fileText(fileTypeOf(name, bytes), bytes));
        if (!cleaned.text) failed.push({ name, reason: 'No text found in it (a scanned PDF or a picture?). Write what it says instead.' });
        else files.push({ name, text: cleaned.text.slice(0, MAX_FILE_TEXT), cut: cleaned.text.length > MAX_FILE_TEXT, masked: cleaned.masked });
      } catch (e) {
        failed.push({ name, reason: e instanceof FileTextError ? e.message : `Over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB, or it could not be read.` });
      }
    }
  } catch (e) {
    throw new HttpError(400, 'bad_request', /files limit|parts limit/i.test(reasonOf(e)) ? `At most ${MAX_FILES} files at a time.` : 'The upload could not be read.');
  }
  return { files, failed };
}
