import type { Db, Queryable } from '../db/db.js';
import { cleanText } from '../radar/contextRules.js';
import { cleanField } from '../radar/memoryRules.js';
import { afterAnswers, CHANGE, designOf, startDesign, WRITE } from './architect.js';
import { assertKnownNotAsker, assertStage, change, goTo, isWorking, MIN_NOTE, settleBuild, storyOf, words } from './changeTools.js';
import { dueCode } from './codeRepo.js';
import {
  addEvent, decideDoc, dropOpenQuestions, findRequest, insertRequest, insertStory, latestDoc, listQuestions, openQuestions, patchRequest, raisedToday, saveAnswer,
  storyBeforeAway, updateStory, type GivenAnswer, type QuestionRow, type RequestRow,
} from './deliveryRepo.js';
import { AGENT_STAGES, assertMay, isBeforeApproval, isAsker, isOver, may, MAX_RAISES_A_DAY, NOBODY, Refused, STAGE_INFO, STORY_STAGES, type Actor, type Stage, type StoryStatus } from './deliveryRules.js';
import { wentWithApproval } from './goBackRepo.js';
import { needsDesign } from './poa.js';
import { HOME_NAME, type HomeId } from './codeHost.js';
import { addNote, insertProject } from './projectRepo.js';
import { CODE_HOME, homePicked, newProjectName } from './projects.js';
import { isStopQuestion, mustPick, SAME_AS } from './similar.js';

/**
 * Everything a person can do to a request. The API and the Jira link both come through here, so a click in
 * FlightDeck and a move in Jira meet the same rules, change the same rows and leave the same line in the
 * request's history. Each function is one transaction with the request locked.
 */

export interface GivenRaise {
  title: string;
  source: string;
  /** Makes raising the same thing twice a no-op (a double click, or a Jira item seen twice). */
  key?: string | null;
}

export interface GivenAnswers {
  answers: readonly { questionId: string; selected?: readonly string[]; other?: string }[];
  /** clarify: go on with assumptions. interview: take the agent's recommendation for the rest. */
  assumeRest?: boolean;
}

export interface GivenDecision {
  doc: 'brd' | 'architecture';
  /** The version the person read. */
  version: number;
  approve: boolean;
  note?: string;
  /** On the BRD only: overrule whether an architecture is needed. */
  needsDesign?: boolean;
  /** When the person decided, if that was not now (a comment in Jira). A version written after it was not the one they read. */
  decidedAt?: Date;
}

// ------------------------------------------------------------------ raise

export async function raise(db: Db, actor: Actor, given: GivenRaise): Promise<{ request: RequestRow; created: boolean }> {
  // Making an item in the Jira project is asking; only a seat that is linked is held to its FlightDeck rights.
  if (actor.via === 'flightdeck' || actor.user) assertMay(actor, 'raise', NOBODY);
  const title = cleanField(given.title).slice(0, 200);
  const source = cleanText(given.source).text.slice(0, 120_000);
  if (title.length < 3) throw new Refused('bad_request', 'Give the request a short name (3+ characters).');
  return db.transaction(async (tx) => {
    const { row, created } = await insertRequest(tx, {
      title, source, origin: actor.via, askedBy: actor.user?.id ?? null, askedByName: actor.name, key: given.key ?? null, ...(actor.account ? { askedByAccount: actor.account } : {}),
    });
    if (!created) return { request: row, created };
    // Counted with this one in it; a refusal takes it back.
    const today = await raisedToday(tx, row);
    if (today.person > MAX_RAISES_A_DAY.person) throw new Refused('daily_cap', `One person can raise ${MAX_RAISES_A_DAY.person} requests a day, and that is reached. Try again tomorrow.`);
    if (today.all > MAX_RAISES_A_DAY.all) throw new Refused('daily_cap', `${MAX_RAISES_A_DAY.all} requests were raised today, which is the limit. Try again tomorrow.`);
    await addEvent(tx, row.id, { kind: 'raised', actor, to: 'analyse', text: `Raised “${title}”${actor.via === 'jira' ? ' in Jira' : ''}.` });
    return { request: row, created };
  });
}

