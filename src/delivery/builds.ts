import { UpstreamError } from '../radar/upstream.js';
import type { CodeHost } from './codeHost.js';
import { inWords } from './say.js';

/** What a repository's own checks say about one commit: Vercel's build, GitHub Actions, or whatever is connected there. */

export type BuildState = 'passed' | 'failed' | 'running';
export interface BuildCheck {
  name: string;
  state: BuildState;
  /** Where a person reads more, eg the build log. */
  url?: string;
}
export interface Build {
  commit: string;
  /** `unknown`: it may be checked, but only where FlightDeck's token may not look. */
  state: BuildState | 'unknown';
  checks: BuildCheck[];
  /** FlightDeck's token may not read the results of GitHub Actions here, so more may be wrong than this says. */
  unread?: true;
}
/** Null: nobody checks this commit. `unread`: GitHub gave no answer, which is something else. */
export type Seen = Build | null | 'unread';

/** One that fails is enough to fail. Null: nobody checks this commit, which says nothing about it. `unread`: the token may not see GitHub Actions. */
export function buildFrom(commit: string, checks: readonly BuildCheck[], unread = false): Build | null {
  if (checks.length === 0) return unread ? { commit, state: 'unknown', checks: [], unread } : null;
  const has = (s: BuildState): boolean => checks.some((c) => c.state === s);
  return { commit, state: has('failed') ? 'failed' : has('running') ? 'running' : 'passed', checks: [...checks], ...(unread ? { unread } : {}) };
}

export const sameBuild = (a: Build | null, b: Build | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/** FlightDeck's own run of the code: it says more than whether it builds, and nothing about whether it is live. */
export const OWN_RUN = 'FlightDeck run';
const isOwn = (c: BuildCheck): boolean => c.name.startsWith(OWN_RUN);
const DOES: Readonly<Record<BuildState, string>> = { failed: 'does not build', running: 'is still being built', passed: 'builds' };
/** "does not build (Vercel)", to follow what it is about. */
export const buildWords = (b: Build): string =>
  b.state === 'unknown' ? 'is checked where I may not look (GitHub Actions)' : b.state === 'failed' && b.checks.filter((c) => c.state === 'failed').every(isOwn) ? `goes wrong when it is run (${OWN_RUN})` : `${DOES[b.state]} (${inWords([...new Set(b.checks.filter((c) => c.state === b.state).map((c) => c.name))])})`;

/** For the base branch the question is what the project's own host made of it. FlightDeck's run is told of by itself. */
const withoutOwnRun = (b: Build | null): Build | null => b && buildFrom(b.commit, b.checks.filter((c) => !isOwn(c)), b.unread);
/** One commit, or the base branch as it is now. Not being able to look stops nobody, and is never taken for an answer. */
export async function seeBuild(host: CodeHost | undefined, commit?: string): Promise<Seen> {
  if (!host) return null;
  const seen = commit === undefined ? host.build().then(withoutOwnRun) : host.build(commit);
  return seen.catch((e: unknown) => {
    if (e instanceof UpstreamError) return 'unread';
    throw e;
  });
}
/** It does not build, or nobody knows yet: a yes needs its reason. */
export const isInTheWay = (b: Build | null): b is Build => b?.state === 'failed' || b?.state === 'running';
export const known = (seen: Seen): Build | null => (seen === 'unread' ? null : seen);
