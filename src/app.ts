import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerAdminRoutes } from './admin/routes.js';
import { makeGuards } from './auth/guard.js';
import { registerAuthRoutes } from './auth/routes.js';
import type { Config } from './config.js';
import type { Db } from './db/db.js';
import { clientIpOf } from './http/clientIp.js';
import { fail, HttpError, ok } from './http/envelope.js';
import { createCodeCommitHome } from './delivery/codeCommitHome.js';
import type { CodeHomes, CodeHost } from './delivery/codeHost.js';
import { createGitHubHome } from './delivery/githubHome.js';
import { createEngine, type Engine } from './delivery/engine.js';
import type { Look } from './delivery/looks.js';
import { allLooks } from './delivery/looksRepo.js';
import { registerDeliveryRoutes } from './delivery/routes.js';
import type { JiraClient } from './jira/jiraClient.js';
import { registerJiraRoutes } from './jira/routes.js';
import { createJiraSync, type JiraSync } from './jira/sync.js';
import type { OpenWebUIClient } from './radar/openWebUI.js';
import type { ProjectMemoryClient } from './radar/projectMemory.js';
import { registerAutomationRoutes } from './radar/automationRoutes.js';
import { registerBoardRoutes } from './radar/boardRoutes.js';
import { registerContextRoutes } from './radar/contextRoutes.js';
import { registerRadarRoutes } from './radar/routes.js';
import { registerRunRoutes } from './radar/runRoutes.js';
import type { Fetch } from './radar/upstream.js';

