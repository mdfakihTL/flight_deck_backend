import type { Db, Queryable } from '../db/db.js';
import { assertKnownNotAsker, assertStage, change, goTo, MIN_NOTE, settleBuild, storyOf, words } from './changeTools.js';
import { askCode, decideCodeRow, insertCheck, isOpenStory, lastSmokes, latestCode, type CodeRow } from './codeRepo.js';
import { codeBackAfter, doneAfter, undecideCode } from './goBackRepo.js';
import { addEvent, decideDoc, findRequest, latestDoc, patchRequest, updateStory, type RequestRow } from './deliveryRepo.js';
import { assertMay, Refused, type Actor } from './deliveryRules.js';

/** What people do with the Coding agent's work and at the release gate. Same rules for a click here and a comment in Jira. */

const MIN_OVERRULE = 10;

/** A failure of an earlier job must not keep the next one from starting. A job that is running now goes on. */
const agentsMayStart = (tx: Queryable, r: RequestRow): Promise<void> => patchRequest(tx, r.id, { attempts: 0, last_error: null });

/** The story, when nobody works on it and nothing of it waits for a person. */
async function askable(tx: Queryable, r: RequestRow, ref: string): Promise<Awaited<ReturnType<typeof storyOf>>> {
  const s = await storyOf(tx, r.id, ref);
  if (!isOpenStory(s)) throw new Refused('stale', `${ref} is ${s.status === 'done' ? 'done' : 'removed'}. Move it back first.`);
  const last = await latestCode(tx, r.id, ref);
  if (last?.status === 'asked' || last?.status === 'written') throw new Refused('stale', `The agents are at work on ${ref} already.`);
  if (last?.status === 'checked') throw new Refused('stale', `The code for ${ref} waits for a review. Approve it, or ask for changes.`);
  return s;
}

function refsToAsk(actor: Actor, r: RequestRow, given: readonly string[]): string[] {
  assertStage(r, ['build'], 'The Coding agent starts once the stories are ready to build.');
  assertMay(actor, 'ask_code', r);
  const refs = [...new Set(given)];
  if (refs.length === 0) throw new Refused('bad_request', 'Choose at least one story.');
  return refs;
}

/** Looked at before a repository is made for it: a story that cannot be asked for makes nothing. */
export async function assertCanAsk(db: Queryable, id: string, actor: Actor, given: readonly string[]): Promise<void> {
  const r = await findRequest(db, id);
  if (!r) throw new Refused('not_found', 'No such request.');
  for (const ref of refsToAsk(actor, r, given)) await askable(db, r, ref);
}

export async function askForCode(db: Db, id: string, actor: Actor, given: { refs: readonly string[]; note?: string }): Promise<void> {
  await change(db, id, async (tx, r) => {
    const refs = refsToAsk(actor, r, given.refs);
    for (const ref of refs) await askOne(tx, r, actor, ref, words(given.note, 2_000));
    await agentsMayStart(tx, r);
  });
}

async function askOne(tx: Queryable, r: RequestRow, actor: Actor, ref: string, note: string): Promise<void> {
  const s = await askable(tx, r, ref);
  const version = await askCode(tx, { requestId: r.id, ref, feedback: note, askedBy: actor.user?.id ?? null, askedByName: actor.name, autoRound: 0 });
  if (s.status === 'todo') await updateStory(tx, r.id, ref, { status: 'doing' });
  await addEvent(tx, r.id, { kind: 'code_asked', actor, data: { ref, version }, tellJira: actor.via === 'flightdeck', text: `Asked the Coding agent to build ${ref} “${s.title}”.${note ? ` ${note}` : ''}` });
}

const wantReview = (c: CodeRow | null, given: { ref: string; version: number; decidedAt?: Date }): CodeRow => {
  if (c?.status !== 'checked') throw new Refused('stale', `No code for ${given.ref} waits for a review.`);
  const older = given.decidedAt !== undefined && c.checked_at !== null && c.checked_at > given.decidedAt;
  if (c.version !== given.version || older) throw new Refused('stale', `There is a newer version of the code for ${given.ref}. Read that one, then decide.`);
  return c;
};

const assertDidNotAsk = (c: CodeRow, actor: Actor): void => {
  if (c.asked_by !== null && c.asked_by === actor.user?.id && !actor.user.superAdmin) throw new Refused('forbidden', 'You asked the Coding agent for this, so somebody else reviews it.');
};

