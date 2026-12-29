import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { answerIn, causeProblems, moduleOf, pack, programProblems, triesOf, withRun, type Checked, type Program } from '../src/delivery/hiddenRun.js';
import { countOf, type TestCase, type TestResult } from '../src/delivery/tester.js';
import { seal } from './runKit.js';

const test_ = (id: string, over: Partial<TestCase> = {}): TestCase => ({ id, story: 'S1', requirement: 'R1', kind: 'acceptance', title: 'A desk is booked', given: 'a free desk on the second floor next to the window', when: 'somebody books it', then: 'nobody else can', ...over });
const tries = triesOf([{ ref: 'S1', tests: [test_('T1'), test_('T2')] }, { ref: 'S2', tests: [test_('T1', { story: 'S2' })] }]);
const good = "const r = await api('GET', '/'); assert.equal(r.status, 200);";
const program = (over: Partial<Program> = {}): Program => ({ shared: '', tests: ['A1', 'A2'].map((id) => ({ id, code: good })), left_out: [{ id: 'A3', why: 'It sends a mail' }], ...over });

describe('the programs of the hidden tests', () => {
  it('have names of their own, also when two stories both have a T1', () => {
    expect(tries.map((t) => [t.id, t.ref, t.test.id])).toEqual([['A1', 'S1', 'T1'], ['A2', 'S1', 'T2'], ['A3', 'S2', 'T1']]);
  });

  it('are complete, can be read, assert something, and use only what they are given', () => {
    expect(programProblems(program(), tries)).toEqual([]);
    expect(programProblems(program({ left_out: [] }), tries)).toEqual([expect.stringMatching(/A3 is neither/)]);
    const bad = (code: string): string[] => programProblems(program({ tests: [{ id: 'A1', code }, { id: 'A2', code: good }] }), tries);
    expect(bad('assert.equal(1,')).toEqual([expect.stringMatching(/A1: this is not JavaScript/)]);
    expect(bad("await api('GET', '/');")).toEqual([expect.stringMatching(/A1 asserts nothing/)]);
    for (const out of ["assert(await import('node:fs'))", "assert(require('fs'))", 'assert(process.env.X)', "assert(await fetch('https://example.com'))"]) expect(bad(out)).toEqual([expect.stringMatching(/use only what you are given/)]);
    // The word alone is nothing, and an address may hold any word.
    expect(bad('// assert.ok(true)')).toEqual([expect.stringMatching(/A1 asserts nothing/)]);
    expect(bad("assert.equal((await api('POST', '/api/leads/import', { json: {} })).status, 201); assert.ok((await api('GET', '/api/process')).json);")).toEqual([]);
    expect(programProblems(program({ shared: "const id = async () => (await db('SELECT 1'))[0];" }), tries)).toEqual([]);
    expect(programProblems(program({ shared: "const rows = await db('SELECT 1');" }), tries)).toEqual([expect.stringMatching(/may not await anything itself/)]);
    expect(programProblems(program({ shared: "const fs = require('fs');" }), tries)).toEqual([expect.stringMatching(/^shared: use only/)]);
    expect(programProblems(program({ tests: [{ id: 'A1', code: good }, { id: 'A1', code: good }, { id: 'A9', code: good }] }), tries)).toEqual([expect.stringMatching(/A2 is neither/), expect.stringMatching(/A9 is not one/), expect.stringMatching(/A1 is there twice/)]);
  });

  it('are packed as one module, with a key for this run alone', () => {
    const [a, b] = [pack(program()), pack(program())];
    expect(gunzipSync(Buffer.from(a?.tests ?? '', 'base64')).toString()).toBe(moduleOf(program()));
    expect(moduleOf(program())).toMatch(/^export default \(\{ test, api, db, page, settings, assert \}\) => \{\ntest\("A1", async/);
    expect([a?.key.length, a?.key === b?.key, a?.mark === b?.mark]).toEqual([64, false, false]);
    const noise = Array.from({ length: 60 }, (_, n) => ({ id: `A${n}`, code: Array.from({ length: 900 }, (_, k) => Math.sin(n * 1_000 + k).toString(36)).join() }));
    expect(pack(program({ tests: noise }))).toBeNull();
  });
});

describe('the sealed answer', () => {
  const key = 'ab'.repeat(32);
  const value = { results: [{ id: 'A1', passed: true }], server: 'up' };
  it('is read with its key, and with no other', () => {
    expect(answerIn(`x\n${seal(value, key)}\ny`, key)).toEqual(value);
    expect(answerIn(seal(value, key), 'cd'.repeat(32))).toBeNull();
    expect(answerIn(seal({ results: 'no' }, key), key)).toBeNull();
    expect(answerIn(`| FD-SEALED abcd`, key)).toBeNull();
    // What somebody else puts there does not take the place of the real one.
    expect(answerIn(`FD-SEALED abcd\n${seal(value, key)}\n| x\rFD-SEALED abcd\nFD-SEALED abcd`, key)).toEqual(value);
    expect(answerIn('FD-SEALED abcd', key)).toBeNull();
  });
});

describe('what a run adds to what reading found', () => {
  const read = (...verdicts: TestResult['verdict'][]): Checked => {
    const results = verdicts.map((verdict, n): TestResult => ({ test: `T${n + 1}`, requirement: 'R1', title: 't', verdict, file: 'a.ts', quote: 'q', why: 'As read.' }));
    const verdict = verdicts.includes('not_met') ? 'fail' : verdicts.includes('cannot_tell') ? 'unsure' : 'pass';
    return { verdict, results, findings: { summary: 's', ...countOf(results), security: [], unasked: [] } };
  };
  const mine = tries.filter((t) => t.ref === 'S1');
  const said = (...passed: boolean[]) => ({ server: '', results: passed.map((p, n) => ({ id: `A${n + 1}`, passed: p })) });

  it('a pass is proof', () => {
    const out = withRun(read('cannot_tell', 'met'), mine, said(true, true), []);
    expect([out.verdict, out.findings.tests]).toEqual(['pass', { met: 2, notMet: 0, cannotTell: 0, total: 2, ran: 2 }]);
  });
  it('a failure counts once it is clear that the code is wrong', () => {
    const because = (cause: 'code' | 'test' | 'cannot_tell') => withRun(read('met', 'met'), mine, said(false, true), [{ id: 'A1', cause, why: 'Two people get the same desk.' }]);
    expect([because('code').verdict, because('code').results[0]?.why]).toEqual(['fail', 'Two people get the same desk.']);
    expect([because('test').verdict, because('test').results[0]]).toEqual(['pass', read('met').results[0]]);
    expect([because('cannot_tell').verdict, because('cannot_tell').results[0]?.verdict]).toEqual(['unsure', 'cannot_tell']);
  });
  it('does not count what was run in an earlier round', () => {
    const was = read('met', 'met');
    const old = { ...was, results: was.results.map((r) => ({ ...r, ran: true })) };
    expect(withRun(old, mine, said(true), []).findings.tests.ran).toBe(1);
  });
  it('a person looks when reading and running say different things', () => {
    expect(withRun(read('not_met', 'met'), mine, said(true, true), []).results[0]).toMatchObject({ verdict: 'cannot_tell', why: expect.stringMatching(/A person must look/) });
  });
  it('keeps what was read for a test that did not run, and a serious worry in any case', () => {
    expect(withRun(read('not_met', 'met'), mine, said(), []).verdict).toBe('fail');
    const was = read('met', 'met');
    const unsafe = { ...was, findings: { ...was.findings, security: [{ severity: 'high' as const, file: 'a.ts', quote: '', problem: 'p', fix: 'f' }] } };
    expect(withRun(unsafe, mine, said(true, true), []).verdict).toBe('fail');
    // Only a person can settle a worry about another file.
    expect(withRun({ ...was, verdict: 'unsure' }, mine, said(true, true), []).verdict).toBe('unsure');
  });
  it('keeps a serious worry about code outside the change, whatever the run says', () => {
    const was = read('cannot_tell', 'met');
    expect(withRun({ ...was, findings: { ...was.findings, elsewhere: true } }, mine, said(true, true), []).verdict).toBe('unsure');
  });
  it('never puts a piece of the code into words that more people read', () => {
    const lines = ['const desks = await db.desks.findAll();', 'const free = desks.filter((d) => !d.taken);', 'const mine = free.find((d) => d.floor === 2);', 'await db.bookings.insert({ desk: mine.id });'];
    const why = causeProblems([{ id: 'A1', cause: 'code', why: lines.join('\n') }], mine.slice(0, 1), '', [{ path: 'src/a.ts', action: 'new', content: lines.join('\n') }]);
    expect(why).toEqual([expect.stringMatching(/without copying lines/)]);
  });
  it('never tells the builders what a hidden test says', () => {
    const failed = mine.slice(0, 1);
    const why = (text: string): string[] => causeProblems([{ id: 'A1', cause: 'code', why: text }], failed, 'Book a desk');
    expect(why('Two bookings can hold the same place.')).toEqual([]);
    expect(why('A1 fails.')).toEqual([expect.stringMatching(/never name a test/)]);
    expect(why('It fails for a free desk on the second floor next to the window.')).toEqual([expect.stringMatching(/repeats the words/)]);
    expect(causeProblems([{ id: 'A2', cause: 'code', why: 'x' }], failed, '')).toHaveLength(2);
  });
});
