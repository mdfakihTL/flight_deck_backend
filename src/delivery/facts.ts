import type { BugReport } from './bugs.js';
import type { Build } from './builds.js';
import type { ContextPack } from './devops.js';
import type { NewPackage } from './packageList.js';
import type { Research } from './research.js';
import type { RunStep } from './runs.js';
import type { Readiness, TechSpec } from './specs.js';

/** Something in the change that somebody could misuse, as the reviewer is told of it: no code in it. */
export interface Serious {
  severity: 'critical' | 'high';
  file: string;
  problem: string;
}

/** How waiting for GitHub Actions ended. Only `passed` and `failed` say something about the code. */
export type RunEnd = 'passed' | 'failed' | 'broken' | 'none' | 'late' | 'closed';
/** The code of this change, run for real before the review. */
export interface RunFact {
  /** The commit that is run. */
  head: string;
  /** When FlightDeck began to wait. */
  since: number;
  /** People wrote it, so it is never sent back by itself. */
  byHand: boolean;
  ended?: RunEnd;
  job?: string;
  url?: string;
  passed?: RunStep[];
  failed?: RunStep[];
  /** These found nothing to do, so nobody says that they went well. */
  nothing?: RunStep[];
  /** Nobody could read the log, so what it lacks is not known. */
  unread?: true;
  /** What went wrong, to compare the next round with. */
  mark?: string;
  /** What went wrong in the round before this one. */
  was?: string;
}
/** The hidden tests, run against the started project after the merge. */
export interface TriesFact {
  mark: string;
  since: number;
  /** Opens the answer. For this one run only. */
  key: string;
  /** The tests as they were sent, packed. */
  tests: string;
  ended?: RunEnd;
  job?: string;
}

/** What each agent worked out, as data, for the agents after it. Kept with the request; people read the documents. */
export interface Facts {
  research?: Research;
  readiness?: Readiness;
  spec?: TechSpec;
  bug?: BugReport;
  pack?: ContextPack;
  /** Which jobs of the step it is at are done. Emptied when a step starts. */
  done?: string[];
  /** What people asked to be different, newest last. */
  feedback?: string[];
  /** Rounds in which the hidden tests sent the code back by themselves since a person last did. */
  autoRounds?: number;
  /** The same for the runs before the review. They start again with every review. */
  runRounds?: number;
  /** What the next build round has to fix, by story; empty when everything is built for the first time. */
  fixes?: { ref: string; text: string }[];
  /** The smoke and load test runs asked for with /agent test. */
  checks?: number;
  /** The head of the story branch that the review is about: only that is merged. */
  head?: string;
  /** Changed files FlightDeck could not show. With any of these a person merges. */
  unread?: string[];
  /** What the last security reading found that has to be fixed, or approved with a reason. */
  serious?: Serious[];
  /** The packages the change brings, as the reviewer sees them. Set once FlightDeck looked. */
  packages?: NewPackage[];
  /** What the repository's own checks said last about the commit that is reviewed. */
  build?: Build;
  run?: RunFact;
  /** Why the code was not run, as the end of a sentence. */
  notRun?: string;
  tries?: TriesFact;
  /** Why the hidden tests were only read, as the end of a sentence. */
  notTried?: string;
  /** The branch moved after the review: it is read again as it is now, and reviewed again. */
  reread?: boolean;
  /** The base commit before the merge: where a roll back goes. */
  rollbackCommit?: string;
}

/** One read before FlightDeck kept the list: its scan summary only says how many ("Secrets: found in 1. Security reading: 2 serious, …"). */
const countedIn = (reading: string): Serious[] => {
  const n = Number(/Secrets: found in (\d+)/.exec(reading)?.[1] ?? 0) + Number(/Security reading: (\d+) serious/.exec(reading)?.[1] ?? 0);
  return Array.from({ length: n }, (_, i): Serious => ({ severity: 'high', file: 'scan summary', problem: `Finding ${i + 1}: read it in the scan summary.` }));
};
/** The serious findings of the change that waits for its review. Empty at every other step. `reading`: the short text of its scan summary. */
export const seriousNow = (r: { stage: string; facts: Facts }, reading = ''): Serious[] => (r.stage === 'h4' ? (r.facts.serious ?? countedIn(reading)) : []);

/** What the approval at H4 adds to package.json. Empty at every other step. */
export const packagesNow = (r: { stage: string; facts: Facts }): NewPackage[] => (r.stage === 'h4' ? (r.facts.packages ?? []) : []);

/** Whether the change that waits for its review builds. Null at every other step, while nobody knows, and when it was said about an older commit. */
export const buildNow = (r: { stage: string; facts: Facts }): Build | null => (r.stage === 'h4' && r.facts.build && r.facts.build.commit === r.facts.head ? r.facts.build : null);
