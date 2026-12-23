import { WRITE } from '../delivery/architect.js';
import { findRequest, latestDoc, listQuestions, openQuestions, type QuestionRow, type RequestRow } from '../delivery/deliveryRepo.js';
import { isOver, Refused, STAGE_INFO, type Actor, type StoryStatus } from '../delivery/deliveryRules.js';
import type { Engine } from '../delivery/engine.js';
import { readAnswers, readCommand, type Command } from './commands.js';
import { isDropped, type Category, type JiraComment, type JiraIssue, type JiraPerson } from './jiraClient.js';
import { addLink, commentsSeen, linkByKey, linkByLabels, linksOf, markComment, markFile, patchLink, removeLink, seenNow, setDirty, type LinkRole, type LinkRow } from './jiraRepo.js';
import { isOwnMove, lastMove, movedSince } from './ownMove.js';
import { act, actorOf, reply, SOMEONE, type PullDeps } from './pullActor.js';
import { backFromJira, releaseFromJira, releaseMoved, reviewFromJira } from './pullCrew.js';
import { edited, sourceOf, trusted } from './pullText.js';
import { MARK, welcome } from './texts.js';

/**
 * What people did in Jira, carried into FlightDeck. Every action goes through the same engine as the app, as
 * the person who did it, so the same rules decide. A move that is not allowed is answered in a comment, and
 * the push after this puts the item back. FlightDeck's own changes are told apart by comparing with what it
 * wrote and last saw there, never by who made them: its Jira account may also be a person's.
 */

/** Items whose move to Done is somebody's yes. */
const GATES: readonly LinkRole[] = ['brd', 'design', 'release'];
const STORY_STATUS: Readonly<Record<Category, StoryStatus>> = { new: 'todo', indeterminate: 'doing', done: 'done' };

// ------------------------------------------------------------------ an item FlightDeck does not know yet

async function adopt(d: PullDeps, issue: JiraIssue): Promise<void> {
  const who = await actorOf(d.db, issue.creator);
  let raised: Awaited<ReturnType<Engine['raise']>>;
  try {
    const files = await trusted(d, issue.attachments, { asked_by: who.user?.id ?? null, asked_by_account: who.account ?? null });
    raised = await d.engine.raise(who, { title: issue.summary, source: await sourceOf(d, issue.summary, issue.description, files), key: `jira:${issue.key}` });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    await reply(d, issue.key, null, `${who.name}, FlightDeck did not take this as a request. ${e.message}${e.code === 'daily_cap' ? ' Comment here then, and FlightDeck takes it.' : ''}`);
    return;
  }
  const { request } = raised;
  const link = await d.db.transaction(async (tx) => {
    const made = await addLink(tx, { requestId: request.id, role: 'root', ref: '', label: `fd-${request.id.toLowerCase()}`, origin: 'jira', isEpic: issue.level > 0, key: issue.key });
    for (const a of issue.attachments) await markFile(tx, made.id, { direction: 'in', name: a.name, jira_id: a.id });
    // Its words are read. Not marked as read to the end yet: a pass that fails below comes back for the rest.
    await patchLink(tx, made.id, { ...seenNow(issue), jira_updated: '' });
    return made;
  });
  await setDirty(d.db, request.id);
  await greet(d, link, request);
  await readComments(d, link, issue);
  await patchLink(d.db, link.id, seenNow(issue));
}

/** Tells the person who made it that FlightDeck took it, and how to go on from there. Once. */
async function greet(d: PullDeps, link: LinkRow, r: RequestRow): Promise<void> {
  await reply(d, link.issue_key ?? '', link, welcome(r, d.urlOf(r.id)).slice(MARK.length));
  await patchLink(d.db, link.id, { shown_at: new Date() });
}

async function adoptStory(d: PullDeps, root: LinkRow, issue: JiraIssue): Promise<void> {
  const who = await actorOf(d.db, issue.creator);
  try {
    await d.engine.addStory(root.request_id, who, { ref: issue.key, title: issue.summary, description: issue.description, status: STORY_STATUS[issue.category] });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    // Not linked, so the next change to this item asks again.
    await reply(d, issue.key, null, `${who.name}, FlightDeck did not take this as a story. ${e.message} Any later change to this item asks again.`);
    return;
  }
  const link = await addLink(d.db, { requestId: root.request_id, role: 'story', ref: issue.key, label: `fd-${issue.key.toLowerCase()}`, origin: 'jira', key: issue.key });
  await patchLink(d.db, link.id, { ...seenNow(issue), shown_version: 1, links_done: true });
}

