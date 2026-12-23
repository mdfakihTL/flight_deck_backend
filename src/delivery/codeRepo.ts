import type { Queryable } from '../db/db.js';
import type { CodeFile } from './coder.js';
import type { Actor, StoryStatus, Via } from './deliveryRules.js';
import type { Findings, TestResult, Verdict } from './tester.js';

/** The code of a story, version by version, and the smoke and load tests of a request. */

export type CodeStatus = 'asked' | 'written' | 'checked' | 'approved' | 'changes_requested' | 'stopped';

export interface CodeRow {
  id: string;
  request_id: string;
  story_ref: string;
  version: number;
  status: CodeStatus;
  auto_round: number;
  feedback: string;
  summary: string;
  notes: string[];
  files: CodeFile[];
  covers: { criterion: number; test: string }[];
  packages: { name: string; why: string }[];
  base_commit: string;
  verdict: Verdict | null;
  findings: Findings | null;
  hidden_results: TestResult[] | null;
  asked_by: number | null;
  asked_by_name: string;
  decided_by: string | null;
  decided_via: Via | null;
  decided_at: Date | null;
  note: string | null;
  pull_url: string | null;
  created_at: Date;
  checked_at: Date | null;
}

const COLS = `id::text AS id, request_id, story_ref, version, status, auto_round, feedback, summary, notes, files, covers, packages, base_commit, verdict, findings, hidden_results,
  asked_by, asked_by_name, decided_by, decided_via, decided_at, note, pull_url, created_at, checked_at`;

export async function listCode(db: Queryable, requestId: string): Promise<CodeRow[]> {
  return (await db.query<CodeRow>(`SELECT ${COLS} FROM delivery_code WHERE request_id = $1 ORDER BY delivery_code.id`, [requestId])).rows;
}

export async function latestCode(db: Queryable, requestId: string, ref: string): Promise<CodeRow | null> {
  return (await db.query<CodeRow>(`SELECT ${COLS} FROM delivery_code WHERE request_id = $1 AND story_ref = $2 ORDER BY version DESC LIMIT 1`, [requestId, ref])).rows[0] ?? null;
}

/** The oldest code an agent is due on. A story a person finished or dropped meanwhile needs none. */
export async function dueCode(db: Queryable, requestId: string): Promise<CodeRow | null> {
  const { rows } = await db.query<CodeRow>(
    `SELECT ${COLS} FROM delivery_code c WHERE request_id = $1 AND status IN ('asked', 'written')
       AND EXISTS (SELECT 1 FROM delivery_stories s WHERE s.request_id = c.request_id AND s.ref = c.story_ref AND s.status IN ('todo', 'doing'))
     ORDER BY c.id LIMIT 1`,
    [requestId],
  );
  return rows[0] ?? null;
}

/** SQL: when the last job of a request began. `busy_since` is no answer: a running job renews it. */
export const lastStart = (requestId: 'c.request_id' | 'r.id'): string => `(SELECT max(e.at) FROM delivery_events e WHERE e.request_id = ${requestId} AND e.kind = 'started')`;

/** For many requests at once: which of them wait for an agent to write or check code. */
export async function dueCodeOf(db: Queryable, ids: readonly string[]): Promise<Map<string, { ref: string; status: CodeStatus; since: Date }>> {
  const { rows } = await db.query<{ request_id: string; story_ref: string; status: CodeStatus; since: Date }>(
    `SELECT DISTINCT ON (c.request_id) c.request_id, c.story_ref, c.status, GREATEST(c.created_at, ${lastStart('c.request_id')}) AS since FROM delivery_code c JOIN delivery_stories s ON s.request_id = c.request_id AND s.ref = c.story_ref
     WHERE c.request_id = ANY($1::text[]) AND c.status IN ('asked', 'written') AND s.status IN ('todo', 'doing') ORDER BY c.request_id, c.id`,
    [[...ids]],
  );
  return new Map(rows.map((r) => [r.request_id, { ref: r.story_ref, status: r.status, since: r.since }]));
}

