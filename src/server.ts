import { buildApp } from './app.js';
import { createArchAgentClient } from './architecture/archAgentClient.js';
import { ConfigError, loadConfig, loadDotEnv } from './config.js';
import { createPgDb } from './db/db.js';
import { migrate } from './db/migrate.js';
import { startDailyScheduler, visitor } from './radar/dailyScheduler.js';
import { createOpenWebUIClient } from './radar/openWebUI.js';
import { createPoaAgent } from './poa/poaAgent.js';
import { createProjectMemoryClient } from './radar/projectMemory.js';
import { countUsers } from './users/usersRepo.js';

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
    ...(config.openWebUI ? { openWebUI: createOpenWebUIClient(config.openWebUI) } : {}),
    // POA only with a signing secret: its tool runs FlightDeck's calls only when they are signed (poaSignature.ts)
    ...(config.openWebUI && config.poaAgent.secret ? { poa: createPoaAgent(config.openWebUI, config.poaAgent) } : {}),
    ...(config.projectMemory ? { projectMemory: createProjectMemoryClient(config.projectMemory) } : {}),
    ...(config.architectureAgent ? { archAgent: createArchAgentClient(config.architectureAgent) } : {}),
  });
  app.log.info({ applied: result.applied, alreadyApplied: result.alreadyApplied }, 'database migrated');
  if ((await countUsers(db)) === 0) app.log.warn('No accounts yet. Run `npm run db:seed` against this database (see README).');
  if (!config.openWebUI) app.log.warn('Open WebUI is not set up: the Radar agents will say they are not connected.');
  if (!config.openWebUI || !config.poaAgent.secret) app.log.warn('POA is not set up (OPENWEBUI_BASE_URL, OPENWEBUI_API_KEY and POA_ACTION_SECRET): requests to POA cannot be raised from FlightDeck.');
  if (!config.projectMemory) app.log.warn('Project memory is not set up: Radar agents will work from their cards alone.');
  if (!config.architectureAgent) {
    const why = process.env.ARCH_AGENT_URL && !process.env.ARCH_AGENT_KEY ? ' ARCH_AGENT_URL is set but ARCH_AGENT_KEY is missing.' : '';
    app.log.warn(`The Architecture Agent is not set up: its screen will say it is not connected.${why}`);
  }
  if (config.env === 'production' && config.corsOrigins.length === 0) app.log.warn('CORS_ORIGINS is empty: browsers on another address cannot call this API.');

  let schedule: ReturnType<typeof startDailyScheduler> | undefined;
  const stop = async (signal: string): Promise<void> => {
    app?.log.info({ signal }, 'shutting down');
    schedule?.stop();
    await app?.close();
    await db.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void stop('SIGTERM'));
  process.once('SIGINT', () => void stop('SIGINT'));

  await app.listen({ port: config.port, host: config.host });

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
