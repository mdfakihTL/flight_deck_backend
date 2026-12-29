import type { Build } from './builds.js';
import type { CodeFile } from './coder.js';
import { Refused } from './deliveryRules.js';
import { holdsKey, isPrivate, staysClosed } from './repoRules.js';
import type { CodeRuns } from './runs.js';

/**
 * Where code lives, and what FlightDeck does there. GitHub (githubHome.ts) and TLE's in-house AWS CodeCommit
 * (codeCommitHome.ts) are two homes with the same moves: make a private repository, read it, work on a branch of its
 * own, and open a pull request. Neither ever forces a push or writes to a base branch. A merge happens only when a
 * reviewer approved it in FlightDeck, and only in a repository FlightDeck made.
 */

export const HOMES = ['github', 'aws'] as const;
export type HomeId = (typeof HOMES)[number];
export const HOME_NAME: Readonly<Record<HomeId, string>> = { github: 'GitHub', aws: 'In-house AWS (CodeCommit)' };

export interface BranchCommit {
  branch: string;
  /** The commit of the base branch the work started from; the branch is made there if it is new. */
  from: string;
  /** One line, like "feat(REQ-1001): …". */
  message: string;
  /** The head of the branch as it was read. If it moved since, nothing is written. */
  onto?: string;
  files: readonly CodeFile[];
  /** Paths that go, eg the spec pack before the pull request. */
  remove?: readonly string[];
}
export interface PullText {
  branch: string;
  title: string;
  body: string;
  /** For a repository of the team's: it stays a draft until people take it from there. */
  draft: boolean;
}

/** What is on a branch and not in the base branch. */
export interface OnBranch {
  head: string;
  /** Whole files, as text. */
  files: CodeFile[];
  /** Changed too, and not shown: a key or password in it, not text, too big, or one too many. */
  unread: { path: string; secret: boolean }[];
}

/** The base branch at one moment. */
export interface Tree {
  commit: string;
  /** What agents may read. */
  paths: string[];
  /** Every path there is. */
  taken: string[];
}

/** How a branch came about. */
export interface Origin {
  /** The commit of the base branch it stands on. */
  from: string;
  /** Every commit on it is FlightDeck's own. */
  ours: boolean;
}

/** One repository. */
export interface CodeHost {
  readonly home: HomeId;
  readonly repo: string;
  /** The base branch now: its commit, the files the agent may read, and every path that is taken. */
  tree: () => Promise<Tree>;
  read: (path: string, commit: string) => Promise<string | null>;
  /** Puts a commit on the branch and gives its new head. Refuses to write over a file it takes for new, and over what people did there. */
  commit: (c: BranchCommit) => Promise<string>;
  /** Null when there is no such branch. */
  changes: (branch: string) => Promise<OnBranch | null>;
  /** Null when there is no such branch. */
  origin: (branch: string) => Promise<Origin | null>;
  /** Opens the pull request, or gives the one that is open. */
  openPull: (p: PullText) => Promise<string>;
  /**
   * Merges the branch's open pull request, if the branch is still at the head that was reviewed. Merged already is fine.
   * An error with status 409 says the branch moved; 405 that the repository would not take it.
   */
  merge: (branch: string, head: string, message: string) => Promise<void>;
  /** What the repository's own checks say about a commit, or about the base branch as it is now. Null when nothing checks it. */
  build: (commit?: string) => Promise<Build | null>;
  /** Runs the code for real. Unset: nothing can do that here. */
  readonly runs?: CodeRuns;
}

export interface NewRepository {
  name: string;
  about: string;
  /** Goes into its description, so a repository made just before a crash is known again: "FlightDeck REQ-1001 3f9c2ab81d04". Another FlightDeck has other marks. */
  mark: string;
}
export interface MadeRepository {
  repo: string;
  url: string;
  baseBranch: string;
}

/** An account that can hold repositories. */
export interface CodeHome {
  readonly id: HomeId;
  open: (repo: string, baseBranch: string) => CodeHost;
  /** A new private repository with a first commit. The same call twice gives the same repository. */
  make: (r: NewRepository) => Promise<MadeRepository>;
}
export type CodeHomes = Readonly<Partial<Record<HomeId, CodeHome>>>;

