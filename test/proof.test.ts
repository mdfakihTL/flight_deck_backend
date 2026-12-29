import { afterEach, describe, expect, it } from 'vitest';
import type { CodeFile } from '../src/delivery/coder.js';
import type { StoryRow } from '../src/delivery/deliveryRepo.js';
import { scanChange, scanWords } from '../src/delivery/devops.js';
import type { Shared } from '../src/delivery/shared.js';
import { checkCode, codeCheckProblems, TestPlanSchema, type TestCase } from '../src/delivery/tester.js';
import type { OpenWebUIClient, Turn } from '../src/radar/openWebUI.js';
import { checkReply, fakeChat, testPlan, type FakeChat } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** What the Testing agent shows as proof: code that is really there, in this change or in a file it read. And one it cannot show never stops a request. */

const file = (path: string, content: string, action: CodeFile['action'] = 'new'): CodeFile => ({ path, content, action });
const change = [file('app/routes.py', 'row = Booking(seat_code=code)\ndb.add(row)\n')];
/** Another story wrote this one; the agent opened it with its tool. */
const model = file('app/models.py', 'class Booking(Base):\n    seat_code = Column(String(64), nullable=False)\n');
const story = { ref: 'S1', title: 'Book a seat', detail: { acceptance: ['It is booked'], requirements: ['R1'] } } as unknown as StoryRow;
const tests = TestPlanSchema.parse(testPlan).tests.slice(0, 1) as TestCase[];
const T = tests[0]?.id ?? '';
const met = { test: T, verdict: 'met' as const, file: 'app/routes.py', quote: 'db.add(row)', why: 'It is stored.' };
const reply = (over: object = {}) => ({ results: [met], security: [], unasked: [], summary: 'Read in full.', ...over });
const inModel = { ...met, file: model.path, quote: '    seat_code = Column(String(64), nullable=False)' };
const shared = { caseFile: 'REQ-1', memory: null, context: null, past: null, projects: '' } as unknown as Shared;

describe('what counts as proof', () => {
  const said = (r: object, also: CodeFile[] = []): string => codeCheckProblems(reply(r) as Parameters<typeof codeCheckProblems>[0], tests, change, '', also).join('\n');

  it('is code of this change, or of a file the agent read', () => {
    expect(said({})).toBe('');
    expect(said({ results: [inModel] }, [model])).toBe('');
  });

  it('says what is wrong with the rest: the file, or the words', () => {
    expect(said({ results: [inModel] })).toMatch(/"met" needs a quote[\s\S]*app\/models\.py is neither in this change nor a file you read/);
    expect(said({ results: [{ ...met, quote: 'db.merge(row)' }] })).toMatch(/"met" needs a quote[\s\S]*not in app\/routes\.py/);
  });

  it('takes a file of this change only as this change has it, not as it was or as others have it', () => {
    const before = file('app/routes.py', 'require_admin(user)\ndb.add(row)\n');
    expect(said({ results: [{ ...met, quote: 'require_admin(user)' }] }, [before])).toMatch(/not in app\/routes\.py as this change has it/);
    expect(said({ results: [{ ...met, quote: 'row = Booking(seat_code=code)' }] }, [before])).toBe('');
  });

  it('knows a file by the end of its path, when only one ends like that', () => {
    for (const path of ['./app/routes.py', '/app/routes.py', 'routes.py']) expect(said({ results: [{ ...met, file: path }] })).toBe('');
    expect(said({ results: [{ ...met, file: 'utes.py' }] })).toMatch(/neither in this change/);
    expect(said({ results: [{ ...inModel, file: 'models.py' }] }, [model, file('old/models.py', model.content)])).toMatch(/neither in this change/);
  });

  it('never asks for a security worry to be dropped: only for the right file and words', () => {
    const worry = { severity: 'high', file: 'app/old.py', quote: 'nowhere', problem: 'Anybody may post.', fix: 'Limit it.' };
    expect(said({ security: [worry] })).toMatch(/keep this worry[\s\S]*app\/old\.py is neither in this change/);
    expect(said({ security: [{ ...worry, file: 'app/routes.py' }] })).toMatch(/keep this worry[\s\S]*quote the exact code/);
    expect(said({ security: [{ ...worry, file: model.path, quote: inModel.quote }] }, [model])).toBe('');
  });

  it('never copies lines of a file it read into words for everybody', () => {
    const long = file('app/long.py', ['first_line = compute(1)', 'second_line = compute(2)', 'third_line = compute(3)', 'fourth_line = compute(4)'].join('\n'));
    expect(said({ summary: long.content }, [long])).toMatch(/without copying lines/);
  });
});

