import type { Queryable } from '../db/db.js';

/** FlightDeck's record of the requests its people raised to POA: who asked, and the last status seen. */

export interface PoaRequestRow {
  request_id: string;
  title: string;
  asked_by: number | null;
  asked_by_name: string;
  status: string;
  stage: string;
  summary: string;
  needs_people: boolean;
  created_at: Date;
  seen_at: Date;
}

export interface PoaRequest {
  requestId: string;
  title: string;
  askedBy: number | null;
  askedByName: string;
  status: string;
  stage: string;
  summary: string;
  needsPeople: boolean;
  createdAt: string;
  seenAt: string;
}

export const toPoaRequest = (r: PoaRequestRow): PoaRequest => ({
  requestId: r.request_id,
  title: r.title,
  askedBy: r.asked_by,
  askedByName: r.asked_by_name,
  status: r.status,
  stage: r.stage,
  summary: r.summary,
  needsPeople: r.needs_people,
  createdAt: new Date(r.created_at).toISOString(),
  seenAt: new Date(r.seen_at).toISOString(),
});

const COLS = 'request_id, title, asked_by, asked_by_name, status, stage, summary, needs_people, created_at, seen_at';

export async function insertPoaRequest(
  db: Queryable,
  r: { requestId: string; title: string; askedBy: number; askedByName: string; status: string; stage: string; summary: string },
): Promise<PoaRequest> {
  const { rows } = await db.query<PoaRequestRow>(
    `INSERT INTO poa_requests (request_id, title, asked_by, asked_by_name, status, stage, summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (request_id) DO UPDATE SET status = EXCLUDED.status, stage = EXCLUDED.stage, summary = EXCLUDED.summary, seen_at = now()
     RETURNING ${COLS}`,
    [r.requestId, r.title.slice(0, 200), r.askedBy, r.askedByName.slice(0, 120), r.status.slice(0, 60), r.stage.slice(0, 120), r.summary.slice(0, 1000)],
  );
  return toPoaRequest(rows[0]!);
}

export async function findPoaRequest(db: Queryable, requestId: string): Promise<PoaRequest | undefined> {
  const { rows } = await db.query<PoaRequestRow>(`SELECT ${COLS} FROM poa_requests WHERE request_id = $1`, [requestId]);
  return rows[0] ? toPoaRequest(rows[0]) : undefined;
}

/** Newest first: everyone's for people who see every request, otherwise only the caller's own. */
export async function listPoaRequests(db: Queryable, onlyAskedBy: number | null, limit = 100): Promise<PoaRequest[]> {
  const { rows } = onlyAskedBy === null
    ? await db.query<PoaRequestRow>(`SELECT ${COLS} FROM poa_requests ORDER BY created_at DESC LIMIT $1`, [limit])
    : await db.query<PoaRequestRow>(`SELECT ${COLS} FROM poa_requests WHERE asked_by = $1 ORDER BY created_at DESC LIMIT $2`, [onlyAskedBy, limit]);
  return rows.map(toPoaRequest);
}

export async function notePoaStatus(
  db: Queryable,
  requestId: string,
  s: { status: string; stage: string; summary: string; needsPeople: boolean },
): Promise<void> {
  await db.query(
    'UPDATE poa_requests SET status = $2, stage = $3, summary = $4, needs_people = $5, seen_at = now() WHERE request_id = $1',
    [requestId, s.status.slice(0, 60), s.stage.slice(0, 120), s.summary.slice(0, 1000), s.needsPeople],
  );
}