export interface GivenReview {
  ref: string;
  version: number;
  approve: boolean;
  note?: string;
  decidedAt?: Date;
}

export async function decideCode(db: Db, id: string, actor: Actor, given: GivenReview): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertStage(r, ['build'], 'Code is reviewed while the work is in build.');
    assertMay(actor, 'approve_code', r);
    const story = await storyOf(tx, id, given.ref);
    if (!isOpenStory(story)) throw new Refused('stale', `${given.ref} is ${story.status === 'done' ? 'done' : 'removed'} already.`);
    const c = wantReview(await latestCode(tx, id, given.ref), given);
    if (given.decidedAt && (await codeBackAfter(tx, id, given.ref, given.decidedAt))) throw new Refused('stale', `The approval of the code for ${given.ref} was taken back after you wrote this. Look again, then decide.`);
    assertDidNotAsk(c, actor);
    const note = words(given.note, 2_000);
    if (!given.approve) {
      if (note.length < MIN_NOTE) throw new Refused('bad_request', 'Say what should change.');
      await decideCodeRow(tx, c.id, 'changes_requested', actor, note);
      await askCode(tx, { requestId: id, ref: given.ref, feedback: note, askedBy: c.asked_by, askedByName: c.asked_by_name, autoRound: 0 });
      await addEvent(tx, id, { kind: 'code_changes', actor, data: { ref: given.ref, version: c.version }, tellJira: actor.via === 'flightdeck', text: `Asked for changes to the code for ${given.ref}, version ${c.version}: ${note}` });
      return agentsMayStart(tx, r);
    }
    if (c.verdict === 'fail' && note.length < MIN_OVERRULE) throw new Refused('bad_request', 'The Testing agent found something wrong with this code. Ask for changes, or say in a few words why it is right as it is.');
    await decideCodeRow(tx, c.id, 'approved', actor, note);
    await updateStory(tx, id, given.ref, { status: 'done' });
    await addEvent(tx, id, {
      kind: 'code_approved', actor, data: { ref: given.ref, version: c.version, verdict: c.verdict }, tellJira: actor.via === 'flightdeck',
      text: `Approved the code for ${given.ref}, version ${c.version}. The story is done.${c.verdict === 'fail' ? ` The Testing agent had found something wrong: ${note}` : note ? ` ${note}` : ''}`,
    });
    await settleBuild(tx, r);
  });
}

export interface GivenUndo {
  ref: string;
  version: number;
  /** When the person wrote it down in Jira. */
  decidedAt?: Date;
}

/** The approval was not meant: the code waits for a review again, and its story is open again. */
export async function undoCode(db: Db, id: string, actor: Actor, given: GivenUndo): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertStage(r, ['build', 'release'], 'The approval of code can be taken back until the result is accepted.');
    assertMay(actor, 'approve_code', r);
    const story = await storyOf(tx, id, given.ref);
    const c = await latestCode(tx, id, given.ref);
    if (c?.status !== 'approved' || c.version !== given.version || story.status !== 'done') throw new Refused('stale', `There is no approval of the code for ${given.ref}, version ${given.version}, to take back.`);
    assertDidNotAsk(c, actor);
    const since = given.decidedAt ? await doneAfter(tx, id, given.decidedAt, actor, given.ref) : null;
    if (since) throw new Refused('stale', `${since.actor_name} did something here after you wrote this: “${since.text.slice(0, 200)}” Look again, then decide.`);
    if (c.pull_url) throw new Refused('stale', `The code for ${given.ref} is in a pull request already. Review it there, or move the story back to In progress and ask for a new version.`);
    await undecideCode(tx, c.id);
    await updateStory(tx, id, given.ref, { status: 'doing' });
    await addEvent(tx, id, { kind: 'taken_back', actor, data: { ref: given.ref, version: c.version }, tellJira: actor.via === 'flightdeck', text: `Took back the approval of the code for ${given.ref}, version ${c.version}. It waits for a review again.` });
    await settleBuild(tx, r);
  });
}

/** A person takes the story back from the agents. */
export async function stopCode(db: Db, id: string, actor: Actor, ref: string): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMay(actor, 'ask_code', r);
    const c = await latestCode(tx, id, ref);
    if (!c || !['asked', 'written', 'checked'].includes(c.status)) throw new Refused('stale', `The agents are not at work on ${ref}.`);
    await decideCodeRow(tx, c.id, 'stopped', actor, '');
    await addEvent(tx, id, { kind: 'code_stopped', actor, data: { ref, version: c.version }, tellJira: actor.via === 'flightdeck', text: `Took ${ref} back from the Coding agent. People build it now.` });
    await agentsMayStart(tx, r);
  });
}

