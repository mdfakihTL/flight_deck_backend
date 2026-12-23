import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { Look } from '../src/delivery/looks.js';
import { readMarkup, routesOf, type Markup } from './looks/markup.js';

/**
 * npm run looks:sync -- <app> <folder> [other names…], eg `alumni D:/alumni_portal_frontend "alumni portal"`.
 * Takes how an application looks from a checkout of its code (React, Tailwind, React Router) and writes it to
 * looks.local/<app>.json, from where mockups use it (docs/looks.md). Only reads the checkout. The file holds parts of
 * an in-house application: .gitignore keeps it out of this repository, and it has to stay out.
 */

const [app, folder, ...others] = process.argv.slice(2);
if (!app || !folder || !/^[a-z0-9_-]{1,64}$/.test(app)) {
  process.stderr.write('Use: npm run looks:sync -- <app, small letters> <folder of its frontend> [other names people use for it]\n');
  process.exit(1);
}
const root = resolve(folder);
const OUT = join(process.env.APP_LOOKS_DIR || 'looks.local', `${app}.json`);
// This repository is public. 1: git would take the file. 0: it is ignored. 128: it is outside any repository.
if (spawnSync('git', ['check-ignore', '-q', OUT]).status === 1) {
  process.stderr.write(`${OUT} could be committed, and it would hold parts of an in-house application. Use a folder that .gitignore leaves out, eg looks.local.\n`);
  process.exit(1);
}
const need = (file: string): string => {
  const path = join(root, file);
  if (!existsSync(path)) throw new Error(`${path} is missing. This reads a React application with Tailwind and its routes in src/App.tsx, after npm install.`);
  return path;
};
const say = (line: string): void => void process.stdout.write(`${line}\n`);

