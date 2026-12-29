import type { CodeRow } from './codeRepo.js';
import type { RunEnd } from './facts.js';
import type { Fix } from './moves.js';
import { inWords } from './say.js';

/** What came of running a project's code on GitHub Actions: installed, database, types, unit tests, build, started. */

export const RUN_STEPS = ['install', 'database', 'types', 'tests', 'build', 'start'] as const;
export type RunStep = (typeof RUN_STEPS)[number];
/** As the workflow calls them. */
export const STEP_TITLE: Readonly<Record<RunStep, string>> = {
  install: 'Install the packages', database: 'Set up the database', types: 'Check the types', tests: 'Run the unit tests', build: 'Build it', start: 'Start it and open every page',
};
const WENT_WRONG: Readonly<Record<RunStep, string>> = {
  install: 'its packages cannot be installed', database: 'its database cannot be set up from nothing', types: 'its types do not fit', tests: 'its unit tests fail', build: 'it does not build', start: 'it does not run as it should',
};
const WENT_WELL: Readonly<Record<RunStep, string>> = {
  install: 'installed', database: 'its database set up from nothing', types: 'types checked', tests: 'unit tests passed', build: 'built', start: 'started, and every page opened',
};

/** Where FlightDeck's own workflows run. */
export interface CodeRuns {
  /** The run of a commit. Null: there is none yet. `closed`: FlightDeck's token may not look. */
  of: (commit: string) => Promise<CodeRun | null | 'closed'>;
  /** Whether FlightDeck's own files are in this commit, word for word. */
  own: (commit: string) => Promise<'ours' | 'missing' | 'changed'>;
  /** What the runner said in a job, without what the project printed. Null: it cannot be had. */
  log: (job: string) => Promise<string | null>;
  /** Starts the hidden tests against the base branch. `closed`: the token may not. `unknown`: GitHub does not know that workflow. */
  start: (t: { mark: string; key: string; tests: string }) => Promise<'started' | 'closed' | 'unknown'>;
  /** The run that `start` began. */
  started: (mark: string) => Promise<CodeRun | null | 'closed'>;
}

export interface CodeRun {
  /** Of the job, for its log. */
  job: string;
  /** broken: it did not get to a result, and that says nothing about the code. */
  state: 'running' | 'passed' | 'failed' | 'broken';
  failed: RunStep[];
  passed: RunStep[];
  url: string;
}

interface Ended { name: string; conclusion: string | null }
/** `done`: GitHub says the run is over. Only a step of ours that failed says something about the code. */
export function runFrom(r: { done: boolean; job: string; url: string; steps: readonly Ended[] }): CodeRun {
  const of = (conclusion: string): RunStep[] => RUN_STEPS.filter((s) => r.steps.some((x) => x.name === STEP_TITLE[s] && x.conclusion === conclusion));
  const [failed, passed] = [of('failure'), of('success')];
  const state = !r.done ? 'running' : failed.length ? 'failed' : passed.length === RUN_STEPS.length ? 'passed' : 'broken';
  return { job: r.job, url: r.url, failed, passed, state };
}

/** What GitHub says about a run now. Null: there is none yet. `closed`: the token may not look. `unread`: no answer this time. */
export type RunSeen = CodeRun | null | 'closed' | 'unread';
const NO_START_MS = 4 * 60_000;
const NO_END_MS = 35 * 60_000;
/** How the waiting ended, or null while it goes on. */
export function endOf(seen: RunSeen, waited: number): { ended: RunEnd; job?: string; url?: string; passed?: RunStep[]; failed?: RunStep[] } | null {
  if (seen === 'closed') return { ended: 'closed' };
  if (seen === null && waited > NO_START_MS) return { ended: 'none' };
  if (seen === null || seen === 'unread' || seen.state === 'running') return waited > NO_END_MS ? { ended: 'late' } : null;
  return { ended: seen.state, job: seen.job, url: seen.url, passed: seen.passed, failed: seen.failed };
}

