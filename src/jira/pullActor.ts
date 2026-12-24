import type { Db } from '../db/db.js';
import { can, isAsker, Refused, type Actor, type AskedBy } from '../delivery/deliveryRules.js';
import type { Engine, Log } from '../delivery/engine.js';
import { personSays } from '../delivery/say.js';
import { toAdf } from './adf.js';
import type { JiraClient, JiraPerson } from './jiraClient.js';
import { linkedPerson, markComment, setDirty, type LinkRow } from './jiraRepo.js';
import { MARK } from './texts.js';

/** What every part of a pull shares: who did it, acting as them, and answering them. */

export interface PullDeps {
  db: Db;
  jira: JiraClient;
  engine: Engine;
  log: Log;
  urlOf: (requestId: string) => string | null;
}

export const SOMEONE: Actor = { user: null, name: 'Someone in Jira', via: 'jira' };

export async function actorOf(db: Db, p: JiraPerson | null): Promise<Actor> {
  if (!p) return SOMEONE;
  const linked = await linkedPerson(db, p.accountId);
  return { user: linked?.user ?? null, name: linked?.user.displayName ?? p.name, via: 'jira', account: p.accountId };
}

/** Says it once: a pass that reads the same change again does not repeat itself. */
export async function reply(d: PullDeps, key: string, link: LinkRow | null, text: string): Promise<void> {
  const body = `${MARK}${text}`;
  const last = (await d.jira.comments(key)).at(-1);
  if (last?.text.trim() === body.trim()) return;
  const id = await d.jira.comment(key, toAdf(body));
  if (link) await markComment(d.db, id, link.id);
}

/** A line in the case file for something in Jira that changed nothing here. Agents do not read it. */
export async function record(d: PullDeps, requestId: string, who: Actor, kind: string, text: string, data: Record<string, unknown>): Promise<void> {
  await personSays(d.db, { id: requestId }, who, 'NOTE', text, { kind, to: 'people', tellJira: false, data: { ...data, heard: false } });
  d.engine.changed(requestId);
}

/** The person who asked, or a product owner, may say what is asked for: the same rule as in the engine. */
export const mayChange = (who: Actor, r: AskedBy): boolean => isAsker(who, r) || can(who, 'gate.H1');
export function assertMayChange(who: Actor, r: AskedBy): void {
  if (!mayChange(who, r)) throw new Refused('forbidden', 'Only the person who asked, or a product owner, can change what was asked. Write it in a comment instead.');
}

/** Runs a person's action. A refusal becomes a reply, and the item is put right by the next push. */
export async function act(d: PullDeps, link: LinkRow, who: Actor, work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    await reply(d, link.issue_key ?? '', link, `${who.name}, this did not count. ${e.message}`);
    await setDirty(d.db, link.request_id);
    return false;
  }
}
