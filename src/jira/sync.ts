import { randomUUID } from 'node:crypto';
import type { Db } from '../db/db.js';
import type { Engine, Log } from '../delivery/engine.js';
import { UpstreamError } from '../radar/upstream.js';
import { isPassing, type JiraClient, type JiraProject } from './jiraClient.js';
import { allKeys, dirtyRequests, endLease, linkByKey, syncState, takeLease, type SyncRow, type Waiting } from './jiraRepo.js';
import { pullBack, pullGone, pullIssue } from './pull.js';
import type { PullDeps } from './pullActor.js';
import { pushRequest } from './push.js';

/**
 * Keeps one Jira project and FlightDeck in step. A pass first reads what people changed in Jira, then writes
 * what changed here, so neither side ever overwrites something it has not seen: a request with an item that could
 * not be read is not written to until it can. One pass at a time, across
 * every server on the same database (a lease). Passes start on a timer, when Jira says something changed (its
 * automation rule), when a request changes here, and when the super admin asks.
 */

export interface SyncDeps {
  db: Db;
  jira: JiraClient;
  engine: Engine;
  log: Log;
  urlOf: (requestId: string) => string | null;
  /** 0: no timer. */
  everySeconds: number;
  /** Changes come in bursts: wait this long, then make one pass. */
  settleMs?: number;
}

export interface PassResult {
  ran: boolean;
  /** Items read from Jira, and requests written to it. */
  read: number;
  wrote: number;
  problems: string[];
}

export interface JiraSync {
  syncNow: (full?: boolean) => Promise<PassResult>;
  /** Asks for a pass soon. */
  nudge: () => void;
  start: () => void;
  stop: () => Promise<void>;
  state: () => Promise<SyncRow | null>;
}

const LEASE_SECONDS = 300;
const RENEW_EVERY_MS = 60_000;
/** An item that fails this often for its own sake (not because Jira is down) is left alone until somebody changes it. */
const MAX_ITEM_TRIES = 10;
const FULL_EVERY_MS = 10 * 60_000;
const OVERLAP_MINUTES = 5;
const PROJECT_TTL_MS = 10 * 60_000;
const SETTLE_MS = 1_500;
const BUSY_RETRY_MS = 15_000;
const MAX_PROBLEMS = 5;
/** A request Jira keeps refusing, or that waits for long, rests this long, or until it changes, so it never holds up the others. */
const MAX_REFUSALS = 3;
const LONG_WAIT_MS = 10 * 60_000;
const REST_MS = 15 * 60_000;
/** Waiting is ordinary and mostly over by the next pass. From this many passes on, the Jira link page says so. */
const TELL_AFTER = 3;
/** This many items gone at once is a permission that changed, not people deleting them. */
const TOO_MANY_GONE = 4;

/** A request whose last pushes left something, and why. */
interface Stuck extends Waiting {
  times: number;
  refusals: number;
  since: number;
  at: number;
  why: string;
}
const isResting = (x: Stuck): boolean => (x.refusals >= MAX_REFUSALS || x.at - x.since > LONG_WAIT_MS) && Date.now() - x.at < REST_MS;
const wordsFor = (e: unknown): string => (e instanceof UpstreamError ? e.message : 'Something went wrong on the server.');

