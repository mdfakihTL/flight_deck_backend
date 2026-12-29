import { isTimeout, UpstreamError, type Fetch } from '../radar/upstream.js';
import { arr, obj, orClosed, str, type Obj } from './githubAnswers.js';
import { RUN_WORKFLOW, runBlobs, TESTS_WORKFLOW } from './runFiles.js';
import { runFrom, type CodeRun, type CodeRuns } from './runs.js';

/** GitHub Actions: how the runs of FlightDeck's own workflows went, and what they printed. */

type Call = (method: string, path: string, json?: unknown) => Promise<unknown>;
const TIMEOUT_MS = 30_000;
const MAX_LOG_BYTES = 200_000_000;
/** GitHub may need a moment after a run before its log is there. */
const LOG_WAIT_MS = 3_000;
const LOG_TRIES = 2;
/** Of one line, and of all that is kept. The runner's longest line is the sealed answer. */
const MAX_LINE = 200_000;
const MAX_KEPT = 1_000_000;
/** Where GitHub keeps logs. FlightDeck follows it nowhere else, and never with its token. */
const STORAGE = /(^|\.)(blob\.core\.windows\.net|actions\.githubusercontent\.com)$/;
const fileOf = (path: string): string => path.split('/').at(-1) ?? '';
/** As flightdeck-tests.yml names its run. */
const titleOf = (mark: string): string => `FlightDeck tests ${mark}`;

/** The address GitHub sends to for a log, when it is one of its own. */
export function logAddress(location: string | null): string | null {
  try {
    const to = new URL(location ?? '');
    return to.protocol === 'https:' && STORAGE.test(to.hostname) ? to.href : null;
  } catch {
    return null;
  }
}

/** Only the lines of the runner, however much the project printed around them. */
export async function runnerLines(res: Response): Promise<string> {
  const text = new TextDecoder();
  const kept: string[] = [];
  let [open, size, room, skips] = ['', 0, MAX_KEPT, false];
  const take = (line: string): void => {
    if (line.length > MAX_LINE || room < line.length || !/^(?:\uFEFF?\S{1,40}Z )?FD-[A-Z]+ /.test(line)) return;
    kept.push(line);
    room -= line.length;
  };
  for await (const part of res.body ?? []) {
    size += part.length;
    if (size > MAX_LOG_BYTES) break;
    const lines = (open + text.decode(part, { stream: true })).split('\n');
    open = lines.pop() ?? '';
    // The rest of a line that was too long already.
    if (skips && lines.length) lines.shift();
    if (lines.length) skips = false;
    lines.forEach(take);
    if (open.length > MAX_LINE) [open, skips] = ['', true];
  }
  if (!skips) take(open);
  return kept.join('\n');
}

export function createGitHubRuns(cfg: { repo: string; token: string; baseBranch: string }, call: Call, fetchImpl: Fetch, waitMs = LOG_WAIT_MS): CodeRuns {
  async function withSteps(run: Obj): Promise<CodeRun> {
    const jobs = await orClosed(call('GET', `/actions/runs/${Number(run.id)}/jobs?per_page=10`));
    const job = obj(arr(obj(jobs).jobs)[0]);
    const steps = arr(job.steps).map(obj).map((s) => ({ name: str(s.name), conclusion: str(s.conclusion) || null }));
    return runFrom({ done: run.status === 'completed', job: job.id === undefined ? '' : String(job.id), url: str(run.html_url), steps });
  }
  /** Newest first: of a run that was started again, the last one counts. */
  const newest = async (path: string, isIt: (run: Obj) => boolean): Promise<CodeRun | null | 'closed'> => {
    const got = await orClosed(call('GET', path));
    if (got === null) return 'closed';
    const run = arr(obj(got).workflow_runs).map(obj).find(isIt);
    return run ? withSteps(run) : null;
  };
  const get = async (url: string, headers: Record<string, string>, redirect: 'manual' | 'error'): Promise<Response> =>
    fetchImpl(url, { headers, redirect, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((e: unknown) => {
      throw new UpstreamError('github', isTimeout(e) ? 'GitHub took too long to give the log.' : 'GitHub’s log could not be reached.');
    });

  /** Null: not there now. `closed`: it never will be. */
  async function readLog(job: string): Promise<{ text: string } | 'closed' | null> {
    const sent = await get(`https://api.github.com/repos/${cfg.repo}/actions/jobs/${job}/logs`, { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'flightdeck' }, 'manual');
    const to = sent.headers.get('location');
    if (!to) return sent.status === 403 ? 'closed' : null;
    const at = logAddress(to);
    if (!at) return 'closed';
    const file = await get(at, {}, 'error');
    return file.ok ? { text: await runnerLines(file) } : null;
  }

  return {
    async own(commit) {
      const paths = arr(obj(await call('GET', `/git/trees/${encodeURIComponent(commit)}?recursive=1`)).tree).map(obj);
      const found = [...runBlobs(cfg.baseBranch)].map(([path, sha]) => {
        const f = paths.find((x) => x.path === path);
        return !f ? 'missing' : f.sha === sha && f.mode === '100644' ? 'ours' : 'changed';
      });
      return found.includes('changed') ? 'changed' : found.includes('missing') ? 'missing' : 'ours';
    },
    of: (commit) => newest(`/actions/runs?head_sha=${encodeURIComponent(commit)}&per_page=30`, (w) => str(w.path).split('@')[0] === RUN_WORKFLOW),
    started: (mark) => newest(`/actions/workflows/${fileOf(TESTS_WORKFLOW)}/runs?event=workflow_dispatch&per_page=50`, (w) => str(w.display_title) === titleOf(mark)),
    async log(job) {
      if (!/^\d+$/.test(job)) return null;
      for (let n = 1; ; n += 1) {
        // Whatever stops it, also halfway through: the request goes on, and says that nobody could read the log.
        const got = await readLog(job).catch(() => null);
        if (got) return got === 'closed' ? null : got.text;
        if (n === LOG_TRIES) return null;
        await new Promise((done) => setTimeout(done, waitMs));
      }
    },
    async start(t) {
      try {
        await call('POST', `/actions/workflows/${fileOf(TESTS_WORKFLOW)}/dispatches`, { ref: cfg.baseBranch, inputs: t });
        return 'started';
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 403) return 'closed';
        if (e instanceof UpstreamError && (e.status === 404 || e.status === 422)) return 'unknown';
        throw e;
      }
    },
  };
}
