import { existsSync } from 'node:fs';
import { z } from 'zod';

/**
 * Every setting comes from the environment (Render's dashboard in production, .env on a laptop).
 * Read once at start-up and checked here, so a bad value stops the server with a plain message
 * instead of failing on the first request.
 */

export interface OpenWebUIConfig {
  base: string;
  key: string;
}

export interface ProjectMemoryConfig {
  /** The MCP address without its ?project= part. */
  url: string;
  key: string;
  /** Projects the Radar asks, in order, eg alumni and trainers_portal_android. */
  projects: readonly string[];
}

/** GitHub as a home for code. */
export interface GitHubConfig {
  token: string;
  /** Who new repositories belong to. Unset: whoever the token belongs to. */
  owner?: string;
  /** The repository for work on what TLE already has. Unset: only projects FlightDeck made have one. */
  usual?: { repo: string; baseBranch: string };
}

/** TLE's in-house AWS as a home for code. The login is AWS's own chain, so there is no key here. */
export interface CodeCommitConfig {
  region: string;
}

/** The Jira project the delivery pipeline shares with FlightDeck, reached as one Jira account. */
export interface JiraConfig {
  base: string;
  email: string;
  token: string;
  projectKey: string;
  /** What Jira's automation rule sends to say something changed. Unset: FlightDeck only looks on its own timer. */
  webhookSecret?: string;
  /** How often FlightDeck looks at Jira by itself. 0: only when told or asked. */
  syncSeconds: number;
}

export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  host: string;
  /** The commit that runs, short. Unset on a computer of our own. */
  version?: string;
  /** Proxies in front of the server whose X-Forwarded-For entries are trusted (Render: 3, Cloudflare + Render's proxy). 0 trusts none. */
  trustProxyHops: number;
  /** A header a trusted proxy always sets to the visitor's address (Render: cf-connecting-ip). */
  clientIpHeader?: string;
  databaseUrl: string;
  poolMax: number;
  corsOrigins: readonly string[];
  sessionTtlMs: number;
  /** Wrong passwords on one account, within loginFailureWindowMs, before it locks. */
  loginMaxFailures: number;
  loginFailureWindowMs: number;
  loginLockMs: number;
  /** Wrong passwords from one address for one username before that address waits out the lock time. */
  loginIpMaxFailures: number;
  /** Sign-in attempts allowed per minute from one address. */
  loginRatePerMinute: number;
  logLevel: string;
  openWebUI?: OpenWebUIConfig;
  projectMemory?: ProjectMemoryConfig;
  /** The wake-up call's key for POST /api/radar/automations/tick (GitHub Actions sends it). Unset: no daily runs at all. */
  radarCronToken?: string;
  /** The server's own public address (Render sets it), visited before the daily run so a free server stays awake. */
  publicUrl?: string;
  /** Project memory with the delivery agents' own key, when they have one. Unset: they use the Radar's. */
  deliveryMemory?: ProjectMemoryConfig;
  jira?: JiraConfig;
  /** JIRA_ settings still missing while others are set, for the start-up warning. */
  jiraMissing: readonly string[];
  /** The FlightDeck app's address, for links in Jira. */
  appUrl?: string;
  github?: GitHubConfig;
  codeCommit?: CodeCommitConfig;
  /** The test sites the smoke and load tests may call. Empty: neither runs from here. */
  checkTargets: readonly string[];
  /** Requests a minute from one address. */
  ratePerMinute: number;
  /** The folder with how TLE's applications look (npm run looks:sync). */
  looksDir?: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const PROJECT_NAME = /^[a-z0-9_]{1,64}$/;