/** "its types do not fit and it does not build", to follow what it is about. */
export const wrongWords = (steps: readonly RunStep[]): string => inWords(steps.map((s) => WENT_WRONG[s]));
export const rightWords = (steps: readonly RunStep[]): string => inWords(steps.map((s) => WENT_WELL[s]));

export interface Problem { step: RunStep; text: string }
const HAS_NO: Readonly<Partial<Record<RunStep, string>>> = { database: 'no way to set up a database', types: 'no TypeScript', build: 'no build script' };
/** "no TypeScript and no build script", of the steps that found nothing to do. */
export const nothingWords = (steps: readonly RunStep[]): string => inWords(steps.flatMap((s) => HAS_NO[s] ?? []));
/** The runner's own lines. What the project printed stands behind "| ", so it cannot pretend. GitHub puts the time before each line. */
/** The runner cuts what it says to 6,000 signs. Whoever changed it does not. */
const MOST_SAID = 6_000;
const MOST_LINE = 40_000;
const linesOf = (kind: 'PROBLEM' | 'NOTHING') => (log: string): Problem[] => {
  const all = log.split('\n').flatMap((l) => {
    if (l.length > MOST_LINE) return [];
    const at = l.indexOf(`FD-${kind} {`);
    if (at < 0 || at > 40 || !/^(?:\S+Z )?$/.test(l.slice(0, at))) return [];
    try {
      const p = JSON.parse(l.slice(at + `FD-${kind} `.length)) as Partial<Problem>;
      return RUN_STEPS.some((s) => s === p.step) && typeof p.text === 'string' ? [{ step: p.step as RunStep, text: p.text.slice(0, MOST_SAID) }] : [];
    } catch {
      return [];
    }
  });
  return RUN_STEPS.flatMap((s) => all.find((p) => p.step === s) ?? []);
};
export const problemsIn = linesOf('PROBLEM');
/** Steps that found nothing to do, eg the types of a project without TypeScript. */
export const nothingIn = (log: string): RunStep[] => linesOf('NOTHING')(log).map((p) => p.step);

/** What to compare two failures by: the same mistakes, whatever took how long. */
export const markOf = (problems: readonly Problem[]): string => problems.map((p) => `${p.step}: ${p.text.replace(/(?<![\d.])\d{1,9}(?:\.\d{1,9})?\s?m?s\b/g, '').replace(/\s+/g, ' ')}`).join('\n').slice(0, 4_000);

const MOST = 5_400;
const RULE = 'Fix the cause in the code. Change a unit test only when the test itself is wrong, and say so in "notes". Read a file before you replace it.';
/** Which stories wrote the files that are named, the most named first. */
function ownersOf(text: string, codes: readonly Pick<CodeRow, 'story_ref' | 'files'>[]): string[] {
  const n = codes.map((c) => ({ ref: c.story_ref, n: c.files.reduce((sum, f) => sum + text.split(f.path).length - 1, 0) }));
  return n.filter((x) => x.n > 0).sort((a, b) => b.n - a.n).map((x) => x.ref);
}

/** Each problem goes to one story: the one that wrote what it names, and otherwise the last one. `codes`: the newest version of each story. */
export function fixesFrom(problems: readonly Problem[], codes: readonly Pick<CodeRow, 'story_ref' | 'files'>[]): Fix[] {
  const last = codes.at(-1)?.story_ref;
  if (!last) return [];
  const each = problems.map((p) => ({ ...p, ref: ownersOf(p.text, codes)[0] ?? last }));
  return codes.flatMap(({ story_ref: ref }) => {
    const mine = each.filter((p) => p.ref === ref);
    if (mine.length === 0) return [];
    const room = Math.floor(MOST / mine.length);
    return [{
      ref,
      said: `When the code was run, ${wrongWords(mine.map((p) => p.step))}.`,
      text: [`The code was run on GitHub Actions with an empty Postgres, and this went wrong. ${RULE}`, ...mine.map((p) => `## ${STEP_TITLE[p.step]}\n${p.text.slice(0, room)}`)].join('\n\n'),
    }];
  });
}
