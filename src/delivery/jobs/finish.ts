import type { Queryable } from '../../db/db.js';
import { UpstreamError } from '../../radar/upstream.js';
import type { Role } from '../../users/seats.js';
import { listCode, saveCheck, type CodeRow } from '../codeRepo.js';
import { patchRequest, updateStory, type DocRow, type NewQuestion, type RequestRow, type StoryRow } from '../deliveryRepo.js';
import { HOME_NAME, type CodeHost } from '../codeHost.js';
import { MAX_AUTO_ROUNDS } from '../deliveryRules.js';
import { buildWords, known, seeBuild, type Seen } from '../builds.js';
import { notesText, releasePlanText, writeNotes, writeReleasePlan } from '../devops.js';
import { ask, enter, isDone, sendBack, withDone } from '../moves.js';
import { agentSays, FREE, plural } from '../say.js';
import { checkCode, feedbackFrom, guideText, reportText, TestPlanSchema, writeGuide, type StoryCheck, type TestCase, type TestPlan } from '../tester.js';
import { RELEASE_PLACE, releaseQuestion, type RunsOn } from '../runsOn.js';
import { placeOfProject } from './place.js';
import { ranWords } from './ran.js';
import { tryJob } from './tries.js';
import { builtFiles } from './versions.js';
import { makeDoc, newest, nextVersion, type Apply, type Job, type JobInput } from './job.js';

/** After the review: merge, check against the hidden tests, the guide for UAT, and the release. */

/** Questions Flight Control acts on itself. */
export const MERGED = 'merged';
export const STILL_FAILING = 'still_failing';
export const IS_LIVE = 'is_live';
export const MERGED_OPTIONS = ['It is merged', 'Send it back to Build'] as const;
export const FAILING_OPTIONS = ['Send it back to Build', 'Let QA judge it in UAT'] as const;
export const LIVE_OPTIONS = ['It is live and healthy', 'We rolled it back'] as const;
export const BUILD_FAILS = 'build_fails';
export const FAILS_OPTIONS = ['Send it back to Build', 'Wait until it builds'] as const;
/** Somebody chose to wait: nobody is asked again while it does not build. */
export const WAITS_FOR_BUILD = 'waits_for_build';
export const WHY_IT_WAITS = 'The project does not build, so this change is not live. I look again by myself, and ask how the release went once it builds.';

export async function builderRole(db: Queryable, r: RequestRow): Promise<Role> {
  const role = r.builder ? (await db.query<{ role: Role }>('SELECT role FROM users WHERE persona_id = $1 AND active', [r.builder])).rows[0]?.role : undefined;
  return role === 'tech_lead' ? 'tech_lead' : 'developer';
}

const live = (stories: readonly StoryRow[]): StoryRow[] => stories.filter((s) => s.status !== 'removed');
/** The hidden tests, as data. Null for a bug: it is checked against its own report. */
export const hiddenOf = (docs: readonly DocRow[]): TestPlan | null => TestPlanSchema.safeParse(newest(docs, 'hidden_tests')?.data).data ?? null;
/** A story without hidden tests is checked against its own acceptance criteria. */
export function testsFor(story: StoryRow, plan: TestPlan | null): TestCase[] {
  const own = plan?.tests.filter((t) => t.story === story.ref) ?? [];
  if (own.length) return own;
  return (story.detail.acceptance ?? []).map((text, n) => ({ id: `T${n + 1}`, story: story.ref, requirement: `C${n + 1}`, kind: 'acceptance' as const, title: `Criterion ${n + 1}`, given: 'the story is built', when: 'it is used', then: text }));
}

/** Somebody pushed after the review. What nobody reviewed is never merged: it is read as it is now and waits at H4 again. */
const reviewAgain: Apply = async (tx, now) => {
  await agentSays(tx, now, 'devops', 'NOTE', `Somebody pushed to ${now.branch ?? 'the branch'} after the review, so nothing was merged. It is read again and needs a review as it is now.`, { kind: 'moved_since', tellJira: true, to: 'people', feed: { tone: 'warn', text: `${now.id} changed after its review and is reviewed again.` } });
  await enter(tx, now, 'build', { facts: { ...now.facts, reread: true } });
};

