import type { Queryable } from '../db/db.js';
import { linksOf, rootKeys, type LinkRow } from '../jira/jiraRepo.js';
import type { PublicUser } from '../users/usersRepo.js';
import { designOf } from './architect.js';
import { backView } from './goBack.js';
import {
  findRequest, listDocs, listEvents, listQuestions, listRuns, listStories, openQuestions, type DocRow, type EventRow, type QuestionRow, type RequestRow, type RunRow, type StoryRow,
} from './deliveryRepo.js';
import { canSee, canSeeAll, DECIDES, has, isBeforeApproval, isOver, MAX_ATTEMPTS, may, STAGE_INFO, STAGES, STORY_STAGES, type Action, type Stage } from './deliveryRules.js';
import { checkView, codeView } from './codeView.js';
import { dueCodeOf, listChecks, listCode, type CodeRow, type CodeStatus } from './codeRepo.js';
import { JOBS } from './jobs.js';
import { agentName } from './jobTools.js';
import { needsDesign } from './poa.js';
import { TOOLS, type ToolName } from './tools/catalogue.js';
import { mustPick } from './similar.js';
import { HOME_NAME } from './codeHost.js';
import { listNotes, type ProjectNote } from './projectRepo.js';
import type { Reachable } from './projects.js';
import type { Place } from './repository.js';

/** What the app shows of a request: where it is, how it got there, and what this person may do. Pure but for the reads. */

export interface WaitingOn {
  by: 'agent' | 'people' | 'nobody';
  who: string;
  what: string;
  since: string;
  /** An agent job is running right now. */
  working: boolean;
  /** What went wrong the last time, if anything. */
  problem: string | null;
  /** It does not try again by itself: a person has to. */
  stopped: boolean;
}

export interface LifeStep {
  stage: Stage;
  label: string;
  plain: string;
  who: string;
  state: 'done' | 'now' | 'next' | 'skipped';
  entered: string | null;
  left: string | null;
  /** All the time spent here, over every visit. */
  ms: number;
  visits: number;
  /** Who moved it on. */
  finishedBy: string | null;
}

export interface RequestCard {
  id: string;
  title: string;
  askedBy: string;
  mine: boolean;
  origin: 'flightdeck' | 'jira';
  stage: Stage;
  stageLabel: string;
  onHold: boolean;
  waiting: WaitingOn;
  /** Whether this person can do the thing it waits for. */
  yourTurn: boolean;
  stories: { done: number; total: number };
  /** Code versions that wait for a person's review. */
  toReview: number;
  /** The earlier request this one repeats, when a person said so. */
  duplicateOf: string | null;
  jira: { key: string; url: string } | null;
  createdAt: string;
  updatedAt: string;
}

const PATH: readonly Stage[] = STAGES.filter((s) => s !== 'cancelled');
const iso = (d: Date): string => d.toISOString();
const DESIGN_STAGES: readonly Stage[] = ['interview', 'design', 'design_review'];

/** The code an agent is due on while the stories are in build. */
export interface Due {
  ref: string;
  status: CodeStatus;
  since: Date;
}
const dueWords = (d: Due): { who: string; what: string } =>
  d.status === 'asked' ? { who: agentName('flightdeck-coder'), what: `Writes the code for ${d.ref}.` } : { who: agentName('flightdeck-tester'), what: `Checks the code for ${d.ref}.` };

