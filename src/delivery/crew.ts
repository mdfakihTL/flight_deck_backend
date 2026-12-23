import type { Queryable } from '../db/db.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import radarSpec from '../radar/radarAgents.json' with { type: 'json' };
import spec from './deliveryAgents.json' with { type: 'json' };
import { lastStart } from './codeRepo.js';
import type { RequestRow } from './deliveryRepo.js';
import { AGENT_STAGES, isOver, MAX_ATTEMPTS, MAX_AUTO_ROUNDS, MAX_RUNS_A_DAY, STAGE_INFO, STALE_JOB_MS, type AgentId } from './deliveryRules.js';
import type { Engine } from './engine.js';
import { agentName } from './jobTools.js';
import { HOME_NAME, HOMES, type HomeId } from './codeHost.js';
import { madeProjects } from './projectRepo.js';
import { AGENT_TOOLS, TOOLS, type Needs, type ToolName } from './tools/catalogue.js';

/**
 * What the orchestrator, Flight Control, sees: every agent, what it is doing, how it has been doing, and every
 * request that needs somebody. Flight Control is plain rules, so this is only reading: nothing here decides.
 */

export interface AgentJobs {
  ok: number;
  failed: number;
  /** Answers that came too late: a person had moved the request on meanwhile. */
  notUsed: number;
}
export interface CrewMember {
  id: string;
  name: string;
  team: 'delivery' | 'radar';
  does: string;
  jobs: string[];
  /** What it can look up by itself, whether that works on this server, and how often it did this week. Empty for the Radar's agents. */
  tools: { name: string; plain: string; ready: boolean; uses: number }[];
  /** Its own instructions, without the house rules all agents share. */
  instructions: string;
  model: string;
  /** Whether Open WebUI has it. Null when that could not be asked. */
  connected: boolean | null;
  now: { request: string; title: string; job: string; since: string }[];
  queued: number;
  today: AgentJobs;
  week: AgentJobs;
  averageMs: number | null;
  /** Answers it had to write again because Flight Control's checks found something. */
  rewrites: number;
  /** Of this week's delivery jobs, how many had something from each of the shared sources. Null for the Radar's agents. */
  read: { jobs: number; memory: number; context: number; past: number } | null;
  last: { at: string; ok: boolean; request: string | null; error: string | null } | null;
}

export interface Watch {
  kind: 'silent' | 'failed' | 'waiting' | 'jira';
  /** Empty when it is about the link to Jira as a whole. */
  request: string;
  title: string;
  text: string;
  since: string;
}

export interface Crew {
  orchestrator: { name: string; what: string; running: number; waiting: number; places: number; limits: { jobsToday: number; jobsADay: number; perRequest: number; perPerson: number; tries: number; sendsBack: number } };
  agents: CrewMember[];
  watch: Watch[];
  /** The repository for work on what TLE already has. */
  repository: string | null;
  /** Where new projects can live, and the ones that do. */
  homes: { id: HomeId; name: string; connected: boolean }[];
  projects: { name: string; about: string; home: string; repository: string; url: string | null; branch: string | null; inTeamMemory: boolean }[];
}

const JOBS_OF: Readonly<Record<AgentId, string[]>> = {
  'flightdeck-poa': ['Read the request and write the BRD', 'Draw a mockup', 'Split the work into stories'],
  'flightdeck-architect': ['Ask about the design', 'Write the architecture'],
  'flightdeck-tester': ['Write the hidden tests before any code', 'Check the code for a story'],
  'flightdeck-devops': ['Plan the release'],
  'flightdeck-coder': ['Write the code for a story'],
};
const WAITS_TOO_LONG_MS = 2 * 24 * 3_600_000;
const TODAY = "(created_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date";

interface Tally {
  agent: string;
  ok: number;
  failed: number;
  not_used: number;
  ok_today: number;
  failed_today: number;
  not_used_today: number;
  average: number | null;
  rewrites: number;
  jobs: number;
  memory: number;
  context: number;
  past: number;
}

