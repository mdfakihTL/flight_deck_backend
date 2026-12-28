import type { Db, Queryable } from '../db/db.js';
import { dropOpenQuestions, findRequest, patchRequest, supersedeDocs, type RequestRow } from './deliveryRepo.js';
import { labelOf, MAX_ATTEMPTS, STALE_JOB_MS, type Stage } from './deliveryRules.js';
import type { Facts } from './facts.js';
import { addNote, findProject, knownProjects, type ProjectRow } from './projectRepo.js';
import { CODE_HOME, toProjectName } from './projects.js';
import { controlSays, FREE } from './say.js';

/**
 * One project, one repository. One message often asks for several things about the same new project, and each of them
 * is a request of its own: they share the project, a person is asked once where it lives, and in its repository they
 * are built one after the other. Side by side they would all write the same first files. Plain rules, no AI.
 */

type Asking = Pick<RequestRow, 'id' | 'title' | 'facts' | 'split_from'>;
interface Sibling extends Pick<RequestRow, 'id' | 'title' | 'facts' | 'project_id'> {
  /** Its question where the code lives is open, or answered and being worked on. */
  deciding: boolean;
}

/** The new project a request asks for, by the name its research gave it. */
export const wantedProject = (r: Pick<RequestRow, 'title' | 'facts'>): string | null => (r.facts.research?.new_project ? toProjectName(r.facts.research.new_project_name, r.title) : null);

/** A step an agent can still take: not on hold, not switched off, not given up. */
const GOES_ON = `NOT o.on_hold AND o.agents_on AND o.attempts < ${MAX_ATTEMPTS}`;

/** The request that goes first. */
interface Ahead {
  id: string;
  name: string;
  on_hold: boolean;
  stuck: boolean;
}
const AHEAD = `o.id, p.name, o.on_hold, o.attempts >= ${MAX_ATTEMPTS} AS stuck`;
/** An earlier round of it is merged. */
const MERGED_BEFORE = (t: 'o' | 'me'): string => `EXISTS (SELECT 1 FROM delivery_code c WHERE c.request_id = ${t}.id AND c.status = 'approved')`;
/** This round has code already, or a person builds it. */
const HAS_CODE = (t: 'o' | 'me'): string => `(coalesce(${t}.build_way, '') = 'A' OR EXISTS (SELECT 1 FROM delivery_code c WHERE c.request_id = ${t}.id AND c.status IN ('written', 'checked', 'changes_requested') AND c.files <> '[]'::jsonb
  AND c.id > (SELECT coalesce(max(m.id), 0) FROM delivery_code m WHERE m.request_id = ${t}.id AND m.status = 'approved')))`;

/** The other requests of the same message that want a new project too, the first one first. */
async function siblings(db: Queryable, r: Asking): Promise<Sibling[]> {
  if (wantedProject(r) === null) return [];
  const { rows } = await db.query<Sibling>(
    `SELECT o.id, o.title, o.facts, o.project_id::text AS project_id,
       (o.stage = 'branch' AND o.project_id IS NULL AND ${GOES_ON} AND EXISTS (SELECT 1 FROM delivery_questions q WHERE q.request_id = o.id AND q.decision = $3 AND NOT q.dropped)) AS deciding
     FROM delivery_requests o WHERE (o.id = $1 OR o.split_from = $1) AND o.id <> $2 ORDER BY o.created_at, o.id`,
    [r.split_from ?? r.id, r.id, CODE_HOME],
  );
  return rows.filter((s) => wantedProject(s) !== null);
}

/** A project of this name that is made, or that somebody is working on. */
export const projectCalled = async (db: Queryable, name: string): Promise<ProjectRow | null> => (await knownProjects(db, 1_000)).find((p) => p.name === name) ?? null;

export interface SharedProject {
  /** Started by a request of the same message, under the same name: this one belongs there. */
  sure: { project: ProjectRow; by: string } | null;
  /** Projects it may be about. A person says. */
  maybe: string[];
}
export async function sharedProject(db: Queryable, r: Asking): Promise<SharedProject> {
  const name = wantedProject(r);
  if (name === null) return { sure: null, maybe: [] };
  const maybe: string[] = [];
  for (const s of (await siblings(db, r)).filter((x) => x.project_id !== null)) {
    const project = await findProject(db, s.project_id);
    if (project && wantedProject(s) === name) return { sure: { project, by: s.id }, maybe: [] };
    if (project) maybe.push(project.name);
  }
  if (await projectCalled(db, name)) maybe.push(name);
  return { sure: null, maybe: [...new Set(maybe)] };
}

