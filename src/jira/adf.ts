import { readMarkdown, type Block, type Inline } from '../delivery/markdown.js';

/** Jira's document format (ADF) from our markdown, and plain text back out of what people write in Jira. Pure. */

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}
export interface AdfDoc extends AdfNode {
  type: 'doc';
  version: 1;
  content: AdfNode[];
}

const text = (i: Inline): AdfNode => {
  const marks = [
    // ADF allows code only alone or with a link.
    ...(i.code ? [{ type: 'code' }] : [...(i.bold ? [{ type: 'strong' }] : []), ...(i.italic ? [{ type: 'em' }] : [])]),
    ...(i.href ? [{ type: 'link', attrs: { href: i.href } }] : []),
  ];
  return { type: 'text', text: i.text, ...(marks.length ? { marks } : {}) };
};
const paragraph = (inline: readonly Inline[]): AdfNode => ({ type: 'paragraph', content: inline.filter((i) => i.text).map(text) });

const LANGS = new Set(['json', 'sql', 'typescript', 'javascript', 'yaml', 'bash', 'html', 'css', 'python', 'java']);

function node(b: Block): AdfNode {
  switch (b.type) {
    case 'heading':
      return { type: 'heading', attrs: { level: b.level }, content: b.inline.map(text) };
    case 'paragraph':
      return paragraph(b.inline);
    case 'quote':
      return { type: 'blockquote', content: [paragraph(b.inline)] };
    case 'list':
      return { type: b.ordered ? 'orderedList' : 'bulletList', content: b.items.map((i) => ({ type: 'listItem', content: [paragraph(i)] })) };
    case 'code':
      return { type: 'codeBlock', ...(LANGS.has(b.lang) ? { attrs: { language: b.lang } } : {}), content: b.text ? [{ type: 'text', text: b.text }] : [] };
    case 'table':
      return {
        type: 'table',
        content: [
          { type: 'tableRow', content: b.head.map((c) => ({ type: 'tableHeader', content: [paragraph(c)] })) },
          ...b.rows.map((r) => ({ type: 'tableRow', content: r.map((c) => ({ type: 'tableCell', content: [paragraph(c)] })) })),
        ],
      };
    case 'rule':
      return { type: 'rule' };
  }
}

const CUT = 'The rest is in the attached file, and in FlightDeck.';

/** The document, stopping at a block's edge when it would pass Jira's limit. */
export function toAdf(markdown: string, maxJson = Number.POSITIVE_INFINITY): AdfDoc {
  const content: AdfNode[] = [];
  let size = 200;
  for (const b of readMarkdown(markdown)) {
    if (b.type === 'list' && b.items.length === 0) continue;
    const n = node(b);
    size += JSON.stringify(n).length + 1;
    if (size > maxJson) {
      content.push(paragraph([{ text: CUT, italic: true }]));
      break;
    }
    content.push(n);
  }
  return { version: 1, type: 'doc', content: content.length ? content : [{ type: 'paragraph', content: [] }] };
}

const BLOCKS = new Set(['paragraph', 'heading', 'codeBlock', 'listItem', 'tableRow', 'blockquote', 'rule', 'panel', 'taskItem', 'decisionItem']);

/** The words in a description or comment, one line per block. Mentions keep their name, links their address. */
export function adfText(value: unknown): string {
  if (typeof value === 'string') return value;
  const walk = (n: unknown): string => {
    if (typeof n !== 'object' || n === null) return '';
    const { type, text: t, attrs, content, marks } = n as AdfNode;
    if (type === 'text') {
      const href = marks?.find((m) => m.type === 'link')?.attrs?.href;
      return typeof href === 'string' && href !== t ? `${t ?? ''} (${href})` : (t ?? '');
    }
    if (type === 'hardBreak') return '\n';
    if (type === 'mention' || type === 'emoji' || type === 'status') return String(attrs?.text ?? attrs?.shortName ?? '');
    if (type === 'inlineCard' || type === 'blockCard') return String(attrs?.url ?? '');
    const inner = (Array.isArray(content) ? content : []).map(walk).join(type === 'tableRow' ? ' | ' : '');
    return type === 'listItem' ? `- ${inner.trim()}\n` : BLOCKS.has(type) ? `${inner}\n` : inner;
  };
  return walk(value).replace(/\n{3,}/g, '\n\n').trim();
}
