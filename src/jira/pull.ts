import { findRequest, type Priority, type RequestRow } from '../delivery/deliveryRepo.js';
import { isOver, labelOf, Refused, type StoryStatus } from '../delivery/deliveryRules.js';
import type { Engine } from '../delivery/engine.js';
import { KNOWN, readCommand } from './commands.js';
import { isEarlier, isGateId, isOpenGate } from './gates.js';
import { isDropped, type Category, type JiraComment, type JiraIssue, type JiraPerson } from './jiraClient.js';
import { addLink, commentsSeen, linkByKey, linkByLabels, markComment, markFile, patchLink, removeLink, seenNow, setDirty, type LinkRow } from './jiraRepo.js';
import { isOwnMove, lastMove, movedSince } from './ownMove.js';
import { act, actorOf, record, reply, SOMEONE, type PullDeps } from './pullActor.js';
import { gateMoved, openHere, plainAnswer, runCommand, tookItBack } from './pullGates.js';
import { edited, sourceOf, trusted } from './pullText.js';
import { EARLIER, MARK, welcome } from './texts.js';
import { isOlder } from './wants.js';

/**
 * What people did in Jira, carried into FlightDeck. Every action goes through the same engine as the app, as
 * the person who did it, so the same rules decide. A move that is not allowed is answered in a comment, and
 * the push after this puts the item back. FlightDeck's own changes are told apart by comparing with what it
 * wrote and last saw there, never by who made them: its Jira account may also be a person's.
 */

const STORY_STATUS: Readonly<Record<Category, Exclude<StoryStatus, 'removed'>>> = { new: 'todo', indeterminate: 'doing', done: 'done' };

// ------------------------------------------------------------------ an item FlightDeck does not know yet

/** Jira's five usual priorities, and what many teams call the top one. */
const priorityOf = (name: string): Priority => (/^(highest|urgent|critical|blocker)$/i.test(name) ? 'urgent' : /^(high|major)$/i.test(name) ? 'high' : /^(low|lowest|minor|trivial)$/i.test(name) ? 'low' : 'normal');

