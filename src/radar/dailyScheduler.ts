import { inRunWindow, nextRunAt } from './schedule.js';

/**
 * The server's own timer for the Radar's daily run. GitHub's scheduler has started 5 to 6 hours late, so
 * it only wakes the server during the night; this timer starts the run at exactly 7:00 AM IST. Render's free
 * plan stops a server after 15 minutes without a visit, so in the hours before 7:00 the server visits its own
 * public address, and only while an automation is switched on.
 */

const MINUTE_MS = 60_000;
/** Under Render's 15 minutes, with room for one slow visit. */
const BEAT_MS = 10 * MINUTE_MS;
/** After a failed check, and inside the 7:00 window, look again this soon. A run already made is not repeated. */
const RETRY_MS = MINUTE_MS;
/** A check that hangs (a dead database connection) is given up after this, so it cannot hold the timer past 7:00. */
const CHECK_TIMEOUT_MS = 30_000;
/** How long before 7:00 the server starts keeping itself awake: from 11:00 PM IST. */
const HOLD_MS = 8 * 60 * MINUTE_MS;
/** While something is switched on, look again this seldom, so the database can sleep through the night. */
const RECHECK_MS = 60 * MINUTE_MS;

export interface SchedulerDeps {
  /** Starts today's runs, if it is time and they have not been started. */
  runDue: () => Promise<unknown>;
  anyEnabled: () => Promise<boolean>;
  /** Visits the server's own public address. Unset where the server never sleeps. */
  keepAwake?: () => Promise<void>;
  log: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

async function withTimeout(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer in ${Math.ceil(ms / 1000)} seconds.`)), ms);
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function startDailyScheduler(d: SchedulerDeps): { stop: () => void } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let knownOnAt: number | undefined;

  const wanted = async (now: number): Promise<boolean> => {
    if (knownOnAt !== undefined && now - knownOnAt < RECHECK_MS) return true;
    try {
      const on = await d.anyEnabled();
      knownOnAt = on ? now : undefined;
      return on;
    } catch (err) {
      // The database did not answer. Something was on when last seen: stay awake rather than miss 7:00.
      if (knownOnAt === undefined) throw err;
      d.log.warn({ err }, 'radar schedule: could not re-check what is switched on; staying awake');
      return true;
    }
  };

  const beat = async (): Promise<void> => {
    const now = Date.now();
    if (inRunWindow(now)) await d.runDue();
    else if (d.keepAwake && nextRunAt(now) - now <= HOLD_MS && (await wanted(now))) await d.keepAwake();
  };

  const wait = (failed: boolean, began: number): number => {
    const now = Date.now();
    // 7:00 came while the last check was still going: run now.
    if (inRunWindow(now) && !inRunWindow(began)) return 0;
    return Math.max(1, Math.min(failed || inRunWindow(now) ? RETRY_MS : BEAT_MS, nextRunAt(now) - now));
  };

  const loop = async (): Promise<void> => {
    const began = Date.now();
    let failed = false;
    try {
      await withTimeout(beat(), Math.min(CHECK_TIMEOUT_MS, nextRunAt(began) - began));
    } catch (err) {
      failed = true;
      d.log.warn({ err }, 'radar schedule: this check failed; it will try again in a minute');
    }
    if (!stopped) timer = setTimeout(() => void loop(), wait(failed, began));
  };

  d.log.info({ nextRunAt: new Date(nextRunAt(Date.now())).toISOString() }, 'radar schedule: on');
  void loop();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

const VISIT_TIMEOUT_MS = 10_000;

/** One visit to the server's own address. "/" does not touch the database. */
export function visitor(publicUrl: string): () => Promise<void> {
  return async () => {
    const res = await fetch(`${publicUrl}/`, { signal: AbortSignal.timeout(VISIT_TIMEOUT_MS) });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`Own address answered HTTP ${res.status}.`);
  };
}
