import { isTimeout, readCapped, UpstreamError, type Fetch } from '../radar/upstream.js';
import { buildFrom, type BuildCheck, type BuildState } from './builds.js';
import { asText, assertFree, assertOurs, isSigned, MAX_CHANGED_FILES, MAX_FILE_BYTES, nameTaken, PACK_FOLDER, readable, signed, sortChanges, type CodeHome, type CodeHost, type MadeRepository, type NewRepository } from './codeHost.js';

/** GitHub as a home for code, through its API. A change arrives as a branch and a pull request. */

export interface GitHubAccount {
  token: string;
  /** Who new repositories belong to. Unset: whoever the token belongs to. */
  owner?: string;
}

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 12_000_000;
/** GitHub answers before the first commit of a new repository can be read. */
const FIRST_COMMIT_TRIES = 8;
const FIRST_COMMIT_WAIT_MS = 750;
/** Git's mode for a symbolic link. */
const LINK = '120000';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const pathIn = (p: string): string => p.split('/').map(encodeURIComponent).join('/');
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const reason = (status: number, body: unknown): string => {
  if (status === 401) return 'GitHub refused FlightDeck’s token: it is wrong or has run out. Check GITHUB_TOKEN on the server, then start it again.';
  if (status === 403) return 'FlightDeck’s GitHub token may not do this. It needs read and write on contents and pull requests, and on administration to make repositories.';
  if (status === 409) return 'The branch changed after it was reviewed, or GitHub was busy with it.';
  if (status === 405) return `GitHub would not merge it: ${str(obj(body).message).slice(0, 200) || 'a rule of the repository, or a conflict'}.`;
  if (status === 404) return 'GitHub does not show this repository, branch or file to FlightDeck’s token.';
  return `GitHub answered with an error (HTTP ${status})${str(obj(body).message) ? `: ${str(obj(body).message).slice(0, 200)}` : '.'}`;
};

/** GitHub says “too many requests” with a 403 as well, which is no word on what the token may do. */
const isTooMuch = (res: Response, body: unknown): boolean =>
  res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after') || /rate limit/i.test(str(obj(body).message))));

type Call = (method: string, path: string, json?: unknown) => Promise<unknown>;