async function newItem(d: PullDeps, issue: JiraIssue, joinedAt: Date): Promise<void> {
  const parent = issue.parentKey ? await linkByKey(d.db, issue.parentKey) : null;
  if (parent) {
    // Something added under a decision or a story is that item's own business. One FlightDeck made and lost track of is nobody's story.
    if (issue.labels.includes('flightdeck') && issue.summary.startsWith(`${parent.request_id}: `)) return;
    if (parent.role === 'root' && !parent.gone) await adoptStory(d, parent, issue);
    return;
  }
  if (issue.level < 0 || new Date(issue.created) < joinedAt) return;
  await adopt(d, issue);
}

// ------------------------------------------------------------------ comments

const onlyRound = (link: LinkRow, all: readonly QuestionRow[]): QuestionRow[] =>
  openQuestions(all).filter((q) => (link.role === 'questions' ? q.stage === 'clarify' : q.stage === 'interview') && String(q.round) === link.ref);

const isQuestionLink = (l: LinkRow): boolean => l.role === 'questions' || l.role === 'design_questions';

/** The questions a comment may answer: this item's round, or on the request itself whatever is open now. */
async function openHere(d: PullDeps, link: LinkRow): Promise<QuestionRow[]> {
  const all = await listQuestions(d.db, link.request_id);
  return isQuestionLink(link) ? onlyRound(link, all) : openQuestions(all);
}

/**
 * A decision or an answer counts only for what this person could read when they gave it: the item made for that
 * decision, in the version Jira shows, before they wrote.
 */
async function shownFor(d: PullDeps, link: LinkRow, role: LinkRole, ref: string, at: Date): Promise<LinkRow> {
  const item = link.role === role && link.ref === ref ? link : (await linksOf(d.db, link.request_id)).find((l) => l.role === role && l.ref === ref);
  if (!item?.issue_key || item.gone || !item.shown_at) throw new Refused('stale', 'What waits now is not in Jira yet. Its own item appears here in a moment: read that, then decide.');
  if (at < item.shown_at) throw new Refused('stale', `Something newer came in after you wrote this. Read ${item.issue_key}, then decide.`);
  return item;
}

const roundShown = async (d: PullDeps, link: LinkRow, open: readonly QuestionRow[], at: Date): Promise<void> => {
  const q = open[0];
  if (q) await shownFor(d, link, q.stage === 'clarify' ? 'questions' : 'design_questions', String(q.round), at);
};

async function runCommand(d: PullDeps, link: LinkRow, who: Actor, c: Exclude<Command, { word: 'unknown' }>, at: Date): Promise<void> {
  const { engine } = d;
  const id = link.request_id;
  switch (c.word) {
    case 'hold':
      return engine.hold(id, who, true, c.rest);
    case 'resume':
      return engine.hold(id, who, false, c.rest);
    case 'cancel':
      return engine.cancel(id, who, c.rest);
    case 'reopen':
      return engine.reopen(id, who);
    case 'retry':
      return engine.retry(id, who);
    case 'back':
      return backFromJira(d, link, who, c.rest, at);
    case 'build':
      if (link.role !== 'story') throw new Refused('bad_request', 'Comment /build on the item of the story the Coding agent should write.');
      return engine.askForCode(id, who, { refs: [link.ref], note: c.rest });
    case 'approve':
    case 'changes':
      return decideFromJira(d, link, who, c.word === 'approve', c.rest, at);
    case 'assume':
    case 'recommended':
    case 'answer': {
      const open = await openHere(d, link);
      await roundShown(d, link, open, at);
      const answers = c.word === 'answer' || c.rest ? readAnswers(c.rest, open, true) : [];
      if (answers === null) throw new Refused('bad_request', 'The answers could not be read. Write one numbered line for each question, eg “1. Yes, for all branches”, or letters, eg “1A 2C”.');
      return engine.answer(id, who, { answers, assumeRest: c.word !== 'answer' });
    }
  }
}