export function waitingOn(r: RequestRow, open: number, due: Due | null = null, toReview = 0): WaitingOn {
  const info = STAGE_INFO[r.stage];
  const base = { since: iso(r.stage_since), what: info.plain, working: r.busy_since !== null, problem: null, stopped: false };
  if (isOver(r.stage)) return { ...base, by: 'nobody', who: '', working: false };
  if (r.on_hold) return { ...base, by: 'people', who: 'Someone who can resume it', what: 'This request is on hold.', working: false };
  const again = { problem: r.attempts >= MAX_ATTEMPTS ? (r.last_error ?? 'The agent could not finish.') : r.last_error, stopped: r.attempts >= MAX_ATTEMPTS };
  if (r.stage === 'build' && due) return { ...base, since: iso(due.since), by: 'agent', ...dueWords(due), ...again };
  if (r.stage === 'build' && toReview > 0) return { ...base, by: 'people', who: 'A developer or a tech lead who did not ask for the code', what: `${toReview === 1 ? 'The code for a story waits' : `The code for ${toReview} stories waits`} for a review.`, working: false };
  const job = JOBS[r.stage];
  // The interview changes hands: the agent asks, people answer.
  const people = info.owner === 'people' || (r.stage === 'interview' && open > 0);
  if (people || !job) return { ...base, by: 'people', who: info.who, working: false };
  return { ...base, by: 'agent', who: agentName(job.agent), what: job.starts, ...again };
}

const TURN: Readonly<Partial<Record<Stage, Action>>> = DECIDES;

const isYourTurn = (r: RequestRow, user: PublicUser, w: WaitingOn, reviews: number): boolean => {
  const action = TURN[r.stage] ?? (r.stage === 'build' && reviews > 0 ? 'approve_code' : undefined);
  // Code can wait for a person while an agent works on another story.
  const waits = w.by === 'people' || (r.stage === 'build' && reviews > 0);
  return waits && !r.on_hold && action !== undefined && may({ user }, action, r);
};

interface Visit {
  first: Date;
  left: Date | null;
  ms: number;
  visits: number;
  by: string | null;
}

/** Every stage with when it began, how long it took and who moved it on, worked out from the history alone. */
export function lifecycle(r: RequestRow, events: readonly Pick<EventRow, 'at' | 'to_stage' | 'actor_name'>[], now: Date): LifeStep[] {
  const seen = new Map<Stage, Visit>();
  const leave = (from: { stage: Stage; since: Date } | undefined, when: Date, by: string | null): void => {
    const v = from ? seen.get(from.stage) : undefined;
    if (from && v) seen.set(from.stage, { ...v, left: by === null ? null : when, ms: v.ms + Math.max(0, when.getTime() - from.since.getTime()), by });
  };
  let at: { stage: Stage; since: Date } | undefined;
  for (const e of events) {
    if (!e.to_stage || e.to_stage === at?.stage) continue;
    leave(at, e.at, e.actor_name);
    at = { stage: e.to_stage, since: e.at };
    const was = seen.get(e.to_stage);
    seen.set(e.to_stage, { first: was?.first ?? e.at, left: null, ms: was?.ms ?? 0, visits: (was?.visits ?? 0) + 1, by: null });
  }
  if (!isOver(r.stage)) leave(at, now, null);
  const reached = PATH.indexOf(r.stage === 'cancelled' ? (r.previous_stage ?? 'analyse') : r.stage);
  const step = (stage: Stage): LifeStep => {
    const v = seen.get(stage);
    const i = PATH.indexOf(stage);
    const skipsDesign = r.needs_design === false && DESIGN_STAGES.includes(stage);
    const state: LifeStep['state'] =
      stage === r.stage ? (stage === 'done' ? 'done' : 'now') : r.stage === 'cancelled' ? (v ? 'done' : 'skipped') : i > reached ? (skipsDesign ? 'skipped' : 'next') : v ? 'done' : 'skipped';
    const { label, plain, who } = STAGE_INFO[stage];
    return { stage, label, plain, who, state, entered: v ? iso(v.first) : null, left: v?.left ? iso(v.left) : null, ms: v?.ms ?? 0, visits: v?.visits ?? 0, finishedBy: v?.by ?? null };
  };
  return [...PATH.map(step), ...(r.stage === 'cancelled' ? [step('cancelled')] : [])];
}

export interface Counts {
  open: number;
  done: number;
  total: number;
  /** Code that waits for a review, and how much of it this person did not ask for. */
  toReview: number;
  forMe: number;
  due: Due | null;
}
const NONE: Counts = { open: 0, done: 0, total: 0, toReview: 0, forMe: 0, due: null };

