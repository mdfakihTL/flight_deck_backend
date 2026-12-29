import type { Db, Queryable } from '../db/db.js';
import { buildWords, known, sameBuild, seeBuild, type Build, type Seen } from './builds.js';
import type { CodeHost } from './codeHost.js';
import { dropOpenQuestions, findRequest, listQuestions, openQuestions, patchRequest, type NewQuestion, type RequestRow } from './deliveryRepo.js';
import { buildNow } from './facts.js';
import { BUILD_FAILS, builderRole, codeAt, IS_LIVE, nextQuestion, WAITS_FOR_BUILD, WHY_IT_WAITS } from './jobs/finish.js';
import { ask, isDone, PUBLISHED, TRYING, withoutDone } from './moves.js';
import type { ProjectRow } from './projectRepo.js';
import { placeOf, type CodePlaces } from './repository.js';
import { endOf, type RunSeen } from './runs.js';
import { agentSays } from './say.js';

/**
 * Looks at what the repository's own checks say, for requests where it matters: at the review, and once the release
 * steps are written. A build takes minutes and nobody tells FlightDeck when it ends, so it looks again and again.
 * After the release steps it is the only one that asks: how the release went, or what to do about a build that fails.
 */

export interface BuildWatch {
  /** One request, now. Gives why its question about the release was taken back, if it was. */
  look: (id: string) => Promise<string | null>;
  /** Every request that waits for a build or for a decision about one. */
  all: () => Promise<void>;
}
export interface WatchDeps {
  db: Db;
  places: CodePlaces;
  /** Something changed on this request. */
  moved: (id: string) => void;
  warn: (about: object, message: string) => void;
}

const MOST_AT_ONCE = 50;
/** After this long the same answer is not on its way to another one. */
const LONG_MS = 20 * 60_000;
/** Then it is enough to look this often. A person's decision always looks at once. */
const SELDOM_MS = 10 * 60_000;
/** A person who decides or answers waits this long for GitHub, and not longer. */
const PERSON_WAITS_MS = 5_000;

/** What was seen last on a request, since when, and when somebody looked. After a restart it starts over. */
interface Watched {
  what: string;
  since: number;
  last: number;
}
type See = (host: CodeHost | undefined, commit?: string) => Promise<Seen>;
interface Outcome {
  changed: boolean;
  /** Why an open question was taken back. */
  why: string | null;
}
const NOTHING: Outcome = { changed: false, why: null };

/** Which commit counts: the reviewed one at H4, the base branch after the release steps. Null: no build matters now. */
const whichOf = (r: RequestRow): { commit?: string } | null => {
  if (r.on_hold) return null;
  if (r.stage === 'h4') return r.facts.head ? { commit: r.facts.head } : null;
  return r.stage === 'release' && isDone(r, 'release') ? {} : null;
};

/** What is out on GitHub Actions for this request. */
const waitsForRun = (r: RequestRow): 'run' | 'tries' | null => {
  if (r.on_hold) return null;
  if (r.stage === 'build' && isDone(r, PUBLISHED)) return 'run';
  return r.stage === 'test' && isDone(r, TRYING) && r.facts.tries ? 'tries' : null;
};

async function noteAtReview(tx: Queryable, r: RequestRow, build: Build | null): Promise<Outcome> {
  const was = buildNow(r);
  if (!build || sameBuild(was, build)) return NOTHING;
  await patchRequest(tx, r.id, { facts: { ...r.facts, build }, jira_dirty: true });
  const news = build.state !== was?.state;
  if (news && build.state === 'failed') {
    await agentSays(tx, r, 'devops', 'NOTE', `This change ${buildWords(build)}. Request changes and say what the build log says, so it can be fixed.`, { to: 'people', kind: 'build_seen', data: { gate: 'H4' }, tellJira: true, feed: { tone: 'warn', text: `${r.id} ${buildWords(build)}.` } });
  }
  if (news && build.state === 'passed') await agentSays(tx, r, 'devops', 'NOTE', `This change ${buildWords(build)}.`, { to: 'people', kind: 'build_seen', data: { gate: 'H4' } });
  return { changed: true, why: null };
}

