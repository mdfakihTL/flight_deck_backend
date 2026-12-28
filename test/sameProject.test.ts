import { afterEach, describe, expect, it } from 'vitest';
import { findRequest, type RequestRow } from '../src/delivery/deliveryRepo.js';
import { jobFor } from '../src/delivery/jobs/index.js';
import type { JobInput } from '../src/delivery/jobs/job.js';
import { moveRequests, waitsFor } from '../src/delivery/sameProject.js';
import { brd, codeReply, fakeChat, fakeHome, research, sorted } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** One project has one repository, however many requests are about it, and they are built in it one after the other. */

let k: Kit;
afterEach(() => k.app.close());

const newApp = (name = 'desk-flow') => ({
  research: { ...research, new_project: true, new_project_name: name, projects: [{ name, why: 'New' }] },
  brd: brd({ kind: 'change', fence: { new_table: true, new_column: false, new_repository: true, new_project: true, why: 'It is a new application.' } }),
});
const NEEDS = ['Book a desk on a floor plan', 'Book the same desk every week', 'Show how full the office is'];
const say = async (id: string, text: string) => k.ok('farah', id, 'answer', { text, askedAt: (await k.see('rohan', id)).question?.askedAt ?? 0 });
/** Where a new project runs is asked right after its home. That question has its own tests, in runsOn. */
const answer = async (id: string, text: string) => {
  const r = await say(id, text);
  return r.question?.text.startsWith('Where will') ? say(id, 'Vercel') : r;
};
/** What the server does every minute: whoever may go on, goes on. */
const minute = async () => {
  await k.app.delivery.resumeWaiting();
  await k.app.delivery.settle();
};
const approve = async (id: string) => {
  await k.gate('rohan', id, 'Open it');
  await k.gate('rohan', id, 'Approve');
  return k.gate('farah', id, 'Approve');
};
const build = async (id: string) => {
  await k.ok('kabir', id, 'build');
  await k.ok('kabir', id, 'confirm');
  return k.gate('farah', id, 'Approve and merge');
};
const three = async (over: Parameters<typeof fakeChat>[0] = {}): Promise<{ home: ReturnType<typeof fakeHome>; ids: [string, string, string] }> => {
  const home = fakeHome();
  k = await floorKit({ codeHomes: { github: home } }, fakeChat({ ...newApp(), sort: { ...sorted, needs: NEEDS }, ...over }));
  const r = await k.raise();
  await k.ok('asha', r.id, 'pick', { ids: (r.candidates ?? []).map((c) => c.id) });
  const ids = (await k.floor('rohan')).requests.map((x) => x.id).sort() as [string, string, string];
  return { home, ids };
};

