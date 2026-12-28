import { afterEach, describe, expect, it } from 'vitest';
import type { CodeRow } from '../src/delivery/codeRepo.js';
import { codeProblems, onTop, writeCode, type CodeChange, type CodeFile, type CodeInputs } from '../src/delivery/coder.js';
import type { StoryRow } from '../src/delivery/deliveryRepo.js';
import { builtFiles, droppedFiles, lastVersion } from '../src/delivery/jobs/versions.js';
import { runnersFor, type ToolSources } from '../src/delivery/tools/runners.js';
import type { OpenWebUIClient } from '../src/radar/openWebUI.js';
import { checkReply, codeReply, fakeChat, fakeRepo } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

const file = (path: string, content: string, action: CodeFile['action'] = 'new'): CodeFile => ({ path, content, action });
const story = (ref: string): StoryRow => ({ ref, title: ref, status: 'doing', detail: { acceptance: ['It is sent'] } }) as StoryRow;
const row = (id: number, ref: string, files: CodeFile[], over: Partial<CodeRow> = {}): CodeRow => ({ id: String(id), story_ref: ref, version: 1, status: 'checked', feedback: '', files, covers: [], packages: [], ...over }) as CodeRow;
const test1 = file('src/a.test.ts', "it('sends one', () => undefined);\n");
const last = { files: [file('src/a.ts', 'export const a = 1;\n'), test1], covers: [{ criterion: 1, test: 'sends one' }], packages: [{ name: 'zod', why: 'Input' }] };
const change = (over: Partial<CodeChange>): CodeChange => ({ summary: 'Fixed.', notes: [], covers: [], packages: [], files: [], ...over });

