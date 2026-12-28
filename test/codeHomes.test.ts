import { beforeEach, describe, expect, it } from 'vitest';
import { createCodeCommitHome } from '../src/delivery/codeCommitHome.js';
import type { CodeHost } from '../src/delivery/codeHost.js';
import type { CodeFile } from '../src/delivery/coder.js';
import { copiedFrom } from '../src/delivery/copiedCode.js';
import { createGitHubHome, createGitHubHost } from '../src/delivery/githubHome.js';
import { homePicked, homeQuestion, isProjectName, projectLines, projectNamed, toProjectName } from '../src/delivery/projects.js';
import type { ProjectRow } from '../src/delivery/projectRepo.js';
import { isForPeople, isPackageList, isPrivate, packageListProblem, staysClosed } from '../src/delivery/repoRules.js';
import { fakeCodeCommit, type FakeCodeCommit } from './fakeCodeCommit.js';

const NEW = { name: 'visitor-log', about: 'Who came to the office', mark: 'FlightDeck REQ-1001' };
const file = (path: string, content: string, action: CodeFile['action'] = 'new'): CodeFile => ({ action, path, content });
const change = (from: string, files: CodeFile[]) => ({ branch: 'feature/REQ-1001-S1', from, message: 'feat(REQ-1001): S1 Sign in a visitor', files });
const PULL = { branch: 'feature/REQ-1001-S1', title: 'S1: Sign in a visitor (REQ-1001)', body: 'b', draft: true };
/** A commit, then its pull request. */
const propose = async (host: CodeHost, c: ReturnType<typeof change>, pull = PULL): Promise<string> => {
  await host.commit(c);
  return host.openPull(pull);
};

