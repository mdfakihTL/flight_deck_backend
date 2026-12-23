import postcss, { type AtRule, type Container } from 'postcss';
import { cleanHtml, MAX_HTML } from './mockupHtml.js';

/**
 * Puts an application's own stylesheet and icons into a mockup. The agent only writes markup with the application's
 * class names, so colours, spacing and components are the real ones and not its memory of them.
 */

export interface LookStyle {
  css: string;
  icons: Readonly<Record<string, string>>;
}

/** FlightDeck's own few classes, for what is around the screens and to mark what is new. */
export const FD_CLASSES: ReadonlySet<string> = new Set(['fd-screen', 'fd-name', 'fd-note', 'fd-states', 'fd-state', 'fd-new', 'fd-desktop']);
const FD_CSS = [
  'body{height:auto;padding:16px}',
  '.fd-name{max-width:1280px;margin:24px auto 8px;font-size:15px;font-weight:700}',
  '.fd-note{max-width:1280px;margin:0 auto 12px;font-size:13px;opacity:.75}',
  // A transform makes this the frame for whatever is fixed inside it, so a side menu stays in its own screen.
  '.fd-screen{position:relative;max-width:1280px;margin:0 auto 24px;overflow:hidden;transform:translateZ(0);border:1px solid rgba(100,116,139,.35);border-radius:12px}',
  '.fd-screen .min-h-screen{min-height:0}.fd-screen aside.fixed{height:100%}',
  '.fd-states{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));max-width:1280px;margin:0 auto 24px}',
  '.fd-new{outline:2px dashed #d97706;outline-offset:3px}',
  '@media (max-width:767px){.fd-desktop{display:none!important}}',
].join('');

/** `\32xl\:p-4` in a stylesheet is the class 2xl:p-4 in a page. */
const unescapeCss = (s: string): string => s.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_m, hex: string | undefined, char: string | undefined) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : (char ?? '')));
const SELECTOR_CLASS = /\.((?:\\[0-9a-f]{1,6}\s?|\\.|[\w-])+)/gi;
/** What a selector needs to be there. A class inside :not() has to be absent. */
const classesOf = (selector: string): string[] => [...selector.replace(/:not\([^()]*\)/g, '').matchAll(SELECTOR_CLASS)].map((m) => unescapeCss(m[1] ?? ''));

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" };
/** `[&amp;_svg]:w-4` in a page is the class [&_svg]:w-4. */
const decode = (s: string): string => s.replace(/&(amp|lt|gt|quot|#39|#x27);/gi, (_m, name: string) => ENTITIES[name.toLowerCase()] ?? '');

/** The class names a page uses, or with `css` the ones a stylesheet has rules for. */
export function classesIn(text: string, css = false): Set<string> {
  if (!css) return new Set([...text.matchAll(/\sclass=(?:"([^"]*)"|'([^']*)')/g)].flatMap((m) => decode(m[1] ?? m[2] ?? '').split(/\s+/).filter(Boolean)));
  const found = new Set<string>();
  postcss.parse(text).walkRules((r) => classesOf(r.selector).forEach((c) => found.add(c)));
  return found;
}

const isKeyframes = (n: { type: string; name?: string } | undefined): boolean => n?.type === 'atrule' && /keyframes$/i.test(n.name ?? '');

/** The part of a stylesheet a page needs. Nothing in it can load anything from outside. */
export function cssFor(css: string, used: ReadonlySet<string>): string {
  const root = postcss.parse(css);
  root.walkRules((rule) => {
    if (isKeyframes(rule.parent as AtRule | undefined)) return;
    const kept = rule.selectors.filter((s) => classesOf(s).every((c) => used.has(c)));
    if (kept.length) rule.selectors = kept;
    else rule.remove();
  });
  root.walkDecls((d) => {
    if (/url\(\s*(?!["']?data:image\/)/i.test(d.value)) d.remove();
  });
  const moves = new Set<string>();
  root.walkDecls(/^(-webkit-)?animation(-name)?$/, (d) => d.value.split(/[\s,]+/).forEach((w) => moves.add(w)));
  root.walkAtRules((at) => {
    if (/^(import|font-face|charset)$/i.test(at.name) || (isKeyframes(at) && !moves.has(at.params))) at.remove();
  });
  const dropEmpty = (c: Container): void => {
    c.each((n) => {
      if (n.type === 'atrule' && n.nodes) dropEmpty(n);
      if ((n.type === 'atrule' || n.type === 'rule') && n.nodes?.length === 0) n.remove();
    });
  };
  dropEmpty(root);
  // Nothing in a style block may close it.
  return root.toString().replace(/<\//g, '<\\/');
}

const svg = (inner: string, cls: string): string =>
  `<svg class="${cls}" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

/** `<i data-icon="Star" class="w-4">` becomes the application's own star. One it does not have goes. */
const withIcons = (html: string, icons: LookStyle['icons']): string =>
  html.replace(/<i\b([^<>]*)>\s*<\/i>/gi, (whole, attributes: string) => {
    const name = /\bdata-icon=["']?([A-Za-z0-9]+)/.exec(attributes)?.[1];
    if (!name) return whole;
    const cls = /\bclass="([^"]*)"/.exec(attributes)?.[1] ?? '';
    return Object.hasOwn(icons, name) ? svg(icons[name] ?? '', cls) : '';
  });

/** The agent's page, cleaned, in the application's own look. Empty when the reply held no whole page. */
export const dressMockup = (reply: string, look: LookStyle): string =>
  cleanHtml(withIcons(reply.slice(0, MAX_HTML), look.icons), (page) => `${cssFor(look.css, classesIn(page))}${FD_CSS}`);
