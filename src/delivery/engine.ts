import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../db/db.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import type { ProjectMemoryClient } from '../radar/projectMemory.js';
import { UpstreamError } from '../radar/upstream.js';
import * as act from './actions.js';
import { AgentAnswerError } from './askAgent.js';
import { createBuildWatch } from './buildWatch.js';
import type { CodeHomes, CodeHost } from './codeHost.js';
import type { CodeFile } from './coder.js';
import { copiedFrom } from './copiedCode.js';
import { beatJob, claimJob, findRequest, insertRun, listIdle, listQuestions, openQuestions, patchRequest, releaseJobs, runsToday, type RequestRow } from './deliveryRepo.js';
import { AGENT_STAGES, JOB_BEAT_MS, MAX_ATTEMPTS, MAX_RUNS_A_DAY, Refused, STALE_JOB_MS, type Actor, type AgentId, type Stage, type StoryStatus } from './deliveryRules.js';
import { gather, NOTHING_READ, type Gathered } from './gather.js';
import { jobFor } from './jobs/index.js';
import type { Job } from './jobs/job.js';
import type { Look } from './looks.js';
import { metered, type Meter } from './meter.js';
import type { PackageIndex } from './npm.js';
import { blockerFor, costOf, floorSettings, spendNow, type Blocker } from './money.js';
import { placeOf, reachable, type CodePlaces } from './repository.js';
import { agentName, agentSays, controlSays } from './say.js';
import { followersOf, lockProjects, TAKES_TURNS, waitsFor } from './sameProject.js';
import { runnersFor } from './tools/runners.js';
import { createToolbox, type Toolbox } from './tools/toolbox.js';
import { withTools } from './tools/withTools.js';

/**
 * Flight Control: the one place a request moves. People's actions go through actions.ts, agents' jobs run here, a few
 * at a time, and every committed change is announced so Jira can follow. Plain rules, no AI.
 */

export interface Log {
  info: (o: object, msg: string) => void;
  warn: (o: object, msg: string) => void;
  error: (o: object, msg: string) => void;
}

export interface EngineDeps {
  db: Db;
  chat?: OpenWebUIClient;
  memory?: ProjectMemoryClient;
  /** The repository for work on what TLE already has. Unset: there the agents work from the documents alone. */
  host?: CodeHost;
  /** Where new projects can get a repository of their own. */
  homes?: CodeHomes;
  /** How TLE's applications look, for mockups. Unset: they are plain sketches. */
  looks?: () => Promise<readonly Look[]>;
  /** Where new packages are looked up. Unset: FlightDeck adds none. */
  packages?: PackageIndex;
  log: Log;
  maxParallel?: number;
  /** Wait before an agent tries again, times the number of failures. */
  retryDelayMs?: number;
}

export interface Engine {
  raise: (who: Actor, given: act.GivenRaise) => Promise<{ request: RequestRow; created: boolean }>;
  pick: (id: string, who: Actor, ids: readonly string[], together?: boolean) => Promise<void>;
  decide: (id: string, who: Actor, given: act.GivenDecision) => Promise<void>;
  answer: (id: string, who: Actor, text: string, since?: Date) => Promise<void>;
  askBuild: (id: string, who: Actor) => Promise<void>;
  confirmBuild: (id: string, who: Actor) => Promise<void>;
  buildMyself: (id: string, who: Actor) => Promise<void>;
  pushed: (id: string, who: Actor) => Promise<void>;
  moveStory: (id: string, who: Actor, ref: string, status: Exclude<StoryStatus, 'removed'>) => Promise<void>;
  hold: (id: string, who: Actor, on: boolean, reason?: string) => Promise<void>;
  setAgents: (id: string, who: Actor, on: boolean) => Promise<void>;
  cancel: (id: string, who: Actor, reason: string) => Promise<void>;
  reopen: (id: string, who: Actor) => Promise<void>;
  goBack: (id: string, who: Actor, given: { gate?: Stage; note?: string }) => Promise<void>;
  comment: (id: string, who: Actor, text: string) => Promise<void>;
  changeSource: (id: string, who: Actor, given: { title: string; source: string }) => Promise<'read_again' | 'recorded'>;
  /** Any other change to a request, committed by the caller: whoever follows it is told. */
  changed: (id: string) => void;
  onChange: (fn: (id: string) => void) => void;
  /** Starts the agent if one is due on this request. */
  kick: (id: string) => void;
  /** Picks up requests an agent should be working on: after a restart, a lost job, or a budget that was raised. */
  resumeWaiting: () => Promise<number>;
  /** Looks at what the repositories' own checks say, wherever a review or a release waits for that. */
  lookAtBuilds: () => Promise<void>;
  /** Whether an agent is set up to do the work. */
  readonly connected: boolean;
  /** The homes for code this server can reach. */
  readonly homes: ReturnType<typeof reachable>;
  /** Whether project memory is set up, and the repository for work on what TLE already has. */
  readonly reach: { memory: boolean; usual: string | null };
  /** When no job is running or waiting (for tests). */
  settle: () => Promise<void>;
  /** Shutdown: starts nothing more, and hands back the jobs that are out so the next server takes them at once. */
  stop: () => Promise<void>;
}