describe('in-house AWS as a home for code', () => {
  let cc: FakeCodeCommit;
  const home = () => createCodeCommitHome({ region: 'ap-south-1' }, cc.aws);
  beforeEach(() => {
    cc = fakeCodeCommit();
  });

  it('makes a repository with dev, uat and master, once', async () => {
    const made = await home().make(NEW);
    expect(made).toEqual({ repo: 'visitor-log', baseBranch: 'dev', url: 'https://ap-south-1.console.aws.amazon.com/codesuite/codecommit/repositories/visitor-log/browse?region=ap-south-1' });
    expect([...(cc.repos.get('visitor-log')?.branches.keys() ?? [])].sort()).toEqual(['dev', 'master', 'uat']);
    expect(cc.textAt('visitor-log', 'dev', 'README.md')).toContain('Who came to the office');
    // The server stopped before it could write that down: the same call finds the same repository.
    expect(await home().make(NEW)).toEqual(made);
    expect(cc.repos.size).toBe(1);
    // Anybody else's is left alone.
    await expect(home().make({ ...NEW, mark: 'FlightDeck REQ-1002' })).rejects.toThrow(/did not make it for this request/);
  });

  it('reads the code page by page, and never a key or a secret', async () => {
    await home().make(NEW);
    cc.commit('visitor-log', 'dev', 'by hand', { 'src/a.ts': 'export const a = 1;', '.env': 'A=b', 'logo.png': 'x', 'src/key.ts': 'const k = "AKIAABCDEFGHIJKLMNOP";' });
    const host = home().open('visitor-log', 'dev');
    const { commit, paths, taken } = await host.tree();
    expect(taken).toEqual(['README.md', 'src/a.ts', '.env', 'logo.png', 'src/key.ts']);
    expect(paths).toEqual(['README.md', 'src/a.ts', 'src/key.ts']);
    expect(await host.read('src/a.ts', commit)).toBe('export const a = 1;');
    for (const closed of ['.env', 'src/key.ts', 'gone.ts']) expect(await host.read(closed, commit)).toBeNull();
    await expect(home().open('visitor-log', 'nope').tree()).rejects.toThrow(/no branch “nope”/);
  });

  it('pushes to a branch of its own and opens one pull request into dev', async () => {
    await home().make(NEW);
    const host = home().open('visitor-log', 'dev');
    const { commit } = await host.tree();
    const url = await propose(host, change(commit, [file('src/a.ts', 'one')]));
    expect(url).toBe('https://ap-south-1.console.aws.amazon.com/codesuite/codecommit/repositories/visitor-log/pull-requests/1/details?region=ap-south-1');
    expect(cc.pulls.get('1')).toMatchObject({ target: 'dev', title: 'Draft: S1: Sign in a visitor (REQ-1001)' });
    expect(cc.textAt('visitor-log', 'feature/REQ-1001-S1', 'src/a.ts')).toBe('one');
    expect(cc.textAt('visitor-log', 'dev', 'src/a.ts')).toBeUndefined();
    // A next version, and the very same one again, go to the same pull request.
    for (const text of ['two', 'two']) expect(await propose(host, change(commit, [file('src/a.ts', text)]))).toBe(url);
    expect(cc.pulls.size).toBe(1);
    await expect(host.commit({ ...change(commit, [file('src/a.ts', 'x')]), branch: 'dev' })).rejects.toThrow(/never writes to the base branch/);
    await expect(propose(host, change(commit, [file('README.md', 'mine')]))).rejects.toThrow(/README\.md is in the repository already/);
    cc.commit('visitor-log', 'feature/REQ-1001-S1', 'fix(REQ-1001): the total', { 'src/a.ts': 'by a person' });
    await expect(propose(host, change(commit, [file('src/a.ts', 'three')]))).rejects.toThrow(/People have worked on the branch/);
  });

  it('knows where a branch began, and whether anybody else worked on it', async () => {
    await home().make(NEW);
    const host = home().open('visitor-log', 'dev');
    const { commit } = await host.tree();
    expect(await host.origin('feature/REQ-1001-S1')).toBeNull();
    for (const text of ['one', 'two']) await host.commit(change(commit, [file('src/a.ts', text)]));
    cc.commit('visitor-log', 'dev', 'merged by others', { 'src/b.ts': 'b' });
    expect(await host.origin('feature/REQ-1001-S1')).toEqual({ from: commit, ours: true });
    cc.commit('visitor-log', 'feature/REQ-1001-S1', 'fix(REQ-1001): the total', { 'src/a.ts': 'by a person' });
    // FlightDeck takes the spec pack away on top of it: their commit is still there.
    await host.commit({ ...change(commit, []), remove: ['README.md'] });
    expect(await host.origin('feature/REQ-1001-S1')).toEqual({ from: commit, ours: false });
  });

  it('keeps to what AWS takes for a pull request', async () => {
    await home().make(NEW);
    const host = home().open('visitor-log', 'dev');
    const { commit } = await host.tree();
    const body = 'what it does. '.repeat(200);
    await propose(host, change(commit, [file('src/a.ts', 'one')]), { ...PULL, title: 'S1: '.padEnd(180, 'x'), body });
    expect(cc.pulls.get('1')?.title).toHaveLength(100);
    expect(cc.pulls.get('1')?.description).toMatch(/The rest is in FlightDeck\.\]$/);
  });

  it('takes the spec pack away, reads what was pushed by hand, and merges into dev', async () => {
    await home().make(NEW);
    const host = home().open('visitor-log', 'dev');
    const { commit } = await host.tree();
    await host.commit({ ...change(commit, [file('.pipeline/prd.md', 'x')]), message: 'chore(REQ-1001): spec pack' });
    cc.commit('visitor-log', 'feature/REQ-1001-S1', 'mine', { 'src/a.ts': 'by hand' });
    const seen = await host.changes('feature/REQ-1001-S1');
    expect(seen).toMatchObject({ files: [{ action: 'new', path: 'src/a.ts', content: 'by hand' }], unread: [] });
    await expect(host.commit({ ...change(commit, []), onto: 'older', remove: ['.pipeline/prd.md'] })).rejects.toThrow(/while it was being read/);
    const head = await host.commit({ ...change(commit, []), onto: seen?.head ?? '', remove: ['.pipeline/prd.md', '.pipeline/none.md'] });
    expect(cc.textAt('visitor-log', 'feature/REQ-1001-S1', '.pipeline/prd.md')).toBeUndefined();
    await host.openPull({ ...PULL, draft: false });
    await expect(host.merge('feature/REQ-1001-S1', seen?.head ?? '', 'REQ-1001')).rejects.toMatchObject({ status: 409 });
    await host.merge('feature/REQ-1001-S1', head, 'REQ-1001');
    expect(cc.textAt('visitor-log', 'dev', 'src/a.ts')).toBe('by hand');
    
  });

  it('goes on after a push that broke halfway, also when dev has moved since', async () => {
    await home().make(NEW);
    const host = home().open('visitor-log', 'dev');
    const { commit } = await host.tree();
    cc.break('ThrottlingException', 'CreateCommitCommand');
    await expect(propose(host, change(commit, [file('src/a.ts', 'one')]))).rejects.toThrow(/Throttling/);
    cc.break(null);
    cc.commit('visitor-log', 'dev', 'somebody else', { 'src/b.ts': 'b' });
    const later = (await host.tree()).commit;
    expect(later).not.toBe(commit);
    expect(await propose(host, change(later, [file('src/a.ts', 'one')]))).toMatch(/pull-requests\/1\//);
    expect(cc.textAt('visitor-log', 'feature/REQ-1001-S1', 'src/a.ts')).toBe('one');
  });

  it.each([
    ['UnrecognizedClientException', /AWS refused FlightDeck’s login/], ['CredentialsProviderError', /AWS refused FlightDeck’s login/], ['AccessDeniedException', /may not do this in CodeCommit/],
    ['RepositoryDoesNotExistException', /no such repository/], ['TimeoutError', /could not be reached/], ['InternalServerErrorException', /answered with an error \(InternalServerError\)/],
  ])('says in plain words what went wrong: %s', async (name, words) => {
    cc.break(name);
    await expect(home().open('visitor-log', 'dev').tree()).rejects.toThrow(words);
    await expect(home().make(NEW)).rejects.toThrow(words);
  });
});

