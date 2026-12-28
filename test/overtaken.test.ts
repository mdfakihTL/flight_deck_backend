import { afterEach, describe, expect, it } from 'vitest';
import type { CodeRow } from '../src/delivery/codeRepo.js';
import { findRequest, type RequestRow, type StoryRow } from '../src/delivery/deliveryRepo.js';
import type { JobInput } from '../src/delivery/jobs/job.js';
import { branchInstead, nextBranch, overtaken } from '../src/delivery/jobs/overtaken.js';
import { followersOf, waitsFor } from '../src/delivery/sameProject.js';
import { brd, codeReply, fakeChat, fakeHome, fakeRepo, research, sorted, type FakeRepo } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** Two requests in one repository: what one of them merged is never taken back by the other. */

let k: Kit;
afterEach(() => k?.app.close());

const newApp = {
  research: { ...research, new_project: true, new_project_name: 'desk-flow', projects: [{ name: 'desk-flow', why: 'New' }] },
  brd: brd({ kind: 'change', fence: { new_table: true, new_column: false, new_repository: true, new_project: true, why: 'It is a new application.' } }),
};
const minute = async () => {
  await k.app.delivery.resumeWaiting();
  await k.app.delivery.settle();
};
const row = async (id: string) => (await findRequest(k.db, id)) as RequestRow;
const set = (id: string, what: string) => k.db.query(`UPDATE delivery_requests SET ${what} WHERE id = $1`, [id]);
const refOf = (prompt: string) => (/^(S\d+): /m.exec(prompt)?.[1] ?? 'S1').toLowerCase();
/** The agent changes the file of its story, and names the test that is there. */
const fixed = (prompt: string, line: string) =>
  `${JSON.stringify({ summary: 'Fixed.', notes: [], covers: [{ criterion: 1, test: `${refOf(prompt)} works` }], packages: [] })}\n=== FILE change src/${refOf(prompt)}/work.ts ===\nexport function work(): boolean {\n  ${line}\n}\n=== END FILE ===`;

/** `n` requests about one new project, all approved, the first one with its question answered: it is at H3. */
const several = async (n: 1 | 2): Promise<{ repo: FakeRepo; ids: string[] }> => {
  const home = fakeHome();
  k = await floorKit({ codeHomes: { github: home } }, fakeChat({ ...newApp, sort: { ...sorted, needs: ['Book a desk', 'Book it every week'].slice(0, n) } }));
  const r = await k.raise();
  await k.ok('asha', r.id, 'pick', { ids: (r.candidates ?? []).map((c) => c.id) });
  const ids = (await k.floor('rohan')).requests.map((x) => x.id).sort();
  for (const id of ids) {
    await k.gate('rohan', id, 'Open it');
    await k.gate('rohan', id, 'Approve');
    await k.gate('farah', id, 'Approve');
  }
  const first = ids[0] ?? '';
  for (const text of ['GitHub', 'Vercel']) await k.ok('farah', first, 'answer', { text, askedAt: (await k.see('rohan', first)).question?.askedAt ?? 0 });
  const repo = home.repos.get('tle/desk-flow');
  if (!repo) throw new Error('no repository');
  return { repo, ids };
};
const build = async (id: string) => {
  await k.ok('kabir', id, 'build');
  return k.ok('kabir', id, 'confirm');
};