/** Two jobs at once must not both start the project, or both take the next turn in it. Taken after the request's own row. */
export const lockProjects = async (tx: Queryable): Promise<void> => void (await tx.query("SELECT pg_advisory_xact_lock(hashtext('delivery_projects'))"));

/** The steps with a turn to wait for. */
export const TAKES_TURNS: readonly Stage[] = ['branch', 'build'];

/** What a request waits for before the next job of its branch step, or before it begins again after its merge. Null: it is its turn. */
export async function waitsFor(db: Queryable, r: RequestRow, job: string): Promise<string | null> {
  if (r.stage === 'branch' && job === 'home') return r.project_id === null ? waitsForAnswer(db, r) : null;
  // A bug or something urgent cannot wait.
  if (r.project_id === null || r.kind === 'bug' || r.priority === 'urgent') return null;
  if (r.stage === 'build') return job.startsWith('code ') ? waitsAgain(db, r) : null;
  // It has a branch already.
  if (r.stage !== 'branch' || r.branch !== null) return null;
  // Whose code is not merged yet, or who is ahead at this step. One that has not begun and cannot go on lets others pass,
  // and so does a job whose server stopped: else the two would wait for each other for ever.
  const { rows } = await db.query<Ahead>(
    `SELECT ${AHEAD}
     FROM delivery_requests o JOIN delivery_projects p ON p.id = o.project_id JOIN delivery_requests me ON me.id = $2
     WHERE o.project_id = $1 AND p.repo IS NOT NULL AND o.id <> me.id AND NOT o.merged
       AND (o.stage IN ('h3', 'build', 'h4', 'test')
         OR (o.stage = 'branch' AND (o.branch IS NOT NULL
           OR (o.busy_since > now() - make_interval(secs => $3::double precision / 1000) AND o.facts->'done' @> '["home"]'::jsonb)
           OR (${GOES_ON} AND (o.id = p.first_request OR (me.id IS DISTINCT FROM p.first_request AND (o.created_at, o.id) < (me.created_at, me.id)))))))
     ORDER BY (o.stage = 'branch'), o.created_at, o.id LIMIT 1`,
    [r.project_id, r.id, STALE_JOB_MS],
  );
  return turnAfter(rows[0]);
}

/** Sent back after its merge, it is built from the project’s code as it is now: whoever is at work there goes first. */
async function waitsAgain(db: Queryable, r: RequestRow): Promise<string | null> {
  // Of two that were both sent back the older one begins. One that has written nothing and cannot go on lets others pass:
  // nobody waits for somebody who waits for them.
  const { rows } = await db.query<Ahead>(
    `SELECT ${AHEAD}
     FROM delivery_requests o JOIN delivery_projects p ON p.id = o.project_id JOIN delivery_requests me ON me.id = $2
     WHERE ${MERGED_BEFORE('me')} AND NOT ${HAS_CODE('me')} AND o.project_id = $1 AND p.repo IS NOT NULL AND o.id <> me.id AND NOT o.merged
       AND (o.stage IN ('h4', 'test')
         OR (o.stage = 'branch' AND ((o.branch IS NOT NULL AND ${GOES_ON}) OR (o.busy_since > now() - make_interval(secs => $3::double precision / 1000) AND o.facts->'done' @> '["home"]'::jsonb)))
         OR (o.stage IN ('h3', 'build') AND (${HAS_CODE('o')} OR o.busy_since > now() - make_interval(secs => $3::double precision / 1000)
           OR (${GOES_ON} AND (NOT ${MERGED_BEFORE('o')} OR (o.created_at, o.id) < (me.created_at, me.id))))))
     ORDER BY o.created_at, o.id LIMIT 1`,
    [r.project_id, r.id, STALE_JOB_MS],
  );
  return turnAfter(rows[0]);
}

function turnAfter(first: Ahead | undefined): string | null {
  if (!first) return null;
  if (first.on_hold || first.stuck) return `Waits for ${first.id}, which is ${first.on_hold ? 'on hold' : 'stuck'} in the same project, “${first.name}”. When that is resumed and merged, or stopped, this one goes on.`;
  return `Waits for ${first.id}, which is being built in the same project, “${first.name}”. When that is merged, this one starts from its code.`;
}

async function waitsForAnswer(db: Queryable, r: RequestRow): Promise<string | null> {
  const own = await db.query('SELECT 1 FROM delivery_questions WHERE request_id = $1 AND decision = $2 AND NOT dropped AND answered_at IS NOT NULL', [r.id, CODE_HOME]);
  if (own.rows.length) return null;
  const s = (await siblings(db, r)).find((x) => x.deciding);
  if (!s) return null;
  const same = wantedProject(s) === wantedProject(r);
  return `Waits for the answer on ${s.id}: where the code of “${wantedProject(s)}” lives. ${same ? 'Both go into the same repository.' : 'This one may belong there too.'}`;
}

