import { randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../db/db.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import type { ProjectMemoryClient } from '../radar/projectMemory.js';
import { UpstreamError } from '../radar/upstream.js';
import { AgentAnswerError } from './askAgent.js';
import * as changes from './changes.js';
import type { CodeHomes, CodeHost } from './codeHost.js';
import { CODER, type CodeFile } from './coder.js';
import { copiedFrom } from './copiedCode.js';
import * as crew from './crewChanges.js';
import { addEvent, beatJob, claimJob, findRequest, insertRun, listIdle, listQuestions, openQuestions, patchRequest, releaseJobs, runsToday, type NewRun, type RequestRow } from './deliveryRepo.js';
import { AGENT_STAGES, JOB_BEAT_MS, MAX_ATTEMPTS, MAX_RUNS_A_DAY, Refused, STALE_JOB_MS, type Actor, type StoryStatus } from './deliveryRules.js';
import { gather, type Gathered } from './gather.js';
import { goBack, type GivenBack } from './goBack.js';
import { jobFor } from './jobs.js';
import { agentName, type Job } from './jobTools.js';
import type { Look } from './looks.js';
import { isOpening, openPull } from './pulls.js';
import { makeRepository, placeOf, reachable, repositoryFirst, type CodePlaces, type GivenRepository, type Place } from './repository.js';
import { runnersFor } from './tools/runners.js';
import { createToolbox, type Toolbox } from './tools/toolbox.js';
import { withTools } from './tools/withTools.js';

/**
 * Flight Control for delivery: the one place a request moves. People's actions go through changes.ts, agents'
 * jobs run here, a few at a time, and every committed change is announced so Jira can follow. Plain rules, no AI.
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
  /** The test sites whose last smoke test has to pass before a result is accepted. */
  checkTargets?: readonly string[];
  /** How TLE's applications look, for mockups. Unset: they are plain sketches. */
  looks?: () => Promise<readonly Look[]>;
  log: Log;
  maxParallel?: number;
  /** Wait before an agent tries again, times the number of failures. */
  retryDelayMs?: number;
}

export interface Engine {
  raise: (actor: Actor, given: changes.GivenRaise) => Promise<{ request: RequestRow; created: boolean }>;
  answer: (id: string, actor: Actor, given: changes.GivenAnswers) => Promise<void>;
  decide: (id: string, actor: Actor, given: changes.GivenDecision) => Promise<void>;
  /** Takes an approval back: the request waits for that decision again. */
  goBack: (id: string, actor: Actor, given: GivenBack) => Promise<void>;
  hold: (id: string, actor: Actor, on: boolean, reason?: string) => Promise<void>;
  cancel: (id: string, actor: Actor, reason: string) => Promise<void>;
  reopen: (id: string, actor: Actor) => Promise<void>;
  retry: (id: string, actor: Actor) => Promise<void>;
  comment: (id: string, actor: Actor, text: string) => Promise<void>;
  changeSource: (id: string, actor: Actor, given: { title: string; source: string }) => Promise<'read_again' | 'recorded'>;
  moveStory: (id: string, actor: Actor, ref: string, status: StoryStatus) => Promise<void>;
  /** Its item in Jira is gone (true), or there again. */
  storyAway: (id: string, actor: Actor, ref: string, away: boolean) => Promise<void>;
  renameStory: (id: string, actor: Actor, ref: string, title: string) => Promise<void>;
  addStory: (id: string, actor: Actor, s: { ref: string; title: string; description: string; status: StoryStatus }) => Promise<void>;
  askForCode: (id: string, actor: Actor, given: { refs: readonly string[]; note?: string }) => Promise<void>;
  decideCode: (id: string, actor: Actor, given: crew.GivenReview) => Promise<void>;
  /** Takes the approval of a story's code back. */
  undoCode: (id: string, actor: Actor, given: crew.GivenUndo) => Promise<void>;
  stopCode: (id: string, actor: Actor, ref: string) => Promise<void>;
  openPull: (id: string, actor: Actor, ref: string) => Promise<string>;
  makeRepository: (id: string, actor: Actor, given: GivenRepository) => Promise<void>;
  decideRelease: (id: string, actor: Actor, given: crew.GivenRelease) => Promise<void>;
  saveCheckRun: (id: string, actor: Actor, c: crew.CheckRun) => Promise<void>;
  /** A line in the history for something that changed nothing here. */
  record: (id: string, actor: Actor, kind: string, text: string, data?: Record<string, unknown>) => Promise<void>;
  /** Told after every committed change. */
  onChange: (fn: (id: string) => void) => void;
  /** Starts the agent if one is due on this request. */
  kick: (id: string) => void;
  /** Picks up requests an agent should be working on: after a restart, or a lost job. */
  resumeWaiting: () => Promise<number>;
  /** Whether an agent is set up to do the work. */
  readonly connected: boolean;
  /** The project a request is about, and the repository its code is in. */
  place: (r: RequestRow) => Promise<Place>;
  /** The homes for code this server can reach. */
  readonly homes: ReturnType<typeof reachable>;
  /** Whether project memory is set up, and the repository for work on what TLE already has. */
  readonly reach: { memory: boolean; usual: string | null };
  /** The requests with a job out or waiting for a free place. */
  load: () => { running: string[]; waiting: string[]; places: number };
  /** When no job is running or waiting (for tests). */
  settle: () => Promise<void>;
  /** Shutdown: starts nothing more, and hands back the jobs that are out so the next server takes them at once. */
  stop: () => Promise<void>;
}

