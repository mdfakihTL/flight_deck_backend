import { afterEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '../src/radar/upstream.js';
import { brd, checkReply, fakeChat, fakeHome, fakeRepo, readiness, research, sorted } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

let k: Kit;
afterEach(async () => {
  await k.app.close();
});
const kinds = (r: { artifacts: { kind: string }[] }): string[] => r.artifacts.map((a) => a.kind);
const say = async (who: 'asha' | 'rohan' | 'kabir' | 'farah', id: string, text: string) => k.ok(who, id, 'answer', { text, askedAt: (await k.see('rohan', id)).question?.askedAt ?? 0 });
/** Where a new project runs is asked right after its home. That question has its own tests, in runsOn. */
const answer: typeof say = async (who, id, text) => {
  const r = await say(who, id, text);
  return r.question?.text.startsWith('Where will') ? say(who, id, 'Vercel') : r;
};

describe('one request, from a message to live', () => {
  it('walks all fifteen steps, with an agent at each and a person at every gate', async () => {
    k = await floorKit();
    let r = await k.raise();
    expect(r).toMatchObject({ stepId: 'h0', stepState: 'waiting', status: 'captured', requesterId: 'asha', dept: 'ops', title: 'Fee reminder on WhatsApp' });
    expect(r.candidates).toMatchObject([{ tag: 'new', picked: true }]);

    r = await k.ok('asha', r.id, 'pick', { ids: r.candidates?.map((c) => c.id) });
    expect(r).toMatchObject({ stepId: 'h1', status: 'tbd' });
    expect(kinds(r)).toEqual(['candidates', 'tdrf_item']);

    r = await k.gate('rohan', r.id, 'Open it');
    expect(r).toMatchObject({ stepId: 'h2', status: 'spec_draft' });
    expect(kinds(r)).toEqual(['candidates', 'tdrf_item', 'brd', 'acceptance', 'mockup', 'spec', 'test_plan', 'hidden_tests']);

    // Two signatures: the first one alone opens nothing.
    r = await k.gate('rohan', r.id, 'Approve');
    expect(r).toMatchObject({ stepId: 'h2', approvals: [{ signatureKey: 'business', personaId: 'rohan' }] });
    r = await k.gate('farah', r.id, 'Approve');
    expect(r).toMatchObject({ stepId: 'h3', status: 'branch_ready', branch: `feature/${r.id.toLowerCase()}-fee-reminder-on-whatsapp` });

    r = await k.ok('kabir', r.id, 'build');
    expect(r).toMatchObject({ stepId: 'h3', awaitingConfirm: true, builderId: 'kabir' });
    expect(r.messages.at(-1)).toMatchObject({ type: 'READBACK', from: 'coding', to: 'kabir' });
    expect(k.chat.asked('code')).toHaveLength(0);
    r = await k.ok('kabir', r.id, 'confirm');
    expect(r).toMatchObject({ stepId: 'h4', status: 'in_review', buildWay: 'B' });
    expect(k.chat.asked('code')).toHaveLength(2);

    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'h5', status: 'in_uat' });
    expect(kinds(r)).toEqual(expect.arrayContaining(['code_diff', 'agent_prompts', 'scan_summary', 'test_report', 'uat_guide']));

    await k.gate('ishita', r.id, 'Accept');
    r = await k.gate('asha', r.id, 'Accept');
    expect(r.stepId).toBe('h6');
    await k.gate('kabir', r.id, 'Release');
    r = await k.gate('vikram', r.id, 'Release');
    // Nothing here can reach AWS, so it is live only when a person says so.
    expect(r).toMatchObject({ stepId: 'release', stepState: 'question', question: { fromAgentId: 'devops', toRole: 'developer' } });
    r = await answer('kabir', r.id, 'It is live and healthy');
    expect(r).toMatchObject({ stepId: 'close', status: 'closed', stepState: 'done', outcome: 'Released and closed' });
    expect(kinds(r)).toEqual(expect.arrayContaining(['rollback_point', 'release_notes']));

    // Every agent and subagent of the pipeline had its part.
    const { rows } = await k.db.query<{ agent: string }>('SELECT DISTINCT agent FROM delivery_runs ORDER BY agent');
    expect(rows.map((x) => x.agent)).toEqual(['brd-check', 'build-selfdiff', 'coding', 'coding-engine', 'context-agent', 'devops', 'dup-finder', 'hidden-test-writer', 'intake', 'mockup-maker', 'plain-writer', 'release-scribe', 'requirements', 'scan-explainer', 'specs', 'testing', 'uat-guide', 'uxui']);
    expect(r.cost).toBeGreaterThan(0);
  });

  it('splits a message: each picked need has a case file of its own', async () => {
    k = await floorKit({}, fakeChat({ sort: { ...sorted, needs: ['Send a WhatsApp reminder', 'Export the list to Excel', 'Print receipts'] } }));
    const r = await k.raise();
    const [a, b] = r.candidates ?? [];
    await k.ok('asha', r.id, 'pick', { ids: [a?.id, b?.id] });
    const all = (await k.floor('rohan')).requests;
    expect(all.map((x) => [x.title, x.stepId]).sort()).toEqual([['Export the list to Excel', 'h1'], ['Send a WhatsApp reminder', 'h1']]);
    expect(all.find((x) => x.id !== r.id)?.messages[0]?.text).toBe(`Split from ${r.id}: its own case file from this moment.`);
  });

  it('answers a question, and takes a bug straight to a fix', async () => {
    k = await floorKit({}, fakeChat({ sort: { kind: 'question', title: 'Where are receipts', needs: [], answer: 'Under Payments, Receipts.', answered: true } }));
    const q = await k.raise('asha', { text: 'Where can learners download receipts?' });
    expect(q).toMatchObject({ kind: 'question', status: 'closed', outcome: 'Answered from the knowledge base', stepId: 'intake' });
    expect(q.messages.some((m) => m.text === 'Answered from the knowledge base: Under Payments, Receipts.')).toBe(true);
    k.chat.set('sort', { kind: 'bug', title: 'Wrong total', needs: ['The total on the receipt is wrong'], answer: '', answered: false });
    const bug = await k.raise('asha', { text: 'The total on the receipt is wrong when there is a late fee.' });
    expect(bug).toMatchObject({ kind: 'bug', stepId: 'h3', branch: expect.stringMatching(/^fix\//) });
    await k.ok('kabir', bug.id, 'build');
    expect(await k.ok('kabir', bug.id, 'confirm')).toMatchObject({ stepId: 'h4' });
  });

  it('joins a request that was made before', async () => {
    k = await floorKit();
    const first = await k.to('h1');
    k.chat.set('duplicates', { needs: [{ n: 1, tag: 'requested', same_as: first.id, evidence: 'The same reminder' }] });
    const again = await k.raise();
    expect(again.candidates).toMatchObject([{ tag: 'requested', picked: false }]);
    // Asha may not be told what others asked, only that somebody did; her own she may.
    expect(await k.ok('asha', again.id, 'pick', { ids: [again.candidates?.[0]?.id] })).toMatchObject({ status: 'closed', outcome: `Joined ${first.id}`, stepId: 'h0' });
    expect((await k.see('rohan', first.id)).messages.at(-1)?.text).toContain('asked for this too');
  });
});

describe('agents that ask, and people who send work back', () => {
  it('stops for one answer, and goes on from it', async () => {
    k = await floorKit({}, fakeChat({ research: (_p: string, n: number) => (n === 1 ? { ...research, question: { text: 'Which branches is it for?', why: 'It changes who gets one', options: ['All', 'Pune'] } } : research) }));
    let r = await k.raise();
    r = await k.ok('asha', r.id, 'pick', { ids: [r.candidates?.[0]?.id] });
    expect(r).toMatchObject({ stepId: 'research', stepState: 'question', question: { toRole: 'requester', options: ['All', 'Pune'] } });
    // The agent reads the answer itself, so any words will do.
    expect(r.question).not.toHaveProperty('fixed');
    expect((await k.act('farah', r.id, 'answer', { text: 'All', askedAt: r.question?.askedAt })).status).toBe(403);
    r = await answer('asha', r.id, 'Pune');
    expect(r.stepId).toBe('h1');
    expect(k.chat.asked('research')[1]).toContain('Pune');
  });

  it('writes the BRD again when it is not ready, and again when people ask', async () => {
    k = await floorKit({}, fakeChat({ readiness: (_p: string, n: number) => readiness(n === 1 ? ['users', 'data', 'numbers'] : []) }));
    let r = await k.to('h2');
    expect(k.chat.asked('brd')).toHaveLength(2);
    expect(k.chat.asked('brd')[1]).toContain('Every field has a source');
    expect((await k.tryGate('farah', r.id, 'Ask for changes')).body.error?.message).toContain('Say why');
    r = await k.gate('farah', r.id, 'Ask for changes', 'Keep the messages for a year');
    expect(r).toMatchObject({ stepId: 'h2', reworkCount: 1, approvals: [] });
    expect(k.chat.asked('spec').at(-1)).toContain('Keep the messages for a year');
    expect(r.artifacts.filter((a) => a.kind === 'brd').map((a) => a.version)).toEqual(['v1', 'v2']);
  });

  it('sends failing code back by itself twice, and then a person decides', async () => {
    k = await floorKit({}, fakeChat({ check: (p: string) => checkReply(p, ['T2']) }));
    let r = await k.to('h4');
    for (const round of [1, 2]) {
      r = await k.gate('farah', r.id, 'Approve and merge');
      expect(r).toMatchObject({ stepId: 'h4', reworkCount: round });
    }
    // The builder hears what is wrong, never the hidden test that found it.
    const again = k.chat.asked('code').at(-1) ?? '';
    expect(again).toContain('A paid fee still gets a message.');
    expect(again).not.toContain('hidden case of a paid fee');
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'test', stepState: 'question', question: { toRole: 'tech_lead' } });
    r = await answer('farah', r.id, 'Let QA judge it in UAT');
    expect(r.stepId).toBe('h5');
    k.chat.set('check', (p: string) => checkReply(p));
    r = await k.gate('asha', r.id, 'Found a problem', 'The date is a day late');
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 3 });
    expect(k.chat.asked('code').at(-1)).toContain('The date is a day late');
  });

  it('lets a developer build it by hand', async () => {
    const host = fakeRepo();
    k = await floorKit({ codeHost: host });
    let r = await k.to('h3');
    const branch = r.branch ?? '';
    expect([...(host.branches.get(branch)?.keys() ?? [])].filter((p) => p.startsWith('.pipeline/'))).toHaveLength(7);
    expect([...(host.branches.get(branch) ?? [])].some(([, text]) => text.includes('hidden case of a paid fee'))).toBe(false);
    r = await k.ok('kabir', r.id, 'build-myself');
    expect(r).toMatchObject({ stepId: 'build', buildWay: 'A', live: { byHand: true } });
    expect((await k.ok('kabir', r.id, 'pushed')).stepId).toBe('build'); // nothing is on the branch yet
    host.branches.get(branch)?.set('src/s1/work.ts', 'export function work(): boolean {\n  return true;\n}\n');
    host.branches.get(branch)?.set('src/s2/work.ts', 'export function work(): boolean {\n  return true;\n}\n');
    r = await k.ok('kabir', r.id, 'pushed');
    expect(r.stepId).toBe('h4');
    expect((await k.see('kabir', r.id)).live.pullUrl).toContain('/pull/');
    expect(r.live.pullUrl).toBeUndefined(); // a product owner sees no code
    expect([...(host.branches.get(branch)?.keys() ?? [])].some((p) => p.startsWith('.pipeline/'))).toBe(false);
    // The team's own repository: people merge there.
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'test', stepState: 'question' });
    expect(host.merged).toEqual([]);
    expect((await answer('kabir', r.id, 'It is merged')).stepId).toBe('h5');
  });
});