/** Who says that it waits for this one. They are looked at again as soon as it moves. */
export async function followersOf(db: Queryable, id: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM delivery_requests WHERE stage = ANY($2::text[]) AND NOT on_hold AND busy_since IS NULL AND (last_error LIKE 'Waits for the answer on ' || $1 || ':%' OR last_error LIKE 'Waits for ' || $1 || ',%') ORDER BY created_at, id",
    [id, [...TAKES_TURNS]],
  );
  return rows.map((r) => r.id);
}

const MOVABLE: readonly Stage[] = ['branch', 'h3', 'build', 'h4'];

export interface Moved {
  project: string;
  moved: string[];
  /** Still on hold, because a person put them there. */
  held: string[];
  /** Repositories no request is about any more, for a person to delete. */
  left: string[];
}

/** Why one of them cannot move. */
async function stays(tx: Queryable, r: RequestRow, to: ProjectRow): Promise<string | null> {
  if (!MOVABLE.includes(r.stage) || r.merged) return `${r.id} is at “${labelOf(r.stage)}”${r.merged ? ' and merged' : ''}: only a request between the branch step and its review can move.`;
  if (r.project_id === to.id) return `${r.id} is in “${to.name}” already.`;
  // Sent back after a merge: the new code builds on what is in its own repository.
  if ((await tx.query("SELECT 1 FROM delivery_code WHERE request_id = $1 AND status = 'approved'", [r.id])).rows.length) return `It cannot move: part of ${r.id} is merged in its own repository.`;
  return null;
}

/** Back to the branch step in the other project. What people approved stays; everything about the old branch goes. */
async function moveOne(tx: Queryable, r: RequestRow, to: ProjectRow): Promise<void> {
  await dropOpenQuestions(tx, r.id);
  await supersedeDocs(tx, r.id, ['context_pack', 'branch', 'code_diff', 'agent_prompts', 'scan_summary']);
  await tx.query("UPDATE delivery_code SET status = 'stopped' WHERE request_id = $1 AND status IN ('asked', 'written', 'checked', 'changes_requested')", [r.id]);
  await tx.query("UPDATE delivery_stories SET status = 'todo' WHERE request_id = $1 AND status IN ('doing', 'done')", [r.id]);
  const { research, readiness, spec, bug, feedback } = r.facts;
  const facts: Facts = { ...(research ? { research } : {}), ...(readiness ? { readiness } : {}), ...(spec ? { spec } : {}), ...(bug ? { bug } : {}), ...(feedback ? { feedback } : {}), done: ['home'] };
  await patchRequest(tx, r.id, { ...FREE, stage: 'branch', project_id: to.id, branch: null, pull_url: null, builder: null, build_way: null, readback: 'none', approvals: [], facts });
  await controlSays(tx, r, 'NOTE', 'people', `Moved into the project “${to.name}”: requests about one project share one repository. It starts again at “${labelOf('branch')}”. What was approved stays.${r.pull_url ? ` The old pull request is not needed any more: ${r.pull_url}` : ''}`, { kind: 'moved_project', fromStage: r.stage, toStage: 'branch', tellJira: true });
  await addNote(tx, to.id, r.id, 'chosen', `${r.id} was moved here: it is about the same project.`);
}

/** Puts requests that got a repository of their own into another project. All of them or none. */
export async function moveRequests(db: Db, name: string, ids: readonly string[]): Promise<Moved> {
  return db.transaction(async (tx) => {
    const requests: RequestRow[] = [];
    for (const id of [...ids].sort()) {
      const r = await findRequest(tx, id, true);
      if (!r) throw new Error(`There is no request ${id}. Nothing was changed.`);
      requests.push(r);
    }
    await lockProjects(tx);
    const to = await projectCalled(tx, name);
    if (!to?.repo) throw new Error(`There is no project “${name}” with a repository. Nothing was changed.`);
    const left: string[] = [];
    for (const r of requests) {
      const no = await stays(tx, r, to);
      if (no) throw new Error(`${no} Nothing was changed.`);
      await moveOne(tx, r, to);
      const { rows } = await tx.query<{ repo: string | null }>('DELETE FROM delivery_projects p WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM delivery_requests x WHERE x.project_id = p.id) RETURNING repo', [r.project_id]);
      left.push(...rows.flatMap((x) => (x.repo ? [x.repo] : [])));
    }
    return { project: name, moved: requests.map((r) => r.id), held: requests.filter((r) => r.on_hold).map((r) => r.id), left };
  });
}
