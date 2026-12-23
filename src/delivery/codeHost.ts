import type { CodeFile } from './coder.js';
import { Refused } from './deliveryRules.js';
import { isPrivate, staysClosed } from './repoRules.js';

/**
 * Where code lives, and what FlightDeck does there. GitHub (githubHome.ts) and TLE's in-house AWS CodeCommit
 * (codeCommitHome.ts) are two homes with the same moves: make a private repository, read it, and propose a change
 * on a branch of its own. Neither ever merges, writes to a base branch once people work there, or forces a push.
 */

export const HOMES = ['github', 'aws'] as const;
export type HomeId = (typeof HOMES)[number];
export const HOME_NAME: Readonly<Record<HomeId, string>> = { github: 'GitHub', aws: 'In-house AWS (CodeCommit)' };

export interface Proposal {
  branch: string;
  /** The commit the code was written against. */
  commit: string;
  title: string;
  body: string;
  message: string;
  files: readonly CodeFile[];
}

/** One repository. */
export interface CodeHost {
  readonly home: HomeId;
  readonly repo: string;
  /** The base branch now: its commit, the files the agent may read, and every path that is taken. */
  tree: () => Promise<{ commit: string; paths: string[]; taken: string[] }>;
  read: (path: string, commit: string) => Promise<string | null>;
  /**
   * Puts the files on the branch and opens a pull request, or adds a commit to the one that is open. Refuses to
   * write over a file it takes for new, and over what people did on the branch.
   */
  propose: (p: Proposal) => Promise<string>;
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

/** A file's words, or null for a picture, a program, or a file with a key or a password in it. */
export function asText(path: string, bytes: Uint8Array): string | null {
  const text = Buffer.from(bytes).toString('utf8');
  return bytes.includes(0) || staysClosed(path, text) ? null : text;
}

/** The last commit on the branch is FlightDeck's own: the same start of the message, eg "feat(REQ-1001): S1". */
export function assertOurs(last: string, p: Pick<Proposal, 'branch' | 'message'>): void {
  const mark = p.message.split(' ').slice(0, 2).join(' ');
  if (!last.startsWith(mark)) throw new Refused('stale', `People have worked on the branch ${p.branch} since. FlightDeck does not write over that: take the files from here and put them in by hand.`);
}

/** A file written as new may have a name that is taken, eg when no repository was connected at the time. */
export async function assertFree(files: readonly CodeFile[], isThere: (path: string) => Promise<boolean>): Promise<void> {
  const fresh = files.filter((f) => f.action === 'new').map((f) => f.path);
  const there = await Promise.all(fresh.map(async (path) => ((await isThere(path)) ? path : null)));
  const taken = there.filter((p) => p !== null);
  if (taken.length) throw new Refused('stale', `${taken.join(', ')} ${taken.length > 1 ? 'are' : 'is'} in the repository already, and this code was written without knowing that. Ask for changes, so the Coding agent reads ${taken.length > 1 ? 'them' : 'it'} first.`);
}

export const nameTaken = (name: string, where: string): Refused => new Refused('stale', `There is a repository called ${name} ${where} already, and FlightDeck did not make it for this request. Give the new one another name.`);