describe('code that was written before somebody else merged', () => {
  it('is written again from the project as it is now, and nothing that was merged is lost', async () => {
    const { repo, ids: [a = ''] } = await several(1);
    await build(a);
    await k.gate('farah', a, 'Approve and merge');
    // Sent back after the merge. While S2 is written, somebody else merges a change to the file S1 changed.
    let pushed = false;
    k.chat.set('code', (p: string) => {
      if (refOf(p) === 's2' && !pushed) {
        pushed = true;
        repo.push({ 'src/s1/work.ts': 'export const theirs = 1;\nexport function work(): boolean {\n  return true;\n}\n', 'src/other.ts': 'export const other = 1;\n' });
      }
      return p.includes('export const theirs = 1;') && refOf(p) === 's1' ? fixed(p, 'return 2 === 2;').replace('export function', 'export const theirs = 1;\nexport function') : fixed(p, 'return 1 === 1;');
    });
    const before = k.chat.asked('code').length;
    const r = await k.gate('ishita', a, 'Found a problem', 'Anybody can sign in');
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 1 });
    // S1, S2, and S1 once more. S2 did not touch the file, so it stands.
    expect(k.chat.asked('code').slice(before).map(refOf)).toEqual(['s1', 's2', 's1']);
    expect(k.chat.asked('code').at(-1)).toContain('Anybody can sign in');
    const note = r.messages.find((m) => m.text.includes('changed the project') && m.text.includes('src/s1/work.ts'));
    expect(note?.text).toMatch(/S1 is written again from the project as it is now/);
    await k.gate('farah', a, 'Approve and merge');
    expect(repo.files.get('src/s1/work.ts')).toContain('theirs = 1');
    expect(repo.files.get('src/s1/work.ts')).toContain('2 === 2');
    expect(repo.files.get('src/s2/work.ts')).toContain('1 === 1');
    expect(repo.files.has('src/other.ts')).toBe(true);
  });

  it('is not written again when others changed other files, and gets a branch of its own when it had one', async () => {
    const { repo, ids: [a = ''] } = await several(1);
    let r = await build(a);
    const old = r.branch ?? '';
    repo.push({ 'src/other.ts': 'export const other = 1;\n' });
    const before = k.chat.asked('code').length;
    r = await k.gate('farah', a, 'Request changes', 'Use one plain function');
    expect(r).toMatchObject({ stepId: 'h4', branch: old });
    expect(k.chat.asked('code').slice(before)).toHaveLength(2);

    // Now a file it wrote as new is there already.
    repo.push({ 'src/s1/work.ts': 'export const theirs = 1;\n' });
    k.chat.set('code', (p: string) => (refOf(p) === 's1' ? codeReply(p).replaceAll('src/s1/', 'src/one/') : codeReply(p)));
    r = await k.gate('farah', a, 'Request changes', 'Name it better');
    expect(r).toMatchObject({ stepId: 'h4', branch: `${old}-r2` });
    expect(r.messages.some((m) => m.text.includes('The old pull request is not needed any more'))).toBe(true);
    await k.gate('farah', a, 'Approve and merge');
    expect(repo.files.get('src/s1/work.ts')).toBe('export const theirs = 1;\n');
    expect(repo.files.has('src/one/work.ts')).toBe(true);
  });

  it('goes on a fresh branch when others merged before it was written, and a try that broke halfway does not count as somebody else', async () => {
    const { repo, ids: [a = ''] } = await several(1);
    // It waits at H3 with a branch of its own, and somebody merges the file S1 is about to change.
    const old = (await row(a)).branch ?? '';
    repo.push({ 'src/s1/work.ts': 'export const theirs = 1;\n' });
    k.chat.set('code', (p: string) => codeReply(p).replace('=== FILE new src/s1/work.ts ===\n', '=== FILE change src/s1/work.ts ===\nexport const theirs = 1;\n'));
    // The commit is made, and then the pull request does not open.
    const { openPull } = repo;
    let broken = 1;
    repo.openPull = async (p) => {
      if (broken-- > 0) throw new Error('no answer');
      return openPull(p);
    };
    const r = await build(a);
    await minute();
    expect(await k.see('rohan', a)).toMatchObject({ stepId: 'h4', branch: expect.stringMatching(new RegExp(`^${old}-r[23]$`)) });
    expect(r.messages.some((m) => m.text.includes('Others changed files of this work after its branch was made'))).toBe(true);
    await k.gate('farah', a, 'Approve and merge');
    expect(repo.merged).toHaveLength(1);
    expect(repo.files.get('src/s1/work.ts')).toContain('theirs = 1');
    expect(repo.files.has('src/s2/work.ts')).toBe(true);
  });

  it('never takes a file away that is in the project', async () => {
    const { repo, ids: [a = ''] } = await several(1);
    // What a request brought along from a repository it had before it was moved here.
    await k.db.query("INSERT INTO delivery_code (request_id, story_ref, version, status, files, asked_by_name) VALUES ($1, 'S1', 1, 'stopped', $2::jsonb, 'Kabir')", [a, JSON.stringify([{ action: 'new', path: 'package.json', content: '{"name":"old"}' }])]);
    repo.push({ 'package.json': '{"name":"desk-flow"}\n' });
    await build(a);
    await k.gate('farah', a, 'Approve and merge');
    expect(repo.merged).toHaveLength(1);
    expect(repo.files.get('package.json')).toBe('{"name":"desk-flow"}\n');
  });

  it('gives each fresh branch a name of its own', () => {
    expect([nextBranch('fix/req-1-x-3'), nextBranch('fix/req-1-x-3-r2'), nextBranch('fix/req-1-x-3-r9')]).toEqual(['fix/req-1-x-3-r2', 'fix/req-1-x-3-r3', 'fix/req-1-x-3-r10']);
  });
});