/** The request says why nobody is asked anything, once. */
async function standsStill(tx: Queryable, r: RequestRow, reason: string): Promise<Outcome> {
  if (r.last_error === reason) return NOTHING;
  await patchRequest(tx, r.id, { last_error: reason, jira_dirty: true });
  await agentSays(tx, r, 'devops', 'HOLD', reason, { to: 'people', kind: 'build_hold', feed: { tone: 'warn', text: `${r.id} waits: ${reason}` } });
  return { changed: true, why: null };
}

/** Somebody who chose to wait is asked again the next time it breaks. */
async function askNext(tx: Queryable, r: RequestRow, next: NewQuestion): Promise<void> {
  await ask(tx, r, next);
  if (next.decision === IS_LIVE && isDone(r, WAITS_FOR_BUILD)) await patchRequest(tx, r.id, { facts: withoutDone(r, WAITS_FOR_BUILD) });
}

interface AtRelease {
  seen: Seen;
  /** It has been like this for a long time. */
  long: boolean;
  project: ProjectRow | null;
  host: CodeHost | undefined;
}

/** The question that is open has to fit the build: nobody is asked how it went while it does not build, or what to do about it once it does. */
async function noteAtRelease(tx: Queryable, r: RequestRow, { seen, long, project, host }: AtRelease): Promise<Outcome> {
  const build = known(seen);
  const next = nextQuestion(seen, project?.runs_on ?? (project?.home === 'aws' ? 'aws' : null), codeAt(host), await builderRole(tx, r));
  const open = openQuestions(await listQuestions(tx, r.id)).at(0)?.decision;
  if (open) {
    const wrong = build && { failed: IS_LIVE, passed: BUILD_FAILS, running: null, unknown: null }[build.state];
    if (!build || !next || open !== wrong) return NOTHING;
    const why = `The project ${buildWords(build)} now, so the last question is taken back.`;
    await dropOpenQuestions(tx, r.id);
    await agentSays(tx, r, 'devops', 'NOTE', why, { to: 'people', kind: 'build_seen', tellJira: true });
    await askNext(tx, r, next);
    return { changed: true, why };
  }
  if (seen === 'unread') return long ? standsStill(tx, r, 'GitHub does not say whether the project builds, so I cannot ask how the release went yet. I look again by myself.') : NOTHING;
  if (build?.state === 'running') return long ? standsStill(tx, r, `The project ${buildWords(build)}, and that takes unusually long. Look at it there: stop it or start it again. I look again by myself.`) : NOTHING;
  if (build?.state === 'failed' && isDone(r, WAITS_FOR_BUILD)) return standsStill(tx, r, WHY_IT_WAITS);
  // Right after a merge the new commit has no checks yet.
  if (!next || ((!build || build.state === 'unknown') && !long)) return NOTHING;
  await askNext(tx, r, next);
  return { changed: true, why: null };
}

/** Several requests about one project ask the same thing: once a round is enough. */
const seeOnce = (): See => {
  const got = new Map<string, Promise<Seen>>();
  return (host, commit) => {
    if (!host) return seeBuild(host);
    const key = `${host.home} ${host.repo} ${commit ?? ''}`;
    const seen = got.get(key) ?? seeBuild(host, commit);
    got.set(key, seen);
    return seen;
  };
};

const seeSoon: See = (host, commit) => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Seen>((done) => {
    timer = setTimeout(() => done('unread'), PERSON_WAITS_MS);
  });
  return Promise.race([seeBuild(host, commit), late]).finally(() => clearTimeout(timer));
};

