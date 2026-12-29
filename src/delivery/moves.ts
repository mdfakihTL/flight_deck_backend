import type { Db, Queryable } from '../db/db.js';
import { askCode } from './codeRepo.js';
import { findRequest, insertQuestion, listStories, patchRequest, updateStory, type NewQuestion, type RequestPatch, type RequestRow } from './deliveryRepo.js';
import { AGENT_NAME, infoOf, labelOf, Refused, type Stage } from './deliveryRules.js';
import type { Facts } from './facts.js';
import { agentSays, controlSays, FREE } from './say.js';

/** How a request goes from one step to the next. Agents' jobs and people's decisions both come through here. */

/** One change to a request, locked, and Jira told. */
export async function change<T>(db: Db, id: string, fn: (tx: Queryable, r: RequestRow) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const r = await findRequest(tx, id, true);
    if (!r) throw new Refused('not_found', 'No such request.');
    const out = await fn(tx, r);
    await patchRequest(tx, id, { jira_dirty: true });
    return out;
  });
}

const slugOf = (title: string): string => title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28).replace(/-$/, '');
/** The branch of a request, by rule. After a merge the next round gets one of its own. */
export const branchName = (r: Pick<RequestRow, 'id' | 'title' | 'kind' | 'rework_count'>, again = false): string =>
  `${r.kind === 'bug' || again ? 'fix' : 'feature'}/${r.id.toLowerCase()}-${slugOf(r.title)}${again ? `-${r.rework_count + 1}` : ''}`;

/** Opens the next step: agents get a hand-off, people a gate. */
export async function enter(tx: Queryable, r: RequestRow, to: Stage, patch: RequestPatch = {}): Promise<void> {
  const facts: Facts = { ...r.facts, ...patch.facts, done: [] };
  await patchRequest(tx, r.id, { ...FREE, ...patch, facts, stage: to, approvals: [], readback: 'none' });
  const info = infoOf(to);
  if (info?.gate) {
    const who = info.signatures?.map((g) => g.label).join(' + ') ?? 'a person';
    await controlSays(tx, r, 'NOTE', 'people', `Gate ${info.gate} is open: waiting for ${who}.`, {
      kind: 'gate_open', fromStage: r.stage, toStage: to, tech: `gate: ${info.gate}\nsignatures: [${info.signatures?.map((g) => g.key).join(', ') ?? ''}]`, feed: { tone: 'system', text: `${r.id} waits at ${info.gate}: ${who}.` },
    });
    return;
  }
  const lead = info?.agents?.[0];
  if (lead) await controlSays(tx, r, 'HANDOFF', lead, `Hand-off: ${info.label.toLowerCase()} for ${r.id}.`, { kind: 'entered', fromStage: r.stage, toStage: to, tech: `type: HANDOFF\ncase: ${r.id}\nto: ${lead}\ntask: ${to}` });
}

/** The end of a request. */
export async function close(tx: Queryable, r: RequestRow, how: { stage: 'closed' | 'not_taken'; outcome: string; text: string; duplicateOf?: string }): Promise<void> {
  await patchRequest(tx, r.id, { ...FREE, stage: how.stage, previous_stage: r.stage, outcome: how.outcome, approvals: [], readback: 'none', on_hold: false, hold_reason: null, ...(how.duplicateOf ? { duplicate_of: how.duplicateOf } : {}) });
  await controlSays(tx, r, 'ACK', r.asker_id, how.text, { kind: 'closed', fromStage: r.stage, toStage: how.stage, tellJira: true, feed: { tone: how.stage === 'closed' ? 'good' : 'person', text: `${r.id} “${r.title}”: ${how.outcome}.` } });
}

/** An agent asks instead of guessing. The request waits for that one answer. */
export async function ask(tx: Queryable, r: RequestRow, q: NewQuestion): Promise<void> {
  await insertQuestion(tx, r.id, r.stage, q);
  await patchRequest(tx, r.id, FREE);
  const role = q.toRole.replace(/_/g, ' ');
  await agentSays(tx, r, q.from, 'UNABLE', q.question, { to: 'people', kind: 'asked', tellJira: true, tech: `type: UNABLE\nneeds: an answer from the ${role}${q.why ? `\nwhy: ${q.why}` : ''}`, feed: { tone: 'warn', text: `${AGENT_NAME[q.from]} has a question for the ${role} on ${r.id}.` } });
}

