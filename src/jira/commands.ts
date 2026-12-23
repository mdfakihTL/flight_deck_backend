import type { QuestionRow } from '../delivery/deliveryRepo.js';

/** What people type in a Jira comment to act on a request. Pure. */

export type CommandWord = 'approve' | 'changes' | 'answer' | 'assume' | 'recommended' | 'hold' | 'resume' | 'cancel' | 'reopen' | 'retry' | 'build' | 'back';

const WORDS: Readonly<Record<string, CommandWord>> = {
  approve: 'approve', approved: 'approve', changes: 'changes', change: 'changes', answer: 'answer', answers: 'answer', assume: 'assume', recommended: 'recommended', recommend: 'recommended',
  hold: 'hold', resume: 'resume', cancel: 'cancel', reopen: 'reopen', retry: 'retry', build: 'build', code: 'build', back: 'back', undo: 'back',
};

export type Command = { word: CommandWord; rest: string } | { word: 'unknown'; rest: string };

/** A comment that starts with a slash is a command; anything else is a plain comment (null). */
export function readCommand(text: string): Command | null {
  const m = /^\s*\/([a-z]{2,20})\b[\s:,-]*([\s\S]*)$/i.exec(text);
  if (!m) return null;
  const typed = (m[1] ?? '').toLowerCase();
  const word = WORDS[typed];
  return word ? { word, rest: (m[2] ?? '').trim() } : { word: 'unknown', rest: typed };
}

export interface ReadAnswer {
  questionId: string;
  selected: string[];
  other?: string;
}

// Anyone who can comment in Jira writes this text. Each pattern can match in one way only, so none of them can be made slow.
const LETTERS = /^[a-e]+$/i;
const COMPACT = /^(?:\d{1,2}[a-e]{1,4})+$/i;
const NUMBERED = /^(?:q(?:uestion)?\s*)?(\d{1,2})\s*[.):=-]?\s*(\S.*)$/i;
/** Longer than any real "1A 2C". */
const MAX_COMPACT = 200;
const squeezed = (s: string, between: RegExp): string => (s.length > MAX_COMPACT ? '' : s.replace(between, ''));

/** One question's answer: option letters, an option's own words, or the person's words. */
function answerTo(q: QuestionRow, said: string): ReadAnswer {
  const text = said.trim();
  const picks = squeezed(text, /[\s,+&/]/g);
  const letters = LETTERS.test(picks) ? [...picks.toLowerCase()].map((c) => q.options[c.charCodeAt(0) - 97]?.label) : [];
  if (letters.length && letters.every((l) => l !== undefined)) return { questionId: q.id, selected: letters as string[] };
  const exact = q.options.find((o) => o.label.toLowerCase() === text.toLowerCase());
  return exact ? { questionId: q.id, selected: [exact.label] } : { questionId: q.id, selected: [], other: text };
}

/**
 * Answers typed as "1A 2C", or one numbered line per question ("1. yes, for all branches"). With one question
 * open and `asCommand`, the whole text is its answer. Null when the text is not in any of these forms.
 */
export function readAnswers(text: string, open: readonly QuestionRow[], asCommand: boolean): ReadAnswer[] | null {
  const bySeq = new Map(open.map((q) => [q.seq, q]));
  const compact = squeezed(text, /[\s,;]/g);
  if (COMPACT.test(compact)) {
    const pairs = [...compact.matchAll(/(\d{1,2})([a-e]{1,4})/gi)].map((m) => ({ q: bySeq.get(Number(m[1])), said: m[2] ?? '' }));
    return pairs.every((p) => p.q) ? pairs.map((p) => answerTo(p.q as QuestionRow, p.said)) : null;
  }
  const said = new Map<number, string>();
  let last: number | undefined;
  for (const line of text.split('\n')) {
    const m = NUMBERED.exec(line.trim());
    if (m && bySeq.has(Number(m[1])) && !said.has(Number(m[1]))) {
      last = Number(m[1]);
      said.set(last, m[2] ?? '');
    } else if (last !== undefined && line.trim()) said.set(last, `${said.get(last)}\n${line.trim()}`);
  }
  if (said.size) return [...said].map(([n, words]) => answerTo(bySeq.get(n) as QuestionRow, words));
  const only = open[0];
  return asCommand && open.length === 1 && only && text.trim() ? [answerTo(only, text)] : null;
}