export function createBuildWatch({ db, places, moved, warn }: WatchDeps): BuildWatch {
  const watched = new Map<string, Watched>();
  let looking = false;

  /** Whether it has been like this for long. */
  function remember(id: string, seen: Seen): boolean {
    const what = seen === null || seen === 'unread' ? String(seen) : `${seen.state} ${seen.commit}`;
    const was = watched.get(id);
    const now = Date.now();
    const since = was?.what === what ? was.since : now;
    if (seen === 'unread' && was?.what !== what) warn({ request: id }, 'GitHub did not say whether it builds');
    watched.set(id, { what, since, last: now });
    return now - since > LONG_MS;
  }
  const isDue = (id: string): boolean => {
    const was = watched.get(id);
    return !was || was.last - was.since <= LONG_MS || Date.now() - was.last >= SELDOM_MS;
  };

  /** The run of the code before the review, or of the hidden tests after the merge. The agent goes on once it is over. */
  async function lookAtRun(r: RequestRow, of: 'run' | 'tries'): Promise<void> {
    const wait = r.facts[of];
    if (!wait || wait.ended) return;
    const { host } = await placeOf(db, places, r);
    const seen: RunSeen = await (('head' in wait ? host?.runs?.of(wait.head) : host?.runs?.started(wait.mark)) ?? Promise.resolve('closed' as const)).catch((err: unknown) => {
      warn({ err, request: r.id }, 'could not look at a run');
      return 'unread' as const;
    });
    const end = endOf(seen, Date.now() - wait.since);
    if (!end) return;
    const noted = await db.transaction(async (tx) => {
      const now = await findRequest(tx, r.id, true);
      const mine = now?.facts[of];
      if (!now || !mine || mine.ended || now.stage !== r.stage || mine.since !== wait.since) return false;
      await patchRequest(tx, now.id, { facts: { ...now.facts, [of]: { ...mine, ...end } } });
      return true;
    });
    if (noted) moved(r.id);
  }

  async function lookAt(r: RequestRow, see: See): Promise<string | null> {
    const waits = waitsForRun(r);
    if (waits) return lookAtRun(r, waits).then(() => null);
    const which = whichOf(r);
    if (!which) return null;
    const { project, host } = await placeOf(db, places, r);
    const seen = await see(host, which.commit);
    const long = remember(r.id, seen);
    const out = await db.transaction(async (tx) => {
      const now = await findRequest(tx, r.id, true);
      // Somebody may have moved it on, or pushed to it, while GitHub was asked.
      const still = now?.stage === r.stage ? whichOf(now) : null;
      if (!now || !still || still.commit !== which.commit) return NOTHING;
      return now.stage === 'h4' ? noteAtReview(tx, now, known(seen)) : noteAtRelease(tx, now, { seen, long, project, host });
    });
    if (out.changed) moved(r.id);
    return out.why;
  }

  const lookWith = async (id: string, see: See): Promise<string | null> => {
    try {
      const r = await findRequest(db, id);
      return r ? await lookAt(r, see) : null;
    } catch (err) {
      // What was seen last still counts. This never stops a person's decision.
      warn({ err, request: id }, 'could not look at the build');
      return null;
    }
  };

  /** Those nobody looked at for the longest time come first, so none is left out for good. */
  async function due(): Promise<string[]> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM delivery_requests WHERE NOT on_hold AND ((stage = 'h4' AND facts ? 'head' AND NOT coalesce(facts->'build'->>'state' = 'passed' AND facts->'build'->>'commit' = facts->>'head', FALSE)) OR (stage = 'release' AND facts->'done' ? 'release')
         OR (stage = 'build' AND facts->'done' ? 'published' AND NOT coalesce(facts->'run' ? 'ended', FALSE)) OR (stage = 'test' AND facts ? 'tries' AND NOT coalesce(facts->'tries' ? 'ended', FALSE)))
       ORDER BY updated_at DESC, id LIMIT 500`,
    );
    const ids = rows.map((r) => r.id);
    [...watched.keys()].filter((id) => !ids.includes(id)).forEach((id) => watched.delete(id));
    return ids.filter(isDue).sort((a, b) => (watched.get(a)?.last ?? 0) - (watched.get(b)?.last ?? 0)).slice(0, MOST_AT_ONCE);
  }

  return {
    look: (id) => lookWith(id, seeSoon),
    async all() {
      if (looking) return;
      looking = true;
      try {
        const see = seeOnce();
        for (const id of await due()) await lookWith(id, see);
      } finally {
        looking = false;
      }
    },
  };
}