const tallies = async (db: Queryable): Promise<Tally[]> =>
  (
    await db.query<Tally>(
      `SELECT agent,
         (count(*) FILTER (WHERE status = 'ok'))::int AS ok, (count(*) FILTER (WHERE status = 'error'))::int AS failed, (count(*) FILTER (WHERE status = 'not_used'))::int AS not_used,
         (count(*) FILTER (WHERE status = 'ok' AND ${TODAY}))::int AS ok_today, (count(*) FILTER (WHERE status = 'error' AND ${TODAY}))::int AS failed_today, (count(*) FILTER (WHERE status = 'not_used' AND ${TODAY}))::int AS not_used_today,
         (avg(duration_ms) FILTER (WHERE status = 'ok'))::float AS average, coalesce(sum(greatest(tries - 1, 0)), 0)::int AS rewrites,
         (count(*) FILTER (WHERE status <> 'error'))::int AS jobs, (count(*) FILTER (WHERE status <> 'error' AND memory ->> 'text' IS NOT NULL))::int AS memory,
         (count(*) FILTER (WHERE status <> 'error' AND (context ->> 'chars')::int > 0))::int AS context, (count(*) FILTER (WHERE status <> 'error' AND jsonb_array_length(coalesce(past -> 'requests', '[]'::jsonb)) > 0))::int AS past
       FROM delivery_runs WHERE created_at > now() - interval '7 days' GROUP BY agent`,
    )
  ).rows;

const radarTallies = async (db: Queryable): Promise<Tally[]> =>
  (
    await db.query<Tally>(
      `SELECT agent, (count(*) FILTER (WHERE status = 'ok'))::int AS ok, (count(*) FILTER (WHERE status <> 'ok'))::int AS failed, 0 AS not_used,
         (count(*) FILTER (WHERE status = 'ok' AND ${TODAY}))::int AS ok_today, (count(*) FILTER (WHERE status <> 'ok' AND ${TODAY}))::int AS failed_today, 0 AS not_used_today,
         (avg(duration_ms) FILTER (WHERE status = 'ok'))::float AS average, 0 AS rewrites, 0 AS jobs, 0 AS memory, 0 AS context, 0 AS past
       FROM radar_runs WHERE agent IS NOT NULL AND created_at > now() - interval '7 days' GROUP BY agent`,
    )
  ).rows;

const toolUses = async (db: Queryable): Promise<Map<string, number>> => {
  const { rows } = await db.query<{ agent: string; tool: string; n: number }>(
    `SELECT r.agent, t.value ->> 'tool' AS tool, count(*)::int AS n FROM delivery_runs r CROSS JOIN LATERAL jsonb_array_elements(coalesce(r.tools, '[]'::jsonb)) AS t (value)
     WHERE r.created_at > now() - interval '7 days' GROUP BY 1, 2`,
  );
  return new Map(rows.map((x) => [`${x.agent} ${x.tool}`, x.n]));
};

interface Last {
  agent: string;
  created_at: Date;
  status: string;
  request_id: string | null;
  error: string | null;
}
const lasts = async (db: Queryable): Promise<Last[]> =>
  (
    await db.query<Last>(
      `(SELECT DISTINCT ON (agent) agent, created_at, status, request_id, error FROM delivery_runs ORDER BY agent, id DESC)
       UNION ALL (SELECT DISTINCT ON (agent) agent, created_at, status, NULL, error FROM radar_runs WHERE agent IS NOT NULL ORDER BY agent, id DESC)`,
    )
  ).rows;

interface Open extends Pick<RequestRow, 'id' | 'title' | 'stage' | 'stage_since' | 'attempts' | 'last_error' | 'busy_since' | 'on_hold'> {
  /** The agent whose turn it is, when one is due. */
  agent: AgentId | null;
  job: string | null;
  started_at: Date | null;
}

