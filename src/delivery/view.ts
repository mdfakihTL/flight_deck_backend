import type { Queryable } from '../db/db.js';
import type { PublicUser } from '../users/usersRepo.js';
import { takeBack } from './actions.js';
import type { Build } from './builds.js';
import {
  auditTotals, docCardsOf, feedEvents, lastEventsOf, listEvents, listRequests, openQuestionsOf, recentAudit,
  type AuditRow, type DocCard, type EventRow, type QuestionRow, type RequestRow, type StoryRow,
} from './deliveryRepo.js';
import { AI_SUBAGENTS, can, canSeeAll, has, infoOf, isAsker, isOver, MAIN_AGENTS, MAX_ATTEMPTS, seesDoc, type Actor, type Stage, type StepId } from './deliveryRules.js';
import type { Engine } from './engine.js';
import { buildNow, packagesNow, seriousNow } from './facts.js';
import { DEPTS, floorSettings, RUPEES_PER_MILLION, spendNow, spentThisMonth, type FloorSettings, type Spend } from './money.js';

/**
 * The floor as FlightDeck's screens know it: the same requests, agents, budgets and black box the demo shows, filled
 * from what really happened. The shapes are the app's (FlightDeck src/domain/types.ts). Walls hold here: what a seat
 * may not see is never sent.
 */

export type Browse = ((key: string) => string) | null;

const STATUS: Readonly<Record<Stage, string>> = {
  intake: 'captured', h0: 'captured', research: 'submitted', h1: 'tbd', spec: 'open', h2: 'spec_draft', branch: 'spec_approved', h3: 'branch_ready', build: 'in_build', h4: 'in_review', test: 'in_dev', h5: 'in_uat', h6: 'accepted',
  release: 'accepted', closed: 'closed', not_taken: 'not_taken',
};
const stepOf = (r: RequestRow): StepId => {
  if (!isOver(r.stage)) return r.stage as StepId;
  const was = r.previous_stage;
  const nowhere = was === null || was === 'closed' || was === 'not_taken';
  // Only what was released went all the way. Everything else shows the step at which it ended.
  if (r.stage === 'closed') return nowhere || was === 'release' ? 'close' : was;
  return nowhere ? 'intake' : was;
};

type StepState = 'readback' | 'working' | 'waiting' | 'question' | 'hold' | 'done';
function stateOf(r: RequestRow, question: QuestionRow | undefined): { stepState: StepState; holdReason?: string } {
  if (isOver(r.stage)) return { stepState: 'done' };
  if (r.on_hold) return { stepState: 'hold', holdReason: r.hold_reason ?? 'On hold' };
  if (question) return { stepState: 'question' };
  if (r.attempts >= MAX_ATTEMPTS) return { stepState: 'hold', holdReason: `Stopped after ${MAX_ATTEMPTS} tries: ${r.last_error ?? 'something went wrong.'}` };
  if (r.last_error && r.attempts === 0 && r.busy_since === null) return { stepState: 'hold', holdReason: r.last_error };
  if (r.stage === 'h3' && r.readback === 'asked') return { stepState: 'readback' };
  return { stepState: infoOf(r.stage)?.gate ? 'waiting' : 'working' };
}

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

const message = (e: EventRow) => ({ id: `m${e.id}`, at: e.at.getTime(), type: e.msg_type, from: e.from_id || e.actor_name, to: e.to_id, text: e.text, ...(e.tech ? { tech: e.tech } : {}), ...(e.via === 'jira' ? { via: 'jira' as const } : {}) });