const MAX_PARALLEL = 3;
const RETRY_DELAY_MS = 5_000;
/** Why no agent may start on this request today, or null. */
export function capReached(today: { all: number; person: number; request: number }): string | null {
  if (today.request >= MAX_RUNS_A_DAY.request) return `The agents did ${MAX_RUNS_A_DAY.request} jobs on this request today, which is the daily ceiling. It goes on tomorrow.`;
  if (today.person >= MAX_RUNS_A_DAY.person) return `The agents did ${MAX_RUNS_A_DAY.person} jobs today for the person who asked, which is the daily ceiling. It goes on tomorrow.`;
  return today.all >= MAX_RUNS_A_DAY.all ? `The agents did ${MAX_RUNS_A_DAY.all} jobs today, which is the daily ceiling. It goes on tomorrow.` : null;
}

/** What a person may be told about a failure. Anything unexpected stays in the server's log. */
const reasonFor = (e: unknown): string => (e instanceof UpstreamError || e instanceof AgentAnswerError || e instanceof Refused ? e.message : 'Something went wrong on the server.');

const thinkingLess = (chat: OpenWebUIClient): OpenWebUIClient => {
  const { converse } = chat;
  return {
    listModels: chat.listModels,
    chat: (model, prompt, opts) => chat.chat(model, prompt, { ...opts, effort: 'low' }),
    ...(converse ? { converse: (model, messages, opts) => converse(model, messages, { ...opts, effort: 'low' }) } : {}),
  };
};

/** Who may repeat code in an answer: the ones whose answer goes to people who read code. */
const READS_CODE: ReadonlySet<AgentId> = new Set<AgentId>(['coding-engine', 'build-selfdiff', 'scan-explainer', 'testing']);

