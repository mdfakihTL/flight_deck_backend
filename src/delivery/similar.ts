import type { Queryable } from '../db/db.js';
import { searchQuery } from '../radar/contextRules.js';
import { labelOf, type Stage } from './deliveryRules.js';

/** Was this asked before? By counting words alone, no AI: what the Duplicate Finder starts from. */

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
     WHERE id <> $1 AND stage <> 'not_taken' AND to_tsvector('english', title || ' ' || left(source_text, 20000)) @@ to_tsquery('english', $2)
     ORDER BY ts_rank(to_tsvector('english', title || ' ' || left(source_text, 20000)), to_tsquery('english', $2)) DESC, updated_at DESC LIMIT 25`,
    [about.not ?? '', query],
  );
  return rows
    .filter((r) => about.not === undefined || isEarlier(r.id, about.not))
    .map((r) => ({
      id: r.id, title: r.title, stage: r.stage, stageLabel: labelOf(r.stage), askedBy: r.asked_by, askedByName: r.asked_by_name, createdAt: r.created_at.toISOString(),
      score: likeness({ title: about.title, text: about.text.slice(0, 4_000) }, { title: r.title, text: r.source }),
    }))
    .filter((r) => r.score >= ALIKE)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