describe('which code is out of date', () => {
  const story = (ref: string) => ({ ref, status: 'doing' }) as StoryRow;
  const code = (id: number, ref: string, base: string, files: CodeRow['files'], more: Partial<CodeRow> = {}) => ({ id: String(id), story_ref: ref, status: 'written', base_commit: base, files, ...more }) as CodeRow;
  const change = (path: string) => ({ action: 'change' as const, path, content: 'mine' });
  const setup = async (more: Partial<RequestRow['facts']> = {}) => {
    const host = fakeRepo();
    const { commit } = await host.tree();
    const i = { host, request: { branch: 'feature/a', facts: more }, got: { stories: [story('S1'), story('S2')] } } as unknown as JobInput;
    return { host, i, commit, look: async (rows: CodeRow[]) => overtaken(i, rows, await host.tree()) };
  };

  it('is only what somebody else changed since it was written', async () => {
    const { host, commit, look } = await setup();
    const rows = [code(1, 'S1', commit, [change('src/app.ts')]), code(2, 'S2', commit, [change('package.json'), { action: 'new', path: 'src/b.ts', content: 'mine' }])];
    expect(await look(rows)).toBeNull();
    host.push({ 'README.md': 'Theirs' });
    expect(await look(rows)).toBeNull();
    host.push({ 'src/app.ts': 'Theirs' });
    expect(await look(rows)).toEqual({ refs: ['S1'], paths: ['src/app.ts'], branch: null });
    // A file they took away, and one they made.
    host.push({ 'package.json': null, 'src/b.ts': 'Theirs' });
    expect(await look(rows)).toEqual({ refs: ['S1', 'S2'], paths: ['src/app.ts', 'package.json', 'src/b.ts'], branch: null });
    // Set aside, merged, or overtaken by a newer version: that text is not used any more.
    expect(await look([{ ...rows[0]!, status: 'stopped' }, { ...rows[1]!, status: 'approved' }])).toBeNull();
    const now = (await host.tree()).commit;
    expect(await look([{ ...rows[0]!, status: 'stopped' }, code(3, 'S1', now, [change('src/app.ts')])])).toBeNull();
    // Written later, on top of S1's old text: it is just as old.
    expect(await look([rows[0]!, code(3, 'S2', now, [change('src/app.ts'), change('README.md')])])).toEqual({ refs: ['S1', 'S2'], paths: ['src/app.ts'], branch: null });
  });

  it('is never the work of people', async () => {
    const { host, commit, look } = await setup();
    const rows = [code(1, 'S1', commit, [change('src/app.ts')])];
    host.push({ 'src/app.ts': 'Theirs' });
    expect(await look([...rows, code(2, 'S2', 'branch', [change('src/app.ts')])])).toBeNull();
    // What FlightDeck put on the branch itself is not theirs, also when it stopped before it could write that down.
    await host.commit({ branch: 'feature/a', from: commit, message: 'ours', files: [change('src/app.ts'), change('src/dead.ts')] });
    expect(await look(rows)).toEqual({ refs: ['S1'], paths: ['src/app.ts'], branch: 'feature/a-r2' });
    // A name that is used already is never used again.
    await host.commit({ branch: 'feature/a-r2', from: commit, message: 'ours', files: [change('src/app.ts')] });
    expect(await look(rows)).toMatchObject({ branch: 'feature/a-r3' });
    // Somebody only took a file away: that is work too.
    host.branches.get('feature/a')?.delete('src/dead.ts');
    expect(await look(rows)).toBeNull();
    expect(await branchInstead(host, 'feature/a', ['src/app.ts'], await host.tree())).toBeNull();
  });

  it('gives code that fits a fresh branch only when the old one began before a change to the same files', async () => {
    const { host, commit } = await setup();
    const instead = async (...paths: string[]) => branchInstead(host, 'feature/a', paths, await host.tree());
    expect(await instead('src/app.ts')).toBeNull();
    await host.commit({ branch: 'feature/a', from: commit, message: 'spec pack', files: [change('.pipeline/a.md')] });
    expect(await instead('src/app.ts')).toBeNull();
    host.push({ 'src/theirs.ts': 'Theirs' });
    expect(await instead('src/app.ts', 'src/mine.ts')).toBeNull();
    expect(await instead('src/app.ts', 'src/theirs.ts')).toBe('feature/a-r2');
  });
});

