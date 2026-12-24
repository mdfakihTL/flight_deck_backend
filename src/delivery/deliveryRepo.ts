import type { Queryable } from '../db/db.js';
import type { Role } from '../users/seats.js';
import type { Actor, AgentId, Approval, AskedBy, DocKind, Stage, StoryStatus, Via } from './deliveryRules.js';
import type { Facts } from './facts.js';
import type { Analysis } from './specs.js';

/** The case file in Postgres: requests, documents, questions, stories, messages and agent runs. */

export type RequestKind = 'change' | 'bug' | 'question';
export type Channel = 'email' | 'gchat' | 'request_app' | 'meeting_notes' | 'mochi' | 'tdrf' | 'jira' | 'codecommit' | 'alarm';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';
export type CandidateTag = 'exists' | 'partly' | 'requested' | 'new';
export interface Candidate {
  id: string;
  text: string;
  tag: CandidateTag;
  evidence: string;
  picked: boolean;
  /** The request it joins, when it was asked for already. */
  joins?: string;
}

export interface RequestRow {
  id: string;
  title: string;
  source_text: string;
  source_version: number;
  origin: Via;
  asked_by: number | null;
  asked_by_name: string;
  asked_by_account: string | null;
  asker_id: string;
  kind: RequestKind;
  channel: Channel;
  priority: Priority;
  dept: string;
  projects: string[];
  due_at: Date | null;
  pii_removed: number;
  candidates: Candidate[];
  stage: Stage;
  stage_since: Date;
  previous_stage: Stage | null;
  approvals: Approval[];
  on_hold: boolean;
  hold_reason: string | null;
  agents_on: boolean;
  busy_since: Date | null;
  busy_token: string | null;
  attempts: number;
  last_error: string | null;
  /** The BRD as data, from the Specs & Architect agent. */
  analysis: Analysis | null;
  /** What the other agents worked out, as data. */
  facts: Facts;
  builder: string | null;
  build_way: 'A' | 'B' | null;
  readback: 'none' | 'asked' | 'ready';
  branch: string | null;
  pull_url: string | null;
  merged: boolean;
  touched_by: string[];
  rework_count: number;
  outcome: string | null;
  split_from: string | null;
  /** The earlier request this one was merged with. */
  duplicate_of: string | null;
  /** The FlightDeck project it is about: a new one, or one FlightDeck made before. */
  project_id: string | null;
  jira_dirty: boolean;
  /** How often it changed for Jira: a push that read an older number leaves the request waiting. */
  jira_changes: number;
  created_at: Date;
  updated_at: Date;
}

const COLS = `id, title, source_text, source_version, origin, asked_by, asked_by_name, asked_by_account, asker_id, kind, channel, priority, dept, projects, due_at, pii_removed, candidates,
  stage, stage_since, previous_stage, approvals, on_hold, hold_reason, agents_on, busy_since, busy_token, attempts, last_error, analysis, facts, builder, build_way, readback, branch, pull_url, merged,
  touched_by, rework_count, outcome, split_from, duplicate_of, project_id::text AS project_id, jira_dirty, jira_changes, created_at, updated_at`;

export interface NewRequest {
  title: string;
  source: string;
  origin: Via;
  askedBy: number | null;
  askedByName: string;
  askedByAccount?: string;
  askerId: string;
  channel: Channel;
  priority: Priority;
  dept: string;
  projects: readonly string[];
  piiRemoved: number;
  key: string | null;
  /** A need split off from another request starts at research, with its own case file. */
  splitFrom?: string;
  stage?: Stage;
  candidates?: readonly Candidate[];
}

export async function insertRequest(db: Queryable, r: NewRequest): Promise<{ row: RequestRow; created: boolean }> {
  const { rows } = await db.query<RequestRow>(
    `INSERT INTO delivery_requests (title, source_text, origin, asked_by, asked_by_name, asked_by_account, asker_id, channel, priority, dept, projects, pii_removed, idempotency_key, split_from, stage, candidates, touched_by, due_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16::jsonb, jsonb_build_array($7::text), now() + interval '21 days')
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING ${COLS}`,
    [r.title, r.source, r.origin, r.askedBy, r.askedByName.slice(0, 120) || 'Somebody', r.askedByAccount ?? null, r.askerId, r.channel, r.priority, r.dept, JSON.stringify(r.projects), r.piiRemoved, r.key, r.splitFrom ?? null, r.stage ?? 'intake', JSON.stringify(r.candidates ?? [])],
  );
  if (rows[0]) return { row: rows[0], created: true };
  const there = (await db.query<RequestRow>(`SELECT ${COLS} FROM delivery_requests WHERE idempotency_key = $1`, [r.key])).rows[0];
  if (!there) throw new Error('insert returned no request');
  return { row: there, created: false };
}