const MAX_PATHS = 6_000;
export const MAX_FILE_BYTES = 200_000;
/** Pictures, builds and other people's code tell the agent nothing. */
const SKIP = /(^|\/)(node_modules|vendor|dist|build|\.git|\.next|coverage|storage|public\/assets)\/|\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|pdf|zip|gz|mp4|mp3|map|lock|min\.js)$/i;

export const readable = (paths: readonly string[]): string[] => paths.filter((p) => !SKIP.test(p) && !isPrivate(p)).slice(0, MAX_PATHS);
/** What agents are offered. What FlightDeck puts there to run the project says nothing about it; a reviewer still sees who changed it. */
const RUNNER = /^\.github\/(flightdeck\/|workflows\/flightdeck(-tests)?\.yml$)/;
export const offered = (paths: readonly string[]): string[] => readable(paths.filter((p) => !RUNNER.test(p)));

/** A file's words, or null for a picture, a program, or a file with a key or a password in it. */
export function asText(path: string, bytes: Uint8Array): string | null {
  const text = Buffer.from(bytes).toString('utf8');
  return bytes.includes(0) || staysClosed(path, text) ? null : text;
}

/** The same file, or why nobody is shown it. */
export const lookInto = (path: string, bytes: Uint8Array | null): { text: string } | { secret: boolean } => {
  if (isPrivate(path)) return { secret: true };
  if (bytes === null || bytes.length > MAX_FILE_BYTES || SKIP.test(path) || bytes.includes(0)) return { secret: bytes !== null && holdsKey(Buffer.from(bytes).toString('utf8')) };
  const text = asText(path, bytes);
  return text === null ? { secret: true } : { text };
};
/** What a branch changed, sorted into what can be shown and what cannot. */
export function sortChanges(head: string, all: readonly { path: string; added: boolean; bytes: Uint8Array | null }[]): OnBranch {
  const seen = all.map((f, n) => ({ ...f, look: n < MAX_CHANGED_FILES ? lookInto(f.path, f.bytes) : { secret: isPrivate(f.path) } }));
  return {
    head,
    files: seen.flatMap((f) => ('text' in f.look ? [{ action: f.added ? ('new' as const) : ('change' as const), path: f.path, content: f.look.text }] : [])),
    unread: seen.flatMap((f) => ('text' in f.look ? [] : [{ path: f.path, secret: f.look.secret }])),
  };
}

/** Where the spec pack lies on a story branch, until the pull request opens. */
export const PACK_FOLDER = '.pipeline/';
export const MAX_CHANGED_FILES = 40;

/** At the end of every commit of FlightDeck's. People's commits do not carry it, however they start. */
const OWN = 'Made-by: FlightDeck';
export const signed = (message: string): string => `${message}\n\n${OWN}`;
export const isSigned = (message: string): boolean => message.trimEnd().endsWith(OWN);

/** The branch is where it was read, and its last commit is FlightDeck's own. Taking the spec pack away harms nobody's work. */
export function assertOurs(head: string, last: string, c: BranchCommit): void {
  if (c.onto !== undefined && head !== c.onto) throw new Refused('stale', `Somebody pushed to ${c.branch} while it was being read. It is read again.`);
  if (c.files.length === 0 || isSigned(last)) return;
  throw new Refused('stale', `People have worked on the branch ${c.branch} since. FlightDeck does not write over that: take the build choice back and choose “I’ll build it”.`);
}

/** A file written as new may have a name that is taken, eg when no repository was connected at the time. */
export async function assertFree(files: readonly CodeFile[], isThere: (path: string) => Promise<boolean>): Promise<void> {
  const fresh = files.filter((f) => f.action === 'new').map((f) => f.path);
  const there = await Promise.all(fresh.map(async (path) => ((await isThere(path)) ? path : null)));
  const taken = there.filter((p) => p !== null);
  if (taken.length) throw new Refused('stale', `${taken.join(', ')} ${taken.length > 1 ? 'are' : 'is'} in the repository already, and this code was written without knowing that. Ask for changes, so the Coding agent reads ${taken.length > 1 ? 'them' : 'it'} first.`);
}

export const nameTaken = (name: string, where: string): Refused => new Refused('stale', `There is a repository called ${name} ${where} already, and FlightDeck did not make it for this request. Give the new one another name.`);