describe('a request that is sent back after its merge', () => {
  it('waits while another one is built in the same project, and goes on by itself from its code', async () => {
    const { repo, ids: [a = '', b = ''] } = await several(2);
    await build(a);
    await k.gate('farah', a, 'Approve and merge');
    await minute();
    expect((await k.see('rohan', b)).stepId).toBe('h3');
    await k.gate('ishita', a, 'Found a problem', 'Anybody can sign in');
    await minute();
    expect(await k.see('rohan', a)).toMatchObject({ stepId: 'build', stepState: 'hold', holdReason: `Waits for ${b}, which is being built in the same project, “desk-flow”. When that is merged, this one starts from its code.` });
    expect(await followersOf(k.db, b)).toEqual([a]);

    k.chat.set('pick', (p: string) => ({ files: [`src/${refOf(p)}/work.ts`] }));
    k.chat.set('code', (p: string) => (p.includes('Anybody can sign in') ? fixed(p, 'return 1 === 1;') : codeReply(p).replaceAll('src/s', 'src/weekly/s')));
    await build(b);
    await k.gate('farah', b, 'Approve and merge');
    await minute();
    expect(await k.see('rohan', a)).toMatchObject({ stepId: 'h4', reworkCount: 1 });
    await k.gate('farah', a, 'Approve and merge');
    expect(repo.files.get('src/s1/work.ts')).toContain('1 === 1');
    expect(repo.files.has('src/weekly/s1/work.ts')).toBe(true);
  });

  it('never waits for ever, and not when it is urgent or has begun', async () => {
    const { ids: [a = '', b = ''] } = await several(2);
    await build(a);
    await k.gate('farah', a, 'Approve and merge');
    await minute();
    const project = (await row(a)).project_id;
    const wait = async (id: string) => waitsFor(k.db, await row(id), 'code S1 v2');
    // Both were merged once and are sent back: the older one goes first.
    await k.db.query("UPDATE delivery_code SET status = 'approved' WHERE request_id = $1", [a]);
    await k.db.query("INSERT INTO delivery_code (request_id, story_ref, version, status, files, asked_by_name) VALUES ($1, 'S1', 1, 'approved', '[{\"action\":\"new\",\"path\":\"x\",\"content\":\"y\"}]', 'Kabir')", [b]);
    for (const id of [a, b]) await set(id, `stage = 'build', build_way = 'B', merged = false, branch = 'fix/${id}', project_id = ${project}`);
    expect([await wait(a), await wait(b)]).toEqual([null, expect.stringContaining(`Waits for ${a},`)]);
    // One that cannot go on and has written nothing lets the other pass.
    for (const stuck of ['on_hold = true', 'agents_on = false', 'attempts = 3']) {
      await set(a, stuck);
      expect(await wait(b), stuck).toBeNull();
      await set(a, 'on_hold = false, agents_on = true, attempts = 0');
    }
    await set(b, "priority = 'urgent'");
    expect(await wait(b)).toBeNull();
    await set(b, "priority = 'normal'");
    // The younger one is making its branch right now, so it will build: the older one waits, and only while that runs.
    await set(b, "stage = 'branch', branch = NULL, facts = facts || '{\"done\":[\"home\"]}', busy_since = now()");
    expect(await wait(a)).toContain(`Waits for ${b},`);
    await set(b, 'busy_since = NULL');
    expect(await wait(a)).toBeNull();
    await set(b, `stage = 'build', branch = 'fix/${b}'`);
    // The younger one has begun: it goes on, and the older one waits for it.
    await k.db.query("INSERT INTO delivery_code (request_id, story_ref, version, status, files, asked_by_name) VALUES ($1, 'S1', 2, 'written', '[{\"action\":\"change\",\"path\":\"x\",\"content\":\"z\"}]', 'Kabir')", [b]);
    expect([await wait(a), await wait(b)]).toEqual([expect.stringContaining(`Waits for ${b},`), null]);
    // Publishing what is written waits for nobody.
    expect(await waitsFor(k.db, await row(a), 'publish')).toBeNull();
  });
});