export async function findRequest(db: Queryable, id: string, lock = false): Promise<RequestRow | null> {
  return (await db.query<RequestRow>(`SELECT ${COLS} FROM delivery_requests WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0] ?? null;
}

export async function listRequests(db: Queryable, onlyAskedBy: number | null, limit = 200): Promise<RequestRow[]> {
  const { rows } = await db.query<RequestRow>(
    `SELECT ${COLS} FROM delivery_requests WHERE $1::int IS NULL OR asked_by = $1 ORDER BY updated_at DESC LIMIT $2`,
    [onlyAskedBy, limit],
  );
  return rows;
}

const PATCHABLE = {
  title: '', source_text: '', source_version: '', kind: '', projects: '::jsonb', candidates: '::jsonb', stage: '', previous_stage: '', approvals: '::jsonb', on_hold: '', hold_reason: '', agents_on: '',
  busy_since: '', busy_token: '', attempts: '', last_error: '', analysis: '::jsonb', facts: '::jsonb', builder: '', build_way: '', readback: '', branch: '', pull_url: '', merged: '', touched_by: '::jsonb',
  rework_count: '', outcome: '', duplicate_of: '', project_id: '', jira_dirty: '', asked_by: '', asked_by_name: '', asker_id: '',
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
     WHERE id = $1 AND stage = $3 AND NOT on_hold AND agents_on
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
       AND (stage = ANY($1::text[]) OR (stage = 'h3' AND readback = 'asked')) AND agents_on AND attempts < $2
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
     FROM delivery_runs x JOIN delivery_requests r ON r.id = x.request_id WHERE NOT x.sub AND ${TODAY('x.created_at')}`,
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
  /** Asked by the same person as the request it is compared with. */
  own: boolean;
}

/** Earlier requests that share words with this one, best match first. */
export async function similarRequests(db: Queryable, id: string, query: string | null, limit = 4): Promise<PastRequest[]> {
  if (!query) return [];
  const { rows } = await db.query<{ id: string; title: string; stage: Stage; summary: string | null; own: boolean }>(
    `SELECT id, title, stage, coalesce(analysis->>'summary', facts->'research'->>'problem', left(source_text, 400)) AS summary,
       coalesce(asked_by = (SELECT asked_by FROM delivery_requests WHERE id = $1), FALSE) AS own FROM delivery_requests
     WHERE id <> $1 AND to_tsvector('english', title || ' ' || left(source_text, 20000)) @@ to_tsquery('english', $2)
     ORDER BY ts_rank(to_tsvector('english', title || ' ' || left(source_text, 20000)), to_tsquery('english', $2)) DESC, updated_at DESC LIMIT $3`,
    [id, query, limit],
  );
  return rows.map((r) => ({ id: r.id, title: r.title, stage: r.stage, own: r.own, summary: r.summary ?? '' }));
}

// ------------------------------------------------------------------ the case file: every message, in order

export type MsgType = 'HANDOFF' | 'READBACK' | 'CONFIRM' | 'CORRECT' | 'UNABLE' | 'WORKING' | 'DONE' | 'ACK' | 'HOLD' | 'RESUME' | 'ESCALATE' | 'DECISION' | 'COMMAND' | 'NOTE';
export type FeedTone = 'agent' | 'person' | 'system' | 'warn' | 'good' | 'bad';

export interface NewEvent {
  kind: string;
  type: MsgType;
  /** The ids the app uses: a seat, an agent, or fc for Flight Control. */
  from: string;
  to: string;
  text: string;
  tech?: string;
  /** Who it was, for the record and for Jira. */
  actor: 'agent' | 'flight_control' | Actor;
  name: string;
  fromStage?: Stage;
  toStage?: Stage;
  data?: Readonly<Record<string, unknown>>;
  /** Post this line as a comment on the Jira item too. */
  tellJira?: boolean;
  /** A line for the activity feed. */
  feed?: { tone: FeedTone; text: string };
}

export interface EventRow {
  id: string;
  request_id: string;
  at: Date;
  kind: string;
  msg_type: MsgType;
  from_id: string;
  to_id: string;
  tech: string | null;
  actor_type: 'person' | 'agent' | 'flight_control';
  actor_name: string;
  via: Via;
  text: string;
  from_stage: Stage | null;
  to_stage: Stage | null;
  data: Record<string, unknown> & { feed?: { tone: FeedTone; text: string } };
}

export async function addEvent(db: Queryable, requestId: string, e: NewEvent): Promise<void> {
  const person = typeof e.actor === 'object' ? e.actor : null;
  await db.query(
    `INSERT INTO delivery_events (request_id, kind, actor_type, actor_name, user_id, via, text, from_stage, to_stage, data, tell_jira, msg_type, from_id, to_id, tech)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15)`,
    [
      requestId, e.kind, person ? 'person' : e.actor, e.name.slice(0, 120), person?.user?.id ?? null, person?.via ?? 'flightdeck', e.text.slice(0, 2_000), e.fromStage ?? null, e.toStage ?? null,
      JSON.stringify({ ...e.data, ...(e.feed ? { feed: e.feed } : {}) }), e.tellJira ?? false, e.type, e.from, e.to, e.tech?.slice(0, 4_000) ?? null,
    ],
  );
}

const EVENT_COLS = 'id::text AS id, request_id, at, kind, msg_type, from_id, to_id, tech, actor_type, actor_name, via, text, from_stage, to_stage, data';

export async function listEvents(db: Queryable, requestId: string, limit = 500): Promise<EventRow[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT * FROM (SELECT ${EVENT_COLS}, delivery_events.id AS n FROM delivery_events WHERE request_id = $1 ORDER BY delivery_events.id DESC LIMIT $2) e ORDER BY n`,
    [requestId, limit],
  );
  return rows;
}

/** The last messages of many requests at once, oldest first. */
export async function lastEventsOf(db: Queryable, ids: readonly string[], each: number): Promise<EventRow[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT * FROM (SELECT ${EVENT_COLS}, delivery_events.id AS n, row_number() OVER (PARTITION BY request_id ORDER BY delivery_events.id DESC) AS nth FROM delivery_events WHERE request_id = ANY($1::text[])) e WHERE nth <= $2 ORDER BY n`,
    [[...ids], each],
  );
  return rows;
}

/** The newest lines for the activity feed. Only a person's own requests unless they see all. */
export async function feedEvents(db: Queryable, onlyAskedBy: number | null, limit = 60): Promise<EventRow[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT e.id::text AS id, e.request_id, e.at, e.kind, e.msg_type, e.from_id, e.to_id, e.tech, e.actor_type, e.actor_name, e.via, e.text, e.from_stage, e.to_stage, e.data
     FROM delivery_events e JOIN delivery_requests r ON r.id = e.request_id
     WHERE e.data ? 'feed' AND ($1::int IS NULL OR r.asked_by = $1) ORDER BY e.id DESC LIMIT $2`,
    [onlyAskedBy, limit],
  );
  return rows;
}

export interface NewAudit {
  actor: string;
  actorKind: 'person' | 'agent' | 'system';
  role?: Role;
  action: string;
  target?: string;
  level?: number;
  result: 'ok' | 'blocked' | 'pending' | 'undone';
  detail?: string;
  control?: string;
}
export interface AuditRow {
  id: string;
  at: Date;
  actor: string;
  actor_kind: NewAudit['actorKind'];
  role: Role | null;
  action: string;
  target: string | null;
  level: number | null;
  result: NewAudit['result'];
  detail: string | null;
  control: string | null;
}

export async function addAudit(db: Queryable, a: NewAudit): Promise<void> {
  await db.query('INSERT INTO delivery_audit (actor, actor_kind, role, action, target, level, result, detail, control) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
    a.actor, a.actorKind, a.role ?? null, a.action.slice(0, 200), a.target ?? null, a.level ?? null, a.result, a.detail?.slice(0, 600) ?? null, a.control ?? null,
  ]);
}

export async function recentAudit(db: Queryable, limit = 200): Promise<AuditRow[]> {
  return (await db.query<AuditRow>('SELECT id::text AS id, at, actor, actor_kind, role, action, target, level, result, detail, control FROM delivery_audit ORDER BY delivery_audit.id DESC LIMIT $1', [limit])).rows;
}

/** Counters of the whole black box. Everybody may see that it is there and that the safeguards hold. */
export async function auditTotals(db: Queryable): Promise<{ total: number; blocked: number; safeguards: number; decisions: number; byControl: { control: string; count: number }[] }> {
  const { rows } = await db.query<{ total: number; blocked: number; safeguards: number; decisions: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE result = 'blocked'))::int AS blocked, (count(*) FILTER (WHERE control IS NOT NULL))::int AS safeguards,
       (count(*) FILTER (WHERE actor_kind = 'person' AND result = 'ok' AND (action ~ '^H[0-6] ' OR action LIKE 'Answered%' OR action LIKE '/confirm%')))::int AS decisions FROM delivery_audit`,
  );
  const byControl = (await db.query<{ control: string; count: number }>('SELECT control, count(*)::int AS count FROM delivery_audit WHERE control IS NOT NULL GROUP BY control ORDER BY control')).rows;
  return { ...(rows[0] ?? { total: 0, blocked: 0, safeguards: 0, decisions: 0 }), byControl };
}