const LANE: Readonly<Record<string, string>> = {
  candidates: 'business', tdrf_item: 'business', brd: 'business', mockup: 'business', acceptance: 'business', spec: 'build', context_pack: 'build', branch: 'build', code_diff: 'build', agent_prompts: 'build', scan_summary: 'build', release_notes: 'build',
  rollback_point: 'build', hidden_tests: 'test', test_plan: 'test', test_report: 'test', uat_guide: 'uat',
};
/** The versions that count, and the ones a newer version took the place of. What a taken-back decision set aside is left out. */
function artifactsOf(cards: readonly DocCard[], me: PublicUser) {
  const newest = new Map<string, number>();
  for (const c of cards) if (c.status !== 'superseded') newest.set(c.kind, Math.max(newest.get(c.kind) ?? 0, c.version));
  return cards.filter((c) => c.version <= (newest.get(c.kind) ?? 0)).map((c) => ({
    id: `a${c.id}`, kind: c.kind, title: c.title, version: `v${c.version}`, by: c.made_by, at: c.created_at.getTime(), lane: LANE[c.kind] ?? 'build', format: c.format, preview: seesDoc(me, c.kind) ? c.preview : 'Behind a wall for your role.',
  }));
}

/** Whether the change under review builds. The way to its log is for people who may see the code. */
function buildFor(r: RequestRow, me: PublicUser): Pick<Build, 'state' | 'checks' | 'unread'> | null {
  const build = buildNow(r);
  return build && { state: build.state, checks: build.checks.map(({ url, ...c }) => ({ ...c, ...(url && has(me, 'see.codeDiff') ? { url } : {}) })), ...(build.unread ? { unread: true } : {}) };
}

interface Parts {
  question: QuestionRow | undefined;
  events: readonly EventRow[];
  cards: readonly DocCard[];
  stories: readonly StoryRow[];
  keys: ReadonlyMap<string, string>;
  spend: { cost: number; tokens: number; nightMinutes: number } | undefined;
}