const MAX_PARALLEL = 3;
const RETRY_DELAY_MS = 5_000;
/** Why no agent may start on this request today, or null. */
export function capReached(today: { all: number; person: number; request: number }): string | null {
  if (today.request >= MAX_RUNS_A_DAY.request) return `The agents worked on this request ${MAX_RUNS_A_DAY.request} times today, which is the limit. It goes on tomorrow.`;
  if (today.person >= MAX_RUNS_A_DAY.person) return `The agents did ${MAX_RUNS_A_DAY.person} jobs today for the person who asked, which is the limit. It goes on tomorrow.`;
  return today.all >= MAX_RUNS_A_DAY.all ? `The agents did ${MAX_RUNS_A_DAY.all} jobs today, which is the limit. It goes on tomorrow.` : null;
}

/** What a person may be told about a failure. Anything unexpected stays in the server's log. */
const reasonFor = (e: unknown): string => (e instanceof UpstreamError || e instanceof AgentAnswerError ? e.message : 'Something went wrong on the server.');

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

  /** One agent job on one request, from claim to committed result. True when there may be more to do. */
  async function runJob(id: string, chat: OpenWebUIClient): Promise<boolean> {
    const seen = await findRequest(db, id);
    if (!seen || seen.on_hold || seen.attempts >= MAX_ATTEMPTS) return false;
    const due = await jobFor(db, seen);
    if (!due || openQuestions(await listQuestions(db, id)).some((q) => q.stage === seen.stage)) return false;
    const capped = capReached(await runsToday(db, seen));
    if (capped) {
      if (seen.last_error !== capped) await patchRequest(db, id, { last_error: capped });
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
      await insertRun(tx, { requestId: seen.id, agent: due.agent, job: due.name, status: 'error', prompt: '', reply: '', tries: 1, durationMs: 0, memory: null, context: null, past: null, error });
      await patchRequest(tx, seen.id, { attempts, ...(last ? { last_error: error, busy_since: null, busy_token: null, jira_dirty: true } : {}) });
      await addEvent(tx, seen.id, { kind: 'failed', actor: 'flight_control', tellJira: last, data: { job: due.name, attempt: attempts, silent: true }, text: `${agentName(due.agent)} went silent, so Flight Control took the job back.${last ? ' A person can press “Try again”.' : ' It starts over.'}` });
      if (last) return null;
    }
    // Somebody may have finished or stopped the story this was about since it was looked up.
    const job = await jobFor(tx, got);
    if (!job) {
      await patchRequest(tx, seen.id, { busy_since: null, busy_token: null });
      return null;
    }
    await addEvent(tx, seen.id, { kind: 'started', actor: 'agent', agentName: agentName(job.agent), text: job.starts, data: { job: job.name, attempt: attempts + 1 } });
    return { r: { ...got, attempts }, job };
  }

  async function finishJob(job: Job, r: RequestRow, token: string, chat: OpenWebUIClient): Promise<boolean> {
    const began = Date.now();
    let got: Gathered | undefined;
    let box: Toolbox | undefined;
    const record = (over: Pick<NewRun, 'status' | 'prompt' | 'reply' | 'tries'> & { error?: string }): NewRun => ({
      requestId: r.id, agent: job.agent, job: job.name, durationMs: Date.now() - began,
      memory: got?.read.memory ?? null, context: got?.read.context ?? null, past: got?.read.past ?? null, tools: box?.used ?? [], ...over,
    });
    /** Still ours, and still about the same words? */
    const mine = (now: RequestRow | null): boolean => now?.busy_token === token && now.stage === r.stage && now.source_version === r.source_version && !now.on_hold;
    try {
      got = await gather(db, d.memory, job.agent, r, job.about);
      const { host } = await placeOf(db, places, { project_id: got.project?.id ?? null });
      const opened = new Map<string, CodeFile>();
      const noCode = (answer: string): string | null => {
        const from = copiedFrom(answer, [...opened.values()]);
        return from ? `it copies lines of ${from}. People who may not see the code read this too: say in words what the code does.` : null;
      };
      const onRead = (path: string, content: string): void => void opened.set(path, { action: 'change', path, content });
      box = createToolbox(job.agent, runnersFor({ db, request: r, memory: d.memory, projects: got.asks, host, whole: got.whole, onRead }));
      const out = await job.run({ db, chat: withTools(chat, box, job.agent === CODER ? undefined : noCode), request: r, got, host, homes: reachable(places.homes), looks: d.looks ?? (async () => []), opened: () => [...opened.values()] });
      const used = await db.transaction(async (tx) => {
        const ok = mine(await findRequest(tx, r.id, true));
        const kept = ok && (await out.apply(tx)) !== false;
        await insertRun(tx, record({ status: kept ? 'ok' : 'not_used', prompt: out.prompt, reply: out.reply, tries: out.tries }));
        return kept;
      });
      if (!used) log.info({ request: r.id, job: job.name }, 'agent answer not used: the request moved on');
      return true;
    } catch (err) {
      log.warn({ err, request: r.id, job: job.name }, 'agent job failed');
      const reason = reasonFor(err);
      return db.transaction(async (tx) => {
        const ok = mine(await findRequest(tx, r.id, true));
        await insertRun(tx, record({ status: 'error', ...(err instanceof AgentAnswerError ? { prompt: err.prompt, reply: err.reply, tries: err.tries } : { prompt: '', reply: '', tries: 1 }), error: reason }));
        if (!ok) return true;
        const attempts = r.attempts + 1;
        const last = attempts >= MAX_ATTEMPTS;
        await patchRequest(tx, r.id, { attempts, last_error: reason, busy_since: null, busy_token: null, jira_dirty: true });
        await addEvent(tx, r.id, {
          kind: 'failed', actor: 'agent', agentName: agentName(job.agent), tellJira: last, data: { job: job.name, attempt: attempts },
          text: last ? `Could not finish after ${attempts} tries: ${reason} A person can press “Try again”.` : `Try ${attempts} of ${MAX_ATTEMPTS} did not work: ${reason} It tries again by itself.`,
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
          if (more) await again(id);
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
    return out;
  };

  return {
    raise: async (actor, given) => {
      const out = await changes.raise(db, actor, given);
      if (out.created) await after(out.request.id, Promise.resolve());
      return out;
    },
    answer: (id, actor, given) => after(id, changes.answerQuestions(db, id, actor, given)),
    decide: (id, actor, given) => after(id, changes.decide(db, id, actor, given)),
    goBack: (id, actor, given) => after(id, goBack(db, id, actor, given)),
    hold: (id, actor, on, reason) => after(id, changes.hold(db, id, actor, on, reason)),
    cancel: (id, actor, reason) => after(id, changes.cancel(db, id, actor, reason)),
    reopen: (id, actor) => after(id, changes.reopen(db, id, actor)),
    retry: (id, actor) => after(id, changes.retry(db, id, actor, STALE_JOB_MS)),
    comment: (id, actor, text) => after(id, changes.comment(db, id, actor, text)),
    changeSource: (id, actor, given) => after(id, changes.changeSource(db, id, actor, given)),
    moveStory: (id, actor, ref, status) => after(id, changes.moveStory(db, id, actor, ref, status)),
    storyAway: (id, actor, ref, away) => after(id, changes.storyAway(db, id, actor, ref, away)),
    renameStory: (id, actor, ref, title) => after(id, changes.renameStory(db, id, actor, ref, title)),
    addStory: (id, actor, s) => after(id, changes.addStory(db, id, actor, s)),
    askForCode: async (id, actor, given) => {
      await crew.assertCanAsk(db, id, actor, given.refs);
      await repositoryFirst(db, places, id, actor);
      await after(id, crew.askForCode(db, id, actor, given));
    },
    decideCode: (id, actor, given) => after(id, crew.decideCode(db, id, actor, given)),
    undoCode: async (id, actor, given) => {
      if (isOpening(id, given.ref)) throw new Refused('stale', `The pull request for ${given.ref} is being opened right now.`);
      await after(id, crew.undoCode(db, id, actor, given));
    },
    stopCode: (id, actor, ref) => after(id, crew.stopCode(db, id, actor, ref)),
    openPull: (id, actor, ref) => after(id, openPull(db, places, id, actor, ref)),
    makeRepository: (id, actor, given) => after(id, makeRepository(db, places, id, actor, given)),
    decideRelease: (id, actor, given) => after(id, crew.decideRelease(db, id, actor, given, d.checkTargets)),
    saveCheckRun: (id, actor, c) => after(id, crew.saveCheckRun(db, id, actor, c)),
    record: (id, actor, kind, text, data) => after(id, changes.record(db, id, actor, kind, text, data)),
    onChange: (fn) => {
      listeners.push(fn);
    },
    kick,
    resumeWaiting: async () => {
      const ids = await listIdle(db, AGENT_STAGES, MAX_ATTEMPTS, STALE_JOB_MS);
      ids.forEach(kick);
      return ids.length;
    },
    connected: d.chat !== undefined,
    place: (r) => placeOf(db, places, r),
    homes: reachable(places.homes),
    reach: { memory: d.memory !== undefined, usual: d.host?.repo ?? null },
    load: () => ({ running: [...running], waiting: [...waiting, ...timers.keys()], places: maxParallel }),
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