// ------------------------------------------------------------------ documents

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
  made_by: string;
  /** One line, for the lists. */
  preview: string;
  created_at: Date;
}

const DOC_COLS = 'id::text AS id, request_id, kind, version, title, format, body, meta, data, status, decided_by, decided_via, decided_at, note, made_by, preview, created_at';

/** The next version. An older draft nobody decided on is marked superseded. */
export async function insertDoc(db: Queryable, d: { requestId: string; kind: DocKind; title: string; format: 'markdown' | 'html'; body: string; preview: string; by: string; meta?: object; data?: object }): Promise<number> {
  await db.query("UPDATE delivery_documents SET status = 'superseded' WHERE request_id = $1 AND kind = $2 AND status IN ('draft', 'approved')", [d.requestId, d.kind]);
  const { rows } = await db.query<{ version: number }>(
    `INSERT INTO delivery_documents (request_id, kind, version, title, format, body, meta, data, made_by, preview)
     VALUES ($1, $2, (SELECT coalesce(max(version), 0) + 1 FROM delivery_documents WHERE request_id = $1 AND kind = $2), $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9) RETURNING version`,
    [d.requestId, d.kind, d.title.slice(0, 200), d.format, d.body, JSON.stringify(d.meta ?? {}), d.data ? JSON.stringify(d.data) : null, d.by, d.preview.replace(/\s+/g, ' ').slice(0, 300)],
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

export type DocCard = Omit<DocRow, 'body' | 'data' | 'meta'>;
/** What was made for many requests, without the texts themselves. */
export async function docCardsOf(db: Queryable, ids: readonly string[]): Promise<DocCard[]> {
  const { rows } = await db.query<DocCard>(
    `SELECT id::text AS id, request_id, kind, version, title, format, status, decided_by, decided_via, decided_at, note, made_by, preview, created_at FROM delivery_documents WHERE request_id = ANY($1::text[]) ORDER BY delivery_documents.id`,
    [[...ids]],
  );
  return rows;
}

export async function findDoc(db: Queryable, requestId: string, id: string): Promise<DocRow | null> {
  return (await db.query<DocRow>(`SELECT ${DOC_COLS} FROM delivery_documents WHERE request_id = $1 AND id = $2`, [requestId, id])).rows[0] ?? null;
}

/** What was made after a decision that was taken back: kept, and no longer what counts. */
export async function supersedeDocs(db: Queryable, requestId: string, kinds: readonly DocKind[]): Promise<void> {
  await db.query("UPDATE delivery_documents SET status = 'superseded' WHERE request_id = $1 AND kind = ANY($2::text[]) AND status IN ('draft', 'approved')", [requestId, [...kinds]]);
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
  stage: Stage;
  round: number;
  /** Marks a question Flight Control acts on itself, eg code_home. */
  decision: string | null;
  question: string;
  why: string;
  options: QuestionOption[];
  answer: GivenAnswer | null;
  answered_by: string | null;
  answered_via: Via | null;
  answered_at: Date | null;
  dropped: boolean;
  to_role: Role;
  from_agent: AgentId;
  created_at: Date;
}

const Q_COLS = 'id::text AS id, stage, round, decision, question, why, options, answer, answered_by, answered_via, answered_at, dropped, to_role, from_agent, created_at';

export interface NewQuestion {
  question: string;
  why?: string;
  options?: readonly string[];
  decision?: string;
  toRole: Role;
  from: AgentId;
}

/** An agent asks one thing at a time, and the request waits for it. */
export async function insertQuestion(db: Queryable, requestId: string, stage: Stage, q: NewQuestion): Promise<number> {
  const { rows } = await db.query<{ round: number }>(
    `INSERT INTO delivery_questions (request_id, stage, kind, round, round_title, seq, decision, question, why, options, multi, to_role, from_agent)
     VALUES ($1, $2, 'question', (SELECT coalesce(max(round), 0)::int + 1 FROM delivery_questions WHERE request_id = $1 AND stage = $2), '', 1, $3, $4, $5, $6::jsonb, FALSE, $7, $8) RETURNING round`,
    [requestId, stage, q.decision ?? null, q.question, q.why ?? '', JSON.stringify((q.options ?? []).map((label) => ({ label, description: '', recommended: false }))), q.toRole, q.from],
  );
  return rows[0]?.round ?? 1;
}

export async function openQuestionsOf(db: Queryable, ids: readonly string[]): Promise<(QuestionRow & { request_id: string })[]> {
  const { rows } = await db.query<QuestionRow & { request_id: string }>(`SELECT ${Q_COLS}, request_id FROM delivery_questions WHERE request_id = ANY($1::text[]) AND answered_at IS NULL AND NOT dropped ORDER BY delivery_questions.id`, [[...ids]]);
  return rows;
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

/** Sets the old stories aside for new ones. Those nobody saw outside go; those Jira or the code know are ended. Gives the last number in use. */
export async function clearStories(db: Queryable, requestId: string): Promise<number> {
  await db.query(
    `DELETE FROM delivery_stories s WHERE request_id = $1 AND NOT EXISTS (SELECT 1 FROM jira_links l WHERE l.request_id = s.request_id AND l.role = 'story' AND l.ref = s.ref)
       AND NOT EXISTS (SELECT 1 FROM delivery_code c WHERE c.request_id = s.request_id AND c.story_ref = s.ref)`,
    [requestId],
  );
  await db.query("UPDATE delivery_stories SET status = 'removed', updated_at = now() WHERE request_id = $1", [requestId]);
  return Math.max(0, ...(await listStories(db, requestId)).map((s) => Number(/^S(\d+)$/.exec(s.ref)?.[1] ?? 0)));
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
  tokens: number;
  cost: number;
  stage: Stage;
  /** Called by the main agent of the job, not by Flight Control. */
  sub: boolean;
  /** The main agent whose job it was. */
  lead: string;
}

export async function insertRun(db: Queryable, r: NewRun): Promise<void> {
  await db.query(
    `INSERT INTO delivery_runs (request_id, agent, job, status, prompt, reply, error, tries, memory, context, past, duration_ms, tools, tokens, cost, stage, sub, lead)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12, $13::jsonb, $14, $15, $16, $17, $18)`,
    [
      r.requestId, r.agent, r.job, r.status, r.prompt.slice(0, 120_000), r.reply.slice(0, 120_000), r.error ?? null, r.tries,
      r.memory ? JSON.stringify(r.memory) : null, r.context ? JSON.stringify(r.context) : null, r.past ? JSON.stringify(r.past) : null, Math.round(r.durationMs), JSON.stringify(r.tools ?? []), Math.round(r.tokens), r.cost, r.stage, r.sub, r.lead,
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
  tokens: number;
  sub: boolean;
  duration_ms: number;
  created_at: Date;
}

export async function listRuns(db: Queryable, requestId: string): Promise<RunRow[]> {
  const { rows } = await db.query<RunRow>(
    'SELECT id::text AS id, agent, job, status, error, tries, memory, context, past, tools, tokens, sub, duration_ms, created_at FROM delivery_runs WHERE request_id = $1 ORDER BY delivery_runs.id',
    [requestId],
  );
  return rows;
}
