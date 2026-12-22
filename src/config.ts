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

/** The team's Architecture Agent (a separate app on Vercel), reached with FlightDeck's own client key. */
export interface ArchAgentConfig {
  base: string;
  key: string;
}

export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  host: string;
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
  /** POA's agent and its tool in Open WebUI (requests from FlightDeck go through them). Used when openWebUI is set. */
  /** secret: signs each action for POA's tool; without it FlightDeck does not offer POA at all. */
  poaAgent: { model: string; toolId: string; secret: string };
  architectureAgent?: ArchAgentConfig;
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
  POA_OPENWEBUI_MODEL: z.string().trim().regex(/^[A-Za-z0-9._:-]{1,80}$/, 'POA_OPENWEBUI_MODEL must be an Open WebUI model id, eg delulu-poa').default('delulu-poa'),
  POA_ACTION_SECRET: z.string().trim().refine((v) => v === '' || v.length >= 32, 'POA_ACTION_SECRET must be at least 32 characters (eg openssl rand -hex 32).').default(''),
  POA_OPENWEBUI_TOOL: z.string().trim().regex(/^[A-Za-z0-9_]{1,80}$/, 'POA_OPENWEBUI_TOOL must be an Open WebUI tool id, eg delulu_poa').default('delulu_poa'),
  ARCH_AGENT_URL: optionalText,
  ARCH_AGENT_KEY: optionalText,
  RENDER_EXTERNAL_URL: optionalText,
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

function archAgentOf(e: Env): ArchAgentConfig | undefined {
  // render.yaml always sets the URL; the key is set by hand. Until it is, the screen says "not connected"
  // instead of the whole API refusing to start.
  if (!e.ARCH_AGENT_URL || !e.ARCH_AGENT_KEY) return undefined;
  // http only for the agent running on this laptop (uvicorn on :8000), never in production.
  const local = e.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(e.ARCH_AGENT_URL);
  if (!isHttps(e.ARCH_AGENT_URL) && !local) throw new ConfigError('ARCH_AGENT_URL must be an https:// address, eg https://architecture-agent.vercel.app.');
  return { base: e.ARCH_AGENT_URL.replace(/\/+$/, ''), key: e.ARCH_AGENT_KEY };
}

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
  const architectureAgent = archAgentOf(e);
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    ...(e.CLIENT_IP_HEADER ? { clientIpHeader: e.CLIENT_IP_HEADER } : {}),
    databaseUrl: e.DATABASE_URL,
    poolMax: e.DATABASE_POOL_MAX,
    corsOrigins: parseOrigins(e.CORS_ORIGINS),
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
    poaAgent: { model: e.POA_OPENWEBUI_MODEL, toolId: e.POA_OPENWEBUI_TOOL, secret: e.POA_ACTION_SECRET },
    ...(architectureAgent ? { architectureAgent } : {}),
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
