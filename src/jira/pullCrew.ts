import { latestCode } from '../delivery/codeRepo.js';
import { latestDoc, listStories, type RequestRow } from '../delivery/deliveryRepo.js';
import { Refused, STAGE_INFO, type Actor } from '../delivery/deliveryRules.js';
import type { BackTo } from '../delivery/goBack.js';
import type { Category, JiraIssue } from './jiraClient.js';
import { linksOf, type LinkRole, type LinkRow } from './jiraRepo.js';
import { act, reply, type PullDeps } from './pullActor.js';

/** Decisions people take in Jira on the Coding agent's work and at the release gate, and taking an approval back. */

export async function reviewFromJira(d: PullDeps, link: LinkRow, who: Actor, approve: boolean, note: string, at: Date): Promise<void> {
  const c = await latestCode(d.db, link.request_id, link.ref);
  if (c?.status !== 'checked') throw new Refused('stale', `No code for ${link.ref} waits for a review. To finish this story, move it to Done.`);
  await d.engine.decideCode(link.request_id, who, { ref: link.ref, version: c.version, approve, note, decidedAt: at });
}

/** Which decision `/back` takes back on an item. */
const BACK_ON: Readonly<Partial<Record<LinkRole, BackTo>>> = { brd: 'brd_review', design_questions: 'interview', design: 'design_review', release: 'release' };

/** On an approval's own item that one, on a story the approval of its code, and on the request itself the nearest one. */
export async function backFromJira(d: PullDeps, link: LinkRow, who: Actor, note: string, at: Date): Promise<void> {
  if (link.role === 'story') return undoFromJira(d, link, who, at);
  const to = BACK_ON[link.role];
  if (!to && link.role !== 'root') throw new Refused('bad_request', 'There is no approval on this item to take back. Comment /back on the item of the approval, or on the request itself for the last one.');
  return d.engine.goBack(link.request_id, who, { ...(to ? { to } : {}), note, decidedAt: at });
}

async function undoFromJira(d: PullDeps, link: LinkRow, who: Actor, at: Date): Promise<void> {
  const version = (await latestCode(d.db, link.request_id, link.ref))?.version ?? 0;
  await d.engine.undoCode(link.request_id, who, { ref: link.ref, version, decidedAt: at });
}

const TOKEN = /^\s*([A-Z][A-Z0-9-]{0,20})\b[\s:,;]*/i;

/** "S1 FDT-12: the total is wrong": the stories named first, by their own id or their item's key, then the words. */
export function storiesNamed(text: string, known: ReadonlyMap<string, string>): { refs: string[]; note: string } {
  const refs: string[] = [];
  let rest = text;
  for (let m = TOKEN.exec(rest); m; m = TOKEN.exec(rest)) {
    const ref = known.get((m[1] ?? '').toUpperCase());
    if (!ref) break;
    refs.push(ref);
    rest = rest.slice(m[0].length);
  }
  return { refs: [...new Set(refs)], note: rest.trim() };
}

export async function releaseFromJira(d: PullDeps, link: LinkRow, who: Actor, approve: boolean, said: string, at: Date): Promise<void> {
  const id = link.request_id;
  const version = (await latestDoc(d.db, id, 'release_plan'))?.version ?? 0;
  if (approve) return d.engine.decideRelease(id, who, { version, approve, note: said, decidedAt: at });
  const known = new Map((await listStories(d.db, id)).filter((s) => s.status !== 'removed').map((s) => [s.ref.toUpperCase(), s.ref]));
  for (const l of await linksOf(d.db, id)) if (l.role === 'story' && l.issue_key) known.set(l.issue_key.toUpperCase(), l.ref);
  const { refs, note } = storiesNamed(said, known);
  if (refs.length === 0) throw new Refused('bad_request', 'Say which stories go back to build, then why, eg “/changes S1 The total is wrong”.');
  return d.engine.decideRelease(id, who, { version, approve, note, reopen: refs, decidedAt: at });
}

/** Somebody moved the item QA accepts the result on. */
export async function releaseMoved(d: PullDeps, link: LinkRow, issue: Pick<JiraIssue, 'key' | 'statusName'> & { category: Category }, r: RequestRow, who: Actor, dropped: boolean, at: Date): Promise<void> {
  const toDone = issue.category === 'done';
  const say = (text: string): Promise<void> => reply(d, issue.key, link, `${who.name}, ${text}`);
  if (r.stage === 'release') {
    if (dropped) return say(`“${issue.statusName}” is not a yes, so this still waits. To send stories back, comment /changes with their ids and why, eg “/changes S1 The total is wrong”.`);
    if (toDone) await act(d, link, who, () => releaseFromJira(d, link, who, true, '', at));
    return;
  }
  if (r.stage === 'done' && (!toDone || dropped)) return say('this was accepted already, so it stays Done. If that was not meant, comment /back. To go on, move a story back or add a new one under the request.');
  if (r.stage === 'cancelled') return toDone ? undefined : say('this request is cancelled, so this stays closed. To go on with it, comment /reopen.');
  if (r.stage !== 'done' && toDone) return say(`there is nothing to accept yet: the request is at “${STAGE_INFO[r.stage].label}”.`);
}
