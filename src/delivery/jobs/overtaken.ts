import type { CodeHost, Tree } from '../codeHost.js';
import type { CodeFile } from '../coder.js';
import { askCode, setAside, type CodeRow } from '../codeRepo.js';
import { patchRequest, updateStory } from '../deliveryRepo.js';
import { controlSays, FREE, inWords } from '../say.js';
import type { Apply, JobInput } from './job.js';
import { counting, live, sinceMerge, standing } from './versions.js';

/**
 * Agents write whole files. If others merged a change to one of them meanwhile, the old text would take that change back.
 * So before code is written or published, it is compared with the project as it is now. Plain rules, no AI.
 */

export interface Overtaken {
  /** The stories whose code is written again. */
  refs: string[];
  /** The files somebody else changed. */
  paths: string[];
  /** The branch it goes on, when the one so far began from the old code. */
  branch: string | null;
}

/** A branch made from the project as it is now, next to the one that began earlier. */
export function nextBranch(name: string): string {
  const [, base = name, n = '1'] = /^(.*)-r(\d+)$/.exec(name) ?? [];
  return `${base}-r${Number(n) + 1}`;
}

/** The next name nobody uses yet. */
async function freeBranch(host: CodeHost, name: string): Promise<string> {
  const next = nextBranch(name);
  return (await host.origin(next)) ? freeBranch(host, next) : next;
}

/** One file, now and at an earlier commit. A file nobody may read counts as the same: agents cannot write it. */
const differs = async (host: CodeHost, path: string, from: string, at: Tree): Promise<boolean> => {
  if (from === at.commit) return false;
  const [was, is] = await Promise.all([host.read(path, from), at.taken.includes(path) ? host.read(path, at.commit) : null]);
  return was !== is;
};

/** Not known from which code it was written: people pushed it, or there was no repository. */
const unknownBase = (c: CodeRow): boolean => c.base_commit === '' || c.base_commit === 'branch';

/** Which stories were written from code that somebody changed since. Null: everything still fits. */
export async function overtaken({ host, request: r, got }: JobInput, all: readonly CodeRow[], at: Tree): Promise<Overtaken | null> {
  // Work of people is never written again. It stays on its branch, and git compares it when it is merged.
  if (!host || !r.branch || sinceMerge(all).some((c) => c.files.length > 0 && unknownBase(c))) return null;
  // A later version builds on the text of an earlier one, so it is as old as the first that wrote the file.
  const since = new Map<string, string>();
  for (const c of counting(all)) for (const f of c.files) if (!since.has(f.path)) since.set(f.path, c.base_commit);
  const changed = async (f: CodeFile): Promise<boolean> => (f.action === 'new' ? at.taken.includes(f.path) : differs(host, f.path, since.get(f.path) ?? at.commit, at));
  const late: { ref: string; paths: string[] }[] = [];
  for (const s of live(got.stories)) {
    const c = standing(all, s.ref);
    if (!c) continue;
    const hit = await Promise.all(c.files.map(changed));
    if (hit.includes(true)) late.push({ ref: s.ref, paths: c.files.filter((_, n) => hit[n]).map((f) => f.path) });
  }
  if (late.length === 0) return null;
  const began = await host.origin(r.branch);
  if (began && !began.ours) return null;
  return { refs: late.map((l) => l.ref), paths: [...new Set(late.flatMap((l) => l.paths))], branch: began ? await freeBranch(host, r.branch) : null };
}

/** The code fits, and the branch may still be older than a change to the same files: then git could not merge it. A fresh one, or null when the branch will do. */
export async function branchInstead(host: CodeHost, branch: string, paths: readonly string[], at: Tree): Promise<string | null> {
  const began = await host.origin(branch);
  if (!began?.ours || began.from === at.commit) return null;
  const moved = await Promise.all(paths.map((p) => differs(host, p, began.from, at)));
  return moved.includes(true) ? freeBranch(host, branch) : null;
}

export const onNewBranch = (branch: string, oldPull: string | null): string =>
  `The work goes on in a new branch, ${branch}, made from the project as it is now.${oldPull ? ` The old pull request is not needed any more: ${oldPull}` : ''}`;

const MAX_NAMED = 5;
const MAX_FEEDBACK = 6_000;

/** What was asked of the versions that go, and of the one that is still to be written: the new one has to do all of it. */
const askedSoFar = (rows: readonly CodeRow[]): string => [...new Set(rows.map((c) => c.feedback).filter(Boolean))].join('\n').slice(-MAX_FEEDBACK);

/** The old versions are set aside, and the stories are asked for again. */
export const startOver = (all: readonly CodeRow[], late: Overtaken): Apply => async (tx, now) => {
  for (const ref of late.refs) {
    const old = counting(all).filter((c) => c.story_ref === ref);
    const newest = all.filter((c) => c.story_ref === ref).at(-1);
    if (!newest) continue;
    await setAside(tx, old.map((c) => c.id));
    await askCode(tx, { requestId: now.id, ref, feedback: askedSoFar(newest.status === 'asked' ? [...old, newest] : old), askedBy: newest.asked_by, askedByName: newest.asked_by_name, autoRound: newest.auto_round });
    await updateStory(tx, now.id, ref, { status: 'doing' });
  }
  await patchRequest(tx, now.id, { ...FREE, ...(late.branch ? { branch: late.branch, pull_url: null } : {}) });
  const more = late.paths.length - MAX_NAMED;
  const files = `${late.paths.slice(0, MAX_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  await controlSays(tx, now, 'NOTE', 'coding', [
    `Others changed the project while this was being built: ${files}.`,
    `${inWords(late.refs)} ${late.refs.length === 1 ? 'is' : 'are'} written again from the project as it is now, so that their change stays.`,
    late.branch ? onNewBranch(late.branch, now.pull_url) : '',
  ].filter(Boolean).join(' '), { kind: 'overtaken', tellJira: true, data: { refs: late.refs, paths: late.paths } });
};
