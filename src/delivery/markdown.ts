/**
 * The markdown our own documents are written in, read into blocks once and turned into Jira's document format
 * (ADF, adf.ts) and Word (docx.ts). Covers what the agents write: headings, lists, tables, quotes, code. Pure.
 */

export interface Inline {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  href?: string;
}

export type Block =
  | { type: 'heading'; level: number; inline: Inline[] }
  | { type: 'paragraph'; inline: Inline[] }
  | { type: 'quote'; inline: Inline[] }
  | { type: 'list'; ordered: boolean; items: Inline[][] }
  | { type: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'rule' };

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\s][^*\n]*)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function readInline(text: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    const [, code, b1, b2, italic, label, href] = m;
    if (code !== undefined) out.push({ text: code, code: true });
    else if (b1 !== undefined || b2 !== undefined) out.push({ text: (b1 ?? b2) as string, bold: true });
    else if (italic !== undefined) out.push({ text: italic, italic: true });
    else if (label !== undefined && href !== undefined) out.push({ text: label, href });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out.filter((x) => x.text !== '');
}

export const plainOf = (inline: readonly Inline[]): string => inline.map((i) => i.text).join('');

const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBER = /^\s*\d{1,3}[.)]\s+(.*)$/;
const ROW = /^\s*\|(.+)\|\s*$/;
const DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const FENCE = /^\s*```\s*([\w-]*)\s*$/;

const cellsOf = (line: string): Inline[][] => (ROW.exec(line)?.[1] ?? '').split('|').map((c) => readInline(c.trim()));

/** Reads lines from `from` while they match; gives back what it read and where it stopped. */
function take(lines: readonly string[], from: number, want: RegExp): { hits: string[]; next: number } {
  const hits: string[] = [];
  let i = from;
  for (; i < lines.length; i += 1) {
    const m = want.exec(lines[i] ?? '');
    if (!m) break;
    hits.push(m[1] ?? '');
  }
  return { hits, next: i };
}

function readTable(lines: readonly string[], from: number): { block: Block; next: number } {
  const head = cellsOf(lines[from] ?? '');
  const rows: Inline[][][] = [];
  let i = from + 2;
  for (; i < lines.length && ROW.test(lines[i] ?? ''); i += 1) {
    const cells = cellsOf(lines[i] ?? '');
    // Every row as wide as the head: Jira refuses a ragged table.
    rows.push(head.map((_, n) => cells[n] ?? []));
  }
  return { block: { type: 'table', head, rows }, next: i };
}

function readCode(lines: readonly string[], from: number, lang: string): { block: Block; next: number } {
  let end = from + 1;
  while (end < lines.length && !/^\s*```\s*$/.test(lines[end] ?? '')) end += 1;
  return { block: { type: 'code', lang, text: lines.slice(from + 1, end).join('\n') }, next: end + 1 };
}

const startsBlock = (line: string): boolean => !line.trim() || [HEADING, BULLET, NUMBER, ROW, FENCE, /^\s*>/, /^\s*(-{3,}|\*{3,})\s*$/].some((r) => r.test(line));

/** One block from this line on. */
function readBlock(lines: readonly string[], i: number): { block: Block | null; next: number } {
  const line = lines[i] ?? '';
  if (!line.trim()) return { block: null, next: i + 1 };
  const fence = FENCE.exec(line);
  if (fence) return readCode(lines, i, fence[1] ?? '');
  const h = HEADING.exec(line);
  if (h) return { block: { type: 'heading', level: (h[1] ?? '#').length, inline: readInline(h[2] ?? '') }, next: i + 1 };
  if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) return { block: { type: 'rule' }, next: i + 1 };
  if (ROW.test(line) && DIVIDER.test(lines[i + 1] ?? '')) return readTable(lines, i);
  for (const [want, ordered] of [[BULLET, false], [NUMBER, true]] as const) {
    if (!want.test(line)) continue;
    const { hits, next } = take(lines, i, want);
    return { block: { type: 'list', ordered, items: hits.map(readInline).filter((x) => x.length > 0) }, next };
  }
  if (/^\s*>/.test(line)) {
    const { hits, next } = take(lines, i, /^\s*>\s?(.*)$/);
    return { block: { type: 'quote', inline: readInline(hits.join(' ')) }, next };
  }
  let end = i + 1;
  while (end < lines.length && !startsBlock(lines[end] ?? '')) end += 1;
  return { block: { type: 'paragraph', inline: readInline(lines.slice(i, end).map((l) => l.trim()).join(' ')) }, next: end };
}

export function readMarkdown(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  for (let i = 0; i < lines.length; ) {
    const { block, next } = readBlock(lines, i);
    if (block) out.push(block);
    i = next;
  }
  return out;
}
