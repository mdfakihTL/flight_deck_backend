import { afterEach, describe, expect, it } from 'vitest';
import type { PackageFacts, PackageIndex } from '../src/delivery/npm.js';
import { gateText } from '../src/jira/texts.js';
import type { RequestRow } from '../src/delivery/deliveryRepo.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { brd, codeReply, fakeChat, fakeHome, fakeRepo, research, sorted, type FakeRepo } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** The packages agents name: the reviewer sees them at H4, and the approval puts them into package.json. */

let k: Kit;
afterEach(() => k?.app.close());

const facts = (version: string, more: Partial<PackageFacts> = {}): PackageFacts => ({ version, peers: {}, types: true, deprecated: false, runsAtInstall: false, weekly: 1_000_000, ...more });
const shop: Readonly<Record<string, PackageFacts>> = { react: facts('19.3.1'), zod: facts('4.6.7'), express: facts('5.1.0', { types: false }), '@types/express': facts('5.0.6'), fastapi: facts('0.0.8', { weekly: 90 }), pg: facts('8.11.5'), typescript: facts('5.9.3') };
const packages: PackageIndex = { look: async (name, version) => { const f = shop[name]; return f ? { ...f, version: version ?? f.version } : null; } };
const START = `${JSON.stringify({ name: 'desk-flow', dependencies: { pg: '8.11.5' } }, null, 2)}\n`;
const newApp = {
  research: { ...research, new_project: true, new_project_name: 'desk-flow', projects: [{ name: 'desk-flow', why: 'New' }] },
  brd: brd({ kind: 'change', fence: { new_table: true, new_column: false, new_repository: true, new_project: true, why: 'It is a new application.' } }),
};
const refOf = (p: string): string => (/^(S\d+): /m.exec(p)?.[1] ?? 'S1').toLowerCase();
/** S1 names a package; S2 only imports one. */
const code = (names: readonly string[], imported = '') => (p: string): string =>
  refOf(p) === 's1' ? codeReply(p).replace('"packages":[]', `"packages":${JSON.stringify(names.map((name) => ({ name, why: `For ${name}` })))}`) : codeReply(p).replace('export function', `${imported}\nexport function`);

/** One request about a new project whose repository holds `files`, approved up to H3. */
const start = async (files: Record<string, string>, index: PackageIndex = packages): Promise<{ repo: FakeRepo; id: string }> => {
  const home = fakeHome();
  const repo = fakeRepo('tle/desk-flow', { 'README.md': '# x\n', ...files });
  home.repos.set('tle/desk-flow', repo);
  k = await floorKit({ codeHomes: { github: home }, packages: index }, fakeChat({ ...newApp, sort: { ...sorted, needs: ['Book a desk'] } }));
  const { id } = await k.to('h2');
  await k.gate('rohan', id, 'Approve');
  await k.gate('farah', id, 'Approve');
  for (const text of ['GitHub', 'Vercel']) await k.ok('farah', id, 'answer', { text, askedAt: (await k.see('rohan', id)).question?.askedAt ?? 0 });
  return { repo, id };
};
const build = async (id: string) => {
  await k.ok('kabir', id, 'build');
  return k.ok('kabir', id, 'confirm');
};
const listOf = (repo: FakeRepo, branch?: string): Record<string, Record<string, string>> => JSON.parse((branch ? repo.branches.get(branch) : repo.files)?.get('package.json') ?? '{}') as Record<string, Record<string, string>>;

