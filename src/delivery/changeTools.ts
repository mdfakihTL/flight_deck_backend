import type { Db, Queryable } from '../db/db.js';
import { hasJiraAccount } from '../jira/jiraRepo.js';
import { cleanText } from '../radar/contextRules.js';
import { addEvent, findRequest, listStories, patchRequest, type RequestPatch, type RequestRow, type StoryRow } from './deliveryRepo.js';
import { Refused, STAGE_INFO, type Actor, type Stage } from './deliveryRules.js';

/** What every change to a request shares: one transaction with the request locked, and the checks that come first. */

export const MIN_NOTE = 3;
export const words = (s: string | undefined, max = 4_000): string => cleanText(s ?? '').text.slice(0, max);
export const isWorking = { busy_since: null, busy_token: null, attempts: 0, last_error: null } as const satisfies RequestPatch;

export async function change<T>(db: Db, id: string, fn: (tx: Queryable, r: RequestRow) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const r = await findRequest(tx, id, true);
    if (!r) throw new Refused('not_found', 'No such request.');
    const out = await fn(tx, r);
    await patchRequest(tx, id, { jira_dirty: true });
    return out;
  });
}

export const assertStage = (r: RequestRow, stages: readonly Stage[], what: string): void => {
  if (r.stage === 'cancelled') throw new Refused('stale', 'This request was cancelled. Reopen it first.');
  if (!stages.includes(r.stage)) throw new Refused('stale', `${what} It is now at “${STAGE_INFO[r.stage].label}”.`);
  if (r.on_hold) throw new Refused('stale', 'This request is on hold. Resume it first.');
};

export const goTo = async (tx: Queryable, r: RequestRow, to: Stage, patch: RequestPatch = {}): Promise<void> => patchRequest(tx, r.id, { ...isWorking, ...patch, stage: to });

/** Raised in Jira from an account nobody linked: only somebody whose own Jira account is known is surely not the one who asked. */
export async function assertKnownNotAsker(tx: Queryable, actor: Actor, r: RequestRow): Promise<void> {
  if (actor.via === 'jira' || !actor.user || actor.user.superAdmin || r.asked_by !== null || r.asked_by_account === null) return;
  if (await hasJiraAccount(tx, actor.user.id)) return;
  throw new Refused('forbidden', `${r.asked_by_name} asked for this in Jira, from an account that is not linked to a seat. Ask the super admin to link your own Jira account, so it is clear you are not approving your own request.`);
}

/** Ready for QA when every story is done; back to build when one opens again. Nothing moves while the request is on hold. */
export async function settleBuild(tx: Queryable, r: RequestRow): Promise<void> {
  if (r.on_hold) return;
  const live = (await listStories(tx, r.id)).filter((s) => s.status !== 'removed');
  const finished = live.length > 0 && live.every((s) => s.status === 'done');
  if (r.stage === 'build' && finished) {
    await goTo(tx, r, 'release');
    await addEvent(tx, r.id, { kind: 'built', actor: 'flight_control', text: `${live.length === 1 ? 'The story is' : `All ${live.length} stories are`} done. QA checks the result now.`, from: 'build', to: 'release', tellJira: true });
  } else if ((r.stage === 'done' || r.stage === 'release') && !finished) {
    await goTo(tx, r, 'build');
    await addEvent(tx, r.id, { kind: 'reopened', actor: 'flight_control', text: 'A story is open again, so this request is back in build.', from: r.stage, to: 'build', tellJira: true });
  }
}

export const storyOf = async (tx: Queryable, id: string, ref: string): Promise<StoryRow> => {
  const s = (await listStories(tx, id)).find((x) => x.ref === ref);
  if (!s) throw new Refused('not_found', 'No such story.');
  return s;
};
