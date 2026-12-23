import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { createCodeCommitHome } from '../src/delivery/codeCommitHome.js';
import type { CodeHome } from '../src/delivery/codeHost.js';
import type { Crew } from '../src/delivery/crew.js';
import type { RequestDetail } from '../src/delivery/view.js';
import type { ProjectMemoryClient } from '../src/radar/projectMemory.js';
import { UpstreamError } from '../src/radar/upstream.js';
import { analysis, ASKED, blockingQuestion, clearRequests, codeReply, fakeChat, releasePlan, type FakeChat } from './deliveryFakes.js';
import { fakeCodeCommit, type FakeCodeCommit } from './fakeCodeCommit.js';
import { addUser, call, login, testApp, testDb, type Answer } from './helpers.js';

/** A new project from the question "GitHub or in-house AWS?" to its code in that place, and the next request that finds it there. */

const PASSWORD = 'correct-horse-battery';
const PEOPLE = [['asha', 'requester'], ['rohan', 'product_owner'], ['kabir', 'developer'], ['farah', 'tech_lead']] as const;
const ID = 'REQ-1001';
const AWS = 'In-house AWS (CodeCommit)';
const NO_FENCE = { new_table: false, new_column: false, new_repository: false, new_project: false, why: '' };
const NEW_APP = { kind: 'new_app', new_project_name: 'visitor-log', summary: 'An app for visitors at the front desk.', fence: { ...NO_FENCE, new_project: true, new_repository: true }, screens: [], projects: [] };

let db: Db;
let app: FastifyInstance;
let chat: FakeChat;
let cc: FakeCodeCommit;
let known: string[] = [];
let asked: string[] = [];
const tokens: Record<string, string> = {};
const memory: ProjectMemoryClient = {
  projects: ['alumni'],
  ask: async (p) => (asked.push(p), { text: `${p} answers`, confidence: 'checked' }),
  freshness: async () => ({ current: true }), lookUp: async () => '',
  knows: async (p) => known.includes(p),
};

beforeAll(async () => {
  db = await testDb();
  for (const [username, role] of PEOPLE) await addUser(db, { username, password: PASSWORD, role });
  const door = await testApp({ db });
  for (const [username] of PEOPLE) tokens[username] = await login(door, username, PASSWORD);
  await door.close();
});
afterAll(() => db.close());

const start = async (github?: CodeHome): Promise<void> => {
  app = await testApp({ db, openWebUI: chat, projectMemory: memory, delivery: { retryDelayMs: 0 }, codeHomes: { aws: createCodeCommitHome({ region: 'ap-south-1' }, cc.aws), ...(github ? { github } : {}) } });
};
beforeEach(async () => {
  await clearRequests(db);
  chat = fakeChat({ read: analysis(NEW_APP), releasePlan: { ...releasePlan, database: [] } });
  cc = fakeCodeCommit();
  known = [];
  asked = [];
  await start();
});
afterEach(() => app.close());

type Got = Answer<{ request: RequestDetail }>;
const post = async (who: string, path: string, body: unknown = {}): Promise<Got> => {
  const r = await call<{ request: RequestDetail }>(app, 'POST', `/api/delivery${path}`, { token: tokens[who] ?? '', body });
  await app.delivery.settle();
  return r;
};
const on = (who: string, path: string, body: unknown = {}, id = ID): Promise<Got> => post(who, `/requests/${id}${path}`, body);
const look = async (who: string, id = ID): Promise<RequestDetail> => {
  const r = await call<{ request: RequestDetail }>(app, 'GET', `/api/delivery/requests/${id}`, { token: tokens[who] ?? '' });
  if (!r.body.data) throw new Error(JSON.stringify(r.body));
  return r.body.data.request;
};
const why = (r: Got): string => r.body.error?.message ?? '';
const homeAnswer = async (label: string, who = 'asha'): Promise<Got> => {
  const q = (await look(who)).questions.find((x) => /Where should its code live/.test(x.question));
  return on(who, '/answer', { answers: [{ questionId: q?.id, selected: [label] }] });
};
const inBuild = async (home = AWS): Promise<void> => {
  await post('asha', '/requests', ASKED);
  await homeAnswer(home);
  await on('rohan', '/decide', { doc: 'brd', version: 1, approve: true, needsDesign: false });
};
const promptOf = (job: string, nth = -1): string => chat.prompts.filter((p) => p.job === job).at(nth)?.prompt ?? '';

