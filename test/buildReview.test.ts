import { afterEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '../src/radar/upstream.js';
import { atReview, look, REASON, toRelease, vercel } from './buildKit.js';
import type { Kit } from './floorKit.js';

/** A change that does not build is not approved by a slip. */

let k: Kit | undefined;
afterEach(async () => {
  await k?.app.close();
  k = undefined;
});
/** Closed after the test. */
const start: typeof atReview = async (first) => {
  const at = await atReview(first);
  k = at.kit;
  return at;
};

describe('a review of a change that does not build', () => {
  it('shows it, tells people once, and is approved only with a reason', async () => {
    const { id, kit } = await start('failed');
    await look(kit);
    await look(kit);
    let r = await kit.see('farah', id);
    expect(r.live.build).toEqual({ state: 'failed', checks: [vercel('failed')] });
    expect(r.messages.filter((m) => /does not build/.test(m.text))).toHaveLength(1);
    const no = await kit.tryGate('farah', id, 'Approve and merge', 'Good');
    expect([no.status, JSON.stringify(no.body)]).toEqual([400, expect.stringMatching(/does not build \(Vercel\)/)]);
    r = await kit.gate('farah', id, 'Approve and merge', REASON);
    expect(r).toMatchObject({ stepId: 'h5', live: { build: null } });
  });

  it('shows the way to the log only to people who may see the code, and says what could not be read', async () => {
    const { id, kit, repo } = await start();
    repo.build = async (commit) => ({ commit: commit ?? '', state: 'passed', checks: [vercel('passed')], unread: true });
    await look(kit);
    expect((await kit.see('farah', id)).live.build).toEqual({ state: 'passed', checks: [vercel('passed')], unread: true });
    expect((await kit.see('asha', id)).live.build).toEqual({ state: 'passed', checks: [{ name: 'Vercel', state: 'passed' }], unread: true });
  });

  it('asks for no reason when nobody can say, and shows that', async () => {
    const { id, kit, repo } = await start();
    repo.build = async (commit) => ({ commit: commit ?? '', state: 'unknown', checks: [], unread: true });
    await look(kit);
    expect((await kit.see('farah', id)).live.build).toEqual({ state: 'unknown', checks: [], unread: true });
    const r = await toRelease(kit, id);
    expect(r.question).toMatchObject({ options: ['It is live and healthy', 'We rolled it back'], text: expect.stringMatching(/cannot see whether it builds/) });
  });

  it('does not keep a person waiting when GitHub hangs', async () => {
    const { id, kit, repo } = await start();
    repo.build = () => new Promise(() => undefined);
    expect((await kit.gate('farah', id, 'Request changes', 'The page has no title yet')).reworkCount).toBe(1);
  });

  it('is looked at when somebody decides, also when nobody looked before', async () => {
    const { id, kit } = await start('failed');
    expect((await kit.tryGate('farah', id, 'Approve and merge')).status).toBe(400);
  });

  it('waits for a build that still runs, and asks for nothing once it passes', async () => {
    const { id, kit, repo } = await start('running');
    const no = await kit.tryGate('farah', id, 'Approve and merge');
    expect([no.status, JSON.stringify(no.body)]).toEqual([400, expect.stringMatching(/still being built/)]);
    repo.checks = () => [vercel('passed')];
    await look(kit);
    expect((await kit.see('farah', id)).live.build?.state).toBe('passed');
    expect((await kit.gate('farah', id, 'Approve and merge')).stepId).toBe('h5');
  });

  it('is decided as before when GitHub cannot say', async () => {
    const { id, kit, repo } = await start();
    repo.refuseChecks = new UpstreamError('github', 'GitHub could not be reached.');
    await look(kit);
    expect((await kit.gate('farah', id, 'Approve and merge')).stepId).toBe('h5');
  });

  it('never shows a link into the project to a seat that may not see the code', async () => {
    const { id, kit } = await start('failed');
    await look(kit);
    expect((await kit.see('asha', id)).live.build).toEqual({ state: 'failed', checks: [{ name: 'Vercel', state: 'failed' }] });
  });
});