// ------------------------------------------------------------------ answers

const optionOf = (q: QuestionRow, label: string): string | undefined => q.options.find((o) => o.label === label)?.label;

function answerFor(q: QuestionRow, given: GivenAnswers): GivenAnswer | null {
  const a = given.answers.find((x) => x.questionId === q.id);
  const picked = (a?.selected ?? []).map((l) => {
    const label = optionOf(q, l);
    if (label === undefined) throw new Refused('bad_request', `“${l}” is not one of the options for: ${q.question}`);
    return label;
  });
  const other = words(a?.other, 2_000);
  if (picked.length > 1 && !q.multi) throw new Refused('bad_request', `Pick one option for: ${q.question}`);
  // It decides whether the request goes on, so it is never read out of somebody's words.
  if (mustPick(q.decision) && other && picked.length === 0) throw new Refused('bad_request', `Pick one of the options for: ${q.question} You can add words to it.`);
  if (picked.length || other) return { selected: [...new Set(picked)], ...(other ? { other } : {}) };
  if (!given.assumeRest) return null;
  // Where code lives costs work to change later, and nobody but a person can know it.
  if (q.decision === CODE_HOME) throw new Refused('bad_request', `Pick one before you go on: ${q.options.map((o) => o.label).join(' or ')}. ${q.question}`);
  // "Go on with assumptions" goes on: it never stops a request.
  if (isStopQuestion(q.decision)) return { selected: q.options.slice(1, 2).map((o) => o.label), byDefault: true };
  const recommended = q.options.find((o) => o.recommended);
  if (q.stage === 'interview' && recommended) return { selected: [recommended.label], byDefault: true };
  return { selected: [], other: 'No answer: go ahead with an assumption and write it down.', byDefault: true };
}

const answerLine = (q: QuestionRow, a: GivenAnswer): string => `${q.question} → ${[...a.selected, a.other ?? ''].filter(Boolean).join('; ')}`;

export async function answerQuestions(db: Db, id: string, actor: Actor, given: GivenAnswers): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertStage(r, ['clarify', 'interview'], 'There is nothing to answer.');
    assertMay(actor, r.stage === 'clarify' ? 'clarify' : 'answer_design', r);
    const all = await listQuestions(tx, id);
    const open = openQuestions(all).filter((q) => q.stage === r.stage);
    if (open.length === 0) throw new Refused('stale', 'These questions were already answered.');
    const known = new Set(open.map((q) => q.id));
    if (given.answers.some((a) => !known.has(a.questionId))) throw new Refused('stale', 'These questions changed since the page loaded. Reload to see the latest.');
    if (open[0]?.kind === 'readback') return confirmReadback(tx, r, actor, open[0], given);

    const answered = open.map((q) => ({ q, a: answerFor(q, given) }));
    const missing = answered.filter((x) => x.a === null).length;
    if (missing) throw new Refused('bad_request', `${missing} question${missing > 1 ? 's have' : ' has'} no answer yet. Answer all of them, or go on without.`);
    const done = answered.map(({ q, a }) => ({ q, a: a as GivenAnswer }));
    for (const { q, a } of done) await saveAnswer(tx, q.id, a, actor);
    const stop = done.find(({ q, a }) => isStopQuestion(q.decision) && a.selected[0] === q.options[0]?.label);
    if (stop) return stopHere(tx, r, actor, stop.q);
    await addEvent(tx, id, {
      kind: 'answered', actor, text: `Answered ${done.length} question${done.length > 1 ? 's' : ''}.`, from: r.stage, to: r.stage === 'clarify' ? 'analyse' : 'interview',
      data: { round: open[0]?.round, answers: done.map(({ q, a }) => answerLine(q, a)) }, tellJira: actor.via === 'flightdeck',
    });
    const home = homePicked(done.find(({ q }) => q.decision === CODE_HOME)?.a.selected[0]);
    if (home) await chooseHome(tx, r, actor, home);
    if (r.stage === 'clarify') return goTo(tx, r, 'analyse');
    const answeredRows = done.map(({ q, a }) => ({ ...q, answer: a, answered_by: actor.name }));
    return patchRequest(tx, id, { ...isWorking, design: afterAnswers(designOf(r.design), answeredRows) });
  });
}