describe('another round of a story', () => {
  it('keeps what was not sent, with its tests and packages, and lets a file go', () => {
    const { value, kept } = onTop(change({ files: [file('src/a.ts', 'export const a = 2;\n', 'change')] }), last, []);
    // To the repository the file is still a new one, whatever the agent calls it.
    expect(value.files).toEqual([test1, file('src/a.ts', 'export const a = 2;\n')]);
    expect(value).toMatchObject({ covers: last.covers, packages: last.packages });
    expect(codeProblems(value, story('S1'), { paths: new Set(), read: last.files }, kept)).toEqual([]);
    expect(onTop(change({ files: [file('src/b.ts', 'x')] }), last, ['src/a.ts']).value.files.map((f) => f.path)).toEqual(['src/a.test.ts', 'src/b.ts']);
    // A file that was in the project before is never dropped.
    const theirs = { ...last, files: [file('src/list.ts', 'theirs', 'change'), test1] };
    expect(onTop(change({}), theirs, ['src/list.ts']).kept).toEqual(theirs.files);
  });

  it('says there is nothing when only old files are left, and notices a test that went', () => {
    const same = onTop(change({}), last, []);
    expect(codeProblems(same.value, story('S1'), null, same.kept).join()).toMatch(/no files/);
    const gone = onTop(change({ files: [file('src/a.ts', 'export const a = 2;\n')] }), last, ['src/a.test.ts']);
    expect(codeProblems(gone.value, story('S1'), null, gone.kept).join()).toMatch(/no unit test file.*criterion 1 has no unit test/);
  });

  it('after a merge, the tests of the merged round count under their own names, while they are there', () => {
    const rows = [row(1, 'S1', last.files, { status: 'approved', covers: last.covers }), row(2, 'S2', [file('src/z.ts', 'z')], { status: 'approved', covers: [{ criterion: 1, test: 'of another story' }] })];
    const from = lastVersion(rows, { story_ref: 'S1', feedback: 'Check the signature' }, []);
    // Nothing of it is sent again: it is in the repository.
    expect(from).toEqual({ files: [], covers: last.covers, packages: [] });
    const fix = change({ files: [file('src/a.ts', 'export const a = 2;\n', 'change')] });
    const repo = { paths: new Set(['src/a.ts', 'src/a.test.ts']), read: last.files };
    const said = { ...fix, covers: last.covers };
    expect(codeProblems(said, story('S1'), repo, [], [test1])).toEqual([]);
    // It need not name them again.
    const { value } = onTop(fix, from!, [], [test1]);
    expect(value.covers).toEqual(last.covers);
    // A name nobody wrote is still refused, and so is a test this change takes away.
    expect(codeProblems({ ...fix, covers: [{ criterion: 1, test: 'sends two' }] }, story('S1'), repo, [], [test1]).join()).toMatch(/no test file has a test named “sends two”/);
    const emptied = change({ files: [...fix.files, file('src/a.test.ts', "it('something else', () => undefined);\n", 'change')], covers: last.covers });
    expect(codeProblems(emptied, story('S1'), repo, [], [test1]).join()).toMatch(/no test file has a test named “sends one”/);
    expect(onTop({ ...emptied, covers: [] }, from!, [], [test1]).value.covers).toEqual([]);
  });

  it('finds a test that others renamed: the agent is told the names that are there now', async () => {
    // What was named at the merge was given another name since, by another request.
    const now = file('__tests__/schema.test.ts', "test('makes_every_table', () => undefined);\n  test(\"Blocks two bookings at once\", async () => {});\n");
    const from = { files: [], covers: [{ criterion: 1, test: 'Run the migration up' }, { criterion: 2, test: 'Blocks two bookings at once' }], packages: [] };
    const two = { ...story('S1'), detail: { acceptance: ['Tables are made', 'Two bookings clash'] } } as StoryRow;
    const fix = change({ files: [file('src/a.ts', 'export const a = 2;\n', 'change')], covers: [{ criterion: 1, test: 'Run the migration up' }, { criterion: 2, test: 'Blocks two bookings, at once.' }] });
    const repo = { paths: new Set(['src/a.ts']), read: [file('src/a.ts', 'export const a = 1;\n', 'change')] };
    const said = codeProblems(onTop(fix, from, [], [now]).value, two, repo, [], [now]);
    // A full stop more or less is no other test. A name that is nowhere is, and then the answer says which ones there are.
    expect(said).toEqual([expect.stringContaining('“Run the migration up”'), expect.stringContaining('“makes_every_table”, “Blocks two bookings at once”')]);
    const right = { ...fix, covers: [{ criterion: 1, test: 'makes_every_table' }, { criterion: 2, test: 'made up' }] };
    // One that holds is never pushed out by one that is nowhere.
    const { value } = onTop(right, from, [], [now]);
    expect(value.covers).toEqual([{ criterion: 1, test: 'makes_every_table' }, { criterion: 2, test: 'Blocks two bookings at once' }]);
    expect(codeProblems(value, two, repo, [], [now])).toEqual([]);
    const prompts: string[] = [];
    const chat = { listModels: async () => [], chat: async (_: string, p: string) => { prompts.push(p); return ''; } } as OpenWebUIClient;
    await writeCode(chat, { story: two, architecture: null, summary: '', rules: [], feedback: 'Check the signature', last: from, merged: [now], repo, shared: { caseFile: 'REQ-1', memory: null, context: null, past: null, projects: '' } } as unknown as CodeInputs).catch(() => undefined);
    expect(prompts[0]).toMatch(/names they have there now \(in __tests__\/schema\.test\.ts\): “makes_every_table”, “Blocks two bookings at once”/);
  });

  it('lets a package go that only the code before it used', () => {
    const was = { ...last, files: [file('src/a.ts', "import { z } from 'zod';\n"), test1], packages: [...last.packages, { name: 'tailwindcss', why: 'Looks' }] };
    expect(onTop(change({ files: [file('src/a.ts', 'export const a = 2;\n')] }), was, []).value.packages.map((p) => p.name)).toEqual(['tailwindcss']);
    expect(onTop(change({ files: [file('src/b.ts', 'x')] }), was, []).value.packages.map((p) => p.name)).toEqual(['zod', 'tailwindcss']);
  });

  it('a version that was replaced before the merge never comes back after it', () => {
    const rows = [
      row(1, 'S1', [file('src/a.ts', 'old'), test1], { status: 'changes_requested', covers: [{ criterion: 1, test: 'an old name' }] }),
      row(2, 'S1', [file('src/a.ts', 'merged'), test1], { status: 'approved', version: 2, covers: last.covers }),
    ];
    expect(builtFiles(rows, [story('S1')])).toEqual([]);
    expect(lastVersion(rows, { story_ref: 'S1', feedback: 'Check it' }, [])).toEqual({ files: [], covers: last.covers, packages: [] });
    // Only what came after the merge stands.
    const next = [...rows, row(3, 'S1', [file('src/a.ts', 'fixed', 'change')], { status: 'written', version: 3 })];
    expect(builtFiles(next, [story('S1')])).toEqual([file('src/a.ts', 'fixed', 'change')]);
  });

  it('of a file two stories wrote, the one written last stands', () => {
    const rows = [row(1, 'S1', [file('src/list.ts', 'one')]), row(2, 'S2', [file('src/list.ts', 'two', 'change')]), row(3, 'S1', [file('src/list.ts', 'three')], { version: 2 })];
    expect(builtFiles(rows, [story('S1'), story('S2')])).toEqual([file('src/list.ts', 'three', 'new')]);
    expect(builtFiles(rows.slice(0, 2), [story('S1'), story('S2')])).toEqual([file('src/list.ts', 'two', 'new')]);
    // An old file nobody has any more leaves the branch, unless the project has a file there: then it is not ours.
    const old = [row(1, 'S1', [file('src/old.ts', 'a', 'new'), file('package.json', '{}', 'new')], { status: 'stopped' }), row(2, 'S1', [file('src/a.ts', 'b', 'new')])];
    expect(droppedFiles(old, [file('src/a.ts', 'b', 'new')], ['README.md', 'package.json'])).toEqual(['src/old.ts']);
    expect(builtFiles([row(1, 'S1', [file('x', 'y')], { status: 'approved' }), row(2, 'S2', [file('z', 'y')], { status: 'stopped' })], [story('S1'), story('S2')])).toEqual([]);
  });

  it('starts from the files as they stand now, also when a later story changed them', () => {
    const rows = [row(1, 'S1', [file('src/list.ts', 'one')]), row(2, 'S2', [file('src/list.ts', 'two', 'change')])];
    const built = builtFiles(rows, [story('S1'), story('S2')]);
    expect(lastVersion(rows, { story_ref: 'S1', feedback: 'The order is wrong' }, built)?.files).toEqual([file('src/list.ts', 'two')]);
    // Written from the start: nothing to build on.
    expect(lastVersion(rows, { story_ref: 'S1', feedback: '' }, built)).toBeNull();
  });

  it('takes one changed file, wherever the agent put the JSON, and shows what the feedback names first', async () => {
    const prompts: string[] = [];
    const chat = { chat: async (_: string, p: string) => { prompts.push(p); return '=== FILE change src/a.ts ===\nexport const a = 22;\n=== END FILE ===\n{"summary": "Fixed."}'; } } as unknown as OpenWebUIClient;
    const input = { story: story('S1'), architecture: null, summary: 's', rules: [], feedback: 'src/a.ts: it sends two', last, repo: null, shared: { caseFile: 'REQ-1', memory: null, context: null, past: null, projects: '' } } as unknown as CodeInputs;
    const { value, tries } = await writeCode(chat, input);
    expect(tries).toBe(1);
    expect(value.files.map((f) => [f.action, f.path, f.content])).toEqual([['new', 'src/a.test.ts', test1.content], ['new', 'src/a.ts', 'export const a = 22;\n']]);
    expect(prompts[0]).toMatch(/Send only the files you change or add/);
    expect((prompts[0] ?? '').indexOf('--- src/a.ts ---')).toBeLessThan((prompts[0] ?? '').indexOf('--- src/a.test.ts ---'));
  });
});

