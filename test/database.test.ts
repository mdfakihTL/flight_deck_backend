import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyPassword } from '../src/auth/password.js';
import { createSession, findSessionUser, purgeOldSessions, revokeUserSessions } from '../src/auth/sessionsRepo.js';
import { hashToken, newSessionToken } from '../src/auth/tokens.js';
import { createPgDb, type Db } from '../src/db/db.js';
import { migrate, MIGRATIONS_DIR } from '../src/db/migrate.js';
import { generateCredentials } from '../src/users/credentialsFile.js';
import { seedAccounts } from '../src/users/seed.js';
import { SEAT_ACCOUNTS } from '../src/users/seats.js';
import { countUsers, findUserByUsername, listAccounts, setPassword } from '../src/users/usersRepo.js';
import { pgliteDb, testDb } from './helpers.js';

const ALL_MIGRATIONS = ['001_init.sql', '002_radar.sql', '003_radar_starter.sql', '004_radar_clear_starter.sql', '005_radar_automations.sql', '006_radar_context.sql', '007_radar_news.sql', '008_architecture.sql', '009_poa.sql', '009_radar_schedule.sql', '010_app_settings.sql', '011_delivery.sql', '012_crew.sql', '013_code_homes.sql', '014_jira_cancelled.sql', '015_app_looks.sql', '016_flow.sql', '017_runs_on.sql'];

describe('migrations', () => {
  it('apply once, in order, and a second run does nothing', async () => {
    const db = pgliteDb(await PGlite.create());
    const first = await migrate(db);
    expect(first.applied).toEqual(ALL_MIGRATIONS);
    expect(await migrate(db)).toEqual({ applied: [], alreadyApplied: ALL_MIGRATIONS.length });
    await db.close();
    // It starts its database in the test itself, so it gets the time a hook gets.
  }, 60_000);

  it('roll a broken migration back and name it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-mig-'));
    await writeFile(join(dir, '001_ok.sql'), 'CREATE TABLE a (id int);');
    await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE b (id int); SELECT nope_nope();');
    await writeFile(join(dir, 'notes.txt'), 'ignored');
    const db = pgliteDb(await PGlite.create());
    await expect(migrate(db, dir)).rejects.toThrow(/Migration 002_bad.sql failed/);
    const { rows } = await db.query<{ name: string }>('SELECT name FROM schema_migrations');
    expect(rows.map((r) => r.name)).toEqual(['001_ok.sql']);
    const b = await db.query<{ t: string | null }>("SELECT to_regclass('b')::text AS t");
    expect(b.rows[0]?.t).toBeNull();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('clear the Radar starter rows (004) without touching what a person scored or added', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-mig-'));
    const take = (f: string) => copyFile(join(MIGRATIONS_DIR, f), join(dir, f));
    for (const f of ['001_init.sql', '002_radar.sql', '003_radar_starter.sql']) await take(f);
    const db = pgliteDb(await PGlite.create());
    await migrate(db, dir);
    const user = await db.query<{ id: number }>(
      "INSERT INTO users (username, display_name, role, persona_id, password_hash) VALUES ('superadmin', 'S', 'super_admin', NULL, 'x') RETURNING id",
    );
    const by = user.rows[0]?.id;
    await db.query("UPDATE radar_ideas SET sample = FALSE WHERE id = 'employer-desk'");
    await db.query("INSERT INTO radar_ideas (id, title, kind, scout, created_by) VALUES ('mentors-ab12', 'Mentors', 'gap', 'inside', $1)", [by]);
    await db.query(
      "INSERT INTO radar_signals (id, watch, tone, headline, means, source_name, source_url, on_label, published_at, idea_id, created_by) VALUES ('mine-ab12', 'M4', 'watch', 'H', 'M', 'S', 'https://x.in', '1 Dec 2026', now(), 'pwdu-kit', $1)",
      [by],
    );
    await db.query("INSERT INTO radar_runs (idea_id, job, agent, status) VALUES ('content-qa', 'memory', NULL, 'ok')");
    await take('004_radar_clear_starter.sql');
    expect((await migrate(db, dir)).applied).toEqual(['004_radar_clear_starter.sql']);
    const ideas = await db.query<{ id: string }>('SELECT id FROM radar_ideas ORDER BY id');
    expect(ideas.rows.map((r) => r.id)).toEqual(['employer-desk', 'mentors-ab12']);
    const signals = await db.query<{ id: string; idea_id: string | null }>('SELECT id, idea_id FROM radar_signals');
    expect(signals.rows).toEqual([{ id: 'mine-ab12', idea_id: null }]);
    const runs = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM radar_runs');
    expect(runs.rows[0]?.n).toBe(0);
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuse an account whose seat does not fit its role, or a bad username', async () => {
    const db = await testDb();
    const insert = (u: string, role: string, persona: string | null) =>
      db.query('INSERT INTO users (username, display_name, role, persona_id, password_hash) VALUES ($1, $1, $2, $3, $4)', [u, role, persona, 'x']);
    await expect(insert('boss', 'super_admin', 'sam')).rejects.toThrow();
    await expect(insert('dev', 'developer', null)).rejects.toThrow();
    await expect(insert('Bad Name', 'developer', 'kabir')).rejects.toThrow();
    await expect(insert('owner', 'owner', 'kabir')).rejects.toThrow();
    await insert('dev', 'developer', 'kabir');
    expect(await countUsers(db)).toBe(1);
    await db.close();
  });
});