describe('several requests from one message, about one new project', () => {
  it('get one question, one repository, and one turn after the other', async () => {
    const { home, ids: [a, b, c] } = await three();
    for (const id of [a, b, c]) await approve(id);
    // Asked once. The others say what they wait for.
    expect(await k.see('rohan', a)).toMatchObject({ stepState: 'question', question: { options: ['GitHub', 'In-house AWS (CodeCommit)'] } });
    for (const id of [b, c]) expect(await k.see('rohan', id)).toMatchObject({ stepId: 'branch', stepState: 'hold', holdReason: `Waits for the answer on ${a}: where the code of “desk-flow” lives. Both go into the same repository.` });

    expect(await answer(a, 'GitHub')).toMatchObject({ stepId: 'h3' });
    await minute();
    await minute();
    expect([...home.repos.keys()]).toEqual(['tle/desk-flow']);
    for (const id of [b, c]) {
      const r = await k.see('rohan', id);
      expect(r).toMatchObject({ stepId: 'branch', stepState: 'hold', holdReason: expect.stringMatching(new RegExp(`^Waits for ${a}, which is being built in the same project, “desk-flow”`)) });
      expect(r.messages.filter((m) => m.text.startsWith('Waits for '))).toHaveLength(2);
      expect(r.messages.some((m) => m.text.includes(`the project “desk-flow”, like ${a}`))).toBe(true);
    }
    expect(home.repos.get('tle/desk-flow')?.branches.size).toBe(1);

    expect((await build(a)).stepId).toBe('h5');
    await minute();
    expect(await k.see('rohan', b)).toMatchObject({ stepId: 'h3', stepState: 'waiting' });
    expect(await k.see('rohan', c)).toMatchObject({ stepState: 'hold', holdReason: expect.stringContaining(`Waits for ${b},`) });
    // From the code the first one merged.
    const theirs = (await k.see('rohan', b)).branch ?? '';
    expect([...(home.repos.get('tle/desk-flow')?.branches.get(theirs)?.keys() ?? [])]).toContain('src/s1/work.ts');
  });

  it('go on when the one before is stopped', async () => {
    const { ids: [a, b, c] } = await three();
    for (const id of [a, b, c]) await approve(id);
    await answer(a, 'GitHub');
    await k.ok('asha', a, 'stop', { reason: 'Not needed any more' });
    await minute();
    await minute();
    expect((await k.see('rohan', b)).stepId).toBe('h3');
    expect((await k.see('rohan', c)).stepState).toBe('hold');
  });

  it('pass one that is on hold and has not begun', async () => {
    const { ids: [a, b, c] } = await three();
    for (const id of [a, b, c]) await approve(id);
    await answer(a, 'GitHub');
    await k.ok('farah', b, 'hold', { on: true });
    await build(a);
    await minute();
    expect(await k.see('rohan', b)).toMatchObject({ stepId: 'branch', stepState: 'hold' });
    expect((await k.see('rohan', c)).stepId).toBe('h3');
    // Resumed, it is the one that waits.
    expect(await k.ok('farah', b, 'hold', { on: false })).toMatchObject({ stepId: 'branch', holdReason: expect.stringContaining(`Waits for ${c},`) });
  });
});

