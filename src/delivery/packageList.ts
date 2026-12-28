import { isBuiltin } from 'node:module';
import semver from 'semver';
import type { Serious } from './facts.js';
import { packageIn } from './imports.js';
import type { PackageFacts, PackageIndex } from './npm.js';
import { table } from './words.js';

/**
 * Agents name the packages their code needs; they never write the list themselves in a project that is there. These
 * plain rules do: the newest version from npm, fixed, in the pull request, so the reviewer sees it before it counts.
 */

export const PACKAGE_LIST = 'package.json';

export interface Wanted {
  name: string;
  why: string;
  /** Only its types are used. */
  typesOnly?: boolean;
}
export interface NewPackage extends Pick<Wanted, 'name' | 'why'> {
  /** Null: it was not added. */
  version: string | null;
  /** What the reviewer has to know, as a sentence. */
  warning?: string;
  /** It runs a command of its own when it is installed. */
  runsAtInstall?: boolean;
}

// ------------------------------------------------------------------ package.json as it is

type Obj = Readonly<Record<string, unknown>>;
type Versions = Readonly<Record<string, string>>;
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
const record = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});

function readList(content: string): Obj | null {
  try {
    const list: unknown = JSON.parse(content);
    return typeof list === 'object' && list !== null && !Array.isArray(list) ? (list as Obj) : null;
  } catch {
    return null;
  }
}
/** Everything it lists, in any section. */
const versionsIn = (list: Obj | null): Versions => Object.fromEntries(SECTIONS.flatMap((s) => Object.entries(record(list?.[s]))).map(([name, v]) => [name, typeof v === 'string' ? v : '']));
const has = (o: object, name: string): boolean => Object.hasOwn(o, name);
/** The names on the list. */
export const listedIn = (content: string): ReadonlySet<string> => new Set(Object.keys(versionsIn(readList(content))));

/** Commands that come with a package. A script that starts one fails without it. */
const COMES_WITH: Versions = { next: 'next', vite: 'vite', prisma: 'prisma', jest: 'jest', vitest: 'vitest', eslint: 'eslint', prettier: 'prettier', tsc: 'typescript', tsx: 'tsx', 'ts-node': 'ts-node', nodemon: 'nodemon', playwright: '@playwright/test' };

/** What the project's own scripts start. */
export function neededByScripts(content: string): Wanted[] {
  const all = Object.entries(record(readList(content)?.scripts)).flatMap(([script, line]) =>
    (typeof line === 'string' ? line.split(/&&|\|\||[;|]/) : []).flatMap((part) => {
      const command = part.trim().split(/\s+/).find((w) => w !== 'npx' && !/^\w+=/.test(w)) ?? '';
      const name = has(COMES_WITH, command) ? COMES_WITH[command] : undefined;
      return name ? [{ name, why: `The script “${script}” runs it` }] : [];
    }));
  return firstOfEach(all);
}
const firstOfEach = <T extends { name: string }>(all: readonly T[]): T[] => all.filter((w, n) => all.findIndex((x) => x.name === w.name) === n);

// ------------------------------------------------------------------ adding to it

/** Needed to build and test it, not to run it. */
const FOR_BUILDING = /^(?:@types\/|@testing-library\/|@playwright\/|@vitest\/|@typescript-eslint\/|@eslint\/|eslint|prettier|typescript$|jest|ts-jest$|ts-node$|tsx$|vitest$|supertest$|playwright$|cypress$|nock$|msw$|prisma$|nodemon$)/;
const typesOf = (name: string): string => `@types/${name.replace(/^@/, '').replace('/', '__')}`;

type Found = Wanted & { facts: PackageFacts };
const lookAt = async (all: readonly Wanted[], index: PackageIndex): Promise<(Wanted & { facts: PackageFacts | null })[]> => Promise.all(all.map(async (w) => ({ ...w, facts: await index.look(w.name) })));
const onlyFound = (all: readonly (Wanted & { facts: PackageFacts | null })[]): Found[] => all.flatMap((p) => (p.facts ? [{ ...p, facts: p.facts }] : []));