const optionalText = z.string().trim().default('');
const DATABASE_URL_MISSING = 'DATABASE_URL is required (Neon: Dashboard → Connect → connection string).';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  CLIENT_IP_HEADER: z.string().trim().toLowerCase().regex(/^([a-z0-9-]{1,64})?$/, 'CLIENT_IP_HEADER must be a header name, eg cf-connecting-ip').default(''),
  DATABASE_URL: z.string({ error: DATABASE_URL_MISSING }).trim().min(1, DATABASE_URL_MISSING),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  CORS_ORIGINS: optionalText,
  SESSION_TTL_HOURS: z.coerce.number().min(1).max(24 * 30).default(12),
  LOGIN_MAX_FAILURES: z.coerce.number().int().min(3).max(50).default(10),
  LOGIN_FAILURE_WINDOW_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(60),
  LOGIN_IP_MAX_FAILURES: z.coerce.number().int().min(1).max(50).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).max(24 * 60).default(15),
  LOGIN_RATE_PER_MINUTE: z.coerce.number().int().min(1).max(1_000).default(10),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  OPENWEBUI_BASE_URL: optionalText,
  OPENWEBUI_API_KEY: optionalText,
  PROJECT_MEMORY_URL: optionalText,
  PROJECT_MEMORY_KEY: optionalText,
  PROJECT_MEMORY_PROJECTS: z.string().trim().default('alumni'),
  PROJECT_MEMORY_DELIVERY_KEY: optionalText,
  JIRA_BASE_URL: optionalText,
  JIRA_EMAIL: optionalText,
  JIRA_API_TOKEN: optionalText,
  JIRA_PROJECT_KEY: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,9}$/, 'must be the key of a Jira project, eg FDT. A key with a number, eg TEAML-3, is one item, or a project in Atlassian Home, which cannot hold work items.').default('FDT'),
  JIRA_WEBHOOK_SECRET: z.string().trim().refine((v) => v === '' || v.length >= 32, 'JIRA_WEBHOOK_SECRET must be at least 32 characters (eg openssl rand -hex 32).').default(''),
  JIRA_SYNC_SECONDS: z.coerce.number().int().min(0).max(3_600).optional(),
  APP_URL: optionalText,
  RENDER_EXTERNAL_URL: optionalText,
  // Set by Render itself. It is only shown, so a strange one must not stop the server.
  RENDER_GIT_COMMIT: z.string().trim().regex(/^[0-9a-f]{7,40}$/).catch(''),
  GITHUB_REPO: z.string().trim().regex(/^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})?$/, 'GITHUB_REPO must be owner/name, eg teamlease/alumni.').default(''),
  GITHUB_TOKEN: optionalText,
  GITHUB_OWNER: z.string().trim().regex(/^([A-Za-z0-9-]{1,39})?$/, 'must be a GitHub account or organisation, eg teamlease').default(''),
  GITHUB_BASE_BRANCH: z.string().trim().regex(/^[A-Za-z0-9._/-]{1,100}$/).default('main'),
  CODECOMMIT_REGION: z.enum(['', 'ap-south-1', 'ap-south-2'], 'TLE keeps its code in India: ap-south-1 (Mumbai) or ap-south-2 (Hyderabad).').default(''),
  CHECK_TARGETS: optionalText,
  APP_LOOKS_DIR: z.string().trim().min(1).default('looks.local'),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(30).max(100_000).default(300),
  RADAR_CRON_TOKEN: z.string().trim().refine((v) => v === '' || v.length >= 32, 'RADAR_CRON_TOKEN must be at least 32 characters (eg openssl rand -hex 32).').default(''),
});

type Env = z.infer<typeof EnvSchema>;

const isHttps = (s: string): boolean => {
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
};

/** Exact browser origins allowed to call the API, eg https://flightdeck.onrender.com. */
function parseOrigins(raw: string): string[] {
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const origin of list) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new ConfigError(`CORS_ORIGINS: "${origin}" is not a URL.`);
    }
    if (parsed.origin !== origin.replace(/\/+$/, '')) {
      throw new ConfigError(`CORS_ORIGINS: "${origin}" must be an origin only (scheme, host, port), eg https://flightdeck.onrender.com.`);
    }
  }
  return list.map((o) => o.replace(/\/+$/, ''));
}

