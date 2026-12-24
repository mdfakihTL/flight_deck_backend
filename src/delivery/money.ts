import type { Queryable } from '../db/db.js';
import type { Priority, RequestRow } from './deliveryRepo.js';
import { MAIN_AGENTS, type MainAgent } from './deliveryRules.js';
import { agentName } from './say.js';

/**
 * The Cost Meter: what agents spent, which department pays, and when an agent has to stop. Plain rules, no AI. The
 * rules are the app's (FlightDeck src/domain/budget.ts). A budget nobody set limits nothing.
 */

export const RUPEES_PER_MILLION = 175;
export const costOf = (tokens: number): number => (tokens / 1_000_000) * RUPEES_PER_MILLION;
/** Where the model does not say how much it used: about four characters a token. */
export const tokensIn = (chars: number): number => Math.ceil(chars / 4);

export const DEPTS = ['tech', 'ops', 'finance', 'admissions', 'support', 'hr'] as const;
export type Dept = (typeof DEPTS)[number];
export type BudgetPolicy = 'pause_non_urgent' | 'ask_head' | 'soft_limit';
export interface TopUp {
  amount: number;
  by: string;
  at: number;
  status: 'pending' | 'approved' | 'rejected';
}
export interface DeptSetting {
  monthly: number;
  policy: BudgetPolicy;
  requestCap: number;
  topUp?: TopUp;
}
export interface AgentSetting {
  paused: boolean;
  dailyCeiling: number;
  perJobCap?: number;
}
export interface FloorSettings {
  depts: Readonly<Record<Dept, DeptSetting>>;
  agents: Readonly<Record<MainAgent, AgentSetting>>;
  monthlyCap: number;
}

const DAILY_CEILING = 1_000;
const NO_BUDGET: DeptSetting = { monthly: 0, policy: 'ask_head', requestCap: 0 };
const NO_AGENT: AgentSetting = { paused: false, dailyCeiling: DAILY_CEILING };

export async function floorSettings(db: Queryable): Promise<FloorSettings> {
  const { rows } = await db.query<{ key: string; value: object }>('SELECT key, value FROM floor_settings');
  const at = new Map(rows.map((r) => [r.key, r.value]));
  return {
    depts: Object.fromEntries(DEPTS.map((d) => [d, { ...NO_BUDGET, ...at.get(`dept:${d}`) }])) as Record<Dept, DeptSetting>,
    agents: Object.fromEntries(MAIN_AGENTS.map((a) => [a, { ...NO_AGENT, ...at.get(`agent:${a}`) }])) as Record<MainAgent, AgentSetting>,
    monthlyCap: (at.get('org') as { monthlyCap?: number } | undefined)?.monthlyCap ?? 0,
  };
}

export async function saveSetting(db: Queryable, key: string, value: object, by: string): Promise<void> {
  await db.query('INSERT INTO floor_settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()', [key, JSON.stringify(value), by.slice(0, 120)]);
}

const IST = "AT TIME ZONE 'Asia/Kolkata'";
const THIS_MONTH = `date_trunc('month', x.created_at ${IST}) = date_trunc('month', now() ${IST})`;

export interface Spend {
  /** By agent. The money of a main agent holds what its subagents used; a subagent's is its own. */
  agents: Map<string, { runs: number; ok: number; firstTry: number; minutes: number; costToday: number; costMonth: number; tokensMonth: number }>;
  /** By department, this month, day by day. */
  depts: Map<string, number[]>;
  requests: Map<string, { cost: number; tokens: number; nightMinutes: number }>;
}

