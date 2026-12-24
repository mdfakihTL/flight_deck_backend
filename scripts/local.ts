import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createPgDb } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { DEFAULT_CREDENTIALS_FILE, readCredentials } from '../src/users/credentialsFile.js';
import { seedAccounts } from '../src/users/seed.js';

/**
 * npm run local: the whole API on this laptop with a database of its own (PGlite, in .pglite/), whatever
 * DATABASE_URL in .env says. The agents, project memory and Jira are the real ones from .env. Then run
 * `npm run dev` or `npm run preview` in the FlightDeck folder. Sign in with the names and passwords in
 * credentials.local.json: they are set again at every start.
 *
 * GitHub: with no GITHUB_TOKEN in .env, the login of the GitHub CLI on this laptop (`gh auth login`) is used
 * while this runs. It is asked for at every start, kept in memory only, and never printed.
 */

const DB_PORT = Number(process.env.LOCAL_DB_PORT ?? 5433);
/** LOCAL_DB_DIR: another folder, eg a copy to try something on. */
const DIR = process.env.LOCAL_DB_DIR ?? '.pglite';
const LOCAL_DB = `postgres://postgres:postgres@127.0.0.1:${DB_PORT}/postgres?sslmode=disable`;

// Set before .env is read, and .env never replaces what is set: this can only ever reach the local database.
Object.assign(process.env, {
  DATABASE_URL: LOCAL_DB,
  DATABASE_URL_UNPOOLED: LOCAL_DB,
  // PGlite is one session behind its socket: a second connection's statements would get mixed up with the first's.
  DATABASE_POOL_MAX: '1',
  NODE_ENV: 'development',
  // Reached from this laptop only, not from the network it is in: real logins are behind it.
  HOST: process.env.HOST ?? '127.0.0.1',
  // No https:// address here, so items in Jira carry no link to the live app, which does not know these requests.
  CORS_ORIGINS: 'http://localhost:5180,http://localhost:5181',
  APP_URL: '',
  RENDER_EXTERNAL_URL: '',
  JIRA_SYNC_SECONDS: process.env.JIRA_SYNC_SECONDS ?? '20',
  // No test site here: FlightDeck itself is not the software its requests are about.
  CHECK_TARGETS: process.env.CHECK_TARGETS ?? '',
  RATE_LIMIT_PER_MINUTE: process.env.RATE_LIMIT_PER_MINUTE ?? '6000',
});

const say = (line: string): void => void process.stdout.write(`${line}\n`);

/** The GitHub login of this laptop, or null when there is none. */
function laptopGitHub(): string | null {
  try {
    const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^\S{20,}$/.test(token) ? token : null;
  } catch {
    return null; // No GitHub CLI, or nobody signed in: the server then says GitHub is not connected.
  }
}

mkdirSync(DIR, { recursive: true });
const pglite = await PGlite.create(DIR);
const sockets = new PGLiteSocketServer({ db: pglite, port: DB_PORT, host: '127.0.0.1', maxConnections: 20 });
await sockets.start();
say(`Local database on 127.0.0.1:${DB_PORT}, data in ${DIR}/`);

const db = createPgDb({ connectionString: LOCAL_DB, max: 1 });
await migrate(db);
// This is the only server on this database, so a job that was running when it was last stopped is not running now.
await db.query('UPDATE delivery_requests SET busy_since = NULL, busy_token = NULL WHERE busy_token IS NOT NULL');
try {
  const { accounts } = await readCredentials(DEFAULT_CREDENTIALS_FILE);
  await seedAccounts(db, accounts, true);
  say(`Accounts: ${accounts.map((a) => a.username).join(', ')}`);
} catch {
  say(`No accounts made: ${DEFAULT_CREDENTIALS_FILE} is missing or not readable. Run npm run credentials:generate, then start again.`);
}
await db.close();

try {
  process.loadEnvFile();
} catch {
  // No .env: the server says what is missing.
}
if (process.env.GITHUB_TOKEN === undefined || (process.env.GITHUB_TOKEN === '' && process.env.LOCAL_NO_GITHUB !== '1')) {
  const token = laptopGitHub();
  if (token) process.env.GITHUB_TOKEN = token;
  say(token ? 'GitHub: the login of the GitHub CLI on this laptop. New repositories are private.' : 'GitHub: not connected. Run gh auth login, or set GITHUB_TOKEN in .env.');
}
say(process.env.CODECOMMIT_REGION ? `In-house AWS (CodeCommit): region ${process.env.CODECOMMIT_REGION}.` : 'In-house AWS (CodeCommit): not connected (docs/code-homes.md).');
await import('../src/server.js');