describe('asked three times, and still no proof', () => {
  const asking = (answer: object | string): { chat: OpenWebUIClient; asked: string[] } => {
    const asked: string[] = [];
    return { asked, chat: { chat: async (_: string, p: string) => { asked.push(p); return typeof answer === 'string' ? answer : JSON.stringify(answer); } } as unknown as OpenWebUIClient };
  };
  const check = (chat: OpenWebUIClient, opened: CodeFile[] = []) => checkCode(chat, { story, tests, files: change, summary: 's', architecture: null, shared, sawRepository: true, opened: () => opened });

  it('takes proof from a file it read, the first time', async () => {
    const { chat, asked } = asking(reply({ results: [inModel] }));
    expect((await check(chat, [model])).value).toMatchObject({ verdict: 'pass', results: [{ verdict: 'met', file: model.path }] });
    expect(asked).toHaveLength(1);
  });

  it('is never a yes: a person looks, and the request goes on', async () => {
    const { chat, asked } = asking(reply({ results: [inModel] }));
    const { value, tries } = await check(chat);
    expect([asked.length, tries]).toEqual([3, 3]);
    expect(value).toMatchObject({ verdict: 'unsure', results: [{ verdict: 'cannot_tell', file: '', quote: '' }], findings: { tests: { met: 0, cannotTell: 1 } } });
    expect(value.findings.requirements[0]?.why).toMatch(/person/);
  });

  const worry = { severity: 'high', file: 'app/routes.py', quote: 'not there at all', problem: 'Anybody may post.', fix: 'Limit it.' };
  it('keeps a security worry about this change, however it writes the path', async () => {
    for (const path of ['app/routes.py', './app/routes.py', 'routes.py']) {
      expect((await check(asking(reply({ security: [{ ...worry, file: path }] })).chat)).value).toMatchObject({ verdict: 'fail', findings: { security: [{ severity: 'high', file: 'app/routes.py', quote: '' }] } });
    }
  });

  it('never passes with a serious worry about a file of others: that sends nothing back, and a person must look', async () => {
    const { value } = await check(asking(reply({ security: [{ ...worry, file: 'app/old.py' }] })).chat);
    expect(value).toMatchObject({ verdict: 'unsure', findings: { security: [] } });
    expect(value.findings.elsewhere).toBe(true);
    expect(value.findings.summary).toBe('Read in full. A high worry about app/old.py, which is not part of this change: Anybody may post. A person must look.');
    // Shown in a file it opened: taken the first time, and handled the same.
    const shownAt = asking(reply({ security: [{ ...worry, file: model.path, quote: inModel.quote }] }));
    expect((await check(shownAt.chat, [model])).value).toMatchObject({ verdict: 'unsure', findings: { security: [], tests: { met: 1 } } });
    expect(shownAt.asked).toHaveLength(1);
    // A small one is written down, and holds nothing up.
    expect((await check(asking(reply({ security: [{ ...worry, severity: 'low', file: 'app/old.py' }] })).chat)).value).toMatchObject({ verdict: 'pass', findings: { summary: expect.stringContaining('A low worry about app/old.py') } });
  });

  it('but an answer that is wrong in another way is still refused', async () => {
    await expect(check(asking(reply({ results: [inModel], summary: `${T} is met.` })).chat)).rejects.toThrow(/did not pass/);
    await expect(check(asking(reply({ results: [] })).chat)).rejects.toThrow(/has no result/);
    await expect(check(asking('no JSON here').chat)).rejects.toThrow(/JSON/);
  });

  it('the security reading before the review goes on too, and says which finding it could not show', async () => {
    const scan = await scanChange(asking({ findings: [{ severity: 'high', file: 'app/routes.py', quote: 'nowhere', problem: 'Anybody may post.', fix: 'Limit it.' }], summary: 'One thing.' }).chat, change);
    expect(scan.findings).toMatchObject([{ severity: 'high', quote: '', problem: expect.stringMatching(/^Anybody may post\. .*could not show/) }]);
    expect(scanWords(scan)).toContain('1 serious');
  });
});

describe('on the floor', () => {
  let k: Kit;
  afterEach(() => k.app.close());
  const proofIn = (path: string) => (p: string): object => {
    const r = checkReply(p) as { results: object[] };
    return { ...r, results: r.results.map((x) => ({ ...x, file: path })) };
  };

  /** The Testing agent opens a file with its tool before it answers. The others answer at once. */
  const opening = (chat: FakeChat, path: string): FakeChat => ({
    ...chat,
    converse: async (model, messages, opts): Promise<Turn> => {
      const prompt = messages.flatMap((m) => (m.role === 'user' ? [m.content] : [])).join('\n\n');
      if (model === 'fd-testing' && prompt.includes('check this code change') && !messages.some((m) => m.role === 'tool')) {
        return { content: '', toolCalls: [{ id: 'c1', name: 'read_code_file', arguments: JSON.stringify({ path }) }], message: { role: 'assistant', content: null, tool_calls: [{}] } };
      }
      const content = await chat.chat(model, prompt, opts);
      return { content, toolCalls: [], message: { role: 'assistant', content } };
    },
  });
  const triesOf = async (): Promise<number[]> => (await k.db.query<{ tries: number }>("SELECT tries FROM delivery_runs WHERE agent = 'testing' AND job LIKE 'check %' ORDER BY id")).rows.map((r) => r.tries);

  it('a story whose proof is in another story’s file is checked at once, when the agent opened that file', async () => {
    k = await floorKit({}, opening(fakeChat({ check: proofIn('src/s1/work.ts') }), 'src/s1/work.ts'));
    expect(await k.to('h5')).toMatchObject({ stepId: 'h5', reworkCount: 0 });
    expect(await triesOf()).toEqual([1, 1]);
  });

  it('and is a question for a person when it named that file without opening it', async () => {
    k = await floorKit({}, fakeChat({ check: proofIn('src/s1/work.ts') }));
    expect(await k.to('h5')).toMatchObject({ stepId: 'h5', reworkCount: 0 });
    expect(await triesOf()).toEqual([1, 3]);
  });

  it('a quote from nowhere does not stop the request, and nobody reads that it was met', async () => {
    k = await floorKit({}, fakeChat({ check: proofIn('src/nowhere.ts') }));
    const r = await k.to('h5');
    expect(r.stepId).toBe('h5');
    const { rows } = await k.db.query<{ body: string }>("SELECT body FROM delivery_documents WHERE request_id = $1 AND kind = 'test_report'", [r.id]);
    expect(rows[0]?.body).toMatch(/\b0 of \d+ hidden acceptance tests met/);
    expect(rows[0]?.body).toContain('A person must look');
  });
});
