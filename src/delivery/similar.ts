import type { Queryable } from '../db/db.js';
import { searchQuery } from '../radar/contextRules.js';
import type { NewQuestion, PastRequest } from './deliveryRepo.js';
import { STAGE_INFO, type Stage } from './deliveryRules.js';
import type { Analysis } from './poa.js';
import { CODE_HOME } from './projects.js';

/**
 * Was this asked before? Twice: while a person still types (words alone, no AI), and again when POA has read the
 * request. The second time the request stops and asks: the same thing is never built twice without a person saying so.
 */

/** Marks the question whose answer stops the request, among the ordinary ones. */
export const SAME_AS = 'same_as';
export const ALREADY_THERE = 'already_there';
export const isStopQuestion = (decision: string | null): boolean => decision === SAME_AS || decision === ALREADY_THERE;
/** Answered by picking an option, never by words alone. */
export const mustPick = (decision: string | null): boolean => isStopQuestion(decision) || decision === CODE_HOME;

export interface Alike {
  id: string;
  title: string;
  stage: Stage;
  stageLabel: string;
  askedBy: number | null;
  askedByName: string;
  /** 0 to 1: how much of the words are shared. */
  score: number;
  createdAt: string;
}

/** Below this, shared words are chance. */
export const ALIKE = 0.34;
/** From this on it is asked even if POA did not notice. */
export const VERY_ALIKE = 0.7;

const COMMON = new Set('the and for are but can did get got had has her him his how its let may not now off one our out own per see she too two use was way who why yes yet you all any new about after also been before being could does each from have into just like make more must need needs only over please request should show some such than that their them then there these they this those want when where which will with would your'.split(' '));
const stem = (w: string): string => w.replace(/(?:ings?|edly|ed|ers?|ies|es|s)$/, (end) => (w.length - end.length >= 4 ? '' : end));
export const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !COMMON.has(w)).slice(0, 400).map(stem));

const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => [...a].filter((w) => b.has(w)).length;

/** With fewer words than this to go by, a shared one says little, and nobody finds out what others wrote by guessing words. */
const FEW_WORDS = 5;

/** Names count as much as the whole text: two short requests with the same name are most likely the same. */
export function likeness(a: { title: string; text: string }, b: { title: string; text: string }): number {
  const [ta, tb] = [wordsOf(a.title), wordsOf(b.title)];
  const [xa, xb] = [wordsOf(`${a.title} ${a.text}`), wordsOf(`${b.title} ${b.text}`)];
  const title = ta.size && tb.size ? shared(ta, tb) / Math.max(ta.size, tb.size) : 0;
  const text = xa.size && xb.size ? shared(xa, xb) / Math.max(FEW_WORDS, Math.min(xa.size, xb.size)) : 0;
  return Math.round((title * 0.5 + text * 0.5) * 100) / 100;
}

const numberOf = (id: string): number => Number(id.replace(/\D/g, ''));
/** Only the later of two asks about the earlier one. Else each could end for the sake of the other, and nothing gets built. */
const isEarlier = (id: string, than: string): boolean => numberOf(id) < numberOf(than);

/** Earlier requests like this one, the most alike first. A cancelled one is not in anybody's way. */
export async function findAlike(db: Queryable, about: { title: string; text: string; not?: string }, limit = 4): Promise<Alike[]> {
  const query = searchQuery(`${about.title} ${about.text.slice(0, 2_000)}`);
  if (!query) return [];
  const { rows } = await db.query<{ id: string; title: string; source: string; stage: Stage; asked_by: number | null; asked_by_name: string; created_at: Date }>(
    `SELECT id, title, left(source_text, 4000) AS source, stage, asked_by, asked_by_name, created_at FROM delivery_requests
     WHERE id <> $1 AND stage <> 'cancelled' AND to_tsvector('english', title || ' ' || left(source_text, 20000)) @@ to_tsquery('english', $2)
     ORDER BY ts_rank(to_tsvector('english', title || ' ' || left(source_text, 20000)), to_tsquery('english', $2)) DESC, updated_at DESC LIMIT 25`,
    [about.not ?? '', query],
  );
  return rows
    .filter((r) => about.not === undefined || isEarlier(r.id, about.not))
    .map((r) => ({
      id: r.id, title: r.title, stage: r.stage, stageLabel: STAGE_INFO[r.stage].label, askedBy: r.asked_by, askedByName: r.asked_by_name, createdAt: r.created_at.toISOString(),
      score: likeness({ title: about.title, text: about.text.slice(0, 4_000) }, { title: r.title, text: r.source }),
    }))
    .filter((r) => r.score >= ALIKE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** The earlier request this one repeats: POA says so, or nearly every word is the same. */
export function repeats(id: string, a: Analysis, past: readonly PastRequest[], alike: readonly Alike[]): { id: string; title: string; stage: Stage } | null {
  const live = past.filter((p) => p.stage !== 'cancelled' && isEarlier(p.id, id));
  const said = a.same_as.map((other) => live.find((p) => p.id === other)).find((p) => p !== undefined);
  const near = alike.find((x) => x.score >= VERY_ALIKE);
  const hit = said ?? near;
  return hit ? { id: hit.id, title: hit.title, stage: hit.stage } : null;
}

export const sameQuestion = (e: { id: string; title: string; stage: Stage }): NewQuestion => ({
  decision: SAME_AS,
  question: `This looks like ${e.id} “${e.title}”, which is at “${STAGE_INFO[e.stage].label}”. Is it the same?`,
  why: 'The same thing should not be built twice. If it is the same, this request stops here and points to that one.',
  options: [
    { label: `Yes, the same: stop this one and follow ${e.id}`, description: '', recommended: false },
    { label: 'No, it is different: go on', description: 'POA goes on and writes the BRD.', recommended: false },
  ],
});

/** Everything that was asked for is there already, by project memory's own words. */
export const allThere = (a: Analysis): boolean => a.memoryChecked && a.requirements.length > 0 && a.requirements.every((r) => r.exists === 'exists' && r.evidence.trim() !== '');

export const thereQuestion = (a: Analysis): NewQuestion => ({
  decision: ALREADY_THERE,
  question: 'Project memory says TLE already has all of this. Do you still need something?',
  why: a.requirements.slice(0, 4).map((r) => `${r.text} (${r.evidence})`).join(' ').slice(0, 900),
  options: [
    { label: 'What is there is enough: stop this request', description: '', recommended: false },
    { label: 'It is not enough: go on', description: 'Say in your own words what is missing, if you can.', recommended: false },
  ],
});
