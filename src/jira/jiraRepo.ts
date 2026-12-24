import type { Queryable } from '../db/db.js';
import { toPublicUser, type PublicUser, type UserRow } from '../users/usersRepo.js';
import type { Via } from '../delivery/deliveryRules.js';
import type { Category, JiraIssue } from './jiraClient.js';

/** What FlightDeck remembers about Jira: which item is what, what it last saw there, and whose account is whose seat. */

/** brd, design, design_questions and release are of the flow before this one (see isEarlier in gates.ts). */
export type LinkRole = 'root' | 'questions' | 'gate' | 'story' | 'brd' | 'design_questions' | 'design' | 'release';

export interface LinkRow {
  id: string;
  request_id: string;
  role: LinkRole;
  ref: string;
  issue_key: string | null;
  label: string;
  origin: Via;
  is_epic: boolean;
  category: Category;
  /** A move FlightDeck sent and has no answer to yet, and when. */
  moving_to: Category | null;
  moving_at: Date | null;
  /** That move aims at Cancelled, not at Done. Only means something while there is one. */
  moving_cancelled: boolean;
  /** When FlightDeck asked for this item to be made, until its key is known. */
  making_at: Date | null;
  status_name: string;
  summary: string;
  description: string;
  /** FlightDeck wrote the text and has not read back yet how Jira keeps it. */
  text_unread: boolean;
  shown_version: number;
  shown_at: Date | null;
  links_done: boolean;
  jira_updated: string;
  gone: boolean;
}

const COLS = `id::text AS id, request_id, role, ref, issue_key, label, origin, is_epic, category, moving_to, moving_at, moving_cancelled, making_at, status_name, summary, description, text_unread, shown_version, shown_at, links_done, jira_updated, gone`;

export async function linksOf(db: Queryable, requestId: string): Promise<LinkRow[]> {
  return (await db.query<LinkRow>(`SELECT ${COLS} FROM jira_links WHERE request_id = $1 ORDER BY jira_links.id`, [requestId])).rows;
}

export async function rootKeys(db: Queryable, requestIds: readonly string[]): Promise<Map<string, string>> {
  const { rows } = await db.query<{ request_id: string; issue_key: string }>(
    "SELECT request_id, issue_key FROM jira_links WHERE role = 'root' AND issue_key IS NOT NULL AND NOT gone AND request_id = ANY($1::text[])",
    [[...requestIds]],
  );
  return new Map(rows.map((r) => [r.request_id, r.issue_key]));
}

export async function linkByKey(db: Queryable, key: string): Promise<LinkRow | null> {
  return (await db.query<LinkRow>(`SELECT ${COLS} FROM jira_links WHERE issue_key = $1`, [key])).rows[0] ?? null;
}

export async function linkByLabels(db: Queryable, labels: readonly string[]): Promise<LinkRow | null> {
  return (await db.query<LinkRow>(`SELECT ${COLS} FROM jira_links WHERE label = ANY($1::text[]) LIMIT 1`, [[...labels]])).rows[0] ?? null;
}

/** Every item FlightDeck knows, with those it no longer finds in Jira. */
export async function allKeys(db: Queryable): Promise<LinkRow[]> {
  return (await db.query<LinkRow>(`SELECT ${COLS} FROM jira_links WHERE issue_key IS NOT NULL ORDER BY jira_links.id`)).rows;
}

/** Records that an item is about to be made (or, with a key, that it already exists). */
export async function addLink(
  db: Queryable,
  l: { requestId: string; role: LinkRole; ref: string; label: string; origin: Via; isEpic?: boolean; key?: string },
): Promise<LinkRow> {
  const { rows } = await db.query<LinkRow>(
    `INSERT INTO jira_links (request_id, role, ref, label, origin, is_epic, issue_key) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (request_id, role, ref) DO UPDATE SET issue_key = coalesce(jira_links.issue_key, EXCLUDED.issue_key) RETURNING ${COLS}`,
    [l.requestId, l.role, l.ref, l.label, l.origin, l.isEpic ?? false, l.key ?? null],
  );
  if (!rows[0]) throw new Error('insert returned no link');
  return rows[0];
}

const SETTABLE = ['issue_key', 'is_epic', 'category', 'moving_to', 'moving_at', 'moving_cancelled', 'making_at', 'status_name', 'summary', 'description', 'text_unread', 'shown_version', 'shown_at', 'links_done', 'jira_updated', 'gone'] as const;
export type LinkPatch = Partial<Pick<LinkRow, (typeof SETTABLE)[number]>>;

