import sanitizeHtml from 'sanitize-html';

/**
 * The mockup an agent drew, made safe to look at. Only listed tags and attributes stay, read by a real parser,
 * and the page itself tells the browser to run nothing and fetch nothing. The app also shows it in a sandboxed
 * frame; this is for the copy a person downloads, or opens from Jira.
 */

export const MAX_HTML = 120_000;
/** Less than this is not a drawing of anything. */
const MIN_HTML = 200;
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
const HEAD = `<!DOCTYPE html>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${POLICY}">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n`;

const TAGS = [
  'html', 'head', 'title', 'body', 'style', 'main', 'header', 'footer', 'nav', 'section', 'article', 'aside', 'div', 'span', 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'figure', 'figcaption', 'blockquote', 'pre', 'code',
  'strong', 'b', 'em', 'i', 'u', 's', 'small', 'sub', 'sup', 'mark', 'time', 'a', 'button', 'form', 'fieldset', 'legend', 'label', 'input', 'textarea', 'select', 'optgroup', 'option', 'progress', 'meter',
  'details', 'summary', 'svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'text',
];
const ATTRIBUTES = [
  'class', 'id', 'style', 'title', 'lang', 'dir', 'role', 'aria-*', 'data-state', 'hidden', 'type', 'name', 'value', 'placeholder', 'checked', 'selected', 'disabled', 'readonly', 'required', 'for', 'rows', 'cols', 'min', 'max', 'step',
  'colspan', 'rowspan', 'scope', 'open', 'datetime', 'width', 'height', 'viewbox', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'points', 'transform', 'text-anchor',
];
/** Addresses in a stylesheet: the policy above already stops them; they go so a reader never sees one. */
const quietCss = (css: string): string => css.replace(/@import[^;]*;?/gi, '').replace(/url\(\s*(?!["']?data:image\/)[^)]*\)?/gi, 'none');

/** Empty when the reply held no whole page. `sheet`: makes the stylesheet for the cleaned page; the page's own style blocks then go. */
export function cleanHtml(reply: string, sheet?: (page: string) => string): string {
  const low = reply.toLowerCase();
  const start = low.search(/<!doctype html|<html[\s>]/);
  const end = low.lastIndexOf('</html>');
  if (start < 0 || end <= start) return '';
  const page = sanitizeHtml(reply.slice(start, Math.min(end + 7, start + MAX_HTML)), {
    allowedTags: sheet ? TAGS.filter((t) => t !== 'style') : TAGS,
    allowedAttributes: { '*': ATTRIBUTES },
    allowedSchemes: [],
    // A style block is the point of a mockup. Scripts are not on the list, and the policy stops them again.
    allowVulnerableTags: true,
    parseStyleAttributes: false,
    transformTags: { '*': (tagName, attribs) => ({ tagName, attribs: attribs.style ? { ...attribs, style: quietCss(attribs.style) } : attribs }) },
  });
  if (page.length < MIN_HTML) return '';
  return `${HEAD}${sheet ? `<style>${sheet(page)}</style>\n` : ''}${page.replace(/(<style[^>]*>)([^<]*)/gi, (_m, open: string, css: string) => `${open}${quietCss(css)}`)}`;
}