export async function askCode(db: Queryable, c: { requestId: string; ref: string; feedback: string; askedBy: number | null; askedByName: string; autoRound: number }): Promise<number> {
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO delivery_code (request_id, story_ref, version, feedback, asked_by, asked_by_name, auto_round)
     VALUES ($1, $2, (SELECT coalesce(max(version), 0) + 1 FROM delivery_code WHERE request_id = $1 AND story_ref = $2), $3, $4, $5, $6) RETURNING version`,
    [c.requestId, c.ref, c.feedback.slice(0, 6_000), c.askedBy, c.askedByName.slice(0, 120), c.autoRound],
  );
  return rows[0]?.version ?? 1;
}

export async function saveCode(db: Queryable, id: string, c: Pick<CodeRow, 'summary' | 'notes' | 'files' | 'covers' | 'packages' | 'base_commit'>): Promise<void> {
  await db.query(
    "UPDATE delivery_code SET status = 'written', summary = $2, notes = $3::jsonb, files = $4::jsonb, covers = $5::jsonb, packages = $6::jsonb, base_commit = $7 WHERE id = $1",
    [id, c.summary, JSON.stringify(c.notes), JSON.stringify(c.files), JSON.stringify(c.covers), JSON.stringify(c.packages), c.base_commit],
  );
}

export async function saveCheck(db: Queryable, id: string, status: 'checked' | 'changes_requested', c: { verdict: Verdict; findings: Findings; results: readonly TestResult[] }): Promise<void> {
  await db.query('UPDATE delivery_code SET status = $2, verdict = $3, findings = $4::jsonb, hidden_results = $5::jsonb, checked_at = now() WHERE id = $1', [id, status, c.verdict, JSON.stringify(c.findings), JSON.stringify(c.results)]);
}

export async function decideCodeRow(db: Queryable, id: string, status: 'approved' | 'changes_requested' | 'stopped', actor: Actor, note: string): Promise<void> {
  await db.query('UPDATE delivery_code SET status = $2, decided_by = $3, decided_via = $4, decided_at = now(), note = $5 WHERE id = $1', [id, status, actor.name, actor.via, note || null]);
}

export async function savePull(db: Queryable, id: string, url: string): Promise<void> {
  await db.query('UPDATE delivery_code SET pull_url = $2 WHERE id = $1', [id, url]);
}

/** A story whose code is wanted, as it stands now, locked by its request. */
export const isOpenStory = (s: { status: StoryStatus }): boolean => s.status === 'todo' || s.status === 'doing';

// ------------------------------------------------------------------ smoke and load tests of a test site

export interface CheckRow {
  id: string;
  kind: 'smoke' | 'load';
  target: string;
  passed: boolean;
  result: Record<string, unknown>;
  run_by: string;
  created_at: Date;
}

export async function insertCheck(db: Queryable, requestId: string, c: { kind: CheckRow['kind']; target: string; passed: boolean; result: object; runBy: string }): Promise<void> {
  await db.query('INSERT INTO delivery_checks (request_id, kind, target, passed, result, run_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [requestId, c.kind, c.target, c.passed, JSON.stringify(c.result), c.runBy]);
}

export async function listChecks(db: Queryable, requestId: string, limit = 20): Promise<CheckRow[]> {
  const { rows } = await db.query<CheckRow>('SELECT id::text AS id, kind, target, passed, result, run_by, created_at FROM delivery_checks WHERE request_id = $1 ORDER BY delivery_checks.id DESC LIMIT $2', [requestId, limit]);
  return rows;
}

/** The newest smoke test of every site it was run on. */
export async function lastSmokes(db: Queryable, requestId: string): Promise<Pick<CheckRow, 'target' | 'passed' | 'created_at'>[]> {
  const { rows } = await db.query<Pick<CheckRow, 'target' | 'passed' | 'created_at'>>(
    "SELECT DISTINCT ON (target) target, passed, created_at FROM delivery_checks WHERE request_id = $1 AND kind = 'smoke' ORDER BY target, id DESC",
    [requestId],
  );
  return rows;
}