/** A new project gets its name and its home. Nothing is made outside FlightDeck yet. */
async function chooseHome(tx: Queryable, r: RequestRow, actor: Actor, home: HomeId): Promise<void> {
  if (!r.analysis || r.project_id !== null) return;
  const p = await insertProject(tx, { name: newProjectName(r.analysis, r.title), about: r.analysis.summary, home, requestId: r.id, chosenBy: actor.name });
  await addNote(tx, p.id, r.id, 'chosen', `${actor.name} chose ${HOME_NAME[home]} for its code.`);
  await patchRequest(tx, r.id, { project_id: p.id });
  await addEvent(tx, r.id, { kind: 'home_chosen', actor, data: { project: p.name, home }, tellJira: actor.via === 'flightdeck', text: `Chose ${HOME_NAME[home]} for the code of the new project “${p.name}”.` });
}

/** It was asked before, or is there already, and the person said so: the request ends here and points the way. */
async function stopHere(tx: Queryable, r: RequestRow, actor: Actor, q: QuestionRow): Promise<void> {
  const same = q.decision === SAME_AS ? (/\bREQ-\d{1,9}\b/.exec(q.question)?.[0] ?? null) : null;
  const other = same ? await findRequest(tx, same) : null;
  if (other?.stage === 'cancelled') throw new Refused('stale', `${other.id} was cancelled in the meantime. Say this one is different, so it goes on, or reopen ${other.id} first.`);
  await goTo(tx, r, 'cancelled', { previous_stage: 'analyse', duplicate_of: other?.id ?? null });
  await addEvent(tx, r.id, {
    kind: 'cancelled', actor, from: r.stage, to: 'cancelled', tellJira: true, data: other ? { duplicateOf: other.id } : {},
    text: other ? `Stopped this request: it is the same as ${other.id} “${other.title}”. Follow that one.` : 'Stopped this request: what TLE already has is enough.',
  });
  if (other) await addEvent(tx, other.id, { kind: 'asked_again', actor, data: { by: r.id }, text: `${r.asked_by_name} asked for the same thing (${r.id}).` });
}

/** The readback: nothing is written until a person says so. */
async function confirmReadback(tx: Queryable, r: RequestRow, actor: Actor, q: QuestionRow, given: GivenAnswers): Promise<void> {
  const a = answerFor(q, { answers: given.answers });
  if (!a) throw new Refused('bad_request', 'Say whether the decisions are right, or what to change.');
  const design = designOf(r.design);
  const write = a.selected.includes(WRITE) && !a.other;
  if (!write && (a.other ?? '').length < MIN_NOTE) throw new Refused('bad_request', `Say what to change (“${CHANGE}” needs a few words).`);
  await saveAnswer(tx, q.id, a, actor);
  if (write) {
    await addEvent(tx, r.id, { kind: 'confirmed', actor, text: 'Confirmed every design decision. The architecture can be written.', from: 'interview', to: 'design', tellJira: actor.via === 'flightdeck' });
    return goTo(tx, r, 'design', { design: { ...design, confirmed: true } });
  }
  const text = a.other as string;
  await addEvent(tx, r.id, { kind: 'changes_requested', actor, text: `Asked to change a design decision: ${text}`, from: 'interview', to: 'interview', tellJira: actor.via === 'flightdeck' });
  return patchRequest(tx, r.id, { ...isWorking, design: { ...design, confirmed: false, feedback: [...design.feedback, text], change: { text, by: actor.name } } });
}