/** The reviewer approved: merged here in a repository FlightDeck made, and by people in one of theirs. */
async function merge(i: JobInput): Promise<Apply> {
  const { request: r, host, db } = i;
  const skip: Apply = async (tx, now) => patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'merge') });
  if (!host || !r.branch || !r.pull_url || r.merged) return skip;
  const toRole = await builderRole(db, r);
  const byHand = (why: string): Apply => (tx, now) => ask(tx, now, { decision: MERGED, from: 'devops', toRole, options: MERGED_OPTIONS, question: `${why} Merge it there, then tell me: ${r.pull_url ?? ''}` });
  if (r.facts.unread?.length) return byHand(`The review is approved. I could not read ${r.facts.unread.slice(0, 5).join(', ')}${r.facts.unread.length > 5 ? ' and more' : ''}, so I do not merge that by myself.`);
  if (i.project?.repo !== host.repo) return byHand(`The review is approved. ${host.repo} is your team’s own repository, so I do not merge there.`);
  const before = (await host.tree()).commit;
  try {
    await host.merge(r.branch, r.facts.head ?? '', `${r.id}: ${r.title}`);
  } catch (e) {
    if (e instanceof UpstreamError && e.status === 409) return reviewAgain;
    if (!(e instanceof UpstreamError) || e.status !== 405) throw e;
    return byHand(e.message);
  }
  return async (tx, now) => {
    await patchRequest(tx, now.id, { ...FREE, merged: true, facts: { ...withDone(now, 'merge'), rollbackCommit: before } });
    await agentSays(tx, now, 'devops', 'DONE', `Merged ${now.branch ?? ''} in ${host.repo}. Before that it was at ${before.slice(0, 10)}.`, { kind: 'merged', tellJira: true });
  };
}

async function check(i: JobInput, c: CodeRow): Promise<Apply> {
  const { got } = i;
  const story = got.stories.find((s) => s.ref === c.story_ref);
  if (!story) throw new Error(`no story ${c.story_ref}`);
  // Without a repository the other stories' code is only here, for the agent to open.
  if (!i.host) i.lay(builtFiles(await listCode(i.db, i.request.id), got.stories));
  const { value: v } = await checkCode(i.chat, { story, tests: testsFor(story, hiddenOf(got.docs)), files: c.files, summary: c.summary, architecture: newest(got.docs, 'spec')?.body ?? null, shared: got, sawRepository: c.base_commit !== '', opened: i.opened });
  return async (tx, now) => {
    await patchRequest(tx, now.id, FREE);
    await saveCheck(tx, c.id, 'checked', v);
    const t = v.findings.tests;
    await agentSays(tx, now, 'testing', 'WORKING', `Read ${story.ref} against its hidden tests: ${t.met} of ${t.total} met${t.notMet ? `, ${t.notMet} not met` : ''}${t.cannotTell ? `, ${t.cannotTell} a person must judge` : ''}.`, { kind: 'code_checked', data: { ref: story.ref, verdict: v.verdict } });
  };
}

const lastChecks = (stories: readonly StoryRow[], codes: readonly CodeRow[]): (StoryCheck & { row: CodeRow })[] =>
  live(stories).flatMap((s) => {
    const row = codes.filter((c) => c.story_ref === s.ref && c.findings !== null).at(-1);
    return row?.findings && row.verdict ? [{ ref: s.ref, title: s.title, verdict: row.verdict, findings: row.findings, row }] : [];
  });

