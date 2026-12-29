import type { Queryable } from '../db/db.js';
import type { CodeFile } from './coder.js';
import type { Via } from './deliveryRules.js';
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

/** The oldest code the Coding agent still has to write. A story dropped meanwhile needs none. */
export async function dueCode(db: Queryable, requestId: string): Promise<CodeRow | null> {
  const { rows } = await db.query<CodeRow>(
    `SELECT ${COLS} FROM delivery_code c WHERE request_id = $1 AND status = 'asked'
       AND EXISTS (SELECT 1 FROM delivery_stories s WHERE s.request_id = c.request_id AND s.ref = c.story_ref AND s.status <> 'removed')
     ORDER BY c.id LIMIT 1`,
    [requestId],
  );
  return rows[0] ?? null;
}

export async function askCode(db: Queryable, c: { requestId: string; ref: string; feedback: string; askedBy: number | null; askedByName: string; autoRound: number }): Promise<number> {
  // A version nobody checked yet is overtaken: only the newest one is read against the tests.
  await db.query("UPDATE delivery_code SET status = 'changes_requested' WHERE request_id = $1 AND story_ref = $2 AND status IN ('asked', 'written')", [c.requestId, c.ref]);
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

/** Versions that do not count any more: the story is written again from the start. */
export async function setAside(db: Queryable, ids: readonly string[]): Promise<void> {
  await db.query("UPDATE delivery_code SET status = 'stopped' WHERE id = ANY($1::bigint[])", [[...ids]]);
}

export async function saveCheck(db: Queryable, id: string, status: 'checked' | 'changes_requested' | 'approved', c: { verdict: Verdict; findings: Findings; results: readonly TestResult[] }): Promise<void> {
  await db.query('UPDATE delivery_code SET status = $2, verdict = $3, findings = $4::jsonb, hidden_results = $5::jsonb, checked_at = now() WHERE id = $1', [id, status, c.verdict, JSON.stringify(c.findings), JSON.stringify(c.results)]);
}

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