// ------------------------------------------------------------------ approvals

export async function decide(db: Db, id: string, actor: Actor, given: GivenDecision): Promise<void> {
  const isBrd = given.doc === 'brd';
  const name = isBrd ? 'BRD' : 'architecture';
  await change(db, id, async (tx, r) => {
    assertStage(r, [isBrd ? 'brd_review' : 'design_review'], `The ${name} is not waiting for a decision.`);
    assertMay(actor, isBrd ? 'approve_brd' : 'approve_design', r);
    await assertKnownNotAsker(tx, actor, r);
    const doc = await latestDoc(tx, id, given.doc);
    const newer = given.decidedAt !== undefined && doc !== null && doc.created_at > given.decidedAt;
    if (!doc || newer || doc.version !== given.version || doc.status !== 'draft') throw new Refused('stale', `There is a newer version of the ${name}. Read that one, then decide.`);
    if (given.decidedAt !== undefined && r.stage_since > given.decidedAt) throw new Refused('stale', `The ${name} came back for a decision after you wrote this. Look again, then decide.`);
    const note = words(given.note);
    if (!given.approve && note.length < MIN_NOTE) throw new Refused('bad_request', 'Say what should change.');
    await decideDoc(tx, id, given.doc, doc.version, given.approve ? 'approved' : 'changes_requested', actor, note);
    if (isBrd) {
      // The mockup belongs to the BRD: one decision covers both.
      const mockup = await latestDoc(tx, id, 'mockup');
      if (mockup?.status === 'draft') await decideDoc(tx, id, 'mockup', mockup.version, given.approve ? 'approved' : 'changes_requested', actor, note);
    }
    const next = nextStage(r, given);
    await addEvent(tx, id, {
      kind: given.approve ? 'approved' : 'changes_requested', actor, from: r.stage, to: next, data: { doc: given.doc, version: doc.version }, tellJira: actor.via === 'flightdeck',
      text: given.approve ? `Approved the ${name}, version ${doc.version}.${note ? ` ${note}` : ''}` : `Asked for changes to the ${name}, version ${doc.version}: ${note}`,
    });
    if (isBrd) return goTo(tx, r, next, given.approve ? { needs_design: next === 'interview', design: startDesign(designOf(r.design)) } : {});
    const design = designOf(r.design);
    return goTo(tx, r, next, given.approve ? {} : { design: { ...design, feedback: [...design.feedback, note], change: { text: note, by: actor.name } } });
  });
}

function nextStage(r: RequestRow, given: GivenDecision): Stage {
  if (given.doc === 'architecture') return given.approve ? 'plan' : 'interview';
  if (!given.approve) return 'analyse';
  const needed = given.needsDesign ?? (r.analysis ? needsDesign(r.analysis) : true);
  return needed ? 'interview' : 'plan';
}

// ------------------------------------------------------------------ hold, cancel, retry

export async function hold(db: Db, id: string, actor: Actor, on: boolean, reason = ''): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMay(actor, 'hold', r);
    if (isOver(r.stage)) throw new Refused('stale', 'This request is finished.');
    if (r.on_hold === on) throw new Refused('stale', on ? 'This request is already on hold.' : 'This request is not on hold.');
    const note = words(reason, 500);
    // A job that is out when the hold lands is dropped; it starts again on resume.
    await patchRequest(tx, id, { on_hold: on, ...isWorking });
    await addEvent(tx, id, { kind: on ? 'held' : 'resumed', actor, text: `${on ? 'Put this request on hold' : 'Resumed this request'}${note ? `: ${note}` : '.'}`, tellJira: actor.via === 'flightdeck' });
    // A story deleted in Jira meanwhile may have been the last one open.
    if (!on) await settleBuild(tx, { ...r, on_hold: false });
  });
}