function requestItem(r: RequestRow, p: Parts, who: Actor, me: PublicUser, browse: Browse, now: number) {
  const live = p.stories.filter((s) => s.status !== 'removed');
  const storyKeys = live.map((s) => p.keys.get(`story:${s.ref}`)).filter((k) => k !== undefined);
  const root = p.keys.get('root:');
  const jiraKeys = storyKeys.length ? storyKeys : root ? [root] : [];
  const { stepState, holdReason } = stateOf(r, p.question);
  const byHand = r.stage === 'build' && r.build_way === 'A' && !(r.facts.done ?? []).includes('pushed');
  const planned = (infoOf(r.stage)?.minutes ?? 0) * (r.stage === 'build' || r.stage === 'test' ? Math.max(1, live.length) : 1);
  const spentMinutes = Math.max(0, now - r.stage_since.getTime()) / 60_000;
  const working = stepState === 'working' && !byHand;
  const back = takeBack(r, who);
  return {
    id: r.id, key: r.id, title: r.title, summary: cut(r.analysis?.summary ?? r.facts.research?.problem ?? r.source_text, 420), kind: r.kind, dept: r.dept, requesterId: r.asker_id, channel: r.channel, projects: r.projects, priority: r.priority,
    createdAt: r.created_at.getTime(), dueAt: (r.due_at ?? r.created_at).getTime(), stepId: stepOf(r), stepState, stepStartedAt: r.stage_since.getTime(),
    // The bar never claims to be done before the step is.
    workPlanned: planned, workLeft: working ? Math.max(planned * 0.06, planned - spentMinutes) : planned, stepCost: 0,
    status: r.stage === 'branch' && storyKeys.length ? 'in_jira' : STATUS[r.stage], approvals: r.approvals.map(({ name: _, ...a }) => a), jiraKeys, ...(r.branch ? { branch: r.branch } : {}), pipelineOn: r.agents_on, touchedBy: r.touched_by,
    ...(r.builder ? { builderId: r.builder } : {}), ...(r.build_way ? { buildWay: r.build_way } : {}), awaitingConfirm: r.stage === 'h3' && r.readback === 'ready',
    cost: p.spend?.cost ?? 0, tokens: p.spend?.tokens ?? 0, nightMinutes: Math.round(p.spend?.nightMinutes ?? 0), reworkCount: r.rework_count, messages: p.events.map(message), artifacts: artifactsOf(p.cards, me),
    ...(p.question ? { question: { fromAgentId: p.question.from_agent, toRole: p.question.to_role, text: p.question.question, ...(p.question.why ? { why: p.question.why } : {}), ...(p.question.options.length ? { options: p.question.options.map((o) => o.label) } : {}), ...(p.question.decision !== null ? { fixed: true } : {}), askedAt: p.question.created_at.getTime() } } : {}),
    focus: true, ...(holdReason ? { holdReason } : {}), piiRedacted: r.pii_removed, ...(r.outcome ? { outcome: r.outcome } : {}), ...(r.candidates.length ? { candidates: r.candidates } : {}),
    /** What only the real floor has. */
    live: {
      jiraUrls: browse ? Object.fromEntries([...jiraKeys, ...(root ? [root] : [])].map((k) => [k, browse(k)])) : {},
      ...(r.pull_url && has(me, 'see.codeDiff') ? { pullUrl: r.pull_url } : {}),
      stories: live.map((s) => ({ ref: s.ref, title: s.title, status: s.status, ...(p.keys.get(`story:${s.ref}`) ? { key: p.keys.get(`story:${s.ref}`) } : {}) })),
      byHand, takeBack: back ? { gate: infoOf(back.gate)?.gate ?? '', stage: back.gate } : null,
      canStop: !isOver(r.stage) && (isAsker(who, r) || can(who, 'request.hold')), canReopen: r.stage === 'not_taken' && (isAsker(who, r) || can(who, 'request.hold')),
      canRetry: stepState === 'hold' && !r.on_hold && r.attempts >= MAX_ATTEMPTS && can(who, 'request.hold'),
      serious: seriousNow(r, p.cards.filter((c) => c.kind === 'scan_summary').at(-1)?.preview),
      packages: packagesNow(r), build: buildFor(r, me), canKeepTogether: r.stage === 'h0' && r.candidates.filter((c) => c.tag !== 'requested').length > 1,
      ...(r.split_from ? { splitFrom: r.split_from } : {}), ...(r.duplicate_of ? { duplicateOf: r.duplicate_of } : {}),
    },
  };
}
export type RequestItem = ReturnType<typeof requestItem>;

async function itemsFor(db: Queryable, rows: readonly RequestRow[], who: Actor, me: PublicUser, browse: Browse, now: number, spend: Spend, events: readonly EventRow[]): Promise<RequestItem[]> {
  const ids = rows.map((r) => r.id);
  const questions = await openQuestionsOf(db, ids);
  const cards = await docCardsOf(db, ids);
  const stories = (await db.query<StoryRow>('SELECT id::text AS id, request_id, ref, title, detail, status, origin, updated_at FROM delivery_stories WHERE request_id = ANY($1::text[]) ORDER BY delivery_stories.id', [ids])).rows;
  const links = (await db.query<{ request_id: string; role: string; ref: string; issue_key: string }>("SELECT request_id, role, ref, issue_key FROM jira_links WHERE request_id = ANY($1::text[]) AND issue_key IS NOT NULL AND NOT gone AND role IN ('root', 'story')", [ids])).rows;
  const of = <T extends { request_id: string }>(all: readonly T[]): Map<string, T[]> => {
    const by = new Map<string, T[]>();
    for (const x of all) by.get(x.request_id)?.push(x) ?? by.set(x.request_id, [x]);
    return by;
  };
  const [q, c, s, l, e] = [of(questions), of(cards), of(stories), of(links), of(events)];
  return rows.map((r) => requestItem(r, { question: q.get(r.id)?.[0], events: e.get(r.id) ?? [], cards: c.get(r.id) ?? [], stories: s.get(r.id) ?? [], keys: new Map((l.get(r.id) ?? []).map((x) => [`${x.role}:${x.ref}`, x.issue_key])), spend: spend.requests.get(r.id) }, who, me, browse, now));
}

