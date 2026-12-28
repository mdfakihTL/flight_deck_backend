/**
 * TypeScript and JavaScript with only the code left: no comments, no templates, no patterns, and no quotes inside of
 * texts. So what a comment or a text says is never taken for code. One pass, however long the file is.
 */

/** A pattern (/…/) can only stand after one of these; elsewhere the slash divides or closes a tag. */
const BEFORE_PATTERN = /[(,=:[!&|?{;]\s*$/;
const PATTERN = /\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.){0,500}\]){1,1000}\/[a-z]*/y;

const lineEnd = (text: string, from: number): number => {
  const n = text.indexOf('\n', from);
  return n < 0 ? text.length : n;
};

/** Behind the closing quote, or the end of the line when there is none: "don't" in the text of a page. */
function textEnd(text: string, from: number): number {
  const quote = text[from];
  for (let n = from + 1; n < text.length; n += 1) {
    if (text[n] === '\\') n += 1;
    else if (text[n] === quote) return n + 1;
    else if (text[n] === '\n') return n;
  }
  return text.length;
}

/** Behind the closing backtick. A template can hold code, and that code templates. */
function templateEnd(text: string, from: number): number {
  const open: ('`' | '{')[] = ['`'];
  for (let n = from + 1; n < text.length; n += 1) {
    const [c, inTemplate] = [text[n], open.at(-1) === '`'];
    if (c === '\\') n += 1;
    else if (c === '`') {
      if (inTemplate) open.pop();
      else open.push('`');
      if (open.length === 0) return n + 1;
    } else if (inTemplate && c === '$' && text[n + 1] === '{') {
      open.push('{');
      n += 1;
    } else if (!inTemplate && c === '{') open.push('{');
    else if (!inTemplate && c === '}') open.pop();
  }
  return text.length;
}

/** What starts at a slash: where it ends, and what stays of it. Null: just a slash. */
function slashEnd(text: string, from: number): number | null {
  if (text[from + 1] === '/') return lineEnd(text, from);
  if (text[from + 1] === '*') {
    const end = text.indexOf('*/', from + 2);
    return end < 0 ? text.length : end + 2;
  }
  if (!BEFORE_PATTERN.test(text.slice(Math.max(0, from - 20), from))) return null;
  PATTERN.lastIndex = from;
  return PATTERN.test(text) ? PATTERN.lastIndex : null;
}

export function onlyCode(text: string): string {
  const parts: string[] = [];
  const next = /['"`/]/g;
  let at = 0;
  for (let m = next.exec(text); m; m = next.exec(text)) {
    const from = m.index;
    const c = m[0];
    const end = c === '/' ? slashEnd(text, from) : c === '`' ? templateEnd(text, from) : textEnd(text, from);
    if (end === null) continue;
    parts.push(text.slice(at, from), c === '/' ? ' ' : c === '`' ? '``' : `${c}${text.slice(from + 1, end - 1).replace(/['"`]/g, ' ')}${text.slice(end - 1, end)}`);
    at = end;
    next.lastIndex = end;
  }
  return [...parts, text.slice(at)].join('');
}
