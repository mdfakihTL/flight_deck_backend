import { afterEach, describe, expect, it } from 'vitest';
import { pickedIn, keepsTogether } from '../src/jira/commands.js';
import { ASKED, fakeChat, sorted } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** One message, several needs: the person who asked may keep them in one request. */

let k: Kit;
afterEach(() => k?.app.close());
const NEEDS = ['Sign in with a demo account', 'Show who is signed in', 'Put it on Vercel'];
const raised = async (needs = NEEDS) => {
  k = await floorKit({}, fakeChat({ sort: { ...sorted, title: 'Login and hosting', needs } }));
  return k.raise();
};
const all = async () => (await k.floor('rohan')).requests;

describe('needs that belong together', () => {
  it('stay in one request, with all of them in its words', async () => {
    let r = await raised();
    expect(r.live.canKeepTogether).toBe(true);
    const { title } = r;
    r = await k.ok('asha', r.id, 'pick', { ids: (r.candidates ?? []).slice(0, 2).map((c) => c.id), together: true });
    expect(r).toMatchObject({ stepId: 'h1', title, live: { canKeepTogether: false } });
    expect(await all()).toHaveLength(1);
    const { rows: [row] } = await k.db.query<{ source_text: string }>('SELECT source_text FROM delivery_requests WHERE id = $1', [r.id]);
    expect(row?.source_text).toMatch(/1\. Sign in with a demo account\n2\. Show who is signed in\n\nFrom the message:\n/);
    expect(row?.source_text).toContain(ASKED);
    // What was not ticked is not asked for: the agents are told so.
    expect(row?.source_text.split('From the message:')[0]).not.toContain('Vercel');
    expect(k.chat.asked('research')[0]).toContain('2. Show who is signed in');
    expect(r.messages.some((m) => /kept together in one request/i.test(m.text))).toBe(true);
  });

  it('are split as before without the choice', async () => {
    const r = await raised();
    await k.ok('asha', r.id, 'pick', { ids: (r.candidates ?? []).map((c) => c.id) });
    expect(await all()).toHaveLength(3);
  });

  it('are only asked about when there are several', async () => {
    let r = await raised([NEEDS[0] ?? '']);
    expect(r.live.canKeepTogether).toBe(false);
    r = await k.ok('asha', r.id, 'pick', { ids: (r.candidates ?? []).map((c) => c.id), together: true });
    expect(r.stepId).toBe('h1');
  });

  it('can be kept together from Jira', () => {
    const c = ['a', 'b', 'c'].map((id) => ({ id, text: id, tag: 'new' as const, evidence: '', picked: true }));
    expect([keepsTogether('1 3 together'), keepsTogether('1, 2, together.'), keepsTogether('1 3')]).toEqual([true, true, false]);
    expect(pickedIn('1 3 together', c)).toEqual(['a', 'c']);
    expect(pickedIn('1 2 and 3 Together', c)).toEqual(['a', 'b', 'c']);
    expect(pickedIn('together', c)).toBeNull();
  });
});
