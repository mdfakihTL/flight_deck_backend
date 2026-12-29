import { createCipheriv, randomBytes } from 'node:crypto';
import { RUN_STEPS, type CodeRun, type CodeRuns, type RunStep } from '../src/delivery/runs.js';
import { runFiles } from '../src/delivery/runFiles.js';
import type { FakeRepo } from './deliveryFakes.js';

/** GitHub Actions, as far as FlightDeck sees it. */

export const RUN_URL = 'https://github.com/tle/desk-flow/actions/runs/1';
/** `failed` are the steps that went wrong; what needs them was not tried. */
export const runOf = (state: CodeRun['state'], failed: RunStep[] = [], left: RunStep[] = []): CodeRun => ({ job: '7', url: RUN_URL, state, failed, passed: state === 'passed' || state === 'failed' ? RUN_STEPS.filter((s) => !failed.includes(s) && !left.includes(s)) : [] });
export const problemLine = (step: RunStep, text: string): string => `2026-12-29T04:00:00.1234567Z FD-PROBLEM ${JSON.stringify({ step, text })}`;
export function seal(value: unknown, key: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return `2026-12-29T04:00:00.1234567Z FD-SEALED ${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
}

export interface FakeRuns extends CodeRuns {
  /** Which commits were asked about, each once. */
  commits: string[];
  sent: { mark: string; key: string; tests: string }[];
  /** How the run of the n-th commit stands, from 1. */
  run: (n: number) => CodeRun | null | 'closed';
  printed: string;
  /** How the run of the hidden tests stands. */
  tried: CodeRun | null | 'closed';
  refuseStart?: 'closed' | 'unknown';
}
export function giveRuns(repo: FakeRepo, over: Partial<FakeRuns> = {}): FakeRuns {
  const runs: FakeRuns = {
    commits: [], sent: [], run: () => runOf('passed'), printed: '', tried: runOf('broken'),
    of: async (commit) => {
      if (!runs.commits.includes(commit)) runs.commits.push(commit);
      return runs.run(runs.commits.indexOf(commit) + 1);
    },
    own: async (commit) => {
      const there = await Promise.all(runFiles('main').map(async (f) => [f.content, await repo.read(f.path, commit)]));
      return there.every(([a, b]) => a === b) ? 'ours' : there.some(([, b]) => b === null) ? 'missing' : 'changed';
    },
    log: async () => runs.printed,
    start: async (t) => {
      if (runs.refuseStart) return runs.refuseStart;
      runs.sent.push(t);
      return 'started';
    },
    started: async () => runs.tried,
    ...over,
  };
  Object.assign(repo, { runs });
  return runs;
}
/** A repository that can be run: it has a package list, and GitHub Actions. */
export const runnable = (over: Partial<FakeRuns> = {}, keep: (r: { repo: FakeRepo; runs: FakeRuns }) => void = () => undefined) => (repo: FakeRepo): void => {
  repo.push({ 'package.json': '{"name":"desk-flow","scripts":{"start":"next start","test":"vitest run"}}' });
  keep({ repo, runs: giveRuns(repo, over) });
};
