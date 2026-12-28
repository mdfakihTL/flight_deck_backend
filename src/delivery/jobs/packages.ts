import type { Queryable } from '../../db/db.js';
import type { Tree } from '../codeHost.js';
import type { CodeRow } from '../codeRepo.js';
import type { CodeFile } from '../coder.js';
import { CONFIG, importsOf, ownImports, packageIn } from '../imports.js';
import { remembering } from '../npm.js';
import { addPackages, listedIn, neededByScripts, newIn, PACKAGE_LIST, type NewPackage, type Wanted } from '../packageList.js';
import type { JobInput } from './job.js';
import { live, sinceMerge, standing } from './versions.js';

/**
 * What the code needs installed. In a repository FlightDeck made, package.json gets it in the same pull request, so the
 * approval at H4 is the approval of the packages too. Plain rules and the npm registry, no AI.
 */

export interface Packed {
  /** Everything that goes to the branch: the code, and package.json when it changes. */
  files: CodeFile[];
  added: NewPackage[];
}

/** Code that was merged for this project and that nobody looked at for packages: of this request, or from before FlightDeck did that. */
async function mergedBefore(db: Queryable, projectId: string, requestId: string): Promise<CodeFile[]> {
  const { rows } = await db.query<Pick<CodeRow, 'files'>>(
    `SELECT c.files FROM delivery_code c JOIN delivery_requests r ON r.id = c.request_id
     WHERE r.project_id = $1 AND (c.status = 'approved' OR (c.status = 'checked' AND r.merged)) AND (r.id = $2 OR r.facts->'packages' IS NULL) ORDER BY c.id`,
    [projectId, requestId],
  );
  return rows.flatMap((c) => c.files);
}

/** With code of another language in it, a name an agent gave may be meant for that one: only what is imported counts. */
const OTHER_LANGUAGE = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|composer\.json|pubspec\.yaml|go\.mod|Gemfile|pom\.xml)$|\.(py|php|dart|go|rb|java|kt)$/;
const LOCKS = /^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

/** More than most projects have; a repository full of them must not hold up a build. */
const MOST_READ = 12;

/** The code this list is for. An app in a folder with a list of its own installs its packages there. */
async function codeOfThisList({ db, host, project, request: r }: JobInput, built: readonly CodeFile[], at: Tree, paths: ReadonlySet<string>): Promise<{ files: CodeFile[]; isOwn: (from: string) => boolean }> {
  const others = [...paths].filter((p) => p.endsWith(`/${PACKAGE_LIST}`)).map((p) => p.slice(0, -PACKAGE_LIST.length));
  const isHere = (path: string): boolean => !others.some((folder) => path.startsWith(folder));
  const merged = project ? await mergedBefore(db, project.id, r.id) : [];
  // Of a file that was written more than once the last text counts, and only if the file is still there.
  const files = new Map([...merged.filter((f) => at.taken.includes(f.path)), ...built].map((f) => [f.path, f]));
  const read = (wanted: readonly string[]): Promise<CodeFile[]> =>
    Promise.all(wanted.slice(0, MOST_READ).map(async (path) => files.get(path) ?? { action: 'change', path, content: (await host?.read(path, at.commit)) ?? '' }));
  const [configs, lists] = await Promise.all([read([...paths].filter((p) => CONFIG.test(p) && isHere(p))), read(others.map((folder) => `${folder}${PACKAGE_LIST}`))]);
  return { files: [...files.values()].filter((f) => isHere(f.path)), isOwn: ownImports(configs, paths, lists) };
}

interface Asked {
  wanted: Wanted[];
  /** Named by an agent and left out, since it may be meant for another language. */
  leftOut: NewPackage[];
}
async function askedFor(i: JobInput, codes: readonly CodeRow[], built: readonly CodeFile[], at: Tree, paths: ReadonlySet<string>): Promise<Asked> {
  const { files, isOwn } = await codeOfThisList(i, built, at, paths);
  const imported = files.flatMap((f) => importsOf(f, isOwn).map((x): Wanted => ({ ...x, why: `Used in ${f.path}` })));
  const uses = (p: Wanted): Wanted[] => imported.filter((x) => x.name === packageIn(p.name));
  const named = live(i.got.stories).flatMap((s) => standing(codes, s.ref)?.packages ?? []).map((p): Wanted => ({ ...p, typesOnly: uses(p).length > 0 && uses(p).every((x) => x.typesOnly) }));
  const isMeant = (p: Wanted): boolean => ![...paths].some((path) => OTHER_LANGUAGE.test(path)) || uses(p).length > 0;
  const left = named.filter((p, n) => !isMeant(p) && named.findIndex((x) => x.name === p.name) === n);
  return {
    wanted: [...named.filter(isMeant), ...imported],
    leftOut: left.map((p) => ({ name: p.name, version: null, why: `${p.why.replace(/[.\s]+$/, '')}. No TypeScript or JavaScript file imports it, so it may be meant for the other language here` })),
  };
}

