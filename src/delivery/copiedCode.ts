import type { CodeFile } from './coder.js';

/**
 * What an agent reads in a repository is for those who read code. Its documents go to more people, the one who
 * asked among them, so they say in words what the code does and never carry a piece of it. Pure.
 */

/** This many lines in a row is a copy, not a name or a quote. */
const IN_A_ROW = 4;
/** Brackets and other small lines are the same everywhere. */
const TELLING = 12;

const lines = (text: string): string[] => text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length >= TELLING);
const runs = (all: readonly string[]): string[] => all.slice(0, Math.max(0, all.length - IN_A_ROW + 1)).map((_, i) => all.slice(i, i + IN_A_ROW).join('\n'));

/** The file a piece of this answer was copied from, or null. An answer in JSON has its line ends written out. */
export function copiedFrom(answer: string, read: readonly Pick<CodeFile, 'path' | 'content'>[]): string | null {
  if (read.length === 0) return null;
  const said = new Set(runs(lines(answer.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\t/g, ' '))));
  return read.find((f) => runs(lines(f.content)).some((r) => said.has(r)))?.path ?? null;
}
