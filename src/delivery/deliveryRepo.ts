import type { Queryable } from '../db/db.js';
import type { Actor, AskedBy, Stage, StoryStatus, Via } from './deliveryRules.js';
import type { Analysis } from './poa.js';
import type { DesignState } from './architect.js';

/** The case file in Postgres: requests, documents, questions, stories, events and agent runs. */

export interface RequestRow {
  id: string;
  title: string;
  source_text: string;
  source_version: number;
  origin: Via;
  asked_by: number | null;
  asked_by_name: string;
  asked_by_account: string | null;
  stage: Stage;
  stage_since: Date;
  previous_stage: Stage | null;
  on_hold: boolean;
  busy_since: Date | null;
  busy_token: string | null;
  attempts: number;
  last_error: string | null;
  analysis: Analysis | null;
  clarify_rounds: number;
  needs_design: boolean | null;
  design: Partial<DesignState>;
  /** The earlier request this one turned out to repeat. */
  duplicate_of: string | null;
  /** The FlightDeck project it is about: a new one, or one FlightDeck made before. */
  project_id: string | null;
  jira_dirty: boolean;
  /** How often it changed for Jira: a push that read an older number leaves the request waiting. */
  jira_changes: number;
  created_at: Date;
  updated_at: Date;
}

const COLS = `id, title, source_text, source_version, origin, asked_by, asked_by_name, asked_by_account, stage, stage_since, previous_stage, on_hold,
  busy_since, busy_token, attempts, last_error, analysis, clarify_rounds, needs_design, design, duplicate_of, project_id::text AS project_id, jira_dirty, jira_changes, created_at, updated_at`;

export async function insertRequest(
  db: Queryable,
  r: { title: string; source: string; origin: Via; askedBy: number | null; askedByName: string; askedByAccount?: string; key: string | null },
): Promise<{ row: RequestRow; created: boolean }> {
  const { rows } = await db.query<RequestRow>(
    `INSERT INTO delivery_requests (title, source_text, origin, asked_by, asked_by_name, idempotency_key, asked_by_account)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING ${COLS}`,
    [r.title, r.source, r.origin, r.askedBy, r.askedByName.slice(0, 120), r.key, r.askedByAccount ?? null],
  );
  if (rows[0]) return { row: rows[0], created: true };
  const again = await db.query<RequestRow>(`SELECT ${COLS} FROM delivery_requests WHERE idempotency_key = $1`, [r.key]);
  if (!again.rows[0]) throw new Error('insert returned no request');
  return { row: again.rows[0], created: false };
}

export async function findRequest(db: Queryable, id: string, lock = false): Promise<RequestRow | null> {
  const { rows } = await db.query<RequestRow>(`SELECT ${COLS} FROM delivery_requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] ?? null;
}

export async function listRequests(db: Queryable, onlyAskedBy: number | null, limit = 200): Promise<RequestRow[]> {
  const { rows } = await db.query<RequestRow>(
    `SELECT ${COLS} FROM delivery_requests WHERE $1::int IS NULL OR asked_by = $1 ORDER BY updated_at DESC LIMIT $2`,
    [onlyAskedBy, limit],
  );
  return rows;
}

const PATCHABLE = {
  title: '', source_text: '', source_version: '', stage: '', previous_stage: '', on_hold: '', busy_since: '', busy_token: '', attempts: '',
  last_error: '', analysis: '::jsonb', clarify_rounds: '', needs_design: '', design: '::jsonb', duplicate_of: '', project_id: '', jira_dirty: '', asked_by: '', asked_by_name: '',
} as const;
export type RequestPatch = Partial<Pick<RequestRow, keyof typeof PATCHABLE>>;

/** Only the named columns change. A new stage also starts its clock and clears the last failure. */
export async function patchRequest(db: Queryable, id: string, patch: RequestPatch): Promise<void> {
  const keys = (Object.keys(patch) as (keyof typeof PATCHABLE)[]).filter((k) => k in PATCHABLE);
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}${PATCHABLE[k]}`);
  const values = keys.map((k) => (PATCHABLE[k] === '::jsonb' && patch[k] !== null ? JSON.stringify(patch[k]) : patch[k]));
  const stage = `${patch.stage !== undefined ? ', stage_since = now()' : ''}${patch.jira_dirty ? ', jira_changes = jira_changes + 1' : ''}`;
  await db.query(`UPDATE delivery_requests SET ${sets.join(', ')}, updated_at = now()${stage} WHERE id = $1`, [id, ...values]);
}