export async function cancel(db: Db, id: string, actor: Actor, reason: string): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMay(actor, 'cancel', r);
    if (isOver(r.stage)) throw new Refused('stale', r.stage === 'done' ? 'This request is done.' : 'This request is already cancelled.');
    const note = words(reason, 500);
    if (note.length < MIN_NOTE) throw new Refused('bad_request', 'Say why it is cancelled.');
    await goTo(tx, r, 'cancelled', { previous_stage: r.stage, on_hold: false });
    await addEvent(tx, id, { kind: 'cancelled', actor, text: `Cancelled this request: ${note}`, from: r.stage, to: 'cancelled', tellJira: actor.via === 'flightdeck' });
  });
}

export async function reopen(db: Db, id: string, actor: Actor): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMay(actor, 'cancel', r);
    if (r.stage !== 'cancelled') throw new Refused('stale', 'Only a cancelled request can be reopened.');
    const back = r.previous_stage ?? 'analyse';
    await goTo(tx, r, back, { previous_stage: null, duplicate_of: null });
    await addEvent(tx, id, { kind: 'reopened', actor, text: `Reopened this request at “${STAGE_INFO[back].label}”.`, from: 'cancelled', to: back, tellJira: actor.via === 'flightdeck' });
    await settleBuild(tx, { ...r, stage: back });
  });
}

export async function retry(db: Db, id: string, actor: Actor, staleMs: number): Promise<void> {
  await change(db, id, async (tx, r) => {
    // The developer whose story the Coding agent got stuck on may start it again too.
    assertMay(actor, r.stage === 'build' && may(actor, 'ask_code', r) ? 'ask_code' : 'change_request', r);
    assertStage(r, r.stage === 'build' && (await dueCode(tx, id)) ? ['build'] : AGENT_STAGES, 'No agent is due to work on this.');
    if (r.busy_since && Date.now() - r.busy_since.getTime() < staleMs) throw new Refused('stale', 'The agent is still working on it.');
    await patchRequest(tx, id, isWorking);
    await addEvent(tx, id, { kind: 'retried', actor, text: 'Asked the agent to try again.' });
  });
}

// ------------------------------------------------------------------ what was asked, comments

/** A change to what was asked. Before the BRD is approved POA reads it again; after that it is only recorded. */
export async function changeSource(db: Db, id: string, actor: Actor, given: { title: string; source: string }): Promise<'read_again' | 'recorded'> {
  return change(db, id, async (tx, r) => {
    assertMay(actor, 'change_request', r);
    const title = cleanField(given.title).slice(0, 200) || r.title;
    const source = cleanText(given.source).text.slice(0, 120_000);
    if (title === r.title && source === r.source_text) return 'recorded';
    if (!isBeforeApproval(r.stage)) {
      await addEvent(tx, id, {
        kind: 'request_changed', actor, tellJira: true, data: { title, source: source.slice(0, 4_000) },
        text: 'Changed what was asked, after the BRD was approved. It is recorded here, but the approved work does not change: raise a new request for it, or cancel this one.',
      });
      return 'recorded';
    }
    await dropOpenQuestions(tx, id);
    await goTo(tx, r, 'analyse', { title, source_text: source, source_version: r.source_version + 1 });
    await addEvent(tx, id, { kind: 'request_changed', actor, from: r.stage, to: 'analyse', text: 'Changed what was asked. POA reads it again.', tellJira: actor.via === 'flightdeck' });
    return 'read_again';
  });
}

/**
 * A comment joins the case file, and every agent job after it reads it. One from a Jira account with no seat is
 * kept for people to read, but the agents never see it: nobody knows whose words it holds.
 */
export async function comment(db: Db, id: string, actor: Actor, text: string): Promise<void> {
  const said = words(text, 2_000);
  if (!said) throw new Refused('bad_request', 'Write something first.');
  await change(db, id, async (tx, r) => addEvent(tx, id, { kind: 'comment', actor, text: said, data: { heard: actor.user !== null || isAsker(actor, r) }, tellJira: actor.via === 'flightdeck' }));
}

