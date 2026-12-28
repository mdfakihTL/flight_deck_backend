import { afterEach, describe, expect, it } from 'vitest';
import { releasePlanProblems, releasePlanText, type ReleasePlan } from '../src/delivery/devops.js';
import { projectLines } from '../src/delivery/projects.js';
import type { ProjectRow } from '../src/delivery/projectRepo.js';
import { placePicked, placeQuestion } from '../src/delivery/runsOn.js';
import { brd, fakeChat, fakeHome, releasePlan, research, sorted } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** Where a project runs: a person says once, every agent knows, and the release steps are for that place. */

let k: Kit;
afterEach(() => k?.app.close());

const newApp = {
  research: { ...research, new_project: true, new_project_name: 'desk-flow', projects: [{ name: 'desk-flow', why: 'New' }] },
  brd: brd({ kind: 'change', fence: { new_table: true, new_column: false, new_repository: true, new_project: true, why: 'It is a new application.' } }), sort: { ...sorted, needs: ['Book a desk'] },
};
const aws = releasePlan as ReleasePlan;
const step = (env: 'dev' | 'uat' | 'prod', what: string) => ({ env, what, who: 'Tech lead', check: 'The page opens', undo: 'Instant Rollback' });
const onVercel: ReleasePlan = {
  ...aws, summary: 'Vercel builds main, and a person promotes it.', changes: [{ service: 'Vercel project', what: 'Connect the repository', kind: 'new', why: 'It runs there' }], database: [{ step: 'Add the table', undo: 'Drop it' }],
  steps: [step('uat', 'Open the preview'), step('prod', 'Promote to Production')], rollback: { when: ['More than 1% of requests fail'], how: ['Instant Rollback to the deployment before'] },
};
const said = async (id: string, text: string) => k.ok('farah', id, 'answer', { text, askedAt: (await k.see('rohan', id)).question?.askedAt ?? 0 });
/** Everybody says yes to a new project up to H2. */
const approved = async (): Promise<string> => {
  k = await floorKit({ codeHomes: { github: fakeHome() } }, fakeChat({ ...newApp, release: (p: string) => (p.includes('runs on Vercel') ? onVercel : { ...aws, database: onVercel.database }) }));
  const { id } = await k.to('h2');
  await k.gate('rohan', id, 'Approve');
  await k.gate('farah', id, 'Approve');
  return id;
};
const release = async (id: string) => {
  await k.ok('kabir', id, 'build');
  await k.ok('kabir', id, 'confirm');
  await k.gate('farah', id, 'Approve and merge');
  await k.gate('ishita', id, 'Accept');
  await k.gate('asha', id, 'Accept');
  await k.gate('kabir', id, 'Release');
  return k.gate('vikram', id, 'Release');
};