/** Claims the request for one agent job. Null when another job is out, it is on hold, or its stage has moved on. */
export async function claimJob(db: Queryable, id: string, token: string, stage: Stage, staleMs: number): Promise<RequestRow | null> {
  const { rows } = await db.query<RequestRow>(
    `UPDATE delivery_requests SET busy_since = now(), busy_token = $2, last_error = NULL
     WHERE id = $1 AND stage = $3 AND NOT on_hold
       AND (busy_since IS NULL OR busy_since < now() - make_interval(secs => $4::double precision / 1000))
     RETURNING ${COLS}`,
    [id, token, stage, staleMs],
  );
  return rows[0] ?? null;
}

/** The job is still being worked on. */
export async function beatJob(db: Queryable, id: string, token: string): Promise<void> {
  await db.query('UPDATE delivery_requests SET busy_since = now() WHERE id = $1 AND busy_token = $2', [id, token]);
}

/** Gives claimed requests back, unfinished: their jobs' answers will not be used. */
export async function releaseJobs(db: Queryable, tokens: readonly string[]): Promise<void> {
  await db.query('UPDATE delivery_requests SET busy_since = NULL, busy_token = NULL WHERE busy_token = ANY($1::text[])', [[...tokens]]);
}

/** Requests in an agent's stage with nobody working on them: after a restart, a hold or a lost job. */
export async function listIdle(db: Queryable, stages: readonly Stage[], maxAttempts: number, staleMs: number): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM delivery_requests r WHERE NOT on_hold
       AND (stage = ANY($1::text[]) OR (stage = 'build' AND EXISTS (
         SELECT 1 FROM delivery_code c JOIN delivery_stories s ON s.request_id = c.request_id AND s.ref = c.story_ref
         WHERE c.request_id = r.id AND c.status IN ('asked', 'written') AND s.status IN ('todo', 'doing')))) AND attempts < $2
       AND (busy_since IS NULL OR busy_since < now() - make_interval(secs => $3::double precision / 1000))
       AND NOT EXISTS (SELECT 1 FROM delivery_questions q WHERE q.request_id = r.id AND q.stage = r.stage AND q.answered_at IS NULL AND NOT q.dropped)
     ORDER BY updated_at LIMIT 500`,
    [[...stages], maxAttempts, staleMs],
  );
  return rows.map((r) => r.id);
}

const TODAY = (column: string): string => `(${column} AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date`;

const BY_PERSON = '((r.asked_by IS NOT NULL AND r.asked_by = $1) OR (r.asked_by_account IS NOT NULL AND r.asked_by_account = $2))';

/** Requests raised today: by everybody, and by this person (their seat or their Jira account). */
export async function raisedToday(db: Queryable, p: AskedBy): Promise<{ all: number; person: number }> {
  const { rows } = await db.query<{ all: number; person: number }>(
    `SELECT count(*)::int AS all, (count(*) FILTER (WHERE ${BY_PERSON}))::int AS person FROM delivery_requests r WHERE ${TODAY('r.created_at')}`,
    [p.asked_by, p.asked_by_account],
  );
  return rows[0] ?? { all: 0, person: 0 };
}

/** Agent jobs done today: for everybody, for the person who asked for this request, and for the request itself. */
export async function runsToday(db: Queryable, about: AskedBy & { id: string }): Promise<{ all: number; person: number; request: number }> {
  const { rows } = await db.query<{ all: number; person: number; request: number }>(
    `SELECT count(*)::int AS all, (count(*) FILTER (WHERE ${BY_PERSON}))::int AS person, (count(*) FILTER (WHERE x.request_id = $3))::int AS request
     FROM delivery_runs x JOIN delivery_requests r ON r.id = x.request_id WHERE ${TODAY('x.created_at')}`,
    [about.asked_by, about.asked_by_account, about.id],
  );
  return rows[0] ?? { all: 0, person: 0, request: 0 };
}

// ------------------------------------------------------------------ past requests (the pipeline's own memory)

export interface PastRequest {
  id: string;
  title: string;
  stage: Stage;
  summary: string;
  decisions: string[];
  /** Asked by the same person as the request it is compared with. */
  own: boolean;
}

/** Earlier requests that share words with this one, best match first, with what was decided on them. */
export async function similarRequests(db: Queryable, id: string, query: string | null, limit = 4): Promise<PastRequest[]> {
  if (!query) return [];
  const { rows } = await db.query<{ id: string; title: string; stage: Stage; analysis: Analysis | null; design: Partial<DesignState>; own: boolean }>(
    `SELECT id, title, stage, analysis, design, coalesce(asked_by = (SELECT asked_by FROM delivery_requests WHERE id = $1), FALSE) AS own FROM delivery_requests
     WHERE id <> $1 AND to_tsvector('english', title || ' ' || left(source_text, 20000)) @@ to_tsquery('english', $2)
     ORDER BY ts_rank(to_tsvector('english', title || ' ' || left(source_text, 20000)), to_tsquery('english', $2)) DESC, updated_at DESC LIMIT $3`,
    [id, query, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    stage: r.stage,
    own: r.own,
    summary: r.analysis?.summary ?? '',
    // Only decisions a person confirmed are worth repeating to the next design.
    decisions: r.design.confirmed ? (r.design.decisions ?? []).filter((d) => d.by === 'person').map((d) => `${d.name}: ${d.choice}`).slice(0, 8) : [],
  }));
}

// ------------------------------------------------------------------ events

export interface NewEvent {
  kind: string;
  text: string;
  actor: 'agent' | 'flight_control' | Actor;
  agentName?: string;
  from?: Stage;
  to?: Stage;
  data?: Readonly<Record<string, unknown>>;
  /** Post this line as a comment on the Jira item too. */
  tellJira?: boolean;
}

export interface EventRow {
  id: string;
  request_id: string;
  at: Date;
  kind: string;
  actor_type: 'person' | 'agent' | 'flight_control';
  actor_name: string;
  via: Via;
  text: string;
  from_stage: Stage | null;
  to_stage: Stage | null;
  data: Record<string, unknown>;
}

export async function addEvent(db: Queryable, requestId: string, e: NewEvent): Promise<void> {
  const person = typeof e.actor === 'object' ? e.actor : null;
  const type = person ? 'person' : (e.actor as string);
  const name = person ? person.name : e.actor === 'agent' ? (e.agentName ?? 'Agent') : 'Flight Control';
  await db.query(
    `INSERT INTO delivery_events (request_id, kind, actor_type, actor_name, user_id, via, text, from_stage, to_stage, data, tell_jira)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
    [requestId, e.kind, type, name, person?.user?.id ?? null, person?.via ?? 'flightdeck', e.text.slice(0, 2000), e.from ?? null, e.to ?? null, JSON.stringify(e.data ?? {}), e.tellJira ?? false],
  );
}