describe('GitHub as a home for new code', () => {
  type Call = { method: string; path: string; body: Record<string, unknown> | null };
  const github = (over: Record<string, unknown> = {}, owner?: string) => {
    const calls: Call[] = [];
    const answers: Record<string, unknown> = {
      'GET /user': { login: 'tle-bot' },
      'POST /user/repos': { full_name: 'tle-bot/visitor-log', html_url: 'https://github.com/tle-bot/visitor-log', default_branch: 'main' },
      'GET /repos/tle-bot/visitor-log/git/ref/heads/main': { object: { sha: 'c1' } },
      'GET /repos/tle-bot/visitor-log/git/trees/c1?recursive=1': { tree: [{ type: 'blob', path: 'README.md' }] },
      ...over,
    };
    const home = createGitHubHome({ token: 'tok', ...(owner ? { owner } : {}) }, async (url, init) => {
      const path = String(url).replace('https://api.github.com', '');
      const method = init?.method ?? 'GET';
      calls.push({ method, path, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
      const a = answers[`${method} ${path}`];
      const now = Array.isArray(a) && a[0] instanceof Response ? (a.length > 1 ? a.shift() : a[0]) : a;
      return now === undefined ? new Response('{}', { status: 404 }) : now instanceof Response ? now.clone() : Response.json(now);
    }, 1);
    return { home, calls };
  };

  it('makes a private repository under the token’s own account', async () => {
    const { home, calls } = github();
    expect(await home.make(NEW)).toEqual({ repo: 'tle-bot/visitor-log', url: 'https://github.com/tle-bot/visitor-log', baseBranch: 'main' });
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'visitor-log', description: 'Who came to the office (FlightDeck REQ-1001)', private: true, auto_init: true });
  });

  it('or under an organisation, and waits for the first commit', async () => {
    const { home } = github({
      'POST /orgs/tle/repos': { full_name: 'tle/visitor-log', html_url: 'u', default_branch: 'main' },
      'GET /repos/tle/visitor-log/git/ref/heads/main': [new Response('{}', { status: 409 }), new Response('{}', { status: 404 }), Response.json({ object: { sha: 'c1' } })],
      'GET /repos/tle/visitor-log/git/trees/c1?recursive=1': { tree: [] },
    }, 'tle');
    expect((await home.make(NEW)).repo).toBe('tle/visitor-log');
  });

  it('knows its own again after a crash, and takes nobody else’s', async () => {
    const taken = { 'POST /user/repos': new Response('{"message":"name already exists"}', { status: 422 }) };
    const there = (description: string, isPrivate = true) => ({ ...taken, 'GET /repos/tle-bot/visitor-log': { full_name: 'tle-bot/visitor-log', html_url: 'u', default_branch: 'main', description, private: isPrivate } });
    expect((await github(there('Who came (FlightDeck REQ-1001)')).home.make(NEW)).repo).toBe('tle-bot/visitor-log');
    await expect(github(there('My own thing')).home.make(NEW)).rejects.toThrow(/Give the new one another name/);
    await expect(github(there('Who came (FlightDeck REQ-1001)', false)).home.make(NEW)).rejects.toThrow(/another name/);
    await expect(github({ 'POST /user/repos': new Response('{}', { status: 403 }) }).home.make(NEW)).rejects.toThrow(/administration to make repositories/);
  });
});

