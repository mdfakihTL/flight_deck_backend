import { UpstreamError } from '../../radar/upstream.js';
import type { CodeHost, Tree } from '../codeHost.js';
import { listCode, type CodeRow } from '../codeRepo.js';
import type { CodeFile } from '../coder.js';
import { MAX_AUTO_ROUNDS } from '../deliveryRules.js';
import type { Facts, RunEnd, RunFact } from '../facts.js';
import { enter, sendBack } from '../moves.js';
import { PACKAGE_LIST } from '../packageList.js';
import type { ProjectRow } from '../projectRepo.js';
import { runFiles, whyNoRun } from '../runFiles.js';
import { fixesFrom, markOf, nothingIn, nothingWords, problemsIn, rightWords, wrongWords, type Problem } from '../runs.js';
import { agentSays } from '../say.js';
import type { Apply, Job, JobInput } from './job.js';
import { live, standing } from './versions.js';

/** Between the build and its review the code is run for real, on GitHub Actions. What fails goes back to the Coding agent. */

export const RUNNING = 'Running the code on GitHub Actions now: install it, set up its database from nothing, run the unit tests, build it, start it. That takes a few minutes.';

const NO_RIGHT = 'FlightDeck’s GitHub token may not add workflows (it needs “Workflows: read and write”)';
interface Pushed { host: CodeHost; branch: string; at: Tree; head: string; project: ProjectRow | null; files: readonly CodeFile[]; byHand: boolean }
/** Puts what runs the project on top of the change, unless it is there. `why`: nothing will run. */
export async function withRunner(p: Pushed): Promise<{ head: string; why: string | null }> {
  const { host, head } = p;
  const why = whyNoRun(host, p.project, [...p.at.taken, ...p.files.map((f) => f.path)]);
  if (why || !host.runs) return { head, why };
  const own = await host.runs.own(head);
  if (own === 'ours') return { head, why: null };
  // Work of people stays as it is, and what somebody else wrote does not speak for FlightDeck.
  if (p.byHand) return { head, why: own === 'missing' ? 'this branch does not have what runs it' : 'somebody changed what runs it' };
  const files = runFiles(p.project?.base_branch ?? 'main');
  try {
    return { head: await host.commit({ branch: p.branch, from: p.at.commit, onto: head, message: 'ci: run the project on every push', files }), why: null };
  } catch (e) {
    if (e instanceof UpstreamError && [403, 404, 422].includes(e.status ?? 0)) return { head, why: NO_RIGHT };
    throw e;
  }
}

/** What to wait for. The failure of the round before only counts while nobody decided in between. */
export const waitFor = (facts: Facts, head: string, byHand: boolean): RunFact => ({ head, since: Date.now(), byHand, ...(facts.runRounds && facts.run?.mark ? { was: facts.run.mark } : {}) });

export const NO_RESULT: Readonly<Record<Exclude<RunEnd, 'passed' | 'failed'>, string>> = {
  broken: 'GitHub Actions stopped before the end', none: 'GitHub Actions did not start', late: 'GitHub Actions did not finish in time', closed: 'FlightDeck’s GitHub token may not see GitHub Actions (it needs “Actions: read and write”)',
};
/** What came of it, in a sentence for everybody. */
export function ranWords(f: Facts): string {
  const { run } = f;
  const has = run?.nothing?.length ? ` The project has ${nothingWords(run.nothing)}.` : '';
  const unread = ' Its log could not be read';
  if (run?.ended === 'passed' && run.unread) return `The code was run on GitHub Actions, and nothing went wrong.${unread}, so what the project lacks is not known.`;
  if (run?.ended === 'failed' && run.unread) return `The code was run on GitHub Actions, and ${wrongWords(run.failed ?? [])}.${unread}.`;
  if (run?.ended === 'passed') return `The code was run on GitHub Actions: ${rightWords(run.passed ?? [])}.${has}`;
  if (run?.ended === 'failed') return `The code was run on GitHub Actions, and ${wrongWords(run.failed ?? [])}.${run.passed?.length ? ` This went well: ${rightWords(run.passed)}.` : ''}${has}`;
  return `The code was not run: ${run?.ended ? NO_RESULT[run.ended] : (f.notRun ?? 'nobody could')}.`;
}

/** Only people and FlightDeck itself write package.json, once a project has one. */
const isAboutPackages = (p: Problem): boolean => p.step === 'install' || p.text.startsWith('package.json ');
const mayRepair = (problems: readonly Problem[], codes: readonly CodeRow[], packages: number): boolean =>
  problems.some((p) => !isAboutPackages(p)) || packages > 0 || codes.some((c) => c.files.some((f) => f.path === PACKAGE_LIST));

async function ran(i: JobInput): Promise<Apply> {
  const { request: r, host, got } = i;
  const run = r.facts.run;
  if (!run?.ended) return async () => false;
  const over = run.ended === 'failed' || run.ended === 'passed';
  const read = over && run.job ? ((await host?.runs?.log(run.job)) ?? null) : null;
  const log = read ?? '';
  const problems = run.ended === 'failed' ? problemsIn(log) : [];
  const nothing = nothingIn(log);
  const all = await listCode(i.db, r.id);
  const codes = live(got.stories).flatMap((s) => standing(all, s.ref) ?? []);
  const mark = markOf(problems);
  return async (tx, now) => {
    if (now.facts.run?.head !== run.head) return false;
    const facts: Facts = { ...now.facts, run: { ...run, passed: (run.passed ?? []).filter((s) => !nothing.includes(s)), nothing, ...(over && read === null ? { unread: true } : {}), ...(mark ? { mark } : {}) } };
    const words = ranWords(facts);
    const fixes = mayRepair(problems, codes, facts.packages?.length ?? 0) ? fixesFrom(problems, codes) : [];
    const again = fixes.length > 0 && now.build_way === 'B' && !run.byHand && (facts.runRounds ?? 0) < MAX_AUTO_ROUNDS && mark !== run.was;
    await agentSays(tx, now, 'testing', run.ended === 'passed' ? 'DONE' : 'NOTE', `${words}${again || run.ended !== 'failed' ? '' : ' The reviewer decides what happens now.'}`, {
      kind: 'ran', tellJira: true, data: { url: run.url, state: run.ended }, ...(run.ended === 'failed' && !again ? { feed: { tone: 'warn' as const, text: `${now.id} was run, and ${wrongWords(run.failed ?? [])}.` } } : {}),
    });
    if (again) return sendBack(tx, { ...now, facts }, fixes, { byAgent: 'run', askedBy: { id: null, name: 'Testing agent' } });
    await enter(tx, now, 'h4', { facts });
  };
}
export const RAN: Job = { name: 'ran', agent: 'testing', starts: 'Reading what came of running the code.', plain: true, run: ran };