const EVENT_COLS = 'id::text AS id, request_id, at, kind, actor_type, actor_name, via, text, from_stage, to_stage, data';

export async function listEvents(db: Queryable, requestId: string, limit = 500): Promise<EventRow[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT * FROM (SELECT ${EVENT_COLS}, delivery_events.id AS n FROM delivery_events WHERE request_id = $1 ORDER BY delivery_events.id DESC LIMIT $2) e ORDER BY n`,
    [requestId, limit],
  );
  return rows;
}

/** What a story was before its item went away in Jira. Null when that is not why it is out: a person removed it, or went back a step, or it is not. */
export async function storyBeforeAway(db: Queryable, requestId: string, ref: string): Promise<StoryStatus | null> {
  const { rows } = await db.query<{ was: StoryStatus | null }>(
    `SELECT CASE WHEN data->>'away' = 'true' THEN data->>'from' END AS was FROM delivery_events
     WHERE request_id = $1 AND ((kind = 'story_moved' AND data->>'ref' = $2) OR (kind = 'taken_back' AND data->'stories' @> to_jsonb($2::text))) ORDER BY id DESC LIMIT 1`,
    [requestId, ref],
  );
  return rows[0]?.was ?? null;
}

/** The newest lines across requests, for the activity feed. Only a person's own requests unless they see all. */
export async function recentEvents(db: Queryable, onlyAskedBy: number | null, limit = 100): Promise<(EventRow & { title: string })[]> {
  const { rows } = await db.query<EventRow & { title: string }>(
    `SELECT e.id::text AS id, e.request_id, e.at, e.kind, e.actor_type, e.actor_name, e.via, e.text, e.from_stage, e.to_stage, e.data, r.title
     FROM delivery_events e JOIN delivery_requests r ON r.id = e.request_id
     WHERE $1::int IS NULL OR r.asked_by = $1 ORDER BY e.id DESC LIMIT $2`,
    [onlyAskedBy, limit],
  );
  return rows;
}

// ------------------------------------------------------------------ documents

export type DocKind = 'brd' | 'mockup' | 'architecture' | 'test_plan' | 'release_plan';

export interface DocRow {
  id: string;
  request_id: string;
  kind: DocKind;
  version: number;
  title: string;
  format: 'markdown' | 'html';
  body: string;
  meta: Record<string, unknown>;
  /** The document as data. The hidden tests are in it, so it never leaves the server. */
  data: unknown;
  status: 'draft' | 'approved' | 'changes_requested' | 'superseded';
  decided_by: string | null;
  decided_via: Via | null;
  decided_at: Date | null;
  note: string | null;
  created_at: Date;
}

const DOC_COLS = 'id::text AS id, request_id, kind, version, title, format, body, meta, data, status, decided_by, decided_via, decided_at, note, created_at';

/** The next version. An older draft nobody decided on is marked superseded. */
export async function insertDoc(db: Queryable, d: { requestId: string; kind: DocKind; title: string; format: 'markdown' | 'html'; body: string; meta?: object; data?: object }): Promise<number> {
  await db.query("UPDATE delivery_documents SET status = 'superseded' WHERE request_id = $1 AND kind = $2 AND status IN ('draft', 'approved')", [d.requestId, d.kind]);
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO delivery_documents (request_id, kind, version, title, format, body, meta, data)
     VALUES ($1, $2, (SELECT coalesce(max(version), 0) + 1 FROM delivery_documents WHERE request_id = $1 AND kind = $2), $3, $4, $5, $6::jsonb, $7::jsonb) RETURNING version`,
    [d.requestId, d.kind, d.title.slice(0, 200), d.format, d.body, JSON.stringify(d.meta ?? {}), d.data ? JSON.stringify(d.data) : null],
  );
  return rows[0]?.version ?? 1;
}