describe('the packages of a change', () => {
  it('are shown at H4 with their versions, and approving adds them', async () => {
    const { repo, id } = await start({ 'package.json': START, 'tsconfig.json': '{}\n' });
    k.chat.set('code', code(['react', 'pg'], "import express from 'express';"));
    let r = await build(id);
    expect(r.stepId).toBe('h4');
    expect(r.live.packages).toEqual([
      { name: 'express', version: '5.1.0', why: 'Used in src/s2/work.ts' }, { name: 'react', version: '19.3.1', why: 'For react' }, { name: '@types/express', version: '5.0.6', why: 'Types for express, which brings none of its own' },
    ]);
    expect(r.live.serious).toEqual([]);
    // Until the approval the project stays as it is.
    expect(repo.files.get('package.json')).toBe(START);
    expect(listOf(repo, r.branch).dependencies).toEqual({ express: '5.1.0', pg: '8.11.5', react: '19.3.1' });
    expect(r.messages.some((m) => /3 new packages: express 5\.1\.0, react 19\.3\.1, @types\/express 5\.0\.6/.test(m.text))).toBe(true);
    // The agent is told that somebody else keeps the list, and sees what is on it.
    expect(k.chat.asked('code')[0]).toMatch(/newest version[\s\S]*"pg": "8\.11\.5"/);
    r = await k.gate('farah', id, 'Approve and merge');
    expect(r.stepId).toBe('h5');
    expect(r.live.packages).toEqual([]);
    expect(listOf(repo)).toEqual({ name: 'desk-flow', dependencies: { express: '5.1.0', pg: '8.11.5', react: '19.3.1' }, devDependencies: { '@types/express': '5.0.6' } });
  });

  it('go again when the next round does not need them', async () => {
    const { repo, id } = await start({ 'package.json': START });
    k.chat.set('code', code([], "import { z } from 'zod';"));
    let r = await build(id);
    expect(r.live.packages.map((p) => p.name)).toEqual(['zod']);
    k.chat.set('code', (p: string) => codeReply(p));
    r = await k.gate('farah', id, 'Request changes', 'Do it without a package');
    expect(r).toMatchObject({ stepId: 'h4', live: { packages: [] } });
    expect(repo.branches.get(r.branch ?? '')?.get('package.json')).toBe(START);
  });

  it('that npm does not know need a reason, and are not added', async () => {
    const { repo, id } = await start({ 'package.json': START });
    k.chat.set('code', code(['made-up-thing']));
    const r = await build(id);
    expect(r.live.serious).toEqual([{ severity: 'high', file: 'package.json', problem: expect.stringContaining('npm does not know “made-up-thing”') }]);
    expect(repo.branches.get(r.branch ?? '')?.get('package.json')).toBe(START);
    const no = await k.tryGate('farah', id, 'Approve and merge');
    expect([no.status, JSON.stringify(no.body)]).toEqual([400, expect.stringMatching(/1 serious finding[^s]/)]);
  });

  it('come from earlier work too, when nobody ever added them', async () => {
    const { repo, id } = await start({ 'package.json': START, 'src/old.ts': 'export const old = 1;\n' });
    // An earlier request of this project was merged before FlightDeck looked after the list.
    await k.db.query("INSERT INTO delivery_requests (id, title, source_text, origin, project_id, stage, merged, asked_by_name) SELECT 'REQ-900', 'Old', 'Old', 'flightdeck', project_id, 'closed', TRUE, 'Asha' FROM delivery_requests WHERE id = $1", [id]);
    await k.db.query("INSERT INTO delivery_stories (request_id, ref, title, detail, status) VALUES ('REQ-900', 'S1', 'Old', '{}'::jsonb, 'done')");
    await k.db.query(`INSERT INTO delivery_code (request_id, story_ref, version, status, files, packages, asked_by_name) VALUES ('REQ-900', 'S1', 1, 'checked', $1::jsonb, $2::jsonb, 'x')`, [
      JSON.stringify([{ action: 'new', path: 'src/old.ts', content: "import { z } from 'zod';\nimport express from 'express';\n" }, { action: 'new', path: 'src/gone.ts', content: "import x from 'left-behind';\n" }]), JSON.stringify([{ name: 'react', why: 'Screens, and nobody uses it any more' }]),
    ]);
    const r = await build(id);
    expect(r.live.packages.map((p) => p.name)).toEqual(['express', 'zod', '@types/express']);
    await k.gate('farah', id, 'Approve and merge');
    expect(listOf(repo).dependencies).toEqual({ express: '5.1.0', pg: '8.11.5', zod: '4.6.7' });
  });

  it('are still listed, with their warnings, when somebody pushes after the review', async () => {
    const { repo, id } = await start({ 'package.json': START });
    k.chat.set('code', code([], "import { z } from 'zod';"));
    let r = await build(id);
    const branch = r.branch ?? '';
    // A person adds a package by hand: the approval is for what was reviewed, so it is reviewed again.
    const mine = JSON.parse(repo.branches.get(branch)?.get('package.json') ?? '{}') as { dependencies: Record<string, string> };
    repo.branches.get(branch)?.set('package.json', `${JSON.stringify({ ...mine, dependencies: { ...mine.dependencies, fastapi: '0.0.8' } }, null, 2)}\n`);
    r = await k.gate('farah', id, 'Approve and merge');
    expect(r.stepId).toBe('h4');
    expect(r.live.packages).toEqual([{ name: 'zod', version: '4.6.7', why: 'Used in src/s2/work.ts' }, { name: 'fastapi', version: '0.0.8', why: 'It is on the list of this change', warning: expect.stringContaining('hardly used') }]);
    expect(r.live.serious).toHaveLength(1);
    // Sent back, their list stays, and it does not turn into code of a story.
    r = await k.gate('farah', id, 'Request changes', 'One function is enough');
    expect(r.live.packages.map((p) => p.name)).toEqual(['zod', 'fastapi']);
    const { rows } = await k.db.query<{ files: { path: string }[] }>('SELECT files FROM delivery_code WHERE request_id = $1', [id]);
    expect(rows.flatMap((c) => c.files).map((f) => f.path)).not.toContain('package.json');
    await k.gate('farah', id, 'Approve and merge', 'We made fastapi ourselves, it is fine.');
    expect(listOf(repo).dependencies).toEqual({ fastapi: '0.0.8', pg: '8.11.5', zod: '4.6.7' });
  });

  it('that a new project starts with are listed too', async () => {
    const { repo, id } = await start({});
    k.chat.set('code', (p: string) => (refOf(p) === 's1' ? `${codeReply(p)}\n=== FILE new package.json ===\n${START}=== END FILE ===` : codeReply(p).replace('export function', "import { z } from 'zod';\nexport function")));
    const r = await build(id);
    expect(r.live.packages.map((p) => `${p.name} ${p.version}`)).toEqual(['pg 8.11.5', 'zod 4.6.7']);
    await k.gate('farah', id, 'Approve and merge');
    expect(listOf(repo).dependencies).toEqual({ pg: '8.11.5', zod: '4.6.7' });
  });

  it('are for a person where the versions are locked', async () => {
    const { repo, id } = await start({ 'package.json': START, 'package-lock.json': '{}\n' });
    k.chat.set('code', code(['react']));
    const r = await build(id);
    expect(r.live.packages).toEqual([{ name: 'react', version: null, why: 'For react', warning: expect.stringContaining('npm install react@19.3.1') }]);
    expect(r.live.serious).toHaveLength(1);
    expect(repo.branches.get(r.branch ?? '')?.get('package.json')).toBe(START);
  });

  it('that a person added to a locked project stay on the list when the work is sent back', async () => {
    const { repo, id } = await start({ 'package.json': START, 'package-lock.json': '{}\n' });
    k.chat.set('code', code([], "import { z } from 'zod';"));
    let r = await build(id);
    repo.branches.get(r.branch ?? '')?.set('package.json', `${JSON.stringify({ name: 'desk-flow', dependencies: { fastapi: '0.0.8', pg: '8.11.5', zod: '4.6.7' } }, null, 2)}\n`);
    r = await k.gate('farah', id, 'Approve and merge', 'I added what was missing.');
    expect(r.stepId).toBe('h4');
    r = await k.gate('farah', id, 'Request changes', 'One function is enough');
    expect(r.live.packages.map((p) => `${p.name} ${p.version} ${p.warning ? 'warning' : 'fine'}`)).toEqual(['fastapi 0.0.8 warning', 'zod 4.6.7 fine']);
  });

  it('of an app in a folder of its own, and imports of the project’s own files, are left alone', async () => {
    const { repo, id } = await start({ 'package.json': START, 'tsconfig.app.json': '{"compilerOptions": {"paths": {"express": ["./src/x.ts"]}}}\n', 'ui/package.json': '{\n  "name": "@acme/ui"\n}\n' });
    k.chat.set('code', (p: string) => (refOf(p) === 's1' ? `${codeReply(p)}\n=== FILE new ui/App.ts ===\nimport react from 'react';\n=== END FILE ===` : codeReply(p).replace('export function', "import e from 'express';\nimport { b } from '@acme/ui/b';\nimport { z } from 'zod';\nexport function")));
    const r = await build(id);
    expect(r.live.packages.map((p) => p.name)).toEqual(['zod']);
    expect(listOf(repo, r.branch).dependencies).toEqual({ pg: '8.11.5', zod: '4.6.7' });
  });

  it('of another language are never looked up at npm, and the reviewer sees what was left out', async () => {
    const { repo, id } = await start({ 'package.json': START, 'requirements.txt': 'x\n' });
    k.chat.set('code', code(['fastapi'], "import { z } from 'zod';"));
    const r = await build(id);
    expect(r.live.packages.map((p) => `${p.name} ${p.version}: ${p.why}`)).toEqual(['zod 4.6.7: Used in src/s2/work.ts', expect.stringMatching(/^fastapi null: For fastapi\. No TypeScript or JavaScript file imports it/)]);
    expect(r.live.serious).toEqual([]);
    expect(listOf(repo, r.branch).dependencies).toEqual({ pg: '8.11.5', zod: '4.6.7' });
  });

  it('stay a list in the pull request where there is no package.json, and in a repository of the team', async () => {
    const { id } = await start({});
    k.chat.set('code', code(['react']));
    expect((await build(id)).live.packages).toEqual([]);
    await k.app.close();
    const host = fakeRepo('tle/fees-api');
    k = await floorKit({ codeHost: host, packages }, fakeChat({ code: code(['react']) }));
    const r = await k.to('h4');
    expect(r.live.packages).toEqual([]);
    expect(host.branches.get(r.branch ?? '')?.get('package.json')).toBe('{"name":"fees"}\n');
  });

  it('wait, with the reason, while npm does not answer', async () => {
    const { id } = await start({ 'package.json': START }, { look: async () => { throw new UpstreamError('npm', 'npm did not answer (500).'); } });
    k.chat.set('code', code(['react']));
    const r = await build(id);
    expect(r.stepId).toBe('build');
    expect(r.messages.at(-1)?.text).toMatch(/npm did not answer/);
    // The dear part, the security reading, was not paid for three times.
    expect(k.chat.asked('scan')).toHaveLength(0);
  });

  it('are on the item in Jira', () => {
    const text = gateText({ id: 'REQ-1', stage: 'h4', approvals: [], candidates: [], pull_url: null, facts: { serious: [], packages: [{ name: 'react', version: '19.3.1', why: 'Screens' }] } } as unknown as RequestRow, 'H4', { of: () => undefined, files: [] }, [], null);
    expect(text).toMatch(/New packages[\s\S]*adds these[\s\S]*\| react \| 19\.3\.1 \| Screens \|/);
  });
});