export function createJiraSync(d: SyncDeps): JiraSync {
  const { db, jira, log } = d;
  const key = jira.projectKey;
  const pull: PullDeps = d;
  let running: Promise<PassResult> | null = null;
  let again = false;
  let soon: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const bad = new Map<string, { updated: string; times: number }>();
  const stuck = new Map<string, Stuck>();
  let cached: { at: number; project: JiraProject } | undefined;

  async function projectNow(): Promise<JiraProject> {
    if (cached && Date.now() - cached.at < PROJECT_TTL_MS) return cached.project;
    const project = await jira.project();
    if (!project) throw new UpstreamError('jira', `Jira has no project ${key}, or FlightDeck’s account cannot see it. Make it with npm run jira:setup.`);
    cached = { at: Date.now(), project };
    return project;
  }

  /** Runs each piece of a pass on its own, so one bad item never stops the rest. */
  function tally() {
    const problems: string[] = [];
    const attempt = async (what: object, work: () => Promise<void>): Promise<{ ok: boolean; err?: unknown }> => {
      try {
        await work();
        return { ok: true };
      } catch (err) {
        log.warn({ err, ...what }, 'jira sync: one item failed');
        if (problems.length < MAX_PROBLEMS) problems.push(`${Object.values(what).join(' ')}: ${wordsFor(err)}`);
        return { ok: false, err };
      }
    };
    return { problems, attempt };
  }
  type Attempt = ReturnType<typeof tally>['attempt'];

  /** One changed item. "left alone" when it keeps failing and nobody changed it since. */
  async function readItem(attempt: Attempt, i: { key: string; updated: string }, joinedAt: Date): Promise<boolean> {
    const before = bad.get(i.key);
    const times = before?.updated === i.updated ? before.times : 0;
    if (times >= MAX_ITEM_TRIES) return true;
    const out = await attempt({ item: i.key }, () => pullIssue(pull, i.key, i.updated, joinedAt));
    if (out.ok) bad.delete(i.key);
    else if (!isPassing(out.err)) bad.set(i.key, { updated: i.updated, times: times + 1 });
    return out.ok;
  }

  /** Writes one request to Jira. What Jira refuses is remembered: after a few tries it rests, and the reason stays on the Jira link page. */
  async function writeOne(attempt: Attempt, problems: string[], project: JiraProject, w: Waiting): Promise<boolean> {
    let left: string[] = [];
    let refused = false;
    const out = await attempt({ request: w.id }, async () => {
      const l = await pushRequest(d, project, w.id);
      left = [...l.refused, ...l.waiting];
      refused = l.refused.length > 0;
    });
    if (out.ok && left.length === 0) {
      stuck.delete(w.id);
      return true;
    }
    // Jira itself is away: not this request's fault.
    if (!out.ok && isPassing(out.err)) return false;
    const last = stuck.get(w.id);
    const before = last?.changes === w.changes ? last : undefined;
    const times = (before?.times ?? 0) + 1;
    const refusals = (before?.refusals ?? 0) + (refused || !out.ok ? 1 : 0);
    const why = `${w.id}: ${out.ok ? left.join('; ') : wordsFor(out.err)}`;
    stuck.set(w.id, { ...w, times, refusals, since: before?.since ?? Date.now(), at: Date.now(), why });
    if (out.ok && (refused || times >= TELL_AFTER) && problems.length < MAX_PROBLEMS) problems.push(why);
    return false;
  }

  /** Looks for items that are not in the project any more, and for those that came back. */
  const readGone = async (attempt: Attempt, blocked: Set<string>, hold: () => Promise<void>): Promise<boolean> =>
    (
      await attempt({ check: 'Deleted items' }, async () => {
        const there = new Set((await jira.search(`project = "${key}" ORDER BY created ASC`)).map((i) => i.key));
        const links = await allKeys(db);
        const lost = links.filter((l) => !l.gone && !there.has(l.issue_key ?? ''));
        if (there.size === 0 && lost.length >= TOO_MANY_GONE) throw new UpstreamError('jira', 'Jira shows none of the items any more. FlightDeck’s account may have lost its access to the project, so nothing was taken as deleted.');
        for (const link of [...lost, ...links.filter((l) => l.gone && there.has(l.issue_key ?? ''))]) {
          await hold();
          if (!(await attempt({ item: link.issue_key }, () => (link.gone ? pullBack(pull, link) : pullGone(pull, link)))).ok) blocked.add(link.request_id);
        }
      })
    ).ok;

  async function pass(full: boolean): Promise<PassResult> {
    const token = randomUUID();
    const row = await takeLease(db, key, token, LEASE_SECONDS);
    if (!row) return { ran: false, read: 0, wrote: 0, problems: [] };
    const startedAt = new Date();
    let renewed = Date.now();
    /** Keeps the lease during a long pass. Lost it (this server stood still): the other one goes on, this one stops. */
    const hold = async (): Promise<void> => {
      if (Date.now() - renewed < RENEW_EVERY_MS) return;
      if (!(await takeLease(db, key, token, LEASE_SECONDS))) throw new UpstreamError('jira', 'Another server took over this pass.');
      renewed = Date.now();
    };
    const { problems, attempt } = tally();
    const blocked = new Set<string>();
    let read = 0;
    let wrote = 0;
    let pulled = false;
    let wantFull = full || !row.last_full_at || startedAt.getTime() - row.last_full_at.getTime() > FULL_EVERY_MS;
    try {
      const project = await projectNow();
      const since = row.last_ok_at ?? row.joined_at;
      const minutes = Math.ceil((startedAt.getTime() - since.getTime()) / 60_000) + OVERLAP_MINUTES;
      const found = await jira.search(`project = "${key}" AND updated >= "-${minutes}m" ORDER BY created ASC`);
      let allRead = true;
      for (const i of found) {
        await hold();
        read += 1;
        if (await readItem(attempt, i, row.joined_at)) continue;
        allRead = false;
        const link = await linkByKey(db, i.key);
        if (link) blocked.add(link.request_id);
      }
      if (wantFull) wantFull = await readGone(attempt, blocked, hold);
      pulled = allRead;
      const resting = [...stuck.values()].filter(isResting);
      for (const w of await dirtyRequests(db, resting)) {
        if (blocked.has(w.id)) continue;
        await hold();
        if (await writeOne(attempt, problems, project, w)) wrote += 1;
      }
      problems.push(...resting.filter((x) => stuck.get(x.id) === x).map((x) => x.why).slice(0, MAX_PROBLEMS - problems.length));
    } catch (err) {
      log.warn({ err }, 'jira sync failed');
      problems.push(wordsFor(err));
    }
    await endLease(db, key, token, { startedAt, full: wantFull, pulled, error: problems.length ? problems.join(' · ').slice(0, 1_000) : null });
    return { ran: true, read, wrote, problems };
  }

  async function syncNow(full = false): Promise<PassResult> {
    if (running) {
      again = true;
      return running;
    }
    running = pass(full);
    try {
      const out = await running;
      if (!out.ran) nudgeIn(BUSY_RETRY_MS);
      return out;
    } finally {
      running = null;
      if (again) {
        again = false;
        nudgeIn(d.settleMs ?? SETTLE_MS);
      }
    }
  }

  function nudgeIn(ms: number): void {
    if (stopped || soon) return;
    soon = setTimeout(() => {
      soon = undefined;
      syncNow().catch((err: unknown) => log.error({ err }, 'jira sync could not run'));
    }, ms);
    soon.unref();
  }
  const nudge = (): void => (running ? void (again = true) : nudgeIn(d.settleMs ?? SETTLE_MS));

  return {
    syncNow,
    nudge,
    start: () => {
      if (d.everySeconds <= 0 || timer) return;
      timer = setInterval(nudge, d.everySeconds * 1_000);
      timer.unref();
      nudge();
    },
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(soon);
      await running?.catch(() => undefined);
    },
    state: () => syncState(db, key),
  };
}