describe('files written for a request and not merged yet', () => {
  const sources = (over: Partial<ToolSources>): ToolSources => ({ db: {}, request: { id: 'REQ-1' }, memory: undefined, projects: [], host: undefined, whole: true, written: [{ path: 'src/a.ts', content: 'export const now = 1;' }], ...over }) as unknown as ToolSources;

  it('can be read without a repository, and stand on top of one', async () => {
    const alone = runnersFor(sources({}));
    expect(await alone.list_code_files?.({ contains: '' })).toBe('No repository is connected; this is what was written for this request: 1 file.\nsrc/a.ts');
    expect(await alone.read_code_file?.({ path: 'src/a.ts' })).toContain('export const now = 1;');
    const host = { repo: 'tle/x', tree: async () => ({ commit: 'abcdef1234567', paths: ['README.md', 'src/a.ts'], taken: [] }), read: async (p: string) => `old ${p}` } as unknown as ToolSources['host'];
    const both = runnersFor(sources({ host }));
    expect(await both.list_code_files?.({ contains: '' })).toBe('tle/x at abcdef1234, with what was written for this request on top: 2 files.\nREADME.md\nsrc/a.ts');
    expect(await both.read_code_file?.({ path: 'src/a.ts' })).toContain('export const now = 1;');
    expect(await both.read_code_file?.({ path: 'README.md' })).toContain('old README.md');
  });
});

