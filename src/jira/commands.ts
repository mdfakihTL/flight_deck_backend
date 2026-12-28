import type { Candidate, QuestionRow } from '../delivery/deliveryRepo.js';

/** What people type in a Jira comment to act on a request. Pure. */

export type CommandWord = 'approve' | 'changes' | 'close' | 'merge' | 'pick' | 'build' | 'confirm' | 'mine' | 'pushed' | 'answer' | 'hold' | 'resume' | 'retry' | 'cancel' | 'reopen' | 'back';

const WORDS: Readonly<Record<string, CommandWord>> = {
  approve: 'approve', approved: 'approve', changes: 'changes', change: 'changes', close: 'close', merge: 'merge', pick: 'pick', build: 'build', confirm: 'confirm', mine: 'mine', pushed: 'pushed',
  answer: 'answer', answers: 'answer', hold: 'hold', resume: 'resume', retry: 'retry', cancel: 'cancel', reopen: 'reopen', back: 'back', undo: 'back',
};
export const KNOWN = [...new Set(Object.values(WORDS))].map((w) => `/${w}`).join(', ').replace(/, (?=[^,]*$)/, ' and ');

export type Command = { word: CommandWord; rest: string } | { word: 'unknown'; rest: string };

/** A comment that starts with a slash is a command; anything else is a plain comment (null). */
export function readCommand(text: string): Command | null {
  const m = /^\s*\/([a-z]{2,20})\b[\s:,-]*([\s\S]*)$/i.exec(text);
  if (!m) return null;
  const typed = (m[1] ?? '').toLowerCase();
  const word = Object.hasOwn(WORDS, typed) ? WORDS[typed] : undefined;
  return word ? { word, rest: (m[2] ?? '').trim() } : { word: 'unknown', rest: typed };
}

/**
 * What somebody means who answers a question with a letter: "B", "b)" or "B: the alarms went off". The option's own
 * words, with theirs after it. Anything else is an answer in their own words. "A new start" is not the letter A.
 */
export function answerText(q: Pick<QuestionRow, 'options'>, said: string): string {
  const text = said.trim();
  const m = /^\(?([a-e])(?:\s*$|\s*[).:,;-]\s*([\s\S]*)$)/i.exec(text);
  const option = m ? q.options[(m[1] ?? '').toLowerCase().charCodeAt(0) - 97] : undefined;
  if (!option) return text;
  const rest = (m?.[2] ?? '').trim();
  return rest ? `${option.label}: ${rest}` : option.label;
}

const TOGETHER = /[\s,;]+together[\s.!]*$/i;
/** "/pick 1 3 together": one request for all of them. */
export const keepsTogether = (rest: string): boolean => TOGETHER.test(rest.slice(0, 200));

/** "/pick 1 3" or "/pick 1, 3" or "/pick none", with or without "together". Null when it is not a list of numbers of these needs. */
export function pickedIn(rest: string, candidates: readonly Candidate[]): string[] | null {
  const text = rest.slice(0, 200).replace(TOGETHER, '').trim();
  if (/^(none|nothing|0)$/i.test(text)) return [];
  if (!/^\d{1,2}(?:[\s,;&+]+(?:and\s+)?\d{1,2})*$/i.test(text)) return null;
  const ids = (text.match(/\d{1,2}/g) ?? []).map((n) => candidates[Number(n) - 1]?.id);
  return ids.every((id) => id !== undefined) ? [...new Set(ids)] : null;
}