describe('a proposal on GitHub', () => {
  const base = {
    'GET /repos/tle/x/git/ref/heads/main': { object: { sha: 'c1' } },
    'GET /repos/tle/x/git/trees/c1?recursive=1': { tree: [{ type: 'blob', mode: '100644', path: 'src/a.ts' }, { type: 'blob', mode: '120000', path: 'notes.txt' }] },
    'POST /repos/tle/x/git/trees': { sha: 't' }, 'POST /repos/tle/x/git/commits': { sha: 'c2' }, 'POST /repos/tle/x/git/refs': {},
    'GET /repos/tle/x/pulls?state=open&head=tle%3Afeature%2FREQ-1001-S1': [],
  };
  it('is a draft, or says so in its title where the plan has no drafts', async () => {
    const pulls: Record<string, unknown>[] = [];
    const hostWith = (drafts: boolean) => createGitHubHost({ repo: 'tle/x', token: 't', baseBranch: 'main' }, async (url, init) => {
      const key = `${init?.method ?? 'GET'} ${String(url).replace('https://api.github.com', '')}`;
      if (key === 'POST /repos/tle/x/pulls') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        pulls.push(body);
        return body.draft && !drafts ? Response.json({ message: 'Validation Failed' }, { status: 422 }) : Response.json({ html_url: 'https://github.com/tle/x/pull/1' });
      }
      const a = (base as Record<string, unknown>)[key];
      return a === undefined ? new Response('{}', { status: 404 }) : Response.json(a);
    });
    for (const drafts of [true, false]) expect(await propose(hostWith(drafts), change('c1', [file('src/b.ts', 'b')]))).toBe('https://github.com/tle/x/pull/1');
    expect(pulls.map((p) => [p.draft, String(p.title).slice(0, 9)])).toEqual([[true, 'S1: Sign '], [true, 'S1: Sign '], [false, 'Draft: S1']]);
    // A link could lead to a file that stays closed: its name is taken, and that is all.
    expect(await hostWith(true).tree()).toEqual({ commit: 'c1', taken: ['src/a.ts', 'notes.txt'], paths: ['src/a.ts'] });
  });
});

