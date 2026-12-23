/**
 * Reads the words out of XML and HTML in one pass from start to end. People upload these files, so the time it
 * takes may only ever grow with the size of the file: every search starts where the last one stopped, nothing is
 * tried twice, and no tree or list of open tags is kept. That makes it a reader for text, not a full parser.
 */

export interface MarkupReader {
  /** `attr` gives one attribute's value, or an empty string. */
  open?: (name: string, attr: (name: string) => string) => void;
  text?: (t: string) => void;
  close?: (name: string) => void;
}

const ENTITY: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });
}

/** HTML whose content is never words for a reader. */
const UNREAD = new Set(['script', 'style', 'noscript', 'template']);

function attributeOf(tag: string, name: string): string {
  const at = tag.indexOf(` ${name}="`);
  if (at < 0) return '';
  const from = at + name.length + 3;
  const to = tag.indexOf('"', from);
  return to < 0 ? '' : decodeEntities(tag.slice(from, to));
}

/** Where `</name` comes next, in any case; the end of the text if it never does. */
function closingOf(s: string, name: string, from: number): number {
  const end = new RegExp(`</${name}`, 'gi');
  end.lastIndex = from;
  return end.exec(s)?.index ?? s.length;
}

/** After a comment, a CDATA block or a declaration that starts at `lt`; undefined when a tag starts there. */
function afterSpecial(s: string, lt: number, on: MarkupReader): number | undefined {
  const until = (mark: string, from: number): number => {
    const at = s.indexOf(mark, from);
    return at < 0 ? s.length : at;
  };
  if (s.startsWith('<!--', lt)) return until('-->', lt + 4) + 3;
  if (s.startsWith('<![CDATA[', lt)) {
    const end = until(']]>', lt + 9);
    on.text?.(s.slice(lt + 9, end));
    return end + 3;
  }
  if (s[lt + 1] === '!' || s[lt + 1] === '?') return until('>', lt) + 1;
  // A lone "<" is just a character.
  if (!/[a-z/]/i.test(s[lt + 1] ?? '')) {
    on.text?.('<');
    return lt + 1;
  }
  return undefined;
}

export function readMarkup(s: string, kind: 'xml' | 'html', on: MarkupReader): void {
  let i = 0;
  while (i < s.length) {
    const found = s.indexOf('<', i);
    const lt = found < 0 ? s.length : found;
    if (lt > i) on.text?.(decodeEntities(s.slice(i, lt)));
    if (lt === s.length) return;
    const past = afterSpecial(s, lt, on);
    if (past !== undefined) {
      i = past;
      continue;
    }
    const gt = s.indexOf('>', lt);
    // Cut off inside a tag: there are no more words.
    if (gt < 0) return;
    const tag = s.slice(lt + 1, gt);
    const typed = /^\/?([^\s/]*)/.exec(tag)?.[1] ?? '';
    const name = kind === 'html' ? typed.toLowerCase() : typed;
    i = gt + 1;
    if (tag.startsWith('/')) {
      on.close?.(name);
      continue;
    }
    on.open?.(name, (a) => attributeOf(tag, a));
    if (tag.endsWith('/')) on.close?.(name);
    else if (kind === 'html' && UNREAD.has(name)) i = closingOf(s, name, i);
  }
}
