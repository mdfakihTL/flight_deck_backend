import { AgentAnswerError } from '../askAgent.js';
import { listCode, saveCheck, type CodeRow } from '../codeRepo.js';
import { patchRequest, type RequestRow, type StoryRow } from '../deliveryRepo.js';
import type { Facts } from '../facts.js';
import { answerIn, MAX_TRIES_SENT, pack, triesOf, whyItFailed, withRun, writeProgram, type Checked, type Try } from '../hiddenRun.js';
import { isDone, TRYING, withDone } from '../moves.js';
import { agentSays, FREE, plural } from '../say.js';
import type { TestCase } from '../tester.js';
import type { Apply, Job, JobInput } from './job.js';
import { NO_RESULT } from './ran.js';
import { builtFiles, live } from './versions.js';

/** After the merge: the hidden tests are run against the started project, not only read against its code. */

const TRIED = 'tried';
/** No usable answer, asked every time. The tests are then judged by reading alone: nothing may stand still because of them. */
const orNone = <T,>(asked: Promise<{ value: T }>): Promise<T | null> =>
  asked.then((a) => a.value, (e: unknown) => {
    if (e instanceof AgentAnswerError) return null;
    throw e;
  });
type TestsFor = (i: JobInput, story: StoryRow) => TestCase[];

/** The newest checked version of each story, with what reading found. */
const checkedOf = (stories: readonly StoryRow[], codes: readonly CodeRow[]): { ref: string; row: CodeRow }[] =>
  live(stories).flatMap((s) => {
    const row = codes.filter((c) => c.story_ref === s.ref && c.findings !== null).at(-1);
    return row?.verdict && row.hidden_results ? [{ ref: s.ref, row }] : [];
  });
const allTries = (i: JobInput, codes: readonly CodeRow[], testsFor: TestsFor): Try[] => {
  const refs = checkedOf(i.got.stories, codes).map((c) => c.ref);
  return triesOf(live(i.got.stories).filter((s) => refs.includes(s.ref)).map((s) => ({ ref: s.ref, tests: testsFor(i, s) })));
};

/** They need the project to be up: a change that was never built or has no database cannot be tried. */
const whyNotNow = (f: Facts): string | null => {
  if (f.run?.ended !== 'passed' && f.run?.ended !== 'failed') return f.run?.ended ? NO_RESULT[f.run.ended] : (f.notRun ?? 'nobody could run the code');
  const fine = [...(f.run.passed ?? []), ...(f.run.nothing ?? [])];
  return fine.includes('build') && fine.includes('database') ? null : 'the project does not get as far as starting';
};
const onlyRead = (why: string): Apply => async (tx, now) => patchRequest(tx, now.id, { ...FREE, facts: { ...withDone(now, TRYING, TRIED), notTried: why } });

async function send(i: JobInput, testsFor: TestsFor): Promise<Apply> {
  const { request: r, host, got } = i;
  const runs = host?.runs;
  const why = whyNotNow(r.facts);
  if (why || !host || !runs) return onlyRead(why ?? 'no repository is connected');
  const codes = await listCode(i.db, r.id);
  const tries = allTries(i, codes, testsFor);
  if (tries.length === 0) return onlyRead('there are no hidden tests');
  if (tries.length > MAX_TRIES_SENT) return onlyRead('there are too many for one run');
  const { commit, paths } = await host.tree();
  if ((await runs.own(commit)) !== 'ours') return onlyRead('somebody changed what runs them');
  const program = await orNone(writeProgram(i.chat, { tries, files: builtFiles(codes, got.stories), paths }));
  if (!program) return onlyRead('the Testing agent could not turn them into programs');
  const sent = program.tests.length ? pack(program) : null;
  if (!sent) return onlyRead(program.tests.length ? 'they are too long to send' : 'none of them can be checked by a program');
  const began = await runs.start(sent);
  if (began !== 'started') return onlyRead(began === 'closed' ? NO_RESULT.closed : 'GitHub does not know the workflow that runs them yet');
  return async (tx, now) => {
    const { notTried: _, ...facts } = now.facts;
    await patchRequest(tx, now.id, { ...FREE, facts: withDone({ facts: { ...facts, tries: { ...sent, since: Date.now() } } }, TRYING) });
    await agentSays(tx, now, 'testing', 'WORKING', `Started the project with this change in it, and am running ${program.tests.length} of ${plural(tries.length, 'hidden test')} against it. That takes a few minutes.`, { kind: 'tries_started', tellJira: true });
  };
}