/** Approve or ask for changes: on a decision's own item, or on the request for whatever waits now. */
async function decideFromJira(d: PullDeps, link: LinkRow, who: Actor, approve: boolean, note: string, at: Date): Promise<void> {
  const r = await findRequest(d.db, link.request_id);
  const open = await openHere(d, link);
  if (open[0]?.kind === 'readback' && (isQuestionLink(link) || link.role === 'root')) {
    await roundShown(d, link, open, at);
    return d.engine.answer(link.request_id, who, { answers: [{ questionId: open[0].id, ...(approve ? { selected: [WRITE] } : { other: note }) }] });
  }
  if (link.role === 'story') return reviewFromJira(d, link, who, approve, note, at);
  if (link.role === 'release' || (link.role === 'root' && r?.stage === 'release')) {
    if (r?.stage === 'release') await shownFor(d, link, 'release', '', at);
    return releaseFromJira(d, link, who, approve, note, at);
  }
  const doc = link.role === 'brd' || (link.role === 'root' && r?.stage === 'brd_review') ? 'brd' : link.role === 'design' || (link.role === 'root' && r?.stage === 'design_review') ? 'architecture' : null;
  if (!doc) throw new Refused('stale', `Nothing here is waiting for an approval. The request is at “${r ? STAGE_INFO[r.stage].label : ''}”.`);
  const item = await shownFor(d, link, doc === 'brd' ? 'brd' : 'design', '', at);
  return d.engine.decide(link.request_id, who, { doc, version: item.shown_version, approve, note, decidedAt: at });
}

async function readComment(d: PullDeps, link: LinkRow, c: JiraComment): Promise<void> {
  const who = await actorOf(d.db, c.author);
  const command = readCommand(c.text);
  if (command?.word === 'unknown') {
    await reply(d, link.issue_key ?? '', link, `${who.name}, FlightDeck does not know “/${command.rest}”. It knows /approve, /changes, /answer, /assume, /recommended, /build, /back, /hold, /resume, /cancel, /reopen and /retry.`);
    return;
  }
  if (command) {
    await act(d, link, who, () => runCommand(d, link, who, command, new Date(c.created)));
    return;
  }
  const open = isQuestionLink(link) ? await openHere(d, link) : [];
  const answers = open.length && open[0]?.kind === 'question' ? readAnswers(c.text, open, false) : null;
  if (answers) {
    await act(d, link, who, async () => {
      await roundShown(d, link, open, new Date(c.created));
      await d.engine.answer(link.request_id, who, { answers });
    });
    return;
  }
  const where = link.role === 'root' ? '' : `(on ${link.issue_key ?? 'an item'}) `;
  await act(d, link, who, () => d.engine.comment(link.request_id, who, `${where}${c.text}`));
}

