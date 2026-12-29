import { describe, expect, it } from 'vitest';
import { buildWords, known, seeBuild } from '../src/delivery/builds.js';
import { offered } from '../src/delivery/codeHost.js';
import { createGitHubHost } from '../src/delivery/githubHome.js';
import { createGitHubRuns, logAddress, runnerLines } from '../src/delivery/githubRuns.js';
import { staysClosed } from '../src/delivery/repoRules.js';
import { RUN_WORKFLOW, runBlobs, runFiles, TESTS_WORKFLOW, whyNoRun } from '../src/delivery/runFiles.js';
import { endOf, fixesFrom, markOf, problemsIn, RUN_STEPS, runFrom, STEP_TITLE, wrongWords } from '../src/delivery/runs.js';
import { fakeRepo } from './deliveryFakes.js';
import { giveRuns, problemLine, runOf } from './runKit.js';

const MINUTE = 60_000;

describe('the files that run a project', () => {
  const files = runFiles('develop');
  const textOf = (path: string): string => files.find((f) => f.path === path)?.content ?? '';

  it('are two workflows and the runner, for the project’s own base branch', () => {
    expect(files.map((f) => f.path)).toEqual([RUN_WORKFLOW, TESTS_WORKFLOW, '.github/flightdeck/run.mjs']);
    expect(textOf(RUN_WORKFLOW)).toContain("branches: ['develop', 'feature/**', 'fix/**']");
    expect(files.map((f) => f.content).join()).not.toMatch(/BASE_BRANCH|\r/);
  });

  it('name their steps as FlightDeck reads them, and start only commands the runner has', () => {
    const steps = [...textOf(RUN_WORKFLOW).matchAll(/- name: (.+)/g)].map((m) => m[1]);
    expect(steps).toEqual(['Give the project a user of its own', ...RUN_STEPS.map((s) => STEP_TITLE[s])]);
    const has = /const STEPS = \{ (.+) \};/.exec(textOf('.github/flightdeck/run.mjs'))?.[1] ?? '';
    for (const [, step] of `${textOf(RUN_WORKFLOW)}${textOf(TESTS_WORKFLOW)}`.matchAll(/run\.mjs"? (\w+)$/gm)) expect(has).toMatch(new RegExp(`\\b${step}\\b`));
  });

  it('get no rights, no secrets, and only actions that cannot change under them', () => {
    for (const path of [RUN_WORKFLOW, TESTS_WORKFLOW]) {
      const text = textOf(path);
      expect(text).toMatch(/permissions:\n {2}contents: read\n/);
      expect(text).not.toMatch(/secrets\.|pull_request_target|continue-on-error/);
      for (const [, at] of text.matchAll(/uses: \S+@(\S+)/g)) expect(at).toMatch(/^[0-9a-f]{40}$/);
      expect(text).toContain('persist-credentials: false');
    }
  });

  it('can be read back, so they are not written again each time', () => {
    for (const f of files) expect([f.path, staysClosed(f.path, f.content)]).toEqual([f.path, false]);
  });

  it('are known by the name git gives their text', () => {
    // git hash-object of an empty text is e69de29…; these are made the same way.
    expect([...runBlobs('develop').values()].every((sha) => /^[0-9a-f]{40}$/.test(sha))).toBe(true);
    expect(runBlobs('develop').get(RUN_WORKFLOW)).not.toBe(runBlobs('main').get(RUN_WORKFLOW));
    expect(runBlobs('develop').get(TESTS_WORKFLOW)).toBe(runBlobs('main').get(TESTS_WORKFLOW));
  });

  it.each([RUN_WORKFLOW, TESTS_WORKFLOW])('keep themselves and the hidden tests from the project, which runs as another user: %s', (path) => {
    const [before = '', after = ''] = textOf(path).split('run: node .github/flightdeck/run.mjs apart\n');
    // Nothing of the project runs before that, and after it the copy that the project cannot change.
    expect([...before.matchAll(/run\.mjs"? (\w+)$/gm)].map((m) => m[1])).toEqual(path === TESTS_WORKFLOW ? ['helpers'] : []);
    expect(after.match(/run: .*/g)?.every((l) => l.startsWith('run: node "$RUNNER_TEMP/run.mjs" '))).toBe(true);
    expect(after).toContain('install');
    const how = /const APART = `([\s\S]*?)`;/.exec(textOf('.github/flightdeck/run.mjs'))?.[1] ?? '';
    // Seen on GitHub: the call also lies in _diag/Worker_….log of the runner, open to everybody, and everybody may write where Node lies.
    expect(how).toMatch(/-exec chmod o-rwx \{\} \+\n/);
    expect(how).toMatch(/chmod -R go-w "\$RUNNER_TOOL_CACHE\/node"/);
    // Looked at before the user is named: a run that is not apart goes nowhere.
    expect(how.lastIndexOf('test -z')).toBeLessThan(how.indexOf('FD_USER=project'));
  });

  it('are not given to agents to read: they tell nothing about the project', () => {
    const own = runFiles('main').map((f) => f.path);
    expect(offered([...own, '.github/workflows/ci.yml', 'src/run.mjs'])).toEqual(['.github/workflows/ci.yml', 'src/run.mjs']);
  });

  it('say why a project cannot be run', () => {
    const repo = fakeRepo('tle/x');
    expect(whyNoRun(undefined, { repo: 'tle/x' }, [])).toMatch(/no repository/);
    expect(whyNoRun(repo, { repo: 'tle/x' }, ['package.json'])).toMatch(/not on GitHub/);
    giveRuns(repo);
    expect(whyNoRun(repo, null, ['package.json'])).toMatch(/own repository/);
    expect(whyNoRun(repo, { repo: 'tle/x' }, ['composer.json'])).toMatch(/package\.json/);
    expect(whyNoRun(repo, { repo: 'tle/x' }, ['package.json'])).toBeNull();
  });
});

describe('what came of a run', () => {
  const step = (s: (typeof RUN_STEPS)[number], conclusion: string) => ({ name: STEP_TITLE[s], conclusion });

  it('fails only by a step of ours, and passes only when all of them did', () => {
    const all = RUN_STEPS.map((s) => step(s, 'success'));
    const at = { done: true, job: '1', url: 'u' };
    expect(runFrom({ ...at, steps: all }).state).toBe('passed');
    expect(runFrom({ ...at, steps: [...all.slice(1), step('install', 'failure')] })).toMatchObject({ state: 'failed', failed: ['install'] });
    // Out of minutes, stopped by hand, no machine: that says nothing about the code.
    expect(runFrom({ ...at, steps: [] }).state).toBe('broken');
    expect(runFrom({ ...at, steps: [{ name: 'Set up job', conclusion: 'failure' }] }).state).toBe('broken');
    expect(runFrom({ ...at, steps: all.slice(0, 3) }).state).toBe('broken');
    expect(runFrom({ ...at, done: false, steps: all }).state).toBe('running');
  });

  it('is waited for, but not for ever', () => {
    expect(endOf(null, MINUTE)).toBeNull();
    expect(endOf(null, 5 * MINUTE)).toEqual({ ended: 'none' });
    expect(endOf(runOf('running'), 5 * MINUTE)).toBeNull();
    expect(endOf('unread', 5 * MINUTE)).toBeNull();
    expect(endOf(runOf('running'), 40 * MINUTE)).toEqual({ ended: 'late' });
    expect(endOf('closed', 0)).toEqual({ ended: 'closed' });
    expect(endOf(runOf('failed', ['types']), 0)).toMatchObject({ ended: 'failed', failed: ['types'], job: '7' });
  });

  it('is read from the runner’s own lines, never from what the project printed', () => {
    const log = [problemLine('types', 'src/a.ts(1,2): error TS1'), '2026-12-29T04:00:00.1Z | FD-PROBLEM {"step":"build","text":"made up"}', 'FD-PROBLEM {broken', 'FD-PROBLEM {"step":"other","text":"x"}'].join('\n');
    expect(problemsIn(log)).toEqual([{ step: 'types', text: 'src/a.ts(1,2): error TS1' }]);
  });

  it('is the same failure when only the times differ', () => {
    expect(markOf([{ step: 'tests', text: '✕ books a desk (12 ms)\nTime: 3.1 s' }])).toBe(markOf([{ step: 'tests', text: '✕ books a desk (9 ms)\nTime:  2 s' }]));
    expect(markOf([{ step: 'tests', text: '✕ a' }])).not.toBe(markOf([{ step: 'tests', text: '✕ b' }]));
  });

  it('cannot hold up the server, whatever somebody writes into a log', () => {
    const began = Date.now();
    expect(problemsIn(problemLine('tests', '1'.repeat(3_000_000)))).toEqual([]);
    const long = problemsIn(problemLine('tests', '1'.repeat(30_000)));
    expect(long[0]?.text).toHaveLength(6_000);
    markOf(long);
    expect(problemsIn(Array.from({ length: 50 }, () => problemLine('tests', 'again')).join('\n'))).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(1_500);
  });

  it('goes to the story that wrote the file, and otherwise to the last one', () => {
    const file = (path: string) => ({ action: 'new' as const, path, content: '' });
    const codes = [{ story_ref: 'S1', files: [file('src/s1/work.ts')] }, { story_ref: 'S2', files: [file('src/s2/work.ts')] }];
    const fixes = fixesFrom([{ step: 'types', text: 'src/s1/work.ts(3,1): error TS2322' }, { step: 'build', text: 'src/app/page.tsx has no root layout' }], codes);
    expect(fixes.map((f) => [f.ref, f.said])).toEqual([['S1', 'When the code was run, its types do not fit.'], ['S2', 'When the code was run, it does not build.']]);
    expect(fixes[0]?.text).toMatch(/error TS2322/);
    expect(fixes[0]?.said).not.toMatch(/work\.ts/);
    expect(fixesFrom([{ step: 'types', text: 'x' }], [])).toEqual([]);
    expect(fixesFrom([{ step: 'types', text: 'x'.repeat(9_000) }], codes)[0]?.text.length).toBeLessThan(6_000);
    expect(wrongWords(['types', 'tests'])).toBe('its types do not fit and its unit tests fail');
  });
});

describe('GitHub Actions', () => {
  type Answer = { status?: number; body?: unknown; to?: string };
  const github = (answers: Record<string, Answer>) => {
    const calls: { url: string; auth: string | null; body?: unknown }[] = [];
    const host = createGitHubHost({ repo: 'tle/x', token: 'T', baseBranch: 'main' }, async (input, init) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get('authorization'), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const a = answers[`${init?.method ?? 'GET'} ${url.replace('https://api.github.com/repos/tle/x', '')}`] ?? { status: 404, body: {} };
      const status = a.status ?? 200;
      return new Response(status === 204 ? null : typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {}), { status, headers: a.to ? { location: a.to } : {} });
    });
    if (!host.runs) throw new Error('GitHub can run things');
    return { runs: host.runs, host, calls };
  };
  const RUNS = 'GET /actions/runs?head_sha=c1&per_page=30';
  const JOB = 'GET /actions/jobs/7/logs';

  it('reads the newest run of FlightDeck’s own workflow, and of no other', async () => {
    const steps = RUN_STEPS.map((s) => ({ name: STEP_TITLE[s], conclusion: s === 'types' ? 'failure' : 'success' }));
    const { runs } = github({
      [RUNS]: { body: { workflow_runs: [{ id: 1, path: '.github/workflows/theirs.yml', status: 'completed' }, { id: 2, path: `${RUN_WORKFLOW}@refs/heads/x`, status: 'completed', html_url: 'https://github.com/r/2' }, { id: 3, path: RUN_WORKFLOW, status: 'completed' }] } },
      'GET /actions/runs/2/jobs?per_page=10': { body: { jobs: [{ id: 7, steps }] } },
    });
    expect(await runs.of('c1')).toMatchObject({ state: 'failed', failed: ['types'], job: '7', url: 'https://github.com/r/2' });
  });

  it('tells “not yet” from “may not look”', async () => {
    expect(await github({ [RUNS]: { body: { workflow_runs: [] } } }).runs.of('c1')).toBeNull();
    expect(await github({ [RUNS]: { status: 403 } }).runs.of('c1')).toBe('closed');
    await expect(github({ [RUNS]: { status: 502 } }).runs.of('c1')).rejects.toThrow();
  });

  it('follows a log only to where GitHub keeps logs, and leaves its token behind', async () => {
    const there = 'https://productionresults.blob.core.windows.net/log?sig=1';
    const good = github({ [JOB]: { status: 302, to: there }, [`GET ${there}`]: { body: '2026-12-29T04:00:00.1Z | FD-NOTE no\n2026-12-29T04:00:00.1Z FD-NOTE yes\nmore' } });
    expect(await good.runs.log('7')).toBe('2026-12-29T04:00:00.1Z FD-NOTE yes');
    expect(good.calls.map((c) => c.auth)).toEqual(['Bearer T', null]);
    const bad = github({ [JOB]: { status: 302, to: 'https://example.com/log' } });
    expect(await bad.runs.log('7')).toBeNull();
    expect(bad.calls).toHaveLength(1);
    expect(await github({}).runs.log('../../user')).toBeNull();
    for (const no of [null, 'nonsense', 'http://x.blob.core.windows.net/a', 'https://blob.core.windows.net.example.com/a']) expect(logAddress(no)).toBeNull();
  });

  it('starts the hidden tests on the base branch, finds that run by its mark, and says when it may not', async () => {
    const DISPATCH = 'POST /actions/workflows/flightdeck-tests.yml/dispatches';
    const t = { mark: 'm1', key: 'k', tests: 'packed' };
    const ok = github({
      [DISPATCH]: { status: 204 }, 'GET /actions/workflows/flightdeck-tests.yml/runs?event=workflow_dispatch&per_page=50': { body: { workflow_runs: [{ id: 1, display_title: 'FlightDeck tests m0' }, { id: 2, display_title: 'FlightDeck tests m1', status: 'in_progress' }] } },
      'GET /actions/runs/2/jobs?per_page=10': { body: { jobs: [{ id: 9, steps: [] }] } },
    });
    expect(await ok.runs.start(t)).toBe('started');
    expect(ok.calls[0]?.body).toEqual({ ref: 'main', inputs: t });
    expect(await ok.runs.started('m1')).toMatchObject({ state: 'running', job: '9' });
    expect(await github({ [DISPATCH]: { status: 403 } }).runs.start(t)).toBe('closed');
    expect(await github({ [DISPATCH]: { status: 404 } }).runs.start(t)).toBe('unknown');
    await expect(github({ [DISPATCH]: { status: 500 } }).runs.start(t)).rejects.toThrow();
  });

  it('is not asked whether a project builds by the run of the hidden tests', async () => {
    const run = (name: string, conclusion: string) => ({ name, status: 'completed', conclusion, html_url: 'https://github.com/r' });
    const { host } = github({ 'GET /commits/c1/status?per_page=100': { body: { statuses: [] } }, 'GET /commits/c1/check-runs?per_page=100': { body: { check_runs: [run('FlightDeck run', 'success'), run('FlightDeck tests', 'failure')] } } });
    expect(await host.build('c1')).toMatchObject({ state: 'passed', checks: [{ name: 'FlightDeck run' }] });
  });

  it('does not show FlightDeck’s own files as somebody’s change, but shows them once they were changed', async () => {
    const RUNNER = '.github/flightdeck/run.mjs';
    const at = (sha: string) => github({
      'GET /git/ref/heads/b': { body: { object: { sha: 'h' } } }, 'GET /compare/main...h': { body: { files: [{ filename: RUNNER, status: 'added', sha }] } },
      // A link to a copy reads the same: GitHub follows it.
      [`GET /contents/${RUNNER}?ref=h`]: { body: { type: 'file', content: Buffer.from(runFiles('main')[2]?.content ?? '').toString('base64') } },
    }).host.changes('b');
    expect((await at(runBlobs('main').get(RUNNER) ?? ''))?.files).toEqual([]);
    expect((await at('0'.repeat(40)))?.files.map((f) => f.path)).toEqual([RUNNER]);
  });

  it('knows whether a commit has its own files, unchanged and not as links', async () => {
    const tree = (change: (f: { path: string; sha: string; mode: string }) => object[]) => github({ 'GET /git/trees/c1?recursive=1': { body: { tree: [...runBlobs('main')].flatMap(([path, sha]) => change({ path, sha, mode: '100644' })) } } }).runs.own('c1');
    expect(await tree((f) => [f])).toBe('ours');
    expect(await tree((f) => (f.path === RUN_WORKFLOW ? [] : [f]))).toBe('missing');
    expect(await tree((f) => [{ ...f, sha: '1' }])).toBe('changed');
    expect(await tree((f) => [{ ...f, mode: '120000' }])).toBe('changed');
  });

  it('keeps only the runner’s lines of a log, however long it is', async () => {
    const chunks = ['\uFEFF2026-12-29T04:00:00Z FD-NOTE first\n', `${'x'.repeat(150_000)}`, `${'x'.repeat(150_000)} FD-NOTE inside\nFD-NO`, 'TE split\n', '| FD-NOTE printed\n', 'FD-NOTE last'];
    const body = new ReadableStream({ start: (c) => { chunks.forEach((x) => c.enqueue(new TextEncoder().encode(x))); c.close(); } });
    expect((await runnerLines(new Response(body))).split('\n').map((l) => l.replace(/^.*FD-NOTE /, ''))).toEqual(['first', 'split', 'last']);
  });

  it('asks a second time for a log that is not there yet', async () => {
    let asked = 0;
    const runs = createGitHubRuns({ repo: 'tle/x', token: 'T', baseBranch: 'main' }, async () => ({}), async (url) => {
      if (String(url).startsWith('https://api.')) return (asked += 1) === 1 ? new Response('{}', { status: 404 }) : new Response(null, { status: 302, headers: { location: 'https://a.blob.core.windows.net/x' } });
      return new Response('FD-NOTE there');
    }, 1);
    expect([await runs.log('7'), asked]).toEqual(['FD-NOTE there', 2]);
  });

  it('says that there is no log when GitHub’s storage does not answer, instead of stopping the request', async () => {
    const tries: string[] = [];
    const runs = (storage: () => Promise<Response>) => createGitHubRuns({ repo: 'tle/x', token: 'T', baseBranch: 'main' }, async () => ({}), async (url) => {
      if (String(url).startsWith('https://api.')) return new Response(null, { status: 302, headers: { location: 'https://a.blob.core.windows.net/x' } });
      tries.push(String(url));
      return storage();
    }, 1);
    expect(await runs(async () => { throw new TypeError('fetch failed'); }).log('7')).toBeNull();
    expect(await runs(async () => new Response('busy', { status: 503 })).log('7')).toBeNull();
    // The answer began and then nothing more came.
    expect(await runs(async () => new Response(new ReadableStream({ pull: (c) => c.error(new DOMException('slow', 'TimeoutError')) }))).log('7')).toBeNull();
    expect(tries).toHaveLength(6);
    let n = 0;
    expect(await runs(async () => ((n += 1) === 1 ? new Response('busy', { status: 503 }) : new Response('FD-NOTE there'))).log('7')).toBe('FD-NOTE there');
  });

  it('is not asked whether the main branch is live: that is for the project’s own host', async () => {
    const run = (name: string, conclusion: string) => ({ name, status: 'completed', conclusion, html_url: 'https://github.com/r' });
    const { host } = github({ 'GET /git/ref/heads/main': { body: { object: { sha: 'c1' } } }, 'GET /commits/c1/status?per_page=100': { body: { statuses: [{ context: 'Vercel', state: 'success' }] } }, 'GET /commits/c1/check-runs?per_page=100': { body: { check_runs: [run('FlightDeck run', 'failure')] } } });
    expect(await seeBuild(host)).toMatchObject({ state: 'passed', checks: [{ name: 'Vercel' }] });
    const reviewed = known(await seeBuild(host, 'c1'));
    expect(reviewed && buildWords(reviewed)).toBe('goes wrong when it is run (FlightDeck run)');
  });
});
