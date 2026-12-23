import type { LoadGoal, SmokeStep } from '../delivery/tester.js';
import type { Fetch } from '../radar/upstream.js';

/**
 * The smoke test and the load test of a running site. Both only read: plain GETs, no sign-in, to one address that
 * somebody allowed beforehand. The load test is small on purpose; it says whether a change is slow, not how much
 * a site can take.
 */

export interface StepResult {
  name: string;
  path: string;
  passed: boolean;
  status: number | null;
  ms: number;
  problem: string | null;
}
export interface SmokeResult {
  passed: boolean;
  steps: StepResult[];
}

const STEP_TIMEOUT_MS = 10_000;
const MAX_PAGE_BYTES = 1_000_000;
const MAX_HOPS = 3;

export const LOAD_LIMITS = { users: 20, seconds: 30, requests: 3_000, pauseMs: 150 } as const;

const why = (e: unknown): string => (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'no answer in time' : 'could not be reached');

/** Follows a site's own redirects, never one that leads somewhere else. */
async function get(fetchImpl: Fetch, origin: string, path: string, signal: AbortSignal): Promise<{ status: number; body: string; left: string | null }> {
  let at = new URL(path, origin);
  for (let hop = 0; ; hop += 1) {
    const res = await fetchImpl(at.toString(), { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'flightdeck-check', Accept: 'text/html,application/json;q=0.9,*/*;q=0.5' }, signal });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (to === null || hop >= MAX_HOPS) return { status: res.status, body: await start(res), left: null };
    await res.body?.cancel();
    const next = new URL(to, at);
    if (next.origin !== origin) return { status: res.status, body: '', left: next.origin };
    at = next;
  }
}

/** The first part of a page: enough to look for words in, never a whole download. */
async function start(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  for (let size = 0; size < MAX_PAGE_BYTES; ) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

async function step(fetchImpl: Fetch, origin: string, s: SmokeStep): Promise<StepResult> {
  const began = performance.now();
  const done = (status: number | null, problem: string | null): StepResult => ({ name: s.name, path: s.path, passed: problem === null, status, ms: Math.round(performance.now() - began), problem });
  try {
    const { status, body, left } = await get(fetchImpl, origin, s.path, AbortSignal.timeout(STEP_TIMEOUT_MS));
    if (left !== null) return done(status, `it sends people on to ${left}, which is not checked`);
    if (status !== s.expect_status) return done(status, `answered ${status}, not ${s.expect_status}`);
    if (s.expect_text && !body.toLowerCase().includes(s.expect_text.toLowerCase())) return done(status, `“${s.expect_text}” is not on it`);
    return done(status, null);
  } catch (e) {
    return done(null, why(e));
  }
}

/** One step after the other, the way a person would click through. Every step runs, so one look shows all that is wrong. */
export async function runSmoke(fetchImpl: Fetch, origin: string, steps: readonly SmokeStep[]): Promise<SmokeResult> {
  const results: StepResult[] = [];
  for (const s of steps) results.push(await step(fetchImpl, origin, s));
  return { passed: results.length > 0 && results.every((r) => r.passed), steps: results };
}

export interface LoadResult {
  passed: boolean;
  requests: number;
  failed: number;
  errorRate: number;
  p50: number;
  p95: number;
  max: number;
  perSecond: number;
  users: number;
  seconds: number;
  goal: { p95_ms: number; max_error_rate: number };
  problems: string[];
}

/** The value that this share of the answers came within. */
export const percentile = (sorted: readonly number[], share: number): number => sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] ?? 0;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface LoadOptions {
  headers?: Record<string, string>;
  pauseMs?: number;
  /** What counts as answered well. By default anything but an error of the server or "too many requests". */
  good?: (status: number) => boolean;
}

/** People who each open one page after another, with a short pause, until the time is up. */
export async function runLoad(fetchImpl: Fetch, origin: string, goal: LoadGoal, o: LoadOptions = {}): Promise<LoadResult> {
  const users = Math.min(goal.users, LOAD_LIMITS.users);
  const seconds = Math.min(goal.seconds, LOAD_LIMITS.seconds);
  const good = o.good ?? ((status: number): boolean => status < 500 && status !== 429);
  const began = performance.now();
  const until = began + seconds * 1_000;
  const times: number[] = [];
  let sent = 0;
  let failed = 0;
  const person = async (n: number): Promise<void> => {
    for (let turn = n; performance.now() < until && sent < LOAD_LIMITS.requests; turn += 1) {
      sent += 1;
      const path = goal.paths[turn % goal.paths.length] ?? '/';
      const t = performance.now();
      try {
        const res = await fetchImpl(new URL(path, origin).toString(), { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'flightdeck-check', ...o.headers }, signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
        await res.arrayBuffer();
        if (!good(res.status)) failed += 1;
      } catch {
        failed += 1;
      }
      times.push(performance.now() - t);
      await sleep(o.pauseMs ?? LOAD_LIMITS.pauseMs);
    }
  };
  await Promise.all(Array.from({ length: users }, (_, n) => person(n)));
  const took = Math.max(1, performance.now() - began) / 1_000;
  const sorted = times.map(Math.round).sort((a, b) => a - b);
  const errorRate = times.length ? failed / times.length : 1;
  const p95 = percentile(sorted, 0.95);
  const problems = [
    ...(p95 > goal.p95_ms ? [`95 of 100 answers came within ${p95} ms; the goal is ${goal.p95_ms} ms`] : []),
    ...(errorRate > goal.max_error_rate ? [`${(errorRate * 100).toFixed(1)}% failed; at most ${(goal.max_error_rate * 100).toFixed(1)}% may`] : []),
  ];
  return {
    passed: problems.length === 0, requests: times.length, failed, errorRate: Math.round(errorRate * 10_000) / 10_000, p50: percentile(sorted, 0.5), p95, max: sorted.at(-1) ?? 0,
    perSecond: Math.round((times.length / took) * 10) / 10, users, seconds, goal: { p95_ms: goal.p95_ms, max_error_rate: goal.max_error_rate }, problems,
  };
}

export const smokeWords = (target: string, r: SmokeResult): string => {
  const bad = r.steps.filter((s) => !s.passed);
  return r.passed ? `Smoke test of ${target} passed: ${r.steps.length} of ${r.steps.length} steps.` : `Smoke test of ${target} failed: ${bad.map((s) => `${s.name} (${s.path}) ${s.problem ?? ''}`.trim()).join('; ')}.`;
};
export const loadWords = (target: string, r: LoadResult): string =>
  `Load test of ${target} ${r.passed ? 'passed' : 'failed'}: ${r.requests} requests from ${r.users} users in ${r.seconds} seconds, 95 of 100 within ${r.p95} ms, ${(r.errorRate * 100).toFixed(1)}% failed.${r.problems.length ? ` ${r.problems.join('; ')}.` : ''}`;