/** Every open request with whose turn it is. In build that is the oldest code an agent is due on. */
async function openRequests(db: Queryable): Promise<Open[]> {
  const { rows } = await db.query<Omit<Open, 'agent' | 'job'> & { code_ref: string | null; code_status: string | null; asks: boolean }>(
    `SELECT r.id, r.title, r.stage, r.stage_since, r.attempts, r.last_error, r.busy_since, r.on_hold, c.story_ref AS code_ref, c.status AS code_status, ${lastStart('r.id')} AS started_at,
       EXISTS (SELECT 1 FROM delivery_questions q WHERE q.request_id = r.id AND q.stage = r.stage AND q.answered_at IS NULL AND NOT q.dropped) AS asks
     FROM delivery_requests r LEFT JOIN LATERAL (
       SELECT c.story_ref, c.status FROM delivery_code c JOIN delivery_stories s ON s.request_id = c.request_id AND s.ref = c.story_ref
       WHERE c.request_id = r.id AND c.status IN ('asked', 'written') AND s.status IN ('todo', 'doing') ORDER BY c.id LIMIT 1) c ON r.stage = 'build'
     WHERE r.stage NOT IN ('done', 'cancelled') ORDER BY r.updated_at DESC LIMIT 300`,
  );
  return rows.map(({ code_ref, code_status, asks, ...r }) => {
    if (code_ref !== null) return { ...r, agent: code_status === 'asked' ? 'flightdeck-coder' : 'flightdeck-tester', job: `${code_status === 'asked' ? 'Writing' : 'Checking'} the code for ${code_ref}` };
    const agent = AGENT_STAGES.includes(r.stage) && !asks ? (STAGE_INFO[r.stage].agent ?? null) : null;
    return { ...r, agent, job: agent ? STAGE_INFO[r.stage].label : null };
  });
}

const sentence = (s: string): string => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
const days = (ms: number): string => {
  const d = Math.floor(ms / 86_400_000);
  return `${d} day${d === 1 ? '' : 's'}`;
};

/** What needs somebody's eye, the worst first. */
export function watchList(open: readonly Open[], now: Date): Watch[] {
  const about = (r: Open): Pick<Watch, 'request' | 'title'> => ({ request: r.id, title: r.title });
  const silent = open.filter((r) => r.busy_since && now.getTime() - r.busy_since.getTime() > STALE_JOB_MS);
  const failed = open.filter((r) => r.agent && !r.busy_since && r.attempts >= MAX_ATTEMPTS);
  // A build takes as long as it takes. Everything else is one person's decision.
  const waiting = open.filter((r) => !r.agent && !r.on_hold && !isOver(r.stage) && r.stage !== 'build' && now.getTime() - r.stage_since.getTime() > WAITS_TOO_LONG_MS);
  return [
    ...failed.map((r): Watch => ({ kind: 'failed', ...about(r), since: r.stage_since.toISOString(), text: `${agentName(r.agent as AgentId)} gave up after ${r.attempts} tries: ${sentence(r.last_error ?? 'no reason noted')} Open it and press “Try again”.` })),
    ...silent.map((r): Watch => ({ kind: 'silent', ...about(r), since: (r.busy_since as Date).toISOString(), text: 'The job has gone silent. Flight Control takes it back at its next look, within five minutes.' })),
    ...waiting.map((r): Watch => ({ kind: 'waiting', ...about(r), since: r.stage_since.toISOString(), text: `“${STAGE_INFO[r.stage].label}” has waited ${days(now.getTime() - r.stage_since.getTime())} for ${STAGE_INFO[r.stage].who || 'a person'}.` })),
  ];
}

const jobsOf = (t: Tally | undefined): { today: AgentJobs; week: AgentJobs } => ({
  today: { ok: t?.ok_today ?? 0, failed: t?.failed_today ?? 0, notUsed: t?.not_used_today ?? 0 },
  week: { ok: t?.ok ?? 0, failed: t?.failed ?? 0, notUsed: t?.not_used ?? 0 },
});

const modelNames = new Map<OpenWebUIClient, { at: number; names: readonly string[] | null }>();
const MODELS_FOR_MS = 60_000;
/** Which agents Open WebUI has, asked at most once a minute. */
async function known(chat: OpenWebUIClient | undefined, now: number): Promise<readonly string[] | null> {
  if (!chat) return [];
  const had = modelNames.get(chat);
  if (had && now - had.at < MODELS_FOR_MS) return had.names;
  const names = await chat.listModels().catch(() => null);
  modelNames.set(chat, { at: now, names });
  return names;
}