/** The types a TypeScript project needs next to packages that bring none, and what the new ones cannot do without. */
async function companions(main: readonly Found[], taken: (name: string) => boolean, index: PackageIndex, typescript: boolean): Promise<Found[]> {
  const untyped = typescript ? main.filter((p) => !p.facts.types && !p.name.startsWith('@types/')) : [];
  const types = onlyFound(await lookAt(untyped.map((p) => ({ name: typesOf(p.name), why: `Types for ${p.name}, which brings none of its own` })).filter((t) => !taken(t.name)), index));
  const real = main.filter((p) => !isReplaced(p, types, taken));
  const peers = firstOfEach(real.flatMap((p) => Object.entries(p.facts.peers).map(([name, range]) => ({ name, range, why: `${p.name} needs it` })))).filter((p) => !taken(p.name));
  // npm brings an older one along by itself when the newest does not fit.
  const fitting = onlyFound(await lookAt(peers, index)).filter((p) => semver.satisfies(p.facts.version, peers.find((x) => x.name === p.name)?.range ?? '*'));
  return firstOfEach([...types, ...fitting]);
}
/** Only its types are used, and those come in a package of their own. */
const isReplaced = (p: Found, types: readonly Found[], taken: (name: string) => boolean): boolean => p.typesOnly === true && !p.facts.types && (types.some((t) => t.name === typesOf(p.name)) || taken(typesOf(p.name)));

export interface Added {
  content: string;
  /** Why each of the new ones is there, by name. */
  whys: Versions;
  /** Asked for, and not added. */
  missing: NewPackage[];
}
const notAdded = (w: Wanted, warning: string): NewPackage => ({ name: w.name.slice(0, 120), why: w.why, version: null, warning });

/** The list with everything that was asked for and is not in it. Nothing missing: exactly the text that was there. */
export async function addPackages(content: string, wanted: readonly Wanted[], index: PackageIndex, o: { typescript: boolean }): Promise<Added> {
  const list = readList(content);
  if (!list) return { content, whys: {}, missing: [] };
  const there = versionsIn(list);
  const named = wanted.flatMap((w) => { const name = packageIn(w.name); return name ? [{ ...w, name }] : []; });
  const odd = wanted.filter((w) => packageIn(w.name) === null).map((w) => notAdded(w, `“${w.name.slice(0, 80)}” is not the name of a package, so nothing was added for it.`));
  // Somebody who uses more than the types of a package goes first.
  const asked = firstOfEach([...named.filter((w) => !w.typesOnly), ...named.filter((w) => w.typesOnly)]).filter((w) => !has(there, w.name) && !isBuiltin(w.name));
  const looked = await lookAt(asked, index);
  const main = onlyFound(looked);
  const taken = (name: string): boolean => has(there, name) || asked.some((w) => w.name === name);
  const more = await companions(main, taken, index, o.typescript);
  const found = [...main.filter((p) => !isReplaced(p, more, taken)), ...more];
  const missing = [...looked.filter((p) => p.facts === null).map((p) => notAdded(p, `npm does not know “${p.name}”, so it was not added. The code asks for it and cannot run without it.`)), ...odd];
  if (found.length === 0) return { content, whys: {}, missing };
  const into = (section: 'dependencies' | 'devDependencies', building: boolean): Obj => {
    const fresh = found.filter((p) => FOR_BUILDING.test(p.name) === building).map((p) => [p.name, p.facts.version] as const);
    return fresh.length ? { [section]: Object.fromEntries([...Object.entries(record(list[section])), ...fresh].sort(([a], [b]) => (a < b ? -1 : 1))) } : {};
  };
  return { content: `${JSON.stringify({ ...list, ...into('dependencies', false), ...into('devDependencies', true) }, null, 2)}\n`, whys: Object.fromEntries(found.map((p) => [p.name, p.why])), missing };
}

// ------------------------------------------------------------------ what the reviewer is told

/** Fewer downloads a week than this, and it may be a name that somebody made up, or a trap next to a well-known one. */
const RARELY = 5_000;
/** A folder of the project itself. */
const OWN_FOLDER = /^(?:workspace|file|link|portal):/;
/** Not a version, a range or a tag of npm, but an address: "git+https://…", "somebody/thing", "npm:other@1". */
const isElsewhere = (version: string): boolean => /[:/]/.test(version) && !OWN_FOLDER.test(version);
/** Two ranges that no version satisfies both. One that is no version number (a tag, a folder) cannot be compared. */
const clash = (there: string | undefined, range: string): boolean => Boolean(there && semver.validRange(there) && semver.validRange(range) && !semver.intersects(there, range));
interface Neighbour {
  name: string;
  peers: Versions;
}