describe('a new project', () => {
  const newApp = { research: { ...research, new_project: true, new_project_name: 'visitor-log', projects: [{ name: 'visitor-log', why: 'New' }] }, brd: brd({ kind: 'change', fence: { new_table: true, new_column: false, new_repository: true, new_project: true, why: 'An app of its own.' } }) };

  it('asks the tech lead where its code lives, makes the repository, and merges there', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp));
    let r = await k.to('h3');
    expect(r).toMatchObject({ stepId: 'branch', stepState: 'question', question: { toRole: 'tech_lead', options: ['GitHub', 'In-house AWS (CodeCommit)'], fixed: true } });
    expect(home.repos.size).toBe(0);
    r = await answer('farah', r.id, 'GitHub');
    expect(r.stepId).toBe('h3');
    const repo = home.repos.get('tle/visitor-log');
    await k.ok('kabir', r.id, 'build');
    r = await k.ok('kabir', r.id, 'confirm');
    expect(repo?.merged).toEqual([]);
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r.stepId).toBe('h5');
    expect(repo?.merged).toEqual([r.branch]);
    expect([...(repo?.files.keys() ?? [])].sort()).toEqual(['README.md', 'src/s1/work.test.ts', 'src/s1/work.ts', 'src/s2/work.test.ts', 'src/s2/work.ts']);
    // A problem found after the merge goes on a branch of its own.
    k.chat.set('code', (p: string) => `${JSON.stringify({ summary: 'Fixed.', notes: [], covers: [{ criterion: 1, test: 'fix works' }], packages: [] })}\n=== FILE new src/fix-${/^(S\d)/m.exec(p)?.[1]}.test.ts ===\nit('fix works', () => expect(1).toBe(1));\n=== END FILE ===`);
    r = await k.gate('ishita', r.id, 'Found a problem', 'The list is empty');
    expect(r).toMatchObject({ stepId: 'h4', branch: expect.stringMatching(/^fix\/.*-1$/) });
  });

  it('asks a person when the repository will not take the merge', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp));
    let r = await k.to('h3');
    r = await answer('farah', r.id, 'GitHub');
    await k.ok('kabir', r.id, 'build');
    r = await k.ok('kabir', r.id, 'confirm');
    const repo = home.repos.get('tle/visitor-log');
    if (repo) repo.refuseMerge = new UpstreamError('github', 'GitHub would not merge it: a conflict.', 405);
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'test', stepState: 'question' });
    expect(r.question?.text).toContain('would not merge it');
  });

  it('merges only what was reviewed: a push after the review is read and reviewed again', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp));
    let r = await k.to('h3');
    r = await answer('farah', r.id, 'GitHub');
    await k.ok('kabir', r.id, 'build');
    r = await k.ok('kabir', r.id, 'confirm');
    const repo = home.repos.get('tle/visitor-log');
    repo?.branches.get(r.branch ?? '')?.set('src/late.ts', 'export const late = 1;\n');
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r).toMatchObject({ stepId: 'h4', approvals: [] });
    expect(repo?.merged).toEqual([]);
    expect(r.artifacts.filter((a) => a.kind === 'code_diff').at(-1)?.version).toBe('v2');
    k.chat.set('check', (p: string) => ({ results: [...p.matchAll(/^(T\d+) \(/gm)].map((m) => ({ test: m[1], verdict: 'met', file: 'src/s1/work.ts', quote: 'export function work(): boolean {', why: 'The code does it.' })), security: [], unasked: [], summary: 'Read in full.' }));
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect([r.stepId, r.stepState, r.holdReason, r.question?.text]).toEqual(['h5', 'waiting', undefined, undefined]);
    expect(repo?.merged).toEqual([r.branch]);
  });

  it('a fix after the merge may send only what changed: the tests it wrote before are in the repository', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp));
    let r = await k.to('h3');
    r = await answer('farah', r.id, 'GitHub');
    await k.ok('kabir', r.id, 'build');
    await k.ok('kabir', r.id, 'confirm');
    // One round at the review, so there is a version nobody checked before the one that is merged.
    await k.gate('farah', r.id, 'Request changes', 'Use one plain function');
    r = await k.gate('farah', r.id, 'Approve and merge');
    expect(r.stepId).toBe('h5');
    const before = k.chat.asked('code').length;
    k.chat.set('code', (p: string) => {
      const ref = (/^(S\d+): /m.exec(p)?.[1] ?? 'S1').toLowerCase();
      return `${JSON.stringify({ summary: 'Checks the signature.', notes: [], covers: [{ criterion: 1, test: `${ref} works` }], packages: [] })}\n=== FILE change src/${ref}/work.ts ===\nexport function work(): boolean {\n  return 1 === 1;\n}\n=== END FILE ===`;
    });
    r = await k.gate('ishita', r.id, 'Found a problem', 'Anybody can sign in');
    expect(r).toMatchObject({ stepId: 'h4', reworkCount: 2 });
    // What was merged is still on the branch, also what a round before the merge had added.
    const files = home.repos.get('tle/visitor-log')?.branches.get(r.branch ?? '');
    expect([...(files?.keys() ?? [])]).toEqual(expect.arrayContaining(['src/s1/work.ts', 'src/s1/work.test.ts', 'src/s2/work.test.ts']));
    expect(files?.get('src/s1/work.ts')).toContain('1 === 1');
    // One answer for each story: none was refused.
    const asked = k.chat.asked('code').slice(before);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain('is merged');
  });

  it('leaves the merge to a person when it could not read a file, and says which', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp));
    let r = await k.to('h3');
    r = await answer('farah', r.id, 'GitHub');
    await k.ok('kabir', r.id, 'build-myself');
    const repo = home.repos.get('tle/visitor-log');
    repo?.branches.get(r.branch ?? '')?.set('src/s1/work.ts', 'export function work(): boolean {\n  return true;\n}\n').set('config/key.pem', 'secret');
    repo?.closed.add('config/key.pem');
    r = await k.ok('kabir', r.id, 'pushed');
    expect(r.artifacts.find((a) => a.kind === 'scan_summary')?.preview).toContain('Secrets: found in 1');
    // Something that looks like a password is serious, so the yes needs its reason.
    expect((await k.tryGate('farah', r.id, 'Approve and merge')).status).toBe(400);
    r = await k.gate('farah', r.id, 'Approve and merge', 'The key is a sample from the manual');
    expect(r).toMatchObject({ stepId: 'test', stepState: 'question' });
    expect(r.question?.text).toContain('config/key.pem');
    expect(repo?.merged).toEqual([]);
  });

  it('knows a merge that went through although nobody wrote it down', async () => {
    const home = fakeHome();
    k = await floorKit({ codeHomes: { github: home } }, fakeChat(newApp));
    let r = await k.to('h3');
    r = await answer('farah', r.id, 'GitHub');
    await k.ok('kabir', r.id, 'build');
    r = await k.ok('kabir', r.id, 'confirm');
    home.repos.get('tle/visitor-log')?.merged.push(r.branch ?? '');
    expect((await k.gate('farah', r.id, 'Approve and merge')).stepId).toBe('h5');
  });
});