function openWebUIOf(e: Env): OpenWebUIConfig | undefined {
  if (!e.OPENWEBUI_BASE_URL && !e.OPENWEBUI_API_KEY) return undefined;
  if (!isHttps(e.OPENWEBUI_BASE_URL)) throw new ConfigError('OPENWEBUI_BASE_URL must be an https:// address.');
  if (!e.OPENWEBUI_API_KEY) throw new ConfigError('OPENWEBUI_API_KEY is missing while OPENWEBUI_BASE_URL is set.');
  return { base: e.OPENWEBUI_BASE_URL.replace(/\/+$/, ''), key: e.OPENWEBUI_API_KEY };
}

function githubOf(e: Env): GitHubConfig | undefined {
  if (!e.GITHUB_TOKEN) {
    if (e.GITHUB_REPO || e.GITHUB_OWNER) throw new ConfigError('GITHUB_TOKEN is missing while GITHUB_REPO or GITHUB_OWNER is set.');
    return undefined;
  }
  return { token: e.GITHUB_TOKEN, ...(e.GITHUB_OWNER ? { owner: e.GITHUB_OWNER } : {}), ...(e.GITHUB_REPO ? { usual: { repo: e.GITHUB_REPO, baseBranch: e.GITHUB_BASE_BRANCH } } : {}) };
}

/** Test sites only: https, or this computer itself while developing. */
function checkTargetsOf(e: Env): string[] {
  return e.CHECK_TARGETS.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const url = URL.parse(s);
    const here = url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && e.NODE_ENV !== 'production';
    if (!url || !(url.protocol === 'https:' || here) || url.username || url.pathname !== '/' || url.search) throw new ConfigError(`CHECK_TARGETS: "${s}" must be a test site's address only, eg https://uat.example.com.`);
    return url.origin;
  });
}

const JIRA_NEEDS = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'] as const;

/** Nothing until all three are set, so a half-filled form shows "not connected" instead of stopping the whole API. */
function jiraOf(e: Env): { jira?: JiraConfig; jiraMissing: string[] } {
  const missing = JIRA_NEEDS.filter((k) => !e[k]);
  if (missing.length) return { jiraMissing: missing.length === JIRA_NEEDS.length ? [] : [...missing] };
  if (!isHttps(e.JIRA_BASE_URL)) throw new ConfigError('JIRA_BASE_URL must be an https:// address, eg https://your-team.atlassian.net.');
  return {
    jiraMissing: [],
    jira: {
      base: new URL(e.JIRA_BASE_URL).origin,
      email: e.JIRA_EMAIL,
      token: e.JIRA_API_TOKEN,
      projectKey: e.JIRA_PROJECT_KEY,
      ...(e.JIRA_WEBHOOK_SECRET ? { webhookSecret: e.JIRA_WEBHOOK_SECRET } : {}),
      // A laptop must not race the live server over the same project: there it syncs only when asked.
      syncSeconds: e.JIRA_SYNC_SECONDS ?? (e.NODE_ENV === 'production' ? 60 : 0),
    },
  };
}

/** The app's own address for links in Jira: APP_URL, or the first https:// address allowed to call the API. */
const appUrlOf = (e: Env, origins: readonly string[]): string | undefined => (isHttps(e.APP_URL) ? new URL(e.APP_URL).origin : origins.find(isHttps));