/** What was spent, from the record of every call. */
export async function spendNow(db: Queryable, requestIds: readonly string[] | null): Promise<Spend> {
  type A = { agent: string; runs: number; ok: number; first_try: number; ms: number; cost_today: number; cost_month: number; tokens_month: number };
  const agents = (await db.query<A>(
    `SELECT agent, count(*)::int AS runs, (count(*) FILTER (WHERE status = 'ok'))::int AS ok, (count(*) FILTER (WHERE status = 'ok' AND tries = 1))::int AS first_try, coalesce(avg(duration_ms) FILTER (WHERE status = 'ok'), 0)::float8 AS ms,
       coalesce(sum(cost) FILTER (WHERE (x.created_at ${IST})::date = (now() ${IST})::date), 0)::float8 AS cost_today, coalesce(sum(cost) FILTER (WHERE ${THIS_MONTH}), 0)::float8 AS cost_month, coalesce(sum(tokens) FILTER (WHERE ${THIS_MONTH}), 0)::int AS tokens_month
     FROM delivery_runs x GROUP BY agent`)).rows;
  const led = new Map((await db.query<{ lead: string; today: number; month: number; tokens: number }>(
    `SELECT lead, coalesce(sum(cost) FILTER (WHERE (x.created_at ${IST})::date = (now() ${IST})::date), 0)::float8 AS today, coalesce(sum(cost) FILTER (WHERE ${THIS_MONTH}), 0)::float8 AS month, coalesce(sum(tokens) FILTER (WHERE ${THIS_MONTH}), 0)::int AS tokens
     FROM delivery_runs x GROUP BY lead`)).rows.map((l) => [l.lead, l]));
  const depts = (await db.query<{ dept: string; day: number; cost: number }>(
    `SELECT r.dept, extract(day FROM x.created_at ${IST})::int AS day, sum(x.cost)::float8 AS cost FROM delivery_runs x JOIN delivery_requests r ON r.id = x.request_id WHERE ${THIS_MONTH} GROUP BY 1, 2`)).rows;
  const requests = (await db.query<{ request_id: string; cost: number; tokens: number; night: number }>(
    `SELECT request_id, sum(cost)::float8 AS cost, sum(tokens)::int AS tokens, (coalesce(sum(duration_ms) FILTER (WHERE extract(hour FROM created_at ${IST}) >= 18 OR extract(hour FROM created_at ${IST}) < 9), 0) / 60000.0)::float8 AS night
     FROM delivery_runs WHERE $1::text[] IS NULL OR request_id = ANY($1::text[]) GROUP BY request_id`, [requestIds ? [...requestIds] : null])).rows;
  const byDept = new Map<string, number[]>();
  for (const d of depts) {
    const days = byDept.get(d.dept) ?? [];
    byDept.set(d.dept, Object.assign(Array.from({ length: Math.max(days.length, d.day) }, (_, n) => days[n] ?? 0), { [d.day - 1]: d.cost }));
  }
  return {
    agents: new Map(agents.map((a) => [a.agent, { runs: a.runs, ok: a.ok, firstTry: a.first_try, minutes: a.ms / 60_000, costToday: led.get(a.agent)?.today ?? a.cost_today, costMonth: led.get(a.agent)?.month ?? a.cost_month, tokensMonth: led.get(a.agent)?.tokens ?? a.tokens_month }])),
    depts: byDept,
    requests: new Map(requests.map((r) => [r.request_id, { cost: r.cost, tokens: r.tokens, nightMinutes: r.night }])),
  };
}

const total = (days: readonly number[] | undefined): number => (days ?? []).reduce((n, d) => n + d, 0);
export const deptOf = (r: Pick<RequestRow, 'dept'>): Dept => DEPTS.find((d) => d === r.dept) ?? 'tech';

export interface Blocker {
  /** paused: its jobs wait quietly. budget and turn: the request says why it stands still. */
  kind: 'paused' | 'budget' | 'turn';
  reason: string;
}

/** May this agent work on this request now? Null when it may. Urgent work goes on when a budget is used up. */
export function blockerFor(s: FloorSettings, spent: Spend, r: Pick<RequestRow, 'id' | 'dept'> & { priority: Priority }, agent: MainAgent): Blocker | null {
  const a = s.agents[agent];
  const name = agentName(agent);
  if (a.paused) return { kind: 'paused', reason: `The ${name} is paused.` };
  if ((spent.agents.get(agent)?.costToday ?? 0) >= a.dailyCeiling) return { kind: 'budget', reason: `The ${name} reached its daily ceiling of ₹${a.dailyCeiling}. It rests until midnight.` };
  const dept = deptOf(r);
  const d = s.depts[dept];
  if (r.priority === 'urgent') return null;
  const cost = spent.requests.get(r.id)?.cost ?? 0;
  if (d.requestCap > 0 && cost >= d.requestCap) return { kind: 'budget', reason: `This request reached its cap of ₹${d.requestCap}. It holds and asks the department.` };
  if (d.monthly > 0 && d.policy !== 'soft_limit' && total(spent.depts.get(dept)) >= d.monthly) return { kind: 'budget', reason: d.policy === 'ask_head' ? 'Department budget used up: waiting for the department head to approve more.' : 'Department budget used up: non-urgent work waits for a top-up or the 1st.' };
  if (s.monthlyCap > 0 && [...spent.depts.values()].reduce((n, days) => n + total(days), 0) >= s.monthlyCap) return { kind: 'budget', reason: 'The company’s AI budget for this month is used up.' };
  return null;
}
export const spentThisMonth = total;
