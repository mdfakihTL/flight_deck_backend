import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CodeFile } from './coder.js';
import { PACKAGE_LIST } from './packageList.js';
import type { ProjectRow } from './projectRepo.js';
import type { CodeHost } from './codeHost.js';

/**
 * What runs a project for real. Code that agents write never runs on this server: these files go into the project's own
 * repository, and GitHub Actions runs them on a machine that is thrown away. They lie in /runner, as they are.
 */

const RUNNER_DIR = new URL('../../runner/', import.meta.url);
const WORKFLOW = '.github/workflows/flightdeck.yml';
export const TESTS_WORKFLOW = '.github/workflows/flightdeck-tests.yml';
const FILES: Readonly<Record<string, string>> = { [WORKFLOW]: 'flightdeck.yml', [TESTS_WORKFLOW]: 'flightdeck-tests.yml', '.github/flightdeck/run.mjs': 'run.mjs' };
export const RUN_WORKFLOW = WORKFLOW;

/** They are FlightDeck's own, so they replace whatever is there under their names. */
export const runFiles = (baseBranch: string): CodeFile[] =>
  Object.entries(FILES).map(([path, name]) => ({ action: 'change' as const, path, content: readFileSync(fileURLToPath(new URL(name, RUNNER_DIR)), 'utf8').replace(/\r\n/g, '\n').replaceAll('BASE_BRANCH', baseBranch) }));

/** Git's own name for a text. It is asked for by this, never by content: a link to a copy elsewhere would read the same. */
const blobOf = (content: string): string => {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};
export const runBlobs = (baseBranch: string): ReadonlyMap<string, string> => new Map(runFiles(baseBranch).map((f) => [f.path, blobOf(f.content)]));

/** Why nobody can run this code, as the end of a sentence; null when it can be run. */
export function whyNoRun(host: CodeHost | undefined, project: Pick<ProjectRow, 'repo'> | null, paths: readonly string[]): string | null {
  if (!host) return 'no repository is connected';
  if (!host.runs) return 'its code is not on GitHub';
  if (project?.repo !== host.repo) return 'this is the team’s own repository, where its own pipeline runs';
  return paths.includes(PACKAGE_LIST) ? null : 'only projects with a package.json can be run so far';
}
