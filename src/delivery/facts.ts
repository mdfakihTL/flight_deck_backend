import type { BugReport } from './bugs.js';
import type { ContextPack } from './devops.js';
import type { Research } from './research.js';
import type { Readiness, TechSpec } from './specs.js';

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
  /** The branch moved after the review: it is read again as it is now, and reviewed again. */
  reread?: boolean;
  /** The base commit before the merge: where a roll back goes. */
  rollbackCommit?: string;
}