function warningFor(name: string, version: string, f: PackageFacts | null, versions: Versions, others: readonly Neighbour[]): string | undefined {
  if (isElsewhere(version)) return `“${name}” does not come from npm under this name but from “${version.slice(0, 200)}”. Check who makes it, and why it is taken from there.`;
  if (!f) return `npm does not know “${name}” ${version}: installing it would fail. Check the name and the version.`;
  const of = (n: string): string | undefined => (has(versions, n) ? versions[n] : undefined);
  const said = [
    f.weekly !== null && f.weekly < RARELY ? `“${name}” is hardly used (${f.weekly} downloads a week). Check that it is the right name, and who makes it.${f.runsAtInstall ? ' It also runs a command of its own when it is installed.' : ''}` : '',
    f.deprecated ? `“${name}” is given up by its makers.` : '',
    // A range takes an older one that fits, and npm finds it: only an exact version can clash.
    ...Object.entries(semver.valid(version) ? f.peers : {}).filter(([peer, range]) => clash(of(peer), range)).map(([peer, range]) => `“${name}” needs ${peer} ${range}, and the project has ${of(peer) ?? ''}: installing it would fail.`),
    ...others.flatMap((o) => { const range = has(o.peers, name) ? o.peers[name] : undefined; return range && clash(version, range) ? [`“${o.name}” in the project needs ${name} ${range}, and this is ${version}: installing it would fail.`] : []; }),
  ].filter(Boolean);
  return said.length ? said.join(' ') : undefined;
}

const AT_ONCE = 10;
async function inTurns<T, R>(all: readonly T[], work: (x: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let n = 0; n < all.length; n += AT_ONCE) done.push(...(await Promise.all(all.slice(n, n + AT_ONCE).map(work))));
  return done;
}

/** What `now` lists and `before` did not, or took from npm and now from elsewhere, with what is worth knowing about each. */
export async function newIn(before: string | null, now: string, index: PackageIndex, whys: Versions): Promise<NewPackage[]> {
  const was = versionsIn(before === null ? null : readList(before));
  const versions = versionsIn(readList(now));
  const look = (name: string): Promise<PackageFacts | null> => index.look(name, semver.valid(versions[name]) ?? undefined);
  const names = Object.keys(versions);
  const isNew = (n: string): boolean => !has(was, n) || (isElsewhere(versions[n] ?? '') && was[n] !== versions[n]);
  const fresh = names.filter((n) => isNew(n) && !OWN_FOLDER.test(versions[n] ?? ''));
  if (fresh.length === 0) return [];
  const others = await inTurns(names.filter((n) => !isNew(n) && semver.valid(versions[n])), async (name): Promise<Neighbour> => ({ name, peers: (await look(name))?.peers ?? {} }));
  return inTurns(fresh, async (name): Promise<NewPackage> => {
    const version = versions[name] ?? '';
    const facts = isElsewhere(version) ? null : await look(name);
    const warning = warningFor(name, version, facts, versions, others);
    return { name, version, why: has(whys, name) ? (whys[name] ?? '') : 'It is on the list of this change', ...(warning ? { warning } : {}), ...(facts?.runsAtInstall ? { runsAtInstall: true } : {}) };
  });
}

export const packageFindings = (added: readonly NewPackage[]): Serious[] => added.flatMap((p) => (p.warning ? [{ severity: 'high' as const, file: PACKAGE_LIST, problem: p.warning }] : []));

/** For people, wherever the change is decided. */
export const packagesText = (added: readonly NewPackage[]): string =>
  [
    added.some((p) => p.version !== null) ? 'Approving the change adds these to package.json. What says “not added” is for a person.' : 'The code needs these, and they are not added by themselves.',
    table(['Package', 'Version', 'Why', 'Know this'], added.map((p) => [p.name, p.version ?? 'not added', p.why, p.warning ?? (p.runsAtInstall ? 'Runs a command of its own when it is installed.' : '')])),
  ].join('\n\n');