/** The change is on GitHub, and is run there before its review. */
export const PUBLISHED = 'published';
/** The hidden tests are out to be run. */
export const TRYING = 'trying';
export const isDone = (r: Pick<RequestRow, 'facts'>, job: string): boolean => r.facts.done?.includes(job) ?? false;
export const withDone = (r: Pick<RequestRow, 'facts'>, ...jobs: string[]): Facts => ({ ...r.facts, done: [...new Set([...(r.facts.done ?? []), ...jobs])] });
export const withoutDone = (r: Pick<RequestRow, 'facts'>, job: string): Facts => ({ ...r.facts, done: (r.facts.done ?? []).filter((d) => d !== job) });

/** What this round of rework has to put right, by story. */
export const fixesOf = (r: Pick<RequestRow, 'facts' | 'rework_count'>): readonly { ref: string; text: string }[] => (r.rework_count > 0 ? (r.facts.fixes ?? []) : []);

export interface Fix {
  /** The story to do again; every open story when it is not known which. */
  ref?: string;
  text: string;
  /** For the case file, which people read who may not see the code. */
  said?: string;
}

/** Back to Build with what is wrong. After a merge the work goes on a branch of its own. */
export async function sendBack(tx: Queryable, r: RequestRow, fixes: readonly Fix[], o: { byAgent: false | 'run' | 'tests'; askedBy: { id: number | null; name: string } }): Promise<void> {
  const live = (await listStories(tx, r.id)).filter((s) => s.status !== 'removed');
  const each = live.map((s) => ({ ref: s.ref, own: fixes.filter((f) => f.ref === undefined || f.ref === s.ref) })).filter((f) => f.own.some((x) => x.text));
  const forStory = each.map((f) => ({ ref: f.ref, text: f.own.map((x) => x.text).join('\n') }));
  const said = each.map((f) => `${f.ref}: ${f.own.map((x) => x.said ?? x.text).join('\n')}`).join('\n');
  const again = r.merged;
  // Counted apart: what a run found before the review takes nothing from the rounds of the hidden tests after it.
  const [autoRounds, runRounds] = [r.facts.autoRounds ?? 0, r.facts.runRounds ?? 0];
  const rounds = { false: { autoRounds: 0, runRounds: 0 }, run: { autoRounds, runRounds: runRounds + 1 }, tests: { autoRounds: autoRounds + 1, runRounds: 0 } }[`${o.byAgent}`];
  const back: RequestPatch = {
    rework_count: r.rework_count + 1, facts: { ...r.facts, fixes: forStory, ...rounds },
    ...(again ? { branch: branchName(r, true), pull_url: null, merged: false } : {}),
  };
  // What was merged is in the repository now: the next round reads it there.
  if (again) await tx.query("UPDATE delivery_code SET status = 'approved' WHERE request_id = $1 AND status = 'checked'", [r.id]);
  if (r.build_way === 'B') for (const f of forStory) await askCode(tx, { requestId: r.id, ref: f.ref, feedback: f.text, askedBy: o.askedBy.id, askedByName: o.askedBy.name, autoRound: o.byAgent === 'run' ? rounds.runRounds : rounds.autoRounds });
  // Tested once, they were done. They are in work again, here and in Jira.
  for (const f of forStory) await updateStory(tx, r.id, f.ref, { status: 'doing' });
  await enter(tx, r, 'build', back);
  await controlSays(tx, r, 'NOTE', r.build_way === 'B' ? 'coding' : (r.builder ?? 'developer'), `Back to Build${again ? ` on ${back.branch ?? 'a fix branch'}` : ''}. ${said}`.slice(0, 1_900), { kind: 'sent_back', feed: { tone: 'warn', text: `${r.id} goes back to Build (round ${r.rework_count + 1}).` } });
}

export const assertOpen = (r: RequestRow): void => {
  if (r.stage === 'closed' || r.stage === 'not_taken') throw new Refused('stale', `This request is over: ${r.outcome ?? labelOf(r.stage)}.`);
  if (r.on_hold) throw new Refused('stale', 'This request is on hold. Resume it first.');
};
