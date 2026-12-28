import { afterEach, describe, expect, it } from 'vitest';
import type { Scan } from '../src/delivery/devops.js';
import { releasePlanText, seriousOf } from '../src/delivery/devops.js';
import type { RequestRow } from '../src/delivery/deliveryRepo.js';
import { gateText } from '../src/jira/texts.js';
import { fakeChat, fakeRepo, releasePlan } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

let k: Kit | undefined;
afterEach(async () => {
  await k?.app.close();
  k = undefined;
});

const QUOTE = 'export function work(): boolean {';
const finding = (severity: 'critical' | 'high' | 'medium' | 'low', problem: string) => ({ severity, file: 'src/s1/work.ts', quote: QUOTE, problem, fix: 'Check the signature.' });
const scan = (...findings: object[]) => ({ findings, summary: 'Read in full.' });
const OPEN_DOOR = finding('critical', 'Anybody can sign in with a made-up token.');
const SMALL = finding('low', 'The list has no page size.');

describe('a review with serious security findings', () => {
  it('is not approved without a reason, and the reason is kept', async () => {
    k = await floorKit({}, fakeChat({ scan: scan(OPEN_DOOR, SMALL) }));
    let r = await k.to('h4');
    // Only the serious ones, and without the code itself.
    expect(r.live.serious).toEqual([{ severity: 'critical', file: 'src/s1/work.ts', problem: 'Anybody can sign in with a made-up token.' }]);

    for (const note of ['', 'Good', '   ok ok   ']) {
      const no = await k.tryGate('farah', r.id, 'Approve and merge', note);
      expect(no.status).toBe(400);
      expect(JSON.stringify(no.body)).toMatch(/1 serious finding[^s]/);
    }
    r = await k.see('rohan', r.id);
    expect(r).toMatchObject({ stepId: 'h4', approvals: [] });

    r = await k.gate('farah', r.id, 'Approve and merge', 'It is a trial with made-up data only.');
    expect(r.stepId).toBe('h5');
    expect(r.messages.some((m) => m.text.includes('It is a trial with made-up data only.'))).toBe(true);
    // The gate is behind it: the card has nothing to warn about any more.
    expect(r.live.serious).toEqual([]);
  });

  it('goes back as before, and once they are fixed no reason is asked for', async () => {
    k = await floorKit({}, fakeChat({ scan: (_p: string, n: number) => (n === 1 ? scan(OPEN_DOOR) : scan(SMALL)) }));
    let r = await k.to('h4');
    r = await k.gate('farah', r.id, 'Request changes', 'Check the signature');
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 1, live: { serious: [] } });
    expect((await k.gate('farah', r.id, 'Approve and merge')).stepId).toBe('h5');
  });

  it('holds for a change that was read before the list was kept', async () => {
    k = await floorKit({}, fakeChat({ scan: scan(OPEN_DOOR, finding('high', 'The list shows every booking.')) }));
    let r = await k.to('h4');
    await k.db.query("UPDATE delivery_requests SET facts = facts - 'serious' WHERE id = $1", [r.id]);
    expect((await k.see('farah', r.id)).live.serious).toHaveLength(2);
    const no = await k.tryGate('farah', r.id, 'Approve and merge');
    expect([no.status, JSON.stringify(no.body)]).toEqual([400, expect.stringContaining('2 serious findings')]);
    r = await k.gate('farah', r.id, 'Approve and merge', 'It is a trial with made-up data only.');
    expect(r.stepId).toBe('h5');
  });

  it('counts a password in the code as serious, and says a refusal to a wrong person first', async () => {
    const found: Scan = { findings: [], summary: 'x', secrets: ['.env.local'], unread: [] };
    expect(seriousOf(found)).toEqual([{ severity: 'critical', file: '.env.local', problem: expect.stringContaining('password or a key') }]);
    k = await floorKit({}, fakeChat({ scan: scan(OPEN_DOOR) }));
    const r = await k.to('h4');
    expect((await k.tryGate('kabir', r.id, 'Approve and merge')).status).toBe(403);
  });

  it('says so on the item in Jira', () => {
    const at = (serious: object[]): string =>
      gateText({ id: 'REQ-1', stage: 'h4', approvals: [], candidates: [], pull_url: null, facts: { serious } } as unknown as RequestRow, 'H4', { of: () => undefined, files: [] }, [], null);
    expect(at([{ severity: 'high', file: 'a.ts', problem: 'x' }])).toMatch(/1 serious finding[\s\S]*`\/approve` and the reason/);
    expect(at([])).not.toMatch(/serious/);
  });
});

describe('the release', () => {
  it('names where the code is, and that people put it on a server', async () => {
    const host = fakeRepo('tle/deskflow');
    k = await floorKit({ codeHost: host });
    let r = await k.to('h4');
    r = await k.gate('farah', r.id, 'Approve and merge');
    r = await k.ok('kabir', r.id, 'answer', { text: 'It is merged', askedAt: r.question?.askedAt ?? 0 });
    await k.gate('ishita', r.id, 'Accept');
    await k.gate('asha', r.id, 'Accept');
    await k.gate('kabir', r.id, 'Release');
    r = await k.gate('vikram', r.id, 'Release');
    expect(r.question?.text).toMatch(/tle\/deskflow on GitHub/);
    expect(r.question?.text).toMatch(/not on a server yet/);
    expect(r.question?.text).not.toMatch(/AWS/);
  });

  it('works without a repository too', async () => {
    k = await floorKit();
    const r = await k.to('live');
    const asked = r.messages.find((m) => m.text.includes('not on a server yet'));
    expect(asked?.text).not.toMatch(/GitHub|undefined/);
  });

  it('puts the same in the release notes', () => {
    const plan = releasePlan as Parameters<typeof releasePlanText>[0];
    expect(releasePlanText(plan, { tests: null, code: 'tle/deskflow on GitHub' })).toMatch(/The code is in tle\/deskflow on GitHub\. FlightDeck does not put it on a server/);
    expect(releasePlanText(plan, { tests: null })).toMatch(/> FlightDeck does not put it on a server/);
  });
});
