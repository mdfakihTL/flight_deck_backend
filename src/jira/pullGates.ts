import { findRequest, listEvents, listQuestions, openQuestions, type QuestionRow, type RequestRow } from '../delivery/deliveryRepo.js';
import { gateStage, infoOf, isOver, labelOf, personId, Refused, type Actor, type GateId } from '../delivery/deliveryRules.js';
import { answerText, keepsTogether, pickedIn, readCommand, type Command, type CommandWord } from './commands.js';
import { isGateId, isOpenGate, isPast, openGate, openVersion, questionRef, readbackNow } from './gates.js';
import { isDropped, type JiraComment, type JiraIssue } from './jiraClient.js';
import { linksOf, type LinkRole, type LinkRow } from './jiraRepo.js';
import { lastMove } from './ownMove.js';
import { act, reply, type PullDeps } from './pullActor.js';
import { stillToSign } from './texts.js';

/** Decisions and answers people give in Jira: by a command, by a plain answer, or by moving a gate's item to Done. */

const ALL_EVENTS = 5_000;
const NOT_THERE = 'What waits now is not in Jira yet. Its own item shows it in a moment: read that, then decide.';

/** The item made for this decision or question, if this person could read there what they decided on, before they wrote. */
async function shownFor(d: PullDeps, link: LinkRow, role: LinkRole, ref: string, at: Date, version: number): Promise<void> {
  const item = link.role === role && link.ref === ref ? link : (await linksOf(d.db, link.request_id)).find((l) => l.role === role && l.ref === ref);
  if (!item?.issue_key || item.gone || !item.shown_at) throw new Refused('stale', NOT_THERE);
  if (item.shown_version < version || at < item.shown_at) throw new Refused('stale', `Something newer came in after you wrote this. Read the newer version in ${item.issue_key}, then decide.`);
}

const requestOf = async (d: PullDeps, link: LinkRow): Promise<RequestRow> => {
  const r = await findRequest(d.db, link.request_id);
  if (!r) throw new Refused('not_found', 'No such request.');
  return r;
};

// ------------------------------------------------------------------ questions

const questionsOf = async (d: PullDeps, id: string): Promise<QuestionRow[]> => openQuestions(await listQuestions(d.db, id));
/** The open question of this item, or on the request itself the one that is open now. */
export async function openHere(d: PullDeps, link: LinkRow): Promise<QuestionRow | undefined> {
  const open = await questionsOf(d, link.request_id);
  return link.role === 'questions' ? open.find((q) => questionRef(q) === link.ref) : open[0];
}

async function answer(d: PullDeps, link: LinkRow, who: Actor, said: string, at: Date): Promise<void> {
  const q = await openHere(d, link);
  if (!q) throw new Refused('stale', 'There is no open question here.');
  if (!said.trim()) throw new Refused('bad_request', 'Write the answer after it, eg “/answer A”.');
  await shownFor(d, link, 'questions', questionRef(q), at, 1);
  await d.engine.answer(link.request_id, who, answerText(q, said), at);
}

/** Any comment on a question's own item is an answer, from whoever may give it. Somebody else's joins the case file. */
export async function plainAnswer(d: PullDeps, link: LinkRow, who: Actor, c: JiraComment): Promise<'answered' | 'a comment'> {
  if (link.role !== 'questions' || !(await openHere(d, link))) return 'a comment';
  let other = false;
  await act(d, link, who, async () => {
    try {
      await answer(d, link, who, c.text, new Date(c.created));
    } catch (e) {
      if (!(e instanceof Refused) || e.code !== 'forbidden') throw e;
      other = true;
    }
  });
  return other ? 'a comment' : 'answered';
}

// ------------------------------------------------------------------ the gates

/** The gate a command on this item is about: the item's own, or on the request whichever waits. It must be open and readable in Jira. */
async function gateHere(d: PullDeps, link: LinkRow, r: RequestRow, at: Date): Promise<GateId> {
  if (link.role === 'story') throw new Refused('bad_request', 'A story is not decided on by itself. Comment on the item of the gate that waits, or on the request itself.');
  if (link.role === 'questions') throw new Refused('bad_request', 'This item is a question. Answer it in a comment.');
  const gate = link.role === 'gate' && isGateId(link.ref) ? link.ref : openGate(r);
  if (!gate || !isOpenGate(r, gate)) throw new Refused('stale', `Nothing waits for that here. The request is at “${labelOf(r.stage)}”.`);
  await shownFor(d, link, 'gate', gate, at, openVersion(await listEvents(d.db, r.id, ALL_EVENTS), gate));
  return gate;
}