export async function patchLink(db: Queryable, id: string, patch: LinkPatch): Promise<void> {
  const keys = SETTABLE.filter((k) => patch[k] !== undefined);
  if (keys.length === 0) return;
  await db.query(`UPDATE jira_links SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...keys.map((k) => patch[k])]);
}

/** What Jira shows now, as the state both sides agree on. Only a pull may say this: it has dealt with every difference. */
export const seenNow = (i: JiraIssue): LinkPatch => ({ category: i.category, status_name: i.statusName, summary: i.summary, description: i.description, text_unread: false, jira_updated: i.updated });

export async function removeLink(db: Queryable, id: string): Promise<void> {
  await db.query('DELETE FROM jira_links WHERE id = $1', [id]);
}

// ------------------------------------------------------------------ comments and files, each handled once

export async function commentsSeen(db: Queryable, ids: readonly string[]): Promise<Set<string>> {
  const { rows } = await db.query<{ comment_id: string }>('SELECT comment_id FROM jira_comments WHERE comment_id = ANY($1::text[])', [[...ids]]);
  return new Set(rows.map((r) => r.comment_id));
}

/** False when it was already there: somebody else handled it. */
export async function markComment(db: Queryable, id: string, linkId: string): Promise<boolean> {
  const { rows } = await db.query<{ comment_id: string }>('INSERT INTO jira_comments (comment_id, link_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING comment_id', [id, linkId]);
  return rows.length > 0;
}

export interface FileRow {
  direction: 'in' | 'out';
  name: string;
  jira_id: string;
}

export async function filesOf(db: Queryable, linkId: string): Promise<FileRow[]> {
  return (await db.query<FileRow>('SELECT direction, name, jira_id FROM jira_files WHERE link_id = $1', [linkId])).rows;
}

export async function markFile(db: Queryable, linkId: string, f: FileRow): Promise<void> {
  await db.query('INSERT INTO jira_files (link_id, direction, name, jira_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [linkId, f.direction, f.name, f.jira_id]);
}

// ------------------------------------------------------------------ lines and requests waiting for Jira

export interface WaitingLine {
  id: string;
  actor_name: string;
  actor_type: string;
  text: string;
}

export async function linesForJira(db: Queryable, requestId: string): Promise<WaitingLine[]> {
  return (await db.query<WaitingLine>('SELECT id::text AS id, actor_name, actor_type, text FROM delivery_events WHERE request_id = $1 AND tell_jira AND jira_comment IS NULL ORDER BY delivery_events.id', [requestId])).rows;
}

/** The comments that are lines of this request's history. */
export async function toldComments(db: Queryable, requestId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ jira_comment: string }>('SELECT jira_comment FROM delivery_events WHERE request_id = $1 AND jira_comment IS NOT NULL', [requestId]);
  return new Set(rows.map((r) => r.jira_comment));
}

export async function lineTold(db: Queryable, eventId: string, commentId: string): Promise<void> {
  await db.query('UPDATE delivery_events SET jira_comment = $2 WHERE id = $1', [eventId, commentId]);
}

export interface Waiting {
  id: string;
  /** How often it changed: the same number means nothing happened since. */
  changes: number;
}

/** Requests Jira has to be told about. Those in `resting` are left out until they change. */
export async function dirtyRequests(db: Queryable, resting: readonly Waiting[] = [], limit = 50): Promise<Waiting[]> {
  const { rows } = await db.query<Waiting>(
    `SELECT id, jira_changes AS changes FROM delivery_requests r
     WHERE jira_dirty AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::int[]) AS q (id, changes) WHERE q.id = r.id AND q.changes = r.jira_changes)
     ORDER BY updated_at LIMIT $1`,
    [limit, resting.map((x) => x.id), resting.map((x) => x.changes)],
  );
  return rows;
}

/** Jira has to be put right about this request. */
export async function setDirty(db: Queryable, id: string): Promise<void> {
  await db.query('UPDATE delivery_requests SET jira_dirty = TRUE, jira_changes = jira_changes + 1 WHERE id = $1', [id]);
}

/** Jira shows the request as it was at this count. A change made while the push ran keeps it waiting; so does a push that never finished. */
export async function clearDirty(db: Queryable, id: string, changes: number): Promise<void> {
  await db.query('UPDATE delivery_requests SET jira_dirty = FALSE WHERE id = $1 AND jira_changes = $2', [id, changes]);
}

// ------------------------------------------------------------------ people

export interface LinkedPerson {
  accountId: string;
  jiraName: string;
  user: PublicUser;
}

type PersonRow = Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'persona_id'> & { account_id: string; jira_name: string };
const PEOPLE = `SELECT p.account_id, p.display_name AS jira_name, u.id, u.username, u.display_name, u.role, u.persona_id
  FROM jira_people p JOIN users u ON u.id = p.user_id WHERE u.active`;
const toLinked = (r: PersonRow): LinkedPerson => ({ accountId: r.account_id, jiraName: r.jira_name, user: toPublicUser(r) });

export async function linkedPeople(db: Queryable): Promise<LinkedPerson[]> {
  return (await db.query<PersonRow>(`${PEOPLE} ORDER BY p.display_name`)).rows.map(toLinked);
}

export async function linkedPerson(db: Queryable, accountId: string): Promise<LinkedPerson | null> {
  const row = (await db.query<PersonRow>(`${PEOPLE} AND p.account_id = $1`, [accountId])).rows[0];
  return row ? toLinked(row) : null;
}

export async function hasJiraAccount(db: Queryable, userId: number): Promise<boolean> {
  return (await db.query('SELECT 1 FROM jira_people WHERE user_id = $1 LIMIT 1', [userId])).rows.length > 0;
}

/**
 * Links an account to a seat (or, with null, unlinks it). What this account asked for in Jira follows it every time,
 * also when a wrong link is put right: who asked decides who may not approve.
 */
export async function linkPerson(db: Queryable, accountId: string, name: string, userId: number | null, by: number): Promise<void> {
  if (userId === null) {
    await db.query('DELETE FROM jira_people WHERE account_id = $1', [accountId]);
    await db.query('UPDATE delivery_requests SET asked_by = NULL WHERE asked_by_account = $1', [accountId]);
    return;
  }
  await db.query(
    `INSERT INTO jira_people (account_id, display_name, user_id, linked_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE SET display_name = EXCLUDED.display_name, user_id = EXCLUDED.user_id, linked_by = EXCLUDED.linked_by, linked_at = now()`,
    [accountId, name.slice(0, 200), userId, by],
  );
  await db.query('UPDATE delivery_requests SET asked_by = $2 WHERE asked_by_account = $1', [accountId, userId]);
}

// ------------------------------------------------------------------ the sync's own state

export interface SyncRow {
  project_key: string;
  joined_at: Date;
  last_ok_at: Date | null;
  last_full_at: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
}

const SYNC_COLS = 'project_key, joined_at, last_ok_at, last_full_at, last_error, last_error_at';

export async function syncState(db: Queryable, key: string): Promise<SyncRow | null> {
  return (await db.query<SyncRow>(`SELECT ${SYNC_COLS} FROM jira_sync WHERE project_key = $1`, [key])).rows[0] ?? null;
}

/** Whoever holds the lease syncs; a server that died holding it loses it after a few minutes. */
export async function takeLease(db: Queryable, key: string, token: string, seconds: number): Promise<SyncRow | null> {
  await db.query('INSERT INTO jira_sync (project_key) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
  const { rows } = await db.query<SyncRow>(
    `UPDATE jira_sync SET lease_token = $2, lease_until = now() + make_interval(secs => $3::double precision)
     WHERE project_key = $1 AND (lease_until IS NULL OR lease_until < now() OR lease_token = $2) RETURNING ${SYNC_COLS}`,
    [key, token, seconds],
  );
  return rows[0] ?? null;
}

export async function endLease(db: Queryable, key: string, token: string, result: { startedAt: Date; full: boolean; pulled: boolean; error: string | null }): Promise<void> {
  await db.query(
    `UPDATE jira_sync SET lease_token = NULL, lease_until = NULL,
       last_ok_at = CASE WHEN $3::boolean THEN $4::timestamptz ELSE last_ok_at END,
       last_full_at = CASE WHEN $3::boolean AND $5::boolean THEN $4::timestamptz ELSE last_full_at END,
       last_error = $6, last_error_at = CASE WHEN $6::text IS NULL THEN last_error_at ELSE now() END
     WHERE project_key = $1 AND lease_token = $2`,
    [key, token, result.pulled, result.startedAt, result.full, result.error],
  );
}
