import type { Queryable } from '../db/db.js';
import { SUPER_ADMIN, type Role, type SeatAccount } from './seats.js';

/** Data access for accounts. Every value is a bound parameter. */

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  persona_id: string | null;
  password_hash: string;
  active: boolean;
  /** Worked out by Postgres against its own clock. */
  locked: boolean;
  locked_until: Date | null;
}

/** What the API ever says about an account. Never the hash. */
export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  personaId: string | null;
  superAdmin: boolean;
}

export function toPublicUser(row: Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'persona_id'>): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    personaId: row.persona_id,
    superAdmin: row.role === SUPER_ADMIN,
  };
}

const USER_COLUMNS = `id, username, display_name, role, persona_id, password_hash, active, locked_until,
  (locked_until IS NOT NULL AND locked_until > now()) AS locked`;

export async function findUserByUsername(db: Queryable, username: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE username = $1`, [username]);
  return rows[0] ?? null;
}

/** An account somebody can sign in with, by its number. */
export async function findPublicUser(db: Queryable, id: number): Promise<PublicUser | null> {
  const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1 AND active`, [id]);
  return rows[0] ? toPublicUser(rows[0]) : null;
}

/** The account that sits in a seat. */
export async function findPublicUserBySeat(db: Queryable, personaId: string): Promise<PublicUser | null> {
  const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE persona_id = $1 AND active`, [personaId]);
  return rows[0] ? toPublicUser(rows[0]) : null;
}

const WINDOW = "($3::bigint * interval '1 millisecond')";

/**
 * Books one sign-in attempt before the password is checked, in one atomic UPDATE, so guesses sent
 * in parallel cannot slip past the limit. Failures older than windowMs no longer count. False when
 * the account is locked or its attempts are used up.
 */
export async function reserveLoginAttempt(db: Queryable, id: number, maxFailures: number, windowMs: number): Promise<boolean> {
  const stale = `(last_failed_at IS NULL OR last_failed_at < now() - ${WINDOW})`;
  const { rows } = await db.query<{ id: number }>(
    `UPDATE users SET
       failed_logins  = CASE WHEN ${stale} THEN 1 ELSE failed_logins + 1 END,
       last_failed_at = now(),
       updated_at     = now()
     WHERE id = $1
       AND (locked_until IS NULL OR locked_until <= now())
       AND (failed_logins < $2 OR ${stale})
     RETURNING id`,
    [id, maxFailures, windowMs],
  );
  return rows.length > 0;
}

/** The booked attempt had a wrong password. At the limit the account locks for lockMs and the count starts again. */
/** The stored hash for one active account, to check its current password. */
export async function findPasswordHash(db: Queryable, id: number): Promise<string | null> {
  const { rows } = await db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1 AND active', [id]);
  return rows[0]?.password_hash ?? null;
}

export async function recordFailedLogin(db: Queryable, id: number, maxFailures: number, lockMs: number): Promise<{ locked: boolean }> {
  const { rows } = await db.query<{ locked: boolean }>(
    `UPDATE users SET
       locked_until  = CASE WHEN failed_logins >= $2 THEN now() + ($3::bigint * interval '1 millisecond') ELSE locked_until END,
       failed_logins = CASE WHEN failed_logins >= $2 THEN 0 ELSE failed_logins END,
       updated_at    = now()
     WHERE id = $1
     RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS locked`,
    [id, maxFailures, lockMs],
  );
  return { locked: rows[0]?.locked ?? false };
}

export async function recordSuccessfulLogin(db: Queryable, id: number): Promise<void> {
  await db.query(
    'UPDATE users SET failed_logins = 0, last_failed_at = NULL, locked_until = NULL, last_login_at = now(), updated_at = now() WHERE id = $1',
    [id],
  );
}

/**
 * Creates the seat's account, or updates its name, role and seat. The password is set only on
 * create, unless resetPassword is true (then the lock and failure count clear too).
 */
export async function upsertSeatAccount(
  db: Queryable,
  account: SeatAccount,
  passwordHash: string,
  resetPassword: boolean,
): Promise<{ id: number; outcome: 'created' | 'updated' }> {
  const { rows } = await db.query<{ id: number; created: boolean }>(
    `INSERT INTO users (username, display_name, role, persona_id, password_hash)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (username) DO UPDATE SET
       display_name        = EXCLUDED.display_name,
       role                = EXCLUDED.role,
       persona_id          = EXCLUDED.persona_id,
       password_hash       = CASE WHEN $6::boolean THEN EXCLUDED.password_hash ELSE users.password_hash END,
       password_changed_at = CASE WHEN $6::boolean THEN now() ELSE users.password_changed_at END,
       failed_logins       = CASE WHEN $6::boolean THEN 0 ELSE users.failed_logins END,
       last_failed_at      = CASE WHEN $6::boolean THEN NULL ELSE users.last_failed_at END,
       locked_until        = CASE WHEN $6::boolean THEN NULL ELSE users.locked_until END,
       updated_at          = now()
     RETURNING id, (xmax = 0) AS created`,
    [account.username, account.displayName, account.role, account.personaId, passwordHash, resetPassword],
  );
  const row = rows[0];
  if (!row) throw new Error(`Account ${account.username} was not saved.`);
  return { id: row.id, outcome: row.created ? 'created' : 'updated' };
}

/** New password for one account; clears its lock. Returns the account id, or null if there is no such account. */
export async function setPassword(db: Queryable, username: string, passwordHash: string): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>(
    `UPDATE users SET password_hash = $2, password_changed_at = now(), failed_logins = 0, last_failed_at = NULL, locked_until = NULL, updated_at = now()
     WHERE username = $1 RETURNING id`,
    [username, passwordHash],
  );
  return rows[0]?.id ?? null;
}

export interface AccountSummary extends PublicUser {
  active: boolean;
  locked: boolean;
  lastLoginAt: string | null;
}

/** Every account, for the super admin. No hashes. */
export async function listAccounts(db: Queryable): Promise<AccountSummary[]> {
  const { rows } = await db.query<Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'persona_id' | 'active' | 'locked'> & { last_login_at: Date | null }>(
    `SELECT id, username, display_name, role, persona_id, active, last_login_at,
            (locked_until IS NOT NULL AND locked_until > now()) AS locked
       FROM users ORDER BY id`,
  );
  return rows.map((r) => ({
    ...toPublicUser(r),
    active: r.active,
    locked: r.locked,
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
  }));
}

export async function countUsers(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM users');
  return rows[0]?.n ?? 0;
}