describe('a request for a new project', () => {
  it('stops to ask where its code should live, and takes only a pick for an answer', async () => {
    await post('asha', '/requests', ASKED);
    const r = await look('asha');
    expect(r).toMatchObject({ stage: 'clarify', yourTurn: true, codePlace: null });
    expect(r.questions).toMatchObject([{ question: 'This is a new project, “visitor-log”. Where should its code live?', mustPick: true, options: [{ label: 'GitHub', description: expect.stringMatching(/Not connected/) }, { label: AWS }] }]);
    const questionId = r.questions[0]?.id;
    expect(why(await on('asha', '/answer', { answers: [{ questionId, other: 'wherever you like' }] }))).toMatch(/Pick one of the options/);
    expect(why(await on('asha', '/answer', { assumeRest: true }))).toMatch(/Pick one before you go on: GitHub or In-house AWS/);
    await homeAnswer(AWS);
    const next = await look('asha');
    expect(next).toMatchObject({ stage: 'brd_review', codePlace: { name: 'visitor-log', homeName: AWS, connected: true, made: false, repository: null }, can: { makeRepository: false } });
    expect(next.activity.map((e) => e.text)).toContain('Chose In-house AWS (CodeCommit) for the code of the new project “visitor-log”.');
    // It is asked once, and POA is told the answer.
    expect(promptOf('read')).toMatch(/about the project “visitor-log”: An app for visitors[\s\S]*its private repository is made when the build starts/);
    const brd = await call<{ body: string }>(app, 'GET', `/api/delivery/requests/${ID}/documents/brd/1`, { token: tokens.rohan ?? '' });
    expect(brd.body.data?.body).toMatch(/Where its code lives:\*\* in the project “visitor-log”, on In-house AWS/);
    expect(cc.repos.size).toBe(0);
  });

  it('asks it together with POA’s own questions', async () => {
    chat.set('read', (_p, n) => analysis(n === 1 ? { ...NEW_APP, questions: [blockingQuestion] } : NEW_APP));
    await post('asha', '/requests', ASKED);
    expect((await look('asha')).questions.map((q) => q.mustPick)).toEqual([true, false]);
  });

  it('makes the repository when a developer asks for the first code, pushes there, and every agent knows', async () => {
    await inBuild();
    expect((await look('kabir')).can).toMatchObject({ makeRepository: true, askCode: true, openPull: false });
    expect((await on('asha', '/repository')).status).toBe(403);
    // A new project may bring its package list; an existing one may not.
    chat.set('code', (p) => codeReply(p).replace('=== FILE new src/s1/work.ts ===', '=== FILE new package.json ===\n{"name": "visitor-log", "private": true}\n=== END FILE ===\n=== FILE new src/s1/work.ts ==='));
    await on('kabir', '/code', { refs: ['S1'] });
    expect([...(cc.repos.get('visitor-log')?.branches.keys() ?? [])].sort()).toEqual(['dev', 'master', 'uat']);
    expect(await look('kabir')).toMatchObject({ repository: 'visitor-log', codePlace: { made: true, madeBy: 'kabir', branch: 'dev' }, can: { makeRepository: false } });
    expect(promptOf('code')).toMatch(/private repository visitor-log, work starts from the branch dev/);
    expect(promptOf('code')).toMatch(/this story lays the first stones/);
    expect(promptOf('code')).toContain('An app for visitors at the front desk.');

    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true });
    await on('farah', '/code/pull', { ref: 'S1' });
    expect(cc.textAt('visitor-log', `feature/${ID}-S1`, 'package.json')).toBe('{"name": "visitor-log", "private": true}\n');
    expect(cc.pulls.get('1')?.target).toBe('dev');
    const seen = await look('farah');
    expect(seen.codePlace?.remembered.map((n) => n.kind)).toEqual(['chosen', 'made', 'pushed']);
    expect(seen.activity.at(-1)?.text).toMatch(/^Pushed the code for S1 to In-house AWS \(CodeCommit\) as a pull request for people to review: https:/);
    // The next job of any agent starts with that.
    await on('kabir', '/code', { refs: ['S2'] });
    for (const job of ['code', 'check']) expect(promptOf(job)).toMatch(/S1 “Send the reminder” pushed to the branch feature\/REQ-1001-S1/);
    // The person who asked sees where it lives, not the repository itself.
    const asker = await look('asha');
    expect(asker.codePlace).toMatchObject({ homeName: AWS, made: true, repository: null, url: null, remembered: [] });
    expect(JSON.stringify(asker)).not.toMatch(/console\.aws\.amazon/);
  });

  it('is found again by the next request about it, code and all', async () => {
    await inBuild();
    await on('kabir', '/repository');
    cc.commit('visitor-log', 'dev', 'merged', { 'src/desk.ts': 'export const desk = 1;', 'package.json': '{}' });
    chat.set('read', analysis({ fence: NO_FENCE, screens: [], projects: [{ name: 'visitor-log', why: 'It is about the desk' }] }));
    await post('asha', '/requests', { title: 'Export of the front desk list', text: 'The front desk wants an Excel export of everybody who came in today. Send a WhatsApp reminder three days before the due date to guests with a pass.' });
    expect(promptOf('read')).toMatch(/Projects that started here before[\s\S]*- visitor-log/);
    // Only the name is told there: what it is about is for the agents that build it.
    expect(promptOf('read')).not.toMatch(/- visitor-log: An app for visitors/);
    const two = await look('kabir', 'REQ-1002');
    expect(two).toMatchObject({ stage: 'brd_review', repository: 'visitor-log', codePlace: { name: 'visitor-log', made: true } });
    await on('rohan', '/decide', { doc: 'brd', version: 1, approve: true }, 'REQ-1002');
    await on('kabir', '/code', { refs: ['S1'] }, 'REQ-1002');
    expect(promptOf('code')).toContain('export const desk = 1;');
    expect(promptOf('code')).not.toMatch(/lays the first stones/);
  });

  it('forgets the project when it turns out not to be a new one, and asks again when it is one after all', async () => {
    await post('asha', '/requests', ASKED);
    await homeAnswer(AWS);
    const back = (kind: Record<string, unknown>) => (chat.set('read', analysis(kind)), on('rohan', '/decide', { doc: 'brd', version: 1, approve: false, note: 'This is a change to alumni, no new app' }));
    await back({ fence: NO_FENCE });
    expect(await look('kabir')).toMatchObject({ stage: 'brd_review', codePlace: null });
    expect((await db.query('SELECT 1 FROM delivery_projects')).rows).toHaveLength(0);
    chat.set('read', analysis(NEW_APP));
    await on('rohan', '/decide', { doc: 'brd', version: 2, approve: false, note: 'It is a new app after all' });
    expect((await look('asha')).questions.filter((q) => !q.answeredAt)).toMatchObject([{ mustPick: true }]);
  });

  it('is one project for two requests, also before its repository is there', async () => {
    await post('asha', '/requests', ASKED);
    await homeAnswer(AWS);
    chat.set('read', analysis({ ...NEW_APP, projects: [{ name: 'visitor-log', why: 'The same app' }] }));
    await post('rohan', '/requests', { title: 'Front desk list on a tablet', text: 'The front desk wants the visitor app to work on a tablet. Send a WhatsApp reminder three days before the due date to guests with a pass.' });
    expect(await look('kabir', 'REQ-1002')).toMatchObject({ stage: 'brd_review', codePlace: { name: 'visitor-log', made: false } });
    expect((await db.query('SELECT 1 FROM delivery_projects')).rows).toHaveLength(1);
  });

  it('makes no repository for a story that cannot be asked for', async () => {
    await inBuild();
    expect((await on('kabir', '/code', { refs: ['S9'] })).status).toBe(404);
    expect((await on('asha', '/code', { refs: ['S1'] })).status).toBe(403);
    expect(cc.repos.size).toBe(0);
    await on('kabir', '/code', { refs: ['S1'] });
    // Its description carries a mark of its own, so no other FlightDeck takes it for theirs.
    expect(cc.repos.get('visitor-log')?.description).toMatch(/\(FlightDeck REQ-1001 [0-9a-f]{12}\)$/);
  });

  it('asks the team’s own project memory about it from the day that knows it', async () => {
    await inBuild();
    await on('kabir', '/repository');
    await on('kabir', '/code', { refs: ['S1'] });
    expect(asked).not.toContain('visitor_log');
    known = ['visitor_log'];
    await db.query("UPDATE delivery_projects SET graph_seen_at = now() - interval '1 hour'");
    await on('kabir', '/code', { refs: ['S2'] });
    expect(asked).toContain('visitor_log');
    expect((await look('kabir')).codePlace?.inTeamMemory).toBe(true);
  });

  it('can get another name or home until it is made, and only one that works', async () => {
    await inBuild('GitHub');
    expect(await look('kabir')).toMatchObject({ codePlace: { homeName: 'GitHub', connected: false }, homes: [{ id: 'github', connected: false }, { id: 'aws', connected: true }] });
    expect(why(await on('kabir', '/repository'))).toMatch(/GitHub is not connected to FlightDeck yet/);
    expect(why(await on('kabir', '/repository', { name: '../etc', home: 'aws' }))).toMatch(/Use a name like visitor-log/);
    await on('kabir', '/repository', { name: 'front-desk', home: 'aws' });
    expect(await look('kabir')).toMatchObject({ codePlace: { name: 'front-desk', homeName: AWS, repository: 'front-desk' } });
    expect(why(await on('kabir', '/repository'))).toMatch(/is there already: front-desk/);
  });

  it('writes from the documents alone while its home is not connected', async () => {
    await inBuild('GitHub');
    await on('kabir', '/code', { refs: ['S1'] });
    expect(promptOf('code')).toMatch(/No repository is connected/);
    await on('farah', '/code/decide', { ref: 'S1', version: 1, approve: true });
    expect(why(await on('farah', '/code/pull', { ref: 'S1' }))).toMatch(/has no repository yet\. Make it first/);
  });

  it('says what the home refused, and changes nothing', async () => {
    await inBuild();
    cc.break('ExpiredTokenException');
    const no = await on('kabir', '/code', { refs: ['S1'] });
    expect([no.status, why(no)]).toEqual([502, expect.stringMatching(/AWS refused FlightDeck’s login/)]);
    expect(await look('kabir')).toMatchObject({ codePlace: { made: false }, code: [] });
    cc.break(null);
    await on('kabir', '/repository');
    expect((await look('kabir')).codePlace?.made).toBe(true);
  });
});

