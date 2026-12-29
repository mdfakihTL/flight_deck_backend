import type { BugReport } from './bugs.js';
import type { Build } from './builds.js';
import type { ContextPack } from './devops.js';
import type { NewPackage } from './packageList.js';
import type { Research } from './research.js';
import type { Readiness, TechSpec } from './specs.js';

/** Something in the change that somebody could misuse, as the reviewer is told of it: no code in it. */
export interface Serious {
  severity: 'critical' | 'high';
  file: string;
  problem: string;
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
  /** Rounds in which the Testing agent sent the code back by itself since a person last decided. */
  autoRounds?: number;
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
