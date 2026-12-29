import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../src/radar/upstream.js';
import { atReview, look, REASON, toRelease, vercel } from './buildKit.js';
import type { Kit } from './floorKit.js';

/** Nothing that does not build is called live. */

let k: Kit | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await k?.app.close();
  k = undefined;
});
/** Closed after the test. */
const start: typeof atReview = async (first) => {
  const at = await atReview(first);
  k = at.kit;
  return at;
};

const LIVE = ['It is live and healthy', 'We rolled it back'];
const FAILS = ['Send it back to Build', 'Wait until it builds'];
const DOWN = new UpstreamError('github', 'GitHub could not be reached.');
/** Only the clock moves: timers and the database go on as they are. */
const later = (minutes: number): void => {
  const at = Date.now() + minutes * 60_000;
  // A second useFakeTimers does nothing.
  if (vi.isFakeTimers()) vi.setSystemTime(at);
  else vi.useFakeTimers({ toFake: ['Date'], now: at });
};

describe('after the merge', () => {
  it('says in the test evidence whether the project builds', async () => {
    const { id, kit, repo } = await start('passed');
    repo.checks = (at) => [vercel(at === 'base' ? 'failed' : 'passed')];
    await kit.gate('farah', id, 'Approve and merge');
    const { rows } = await kit.db.query<{ body: string; preview: string }>("SELECT body, preview FROM delivery_documents WHERE request_id = $1 AND kind = 'test_report'", [id]);
    expect(rows[0]?.body).toMatch(/does not build \(Vercel\)/);
    expect(rows[0]?.preview).toMatch(/does not build \(Vercel\)/);
  });

  it('asks what to do while the project does not build, and how it went only once it does', async () => {
    const { id, kit, repo, say } = await start('failed');
    let r = await toRelease(kit, id, REASON);
    expect(r.question).toMatchObject({ options: ['Send it back to Build', 'Wait until it builds'], fixed: true });
    expect(r.question?.text).toMatch(/does not build \(Vercel\)/);

    await say('kabir', 'Wait until it builds');
    r = await kit.see('rohan', id);
    expect(r).toMatchObject({ stepId: 'release', stepState: 'hold', holdReason: expect.stringMatching(/does not build/) });
    expect(r.question).toBeUndefined();
    const said = r.messages.length;
    await look(kit);
    expect((await kit.see('rohan', id)).messages).toHaveLength(said);

    repo.checks = () => [vercel('passed')];
    await look(kit);
    r = await kit.see('rohan', id);
    expect(r.question?.options).toEqual(['It is live and healthy', 'We rolled it back']);
    await say('kabir', 'It is live and healthy');
    expect((await kit.see('rohan', id)).stepId).toBe('close');
  });

  it('goes back to Build with the words of the build log, and not without them', async () => {
    const { id, kit, say } = await start('failed');
    await toRelease(kit, id, REASON);
    const no = await say('kabir', 'Send it back to Build');
    expect([no.status, JSON.stringify(no.body)]).toEqual([400, expect.stringMatching(/build log/)]);
    expect((await say('kabir', 'Send it back to Build. page.tsx has no root layout')).status).toBe(200);
    expect(await kit.see('rohan', id)).toMatchObject({ reworkCount: 1 });
    expect(kit.chat.asked('code').at(-1)).toMatch(/page\.tsx has no root layout/);
  });

  it('takes the question back when the project stops building, before anybody can call it live', async () => {
    const { id, kit, repo, say } = await start('passed');
    let r = await toRelease(kit, id);
    expect(r.question?.options).toEqual(['It is live and healthy', 'We rolled it back']);
    repo.checks = () => [vercel('failed')];
    const no = await say('kabir', 'It is live and healthy');
    expect([no.status, JSON.stringify(no.body)]).toEqual([409, expect.stringMatching(/does not build/)]);
    r = await kit.see('rohan', id);
    expect(r.stepId).toBe('release');
    expect(r.question?.options).toEqual(['Send it back to Build', 'Wait until it builds']);
    // It builds again before anybody answered: then that question has no point any more.
    repo.checks = () => [vercel('passed')];
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(['It is live and healthy', 'We rolled it back']);
  });

  it('waits quietly while the build still runs', async () => {
    const { id, kit, repo } = await start('passed');
    repo.checks = (at) => [vercel(at === 'base' ? 'running' : 'passed')];
    let r = await toRelease(kit, id);
    expect([r.stepId, r.stepState, r.question]).toEqual(['release', 'working', undefined]);
    repo.checks = () => [vercel('passed')];
    await look(kit);
    r = await kit.see('rohan', id);
    expect(r.question?.options?.[0]).toBe('It is live and healthy');
  });

  it('asks again when it breaks after somebody waited for it', async () => {
    const { id, kit, repo, say } = await start('failed');
    await toRelease(kit, id, REASON);
    await say('kabir', 'Wait until it builds');
    repo.checks = () => [vercel('passed')];
    await look(kit);
    repo.checks = () => [vercel('failed')];
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(FAILS);
  });

  it('goes on waiting while GitHub cannot be reached, and when a new version has no result yet', async () => {
    const { id, kit, repo, say } = await start('failed');
    await toRelease(kit, id, REASON);
    await say('kabir', 'Wait until it builds');
    repo.refuseChecks = DOWN;
    await look(kit);
    expect(await kit.see('rohan', id)).toMatchObject({ stepState: 'hold', holdReason: expect.stringMatching(/does not build/) });
    delete repo.refuseChecks;
    repo.checks = () => [];
    await look(kit);
    expect(await kit.see('rohan', id)).toMatchObject({ stepState: 'hold' });
    // Nobody checks this project any more: then a person judges, as in every project without checks.
    later(21);
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(LIVE);
  });

  it('says so when a build does not end', async () => {
    const { id, kit, repo } = await start('passed');
    repo.checks = (at) => [vercel(at === 'base' ? 'running' : 'passed')];
    await toRelease(kit, id);
    await look(kit);
    expect((await kit.see('rohan', id)).stepState).toBe('working');
    later(21);
    await look(kit);
    const r = await kit.see('rohan', id);
    expect(r).toMatchObject({ stepState: 'hold', holdReason: expect.stringMatching(/still being built \(Vercel\)/) });
    await look(kit);
    expect((await kit.see('rohan', id)).messages).toHaveLength(r.messages.length);
  });

  it('asks also while the agents are off: no agent is needed for that', async () => {
    const { id, kit, repo } = await start('passed');
    repo.checks = (at) => [vercel(at === 'base' ? 'running' : 'passed')];
    await toRelease(kit, id);
    await kit.ok('farah', id, 'agents', { on: false });
    repo.checks = () => [vercel('passed')];
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(LIVE);
  });

  it('puts the right question in place of the wrong one also while the agents are off', async () => {
    const { id, kit, repo } = await start('passed');
    await toRelease(kit, id);
    await kit.ok('farah', id, 'agents', { on: false });
    repo.checks = () => [vercel('failed')];
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(FAILS);
  });

  it('looks less often at what stays the same, and once at one project', async () => {
    const { id, kit, repo, say } = await start('failed');
    await toRelease(kit, id, REASON);
    await say('kabir', 'Wait until it builds');
    await look(kit);
    later(21);
    await look(kit);
    repo.checks = () => [vercel('passed')];
    later(1);
    await look(kit);
    expect((await kit.see('rohan', id)).stepState).toBe('hold');
    later(10);
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(LIVE);
  });

  it('asks nothing while GitHub cannot be reached, says so after a while, and asks once it answers', async () => {
    const { id, kit, repo } = await start();
    repo.refuseChecks = DOWN;
    expect((await toRelease(kit, id)).question).toBeUndefined();
    await look(kit);
    later(21);
    await look(kit);
    expect(await kit.see('rohan', id)).toMatchObject({ stepState: 'hold', holdReason: expect.stringMatching(/GitHub does not say/) });
    delete repo.refuseChecks;
    repo.checks = () => [vercel('passed')];
    later(11);
    await look(kit);
    expect((await kit.see('rohan', id)).question?.options).toEqual(LIVE);
  });
});