// ------------------------------------------------------------------ the release gate

export interface GivenRelease {
  version: number;
  approve: boolean;
  note?: string;
  /** The stories that go back to build when it is not accepted. */
  reopen?: readonly string[];
  /** When the person wrote it down in Jira. */
  decidedAt?: Date;
  /** When the result came to QA, as the person's page showed it. */
  since?: string;
}

/** The newest smoke test of each test site that is still in use, and whether one passed since the result came to QA. */
async function smokeState(tx: Queryable, r: RequestRow, sites: readonly string[]): Promise<{ failed: string[]; passed: boolean }> {
  const newest = (await lastSmokes(tx, r.id)).filter((c) => sites.includes(c.target));
  return { failed: newest.filter((c) => !c.passed).map((c) => c.target), passed: newest.some((c) => c.passed && c.created_at >= r.stage_since) };
}

export async function decideRelease(db: Db, id: string, actor: Actor, given: GivenRelease, sites: readonly string[] = []): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertStage(r, ['release'], 'Nothing waits to be accepted.');
    assertMay(actor, 'approve_release', r);
    await assertKnownNotAsker(tx, actor, r);
    const plan = await latestDoc(tx, id, 'release_plan');
    // A decision written before the result came to QA was about less than this.
    const older = (given.decidedAt !== undefined && r.stage_since > given.decidedAt) || (given.since !== undefined && new Date(given.since).getTime() !== r.stage_since.getTime());
    if (older || (plan !== null && plan.version !== given.version)) throw new Refused('stale', 'Something changed since you wrote this. Look again, then decide.');
    const note = words(given.note, 2_000);
    if (!given.approve) return sendBack(tx, r, actor, given.reopen ?? [], note);
    const smoke = await smokeState(tx, r, sites);
    if (smoke.failed.length) throw new Refused('stale', `The last smoke test of ${smoke.failed.join(' and ')} failed. Fix what it found and run it again before you accept this.`);
    if (plan) await decideDoc(tx, id, 'release_plan', plan.version, 'approved', actor, note);
    await goTo(tx, r, 'done');
    await addEvent(tx, id, {
      kind: 'accepted', actor, from: 'release', to: 'done', data: { smoke: smoke.passed ? 'passed' : 'not_run' }, tellJira: actor.via === 'flightdeck',
      text: `Accepted the result. This request is complete.${smoke.passed ? '' : ' No smoke test was run from FlightDeck since this came to QA.'}${note ? ` ${note}` : ''}`,
    });
  });
}

async function sendBack(tx: Queryable, r: RequestRow, actor: Actor, refs: readonly string[], note: string): Promise<void> {
  if (note.length < MIN_NOTE) throw new Refused('bad_request', 'Say what is not right.');
  if (refs.length === 0) throw new Refused('bad_request', 'Say which stories go back to build, eg S1.');
  for (const ref of new Set(refs)) {
    const s = await storyOf(tx, r.id, ref);
    if (s.status !== 'done') throw new Refused('bad_request', `${ref} is not a finished story, so it cannot go back to build.`);
    await updateStory(tx, r.id, ref, { status: 'doing' });
  }
  await goTo(tx, r, 'build');
  await addEvent(tx, r.id, { kind: 'sent_back', actor, from: 'release', to: 'build', data: { stories: [...refs] }, tellJira: actor.via === 'flightdeck', text: `Did not accept the result. ${[...new Set(refs)].join(', ')} back to build: ${note}` });
}

export interface CheckRun {
  kind: 'smoke' | 'load';
  target: string;
  passed: boolean;
  result: object;
  text: string;
}

/** The result of a smoke or load test, written down whoever ran it. */
export async function saveCheckRun(db: Db, id: string, actor: Actor, c: CheckRun): Promise<void> {
  await change(db, id, async (tx) => {
    await insertCheck(tx, id, { ...c, runBy: actor.name });
    await addEvent(tx, id, { kind: `${c.kind}_test`, actor, data: { target: c.target, passed: c.passed }, tellJira: true, text: c.text });
  });
}
