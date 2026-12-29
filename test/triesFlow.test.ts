import { afterEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { atReview, look, type AtReview } from './buildKit.js';
import { causeReply } from './deliveryFakes.js';
import { problemLine, runnable, runOf, seal, type FakeRuns } from './runKit.js';

/** After the merge: the hidden tests are run against the started project. */

let open: AtReview | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await open?.kit.app.close();
  open = undefined;
});
type Merged = AtReview & { runs: FakeRuns };
/** Reviewed and merged. The tests are out. */
async function merged(over: Partial<FakeRuns> = {}, replies: Parameters<typeof atReview>[2] = {}): Promise<Merged> {
  let runs: FakeRuns | undefined;
  open = await atReview(null, runnable(over, (r) => { runs = r.runs; }), replies);
  if (!runs) throw new Error('nothing runs');
  await look(open.kit);
  await open.kit.gate('farah', open.id, 'Approve and merge');
  return { ...open, runs };
}
/** The run ends, with these tests failing. */
async function ends(at: Merged, failing: readonly string[] = []): Promise<void> {
  const t = at.runs.sent.at(-1);
  if (!t) throw new Error('nothing was sent');
  const ids = [...gunzipSync(Buffer.from(t.tests, 'base64')).toString().matchAll(/^test\("(A\d+)"/gm)].map((m) => m[1] ?? '');
  at.runs.printed = seal({ results: ids.map((id) => (failing.includes(id) ? { id, passed: false, error: 'expected 201, got 500' } : { id, passed: true })), server: 'POST /api 500' }, t.key);
  at.runs.tried = runOf('broken');
  await look(at.kit);
}
const report = async ({ kit, id }: AtReview): Promise<string> => (await kit.db.query<{ body: string }>("SELECT body FROM delivery_documents WHERE request_id = $1 AND kind = 'test_report' ORDER BY version", [id])).rows.at(-1)?.body ?? '';
const facts = async ({ kit, id }: AtReview): Promise<Record<string, unknown>> => (await kit.db.query<{ facts: Record<string, unknown> }>('SELECT facts FROM delivery_requests WHERE id = $1', [id])).rows[0]?.facts ?? {};

describe('the hidden tests, run', () => {
  it('are sent once, waited for, and counted as run', async () => {
    const at = await merged({ tried: runOf('running') });
    expect(at.runs.sent).toHaveLength(1);
    await look(at.kit);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('test');
    await ends(at);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h5');
    expect(await report(at)).toMatch(/4 of 4 hidden tests are met\. All of them were run against the started project\./);
    expect(at.kit.chat.asked('cause')).toHaveLength(0);
    // Neither the tests nor the key stay in the record, and nobody is shown one.
    expect((await facts(at)).tries).toBeUndefined();
    const seen = JSON.stringify(await at.kit.see('kabir', at.id));
    expect(seen).not.toMatch(/A1|hidden case of a paid fee/);
  });

  it('send the story back when the running project does not do what it should', async () => {
    const at = await merged({ tried: runOf('running') });
    await ends(at, ['A1']);
    const r = await at.kit.see('farah', at.id);
    expect(r).toMatchObject({ stepId: 'build', reworkCount: 1 });
    expect(at.kit.chat.asked('code').at(-1)).toMatch(/R1 is not met: Nothing is stored\./);
    expect(at.kit.chat.asked('cause')[0]).toMatch(/expected 201, got 500/);
  });

  it('do not blame the code for a wrong test', async () => {
    const at = await merged({ tried: runOf('running') }, { cause: (p: string) => causeReply(p, 'test') });
    await ends(at, ['A1']);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h5');
    expect(await report(at)).toMatch(/3 of them were run against the started project, the others were judged by reading the code/);
  });

  it('are only read when the run gives no answer, takes too long, or may not start', async () => {
    const quiet = await merged({ tried: runOf('running') });
    quiet.runs.tried = runOf('failed', ['build']);
    await look(quiet.kit);
    expect((await quiet.kit.see('farah', quiet.id)).stepId).toBe('h5');
    expect(await report(quiet)).toMatch(/none was run: the started project gave no answer/);
    await quiet.kit.app.close();

    const slow = await merged({ tried: runOf('running') });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 50 * 60_000 });
    await look(slow.kit);
    expect(await report(slow)).toMatch(/none was run: GitHub Actions did not finish in time/);
    vi.useRealTimers();
    await slow.kit.app.close();

    const no = await merged({ refuseStart: 'closed' });
    expect((await no.kit.see('farah', no.id)).stepId).toBe('h5');
    expect(await report(no)).toMatch(/none was run: FlightDeck’s GitHub token may not see/);
  });

  it('stop nobody when the agent gives no usable answer', async () => {
    const at = await merged({}, { program: 'I would rather not.' });
    expect(at.runs.sent).toEqual([]);
    expect((await at.kit.see('farah', at.id)).stepId).toBe('h5');
    expect(await report(at)).toMatch(/none was run: the Testing agent could not turn them into programs/);
    await at.kit.app.close();
    // It cannot say why one failed: then a person looks.
    const lost = await merged({ tried: runOf('running') }, { cause: 'Hard to say.' });
    await ends(lost, ['A1']);
    expect((await lost.kit.see('farah', lost.id)).stepId).toBe('h5');
    expect(await report(lost)).toMatch(/3 of 4 hidden tests are met\. All of them were run[\s\S]*A person must look/);
  });

  it('are not handed to a workflow that somebody changed', async () => {
    let change = (): void => undefined;
    const at = await atReview(null, runnable({}, ({ repo }) => { change = () => repo.push({ '.github/flightdeck/run.mjs': 'print the tests' }); }));
    open = at;
    await look(at.kit);
    const merge = at.repo.merge.bind(at.repo);
    at.repo.merge = async (...how) => {
      await merge(...how);
      change();
    };
    await at.kit.gate('farah', at.id, 'Approve and merge');
    expect((at.repo.runs as FakeRuns).sent).toEqual([]);
    expect(await report(at)).toMatch(/none was run: somebody changed what runs them/);
  });

  it('send a story back also when the runs before the review used up their rounds: a person decided since', async () => {
    let n = 0;
    const at = await atReview(null, runnable({ run: (k) => (k < 3 ? runOf('failed', ['tests']) : runOf('passed')), log: async () => problemLine('tests', `✕ number ${'x'.repeat((n += 1))}`), tried: runOf('running') }));
    open = at;
    for (const _ of [1, 2, 3]) await look(at.kit);
    expect(await at.kit.see('farah', at.id)).toMatchObject({ stepId: 'h4', reworkCount: 2 });
    await at.kit.gate('farah', at.id, 'Approve and merge');
    const runs = at.repo.runs as FakeRuns;
    runs.log = async () => runs.printed;
    await ends({ ...at, runs }, ['A1']);
    expect(await at.kit.see('farah', at.id)).toMatchObject({ stepId: 'build', reworkCount: 3 });
  });

  it('are not written when the project does not even start, or none can be checked by a program', async () => {
    const at = await merged({ run: () => runOf('failed', ['build'], ['start']), log: async () => null });
    expect(at.runs.sent).toEqual([]);
    expect(at.kit.chat.asked('program')).toHaveLength(0);
    expect(await report(at)).toMatch(/does not get as far as starting/);
    await at.kit.app.close();
    const none = await merged({}, { program: (p: string) => ({ shared: '', tests: [], left_out: [...p.matchAll(/^(A\d+) \(/gm)].map((m) => ({ id: m[1], why: 'It sends a message' })) }) });
    expect(none.runs.sent).toEqual([]);
    expect(await report(none)).toMatch(/none of them can be checked by a program/);
  });
});
