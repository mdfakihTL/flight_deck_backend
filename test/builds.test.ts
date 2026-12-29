import { describe, expect, it } from 'vitest';
import { buildFrom, type BuildState } from '../src/delivery/builds.js';
import type { RequestRow } from '../src/delivery/deliveryRepo.js';
import { buildNow } from '../src/delivery/facts.js';
import { createGitHubHost } from '../src/delivery/githubHome.js';
import { gateText } from '../src/jira/texts.js';
import { LINK, vercel } from './buildKit.js';

/** What the repository's own checks say about a commit: Vercel's build, GitHub Actions. */

describe('the checks of one commit', () => {
  it('fail when one fails, run while one runs, and are nothing when there are none', () => {
    const state = (...all: BuildState[]) => buildFrom('c1', all.map(vercel))?.state;
    expect([state('passed', 'failed', 'running'), state('passed', 'running'), state('passed', 'passed'), state()]).toEqual(['failed', 'running', 'passed', undefined]);
  });

  it('count at the review only while they are about the commit that is reviewed', () => {
    const build = buildFrom('c1', [vercel('failed')]);
    const at = (stage: string, head: string) => buildNow({ stage, facts: { head, ...(build ? { build } : {}) } });
    expect([at('h4', 'c1')?.state, at('h4', 'c2'), at('test', 'c1')]).toEqual(['failed', null, null]);
  });
});

describe('GitHub', () => {
  const host = (answers: Record<string, unknown>) => {
    const seen: string[] = [];
    const fetchIt = async (url: string | URL | Request): Promise<Response> => {
      const path = String(url).replace('https://api.github.com/repos/tle/desk-flow', '');
      seen.push(path);
      const a = answers[path.split('?')[0] ?? ''];
      if (a === 'slow') return new Response('{"message":"API rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
      return typeof a === 'number' ? new Response('{}', { status: a }) : new Response(JSON.stringify(a ?? {}), { status: a ? 200 : 404 });
    };
    return { seen, host: createGitHubHost({ repo: 'tle/desk-flow', token: 't', baseBranch: 'main' }, fetchIt as typeof fetch) };
  };
  const run = (name: string, status: string, conclusion: string | null) => ({ workflow_id: name, name, status, conclusion, html_url: `https://github.com/tle/desk-flow/runs/${name}` });

  it('gives statuses and check runs as one list, without what says nothing about the code', async () => {
    const { host: h } = host({
      '/commits/c1/status': { statuses: [{ context: 'Vercel', state: 'failure', target_url: LINK }, { context: 'odd', state: 'success', target_url: 'javascript:alert(1)' }] },
      '/commits/c1/check-runs': { check_runs: [run('Vercel Preview Comments', 'completed', 'success'), run('tests', 'in_progress', null), run('types', 'completed', 'timed_out'), run('docs', 'completed', 'skipped')] },
    });
    expect(await h.build('c1')).toEqual({
      commit: 'c1', state: 'failed',
      checks: [vercel('failed'), { name: 'odd', state: 'passed' }, { name: 'tests', state: 'running', url: 'https://github.com/tle/desk-flow/runs/tests' }, { name: 'types', state: 'failed', url: 'https://github.com/tle/desk-flow/runs/types' }],
    });
  });

  it('looks at the base branch when no commit is named, and says nothing where nobody checks', async () => {
    const { host: h, seen } = host({ '/git/ref/heads/main': { object: { sha: 'c9' } }, '/commits/c9/status': { statuses: [] }, '/commits/c9/check-runs': { check_runs: [] } });
    expect(await h.build()).toBeNull();
    expect(seen.some((p) => p.startsWith('/commits/c9/status'))).toBe(true);
  });

  it('reads GitHub Actions the other way when the token may not see check runs', async () => {
    const { host: h, seen } = host({
      '/commits/c1/status': { statuses: [{ context: 'Vercel', state: 'success' }] }, '/commits/c1/check-runs': 403,
      '/actions/runs': { workflow_runs: [run('tests', 'completed', 'failure'), run('types', 'completed', 'success'), run('types', 'completed', 'cancelled')] },
    });
    expect(await h.build('c1')).toEqual({ commit: 'c1', state: 'failed', checks: [{ name: 'Vercel', state: 'passed' }, { name: 'tests', state: 'failed', url: 'https://github.com/tle/desk-flow/runs/tests' }, { name: 'types', state: 'passed', url: 'https://github.com/tle/desk-flow/runs/types' }] });
    expect(seen.some((p) => p.startsWith('/actions/runs?head_sha=c1'))).toBe(true);
  });

  it('says that GitHub Actions stayed closed, and never takes a refusal for “no checks”', async () => {
    const vercelOnly = { '/commits/c1/status': { statuses: [{ context: 'Vercel', state: 'success' }] }, '/commits/c1/check-runs': 403, '/actions/runs': 403 };
    expect(await host(vercelOnly).host.build('c1')).toEqual({ commit: 'c1', state: 'passed', checks: [{ name: 'Vercel', state: 'passed' }], unread: true });
    await expect(host({ '/commits/c1/status': 403, '/commits/c1/check-runs': 403 }).host.build('c1')).rejects.toThrow(/token/);
    // Without anything from Vercel nobody knows, which is not the same as nobody checking.
    expect(await host({ ...vercelOnly, '/commits/c1/status': { statuses: [] } }).host.build('c1')).toEqual({ commit: 'c1', state: 'unknown', checks: [], unread: true });
    // Too many requests is no answer either, also when GitHub says it with a 403.
    await expect(host({ ...vercelOnly, '/commits/c1/check-runs': 'slow' }).host.build('c1')).rejects.toMatchObject({ status: 429 });
  });
});

describe('the review item in Jira', () => {
  it('says that the change does not build, and what a yes takes', () => {
    const at = (state: BuildState): string =>
      gateText({ id: 'REQ-1', stage: 'h4', approvals: [], candidates: [], pull_url: null, facts: { head: 'c1', build: buildFrom('c1', [vercel(state)]) } } as unknown as RequestRow, 'H4', { of: () => undefined, files: [] }, [], null);
    expect(at('failed')).toMatch(/does not build \(Vercel\)[\s\S]*`\/approve` and the reason/);
    expect(at('passed')).not.toMatch(/build \(|reason/);
  });
});