describe('the orchestrator’s page', () => {
  it('shows each agent’s own tools and instructions, the homes and the projects', async () => {
    await inBuild();
    await on('kabir', '/repository');
    const crew = async (who: string): Promise<Crew | undefined> => (await call<Crew>(app, 'GET', '/api/delivery/crew', { token: tokens[who] ?? '' })).body.data;
    const c = await crew('kabir');
    expect(c?.agents.find((a) => a.id === 'flightdeck-coder')).toMatchObject({ instructions: expect.stringMatching(/^You are FlightDeck Coder: the developer/), tools: expect.arrayContaining([{ name: 'read_code_file', plain: 'Reads a file in the project’s repository', ready: true, uses: 0 }]) });
    expect(c?.homes).toEqual([{ id: 'github', name: 'GitHub', connected: false }, { id: 'aws', name: AWS, connected: true }]);
    expect(c?.projects).toMatchObject([{ name: 'visitor-log', repository: 'visitor-log', branch: 'dev', inTeamMemory: false }]);
    expect((await crew('rohan'))?.projects).toMatchObject([{ name: 'visitor-log', repository: '', url: null }]);
  });

  it('counts the tools an agent really used, and hides the tester’s words from those who write the code', async () => {
    await inBuild();
    const run = (agent: string, tool: string) => db.query("INSERT INTO delivery_runs (request_id, agent, job, status, prompt, reply, tries, duration_ms, tools) VALUES ($1, $2, 'x', 'ok', '', '', 1, 1, $3::jsonb)", [ID, agent, JSON.stringify([{ tool, input: 'what I looked for', ok: true, chars: 1, ms: 1 }])]);
    await run('flightdeck-coder', 'read_code_file');
    await run('flightdeck-tester', 'look_up_api');
    const c = (await call<Crew>(app, 'GET', '/api/delivery/crew', { token: tokens.kabir ?? '' })).body.data;
    expect(c?.agents.find((a) => a.id === 'flightdeck-coder')?.tools.find((t) => t.name === 'read_code_file')?.uses).toBe(1);
    const tools = (await look('kabir')).runs.slice(-2).map((r) => r.tools);
    expect(tools).toEqual([[{ tool: 'read_code_file', plain: 'Reads a file in the project’s repository', ok: true, input: 'what I looked for' }], [expect.objectContaining({ tool: 'look_up_api', input: '' })]]);
    expect((await look('asha')).runs.at(-1)?.tools).toBeNull();
  });
});

it('keeps the error of a home apart from everybody else’s', () => {
  expect(new UpstreamError('codecommit', 'x').service).toBe('codecommit');
});
