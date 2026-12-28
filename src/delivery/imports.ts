import { isBuiltin } from 'node:module';
import type { CodeFile } from './coder.js';
import { isPackageName } from './npm.js';
import { onlyCode } from './sourceText.js';

/** Which packages TypeScript and JavaScript files import. Read, never run. */

export interface Imported {
  name: string;
  /** `import type`: it is needed to check the code, not to run it. */
  typesOnly: boolean;
}

const CODE = /\.[cm]?[jt]sx?$/i;
/** A list of names between the word and "from". Bounded, so that no file takes long. */
const NAMES = '[^\'"`;]{0,2000}?';
const STATEMENTS: readonly RegExp[] = [
  new RegExp(`^[ \\t]*import\\s*(type\\s+(?!from\\s))?(?:[\\w$*{]${NAMES}[\\s}]from\\s*)?['"]([^'"\\n]+)['"]`, 'gm'),
  new RegExp(`^[ \\t]*export\\s*(type\\s+)?[*{]${NAMES}[\\s}]from\\s*['"]([^'"\\n]+)['"]`, 'gm'),
  /\b(?:require|import)\([ \t]*()['"]([^'"\n]+)['"][ \t]*\)/g,
];

/** "next/link" → next, "@acme/kit/parts" → @acme/kit, "zod@^3" → zod. Null when it is no package name. */
export function packageIn(said: string): string | null {
  const name = /^(?:@[^/@\s]+\/)?[^/@\s]+/.exec(said.trim())?.[0] ?? '';
  return isPackageName(name) ? name : null;
}

/** The project's own files, and what Node brings, are no packages. */
const fromNpm = (from: string): string | null => (/^[./#~]|^@\/|:/.test(from) || isBuiltin(from) ? null : packageIn(from));

/** `isOwn` says which imports lead to files of the project itself, see `ownImports`. */
export function importsOf(f: CodeFile, isOwn: (from: string) => boolean = () => false): Imported[] {
  if (!CODE.test(f.path)) return [];
  const content = onlyCode(f.content);
  const all = STATEMENTS.flatMap((s) => [...content.matchAll(s)]).flatMap((m): Imported[] => {
    const from = m[2] ?? '';
    const name = fromNpm(from);
    return name && !isOwn(from) ? [{ name, typesOnly: Boolean(m[1]) }] : [];
  });
  return [...new Set(all.map((x) => x.name))].map((name) => ({ name, typesOnly: all.every((x) => x.name !== name || x.typesOnly) }));
}

/** Where short names for folders are written down: tsconfig.json, tsconfig.app.json, jsconfig.json, and so on. */
export const CONFIG = /(^|\/)[tj]sconfig[\w.-]*\.json$/;

interface Short {
  start: string;
  /** Everything that begins with it, not only the name itself. */
  open: boolean;
}
/** "paths": {"@components/*": ["./src/components/*"]}. What leads into node_modules is a package all the same. */
const shortNames = (config: string): Short[] =>
  [...(/"paths"\s*:\s*\{([^}]{0,20000})\}/.exec(config)?.[1] ?? '').matchAll(/"([^"\n]{1,200})"\s*:\s*\[([^\]]{0,2000})\]/g)]
    .filter((m) => !(m[2] ?? '').includes('node_modules'))
    .map((m) => ({ start: (m[1] ?? '').replace(/\*.*$/, ''), open: (m[1] ?? '').includes('*') }))
    .filter((s) => s.start !== '');

/** The folder that "baseUrl" of this config opens for short imports. */
function baseOf(config: CodeFile): string[] {
  const said = /"baseUrl"\s*:\s*"([^"\n]{0,200})"/.exec(config.content)?.[1];
  if (said === undefined) return [];
  const folder = config.path.includes('/') ? config.path.slice(0, config.path.lastIndexOf('/') + 1) : '';
  const base = `${folder}${said.replace(/^(?:\.\/)+|^\.$/, '')}`.replace(/\/$/, '');
  return [base === '' ? '' : `${base}/`];
}

const ENDING = /(?:\/index)?(?:\.d)?\.\w+$/;
/** "a/b/c" → a/b/c, b/c. One name alone says too little: a folder "stripe" can stand next to the package. */
const endings = (path: string): string[] => {
  const parts = path.replace(ENDING, '').split('/');
  return parts.slice(0, -1).map((_, n) => parts.slice(n).join('/'));
};

/** The name a folder of the project has as a package of its own, in its package.json. */
const packageName = (list: CodeFile): Short[] => {
  const name = /^[ \t]*"name"\s*:\s*"([^"\n]{1,214})"/m.exec(list.content)?.[1];
  return name ? [{ start: name, open: false }, { start: `${name}/`, open: true }] : [];
};

/** Which imports lead to the project's own files: by a short name in a config, or because the very file is there ("components/Button"). */
export function ownImports(configs: readonly CodeFile[], paths: Iterable<string>, lists: readonly CodeFile[] = []): (from: string) => boolean {
  const names = [...configs.flatMap((c) => shortNames(c.content)), ...lists.flatMap(packageName)];
  const all = [...paths];
  const files = new Set(all.flatMap(endings));
  const bases = configs.flatMap(baseOf);
  const below = new Set(bases.flatMap((b) => all.filter((p) => p.startsWith(b)).map((p) => p.slice(b.length).replace(ENDING, ''))));
  return (from) => names.some((s) => (s.open ? from.startsWith(s.start) : from === s.start)) || files.has(from) || below.has(from);
}