/** Whoever locked the versions has to lock the new ones too, and only npm itself can write that file. */
const byAPerson = (p: NewPackage): NewPackage =>
  p.version === null ? p : { ...p, version: null, warning: `The versions of this project are locked, so a person adds this one: run “npm install ${p.name}@${p.version}” on the branch.${p.warning ? ` ${p.warning}` : ''}` };

/** Somebody pushed to the branch by hand: their package.json is what the work goes on from. */
const theirs = async ({ host, request: r }: JobInput, codes: readonly CodeRow[]): Promise<string | null> =>
  host && r.branch && sinceMerge(codes).some((c) => c.base_commit === 'branch') ? ((await host.changes(r.branch))?.files.find((f) => f.path === PACKAGE_LIST)?.content ?? null) : null;

/** `byHand`: the files are what is on the branch. Then nothing is added, and what they bring is listed all the same. */
export async function withPackages(i: JobInput, codes: readonly CodeRow[], built: readonly CodeFile[], at: Tree | null, byHand = false): Promise<Packed> {
  const { host, project, request: r } = i;
  const asIs: Packed = { files: [...built], added: [] };
  if (!i.packages || !host || !at || project?.repo !== host.repo) return asIs;
  const index = remembering(i.packages);
  const before = await host.read(PACKAGE_LIST, at.commit);
  const own = built.find((f) => f.path === PACKAGE_LIST);
  const said = Object.fromEntries((r.facts.packages ?? []).map((p) => [p.name, p.why]));
  if (byHand) return { ...asIs, added: own ? await newIn(before, own.content, index, said) : [] };
  const start = own?.content ?? (await theirs(i, codes)) ?? before;
  if (start === null) return asIs;
  const paths = new Set([...at.taken, ...built.map((f) => f.path)]);
  const { wanted, leftOut } = await askedFor(i, codes, built, at, paths);
  const { content, whys, missing } = await addPackages(start, [...wanted, ...neededByScripts(start)], index, { typescript: [...paths].some((p) => /\.tsx?$/.test(p)) });
  const [there, now] = [listedIn(start), listedIn(content)];
  const news = await newIn(before, content, index, { ...said, ...whys });
  const rest = [...missing, ...leftOut.filter((p) => !now.has(p.name))];
  if (at.taken.some((p) => LOCKS.test(p))) return { ...asIs, added: [...news.map((p) => (there.has(p.name) ? p : byAPerson(p))), ...rest] };
  const added = [...news, ...rest];
  // An earlier round may have left packages on the branch that nobody needs any more.
  const left = r.facts.packages?.some((p) => p.version !== null) ?? false;
  if (content === start && (own || !left)) return { ...asIs, added };
  return { added, files: [...built.filter((f) => f !== own), { action: own?.action ?? 'change', path: PACKAGE_LIST, content }] };
}

/** What a story of a person's push is kept with. The list is the project's, not the story's: kept there, it would go stale. */
export const withoutList = (files: readonly CodeFile[], at: Tree | null): CodeFile[] => {
  const rest = files.filter((f) => f.path !== PACKAGE_LIST || !at?.taken.includes(PACKAGE_LIST));
  return rest.length ? rest : [...files];
};

/** " It needs 3 new packages: react 19.3.1, …", for the history. */
export const packageWords = (added: readonly NewPackage[]): string => {
  const real = added.filter((p) => p.version !== null);
  return real.length === 0 ? '' : ` It needs ${real.length === 1 ? 'a new package' : `${real.length} new packages`}: ${real.map((p) => `${p.name} ${p.version ?? ''}`).join(', ')}. Approving the change adds ${real.length === 1 ? 'it' : 'them'}.`;
};