/** One request with its whole case file. */
export async function requestInFull(db: Queryable, r: RequestRow, who: Actor, me: PublicUser, browse: Browse, now: number): Promise<{ request: RequestItem; names: Record<string, string> }> {
  const events = await listEvents(db, r.id);
  const [request] = await itemsFor(db, [r], who, me, browse, now, await spendNow(db, [r.id]), events);
  if (!request) throw new Error('no such request');
  return { request, names: namesIn([r], events) };
}

/** Display names of people who have no seat of their own. */
function namesIn(rows: readonly RequestRow[], events: readonly EventRow[], audit: readonly AuditRow[] = []): Record<string, string> {
  const known: Record<string, string> = {};
  for (const e of events) if (e.actor_type === 'person' && e.from_id) known[e.from_id] = e.actor_name;
  for (const r of rows) {
    if (r.asker_id !== 'people') known[r.asker_id] = r.asked_by_name;
    for (const a of r.approvals) known[a.personaId] = a.name;
  }
  for (const a of audit) if (!known[a.actor] && a.actor_kind === 'person') known[a.actor] = a.actor;
  return Object.fromEntries(Object.entries(known).filter(([id]) => /^(user|jira)-|^people$/.test(id)));
}

// ------------------------------------------------------------------ the crew

const TOOL_OF_SUBAGENT: Readonly<Record<string, readonly string[]>> = {
  'kg-navigator': ['ask_project_memory', 'find_similar_feature', 'what_a_change_touches', 'find_existing_tests', 'look_up_api'], 'code-mapper': ['search_project_code', 'list_code_files', 'read_code_file'], 'sql-reader': ['look_up_table'],
};

async function crew(db: Queryable, s: FloorSettings, spend: Spend, has_: { agents: boolean; memory: boolean; repo: boolean; jira: boolean; sites: boolean }) {
  const month = "date_trunc('month', at AT TIME ZONE 'Asia/Kolkata') = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')";
  const tools = new Map((await db.query<{ tool: string; n: number }>("SELECT t->>'tool' AS tool, count(*)::int AS n FROM delivery_runs x, jsonb_array_elements(x.tools) t WHERE date_trunc('month', x.created_at AT TIME ZONE 'Asia/Kolkata') = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') GROUP BY 1")).rows.map((r) => [r.tool, r.n]));
  const kinds = new Map((await db.query<{ kind: string; n: number }>(`SELECT kind, count(*)::int AS n FROM delivery_events WHERE ${month} GROUP BY kind`)).rows.map((r) => [r.kind, r.n]));
  const told = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM delivery_events WHERE jira_comment IS NOT NULL AND ${month}`)).rows[0]?.n ?? 0;
  const sum = (names: readonly string[]): number => names.reduce((n, t) => n + (tools.get(t) ?? 0), 0);
  const runs = [...spend.agents.values()].reduce((n, a) => n + a.runs, 0);
  const checks = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM delivery_checks WHERE ${month.replace('at AT', 'created_at AT')}`)).rows[0]?.n ?? 0;
  const main = MAIN_AGENTS.map((id) => {
    const a = spend.agents.get(id);
    const set = s.agents[id];
    const resting = (a?.costToday ?? 0) >= set.dailyCeiling;
    return {
      id, status: !has_.agents ? 'draft' : set.paused ? 'paused' : resting ? 'resting' : 'live', dailyCeiling: set.dailyCeiling, ...(set.perJobCap !== undefined ? { perJobCap: set.perJobCap } : {}),
      stats: { jobsDone: a?.ok ?? 0, readbackMatch: a?.ok ? a.firstTry / a.ok : 0, firstPass: a?.runs ? a.ok / a.runs : 0, avgMinutes: Math.round((a?.minutes ?? 0) * 10) / 10, costToday: a?.costToday ?? 0, costMonth: a?.costMonth ?? 0, tokensMonth: a?.tokensMonth ?? 0, active: 0 },
    };
  });
  const sub = (id: string, live: boolean, calls: number, cost = 0) => ({ id, live, callsMonth: calls, costPerCall: cost });
  const subagents = [
    ...AI_SUBAGENTS.map((id) => { const a = spend.agents.get(id); return sub(id, has_.agents, a?.runs ?? 0, a?.runs ? a.costMonth / a.runs : 0); }),
    sub('pii-shield', true, kinds.get('raised') ?? 0), sub('cost-meter', true, runs), sub('notifier', has_.jira, told),
    ...Object.entries(TOOL_OF_SUBAGENT).map(([id, names]) => sub(id, has_.memory || (id === 'code-mapper' && has_.repo), sum(names))),
    sub('branch-keeper', has_.repo, kinds.get('branch_ready') ?? 0), sub('rollback-keeper', has_.repo, kinds.get('merged') ?? 0), sub('test-runner', has_.sites, checks), sub('ctx-reader', has_.repo, kinds.get('schematic') ?? 0), sub('ctx-uploader', has_.repo, kinds.get('schematic') ?? 0),
  ];
  return { agents: main, subagents };
}