describe('rework on the floor', () => {
  let k: Kit;
  afterEach(() => k.app.close());

  it('the Testing agent sends one story back, and one fixed file is enough', async () => {
    k = await floorKit({}, fakeChat({ check: (p: string, n: number) => checkReply(p, n === 1 ? ['T2'] : []) }));
    let r = await k.to('h4');
    k.chat.set('code', () => `${JSON.stringify({ summary: 'A paid fee stays quiet.' })}\n=== FILE change src/s1/work.ts ===\nexport function work(): boolean {\n  return false;\n}\n=== END FILE ===`);
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 1 });
    expect(k.chat.asked('code')).toHaveLength(3);
    const { rows } = await k.db.query<{ body: string }>("SELECT body FROM delivery_documents WHERE request_id = $1 AND kind = 'code_diff' ORDER BY id DESC LIMIT 1", [r.id]);
    for (const path of ['src/s1/work.ts', 'src/s1/work.test.ts', 'src/s2/work.ts', 'src/s2/work.test.ts']) expect(rows[0]?.body).toContain(path);
    expect(rows[0]?.body).toContain('return false;');
  });

  it('a file the fix no longer needs leaves the branch too', async () => {
    const host = fakeRepo();
    k = await floorKit({ codeHost: host });
    let r = await k.to('h4');
    const onBranch = (): string[] => [...(host.branches.get(r.branch ?? '')?.keys() ?? [])].filter((p) => p.startsWith('src/s1/')).sort();
    expect(onBranch()).toEqual(['src/s1/work.test.ts', 'src/s1/work.ts']);
    k.chat.set('code', (p: string) => {
      const ref = /^(S\d): /m.exec(p)?.[1]?.toLowerCase() ?? '';
      return `${JSON.stringify({ summary: 'One file is enough.', drop: [`src/${ref}/work.ts`] })}\n=== FILE new src/${ref}/better.ts ===\nexport const work = (): boolean => true;\n=== END FILE ===`;
    });
    r = await k.gate('farah', r.id, 'Request changes', 'Use one plain function');
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 1 });
    expect(onBranch()).toEqual(['src/s1/better.ts', 'src/s1/work.test.ts']);
  });

  it('taking H3 back in a round of rework asks again only for what was sent back, with what is wrong', async () => {
    k = await floorKit({}, fakeChat({ check: (p: string, n: number) => checkReply(p, n === 1 ? ['T2'] : []) }));
    let r = await k.to('h4');
    k.chat.set('code', () => 'nothing I can use');
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'build', stepState: 'hold' });
    r = await k.ok('farah', r.id, 'hold', { on: true });
    r = await k.ok('farah', r.id, 'hold', { on: false });
    expect(r).toMatchObject({ stepId: 'build', stepState: 'hold' });
    r = await k.ok('kabir', r.id, 'back', { stage: 'h3' });
    expect(r.stepId).toBe('h3');
    k.chat.set('code', (p: string) => codeReply(p, 'return 1 > 0;'));
    r = await k.ok('kabir', r.id, 'build');
    expect(k.chat.asked('readback').at(-1)).toContain('A paid fee still gets a message.');
    const before = k.chat.asked('code').length;
    r = await k.ok('kabir', r.id, 'confirm');
    expect(r.stepId).toBe('h4');
    expect(k.chat.asked('code').slice(before)).toHaveLength(1);
    expect(k.chat.asked('code').at(-1)).toContain('A paid fee still gets a message.');
  });
});