async function readComments(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<JiraComment[]> {
  const all = await d.jira.comments(issue.key);
  const seen = await commentsSeen(d.db, all.map((c) => c.id));
  for (const c of all) {
    if (seen.has(c.id)) continue;
    if (!c.text.startsWith(MARK) && c.text.trim()) await readComment(d, link, c);
    await markComment(d.db, c.id, link.id);
  }
  return all;
}

// ------------------------------------------------------------------ status

/** Who last moved it there, from the item's own history. Nobody known: treated as someone with no seat. */
function moverOf(issue: JiraIssue): { person: JiraPerson | null; at: Date } {
  const last = lastMove(issue);
  return last && last.toStatus === issue.statusName ? { person: last.author, at: new Date(last.at) } : { person: null, at: new Date(issue.updated) };
}

/**
 * Moved to Done by mistake, and the same person wrote /back right after. Comments are read before moves, so there was
 * nothing to take back yet when that was read. The move is then no approval, and the push puts the item back.
 */
function tookItBack(link: LinkRow, issue: JiraIssue, comments: readonly JiraComment[]): boolean {
  if (link.role === 'root' || link.role === 'story' || issue.category !== 'done') return false;
  const { person, at } = moverOf(issue);
  return person !== null && comments.some((c) => c.author?.accountId === person.accountId && new Date(c.created) > at && readCommand(c.text)?.word === 'back');
}

async function moved(d: PullDeps, link: LinkRow, issue: JiraIssue, r: RequestRow): Promise<void> {
  const { person, at } = moverOf(issue);
  const who = await actorOf(d.db, person);
  const say = (text: string): Promise<void> => reply(d, issue.key, link, text);
  const toDone = issue.category === 'done';
  // Jira files "Rejected" and "Won't do" under done too. They end an item, and are nobody's yes.
  const dropped = toDone && isDropped(issue.statusName);
  if (link.role === 'story') {
    await act(d, link, who, () => d.engine.moveStory(r.id, who, link.ref, dropped ? 'removed' : STORY_STATUS[issue.category]));
    return;
  }
  // Whatever happens below, the push puts the item where the request says it belongs.
  await setDirty(d.db, r.id);
  if (link.role === 'root') {
    if (toDone && !isOver(r.stage)) return say(`${who.name}, this request is not finished: it is at “${STAGE_INFO[r.stage].label}”. It moves to Done by itself when every story is done and QA has accepted the result. To stop it, comment /cancel and the reason.`);
    if (!toDone && r.stage === 'cancelled') await act(d, link, who, () => d.engine.reopen(r.id, who));
    else if (!toDone && r.stage === 'done') return say(`${who.name}, this is done and accepted. To go on, move a story back or add a new one under this item.`);
    return;
  }
  if (isQuestionLink(link)) {
    const open = onlyRound(link, await listQuestions(d.db, r.id));
    if (!toDone || open.length === 0 || isOver(r.stage)) return;
    if (dropped) return say(`${who.name}, “${issue.statusName}” answers nothing here, so this still waits. Answer in a comment, or comment /cancel and the reason to stop the request.`);
    if (open[0]?.kind === 'readback') await act(d, link, who, () => decideFromJira(d, link, who, true, '', at));
    else return say(`${who.name}, these questions have no answers yet. Answer them in a comment, eg “1A 2C”, or comment ${link.role === 'questions' ? '/assume to go on with assumptions' : '/recommended to take the recommended options'}. This item then moves to Done by itself.`);
    return;
  }
  if (link.role === 'release') return releaseMoved(d, link, issue, r, who, dropped, at);
  const waiting = r.stage === (link.role === 'brd' ? 'brd_review' : 'design_review');
  const approved = (await latestDoc(d.db, r.id, link.role === 'brd' ? 'brd' : 'architecture'))?.status === 'approved';
  if (toDone && !dropped && !waiting && approved) return;
  if (r.stage === 'cancelled' && (!toDone || dropped)) return dropped ? undefined : say(`${who.name}, this request is cancelled, so this stays closed. To go on with it, comment /reopen.`);
  if (approved && (!toDone || dropped)) return say(`${who.name}, this was already approved, so it stays Done. If that was not meant, comment /back: it then waits for a decision again.`);
  if (dropped && !waiting) return;
  if (dropped) return say(`${who.name}, “${issue.statusName}” is not an approval, so this still waits. To ask for changes, comment /changes and say what should be different. To stop the request, comment /cancel and the reason.`);
  if (toDone) await act(d, link, who, () => decideFromJira(d, link, who, true, '', at));
}

/** A move to Done that may be FlightDeck's own or this person's never counts. If it was theirs, they hear how to say so. */
async function unsure(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<void> {
  if (issue.category !== 'done' || isDropped(issue.statusName) || !GATES.includes(link.role) || !(await stillWaits(d, link))) return;
  const who = await actorOf(d.db, lastMove(issue)?.author ?? null);
  if (who.user) await reply(d, issue.key, link, `${who.name}, FlightDeck cannot tell this move from one of its own, because both use the same Jira account. So it did not count. If you approve this, comment /approve.`);
}

// ------------------------------------------------------------------ one item, and items that are gone

/** An item FlightDeck made twice, or made again after the first was gone for a while: not something a person added. */
async function isOwnCopy(d: PullDeps, mine: LinkRow, issue: JiraIssue): Promise<boolean> {
  if (issue.summary !== mine.summary && !issue.summary.startsWith(`${mine.request_id}: `)) return false;
  return issue.creator?.accountId === (await d.jira.myself()).accountId;
}

/** Reads one item that changed. Reading it twice changes nothing the second time. */
export async function pullIssue(d: PullDeps, key: string, updated: string, joinedAt: Date): Promise<void> {
  const known = await linkByKey(d.db, key);
  if (known && (known.gone || (known.jira_updated && Date.parse(updated) <= Date.parse(known.jira_updated)))) return;
  // The search can lag behind; the item itself is always current.
  const issue = await d.jira.issue(key);
  if (!issue) return;
  let link = known;
  if (!link) {
    // Made by FlightDeck, but the answer never arrived. A label that already has its item is a copy a person made.
    const mine = await linkByLabels(d.db, issue.labels);
    if (mine && mine.issue_key === null) {
      await patchLink(d.db, mine.id, { issue_key: key, text_unread: true, making_at: null });
      link = await linkByKey(d.db, key);
    } else if (mine && (await isOwnCopy(d, mine, issue))) return;
  }
  if (!link) return newItem(d, issue, joinedAt);
  await readKnown(d, link, issue);
}

/** Everything people did on an item since FlightDeck last read it, each thing as the person who did it. */
async function readKnown(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<void> {
  const r = await findRequest(d.db, link.request_id);
  if (r && link.role === 'root' && link.origin === 'jira' && !link.shown_at) await greet(d, link, r);
  const comments = await readComments(d, link, issue);
  await edited(d, link, issue);
  const own = await isOwnMove(d.jira, link, issue);
  // Never read before and never moved: this is only the status new items start in.
  const born = link.status_name === '' && !issue.changes.some((c) => c.toStatus !== undefined);
  const now = await findRequest(d.db, link.request_id);
  if (now && movedSince(link, issue) && !born && !own) {
    if (tookItBack(link, issue, comments)) await setDirty(d.db, now.id);
    else await moved(d, link, issue, now);
  }
  if (own) {
    await unsure(d, link, issue);
    // It got through late, and the request may have moved on since: the push looks again.
    await setDirty(d.db, link.request_id);
  }
  // Last, so a pass that fails half-way reads this item again. After a refused move it differs from what the push wants.
  await patchLink(d.db, link.id, { ...seenNow(issue), ...(own ? { moving_to: null, moving_at: null } : {}) });
}

/** Whether a decision still waits on this item, so a deleted one must come back. */
async function stillWaits(d: PullDeps, link: LinkRow): Promise<boolean> {
  if (isQuestionLink(link)) return onlyRound(link, await listQuestions(d.db, link.request_id)).length > 0;
  const stage = (await findRequest(d.db, link.request_id))?.stage;
  return (link.role === 'brd' && stage === 'brd_review') || (link.role === 'design' && stage === 'design_review') || (link.role === 'release' && stage === 'release');
}

/** An item FlightDeck does not find any more: deleted, moved away, or closed to its account. Jira answers the same to all three. */
export async function pullGone(d: PullDeps, link: LinkRow): Promise<void> {
  const key = link.issue_key ?? '';
  if ((await d.jira.issue(key))?.key === key) return;
  if (link.role === 'story') {
    await d.engine.storyAway(link.request_id, SOMEONE, link.ref, true);
    await patchLink(d.db, link.id, { gone: true });
    return;
  }
  const back = await stillWaits(d, link);
  const what = link.role === 'root' ? `Deleted ${key}, this request’s item in Jira. The request goes on in FlightDeck only.` : `Deleted ${key} in Jira.${back ? ' A decision still waits on it, so FlightDeck makes it again.' : ''}`;
  await d.engine.record(link.request_id, SOMEONE, 'jira_gone', what, { key });
  if (back) await removeLink(d.db, link.id);
  else await patchLink(d.db, link.id, { gone: true });
  await setDirty(d.db, link.request_id);
}

/**
 * It is there again (restored, moved back, or open to FlightDeck's account again). A story is first what it was before;
 * then what people did there meanwhile is read like any other change, under the same rules. It is marked as back
 * last, so a pass that fails on the way does all of this again.
 */
export async function pullBack(d: PullDeps, link: LinkRow): Promise<void> {
  const key = link.issue_key ?? '';
  const issue = await d.jira.issue(key);
  if (issue?.key !== key) return;
  if (link.role === 'story') await d.engine.storyAway(link.request_id, SOMEONE, link.ref, false);
  await readKnown(d, link, issue);
  await d.engine.record(link.request_id, SOMEONE, 'jira_back', `${key} is in Jira again.`, { key });
  await patchLink(d.db, link.id, { gone: false });
  await setDirty(d.db, link.request_id);
}