/** Something a person did in Jira that changes nothing here, but belongs in the history. */
export async function record(db: Db, id: string, actor: Actor, kind: string, text: string, data: Record<string, unknown> = {}): Promise<void> {
  await change(db, id, async (tx) => addEvent(tx, id, { kind, actor, text: cleanText(text).text, data }));
}

// ------------------------------------------------------------------ stories

const STATUS_WORDS: Readonly<Record<StoryStatus, string>> = { todo: 'To do', doing: 'In progress', done: 'Done', removed: 'Removed' };

/** Work status, not an approval: in Jira anyone on the project may move a story, but a linked seat is held to its rights. */
const assertMayMove = (actor: Actor, r: RequestRow): void => {
  if (actor.via === 'flightdeck' || actor.user) assertMay(actor, 'move_story', r);
};

export async function moveStory(db: Db, id: string, actor: Actor, ref: string, status: StoryStatus): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMayMove(actor, r);
    const s = await storyOf(tx, id, ref);
    if (s.status === status) return;
    if (s.status === 'removed' && (await wentWithApproval(tx, id, ref))) throw new Refused('stale', `${ref} belongs to a plan that was set aside when an approval was taken back, so it stays out. If it is still needed, add it as a new story.`);
    if (status !== 'removed') assertStage(r, STORY_STAGES, 'Stories move once the work is in build.');
    await updateStory(tx, id, ref, { status });
    await addEvent(tx, id, {
      kind: 'story_moved', actor, data: { ref, from: s.status, to: status },
      text: status === 'removed' ? `Removed the story “${s.title}”.` : `Moved ${ref} “${s.title}” from ${STATUS_WORDS[s.status]} to ${STATUS_WORDS[status]}.`,
    });
    await settleBuild(tx, r);
  });
}

/**
 * Its item in Jira is gone, or there again. That is so whatever state the request is in, and nobody's decision: a
 * story that comes back is what it was before, and one that a person had removed stays removed.
 */
export async function storyAway(db: Db, id: string, actor: Actor, ref: string, away: boolean): Promise<void> {
  await change(db, id, async (tx, r) => {
    const s = await storyOf(tx, id, ref);
    const to = away ? 'removed' : await storyBeforeAway(tx, id, ref);
    if (!to || s.status === to) return;
    await updateStory(tx, id, ref, { status: to });
    await addEvent(tx, id, {
      kind: 'story_moved', actor, data: { ref, from: s.status, to, ...(away ? { away } : {}) },
      text: away ? `Removed the story “${s.title}”: its item is no longer in Jira.` : `Brought back the story “${s.title}” as ${STATUS_WORDS[to]}: its item is in Jira again.`,
    });
    await settleBuild(tx, r);
  });
}

export async function renameStory(db: Db, id: string, actor: Actor, ref: string, title: string): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMayMove(actor, r);
    const s = await storyOf(tx, id, ref);
    const clean = cleanField(title).slice(0, 250);
    if (!clean || clean === s.title) return;
    await updateStory(tx, id, ref, { title: clean });
    await addEvent(tx, id, { kind: 'story_changed', actor, text: `Renamed ${ref} “${s.title}” to “${clean}”.`, data: { ref } });
  });
}

/** A story a person added by hand under the request in Jira. */
export async function addStory(db: Db, id: string, actor: Actor, s: { ref: string; title: string; description: string; status: StoryStatus }): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertMayMove(actor, r);
    assertStage(r, STORY_STAGES, 'Stories can be added once the documents are approved and the work is in build. Until then, say it in a comment.');
    const title = cleanField(s.title).slice(0, 250) || s.ref;
    await insertStory(tx, id, { ref: s.ref, title, detail: { description: words(s.description, 8_000) }, origin: actor.via, status: s.status });
    await addEvent(tx, id, { kind: 'story_added', actor, text: `Added the story ${s.ref} “${title}”.`, data: { ref: s.ref } });
    await settleBuild(tx, r);
  });
}