/** Built by the application's own Tailwind, so its theme and its plugins count. */
function stylesheet(): string {
  const dir = mkdtempSync(join(tmpdir(), 'look-'));
  try {
    const out = join(dir, 'out.css');
    execFileSync(process.execPath, [need('node_modules/tailwindcss/lib/cli.js'), '-i', need('src/index.css'), '-o', out, '--minify'], { cwd: root, stdio: 'pipe' });
    return readFileSync(out, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const read = new Map<string, Markup>();
const markupOf = (file: string): Markup => {
  const known = read.get(file);
  if (known) return known;
  const made = readMarkup(readFileSync(file, 'utf8'), file);
  read.set(file, made);
  return made;
};

/** The file behind an import, if it is one of the application's own components. */
function fileOf(from: string, spec: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return null;
  const base = spec.startsWith('@/') ? join(root, 'src', spec.slice(2)) : resolve(dirname(from), spec);
  return [base, `${base}.tsx`, join(base, 'index.tsx')].find((p) => p.endsWith('.tsx') && existsSync(p)) ?? null;
}

/** An index.ts that only passes components on. */
function throughIndex(from: string, spec: string, name: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return null;
  const base = spec.startsWith('@/') ? join(root, 'src', spec.slice(2)) : resolve(dirname(from), spec);
  const index = join(base, 'index.ts');
  if (!existsSync(index)) return null;
  const next = new RegExp(`\\b${name}\\b[^;]*from\\s*['"]([^'"]+)['"]`).exec(readFileSync(index, 'utf8'))?.[1];
  return next ? fileOf(index, next) : null;
}

const childrenOf = (file: string): { file: string; count: number }[] => {
  const m = markupOf(file);
  return Object.entries(m.uses).flatMap(([name, count]) => {
    const spec = m.imports[name];
    const found = spec ? (fileOf(file, spec) ?? throughIndex(file, spec, name)) : null;
    return found && found !== file ? [{ file: found, count }] : [];
  });
};

const MAX_DEPTH = 3;
/** Every file whose markup is part of a screen, with how often it is used. */
function partsOf(page: string): Map<string, number> {
  const parts = new Map<string, number>();
  const visit = (file: string, depth: number): void => {
    for (const c of childrenOf(file)) {
      const seen = parts.has(c.file);
      parts.set(c.file, (parts.get(c.file) ?? 0) + c.count);
      if (!seen && depth < MAX_DEPTH) visit(c.file, depth + 1);
    }
  };
  visit(page, 1);
  parts.delete(page);
  return parts;
}

const entry = need('src/App.tsx');
const entryImports = markupOf(entry).imports;
const pages = routesOf(readFileSync(entry, 'utf8')).flatMap((r) => {
  const spec = entryImports[r.component];
  const file = spec ? (fileOf(entry, spec) ?? throughIndex(entry, spec, r.component)) : null;
  return file ? [{ ...r, file, parts: partsOf(file) }] : [];
});
if (pages.length === 0) throw new Error('No routes found in src/App.tsx.');

const short = (file: string): string => relative(root, file).replace(/\\/g, '/');
const isKit = (file: string): boolean => short(file).startsWith('src/components/ui/');
/** Part of a quarter of all screens or more, right on the page: the menu, the header. */
const onPages = (file: string): number => pages.filter((p) => childrenOf(p.file).some((c) => c.file === file)).length;
const frame = new Set([...new Set(pages.flatMap((p) => [...p.parts.keys()]))].filter((f) => !isKit(f) && onPages(f) >= pages.length / 4));
const rank = (file: string): number => (frame.has(file) ? 0 : isKit(file) ? 1 : 2);

const labels = new Map([...read.values()].flatMap((m) => [...m.text.matchAll(/to: ['"]([^'"]+)['"][^}]*?label: ['"]([^'"]+)['"]/g)].map((x) => [x[1] ?? '', x[2] ?? ''] as const)));
const screens = pages.map((p) => {
  const heading = markupOf(p.file).heading;
  const title = p.component.replace(/Page$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  const menu = labels.get(p.path);
  const parts = [...p.parts].sort(([a, n], [b, m]) => rank(a) - rank(b) || m - n).map(([file]) => file);
  return { path: p.path, name: [...new Set([title, menu, heading].filter((x): x is string => !!x))].join(', ').slice(0, 200), files: [p.file, ...parts].filter((f) => markupOf(f).text).map(short) };
}).filter((s) => s.files.length > 0);

/** The application's icons, drawn by its own icon package. */
function icons(): Record<string, string> {
  const need = createRequire(join(root, 'package.json'));
  const lucide = need('lucide-react') as Record<string, unknown>;
  const { createElement } = need('react') as { createElement: (c: unknown) => unknown };
  const { renderToStaticMarkup } = need('react-dom/server') as { renderToStaticMarkup: (e: unknown) => string };
  const names = [...new Set([...read.values()].flatMap((m) => Object.keys(m.imports).filter((n) => m.imports[n] === 'lucide-react' && lucide[n])))].sort();
  return Object.fromEntries(names.map((n) => [n, renderToStaticMarkup(createElement(lucide[n])).replace(/^<svg[^>]*>|<\/svg>$/g, '')]));
}

const commit = ((): string => {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', '--short=10', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
})();
const look: Look = {
  app, names: [...new Set([app, basename(root), ...others])], commit, takenAt: new Date().toISOString(),
  css: stylesheet(), icons: icons(),
  files: Object.fromEntries([...new Set(screens.flatMap((s) => s.files))].sort().map((f) => [f, markupOf(join(root, f)).text])),
  screens,
};
mkdirSync(dirname(OUT), { recursive: true });
const text = JSON.stringify(look);
writeFileSync(OUT, text);
say(`${OUT}: ${screens.length} screens, ${Object.keys(look.files).length} files, ${Object.keys(look.icons).length} icons, ${Math.round(text.length / 1024)} KB, from commit ${commit}.`);
say('It holds parts of an in-house application. Never commit it.');
