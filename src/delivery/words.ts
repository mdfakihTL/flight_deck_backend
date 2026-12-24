import { z } from 'zod';
import { cleanText } from '../radar/contextRules.js';

/** Text from an agent: trimmed, without personal details, never longer than its place. */
export const line = (max: number) => z.string().trim().min(1).max(max * 2).transform((s) => cleanText(s).text.slice(0, max));
/** The same, but may be empty. */
export const maybe = (max: number) => z.string().trim().max(max * 2).transform((s) => cleanText(s).text.slice(0, max)).default('');
export const lines = (maxItems: number, max = 400) => z.array(line(max)).max(maxItems).default([]);

/** Safe inside a table cell. */
export const cell = (s: string): string => s.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim() || '–';
export const bullets = (items: readonly string[], none = 'None.'): string => (items.length ? items.map((i) => `- ${i}`).join('\n') : none);
export const table = (head: readonly string[], rows: readonly (readonly string[])[]): string =>
  [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');

/** A question an agent may stop to ask, instead of guessing. */
export const QuestionSchema = z.object({ text: line(400), why: maybe(300), options: z.array(line(140)).max(4).default([]) }).nullable().default(null);
export type AgentAsk = z.output<typeof QuestionSchema>;
export const QUESTION_SHAPE = '"question": null, or when one missing answer changes what gets built: {"text": "one question", "why": "what changes with the answer", "options": ["a likely answer"]}';