function projectMemoryOf(e: Env): ProjectMemoryConfig | undefined {
  if (!e.PROJECT_MEMORY_URL && !e.PROJECT_MEMORY_KEY) return undefined;
  if (!isHttps(e.PROJECT_MEMORY_URL)) throw new ConfigError('PROJECT_MEMORY_URL must be an https:// address.');
  if (!e.PROJECT_MEMORY_KEY) throw new ConfigError('PROJECT_MEMORY_KEY is missing while PROJECT_MEMORY_URL is set.');
  const url = new URL(e.PROJECT_MEMORY_URL);
  // A ?project= in the address becomes the first project, so the guide's address works as pasted.
  const fromUrl = url.searchParams.get('project');
  url.searchParams.delete('project');
  const listed = e.PROJECT_MEMORY_PROJECTS.split(',').map((s) => s.trim()).filter(Boolean);
  const projects = [...new Set([...(fromUrl ? [fromUrl] : []), ...listed])];
  const bad = projects.find((p) => !PROJECT_NAME.test(p));
  if (bad !== undefined) throw new ConfigError(`PROJECT_MEMORY_PROJECTS: "${bad}" is not a project name (lower case, digits, _).`);
  if (projects.length === 0) throw new ConfigError('PROJECT_MEMORY_PROJECTS needs at least one project, eg alumni.');
  return { url: url.toString(), key: e.PROJECT_MEMORY_KEY, projects };
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new ConfigError(`Bad settings:\n- ${lines.join('\n- ')}`);
  }
  const e = parsed.data;
  const openWebUI = openWebUIOf(e);
  const projectMemory = projectMemoryOf(e);
  const corsOrigins = parseOrigins(e.CORS_ORIGINS);
  const appUrl = appUrlOf(e, corsOrigins);
  const github = githubOf(e);
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    ...(e.RENDER_GIT_COMMIT ? { version: e.RENDER_GIT_COMMIT.slice(0, 7) } : {}),
    trustProxyHops: e.TRUST_PROXY_HOPS,
    ...(e.CLIENT_IP_HEADER ? { clientIpHeader: e.CLIENT_IP_HEADER } : {}),
    databaseUrl: e.DATABASE_URL,
    poolMax: e.DATABASE_POOL_MAX,
    corsOrigins,
    sessionTtlMs: e.SESSION_TTL_HOURS * HOUR_MS,
    loginMaxFailures: e.LOGIN_MAX_FAILURES,
    loginFailureWindowMs: e.LOGIN_FAILURE_WINDOW_MINUTES * MINUTE_MS,
    loginLockMs: e.LOGIN_LOCK_MINUTES * MINUTE_MS,
    loginIpMaxFailures: e.LOGIN_IP_MAX_FAILURES,
    loginRatePerMinute: e.LOGIN_RATE_PER_MINUTE,
    logLevel: e.LOG_LEVEL,
    ...(openWebUI ? { openWebUI } : {}),
    ...(projectMemory ? { projectMemory } : {}),
    ...(e.RADAR_CRON_TOKEN ? { radarCronToken: e.RADAR_CRON_TOKEN } : {}),
    ...(isHttps(e.RENDER_EXTERNAL_URL) ? { publicUrl: e.RENDER_EXTERNAL_URL.replace(/\/+$/, '') } : {}),
    ...(projectMemory && e.PROJECT_MEMORY_DELIVERY_KEY ? { deliveryMemory: { ...projectMemory, key: e.PROJECT_MEMORY_DELIVERY_KEY } } : {}),
    ...jiraOf(e),
    ...(appUrl ? { appUrl } : {}),
    ...(github ? { github } : {}),
    ...(e.CODECOMMIT_REGION ? { codeCommit: { region: e.CODECOMMIT_REGION } } : {}),
    checkTargets: checkTargetsOf(e),
    ratePerMinute: e.RATE_LIMIT_PER_MINUTE,
    looksDir: e.APP_LOOKS_DIR,
  };
}

/** Loads .env on a laptop. Render has no .env file: its dashboard sets the environment. */
export function loadDotEnv(file = '.env'): void {
  if (existsSync(file)) process.loadEnvFile(file);
}

/** For the database commands, which need nothing but the connection string. */
export function requireDatabaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  const url = (env.DATABASE_URL ?? '').trim();
  if (!url) throw new ConfigError('DATABASE_URL is required. Put the Neon connection string in .env or the environment.');
  return url;
}