// ------------------------------------------------------------------ everything a page needs at once

const LAST_MESSAGES = 12;

export async function floorNow(db: Queryable, who: Actor, me: PublicUser, engine: Engine, o: { browse: Browse; sites: readonly string[]; now: number }) {
  const mine = canSeeAll(me) ? null : me.id;
  const rows = await listRequests(db, mine);
  const spend = await spendNow(db, null);
  const settings = await floorSettings(db);
  const events = await lastEventsOf(db, rows.map((r) => r.id), LAST_MESSAGES);
  const audit = has(me, 'audit.view') ? await recentAudit(db) : [];
  const feed = await feedEvents(db, mine);
  const repo = engine.homes.github || engine.homes.aws || engine.reach.usual !== null;
  return {
    now: o.now, requests: await itemsFor(db, rows, who, me, o.browse, o.now, spend, events),
    ...(await crew(db, settings, spend, { agents: engine.connected, memory: engine.reach.memory, repo, jira: o.browse !== null, sites: o.sites.length > 0 })),
    budgets: DEPTS.map((dept) => { const d = settings.depts[dept]; const daily = spend.depts.get(dept) ?? []; return { dept, monthly: d.monthly, policy: d.policy, requestCap: d.requestCap, spentMTD: spentThisMonth(daily), daily, ...(d.topUp ? { topUp: d.topUp } : {}) }; }),
    org: { monthlyCap: settings.monthlyCap, ratePerMTokens: RUPEES_PER_MILLION, agentDailyCeiling: 1_000, platformMonthly: 0, platformSpentMTD: 0 },
    feed: feed.flatMap((e) => (e.data.feed ? [{ id: `f${e.id}`, at: e.at.getTime(), tone: e.data.feed.tone, text: e.data.feed.text, requestId: e.request_id, actor: e.from_id || e.actor_name }] : [])),
    audit: audit.map((a) => ({ id: `u${a.id}`, at: a.at.getTime(), actor: a.actor, actorKind: a.actor_kind, ...(a.role ? { role: a.role } : {}), action: a.action, ...(a.target ? { target: a.target } : {}), ...(a.level !== null ? { level: a.level } : {}), result: a.result, ...(a.detail ? { detail: a.detail } : {}), ...(a.control ? { control: a.control } : {}) })),
    auditCounts: await auditTotals(db),
    names: namesIn(rows, events, audit),
    connections: { agents: engine.connected, memory: engine.reach.memory, jira: o.browse !== null, github: engine.homes.github, aws: engine.homes.aws, testSites: o.sites },
  };
}