describe('requests from one message that move at the same moment', () => {
  const set = (id: string, what: string) => k.db.query(`UPDATE delivery_requests SET ${what} WHERE id = $1`, [id]);
  const row = async (id: string) => (await findRequest(k.db, id)) as RequestRow;

  it('wait while the answer of the first is being worked on, but not for one that cannot go on', async () => {
    const { ids: [a, b, c] } = await three();
    for (const id of [a, b, c]) await approve(id);
    const wait = async () => waitsFor(k.db, await row(b), 'home');
    expect(await wait()).toContain(`the answer on ${a}`);
    await k.db.query("UPDATE delivery_questions SET answered_at = now(), answer = '{\"selected\":[\"GitHub\"]}' WHERE request_id = $1 AND decision = 'code_home'", [a]);
    expect(await wait()).toContain(`the answer on ${a}`);
    for (const [stuck, well] of [['on_hold = true', 'on_hold = false'], ['agents_on = false', 'agents_on = true'], ['attempts = 3', 'attempts = 0']] as const) {
      await set(a, stuck);
      expect(await wait(), stuck).toBeNull();
      await set(a, well);
    }
  });

  it('are asked once, also when two look at the same time', async () => {
    const { ids: [a, b, c] } = await three();
    await k.ok('farah', a, 'hold', { on: true });
    for (const id of [b, c]) {
      await k.gate('rohan', id, 'Open it');
      await k.gate('rohan', id, 'Approve');
      await set(id, 'agents_on = false');
      await k.gate('farah', id, 'Approve');
    }
    const applies = [];
    for (const id of [b, c]) {
      const request = await row(id);
      const job = await jobFor(k.db, request);
      expect(job?.name).toBe('home');
      applies.push({ id, apply: await job!.run({ db: k.db, request, got: { questions: [] }, project: null, homes: {} } as unknown as JobInput) });
      await set(id, 'agents_on = true');
    }
    for (const { id, apply } of applies) await k.db.transaction(async (tx) => apply(tx, (await findRequest(tx, id, true)) as RequestRow));
    expect((await k.db.query("SELECT request_id FROM delivery_questions WHERE decision = 'code_home'")).rows).toEqual([{ request_id: b }]);
  });

  it('take turns: one that is being prepared comes first, one that is stuck does not', async () => {
    const { ids: [a, b, c] } = await three();
    for (const id of [a, b, c]) await approve(id);
    await answer(a, 'GitHub');
    await minute();
    await minute();
    await set(a, "stage = 'closed'");
    const wait = async (id: string) => waitsFor(k.db, await row(id), 'branch');
    // The older one goes first, unless the younger one is at it already.
    expect([await wait(b), await wait(c)]).toEqual([null, expect.stringContaining(`Waits for ${b},`)]);
    await set(c, 'busy_since = now()');
    expect(await wait(b)).toContain(`Waits for ${c},`);
    // The server stopped in the middle of that job: nobody is at it, and they must not wait for each other.
    await set(c, "busy_since = now() - interval '1 day'");
    expect([await wait(b), await wait(c)]).toEqual([null, expect.stringContaining(`Waits for ${b},`)]);
    await set(c, 'busy_since = NULL');
    for (const stuck of ['on_hold = true', 'agents_on = false', 'attempts = 3']) {
      await set(b, stuck);
      expect(await wait(c), stuck).toBeNull();
      await set(b, 'on_hold = false, agents_on = true, attempts = 0');
    }
    // Code that is not merged yet does count, and people read what to do.
    await set(b, "stage = 'build', branch = 'feature/b', on_hold = true");
    expect(await wait(c)).toBe(`Waits for ${b}, which is on hold in the same project, “desk-flow”. When that is resumed and merged, or stopped, this one goes on.`);
  });

  it('are asked whether it is the same project when their names differ', async () => {
    const { home, ids: [a, b] } = await three({ research: (p: string) => ({ ...newApp(/<request>\s*(.+)/.exec(p)?.[1]?.trim() === NEEDS[1] ? 'desk-booking' : 'desk-flow').research }) });
    await approve(a);
    await answer(a, 'GitHub');
    await build(a);
    await approve(b);
    expect(await k.see('rohan', b)).toMatchObject({ stepState: 'question', question: { options: ['The same project: “desk-flow”', 'GitHub', 'In-house AWS (CodeCommit)'], text: expect.stringContaining(`“desk-booking”`) } });
    expect((await answer(b, 'The same project: “desk-flow”')).stepId).toBe('h3');
    expect([...home.repos.keys()]).toEqual(['tle/desk-flow']);
  });
});

describe('another message about a project that is here already', () => {
  const two = async (choice: string) => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp()));
    const first = await k.to('h3');
    await answer(first.id, 'GitHub');
    await build(first.id);
    const second = await k.to('h3');
    expect(second).toMatchObject({ stepState: 'question', question: { options: ['The same project: “desk-flow”', 'GitHub', 'In-house AWS (CodeCommit)'], text: expect.stringContaining('here already') } });
    return { home, first, second: await answer(second.id, choice) };
  };

  it('works in it when a person says it is the same one', async () => {
    const { home, second } = await two('The same project: “desk-flow”');
    expect(second.stepId).toBe('h3');
    expect([...home.repos.keys()]).toEqual(['tle/desk-flow']);
  });

  it('gets its own only when a person says it is a new one', async () => {
    const { home, second } = await two('GitHub');
    expect(second.stepId).toBe('h3');
    expect([...home.repos.keys()]).toEqual(['tle/desk-flow', 'tle/desk-flow-2']);
  });
});

describe('an answer that does not hold any more', () => {
  it('is asked again once, and the new answer counts', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp()));
    const r = await k.to('h3');
    await k.db.query("UPDATE delivery_questions SET answered_at = now(), answer = '{\"selected\":[\"The same project: “gone”\"]}' WHERE request_id = $1 AND decision = 'code_home'", [r.id]);
    await minute();
    expect(await k.see('rohan', r.id)).toMatchObject({ stepState: 'question', question: { options: ['GitHub', 'In-house AWS (CodeCommit)'] } });
    expect((await answer(r.id, 'GitHub')).stepId).toBe('h3');
    expect([...home.repos.keys()]).toEqual(['tle/desk-flow']);
  });
});