export function createEngine(d: EngineDeps): Engine {
  const { db, log } = d;
  const places: CodePlaces = { homes: d.homes ?? {}, usual: d.host };
  const maxParallel = d.maxParallel ?? MAX_PARALLEL;
  const retryDelay = d.retryDelayMs ?? RETRY_DELAY_MS;
  const listeners: ((id: string) => void)[] = [];
  const waiting = new Set<string>();
  const running = new Set<string>();
  const timers = new Map<string, NodeJS.Timeout>();
  /** The claims of the jobs that are out. */
  const tokens = new Set<string>();
  let idle: (() => void)[] = [];
  let stopped = false;

  const announce = (id: string): void => listeners.forEach((fn) => fn(id));

  /** Why nothing may start now: another request comes first, the day's limit, an agent on pause, or money. */
  async function blocked(r: RequestRow, job: Job): Promise<Blocker | null> {
    const turn = await waitsFor(db, r, job.name);
    if (turn) return { kind: 'turn', reason: turn };
    const cap = capReached(await runsToday(db, r));
    if (cap) return { kind: 'budget', reason: cap };
    return blockerFor(await floorSettings(db), await spendNow(db, [r.id]), r, job.agent);
  }

  /** The request says why it stands still, once. */
  async function stands(q: Queryable, seen: RequestRow, stop: Blocker): Promise<void> {
    if (stop.kind === 'paused' || seen.last_error === stop.reason) return;
    await patchRequest(q, seen.id, { last_error: stop.reason });
    await controlSays(q, seen, 'HOLD', 'people', stop.reason, stop.kind === 'turn' ? { kind: 'waits_turn' } : { kind: 'budget_hold', feed: { tone: 'warn', text: `${seen.id} waits: ${stop.reason}` } });
  }

  /** One agent job on one request, from claim to committed result. True when there may be more to do. */
  async function runJob(id: string, chat: OpenWebUIClient): Promise<boolean> {
    const seen = await findRequest(db, id);
    if (!seen || seen.on_hold || !seen.agents_on || seen.attempts >= MAX_ATTEMPTS) return false;
    const due = await jobFor(db, seen);
    if (!due || openQuestions(await listQuestions(db, id)).length > 0) return false;
    const stop = await blocked(seen, due);
    if (stop) {
      await stands(db, seen, stop);
      return false;
    }
    const token = randomUUID();
    const claimed = await db.transaction((tx) => claim(tx, seen, token, due));
    if (!claimed) return false;
    const { r, job } = claimed;
    tokens.add(token);
    announce(id);
    const beat = setInterval(() => void beatJob(db, id, token).catch((err: unknown) => log.warn({ err, request: id }, 'could not say a job is still running')), JOB_BEAT_MS);
    beat.unref();
    return finishJob(job, r, token, chat).finally(() => {
      clearInterval(beat);
      tokens.delete(token);
    });
  }

  /** Takes the request for one job. A job that went silent counts as a failed try, so one that stops the server every time ends too. */
  async function claim(tx: Queryable, seen: RequestRow, token: string, due: Job): Promise<{ r: RequestRow; job: Job } | null> {
    const got = await claimJob(tx, seen.id, token, seen.stage, STALE_JOB_MS);
    if (!got) return null;
    const lost = seen.busy_token !== null;
    const attempts = got.attempts + (lost ? 1 : 0);
    if (lost) {
      const error = 'The job went silent: the server stopped, or it hung.';
      const last = attempts >= MAX_ATTEMPTS;
      await patchRequest(tx, seen.id, { attempts, ...(last ? { last_error: error, busy_since: null, busy_token: null, jira_dirty: true } : {}) });
      await controlSays(tx, seen, last ? 'ESCALATE' : 'NOTE', last ? 'people' : due.agent, `The ${agentName(due.agent)} went silent, so Flight Control took the job back.${last ? ' Press Resume to try again.' : ' It starts over.'}`, { kind: 'failed', tellJira: last });
      if (last) return null;
    }
    // Somebody may have finished or stopped what this was about since it was looked up.
    const job = await jobFor(tx, got);
    if (!job) {
      await patchRequest(tx, seen.id, { busy_since: null, busy_token: null });
      return null;
    }
    if (TAKES_TURNS.includes(got.stage)) {
      // Two requests about one project that look at the same time must not both begin.
      await lockProjects(tx);
      const turn = await waitsFor(tx, got, job.name);
      if (turn) {
        await patchRequest(tx, seen.id, { busy_since: null, busy_token: null, last_error: turn });
        await stands(tx, seen, { kind: 'turn', reason: turn });
        return null;
      }
    }
    if (attempts === 0) await agentSays(tx, got, job.agent, 'WORKING', job.starts, { kind: 'started', data: { job: job.name } });
    return { r: { ...got, attempts }, job };
  }

  async function finishJob(job: Job, r: RequestRow, token: string, chat: OpenWebUIClient): Promise<boolean> {
    const began = Date.now();
    let got: Gathered = NOTHING_READ;
    let meter: Meter | undefined;
    const boxes = new Map<AgentId, Toolbox>();
    /** Every agent that took part gets a line in the record; the main one always does, also when it only ran plain code. */
    const record = async (tx: Queryable, status: 'ok' | 'error' | 'not_used', error?: string, answer?: AgentAnswerError): Promise<void> => {
      const calls = meter?.calls() ?? [];
      const own = calls.find((c) => c.agent === job.agent);
      const subs = calls.filter((c) => c.agent !== job.agent);
      const each = [{ agent: job.agent as AgentId, prompt: own?.prompt ?? '', reply: own?.reply ?? '', tries: Math.max(1, own?.tries ?? 1), tokens: own?.tokens ?? 0, ms: Date.now() - began, sub: false }, ...subs.map((c) => ({ ...c, tries: Math.max(1, c.tries), sub: true }))];
      for (const c of each) {
        await insertRun(tx, {
          requestId: r.id, agent: c.agent, job: job.name, status, prompt: c.prompt, reply: answer && !c.sub ? answer.reply || c.reply : c.reply, tries: c.tries, durationMs: c.ms, tokens: c.tokens, cost: costOf(c.tokens), stage: r.stage, sub: c.sub, lead: job.agent,
          ...(c.sub ? {} : { memory: got.read.memory, context: got.read.context, past: got.read.past }), tools: boxes.get(c.agent)?.used ?? [], ...(error ? { error } : {}),
        });
      }
    };
    /** Still ours, and still about the same words? */
    const mine = (now: RequestRow | null): now is RequestRow => now?.busy_token === token && now.stage === r.stage && now.source_version === r.source_version && !now.on_hold && now.agents_on;
    try {
      got = await gather(db, job.plain ? undefined : d.memory, job.agent, r, job.about);
      const { host, project } = await placeOf(db, places, r);
      const read = got;
      const opened = new Map<string, CodeFile>();
      let laid: readonly CodeFile[] = [];
      const onRead = (path: string, content: string): void => void opened.set(path, { action: 'change', path, content });
      const noCode = (answer: string): string | null => {
        const from = copiedFrom(answer, [...opened.values()]);
        return from ? `it copies lines of ${from}. People who may not see the code read this too: say in words what the code does.` : null;
      };
      // A job that failed before may have thought for too long: the next go thinks less from the start.
      const talk = r.attempts === 0 ? chat : thinkingLess(chat);
      meter = metered(talk, (agent, plain) => {
        const box = createToolbox(agent, runnersFor({ db, request: r, memory: d.memory, projects: read.asks, host, whole: read.whole, onRead, written: laid }));
        boxes.set(agent, box);
        return withTools(plain, box, READS_CODE.has(agent) ? undefined : noCode);
      });
      const apply = await job.run({ db, chat: meter.chat, request: r, got, host, project, homes: places.homes, looks: d.looks ?? (async () => []), ...(d.packages ? { packages: d.packages } : {}), opened: () => [...opened.values()], lay: (files) => { laid = files; } });
      const used = await db.transaction(async (tx) => {
        const now = await findRequest(tx, r.id, true);
        const kept = mine(now) && (await apply(tx, now)) !== false;
        await record(tx, kept ? 'ok' : 'not_used');
        return kept;
      });
      if (!used) log.info({ request: r.id, job: job.name }, 'agent answer not used: the request moved on');
      return true;
    } catch (err) {
      log.warn({ err, request: r.id, job: job.name }, 'agent job failed');
      const reason = reasonFor(err);
      return db.transaction(async (tx) => {
        const now = await findRequest(tx, r.id, true);
        await record(tx, 'error', reason, err instanceof AgentAnswerError ? err : undefined);
        if (!mine(now)) return true;
        const attempts = r.attempts + 1;
        const last = attempts >= MAX_ATTEMPTS;
        await patchRequest(tx, r.id, { attempts, last_error: reason, busy_since: null, busy_token: null, jira_dirty: true });
        await agentSays(tx, r, job.agent, last ? 'ESCALATE' : 'NOTE', last ? `Could not finish after ${attempts} tries: ${reason} Press Resume to try again.` : `Try ${attempts} of ${MAX_ATTEMPTS} did not work: ${reason} It tries again by itself.`, {
          kind: 'failed', tellJira: last, to: last ? 'people' : 'fc', data: { job: job.name, attempt: attempts }, ...(last ? { feed: { tone: 'bad' as const, text: `${r.id} is stuck: the ${agentName(job.agent)} could not finish.` } } : {}),
        });
        return !last;
      });
    }
  }

  function pump(): void {
    if (stopped || !d.chat) waiting.clear();
    const { chat } = d;
    for (const id of waiting) {
      if (!chat || running.size >= maxParallel) break;
      if (running.has(id)) continue;
      waiting.delete(id);
      running.add(id);
      void runJob(id, chat)
        .then(async (more) => {
          announce(id);
          if (!more) return;
          await again(id);
          for (const f of await followersOf(db, id)) waiting.add(f);
        })
        .catch((err: unknown) => log.error({ err, request: id }, 'delivery runner failed'))
        .finally(() => {
          running.delete(id);
          pump();
        });
    }
    if (running.size === 0 && waiting.size === 0 && timers.size === 0) {
      const done = idle;
      idle = [];
      done.forEach((fn) => fn());
    }
  }

  /** The next job at once after a success; a little later after a failure. */
  async function again(id: string): Promise<void> {
    const attempts = (await findRequest(db, id))?.attempts ?? 0;
    if (attempts === 0 || retryDelay === 0) {
      waiting.add(id);
      return;
    }
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      kick(id);
    }, retryDelay * attempts));
  }

  function kick(id: string): void {
    if (stopped) return;
    waiting.add(id);
    pump();
  }

  /** A person's change, then everyone who follows it is told and the agent starts if it is its turn. */
  const after = async <T>(id: string, work: Promise<T>): Promise<T> => {
    const out = await work;
    announce(id);
    kick(id);
    for (const f of await followersOf(db, id)) kick(f);
    return out;
  };

  const builds = createBuildWatch({ db, places, warn: (about, message) => log.warn(about, message), moved: (id) => {
    announce(id);
    kick(id);
  } });

  return {
    raise: async (who, given) => {
      const out = await act.raise(db, who, given);
      if (out.created) await after(out.request.id, Promise.resolve());
      return out;
    },
    pick: async (id, who, ids, together) => {
      const made = await after(id, act.pick(db, id, who, ids, together));
      for (const m of made) await after(m, Promise.resolve());
    },
    decide: async (id, who, given) => {
      await builds.look(id);
      await after(id, act.decide(db, id, who, given));
    },
    answer: async (id, who, text, since) => {
      const changed = await builds.look(id);
      if (changed) throw new Refused('stale', `${changed} Reload to see what is asked instead.`);
      await after(id, act.answer(db, id, who, text, since));
    },
    askBuild: (id, who) => after(id, act.askBuild(db, id, who)),
    confirmBuild: (id, who) => after(id, act.confirmBuild(db, id, who)),
    buildMyself: (id, who) => after(id, act.buildMyself(db, id, who)),
    pushed: (id, who) => after(id, act.pushed(db, id, who)),
    moveStory: (id, who, ref, status) => after(id, act.moveStory(db, id, who, ref, status)),
    hold: (id, who, on, reason) => after(id, act.hold(db, id, who, on, reason)),
    setAgents: (id, who, on) => after(id, act.setAgents(db, id, who, on)),
    cancel: (id, who, reason) => after(id, act.cancel(db, id, who, reason)),
    reopen: (id, who) => after(id, act.reopen(db, id, who)),
    goBack: (id, who, given) => after(id, act.goBack(db, id, who, given)),
    comment: (id, who, text) => after(id, act.comment(db, id, who, text)),
    changeSource: (id, who, given) => after(id, act.changeSource(db, id, who, given)),
    changed: announce,
    onChange: (fn) => {
      listeners.push(fn);
    },
    kick,
    resumeWaiting: async () => {
      const ids = await listIdle(db, AGENT_STAGES, MAX_ATTEMPTS, STALE_JOB_MS);
      ids.forEach(kick);
      return ids.length;
    },
    lookAtBuilds: builds.all,
    connected: d.chat !== undefined,
    homes: reachable(places.homes),
    reach: { memory: d.memory !== undefined, usual: d.host?.repo ?? null },
    settle: () =>
      new Promise((resolve) => {
        idle.push(resolve);
        pump();
      }),
    stop: async () => {
      stopped = true;
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
      waiting.clear();
      if (tokens.size) await releaseJobs(db, [...tokens]);
      pump();
    },
  };
}