describe('where a project runs', () => {
  it('is asked once, after its home, and the release is written for it', async () => {
    const id = await approved();
    let r = await said(id, 'GitHub');
    expect(r.question).toMatchObject({ text: 'Where will “desk-flow” run?', options: ['Vercel', 'In-house AWS'], toRole: 'tech_lead', fixed: true });
    r = await said(id, 'Vercel');
    expect([r.stepId, r.question]).toEqual(['h3', undefined]);
    r = await release(id);
    expect(k.chat.asked('code')[0]).toMatch(/It runs on Vercel/);
    const [prompt = ''] = k.chat.asked('release');
    expect(prompt).toMatch(/runs on Vercel, not on AWS[\s\S]*Auto-assign Custom Production Domains[\s\S]*bom1/);
    expect(prompt).not.toMatch(/ECS service, RDS/);
    expect(r.question?.text).toMatch(/tle\/desk-flow on GitHub[\s\S]*Vercel[\s\S]*How did it go\?/);
    expect(r.question?.options).toEqual(['It is live and healthy', 'We rolled it back']);
    const { rows } = await k.db.query<{ kind: string; body: string }>("SELECT kind, body FROM delivery_documents WHERE request_id = $1 AND kind IN ('release_notes', 'rollback_point') ORDER BY kind", [id]);
    expect(rows[0]?.body).toMatch(/## What changes on Vercel/);
    expect(rows[1]?.body).toMatch(/Vercel keeps/);
    expect(rows.map((d) => d.body).join()).not.toMatch(/tag the image|changes in AWS/);
  });

  it('is asked at the release for a project from before the question, and in-house AWS stays as it was', async () => {
    const id = await approved();
    await said(id, 'GitHub');
    await said(id, 'In-house AWS');
    await k.db.query('UPDATE delivery_projects SET runs_on = NULL');
    await k.db.query("DELETE FROM delivery_questions WHERE decision = 'runs_on'");
    let r = await release(id);
    expect([r.stepId, r.question?.text]).toEqual(['release', 'Where will “desk-flow” run?']);
    // Nothing was written before the answer.
    expect(k.chat.asked('release')).toHaveLength(0);
    r = await said(id, 'In-house AWS');
    expect(r.question?.text).toMatch(/not on a server yet/);
    expect((await k.db.query<{ runs_on: string }>('SELECT runs_on FROM delivery_projects')).rows).toEqual([{ runs_on: 'aws' }]);
    expect(k.chat.asked('release')[0]).toMatch(/ECS service, RDS/);
  });

  it('is settled for every request about the project by the first answer', async () => {
    const id = await approved();
    await said(id, 'GitHub');
    // A second request about it was asked at the same time.
    await k.db.query("INSERT INTO delivery_requests (id, title, source_text, origin, project_id, stage, asked_by_name) SELECT 'REQ-900', 'Bug', 'Bug', 'flightdeck', project_id, 'branch', 'Asha' FROM delivery_requests WHERE id = $1", [id]);
    await k.db.query("INSERT INTO delivery_questions (request_id, stage, round, seq, from_agent, to_role, question, options, decision) SELECT 'REQ-900', stage, round, seq, from_agent, to_role, question, options, decision FROM delivery_questions WHERE request_id = $1 AND decision = 'runs_on'", [id]);
    await said(id, 'Vercel');
    expect((await k.db.query<{ dropped: boolean }>("SELECT dropped FROM delivery_questions WHERE request_id = 'REQ-900'")).rows).toEqual([{ dropped: true }]);
    expect((await k.db.query<{ runs_on: string }>('SELECT runs_on FROM delivery_projects')).rows).toEqual([{ runs_on: 'vercel' }]);
  });

  it('never writes a release for the other place when somebody else’s answer came first', async () => {
    const id = await approved();
    await said(id, 'GitHub');
    await said(id, 'Vercel');
    await k.db.query("UPDATE delivery_projects SET runs_on = NULL");
    // While the plan for Vercel is written, the project gets another answer.
    let n = 0;
    k.chat.set('release', async (p: string) => {
      n += 1;
      if (n === 1) await k.db.query("UPDATE delivery_projects SET runs_on = 'aws'");
      return p.includes('runs on Vercel') ? onVercel : { ...aws, database: onVercel.database };
    });
    const r = await release(id);
    expect(n).toBe(2);
    expect(r.question?.text).toMatch(/not on a server yet/);
    const { rows } = await k.db.query<{ body: string }>("SELECT body FROM delivery_documents WHERE request_id = $1 AND kind = 'release_notes'", [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toMatch(/## What changes in AWS/);
  });

  it('is in the lines every agent reads', () => {
    const row = { id: '1', name: 'desk-flow', about: 'Desks', home: 'github', repo: 'tle/desk-flow', base_branch: 'main', first_request: 'REQ-1', runs_on: null } as unknown as ProjectRow;
    expect(projectLines(row, [], [], true)).not.toMatch(/It runs/);
    expect(projectLines({ ...row, runs_on: 'vercel' }, [], [], true)).toMatch(/It runs on Vercel[\s\S]*no program that keeps running/);
    expect(projectLines({ ...row, runs_on: 'aws' }, [], [], false)).toMatch(/It runs in TLE’s own AWS/);
    expect([placePicked('Vercel'), placePicked('In-house AWS'), placePicked('Somewhere')]).toEqual(['vercel', 'aws', null]);
    // What it costs to choose wrongly is said before the choice.
    expect(placeQuestion('x').why).toMatch(/India/);
  });
});

describe('a release plan for Vercel', () => {
  const fence = { fence: { new_table: true, new_column: false, new_repository: false, new_project: false, why: '' } };
  it('needs a preview and production, and nothing of AWS or outside India', () => {
    expect(releasePlanProblems(onVercel, fence, 'vercel')).toEqual([]);
    expect(releasePlanProblems(onVercel, fence).join()).toMatch(/no step for dev/);
    const no = (p: Partial<ReleasePlan>): string => releasePlanProblems({ ...onVercel, ...p }, fence, 'vercel').join('\n');
    expect(no({ steps: [step('prod', 'Promote'), step('uat', 'Look')] })).toMatch(/must go/);
    expect(no({ steps: [step('prod', 'Promote'), step('prod', 'Look')] })).toMatch(/no step for uat/);
    expect(no({ summary: 'Deploy to ECS behind CloudFront.' })).toMatch(/not on AWS: leave out ECS, CloudFront/);
    expect(no({ cost: 'Functions run in iad1.' })).toMatch(/iad1[\s\S]*bom1/);
    expect(no({ cost: 'The database is in ap-southeast-1.' })).toMatch(/India/);
  });
  it('says so in its text', () => {
    expect(releasePlanText(onVercel, { tests: null, place: 'vercel' })).toMatch(/## What changes on Vercel/);
    expect(releasePlanText(aws, { tests: null })).toMatch(/## What changes in AWS/);
  });
});
