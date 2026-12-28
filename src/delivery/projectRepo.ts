import type { Queryable } from '../db/db.js';
import type { HomeId, MadeRepository } from './codeHost.js';
import type { RunsOn } from './runsOn.js';

/** FlightDeck's own record of projects: where each one's code lives, and what happened to it. */

export interface ProjectRow {
  id: string;
  name: string;
  about: string;
  home: HomeId;
  /** Where it runs once it is released. Null: nobody was asked yet. */
  runs_on: RunsOn | null;
  /** Null until the repository is made. */
  repo: string | null;
  url: string | null;
  base_branch: string | null;
  /** Its own mark, so its repository is told apart from one that another FlightDeck made. */
  tag: string;
  first_request: string | null;
  chosen_by: string;
  made_by: string | null;
  made_at: Date | null;
  /** The team's own project memory has it too. */
  in_graph: boolean;
  graph_seen_at: Date | null;
  created_at: Date;
}
export interface ProjectNote {
  kind: 'chosen' | 'made' | 'pushed';
  text: string;
  request_id: string | null;
  at: Date;
}

const COLS = 'id::text AS id, name, about, home, runs_on, repo, url, base_branch, tag, first_request, chosen_by, made_by, made_at, in_graph, graph_seen_at, created_at';
const MAX_SAME_NAME = 20;

export async function findProject(db: Queryable, id: string | null, lock = false): Promise<ProjectRow | null> {
  if (id === null) return null;
  return (await db.query<ProjectRow>(`SELECT ${COLS} FROM delivery_projects WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0] ?? null;
}

/** The projects whose repository exists, newest first. */
export async function madeProjects(db: Queryable, limit = 30): Promise<ProjectRow[]> {
  return (await db.query<ProjectRow>(`SELECT ${COLS} FROM delivery_projects WHERE repo IS NOT NULL ORDER BY made_at DESC, id DESC LIMIT $1`, [limit])).rows;
}

/** The projects a request can be about: the made ones, and those a request that still goes on has just started. */
export async function knownProjects(db: Queryable, limit = 40): Promise<ProjectRow[]> {
  const { rows } = await db.query<ProjectRow>(
    `SELECT ${COLS} FROM delivery_projects p WHERE repo IS NOT NULL OR EXISTS (SELECT 1 FROM delivery_requests r WHERE r.project_id = p.id AND r.stage <> 'not_taken') ORDER BY p.created_at DESC, p.id DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

/** It turned out not to be a new project after all. Forgotten when nothing was made and no other request is about it. */
export async function dropUnmade(db: Queryable, id: string, requestId: string): Promise<void> {
  await db.query('DELETE FROM delivery_projects p WHERE id = $1 AND repo IS NULL AND NOT EXISTS (SELECT 1 FROM delivery_requests r WHERE r.project_id = p.id AND r.id <> $2)', [id, requestId]);
}

/** A new project under this name, or under name-2, name-3 when it is taken. */
export async function insertProject(db: Queryable, p: { name: string; about: string; home: HomeId; requestId: string; chosenBy: string }): Promise<ProjectRow> {
  for (let n = 1; n <= MAX_SAME_NAME; n += 1) {
    const name = n === 1 ? p.name : `${p.name.slice(0, 56)}-${n}`;
    const { rows } = await db.query<ProjectRow>(
      `INSERT INTO delivery_projects (name, about, home, first_request, chosen_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (name) DO NOTHING RETURNING ${COLS}`,
      [name, p.about.slice(0, 700), p.home, p.requestId, p.chosenBy.slice(0, 120)],
    );
    if (rows[0]) return rows[0];
  }
  throw new Error(`no free project name for ${p.name}`);
}

/** Another name or another home, while nothing was made yet. False when the name is taken. */
export async function changeProject(db: Queryable, id: string, name: string, home: HomeId): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    'UPDATE delivery_projects SET name = $2, home = $3 WHERE id = $1 AND repo IS NULL AND NOT EXISTS (SELECT 1 FROM delivery_projects o WHERE o.name = $2 AND o.id <> $1) RETURNING id',
    [id, name, home],
  );
  return rows.length > 0;
}

/** False when it was made and written down already, by another request about the same project. */
export async function markMade(db: Queryable, id: string, made: MadeRepository, by: string): Promise<boolean> {
  const { rows } = await db.query('UPDATE delivery_projects SET repo = $2, url = $3, base_branch = $4, made_by = $5, made_at = now() WHERE id = $1 AND repo IS NULL RETURNING id', [id, made.repo, made.url, made.baseBranch, by.slice(0, 120)]);
  return rows.length > 0;
}

/** False when somebody chose already: the first answer counts. */
export async function choosePlace(db: Queryable, id: string, place: RunsOn): Promise<boolean> {
  return (await db.query('UPDATE delivery_projects SET runs_on = $2 WHERE id = $1 AND runs_on IS NULL RETURNING id', [id, place])).rows.length > 0;
}

/** The same question, still open on other requests about the project: nobody has to answer it again. */
export async function dropSameQuestion(db: Queryable, projectId: string, decision: string): Promise<void> {
  const { rows } = await db.query<{ request_id: string }>(
    'UPDATE delivery_questions SET dropped = TRUE WHERE decision = $2 AND answered_at IS NULL AND NOT dropped AND request_id IN (SELECT id FROM delivery_requests WHERE project_id = $1) RETURNING request_id', [projectId, decision]);
  await db.query('UPDATE delivery_requests SET jira_dirty = TRUE WHERE id = ANY($1::text[])', [rows.map((r) => r.request_id)]);
}

export async function markInGraph(db: Queryable, id: string, inGraph: boolean): Promise<void> {
  await db.query('UPDATE delivery_projects SET in_graph = $2, graph_seen_at = now() WHERE id = $1', [id, inGraph]);
}

export async function addNote(db: Queryable, projectId: string, requestId: string, kind: ProjectNote['kind'], text: string): Promise<void> {
  await db.query('INSERT INTO delivery_project_notes (project_id, request_id, kind, text) VALUES ($1, $2, $3, $4)', [projectId, requestId, kind, text.slice(0, 1_000)]);
}

/** The newest notes, oldest of them first. */
export async function listNotes(db: Queryable, projectId: string, limit = 20): Promise<ProjectNote[]> {
  const { rows } = await db.query<ProjectNote>('SELECT kind, text, request_id, at FROM delivery_project_notes WHERE project_id = $1 ORDER BY delivery_project_notes.id DESC LIMIT $2', [projectId, limit]);
  return rows.reverse();
}