describe('seeding the accounts', () => {
  let db: Db;
  beforeAll(async () => {
    db = await testDb();
  });
  afterAll(async () => {
    await db.close();
  });

  it('creates every seat and the super admin with hashed passwords, and keeps passwords on a re-run', async () => {
    const creds = generateCredentials();
    expect(await seedAccounts(db, creds.accounts, false)).toEqual({ created: SEAT_ACCOUNTS.map((a) => a.username), updated: [] });
    const asha = await findUserByUsername(db, 'asha');
    expect(asha?.password_hash).toMatch(/^scrypt\$/);
    expect(await verifyPassword(creds.accounts[0]?.password ?? '', asha?.password_hash ?? '')).toBe(true);

    const other = generateCredentials();
    expect((await seedAccounts(db, other.accounts, false)).updated).toHaveLength(12);
    expect(await verifyPassword(creds.accounts[0]?.password ?? '', (await findUserByUsername(db, 'asha'))?.password_hash ?? '')).toBe(true);

    const asha2 = await findUserByUsername(db, 'asha');
    const token = newSessionToken();
    await createSession(db, { userId: asha2?.id ?? 0, tokenHash: hashToken(token), ttlMs: 60_000 });
    await seedAccounts(db, other.accounts, true);
    expect(await verifyPassword(other.accounts[0]?.password ?? '', (await findUserByUsername(db, 'asha'))?.password_hash ?? '')).toBe(true);
    expect(await findSessionUser(db, hashToken(token))).toBeNull();

    const all = await listAccounts(db);
    expect(all.filter((a) => a.superAdmin).map((a) => a.username)).toEqual(['superadmin']);
  });

  it('changes one password and signs that account out everywhere', async () => {
    const user = await findUserByUsername(db, 'kabir');
    if (!user) throw new Error('seed first');
    const t = newSessionToken();
    await createSession(db, { userId: user.id, tokenHash: hashToken(t), ttlMs: 60_000 });
    expect(await findSessionUser(db, hashToken(t))).not.toBeNull();
    expect(await setPassword(db, 'kabir', 'scrypt$15$8$1$x$y')).toBe(user.id);
    expect(await revokeUserSessions(db, user.id)).toBe(1);
    expect(await findSessionUser(db, hashToken(t))).toBeNull();
    expect(await setPassword(db, 'nobody', 'x')).toBeNull();
    await db.query("UPDATE sessions SET expires_at = now() - interval '8 days'");
    await purgeOldSessions(db);
    expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions')).rows[0]?.n).toBe(0);
  });
});

describe('the production driver (node-postgres) against a real Postgres wire protocol', () => {
  let pg: PGlite;
  let server: PGLiteSocketServer;
  let db: Db;
  const port = 54_000 + Math.floor(Math.random() * 1_000);

  beforeAll(async () => {
    pg = await PGlite.create();
    server = new PGLiteSocketServer({ db: pg, port, host: '127.0.0.1', maxConnections: 4 });
    await server.start();
    db = createPgDb({ connectionString: `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`, max: 2 });
  });
  afterAll(async () => {
    await db.close();
    await server.stop();
    await pg.close();
  });

  it('migrates under the advisory lock, runs transactions, and rolls back on error', async () => {
    expect(await db.ping()).toBe(true);
    expect((await migrate(db)).applied).toEqual(ALL_MIGRATIONS);
    await seedAccounts(db, generateCredentials().accounts.slice(0, 2), false);
    expect(await countUsers(db)).toBe(2);
    await expect(
      db.transaction(async (tx) => {
        await tx.query("UPDATE users SET display_name = 'changed' WHERE username = 'asha'");
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect((await findUserByUsername(db, 'asha'))?.display_name).toBe('Asha Menon');
    const user = await findUserByUsername(db, 'asha');
    const s = await createSession(db, { userId: user?.id ?? 0, tokenHash: hashToken(newSessionToken()), ttlMs: 60_000, ip: '1.2.3.4', userAgent: 'test' });
    expect(s.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});