const NO: Readonly<Partial<Record<GateId, string>>> = { H2: 'Ask for changes', H4: 'Request changes', H5: 'Found a problem', H6: 'Not yet' };
const HOW_ELSE: Readonly<Partial<Record<GateId, string>>> = {
  H0: 'Comment `/pick` and the numbers, eg `/pick 1 3` (or `/pick 1 3 together`), or `/pick none`.', H1: 'At triage, comment `/close` and the reason, or `/merge` and the request it repeats.', H3: 'Comment `/build` for the Coding agent, or `/mine` to build it yourself.',
};

const ticked = (r: RequestRow): string[] => r.candidates.filter((c) => c.picked).map((c) => c.id);

/** The gate's yes, by /approve or by moving its item to Done. */
async function sayYes(d: PullDeps, link: LinkRow, who: Actor, note: string, at: Date): Promise<void> {
  const r = await requestOf(d, link);
  const gate = await gateHere(d, link, r, at);
  if (gate === 'H3') throw new Refused('bad_request', r.readback === 'ready' ? 'The Coding agent’s plan waits for `/confirm` from the person who asked it.' : (HOW_ELSE.H3 ?? ''));
  if (gate === 'H0') return d.engine.pick(r.id, who, ticked(r));
  await d.engine.decide(r.id, who, { choice: infoOf(r.stage)?.options?.[0] ?? '', note, gate, since: at });
  const left = stillToSign(await requestOf(d, link));
  if (left) await reply(d, link.issue_key ?? '', link, `${who.name}, your signature is in. ${left} Until then this item stays open.`);
}

async function sayOther(d: PullDeps, link: LinkRow, who: Actor, c: { word: CommandWord; rest: string }, at: Date): Promise<void> {
  const r = await requestOf(d, link);
  const gate = await gateHere(d, link, r, at);
  const decide = (choice: string, more: { mergeWith?: string } = {}): Promise<void> => d.engine.decide(r.id, who, { choice, note: c.rest, gate, since: at, ...more });
  if (c.word === 'changes') {
    const choice = NO[gate];
    if (!choice) throw new Refused('bad_request', HOW_ELSE[gate] ?? 'That is not a choice here.');
    return decide(choice);
  }
  if (gate !== 'H1') throw new Refused('bad_request', `/${c.word} is for triage (H1). This waits at ${gate}.`);
  if (c.word === 'close') return decide('Close with a reason');
  const mergeWith = /\bREQ-\d{1,9}\b/i.exec(c.rest)?.[0]?.toUpperCase();
  if (!mergeWith) throw new Refused('bad_request', 'Say which request it is merged with, eg “/merge REQ-1001”.');
  return decide('Merge with existing', { mergeWith });
}

async function pick(d: PullDeps, link: LinkRow, who: Actor, rest: string, at: Date): Promise<void> {
  const r = await requestOf(d, link);
  if ((await gateHere(d, link, r, at)) !== 'H0') throw new Refused('stale', 'There is nothing to pick any more.');
  const ids = pickedIn(rest, r.candidates);
  if (!ids) throw new Refused('bad_request', `Write the numbers from the list, eg “/pick 1”. There ${r.candidates.length === 1 ? 'is one need' : `are ${r.candidates.length} needs`}.`);
  await d.engine.pick(r.id, who, ids, keepsTogether(rest));
}

async function buildWord(d: PullDeps, link: LinkRow, who: Actor, word: 'build' | 'confirm' | 'mine', at: Date): Promise<void> {
  const r = await requestOf(d, link);
  const gate = await gateHere(d, link, r, at);
  if (gate !== 'H3') throw new Refused('stale', `How it is built is chosen at H3. This waits at ${gate}.`);
  if (word === 'mine') return d.engine.buildMyself(r.id, who);
  if (word === 'build') return d.engine.askBuild(r.id, who);
  const plan = readbackNow(await listEvents(d.db, r.id, ALL_EVENTS));
  if (r.readback === 'ready' && plan && at < plan.at) throw new Refused('stale', 'The Coding agent said what it will change after you wrote this. Read that, then comment /confirm.');
  await d.engine.confirmBuild(r.id, who);
}

// ------------------------------------------------------------------ taking it back