const OPEN_STORY = "EXISTS (SELECT 1 FROM delivery_stories s WHERE s.request_id = c.request_id AND s.ref = c.story_ref AND s.status IN ('todo', 'doing'))";
/** For the list: how many questions are open and how far the stories are, for many requests in one query each. */
export async function countsFor(db: Queryable, ids: readonly string[], user: PublicUser): Promise<Map<string, Counts>> {
  const { rows } = await db.query<{ id: string; open: number; done: number; total: number; review: number; own: number }>(
    `SELECT r.id,
       (SELECT count(*)::int FROM delivery_questions q WHERE q.request_id = r.id AND q.answered_at IS NULL AND NOT q.dropped) AS open,
       (SELECT count(*)::int FROM delivery_stories s WHERE s.request_id = r.id AND s.status = 'done') AS done,
       (SELECT count(*)::int FROM delivery_stories s WHERE s.request_id = r.id AND s.status <> 'removed') AS total,
       (SELECT count(*)::int FROM delivery_code c WHERE c.request_id = r.id AND c.status = 'checked' AND ${OPEN_STORY}) AS review,
       (SELECT count(*)::int FROM delivery_code c WHERE c.request_id = r.id AND c.status = 'checked' AND c.asked_by = $2 AND ${OPEN_STORY}) AS own
     FROM delivery_requests r WHERE r.id = ANY($1::text[])`,
    [[...ids], user.id],
  );
  const due = await dueCodeOf(db, ids);
  return new Map(rows.map(({ id, review, own, ...c }) => [id, { ...c, toReview: review, forMe: user.superAdmin ? review : review - own, due: due.get(id) ?? null }]));
}

export type Browse = ((key: string) => string) | null;

