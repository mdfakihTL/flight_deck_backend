import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { userOf } from '../auth/guard.js';
import { loadWords, runLoad, runSmoke, smokeWords } from '../checks/run.js';
import { HttpError, ok } from '../http/envelope.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { parseOr400 } from '../radar/routeHelpers.js';
import type { Fetch } from '../radar/upstream.js';
import { HOMES } from './codeHost.js';
import { listCode } from './codeRepo.js';
import { codeInFull } from './codeView.js';
import { crewNow } from './crew.js';
import type { CheckRun } from './crewChanges.js';
import { findRequest, latestDoc } from './deliveryRepo.js';
import { assertMay, canSee, canSeeAll, has, NOBODY, may, Refused, STORY_STAGES, type Actor } from './deliveryRules.js';
import { Id, Ref, words, type DeliveryDeps, type RouteTools } from './routeTools.js';
import { findAlike } from './similar.js';
import { testPlanOf } from './storyJobs.js';

/** The rest of the crew: code for a story, smoke and load tests, the release gate, requests like this one, and what the orchestrator sees. */

export interface CrewRouteDeps extends DeliveryDeps {
  chat?: OpenWebUIClient;
  /** How the tests reach a test site; tests of these tests stand in for it. */
  fetchSite?: Fetch;
  /** What is wrong between here and Jira, if anything. */
  jiraProblem?: () => Promise<{ text: string; since: string } | null>;
}

const Version = z.number().int().min(1);
const AskCode = z.object({ refs: z.array(Ref).min(1, 'Choose at least one story.').max(20), note: words(2_000).default('') });
const Review = z.object({ ref: Ref, version: Version, approve: z.boolean(), note: words(2_000).default('') });
const OneVersion = z.object({ ref: Ref, version: Version });
const OneStory = z.object({ ref: Ref });
const Repository = z.object({ name: words(60).optional(), home: z.enum(HOMES).optional() });
/** `since`: when the result came to QA, as the person saw it (`waiting.since`). It tells a page from before a rebuild. */
const Release = z.object({ version: z.number().int().min(0), since: z.iso.datetime(), approve: z.boolean(), note: words(2_000).default(''), reopen: z.array(Ref).max(20).default([]) });
const Check = z.object({ kind: z.enum(['smoke', 'load']), target: z.string().max(300) });
const CodeParams = Id.extend({ ref: Ref, version: z.coerce.number().int().min(1) });
const Similar = z.object({ title: words(200).default(''), text: words(60_000).default('') });

export function registerCrewRoutes(app: FastifyInstance, deps: CrewRouteDeps, tools: RouteTools): void {
  const { db, guards, engine } = deps;
  const { seen, action } = tools;
  const now = deps.now ?? Date.now;

  action('code', AskCode, 'code_asked', (id, a, b) => {
    if (!engine.connected) throw new HttpError(503, 'not_configured', 'The agents are not connected: Open WebUI is not set up on the server.');
    return engine.askForCode(id, a, b);
  });
  action('code/decide', Review, 'code_decided', (id, a, b) => engine.decideCode(id, a, b));
  action('code/back', OneVersion, 'code_taken_back', (id, a, b) => engine.undoCode(id, a, b));
  action('code/stop', OneStory, 'code_stopped', (id, a, b) => engine.stopCode(id, a, b.ref));
  action('repository', Repository, 'repository_made', (id, a, b) => engine.makeRepository(id, a, { ...(b.name ? { name: b.name } : {}), ...(b.home ? { home: b.home } : {}) }));
  action('code/pull', OneStory, 'pull_opened', (id, a, b) => engine.openPull(id, a, b.ref));
  action('release', Release, 'release_decided', (id, a, b) => engine.decideRelease(id, a, b));
  action('check', Check, 'checked', runCheck(deps));

  app.get('/api/delivery/requests/:id/code/:ref/:version', { preHandler: guards.requireUser }, async (req) => {
    const r = await seen(req);
    const me = userOf(req);
    if (!has(me, 'see.codeDiff')) throw new HttpError(403, 'forbidden', 'Your seat does not show code.');
    const { ref, version } = parseOr400(CodeParams, req.params);
    const c = (await listCode(db, r.id)).find((x) => x.story_ref === ref && x.version === version);
    if (!c) throw new HttpError(404, 'not_found', 'No such code.');
    return ok(codeInFull(c, me));
  });

  /** Asked while a person still types, so they hear of an earlier request before they raise the same one again. */
  app.post('/api/delivery/similar', { preHandler: guards.requireUser, bodyLimit: 300_000, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const me = userOf(req);
    if (!may({ user: me }, 'raise', NOBODY)) throw new HttpError(403, 'forbidden', 'Your seat cannot raise a request.');
    const found = await findAlike(db, parseOr400(Similar, req.body));
    return ok({ similar: found.map(({ askedBy, askedByName, ...s }) => (canSee(me, askedBy) ? { ...s, askedByName, mayOpen: true } : { ...s, askedByName: '', mayOpen: false })) });
  });

  app.get('/api/delivery/crew', { preHandler: guards.requireUser }, async (req) => {
    if (!canSeeAll(userOf(req))) throw new HttpError(403, 'forbidden', 'Your seat sees its own requests only.');
    return ok(await crewNow(db, engine, deps.chat, (await deps.jiraProblem?.()) ?? null, new Date(now()), has(userOf(req), 'see.codeDiff')));
  });
}

/** One test at a time from this server, so two of them never measure each other. */
function runCheck(deps: CrewRouteDeps): (id: string, actor: Actor, b: z.infer<typeof Check>) => Promise<void> {
  const { db, engine } = deps;
  const fetchSite = deps.fetchSite ?? fetch;
  let busy = false;
  return async (id, actor, { kind, target }) => {
    const r = await findRequest(db, id);
    if (!r) throw new Refused('not_found', 'No such request.');
    assertMay(actor, 'run_checks', r);
    if (!STORY_STAGES.includes(r.stage) || r.on_hold) throw new Refused('stale', 'Tests run once the work is in build, and not while it is on hold.');
    if (!(deps.checkTargets ?? []).includes(target)) throw new Refused('bad_request', 'That is not one of the test sites set up on the server.');
    const doc = await latestDoc(db, id, 'test_plan');
    const plan = testPlanOf(doc ? [doc] : []);
    if (!plan) throw new Refused('stale', 'This request has no test plan to run.');
    if (busy) throw new Refused('stale', 'Another test is running. Try again in half a minute.');
    busy = true;
    try {
      await engine.saveCheckRun(id, actor, await measured(kind));
    } finally {
      busy = false;
    }

    async function measured(k: typeof kind): Promise<CheckRun> {
      if (k === 'smoke') {
        const result = await runSmoke(fetchSite, target, plan?.smoke ?? []);
        return { kind: k, target, passed: result.passed, result, text: smokeWords(target, result) };
      }
      const result = await runLoad(fetchSite, target, plan?.load ?? { paths: ['/'], users: 1, seconds: 5, p95_ms: 1_000, max_error_rate: 0, why: '' });
      return { kind: k, target, passed: result.passed, result, text: loadWords(target, result) };
    }
  };
}
