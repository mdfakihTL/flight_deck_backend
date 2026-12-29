import { buildApp } from './app.js';
import { ConfigError, loadConfig, loadDotEnv } from './config.js';
import { createPgDb } from './db/db.js';
import { migrate } from './db/migrate.js';
import { npmIndex } from './delivery/npm.js';
import { createJiraClient } from './jira/jiraClient.js';
import { startDailyScheduler, visitor } from './radar/dailyScheduler.js';
import { createOpenWebUIClient } from './radar/openWebUI.js';
import { createProjectMemoryClient } from './radar/projectMemory.js';
import { countUsers } from './users/usersRepo.js';

const RESUME_EVERY_MS = 5 * 60_000;
/** A build takes a minute or two, and people wait for it at the review. */
const BUILDS_EVERY_MS = 60_000;

/** Start-up: settings, database, migrations, then listen. Render sends SIGTERM to stop. */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig(process.env);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const db = createPgDb({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    onError: (err) => app?.log.warn({ err }, 'idle database client dropped'),
  });

  const result = await migrate(db);
  app = await buildApp({
    config,
    db,
    packages: npmIndex(),
    ...(config.openWebUI ? { openWebUI: createOpenWebUIClient(config.openWebUI) } : {}),
    ...(config.projectMemory ? { projectMemory: createProjectMemoryClient(config.projectMemory) } : {}),
    ...(config.deliveryMemory ? { deliveryMemory: createProjectMemoryClient(config.deliveryMemory) } : {}),
    ...(config.jira ? { jira: createJiraClient(config.jira) } : {}),
  });
  app.log.info({ applied: result.applied, alreadyApplied: result.alreadyApplied }, 'database migrated');
  if ((await countUsers(db)) === 0) app.log.warn('No accounts yet. Run `npm run db:seed` against this database (see README).');
  if (!config.openWebUI) app.log.warn('Open WebUI is not set up: the Radar and delivery agents will say they are not connected.');
  if (!config.projectMemory) app.log.warn('Project memory is not set up: Radar agents will work from their cards alone.');
  if (!config.jira) app.log.warn(`Jira is not connected: requests run in FlightDeck alone.${config.jiraMissing.length ? ` Still missing: ${config.jiraMissing.join(', ')}.` : ''}`);
  if (config.env === 'production' && config.corsOrigins.length === 0) app.log.warn('CORS_ORIGINS is empty: browsers on another address cannot call this API.');

  let schedule: ReturnType<typeof startDailyScheduler> | undefined;
  let waiting: NodeJS.Timeout | undefined;
  let builds: NodeJS.Timeout | undefined;
  const stop = async (signal: string): Promise<void> => {
    app?.log.info({ signal }, 'shutting down');
    schedule?.stop();
    clearInterval(waiting);
    clearInterval(builds);
    await app?.close();
    await db.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop('SIGTERM'));
  process.once('SIGINT', () => void stop('SIGINT'));

  await app.listen({ port: config.port, host: config.host });

  // Never from a laptop on the live database: it would take the live server's jobs.
  const ownDatabase = config.env === 'production' || ['127.0.0.1', 'localhost'].includes(URL.parse(config.databaseUrl)?.hostname ?? '');
  // Requests an agent was working on when the server last stopped, then again now and then for any lost job.
  const pickUp = (): void => void app?.delivery.resumeWaiting().catch((err: unknown) => app?.log.error({ err }, 'could not pick up waiting requests'));
  if (ownDatabase) {
    pickUp();
    waiting = setInterval(pickUp, RESUME_EVERY_MS);
    builds = setInterval(() => void app?.delivery.lookAtBuilds().catch((err: unknown) => app?.log.error({ err }, 'could not look at the builds')), BUILDS_EVERY_MS);
  }
  app.jiraSync?.start();

  // The live server only: a laptop on the same database must not make the daily run.
  if (config.env === 'production' && config.radarCronToken) {
    schedule = startDailyScheduler({
      runDue: app.radarAutomations.runDue,
      anyEnabled: app.radarAutomations.anyEnabled,
      ...(config.publicUrl ? { keepAwake: visitor(config.publicUrl) } : {}),
      log: app.log,
    });
  }
}

main().catch((err: unknown) => {
  // Before the logger exists: plain stderr, and never the environment itself.
  process.stderr.write(`${err instanceof ConfigError ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