async function adopt(d: PullDeps, issue: JiraIssue): Promise<void> {
  const who = await actorOf(d.db, issue.creator);
  let raised: Awaited<ReturnType<Engine['raise']>>;
  try {
    const files = await trusted(d, issue.attachments, { asked_by: who.user?.id ?? null, asked_by_account: who.account ?? null });
    raised = await d.engine.raise(who, { title: issue.summary, text: await sourceOf(d, issue.summary, issue.description, files), channel: 'jira', priority: priorityOf(issue.priority), projects: [], dept: 'tech', key: `jira:${issue.key}` });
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

/** Something a person added under a request: the stories come from the spec, so it joins the case file as their words. Once. */
async function noteAdded(d: PullDeps, root: LinkRow, issue: JiraIssue): Promise<void> {
  const mark = `item:${issue.key}`;
  if ((await commentsSeen(d.db, [mark])).size > 0) return;
  const who = await actorOf(d.db, issue.creator);
  await act(d, root, who, () => d.engine.comment(root.request_id, who, `added ${issue.key} “${issue.summary}” under this request in Jira${issue.description ? `: ${issue.description}` : '.'}`));
  await reply(d, issue.key, null, `${who.name}, this is in the request’s case file now. It is not a story of its own: the stories come from the tech spec. For something separate, make an item of its own in this project.`);
  await markComment(d.db, mark, root.id);
}

async function newItem(d: PullDeps, issue: JiraIssue, joinedAt: Date): Promise<void> {
  const parent = issue.parentKey ? await linkByKey(d.db, issue.parentKey) : null;
  if (parent) {
    // Something added under a decision or a story is that item's own business. One FlightDeck made and lost track of is nobody's story.
    if (issue.labels.includes('flightdeck') && issue.summary.startsWith(`${parent.request_id}: `)) return;
    if (parent.role === 'root' && !parent.gone) await noteAdded(d, parent, issue);
    return;
  }
  if (issue.level < 0 || new Date(issue.created) < joinedAt) return;
  await adopt(d, issue);
}

// ------------------------------------------------------------------ comments

/** The other half of tookItBack: the move this /back is about was not read yet, so there is nothing to say no to. */
const isAboutTheMove = (link: LinkRow, issue: JiraIssue, c: JiraComment): boolean => tookItBack(link, issue, [c]) && movedSince(link, issue);

async function readComment(d: PullDeps, link: LinkRow, issue: JiraIssue, c: JiraComment): Promise<void> {
  const who = await actorOf(d.db, c.author);
  const command = readCommand(c.text);
  if (command?.word === 'unknown') {
    await reply(d, link.issue_key ?? '', link, `${who.name}, FlightDeck does not know “/${command.rest}”. It knows ${KNOWN}.`);
    return;
  }
  if (command) {
    if (command.word === 'back' && isAboutTheMove(link, issue, c)) return;
    await act(d, link, who, () => runCommand(d, link, who, command, new Date(c.created)));
    return;
  }
  if ((await plainAnswer(d, link, who, c)) === 'answered') return;
  const where = link.role === 'root' ? '' : `(on ${link.issue_key ?? 'an item'}) `;
  await act(d, link, who, () => d.engine.comment(link.request_id, who, `${where}${c.text}`));
}

async function readComments(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<JiraComment[]> {
  const all = await d.jira.comments(issue.key);
  const seen = await commentsSeen(d.db, all.map((c) => c.id));
  for (const c of all) {
    if (seen.has(c.id)) continue;
    if (!c.text.startsWith(MARK) && c.text.trim()) await readComment(d, link, issue, c);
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

async function moved(d: PullDeps, link: LinkRow, issue: JiraIssue, r: RequestRow): Promise<void> {
  const { person, at } = moverOf(issue);
  const who = await actorOf(d.db, person);
  const say = (text: string): Promise<void> => reply(d, issue.key, link, `${who.name}, ${text}`);
  const toDone = issue.category === 'done';
  // Jira files "Rejected" and "Won't do" under done too. They end an item, and are nobody's yes.
  const dropped = toDone && isDropped(issue.statusName);
  // Whatever happens below, the push puts the item where the request says it belongs.
  await setDirty(d.db, r.id);
  switch (link.role) {
    case 'gate':
      return gateMoved(d, link, issue, r, who, at);
    case 'story':
      if (dropped) return say(`“${issue.statusName}” changes nothing here: ${link.ref} is part of the approved spec. To leave it out, comment /changes at the gate that waits and say so, or /back to take the approval back.`);
      return void (await act(d, link, who, () => d.engine.moveStory(r.id, who, link.ref, STORY_STATUS[issue.category])));
    case 'questions':
      if (!toDone || !(await openHere(d, link)) || isOver(r.stage)) return;
      return say(dropped ? `“${issue.statusName}” answers nothing here, so this still waits. Answer in a comment, or comment /cancel and the reason to stop the request.` : 'this question has no answer yet. Answer it in a comment. This item then moves to Done by itself.');
    default:
      if (toDone && !isOver(r.stage)) return say(`this request is not finished: it is at “${labelOf(r.stage)}”. It moves to Done by itself when it is live. To stop it, comment /cancel and the reason.`);
      if (!toDone && r.stage === 'not_taken') await act(d, link, who, () => d.engine.reopen(r.id, who));
      else if (!toDone && r.stage === 'closed') return say('this is finished. For something more, make a new item in this project.');
  }
}

/** A move to Done that may be FlightDeck's own or this person's never counts. If it was theirs, they hear how to say so. */
async function unsure(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<void> {
  if (issue.category !== 'done' || isDropped(issue.statusName) || link.role !== 'gate' || !(await stillWaits(d, link))) return;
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
    const labelled = await linkByLabels(d.db, issue.labels);
    const its = labelled && (await findRequest(d.db, labelled.request_id));
    // Older than the request: the label is of an earlier one with that number, so it says nothing here.
    const mine = its && isOlder(its, issue.created) ? null : labelled;
    if (mine && mine.issue_key === null) {
      await patchLink(d.db, mine.id, { issue_key: key, text_unread: true, making_at: null });
      link = await linkByKey(d.db, key);
    } else if (mine && (await isOwnCopy(d, mine, issue))) return;
  }
  if (!link) return newItem(d, issue, joinedAt);
  await readKnown(d, link, issue);
}

/** An item of the flow before this one is left as it is. Whoever does something there hears once where the request goes on. */
async function earlier(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<void> {
  const all = await d.jira.comments(issue.key);
  const seen = await commentsSeen(d.db, all.map((c) => c.id));
  const said = all.filter((c) => !seen.has(c.id) && !c.text.startsWith(MARK));
  if ((said.length > 0 || movedSince(link, issue)) && !all.some((c) => c.text.includes(EARLIER))) await reply(d, issue.key, link, `By the way, ${EARLIER}`);
  for (const c of said) await markComment(d.db, c.id, link.id);
  await patchLink(d.db, link.id, seenNow(issue));
}

/** Everything people did on an item since FlightDeck last read it, each thing as the person who did it. */
async function readKnown(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<void> {
  if (isEarlier(link)) return earlier(d, link, issue);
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
  if (isEarlier(link)) return false;
  if (link.role === 'questions') return (await openHere(d, link)) !== undefined;
  const r = await findRequest(d.db, link.request_id);
  return link.role === 'gate' && r !== null && isGateId(link.ref) && isOpenGate(r, link.ref);
}

/** An item FlightDeck does not find any more: deleted, moved away, or closed to its account. Jira answers the same to all three. */
export async function pullGone(d: PullDeps, link: LinkRow): Promise<void> {
  const key = link.issue_key ?? '';
  if ((await d.jira.issue(key))?.key === key) return;
  const back = await stillWaits(d, link);
  const what = link.role === 'root' ? `Deleted ${key}, this request’s item in Jira. The request goes on in FlightDeck only.` : `Deleted ${key} in Jira.${back ? ' A decision still waits on it, so FlightDeck makes it again.' : link.role === 'story' ? ` ${link.ref} goes on in FlightDeck.` : ''}`;
  await record(d, link.request_id, SOMEONE, 'jira_gone', what, { key });
  if (back) await removeLink(d.db, link.id);
  else await patchLink(d.db, link.id, { gone: true });
  await setDirty(d.db, link.request_id);
}

/**
 * It is there again (restored, moved back, or open to FlightDeck's account again). What people did there meanwhile is
 * read like any other change, under the same rules. It is marked as back last, so a pass that fails on the way does
 * all of this again.
 */
export async function pullBack(d: PullDeps, link: LinkRow): Promise<void> {
  const key = link.issue_key ?? '';
  const issue = await d.jira.issue(key);
  if (issue?.key !== key) return;
  await readKnown(d, link, issue);
  await record(d, link.request_id, SOMEONE, 'jira_back', `${key} is in Jira again.`, { key });
  await patchLink(d.db, link.id, { gone: false });
  await setDirty(d.db, link.request_id);
}