async function judge(i: JobInput): Promise<Apply> {
  const { request: r, got } = i;
  const checks = lastChecks(got.stories, await listCode(i.db, r.id));
  const failed = checks.filter((c) => c.verdict === 'fail');
  // The base branch, with this change and everything else in it.
  const build = known(await seeBuild(i.host));
  const builds = build ? `The project with this change in it ${buildWords(build)}.` : '';
  const sum = (of: (c: StoryCheck) => number): number => checks.reduce((n, c) => n + of(c), 0);
  const [met, total, tried] = [sum((c) => c.findings.tests.met), sum((c) => c.findings.tests.total), r.facts.notTried ? 0 : sum((c) => c.findings.tests.ran ?? 0)];
  const how = tried ? `${tried === total ? 'All' : tried} of them ${tried === 1 ? 'was' : 'were'} run against the started project${tried < total ? ', the others were judged by reading the code' : ''}.` : `They were read against the code, and none was run: ${r.facts.notTried ?? 'nobody could'}.`;
  const report = reportText({ id: r.id, title: r.title, version: nextVersion(got.docs, 'test_report'), round: r.rework_count + 1, builds, ran: ranWords(r.facts), tried: `${met} of ${total} hidden tests are met. ${how}` }, checks);
  const words = `${build?.state === 'failed' ? `${builds} ` : ''}${met} of ${total} hidden tests met. ${how}`;
  // A failing build is never called ready: it goes back by itself, and then a person decides.
  const again = failed.length > 0 && !isDone(r, 'accepted_failing');
  if (again) {
    return async (tx, now) => {
      await makeDoc(tx, now, 'test_report', 'testing', report, words);
      await agentSays(tx, now, 'testing', 'DONE', `Found a problem in ${failed.map((c) => c.ref).join(', ')}. The evidence is attached.`, { kind: 'test_failed', tellJira: true });
      if ((now.facts.autoRounds ?? 0) < MAX_AUTO_ROUNDS && now.build_way === 'B') return sendBack(tx, now, failed.map((c) => ({ ref: c.ref, text: feedbackFrom(c.findings) })), { byAgent: 'tests', askedBy: { id: null, name: 'Testing agent' } });
      return ask(tx, now, { decision: STILL_FAILING, from: 'testing', toRole: 'tech_lead', options: FAILING_OPTIONS, question: `${failed.map((c) => `${c.ref}: ${feedbackFrom(c.findings).split('\n')[0] ?? 'not met'}`).join(' ')} ${now.build_way === 'B' ? 'The Coding agent tried again and it is still not right.' : 'It was built by hand.'} What now?`.slice(0, 900) });
    };
  }
  const needs = r.analysis ? r.analysis.requirements.map((x) => `- ${x.text}\n${x.acceptance.map((a) => `  ${a}`).join('\n')}`).join('\n') : live(got.stories).map((s) => `- ${s.title}\n${(s.detail.acceptance ?? []).map((a) => `  ${a}`).join('\n')}`).join('\n');
  const { value: guide } = await writeGuide(i.chat, { title: r.title, needs, uat: hiddenOf(got.docs)?.uat ?? [], report });
  return async (tx, now) => {
    await makeDoc(tx, now, 'test_report', 'testing', report, words);
    await makeDoc(tx, now, 'uat_guide', 'testing', guideText(guide, now.title), `${plural(guide.steps.length, 'step')} for the person who asked.`);
    for (const s of live(got.stories)) await updateStory(tx, now.id, s.ref, { status: 'done' });
    await agentSays(tx, now, 'testing', 'DONE', `${words} The “how to check it” guide is ready.`, { kind: 'tested', tellJira: true, feed: { tone: 'agent', text: `${now.id} is tested and waits for QA and the requester.` } });
    await enter(tx, now, 'h5');
  };
}

export async function testJob(db: Queryable, r: RequestRow): Promise<Job | null> {
  if (!isDone(r, 'merge')) return { name: 'merge', agent: 'testing', starts: 'Taking the approved change into the base branch.', plain: true, run: merge };
  const due = (await listCode(db, r.id)).find((c) => c.status === 'written');
  if (due) return { name: `check ${due.story_ref} v${due.version}`, agent: 'testing', starts: `Reading ${due.story_ref} against its hidden tests.`, about: { title: r.title, plain: due.summary }, run: (i) => check(i, due) };
  const run = tryJob(r, (i, story) => testsFor(story, hiddenOf(i.got.docs)));
  if (run === 'wait') return null;
  if (run) return run;
  return { name: 'judge', agent: 'testing', starts: 'Putting the evidence together.', plain: true, run: judge };
}