function caller(token: string, fetchImpl: Fetch): Call {
  return async (method, path, json) => {
    let res: Response;
    try {
      res = await fetchImpl(`https://api.github.com${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'flightdeck', ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new UpstreamError('github', isTimeout(e) ? 'GitHub took too long to answer.' : 'GitHub could not be reached.');
    }
    const text = await readCapped(res, MAX_BYTES);
    if (text === null) throw new UpstreamError('github', 'GitHub’s answer was too long.');
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok && isTooMuch(res, body)) throw new UpstreamError('github', 'GitHub gets too many requests with FlightDeck’s token right now. Try again in a while.', 429);
    if (!res.ok) throw new UpstreamError('github', reason(res.status, body), res.status);
    return body;
  };
}

const orNull = async (work: Promise<unknown>): Promise<unknown> =>
  work.catch((e: unknown) => {
    if (e instanceof UpstreamError && e.status === 404) return null;
    throw e;
  });

/** Null when the token may not see it. */
const orClosed = async (work: Promise<unknown>): Promise<unknown> =>
  work.catch((e: unknown) => {
    if (e instanceof UpstreamError && (e.status === 403 || e.status === 404)) return null;
    throw e;
  });

/** Written by Vercel when somebody may comment on a preview: it says nothing about the code. */
const NO_CHECK = /^Vercel Preview Comments$/i;
const STATUS_IS: Readonly<Record<string, BuildState>> = { success: 'passed', pending: 'running', failure: 'failed', error: 'failed' };
/** A run that was skipped, or that has no opinion, is left out. */
const ENDED_IS: Readonly<Record<string, BuildState>> = { success: 'passed', failure: 'failed', timed_out: 'failed', cancelled: 'failed', action_required: 'failed', startup_failure: 'failed' };
const checkOf = (name: string, state: BuildState | undefined, url: string): BuildCheck[] =>
  state && name && !NO_CHECK.test(name) ? [{ name: name.slice(0, 80), state, ...(url.startsWith('https://') ? { url } : {}) }] : [];

export function createGitHubHost(cfg: { repo: string; token: string; baseBranch: string }, fetchImpl: Fetch = fetch): CodeHost {
  const api = caller(cfg.token, fetchImpl);
  const call: Call = (method, path, json) => api(method, `/repos/${cfg.repo}${path}`, json);
  // An empty repository answers 409 where a missing branch answers 404: neither has a commit.
  const headOf = async (branch: string): Promise<string | null> => str(obj(obj(await orNull(call('GET', `/git/ref/heads/${pathIn(branch)}`))).object).sha) || null;
  const at = (path: string, commit: string): Promise<unknown> => orNull(call('GET', `/contents/${pathIn(path)}?ref=${commit}`));
  const owner = cfg.repo.split('/')[0] ?? '';
  const openPullOf = async (branch: string): Promise<Obj> => obj(arr(await call('GET', `/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`))[0]);
  const read: CodeHost['read'] = async (path, commit) => {
    if (readable([path]).length === 0) return null;
    const f = obj(await at(path, commit));
    return f.type !== 'file' || Number(f.size) > MAX_FILE_BYTES ? null : asText(path, Buffer.from(str(f.content), 'base64'));
  };

  return {
    home: 'github',
    repo: cfg.repo,
    async tree() {
      const commit = await headOf(cfg.baseBranch);
      if (!commit) throw new UpstreamError('github', `There is no branch “${cfg.baseBranch}” in the repository.`, 404);
      const t = obj(await call('GET', `/git/trees/${commit}?recursive=1`));
      const blobs = arr(t.tree).map(obj).filter((x) => x.type === 'blob' && str(x.path));
      // A link could point at a file that stays closed, so it is taken but never read.
      return { commit, taken: blobs.map((x) => str(x.path)), paths: readable(blobs.filter((x) => x.mode !== LINK).map((x) => str(x.path))) };
    },
    read,
    async commit(c) {
      if (c.branch === cfg.baseBranch) throw new UpstreamError('github', 'FlightDeck never writes to the base branch.', 400);
      const there = await headOf(c.branch);
      if (there && there !== c.from) assertOurs(there, str(obj(await call('GET', `/git/commits/${there}`)).message), c);
      await assertFree(c.files, async (path) => (await at(path, c.from)) !== null);
      const parent = there ?? c.from;
      // Only what is really there can go.
      const gone = (await Promise.all((c.remove ?? []).map(async (path) => ((await at(path, parent)) === null ? null : path)))).filter((p) => p !== null);
      if (c.files.length === 0 && gone.length === 0) return parent;
      const tree = str(obj(await call('POST', '/git/trees', {
        base_tree: parent,
        tree: [...c.files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })), ...gone.map((path) => ({ path, mode: '100644', type: 'blob', sha: null }))],
      })).sha);
      const commit = str(obj(await call('POST', '/git/commits', { message: signed(c.message), tree, parents: [parent] })).sha);
      if (there) await call('PATCH', `/git/refs/heads/${pathIn(c.branch)}`, { sha: commit, force: false });
      else await call('POST', '/git/refs', { ref: `refs/heads/${c.branch}`, sha: commit });
      return commit;
    },
    async changes(branch) {
      const head = await headOf(branch);
      if (!head) return null;
      const files = arr(obj(await call('GET', `/compare/${pathIn(cfg.baseBranch)}...${head}`)).files).map(obj).filter((f) => f.status !== 'removed' && !str(f.filename).startsWith(PACK_FOLDER));
      return sortChanges(head, await Promise.all(files.map(async (f, n) => {
        const path = str(f.filename);
        const there = n < MAX_CHANGED_FILES ? obj(await at(path, head)) : {};
        // Over a megabyte GitHub sends no content: then nobody has read it.
        return { path, added: f.status === 'added', bytes: there.type === 'file' && str(there.content) ? Buffer.from(str(there.content), 'base64') : null };
      })));
    },
    async origin(branch) {
      const head = await headOf(branch);
      if (!head) return null;
      const c = obj(await call('GET', `/compare/${pathIn(cfg.baseBranch)}...${head}`));
      const commits = arr(c.commits).map(obj);
      // GitHub lists a limited number of commits: what it leaves out may be anybody's.
      return { from: str(obj(c.merge_base_commit).sha), ours: Number(c.total_commits ?? 0) === commits.length && commits.every((x) => isSigned(str(obj(x.commit).message))) };
    },
    async openPull(p) {
      const open = await openPullOf(p.branch);
      if (str(open.html_url)) return str(open.html_url);
      const ask = (draft: boolean, title: string): Promise<unknown> => call('POST', '/pulls', { title: title.slice(0, 200), head: p.branch, base: cfg.baseBranch, body: p.body, draft });
      // A private repository on GitHub's free plan takes no drafts: there the title says it.
      const made = await ask(p.draft, p.title).catch((e: unknown) => {
        if (p.draft && e instanceof UpstreamError && e.status === 422) return ask(false, `Draft: ${p.title}`);
        throw e;
      });
      return str(obj(made).html_url);
    },
    async merge(branch, head, message) {
      // Merged before, by us just before something broke, or by people: all of it is in the base branch.
      const behind = obj(await orNull(call('GET', `/compare/${pathIn(cfg.baseBranch)}...${head}`)));
      if (behind.ahead_by === 0) return;
      if ((await headOf(branch)) !== head) throw new UpstreamError('github', 'The branch changed after it was reviewed.', 409);
      const n = Number((await openPullOf(branch)).number);
      if (!n) throw new UpstreamError('github', 'The pull request was closed without a merge.', 405);
      await call('PUT', `/pulls/${n}/merge`, { merge_method: 'merge', commit_title: message.slice(0, 200), sha: head });
    },
    async build(commit) {
      const sha = commit ?? (await headOf(cfg.baseBranch));
      if (!sha) return null;
      // Vercel writes statuses, GitHub Actions check runs.
      const statuses = arr(obj(await orNull(call('GET', `/commits/${sha}/status?per_page=100`))).statuses).map(obj);
      // GitHub has no right to see check runs for a fine-grained token. It can have one for GitHub Actions.
      const checkRuns = await orClosed(call('GET', `/commits/${sha}/check-runs?per_page=100`));
      const actions = checkRuns ?? (await orClosed(call('GET', `/actions/runs?head_sha=${sha}&per_page=100`)));
      // Newest first: of a workflow that ran more than once, the last run counts.
      const newestRuns = arr(obj(actions).workflow_runs).map(obj).filter((w, n, all) => all.findIndex((x) => x.workflow_id === w.workflow_id) === n);
      const runs = checkRuns === null ? newestRuns : arr(obj(checkRuns).check_runs).map(obj);
      return buildFrom(sha, [
        ...statuses.flatMap((s) => checkOf(str(s.context), STATUS_IS[str(s.state)], str(s.target_url))),
        ...runs.flatMap((c) => checkOf(str(c.name), c.status === 'completed' ? ENDED_IS[str(c.conclusion)] : 'running', str(c.html_url))),
      ], actions === null);
    },
  };
}

export function createGitHubHome(cfg: GitHubAccount, fetchImpl: Fetch = fetch, waitMs = FIRST_COMMIT_WAIT_MS): CodeHome {
  const api = caller(cfg.token, fetchImpl);
  const open = (repo: string, baseBranch: string): CodeHost => createGitHubHost({ repo, token: cfg.token, baseBranch }, fetchImpl);

  /** 422 says the name is taken. By us, for this request, just before something broke? Then that is the one. */
  async function known(owner: string, r: NewRepository): Promise<Obj> {
    const there = obj(await orNull(api('GET', `/repos/${owner}/${r.name}`)));
    if (str(there.description).endsWith(`(${r.mark})`) && there.private === true) return there;
    throw nameTaken(r.name, `under ${owner} on GitHub`);
  }

  return {
    id: 'github',
    open,
    async make(r): Promise<MadeRepository> {
      const me = str(obj(await api('GET', '/user')).login);
      const owner = cfg.owner ?? me;
      const path = owner.toLowerCase() === me.toLowerCase() ? '/user/repos' : `/orgs/${owner}/repos`;
      const about = `${r.about.replace(/\s+/g, ' ').slice(0, 250)} (${r.mark})`;
      const made = obj(
        await api('POST', path, { name: r.name, description: about, private: true, auto_init: true }).catch((e: unknown) => {
          if (e instanceof UpstreamError && e.status === 422) return known(owner, r);
          throw e;
        }),
      );
      const repo = str(made.full_name);
      const baseBranch = str(made.default_branch) || 'main';
      if (!repo) throw new UpstreamError('github', 'GitHub made no repository and did not say why.');
      for (let n = 1; ; n += 1) {
        const ready = await open(repo, baseBranch).tree().then(() => true, (e: unknown) => {
          if (n < FIRST_COMMIT_TRIES && e instanceof UpstreamError && (e.status === 404 || e.status === 409)) return false;
          throw e;
        });
        if (ready) return { repo, url: str(made.html_url), baseBranch };
        await pause(waitMs);
      }
    },
  };
}