export async function latestDoc(db: Queryable, requestId: string, kind: DocKind): Promise<DocRow | null> {
  const { rows } = await db.query<DocRow>(`SELECT ${DOC_COLS} FROM delivery_documents WHERE request_id = $1 AND kind = $2 ORDER BY version DESC LIMIT 1`, [requestId, kind]);
  return rows[0] ?? null;
}

export async function listDocs(db: Queryable, requestId: string): Promise<DocRow[]> {
  const { rows } = await db.query<DocRow>(`SELECT ${DOC_COLS} FROM delivery_documents WHERE request_id = $1 ORDER BY created_at DESC, delivery_documents.id DESC`, [requestId]);
  return rows;
}

export async function decideDoc(db: Queryable, requestId: string, kind: DocKind, version: number, status: 'approved' | 'changes_requested', actor: Actor, note: string): Promise<void> {
  await db.query(
    'UPDATE delivery_documents SET status = $4, decided_by = $5, decided_via = $6, decided_at = now(), note = $7 WHERE request_id = $1 AND kind = $2 AND version = $3',
    [requestId, kind, version, status, actor.name, actor.via, note || null],
  );
}

// ------------------------------------------------------------------ questions

export interface QuestionOption {
  label: string;
  description: string;
  recommended: boolean;
}

export interface GivenAnswer {
  selected: string[];
  other?: string;
  /** Taken from the agent's recommendation without a person choosing it one by one. */
  byDefault?: boolean;
}

export interface QuestionRow {
  id: string;
  stage: 'clarify' | 'interview';
  kind: 'question' | 'readback';
  round: number;
  round_title: string;
  seq: number;
  decision: string | null;
  question: string;
  why: string;
  options: QuestionOption[];
  multi: boolean;
  answer: GivenAnswer | null;
  answered_by: string | null;
  answered_via: Via | null;
  answered_at: Date | null;
  dropped: boolean;
}

const Q_COLS = 'id::text AS id, stage, kind, round, round_title, seq, decision, question, why, options, multi, answer, answered_by, answered_via, answered_at, dropped';

export interface NewQuestion {
  question: string;
  why?: string;
  options?: QuestionOption[];
  multi?: boolean;
  decision?: string;
}

