import type { Queryable } from '../db/db.js';
import type { CodeStatus } from './codeRepo.js';
import type { DocKind } from './deliveryRepo.js';
import type { Actor } from './deliveryRules.js';

/** What taking an approval back changes in the case file. Nothing people have seen is deleted: it is set aside. */

/** Kinds of history lines by people that change nothing an approval stands on. */
const TAKES_NOTHING_AWAY = ['comment', 'held', 'resumed', 'retried', 'asked_again', 'jira_gone', 'jira_back', 'smoke_test', 'load_test'] as const;

/** The first thing a person did on this request after the newest line their page showed. */
export async function doneSince(db: Queryable, requestId: string, seen: string): Promise<{ actor_name: string; text: string } | null> {
  const { rows } = await db.query<{ actor_name: string; text: string }>(
    `SELECT actor_name, text FROM delivery_events WHERE request_id = $1 AND id > $2::bigint AND actor_type = 'person' AND NOT (kind = ANY($3::text[])) ORDER BY id LIMIT 1`,
    [requestId, seen, [...TAKES_NOTHING_AWAY]],
  );
  return rows[0] ?? null;
}

/**
 * The same for something written in Jira, which is read later than it was written: the first thing a person did here
 * after that moment. What this person did in Jira meanwhile was read in the order they did it, so only an approval
 * they took back already counts of that. With a story named: only what was done to that story.
 */
export async function doneAfter(db: Queryable, requestId: string, at: Date, actor: Actor, ref?: string): Promise<{ actor_name: string; text: string } | null> {
  const { rows } = await db.query<{ actor_name: string; text: string }>(
    `SELECT actor_name, text FROM delivery_events
     WHERE request_id = $1 AND at > $2::timestamptz AND actor_type = 'person' AND NOT (kind = ANY($3::text[]))
       AND (kind = 'taken_back' OR via <> 'jira' OR user_id IS DISTINCT FROM $4::int) AND ($5::text IS NULL OR data->>'ref' = $5) ORDER BY id LIMIT 1`,
    [requestId, at, [...TAKES_NOTHING_AWAY], actor.user?.id ?? null, ref ?? null],
  );
  return rows[0] ?? null;
}

/** The approval of this story's code was taken back after that moment. */
export async function codeBackAfter(db: Queryable, requestId: string, ref: string, at: Date): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM delivery_events WHERE request_id = $1 AND kind = 'taken_back' AND data->>'ref' = $2 AND at > $3::timestamptz LIMIT 1", [requestId, ref, at]);
  return rows.length > 0;
}

/** The story went with an approval that was taken back. Before build they are deleted and their numbers used again, so only a step back from build counts. */
export async function wentWithApproval(db: Queryable, requestId: string, ref: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM delivery_events WHERE request_id = $1 AND kind = 'taken_back' AND from_stage = 'build' AND data->'stories' @> to_jsonb($2::text) LIMIT 1", [requestId, ref]);
  return rows.length > 0;
}

/** The newest version waits for a decision again, as if nobody had decided. */
export async function undecideDoc(db: Queryable, requestId: string, kind: DocKind): Promise<void> {
  await db.query(
    `UPDATE delivery_documents SET status = 'draft', decided_by = NULL, decided_via = NULL, decided_at = NULL, note = NULL
     WHERE request_id = $1 AND kind = $2 AND status = 'approved' AND version = (SELECT max(version) FROM delivery_documents WHERE request_id = $1 AND kind = $2)`,
    [requestId, kind],
  );
}

export async function setDocsAside(db: Queryable, requestId: string, kinds: readonly DocKind[]): Promise<void> {
  await db.query("UPDATE delivery_documents SET status = 'superseded' WHERE request_id = $1 AND kind = ANY($2::text[]) AND status IN ('draft', 'approved')", [requestId, [...kinds]]);
}

/** The design interview starts over. The answers stay in the history; the decisions people made are kept apart. */
export async function dropInterview(db: Queryable, requestId: string): Promise<void> {
  await db.query("UPDATE delivery_questions SET dropped = TRUE WHERE request_id = $1 AND stage = 'interview'", [requestId]);
}

/** Stories that were never shown for building, here or in Jira. */
export async function deleteStories(db: Queryable, requestId: string, refs: readonly string[]): Promise<void> {
  await db.query('DELETE FROM delivery_stories WHERE request_id = $1 AND ref = ANY($2::text[])', [requestId, [...refs]]);
}

/** Stories people could already work on, and their code: out of the way, but there to look up. */
export async function setStoriesAside(db: Queryable, requestId: string, refs: readonly string[], actor: Actor): Promise<void> {
  await db.query("UPDATE delivery_stories SET status = 'removed', updated_at = now() WHERE request_id = $1 AND ref = ANY($2::text[])", [requestId, [...refs]]);
  await stopCodeOf(db, requestId, refs, ['asked', 'written', 'checked', 'approved'], actor);
}

/** The agents stop on these stories, and what they wrote is not used. */
export async function stopCodeOf(db: Queryable, requestId: string, refs: readonly string[], statuses: readonly CodeStatus[], actor: Actor): Promise<void> {
  await db.query(
    `UPDATE delivery_code SET status = 'stopped', decided_by = $3, decided_via = $4, decided_at = now()
     WHERE request_id = $1 AND story_ref = ANY($2::text[]) AND status = ANY($5::text[])`,
    [requestId, [...refs], actor.name, actor.via, [...statuses]],
  );
}

/** Approved code waits for a review again. */
export async function undecideCode(db: Queryable, codeId: string): Promise<void> {
  await db.query("UPDATE delivery_code SET status = 'checked', decided_by = NULL, decided_via = NULL, decided_at = NULL, note = NULL WHERE id = $1", [codeId]);
}