declare module 'fastify' {
  interface FastifyInstance {
    delivery: Engine;
    jiraSync: JiraSync | null;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  openWebUI?: OpenWebUIClient;
  projectMemory?: ProjectMemoryClient;
  /** Project memory with the delivery agents' own key; unset, they use the Radar's. */
  deliveryMemory?: ProjectMemoryClient;
  /** The Jira project shared with the delivery pipeline; unset, the pipeline runs in FlightDeck alone. */
  jira?: JiraClient;
  /** The repository the Coding agent reads; unset, made from the GITHUB_ settings if they are there. */
  codeHost?: CodeHost;
  codeHomes?: CodeHomes;
  /** How TLE's applications look, for mockups; unset, read from the database and the folder in the settings. */
  looks?: () => Promise<readonly Look[]>;
  /** How the smoke and load tests reach a test site; tests stand in for it. */
  fetchSite?: Fetch;
  /** Test settings for the delivery engine and the Jira sync. */
  delivery?: { retryDelayMs?: number; settleMs?: number };
  /** How the news automation fetches public feeds; tests stand in for them. */
  fetchNews?: Fetch;
  /** Fastify logger settings; false in tests. */
  logger?: FastifyServerOptions['logger'];
  now?: () => number;
}

const BODY_LIMIT = 32_000;

function defaultLogger(config: Config): FastifyServerOptions['logger'] {
  return {
    level: config.logLevel,
    // Never log a token or a password, even at debug level.
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.body.password'], censor: '[hidden]' },
  };
}

/** The app with every route, ready for listen() or for tests to inject() requests into. */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db } = deps;
  const app = Fastify({
    logger: deps.logger ?? defaultLogger(config),
    // Trust only the proxies we know of (Render: 3). Trusting every hop would let a caller fake their
    // address in X-Forwarded-For and dodge the per-address limits.
    // Hop 0 is the socket (Render's proxy); each further hop is one more X-Forwarded-For entry from the right.
    trustProxy: (_address: string, hop: number) => hop < config.trustProxyHops,
    bodyLimit: BODY_LIMIT,
  });

  // The visitor's address, worked out once, before the rate limit and every handler use it.
  app.decorateRequest('clientIp', '');
  app.addHook('onRequest', async (req) => {
    req.clientIp = clientIpOf(req, config.clientIpHeader);
  });

  await app.register(helmet, { global: true });
  await app.register(cors, {
    // Only the FlightDeck app's own address(es). Requests with no Origin (curl, health checks) carry no browser credentials anyway.
    origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  });
  await app.register(rateLimit, {
    global: true,
    max: config.ratePerMinute,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.clientIp || req.ip,
    errorResponseBuilder: (_req, ctx) => ({ statusCode: ctx.statusCode, ...fail('rate_limited', `Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} seconds.`) }),
  });

  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send(fail(err.code, err.message));
    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status === 429) return reply.status(429).send(fail('rate_limited', err.message));
    if (status === 413) return reply.status(413).send(fail('too_big', 'The request is too big.'));
    if (status === 415) return reply.status(415).send(fail('unsupported_media_type', 'Send JSON.'));
    if (status >= 400 && status < 500) return reply.status(status).send(fail('bad_request', 'The request could not be read.'));
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send(fail('server_error', 'Something went wrong on the server.'));
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send(fail('not_found', 'No such route.')));

  app.get('/', { config: { rateLimit: false } }, async () => ok({ name: 'flight-deck-backend', health: '/healthz' }));
  app.get('/healthz', { config: { rateLimit: false } }, async (_req, reply) => {
    const up = await db.ping();
    return reply.status(up ? 200 : 503).send(up ? ok({ status: 'ok', db: 'up' }) : fail('db_down', 'The database is not answering.'));
  });

  const guards = makeGuards(db);
  registerAuthRoutes(app, { db, config, guards });
  registerAdminRoutes(app, { db, guards });
  const radar = {
    db,
    guards,
    ...(deps.openWebUI ? { openWebUI: deps.openWebUI } : {}),
    ...(deps.projectMemory ? { projectMemory: deps.projectMemory } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
  registerRadarRoutes(app, radar);
  registerBoardRoutes(app, { db, guards });
  registerContextRoutes(app, { db, guards });
  registerRunRoutes(app, radar);
  const automations = registerAutomationRoutes(app, {
    ...radar,
    ...(config.radarCronToken ? { cronToken: config.radarCronToken } : {}),
    ...(deps.fetchNews ? { fetchNews: deps.fetchNews } : {}),
  });
  app.decorate('radarAutomations', automations);
  const { engine, sync } = registerDelivery(app, deps, guards);
  app.decorate('delivery', engine);
  app.decorate('jiraSync', sync ?? null);
  app.addHook('onClose', async () => {
    await engine.stop();
    await sync?.stop();
  });

  return app;
}

/** The places for code this server is set up to reach. */
const homesOf = (config: Config): CodeHomes => ({
  ...(config.github ? { github: createGitHubHome(config.github) } : {}),
  ...(config.codeCommit ? { aws: createCodeCommitHome(config.codeCommit) } : {}),
});

/** The delivery pipeline: its engine, its routes and, when Jira is set up, the link that keeps both in step. */
function registerDelivery(app: FastifyInstance, deps: AppDeps, guards: ReturnType<typeof makeGuards>): { engine: Engine; sync: JiraSync | undefined } {
  const { config, db, jira } = deps;
  const memory = deps.deliveryMemory ?? deps.projectMemory;
  const homes = deps.codeHomes ?? homesOf(config);
  const usual = config.github?.usual;
  const host = deps.codeHost ?? (usual ? homes.github?.open(usual.repo, usual.baseBranch) : undefined);
  const looks = deps.looks ?? (() => allLooks(db, config.looksDir, (m) => app.log.warn(m)));
  const engine = createEngine({
    db,
    looks,
    log: app.log,
    ...(deps.openWebUI ? { chat: deps.openWebUI } : {}),
    ...(memory ? { memory } : {}),
    ...(host ? { host } : {}),
    homes,
    checkTargets: config.checkTargets,
    ...(deps.delivery?.retryDelayMs !== undefined ? { retryDelayMs: deps.delivery.retryDelayMs } : {}),
  });
  const urlOf = (id: string): string | null => (config.appUrl ? `${config.appUrl}/#/delivery/${id}` : null);
  const sync = jira
    ? createJiraSync({ db, jira, engine, log: app.log, urlOf, everySeconds: config.jira?.syncSeconds ?? 0, ...(deps.delivery?.settleMs !== undefined ? { settleMs: deps.delivery.settleMs } : {}) })
    : undefined;
  if (sync) engine.onChange(sync.nudge);
  const jiraProblem = async (): Promise<{ text: string; since: string } | null> => {
    const s = await sync?.state();
    return s?.last_error ? { text: `The link to Jira has a problem: ${s.last_error}`, since: (s.last_error_at ?? new Date()).toISOString() } : null;
  };
  registerDeliveryRoutes(app, {
    db, guards, engine, browse: jira ? jira.browse : null, checkTargets: config.checkTargets, jiraProblem,
    ...(deps.openWebUI ? { chat: deps.openWebUI } : {}), ...(deps.fetchSite ? { fetchSite: deps.fetchSite } : {}), ...(deps.now ? { now: deps.now } : {}),
  });
  registerJiraRoutes(app, { db, guards, config, ...(jira ? { jira } : {}), ...(sync ? { sync } : {}) });
  return { engine, sync };
}
