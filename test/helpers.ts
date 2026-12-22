import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDeps } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import type { Config } from '../src/config.js';
import type { Db, Queryable } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import type { Role } from '../src/users/seats.js';
import { upsertSeatAccount } from '../src/users/usersRepo.js';

interface PgliteLike {
  query: PGlite['query'];
  exec: PGlite['exec'];
}

const queryableOf = (target: PgliteLike): Queryable => ({
  query: async <T extends object>(sql: string, params: readonly unknown[] = []) => ({ rows: (await target.query<T>(sql, [...params])).rows }),
  exec: async (sql: string) => {
    await target.exec(sql);
  },
});

/** PGlite (real Postgres in WebAssembly) behind the app's Db interface. */
export function pgliteDb(pg: PGlite): Db {
  return {
    ...queryableOf(pg),
    transaction: (fn) => pg.transaction((tx) => fn(queryableOf(tx))),
    ping: async () => !pg.closed,
    close: () => pg.close(),
  };
}

/** A fresh, migrated, in-memory database. */
export async function testDb(): Promise<Db> {
  const db = pgliteDb(await PGlite.create());
  await migrate(db);
  return db;
}

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    env: 'test',
    port: 0,
    host: '127.0.0.1',
    trustProxyHops: 0,
    databaseUrl: 'pglite://memory',
    poolMax: 1,
    corsOrigins: ['https://flightdeck.example'],
    sessionTtlMs: 12 * 3_600_000,
    loginMaxFailures: 5,
    loginFailureWindowMs: 60 * 60_000,
    loginLockMs: 15 * 60_000,
    loginIpMaxFailures: 100,
    loginRatePerMinute: 1_000,
    logLevel: 'silent',
    poaAgent: { model: 'delulu-poa', toolId: 'delulu_poa', secret: 'flightdeck-test-secret-0123456789abcdef' },
    ...over,
  };
}

export async function addUser(db: Db, u: { username: string; password: string; role?: Role; personaId?: string | null; displayName?: string }): Promise<void> {
  const role = u.role ?? 'developer';
  const personaId = u.personaId !== undefined ? u.personaId : role === 'super_admin' ? null : u.username;
  await upsertSeatAccount(db, { username: u.username, displayName: u.displayName ?? u.username, role, personaId }, await hashPassword(u.password), false);
}

export async function testApp(deps: Partial<AppDeps> & { db: Db }): Promise<FastifyInstance> {
  return buildApp({ config: testConfig(), logger: false, ...deps });
}

export interface Answer<T = unknown> {
  status: number;
  body: { success: boolean; data?: T; error?: { code: string; message: string } };
}

export async function call<T = unknown>(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Answer<T>> {
  const res = await app.inject({
    method,
    url,
    headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
  });
  return { status: res.statusCode, body: res.json() };
}

export async function login(app: FastifyInstance, username: string, password: string): Promise<string> {
  const r = await call<{ token: string }>(app, 'POST', '/api/auth/login', { body: { username, password } });
  if (r.status !== 200 || !r.body.data) throw new Error(`login failed for ${username}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.token;
}