export function cardOf(r: RequestRow, user: PublicUser, c: Counts, key: string | undefined, browse: Browse): RequestCard {
  const waiting = waitingOn(r, c.open, c.due, c.toReview);
  return {
    id: r.id, title: r.title, askedBy: r.asked_by_name, mine: r.asked_by === user.id, origin: r.origin, stage: r.stage, stageLabel: STAGE_INFO[r.stage].label, onHold: r.on_hold,
    waiting, yourTurn: isYourTurn(r, user, waiting, c.forMe), stories: { done: c.done, total: c.total }, toReview: r.stage === 'build' ? c.toReview : 0, duplicateOf: r.duplicate_of, jira: key && browse ? { key, url: browse(key) } : null,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

export async function cardsFor(db: Queryable, rows: readonly RequestRow[], user: PublicUser, browse: Browse): Promise<RequestCard[]> {
  const ids = rows.map((r) => r.id);
  const counts = await countsFor(db, ids, user);
  const keys = browse ? await rootKeys(db, ids) : new Map<string, string>();
  return rows.map((r) => cardOf(r, user, counts.get(r.id) ?? NONE, keys.get(r.id), browse));
}

// ------------------------------------------------------------------ one request

/** File names, the repository and its pull requests are for the seats that read code. The step itself is everybody's. */
const CODE_ONLY = ['files', 'repository', 'url'];
function forSeat(e: EventRow, user: PublicUser): Pick<EventRow, 'text' | 'data'> {
  if (has(user, 'see.codeDiff')) return { text: e.text, data: e.data };
  const url = typeof e.data.url === 'string' ? e.data.url : '';
  return { text: url ? e.text.replace(`: ${url}`, '.') : e.text, data: Object.fromEntries(Object.entries(e.data).filter(([k]) => !CODE_ONLY.includes(k))) };
}

export const activityLine = (e: EventRow & { title?: string }, user: PublicUser) => ({
  id: e.id, requestId: e.request_id, ...(e.title ? { title: e.title } : {}), at: iso(e.at), kind: e.kind, by: e.actor_type, name: e.actor_name, via: e.via, from: e.from_stage, to: e.to_stage, ...forSeat(e, user),
});
export type ActivityLine = ReturnType<typeof activityLine>;

const question = (q: QuestionRow) => ({
  id: q.id, stage: q.stage, kind: q.kind, round: q.round, roundTitle: q.round_title, seq: q.seq, question: q.question, why: q.why, options: q.options, multi: q.multi, mustPick: mustPick(q.decision), answer: q.answer,
  answeredBy: q.answered_by, answeredVia: q.answered_via, answeredAt: q.answered_at ? iso(q.answered_at) : null,
});
const document = (d: DocRow) => ({
  kind: d.kind, version: d.version, title: d.title, format: d.format, status: d.status, decidedBy: d.decided_by, decidedVia: d.decided_via, decidedAt: d.decided_at ? iso(d.decided_at) : null, note: d.note, meta: d.meta, createdAt: iso(d.created_at),
});
const CODE_TOOLS: readonly string[] = ['list_code_files', 'read_code_file'] satisfies ToolName[];
/** What a job read comes from everybody's work, so only a seat that may open every request sees it. */
const run = (x: RunRow, whole: boolean, hidden: boolean, code: boolean) => ({
  id: x.id, agent: x.agent, job: x.job, status: x.status, error: x.error, tries: x.tries, ms: x.duration_ms, at: iso(x.created_at),
  // Null says "not for this seat". A job that failed before it looked anything up says so in its own way.
  // What the Testing agent looked for could tell a developer what the hidden tests are about; names of files are for those who read code.
  tools: whole ? (x.tools ?? []).map((t) => ({ tool: t.tool, plain: TOOLS[t.tool as ToolName]?.plain ?? t.tool, ok: t.ok, input: (x.agent === 'flightdeck-tester' && !hidden) || (CODE_TOOLS.includes(t.tool) && !code) ? '' : t.input })) : null,
  memory: whole ? (x.memory ?? { asked: false }) : null, context: whole ? (x.context ?? { sources: [], chars: 0 }) : null, past: whole ? (x.past ?? { requests: [] }) : null,
});

const jiraItem = (l: LinkRow, browse: (key: string) => string) => ({ role: l.role, ref: l.ref, key: l.issue_key as string, url: browse(l.issue_key as string), status: l.status_name, summary: l.summary, gone: l.gone });

const story = (s: StoryRow, items: ReadonlyMap<string, ReturnType<typeof jiraItem>>) => ({
  ref: s.ref, title: s.title, detail: s.detail, status: s.status, origin: s.origin, updatedAt: iso(s.updated_at), jira: items.get(s.ref) ?? null,
});

/** What the server is set up to do with code and test sites. */
export interface Reach {
  place: Place;
  homes: Reachable;
  targets: readonly string[];
}
const NOWHERE: Reach = { place: { project: null, host: undefined }, homes: { github: false, aws: false }, targets: [] };

/** Where the code of a FlightDeck project lives. The repository's name and address are for the seats that read code. */
const codePlace = ({ place: { project: p }, homes }: Reach, notes: readonly ProjectNote[], user: PublicUser) => {
  if (!p) return null;
  const code = has(user, 'see.codeDiff');
  return {
    name: p.name, home: p.home, homeName: HOME_NAME[p.home], connected: homes[p.home], made: p.repo !== null, chosenBy: p.chosen_by, madeBy: p.made_by, madeAt: p.made_at ? iso(p.made_at) : null, inTeamMemory: p.in_graph,
    repository: code ? p.repo : null, url: code ? p.url : null, branch: code ? p.base_branch : null,
    remembered: code ? notes.map((n) => ({ kind: n.kind, text: n.text, at: iso(n.at) })) : [],
  };
};

/** The newest version for each story is the one that counts. */
const newestCode = (all: readonly CodeRow[]): CodeRow[] => [...new Map(all.map((c) => [c.story_ref, c])).values()];

export async function detailOf(db: Queryable, r: RequestRow, user: PublicUser, browse: Browse, now: Date, reach: Reach = NOWHERE) {
  const questions = await listQuestions(db, r.id);
  const docs = await listDocs(db, r.id);
  const stories = await listStories(db, r.id);
  const events = await listEvents(db, r.id);
  const runs = await listRuns(db, r.id);
  const code = await listCode(db, r.id);
  const checks = await listChecks(db, r.id);
  const same = r.duplicate_of ? await findRequest(db, r.duplicate_of) : null;
  const { project, host } = reach.place;
  const notes = project ? await listNotes(db, project.id) : [];
  const counts = (await countsFor(db, [r.id], user)).get(r.id) ?? NONE;
  const items = browse ? (await linksOf(db, r.id)).filter((l) => l.issue_key).map((l) => jiraItem(l, browse)) : [];
  const root = items.find((i) => i.role === 'root' && !i.gone);
  const can = (action: Action): boolean => may({ user }, action, r);
  const active = !isOver(r.stage);
  const asked = openQuestions(questions).some((q) => q.stage === r.stage);
  const card = cardOf(r, user, counts, root?.key, browse);
  const design = designOf(r.design);
  return {
    ...card,
    duplicateMayOpen: same !== null && canSee(user, same.asked_by),
    source: r.source_text,
    analysis: r.analysis,
    needsDesign: r.needs_design ?? (r.analysis ? needsDesign(r.analysis) : null),
    design: { decisions: design.decisions, assumptions: design.assumptions, openQuestions: design.openQuestions, confirmed: design.confirmed },
    lifecycle: lifecycle(r, events, now),
    questions: questions.map(question),
    documents: docs.map(document),
    stories: stories.map((s) => story(s, new Map(items.filter((i) => i.role === 'story').map((i) => [i.ref, i])))),
    storyCount: card.stories,
    code: code.map((c) => codeView(c, r, user, stories.find((s) => s.ref === c.story_ref)?.status, newestCode(code).includes(c))),
    checks: checks.map(checkView),
    checkTargets: can('run_checks') ? reach.targets : [],
    repository: has(user, 'see.codeDiff') ? (host?.repo ?? null) : null,
    codePlace: codePlace(reach, notes, user),
    homes: (['github', 'aws'] as const).map((id) => ({ id, name: HOME_NAME[id], connected: reach.homes[id] })),
    activity: events.map((e) => activityLine(e, user)),
    runs: runs.map((x) => run(x, canSeeAll(user), has(user, 'see.hiddenTests'), has(user, 'see.codeDiff'))),
    jiraItems: items,
    jiraWaiting: browse !== null && r.jira_dirty,
    back: backView(r, { docs, stories, code }, events, user),
    can: {
      answer: active && !r.on_hold && asked && ((r.stage === 'clarify' && can('clarify')) || (r.stage === 'interview' && can('answer_design'))),
      decide: active && !r.on_hold && ((r.stage === 'brd_review' && can('approve_brd')) || (r.stage === 'design_review' && can('approve_design'))),
      hold: active && can('hold'),
      cancel: active && can('cancel'),
      reopen: r.stage === 'cancelled' && can('cancel'),
      retry: active && card.waiting.by === 'agent' && !r.on_hold && !card.waiting.working && card.waiting.problem !== null && (can('change_request') || (r.stage === 'build' && can('ask_code'))),
      change: active && isBeforeApproval(r.stage) && can('change_request'),
      moveStories: STORY_STAGES.includes(r.stage) && !r.on_hold && can('move_story'),
      askCode: r.stage === 'build' && !r.on_hold && can('ask_code'),
      makeRepository: project !== null && project.repo === null && (r.stage === 'build' || r.stage === 'release') && !r.on_hold && can('ask_code'),
      openPull: host !== undefined && r.stage !== 'cancelled' && !r.on_hold && can('approve_code') && newestCode(code).some((c) => c.status === 'approved' && !c.pull_url),
      runChecks: STORY_STAGES.includes(r.stage) && !r.on_hold && reach.targets.length > 0 && docs.some((d) => d.kind === 'test_plan') && can('run_checks'),
      release: r.stage === 'release' && !r.on_hold && can('approve_release'),
    },
  };
}
export type RequestDetail = Awaited<ReturnType<typeof detailOf>>;