export async function insertRound(
  db: Queryable,
  requestId: string,
  stage: 'clarify' | 'interview',
  kind: 'question' | 'readback',
  title: string,
  questions: readonly NewQuestion[],
): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT coalesce(max(round), 0)::int + 1 AS n FROM delivery_questions WHERE request_id = $1 AND stage = $2', [requestId, stage]);
  const round = rows[0]?.n ?? 1;
  for (const [i, q] of questions.entries()) {
    await db.query(
      `INSERT INTO delivery_questions (request_id, stage, kind, round, round_title, seq, decision, question, why, options, multi)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
      [requestId, stage, kind, round, title.slice(0, 120), i + 1, q.decision ?? null, q.question, q.why ?? '', JSON.stringify(q.options ?? []), q.multi ?? false],
    );
  }
  return round;
}

/** The questions that count. `all` adds the dropped ones, which Jira may still show. */
export async function listQuestions(db: Queryable, requestId: string, all = false): Promise<QuestionRow[]> {
  const { rows } = await db.query<QuestionRow>(`SELECT ${Q_COLS} FROM delivery_questions WHERE request_id = $1 AND ($2::boolean OR NOT dropped) ORDER BY delivery_questions.id`, [requestId, all]);
  return rows;
}

export const openQuestions = (all: readonly QuestionRow[]): QuestionRow[] => all.filter((q) => q.answered_at === null && !q.dropped);

export async function saveAnswer(db: Queryable, id: string, answer: GivenAnswer, actor: Actor): Promise<void> {
  await db.query('UPDATE delivery_questions SET answer = $2::jsonb, answered_by = $3, answered_via = $4, answered_at = now() WHERE id = $1 AND answered_at IS NULL', [
    id, JSON.stringify(answer), actor.name, actor.via,
  ]);
}

/** Questions that no longer matter: what was asked changed. They stay on record, so a round's number is never used twice. */
export async function dropOpenQuestions(db: Queryable, requestId: string): Promise<void> {
  await db.query('UPDATE delivery_questions SET dropped = TRUE WHERE request_id = $1 AND answered_at IS NULL', [requestId]);
}

// ------------------------------------------------------------------ stories

export interface StoryDetail {
  description?: string;
  project?: string;
  size?: string;
  requirements?: string[];
  acceptance?: string[];
  tests?: string[];
  dependsOn?: string[];
}

export interface StoryRow {
  id: string;
  request_id: string;
  ref: string;
  title: string;
  detail: StoryDetail;
  status: StoryStatus;
  origin: Via;
  updated_at: Date;
}

const S_COLS = 'id::text AS id, request_id, ref, title, detail, status, origin, updated_at';

export async function listStories(db: Queryable, requestId: string): Promise<StoryRow[]> {
  const { rows } = await db.query<StoryRow>(`SELECT ${S_COLS} FROM delivery_stories WHERE request_id = $1 ORDER BY delivery_stories.id`, [requestId]);
  return rows;
}

export async function insertStory(db: Queryable, requestId: string, s: { ref: string; title: string; detail: StoryDetail; origin: Via; status?: StoryStatus }): Promise<void> {
  await db.query(
    `INSERT INTO delivery_stories (request_id, ref, title, detail, origin, status) VALUES ($1, $2, $3, $4::jsonb, $5, $6) ON CONFLICT (request_id, ref) DO NOTHING`,
    [requestId, s.ref, s.title.slice(0, 250), JSON.stringify(s.detail), s.origin, s.status ?? 'todo'],
  );
}

export async function updateStory(db: Queryable, requestId: string, ref: string, patch: { status?: StoryStatus; title?: string }): Promise<void> {
  await db.query('UPDATE delivery_stories SET status = coalesce($3, status), title = coalesce($4, title), updated_at = now() WHERE request_id = $1 AND ref = $2', [
    requestId, ref, patch.status ?? null, patch.title?.slice(0, 250) ?? null,
  ]);
}

// ------------------------------------------------------------------ runs

export interface NewRun {
  requestId: string;
  agent: string;
  job: string;
  status: 'ok' | 'error' | 'not_used';
  prompt: string;
  reply: string;
  error?: string;
  tries: number;
  memory?: object | null;
  context?: object | null;
  past?: object | null;
  tools?: readonly object[];
  durationMs: number;
}

export async function insertRun(db: Queryable, r: NewRun): Promise<void> {
  await db.query(
    `INSERT INTO delivery_runs (request_id, agent, job, status, prompt, reply, error, tries, memory, context, past, duration_ms, tools)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12, $13::jsonb)`,
    [
      r.requestId, r.agent, r.job, r.status, r.prompt.slice(0, 120_000), r.reply.slice(0, 120_000), r.error ?? null, r.tries,
      r.memory ? JSON.stringify(r.memory) : null, r.context ? JSON.stringify(r.context) : null, r.past ? JSON.stringify(r.past) : null, Math.round(r.durationMs), JSON.stringify(r.tools ?? []),
    ],
  );
}

export interface RunRow {
  id: string;
  agent: string;
  job: string;
  status: 'ok' | 'error' | 'not_used';
  error: string | null;
  tries: number;
  memory: Record<string, unknown> | null;
  context: Record<string, unknown> | null;
  past: Record<string, unknown> | null;
  tools: { tool: string; input: string; ok: boolean; chars: number; ms: number }[] | null;
  duration_ms: number;
  created_at: Date;
}

export async function listRuns(db: Queryable, requestId: string): Promise<RunRow[]> {
  const { rows } = await db.query<RunRow>(
    'SELECT id::text AS id, agent, job, status, error, tries, memory, context, past, tools, duration_ms, created_at FROM delivery_runs WHERE request_id = $1 ORDER BY delivery_runs.id',
    [requestId],
  );
  return rows;
}