export const codeAt = (host: CodeHost | undefined): string | undefined => (host ? `${host.repo} on ${HOME_NAME[host.home]}` : undefined);

/** What does not build is not live, so then nobody is asked how it went. Null while the build runs, or GitHub gives no answer: then the build watch asks later. */
export function nextQuestion(seen: Seen, place: RunsOn | null, code: string | undefined, toRole: Role): NewQuestion | null {
  const build = known(seen);
  if (seen === 'unread' || build?.state === 'running') return null;
  if (build?.state === 'failed') {
    return {
      decision: BUILD_FAILS, from: 'devops', toRole, options: FAILS_OPTIONS, question: `The project ${buildWords(build)}, so this change is not live. What now?`,
      why: 'Send it back if this change broke it, with the error from the build log. Wait if another request repairs it: I look again by myself, and ask how the release went once it builds.',
    };
  }
  return { decision: IS_LIVE, from: 'devops', toRole, options: LIVE_OPTIONS, question: `${releaseQuestion(place, code)}${build?.state === 'unknown' ? ' I cannot see whether it builds: GitHub Actions is closed to my token. Look at that first.' : ''}`, why: 'The request closes, and the person who asked is told, only when it is really live.' };
}

async function release(i: JobInput): Promise<Apply> {
  const { request: r, got, host, db } = i;
  const { place, ask: askPlace, keep } = placeOfProject(i);
  if (askPlace) return askPlace;
  const wayBack = RELEASE_PLACE[place ?? 'aws'];
  const stories = live(got.stories);
  const analysis = r.analysis;
  const needs = analysis ? analysis.requirements.map((x) => `- ${x.text}`).join('\n') : stories.map((s) => `- ${s.title}: ${s.detail.description ?? ''}`).join('\n');
  const { value: plan } = await writeReleasePlan(i.chat, { analysis, brd: newest(got.docs, 'brd')?.body ?? newest(got.docs, 'spec')?.body ?? '', architecture: newest(got.docs, 'spec')?.body ?? null, stories, tests: hiddenOf(got.docs), place, shared: got });
  const { value: notes } = await writeNotes(i.chat, { title: r.title, needs });
  const toRole = await builderRole(db, r);
  const back = r.facts.rollbackCommit;
  const code = codeAt(host);
  const next = nextQuestion(await seeBuild(host), place, code, toRole);
  return async (tx, now) => {
    if (!(await keep(tx, now))) return false;
    await makeDoc(tx, now, 'rollback_point', 'devops', [`# Rollback point: ${now.title}`, host ? `Repository: ${host.repo}` : 'No repository is connected, so there is no commit to name.', ...(back ? [`Before this change the code was at **${back}**.`] : []), wayBack.wayBack, '## When to roll back', plan.rollback.when.map((w) => `- ${w}`).join('\n'), '## How', plan.rollback.how.map((h, n) => `${n + 1}. ${h}`).join('\n')].join('\n\n'), back ? `The code before this change: ${back.slice(0, 10)}. ${wayBack.wayBackShort}` : `When to roll back, and how. ${wayBack.wayBackShort}`);
    await makeDoc(tx, now, 'release_notes', 'devops', notesText(notes, releasePlanText(plan, { tests: hiddenOf(got.docs), place, ...(code ? { code } : {}) })), `${notes.headline}. With ${plural(plan.steps.length, 'step')} to put it live, each with its undo.`, { data: plan });
    await agentSays(tx, now, 'devops', 'DONE', `Wrote the release notes, ${plural(plan.steps.length, 'step')} to put it live and the way back.`, { kind: 'release_ready', tellJira: true });
    if (next) await ask(tx, now, next);
    await patchRequest(tx, now.id, { ...(next ? {} : FREE), facts: withDone(now, 'release') });
  };
}
export const releaseJob = (r: RequestRow): Job | null => (isDone(r, 'release') ? null : { name: 'release', agent: 'devops', starts: 'Writing the release steps, the way back and the release notes.', run: release });