/** "FlightDeck delivery pipeline: the Coding Agent. Writes…" on a card that already has its name: "Writes…". */
export const whatItDoes = (description: string): string => {
  const text = description.replace(/^FlightDeck [^:]+:\s*/, '').replace(/^the [^.]+ Agent\.\s*/i, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export async function crewNow(db: Queryable, engine: Engine, chat: OpenWebUIClient | undefined, jiraProblem: { text: string; since: string } | null, now: Date, showCode = false): Promise<Crew> {
  const names = await known(chat, now.getTime());
  const byAgent = new Map([...(await tallies(db)), ...(await radarTallies(db))].map((t) => [t.agent, t]));
  const last = new Map((await lasts(db)).map((l) => [l.agent, l]));
  const open = await openRequests(db);
  const load = engine.load();
  const uses = await toolUses(db);
  const projects = await madeProjects(db);
  const { memory, usual } = engine.reach;
  const ready: Readonly<Record<Needs, boolean>> = { memory, repository: usual !== null || HOMES.some((h) => engine.homes[h]), nothing: true };
  const toolsOf = (id: string): readonly ToolName[] => AGENT_TOOLS[id as AgentId] ?? [];
  const jobsToday = [...byAgent.values()].filter((t) => t.agent in JOBS_OF).reduce((n, t) => n + t.ok_today + t.failed_today + t.not_used_today, 0);
  const member = (a: { id: string; name: string; description: string; baseModel: string; job: string }, team: CrewMember['team']): CrewMember => {
    const t = byAgent.get(a.id);
    const l = last.get(a.id);
    const mine = open.filter((r) => r.agent === a.id);
    return {
      id: a.id, name: team === 'delivery' ? agentName(a.id as AgentId) : a.name.replace(/^FlightDeck\s+/, ''), team, does: whatItDoes(a.description), jobs: JOBS_OF[a.id as AgentId] ?? [],
      tools: toolsOf(a.id).map((n) => ({ name: n, plain: TOOLS[n].plain, ready: ready[TOOLS[n].needs], uses: uses.get(`${a.id} ${n}`) ?? 0 })), instructions: a.job.replace('{name}', a.name),
      model: a.baseModel.replace(/^models\//, ''),
      connected: names === null ? null : names.includes(a.id),
      now: mine.filter((r) => r.busy_since).map((r) => ({ request: r.id, title: r.title, job: r.job ?? '', since: (r.started_at ?? (r.busy_since as Date)).toISOString() })),
      queued: mine.filter((r) => !r.busy_since && !r.on_hold && r.attempts < MAX_ATTEMPTS).length,
      ...jobsOf(t), averageMs: t?.average === null || t?.average === undefined ? null : Math.round(t.average), rewrites: t?.rewrites ?? 0,
      read: team === 'delivery' ? { jobs: t?.jobs ?? 0, memory: t?.memory ?? 0, context: t?.context ?? 0, past: t?.past ?? 0 } : null,
      last: l ? { at: l.created_at.toISOString(), ok: l.status !== 'error', request: l.request_id, error: l.status === 'error' ? l.error : null } : null,
    };
  };
  return {
    orchestrator: {
      name: 'Flight Control', what: 'Plain rules, no AI. It decides whose turn it is, gives each agent one job at a time with the same shared knowledge, checks every answer with code, tries again when one fails, and stops at every gate a person must pass.',
      running: load.running.length, waiting: load.waiting.length, places: load.places,
      limits: { jobsToday, jobsADay: MAX_RUNS_A_DAY.all, perRequest: MAX_RUNS_A_DAY.request, perPerson: MAX_RUNS_A_DAY.person, tries: MAX_ATTEMPTS, sendsBack: MAX_AUTO_ROUNDS },
    },
    agents: [...spec.agents.map((a) => member(a, 'delivery')), ...radarSpec.agents.map((a) => member(a, 'radar'))],
    watch: [...watchList(open, now), ...(jiraProblem ? [{ kind: 'jira', request: '', title: 'Jira', ...jiraProblem } satisfies Watch] : [])],
    repository: showCode ? usual : null,
    homes: HOMES.map((id) => ({ id, name: HOME_NAME[id], connected: engine.homes[id] })),
    projects: projects.map((p) => ({ name: p.name, about: p.about, home: HOME_NAME[p.home], repository: showCode ? (p.repo ?? '') : '', url: showCode ? p.url : null, branch: showCode ? p.base_branch : null, inTeamMemory: p.in_graph })),
  };
}