describe('a new project’s name and home', () => {
  it('gets a name every home accepts', () => {
    expect(toProjectName('Visitor Log (Pune)')).toBe('visitor-log-pune');
    expect(toProjectName('', '2026 fées')).toBe('fe-es');
    expect(toProjectName('', '☃')).toBe('new-project');
    expect(toProjectName('', 'An app for the front desk')).toBe('an-app-for-the-front-desk');
    for (const bad of ['Visitor', '1a', 'a', 'a b', 'a-', '../x']) expect(isProjectName(bad)).toBe(false);
  });

  it('is asked with both homes, and says which one is not connected', () => {
    const q = homeQuestion('visitor-log', { github: true, aws: false });
    expect(q).toMatchObject({ toRole: 'tech_lead', from: 'devops', options: ['GitHub', 'In-house AWS (CodeCommit)'] });
    expect(q.why).toMatch(/In-house AWS \(CodeCommit\):[^.]*\.[^.]*\. Not connected to FlightDeck yet/);
    expect(homePicked('GitHub')).toBe('github');
    expect(homePicked('Somewhere else')).toBeNull();
  });

  const row = (over: Partial<ProjectRow>): ProjectRow => ({ id: '1', name: 'visitor-log', about: 'Who came', home: 'aws', runs_on: null, repo: 'visitor-log', url: 'u', base_branch: 'dev', tag: 'abc', first_request: 'REQ-1001', chosen_by: 'Asha', made_by: 'Farah', made_at: new Date('2026-12-23'), in_graph: false, graph_seen_at: null, created_at: new Date('2026-12-23'), ...over });
  it('is known again by name', () => {
    expect(projectNamed({ projects: [{ name: 'Visitor log' }] }, [row({})])?.id).toBe('1');
    expect(projectNamed({ projects: [{ name: 'alumni' }] }, [row({})])).toBeNull();
    // A name that says nothing names nothing.
    expect(projectNamed({ projects: [{ name: '☃' }] }, [row({ name: 'new-project' })])).toBeNull();
  });
  it('tells every agent where the code is, and a requester’s agent only what the requester may know', () => {
    const own = row({});
    const other = row({ id: '2', name: 'fee-desk', about: 'Secret plans' });
    const text = projectLines(own, [{ kind: 'pushed', text: 'S1 pushed', request_id: 'REQ-1001', at: new Date('2026-12-23') }], [own, other], true);
    expect(text).toMatch(/private repository visitor-log, work starts from the branch dev/);
    expect(text).toMatch(/23 Dec 2026, REQ-1001: S1 pushed/);
    expect(text).toMatch(/Project memory does not know this project yet/);
    expect(text).toContain('Secret plans');
    const asker = (id: string) => projectLines(own, [{ kind: 'pushed', text: 'S1 pushed', request_id: 'REQ-1001', at: new Date('2026-12-23') }], [own, other], false, id);
    for (const id of ['REQ-1001', 'REQ-1002']) expect(asker(id)).not.toMatch(/S1 pushed|private repository visitor-log|Secret plans/);
    expect(asker('REQ-1001')).toContain('Who came');
    expect(asker('REQ-1002')).not.toContain('Who came');
    expect(asker('REQ-1002')).toMatch(/“visitor-log”, on In-house AWS[\s\S]*- fee-desk/);
    expect(projectLines(row({ repo: null, made_at: null }), [], [], true)).toMatch(/not made yet[\s\S]*nothing of it exists yet/);
  });

  it('may bring its first package list, without scripts that run by themselves', () => {
    expect([isPackageList('package.json'), isPackageList('api/composer.json'), isPackageList('package-lock.json')]).toEqual([true, true, false]);
    expect(packageListProblem(JSON.stringify({ name: 'x', scripts: { test: 'vitest', 'test:unit': 'vitest run' }, dependencies: { fastify: '^5.1.0', zod: '3.24.2' }, require: { php: '^8.2', 'laravel/framework': '^11.0 || ^12.0' } }))).toBeNull();
    for (const hook of ['postinstall', 'prepare', 'postprepare', 'post-install-cmd', 'post-autoload-dump', 'pretest', 'post\\u0069nstall']) expect(packageListProblem(`{"scripts": {"${hook}": "node x"}}`), hook).toMatch(/leave out the scripts/);
    for (const v of ['git+https://a.example/b.git', 'file:../x', 'https://a.example/x.tgz', 'someone/repo', 'latest', '1'.padEnd(200, ' ')]) expect(packageListProblem(JSON.stringify({ dependencies: { a: v } })), v).toMatch(/plain version number/);
    expect([packageListProblem('{'), packageListProblem('{"repositories": []}'), packageListProblem('{"config": {"allow-plugins": {}}}')]).toEqual([expect.stringMatching(/not valid JSON/), expect.stringMatching(/leave out repositories/), expect.stringMatching(/config\.allow-plugins/)]);
  });
  it('leaves to people what runs by itself, and keeps closed what holds secrets', () => {
    for (const p of ['binding.gyp', '.yarnrc.yml', '.pnpmfile.cjs', '.vscode/tasks.json', 'api/.devcontainer/devcontainer.json', 'render.yaml', 'vercel.json', 'netlify.toml', 'setup.py', '.pre-commit-config.yaml', '.claude/settings.json', '.github/workflows/a.yml']) expect(isForPeople(p), p).toBe(true);
    for (const p of ['src/app.ts', 'src/env.ts', 'src/secrets.ts', 'docs/setup.md', 'app/Http/Kernel.php', '.env.example']) expect(isForPeople(p), p).toBe(false);
    for (const p of ['.env', '.envrc', 'config/prod.env', 'app.env.local', '.git-credentials', 'secrets.yaml', 'appsettings.json', 'application-prod.properties', 'wp-config.php']) expect(isPrivate(p), p).toBe(true);
    expect([staysClosed('src/db.ts', 'const o = { password: "hunter2hunter2" }'), staysClosed('test/db.test.ts', 'const o = { password: "hunter2hunter2" }'), staysClosed('src/a.ts', 'const a = 1')]).toEqual([true, false, false]);
  });
  it('says in words what code does, and never carries a piece of it into a document', () => {
    const code = "import { db } from './db.js';\nimport { log } from './log.js';\nexport async function total(id: string) {\n  const rows = await db.query('SELECT 1', [id]);\n  return rows.reduce((n, r) => n + r.amount, 0);\n}\n";
    const read = [{ path: 'src/total.ts', content: code }];
    expect(copiedFrom(`The code:\n\`\`\`ts\n${code}\`\`\``, read)).toBe('src/total.ts');
    expect(copiedFrom(JSON.stringify({ text: code }), read)).toBe('src/total.ts');
    expect(copiedFrom('It adds up with rows.reduce((n, r) => n + r.amount, 0); in total(id).', read)).toBeNull();
    expect(copiedFrom(code, [])).toBeNull();
  });
});
