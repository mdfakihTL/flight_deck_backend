import type { Queryable } from '../db/db.js';
import { AUTOMATION_IDS, type AutomationId } from './cardBuilder.js';
import { iso, type Actor } from './ideasRepo.js';
import { recentRunsFor } from './runsRepo.js';
import type { RadarRun } from './runsRepo.js';

/** The Radar's card-building automations and their counters. */

/** Real (card-building) runs a day per automation, by hand and on schedule together. */
export const MAX_REAL_RUNS_PER_DAY = 3;
/** Tests a day per automation: a test builds nothing but still spends AI credit. */
export const MAX_TESTS_PER_DAY = 10;

export interface RadarAutomation {
  id: AutomationId;
  enabled: boolean;
  testedAt?: string;
  maxCardsPerRun: number;
  realRunsToday: number;
  testsToday: number;
  maxRealRunsPerDay: number;
  maxTestsPerDay: number;
  lastRun?: RadarRun;
}

interface AutomationRow {
  id: AutomationId;
  enabled: boolean;
  tested_at: Date | string | null;
  max_cards_per_run: number;
}

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** The start of today in IST, as an ISO time: the daily caps reset at IST midnight. */
export function istDayStartIso(now: number): string {
  return new Date(Math.floor((now + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS).toISOString();
}

export async function findAutomation(db: Queryable, id: AutomationId, lock = false): Promise<AutomationRow | null> {
  const { rows } = await db.query<AutomationRow>(
    `SELECT id, enabled, tested_at, max_cards_per_run FROM radar_automations WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  return rows[0] ?? null;
}

/** Real runs and tests this automation made since IST midnight. */
export async function runsToday(db: Queryable, id: AutomationId, now: number): Promise<{ real: number; tests: number }> {
  const { rows } = await db.query<{ real: number; tests: number }>(
    `SELECT count(*) FILTER (WHERE NOT dry)::int AS real, count(*) FILTER (WHERE dry)::int AS tests
     FROM radar_runs WHERE automation = $1 AND created_at >= $2::timestamptz`,
    [id, istDayStartIso(now)],
  );
  return { real: Number(rows[0]?.real ?? 0), tests: Number(rows[0]?.tests ?? 0) };
}

export async function listAutomations(db: Queryable, now: number): Promise<RadarAutomation[]> {
  const found = await db.query<AutomationRow>('SELECT id, enabled, tested_at, max_cards_per_run FROM radar_automations');
  const rows = AUTOMATION_IDS.flatMap((id) => found.rows.filter((r) => r.id === id));
  return Promise.all(
    rows.map(async (r) => {
      const [counts, last] = await Promise.all([runsToday(db, r.id, now), recentRunsFor(db, r.id, 1)]);
      return {
        id: r.id,
        enabled: r.enabled,
        ...(r.tested_at ? { testedAt: iso(r.tested_at) } : {}),
        maxCardsPerRun: Number(r.max_cards_per_run),
        realRunsToday: counts.real,
        testsToday: counts.tests,
        maxRealRunsPerDay: MAX_REAL_RUNS_PER_DAY,
        maxTestsPerDay: MAX_TESTS_PER_DAY,
        ...(last[0] ? { lastRun: last[0] } : {}),
      };
    }),
  );
}

export async function markTested(db: Queryable, id: AutomationId, actor: Actor | null): Promise<void> {
  await db.query('UPDATE radar_automations SET tested_at = now(), updated_by = $2, updated_at = now() WHERE id = $1', [id, actor?.id ?? null]);
}

export async function setEnabled(db: Queryable, id: AutomationId, enabled: boolean, actor: Actor): Promise<void> {
  await db.query('UPDATE radar_automations SET enabled = $2, updated_by = $3, updated_at = now() WHERE id = $1', [id, enabled, actor.id]);
}

/**
 * Claims the day's scheduled run, once: the first caller gets the switched-on automations in schedule
 * order, every later caller that day gets none.
 */
export async function claimScheduleDay(db: Queryable, day: string): Promise<AutomationId[]> {
  const { rows } = await db.query<{ id: AutomationId; enabled: boolean }>(
    'UPDATE radar_automations SET schedule_day = $1::date WHERE schedule_day IS DISTINCT FROM $1::date RETURNING id, enabled',
    [day],
  );
  const on = new Set(rows.filter((r) => r.enabled).map((r) => r.id));
  return AUTOMATION_IDS.filter((id) => on.has(id));
}

/** Switched-on automations, in schedule order (news, then outside cards, then inside cards). */
export async function enabledAutomations(db: Queryable): Promise<AutomationId[]> {
  const { rows } = await db.query<{ id: AutomationId }>('SELECT id FROM radar_automations WHERE enabled');
  const on = new Set(rows.map((r) => r.id));
  return AUTOMATION_IDS.filter((id) => on.has(id));
}
