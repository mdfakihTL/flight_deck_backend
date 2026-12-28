import type { CodeFile, LastVersion } from '../coder.js';
import type { CodeRow } from '../codeRepo.js';
import type { StoryRow } from '../deliveryRepo.js';

/** The code of a request is kept version by version. Which of them count, and what they come to. */

export const live = (stories: readonly StoryRow[]): StoryRow[] => stories.filter((s) => s.status !== 'removed');

/** What is not in the repository yet: of each story, the versions after the newest one that was merged. Oldest first, as listCode gives them. */
export const sinceMerge = (all: readonly CodeRow[]): CodeRow[] => all.filter((c, n) => !all.slice(n).some((x) => x.story_ref === c.story_ref && x.status === 'approved'));

/** The versions with code that count: not merged yet, and not set aside. */
export const counting = (all: readonly CodeRow[]): CodeRow[] => sinceMerge(all).filter((c) => c.files.length > 0 && c.status !== 'stopped');

/** The newest code of a story that still counts. What was merged is in the repository. */
export const standing = (all: readonly CodeRow[], ref: string): CodeRow | undefined => counting(all).filter((c) => c.story_ref === ref).at(-1);

/** The code as it stands: the newest of each story, and of a file two of them wrote, the one written last. */
export function builtFiles(all: readonly CodeRow[], stories: readonly StoryRow[]): CodeFile[] {
  const newestOf = new Set(live(stories).map((s) => standing(all, s.ref)?.id));
  const files = new Map<string, CodeFile>();
  for (const c of all.filter((x) => newestOf.has(x.id))) {
    for (const f of c.files) files.set(f.path, files.get(f.path)?.action === 'new' ? { ...f, action: 'new' } : f);
  }
  return [...files.values()];
}

/** New files of an earlier version that nobody has any more: they leave the branch too. A file the project has never does:
 *  an earlier version may have been written for another repository, where the same file was new. */
export const droppedFiles = (all: readonly CodeRow[], files: readonly CodeFile[], taken: readonly string[] = []): string[] => {
  const stay = new Set([...taken, ...files.map((f) => f.path)]);
  return [...new Set(sinceMerge(all).flatMap((c) => c.files.filter((f) => f.action === 'new').map((f) => f.path)))].filter((p) => !stay.has(p));
};

/** The rounds of a story that are merged, oldest first. */
export const mergedRounds = (all: readonly CodeRow[], ref: string): CodeRow[] => all.filter((c) => c.story_ref === ref && c.status === 'approved' && c.files.length > 0);
/** Which test stands for which criterion, by the newest merged round that says so. */
const mergedCovers = (rounds: readonly CodeRow[]): LastVersion['covers'] =>
  rounds.reduce<LastVersion['covers']>((covers, c) => [...covers.filter((x) => !c.covers.some((n) => n.criterion === x.criterion)), ...c.covers], []);

/** What another round starts from: the files of the story's last version, as they stand after what others did to them. After a merge there are none, only what its tests stand for. */
export function lastVersion(all: readonly CodeRow[], c: Pick<CodeRow, 'story_ref' | 'feedback'>, built: readonly CodeFile[]): LastVersion | null {
  if (!c.feedback) return null;
  const covers = mergedCovers(mergedRounds(all, c.story_ref));
  const was = standing(all, c.story_ref);
  if (!was) return covers.length ? { files: [], covers, packages: [] } : null;
  return {
    files: was.files.map((f) => ({ ...f, content: built.find((b) => b.path === f.path)?.content ?? f.content })),
    covers: [...covers.filter((x) => !was.covers.some((n) => n.criterion === x.criterion)), ...was.covers], packages: was.packages,
  };
}
