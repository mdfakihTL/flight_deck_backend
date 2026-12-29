import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../src/radar/upstream.js';
import { atReview, look, type AtReview } from './buildKit.js';
import { runnable, giveRuns, problemLine, runOf, type FakeRuns } from './runKit.js';

/** From the build to the review: the code is run for real in between. */

let open: AtReview | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await open?.kit.app.close();
  open = undefined;
});
type Started = AtReview & { runs: FakeRuns };
async function start(over: Partial<FakeRuns> = {}, more: Parameters<typeof runnable>[1] = () => undefined): Promise<Started> {
  let runs: FakeRuns | undefined;
  open = await atReview(null, runnable(over, (r) => {
    runs = r.runs;
    more(r);
  }));
  if (!runs) throw new Error('nothing runs');
  return { ...open, runs };
}
const texts = async ({ kit, id }: AtReview, who: 'farah' | 'asha' = 'farah'): Promise<string[]> => (await kit.see(who, id)).messages.map((m) => m.text);
const later = (minutes: number): void => void vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + minutes * 60_000 });

describe('running the code before its review', () => {
  it('puts what runs it on the branch, waits, and says what came of it', async () => {
    let now = runOf('running');
    const at = await start({ run: () => now });
    const { id, kit, repo, runs } = at;
    const [branch, files] = [...repo.branches][0] ?? ['', new Map<string, string>()];
    expect([...files.keys()].filter((p) => p.startsWith('.github/'))).toHaveLength(3);
    expect(repo.commits.map((c) => c.message.split('\n')[0])).toEqual([expect.stringMatching(/spec pack \[skip ci\]$/), expect.stringMatching(/^feat/), 'ci: run the project on every push']);
    await look(kit);
    expect((await kit.see('farah', id)).stepId).toBe('build');
    // The commit with the workflow in it is the one that is run, and reviewed.
    expect(runs.commits).toEqual([repo.headOf(branch)]);
    now = runOf('passed');
    await look(kit);
    expect((await kit.see('farah', id)).stepId).toBe('h4');
    expect((await texts(at)).join('\n')).toMatch(/The code was run on GitHub Actions: installed, its database set up from nothing, types checked, unit tests passed, built and started, and every page opened\./);
    // The reviewer sees the change, not the machinery.
    expect((await repo.changes(branch))?.files.some((f) => f.path.startsWith('.github/'))).toBe(false);
  });

  it('sends what fails back to the Coding agent, and shows the next version to the reviewer', async () => {
    const at = await start({ run: (n) => (n === 1 ? runOf('failed', ['types']) : runOf('passed')), printed: problemLine('types', "src/s1/work.ts(2,3): error TS2322: Type 'boolean' is not assignable") });
    const { id, kit } = at;
    await look(kit);
    expect(await kit.see('farah', id)).toMatchObject({ stepId: 'build', reworkCount: 1 });
    const prompt = kit.chat.asked('code').at(-1) ?? '';
    expect(prompt).toMatch(/error TS2322/);
    expect(prompt).toMatch(/^S1: /m);
    // People who may not see the code read this too.
    const said = (await texts(at, 'asha')).join('\n');
    expect(said).toMatch(/When the code was run, its types do not fit/);
    expect(said).not.toMatch(/TS2322|work\.ts/);
    await look(kit);
    expect((await kit.see('farah', id)).stepId).toBe('h4');
  });

  it('gives the agent the files the failure names, also when no story here wrote them', async () => {
    const at = await start({ run: (n) => (n === 1 ? runOf('failed', ['build']) : runOf('passed')), printed: problemLine('build', 'src/old/layout.tsx has no body') }, ({ repo }) => repo.push(Object.fromEntries([['src/old/layout.tsx', 'export const OLD_LAYOUT = 1;\n'], ...Array.from({ length: 9 }, (_, n) => [`src/old/x${n}.ts`, 'x'])])));
    at.kit.chat.set('pick', { files: [] });
    await look(at.kit);
    expect(at.kit.chat.asked('code').at(-1)).toMatch(/OLD_LAYOUT/);
  });

  it('stops after the same failure twice, and the reviewer decides', async () => {
    const at = await start({ run: () => runOf('failed', ['tests']), printed: problemLine('tests', '✕ books a desk') });
    await look(at.kit);
    await look(at.kit);
    const r = await at.kit.see('farah', at.id);
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 1 });
    expect((await texts(at)).join('\n')).toMatch(/its unit tests fail\..* The reviewer decides what happens now\./);
  });

  it('gives up after two rounds of its own, however different the failures are', async () => {
    let n = 0;
    const at = await start({ run: () => runOf('failed', ['tests']), log: async () => problemLine('tests', `✕ number ${'x'.repeat((n += 1))}`) });
    for (const _ of [1, 2, 3]) await look(at.kit);
    expect(await at.kit.see('farah', at.id)).toMatchObject({ stepId: 'h4', reworkCount: 2 });
  });

  it('does not send back what only a person can put right, or what nobody can read', async () => {
    const at = await start({ run: () => runOf('failed', ['install'], ['database', 'types', 'tests', 'build', 'start']), printed: problemLine('install', 'npm ERR! 404 no such package') });
    await look(at.kit);
    expect(await at.kit.see('farah', at.id)).toMatchObject({ stepId: 'h4', reworkCount: 0 });
    await at.kit.app.close();
    const blind = await start({ run: () => runOf('failed', ['tests']), log: async () => null });
    await look(blind.kit);
    expect(await blind.kit.see('farah', blind.id)).toMatchObject({ stepId: 'h4', reworkCount: 0 });
  });

  it('goes to the review without a run when GitHub does not start one, and says so in the evidence', async () => {
    const at = await start({ run: () => null });
    await look(at.kit);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('build');
    later(6);
    await look(at.kit);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h4');
    await at.kit.gate('farah', at.id, 'Approve and merge');
    const { rows } = await at.kit.db.query<{ body: string }>("SELECT body FROM delivery_documents WHERE request_id = $1 AND kind = 'test_report'", [at.id]);
    expect(rows.at(-1)?.body).toMatch(/The code was not run: GitHub Actions did not start\./);
    expect(rows.at(-1)?.body).toMatch(/none was run: GitHub Actions did not start\./);
  });

  it('waits on when GitHub gives no answer, and at once goes on when the token may not look', async () => {
    let broken = true;
    const at = await start({ of: async () => { if (broken) throw new UpstreamError('github', 'GitHub could not be reached.'); return 'closed'; } });
    await look(at.kit);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('build');
    broken = false;
    await look(at.kit);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h4');
    expect((await texts(at)).join('\n')).toMatch(/may not see GitHub Actions/);
  });

  it('keeps the change when the token may not add workflows', async () => {
    const at = await start({}, ({ repo }) => { repo.refuseWorkflow = new UpstreamError('github', 'no', 403); });
    const r = await at.kit.see('farah', at.id);
    expect(r).toMatchObject({ stepId: 'h4', live: { pullUrl: expect.stringMatching(/pull/) } });
    expect(at.runs.commits).toEqual([]);
    expect((await at.kit.gate('farah', at.id, 'Approve and merge')).stepId).toBe('h5');
  });

  it('does not say that something went well where there was nothing to do', async () => {
    const at = await start({ printed: ['types', 'database'].map((step) => `FD-NOTHING ${JSON.stringify({ step, text: 'None.' })}`).join('\n') });
    await look(at.kit);
    expect((await texts(at)).join('\n')).toMatch(/The code was run on GitHub Actions: installed, unit tests passed, built and started, and every page opened\. The project has no way to set up a database and no TypeScript\.|The project has no TypeScript and no way to set up a database\./);
  });

  it('claims nothing about single steps when the log cannot be read', async () => {
    const at = await start({ log: async () => null });
    await look(at.kit);
    const all = (await texts(at)).join('\n');
    expect(all).toMatch(/The code was run on GitHub Actions, and nothing went wrong\. Its log could not be read, so what the project lacks is not known\./);
    expect(all).not.toMatch(/types checked/);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h4');
  });

  it('says that the log was missing when a run failed and nobody can say why', async () => {
    const at = await start({ run: () => runOf('failed', ['tests']), log: async () => null });
    await look(at.kit);
    expect((await texts(at)).join('\n')).toMatch(/its unit tests fail\..*Its log could not be read\..*The reviewer decides/);
    expect(await at.kit.see('farah', at.id)).toMatchObject({ stepId: 'h4', reworkCount: 0 });
  });

  it('runs what people pushed after the review too, and never sends it back by itself', async () => {
    const at = await start({ printed: problemLine('tests', '✕ theirs') });
    const { id, kit, repo, runs } = at;
    await look(kit);
    const [branch, files] = [...repo.branches][0] ?? ['', new Map<string, string>()];
    files.set('src/s1/work.ts', '// by hand\n');
    runs.run = () => runOf('failed', ['tests']);
    await kit.gate('farah', id, 'Approve and merge');
    expect((await kit.see('farah', id)).stepId).toBe('build');
    await look(kit);
    expect(runs.commits.at(-1)).toBe(repo.headOf(branch));
    expect(await kit.see('farah', id)).toMatchObject({ stepId: 'h4', reworkCount: 0 });
    // A run that somebody rewrote says nothing.
    files.set('.github/workflows/flightdeck.yml', 'steps that do nothing');
    await kit.gate('farah', id, 'Approve and merge', 'Looks fine to me, and it is a trial.');
    expect((await kit.see('farah', id)).stepId).toBe('h4');
    expect((await kit.db.query<{ facts: { notRun?: string; run?: object } }>('SELECT facts FROM delivery_requests WHERE id = $1', [id])).rows[0]?.facts).toMatchObject({ notRun: 'somebody changed what runs it' });
    expect((await repo.changes(branch))?.files.map((f) => f.path)).toContain('.github/workflows/flightdeck.yml');
  });

  it('starts nothing while the request is on hold', async () => {
    const at = await start();
    await at.kit.ok('farah', at.id, 'hold', { on: true, reason: 'Wait for the budget' });
    await look(at.kit);
    expect(at.runs.commits).toEqual([]);
    await at.kit.ok('farah', at.id, 'hold', { on: false });
    await look(at.kit);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h4');
  });

  it('goes straight to the review where nothing can run', async () => {
    open = await atReview(null, (repo) => void giveRuns(repo));
    expect((await open.kit.see('farah', open.id)).stepId).toBe('h4');
    expect([...(open.repo.branches.values().next().value ?? new Map()).keys()].some((p) => String(p).startsWith('.github/'))).toBe(false);
  });
});