describe('moving requests that got repositories of their own', () => {
  it('puts them in the one project, at the branch step, and keeps what was approved', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp()));
    const first = await k.to('h3');
    await answer(first.id, 'GitHub');
    const other = await k.to('h3');
    await answer(other.id, 'GitHub');
    await k.ok('kabir', other.id, 'build');
    expect((await k.ok('kabir', other.id, 'confirm')).stepId).toBe('h4');
    await k.ok('farah', other.id, 'hold', { on: true });

    expect(await moveRequests(k.db, 'desk-flow', [other.id])).toEqual({ project: 'desk-flow', moved: [other.id], held: [other.id], left: ['tle/desk-flow-2'] });
    await minute();
    // Whoever put it on hold decides when it goes on.
    expect(await k.see('rohan', other.id)).toMatchObject({ stepId: 'branch', stepState: 'hold', holdReason: expect.stringContaining('Held by') });
    await k.ok('farah', other.id, 'hold', { on: false });
    const r = await k.see('rohan', other.id);
    expect(r).toMatchObject({ stepId: 'branch', stepState: 'hold', holdReason: expect.stringContaining(`Waits for ${first.id},`) });
    expect(r.branch).toBeUndefined();
    expect(r.live.stories.map((s) => s.status)).toEqual(['todo', 'todo']);
    expect(r.artifacts.filter((a) => a.kind === 'spec')).toHaveLength(1);
    expect((await k.db.query('SELECT name FROM delivery_projects ORDER BY id')).rows).toEqual([{ name: 'desk-flow' }]);

    await build(first.id);
    await minute();
    expect(await k.see('rohan', other.id)).toMatchObject({ stepId: 'h3' });
    expect(home.repos.get('tle/desk-flow')?.branches.size).toBeGreaterThanOrEqual(2);
    // It starts from what the first one merged, so it writes files of its own.
    k.chat.set('code', (p) => codeReply(p).replaceAll('src/s', 'src/other-s'));
    expect((await build(other.id)).stepId).toBe('h5');
    expect([...(home.repos.get('tle/desk-flow')?.files.keys() ?? [])]).toEqual(expect.arrayContaining(['src/s1/work.ts', 'src/other-s1/work.ts']));
  });

  it('changes nothing when one of them cannot move', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp()));
    const first = await k.to('h3');
    await answer(first.id, 'GitHub');
    const other = await k.to('h3');
    await answer(other.id, 'GitHub');
    const early = await k.raise();
    await expect(moveRequests(k.db, 'desk-flow', [other.id, early.id])).rejects.toThrow(/REQ-1003 is at/);
    await expect(moveRequests(k.db, 'desk-flow', [other.id, 'REQ-9999'])).rejects.toThrow(/no request REQ-9999/);
    await expect(moveRequests(k.db, 'desk-flow', [other.id, first.id])).rejects.toThrow(/REQ-1001 is in “desk-flow” already/);
    await expect(moveRequests(k.db, 'nope', [other.id])).rejects.toThrow(/no project “nope”/);
    expect((await k.see('rohan', other.id)).stepId).toBe('h3');
    // Merged once and sent back: part of it lives in its own repository.
    await k.db.query("INSERT INTO delivery_code (request_id, story_ref, version, status, asked_by_name) VALUES ($1, 'S1', 1, 'approved', 'Kabir')", [other.id]);
    await expect(moveRequests(k.db, 'desk-flow', [other.id])).rejects.toThrow(/part of REQ-1002 is merged/);
    expect((await k.db.query('SELECT name FROM delivery_projects ORDER BY id')).rows).toEqual([{ name: 'desk-flow' }, { name: 'desk-flow-2' }]);
  });
});