async function collect(i: JobInput, testsFor: TestsFor): Promise<Apply> {
  const { request: r, host, got } = i;
  const t = r.facts.tries;
  if (!t?.ended) return async () => false;
  // The tests go from the record: nobody needs them there any more.
  const finish = (notTried?: string): Apply => async (tx, now) => {
    const { tries: _, ...facts } = withDone(now, TRIED);
    await patchRequest(tx, now.id, { ...FREE, facts: { ...facts, ...(notTried ? { notTried } : {}) } });
  };
  // GitHub calls it `broken` here: these are not the steps of the run before the review. What counts is the sealed answer.
  const over = t.ended === 'passed' || t.ended === 'failed' || t.ended === 'broken';
  const answer = over && t.job ? answerIn((await host?.runs?.log(t.job)) ?? '', t.key) : null;
  if (!answer || answer.results.every((x) => x.id === 'all')) return finish(over ? 'the started project gave no answer to them' : NO_RESULT[t.ended as keyof typeof NO_RESULT]);
  const codes = await listCode(i.db, r.id);
  const tries = allTries(i, codes, testsFor);
  const failed = tries.flatMap((x) => answer.results.filter((a) => a.id === x.id && !a.passed).map((a) => ({ ...x, error: a.error ?? 'It failed.' })));
  const open = live(got.stories).map((s) => [s.title, s.detail.description ?? '', ...(s.detail.acceptance ?? [])].join('\n')).join('\n');
  const causes = failed.length ? ((await orNone(whyItFailed(i.chat, { failed, tests: t.tests, server: answer.server, files: builtFiles(codes, got.stories), open }))) ?? []) : [];
  const passed = answer.results.filter((x) => x.passed).length;
  return async (tx, now) => {
    if (now.facts.tries?.mark !== t.mark) return false;
    for (const { ref, row } of checkedOf(got.stories, codes)) {
      const was: Checked = { verdict: row.verdict ?? 'unsure', findings: row.findings ?? { summary: '', tests: { met: 0, notMet: 0, cannotTell: 0, total: 0 }, requirements: [], security: [], unasked: [] }, results: row.hidden_results ?? [] };
      await saveCheck(tx, row.id, row.status === 'approved' ? 'approved' : 'checked', withRun(was, tries.filter((x) => x.ref === ref), answer, causes));
    }
    await finish(causes.length === answer.results.length && causes.every((c) => c.cause === 'test') ? 'the programs did not fit the project' : undefined)(tx, now);
    await agentSays(tx, now, 'testing', 'WORKING', `Ran ${plural(answer.results.length, 'hidden test')} against the started project: ${passed} passed${failed.length ? `, ${failed.length} did not` : ''}.`, { kind: 'tried', tellJira: true });
  };
}

/** The job that is due before the evidence is put together. `wait`: the tests are out. */
export function tryJob(r: RequestRow, testsFor: TestsFor): Job | 'wait' | null {
  if (isDone(r, TRIED)) return null;
  if (!isDone(r, TRYING)) return { name: 'try', agent: 'testing', starts: 'Turning the hidden tests into programs that run against the started project.', plain: true, run: (i) => send(i, testsFor) };
  return r.facts.tries?.ended ? { name: 'tried', agent: 'testing', starts: 'Reading what the hidden tests found.', plain: true, run: (i) => collect(i, testsFor) } : 'wait';
}