const DECIDED = new Set(['signed', 'taken_back', 'cancelled', 'reopened']);

/**
 * /back counts for what stood when it was written: a decision somebody took after that is not undone by it. What this
 * person did in Jira meanwhile was read in the order they did it, so of that only something they took back already
 * counts. A move to Done that FlightDeck has not read yet is handled by tookItBack: there is nothing to undo then.
 */
async function back(d: PullDeps, link: LinkRow, who: Actor, note: string, at: Date): Promise<void> {
  const r = await requestOf(d, link);
  if (link.role === 'story' || link.role === 'questions') throw new Refused('bad_request', 'There is no decision on this item to take back. Comment /back on the item of the gate, or on the request itself for the last one.');
  const later = (await listEvents(d.db, r.id, ALL_EVENTS)).filter((e) => e.actor_type === 'person' && e.at > at && DECIDED.has(e.kind) && (e.kind === 'taken_back' || e.via !== 'jira' || e.from_id !== personId(who))).at(0);
  if (later) throw new Refused('stale', `${later.actor_name} did something here after you wrote this, so nothing was taken back. Look again, then decide.`);
  await d.engine.goBack(r.id, who, { ...(link.role === 'gate' && isGateId(link.ref) ? { gate: gateStage(link.ref) } : {}), note });
}

/**
 * Moved to Done by mistake, and the same person wrote /back right after. Comments are read before moves, so there was
 * nothing to take back yet when that was read. The move is then no approval, and the push puts the item back.
 */
export function tookItBack(link: LinkRow, issue: JiraIssue, comments: readonly JiraComment[]): boolean {
  if (link.role !== 'gate' || issue.category !== 'done') return false;
  const last = lastMove(issue);
  const person = last?.toStatus === issue.statusName ? last.author : null;
  return person !== null && last !== undefined && comments.some((c) => c.author?.accountId === person.accountId && Date.parse(c.created) > Date.parse(last.at) && readCommand(c.text)?.word === 'back');
}

// ------------------------------------------------------------------ one command

export async function runCommand(d: PullDeps, link: LinkRow, who: Actor, c: Exclude<Command, { word: 'unknown' }>, at: Date): Promise<void> {
  const { engine } = d;
  const id = link.request_id;
  switch (c.word) {
    case 'approve': return sayYes(d, link, who, c.rest, at);
    case 'changes':
    case 'close':
    case 'merge': return sayOther(d, link, who, c, at);
    case 'pick': return pick(d, link, who, c.rest, at);
    case 'build':
    case 'confirm':
    case 'mine': return buildWord(d, link, who, c.word, at);
    case 'pushed': return engine.pushed(id, who);
    case 'answer': return answer(d, link, who, c.rest, at);
    case 'hold': return engine.hold(id, who, true, c.rest);
    case 'resume':
    case 'retry': return engine.hold(id, who, false, c.rest);
    case 'cancel': return engine.cancel(id, who, c.rest);
    case 'reopen': return engine.reopen(id, who);
    case 'back': return back(d, link, who, c.rest, at);
  }
}

// ------------------------------------------------------------------ a gate's item was moved

export async function gateMoved(d: PullDeps, link: LinkRow, issue: JiraIssue, r: RequestRow, who: Actor, at: Date): Promise<void> {
  const say = (text: string): Promise<void> => reply(d, issue.key, link, `${who.name}, ${text}`);
  const gate = link.ref as GateId;
  const toDone = issue.category === 'done';
  const dropped = toDone && isDropped(issue.statusName);
  if (isOpenGate(r, gate)) {
    if (dropped) return say(`“${issue.statusName}” decides nothing here, so this still waits. ${gate === 'H1' ? 'To close it, comment /close and the reason.' : (HOW_ELSE[gate] ?? 'To send it back, comment /changes and say what should be different.')} To stop the request, comment /cancel and the reason.`);
    if (toDone) await act(d, link, who, () => sayYes(d, link, who, '', at));
    return;
  }
  if (isPast(r, gateStage(gate)) || r.stage === 'closed') return toDone && !dropped ? undefined : say('this was already decided, so it stays Done. If that was not meant, comment /back: where it can still be taken back, it waits for a decision again.');
  if (isOver(r.stage)) return toDone ? undefined : say('this request was stopped, so this stays closed. To go on with it, comment /reopen.');
  if (toDone) return say(`there is nothing to decide here yet: the request is at “${labelOf(r.stage)}”. This item opens again when it is.`);
}
