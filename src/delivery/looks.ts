import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Analysis } from './specs.js';
import { classesIn, FD_CLASSES, type LookStyle } from './lookPage.js';

/**
 * How the applications TLE already has look: their stylesheet, icons and the markup of each screen, taken from their
 * code by `npm run looks:sync` (docs/looks.md). A mockup of a change starts from the screen as it is today. The files
 * hold parts of in-house applications, so they stay out of this repository.
 */

const LookSchema = z.object({
  app: z.string().regex(/^[a-z0-9_-]{1,64}$/),
  /** What people and project memory call it. */
  names: z.array(z.string().min(3).max(80)).min(1),
  commit: z.string().max(64),
  takenAt: z.string().max(40),
  css: z.string().min(1),
  /** The inside of each icon's svg, by the name the code uses. */
  icons: z.record(z.string(), z.string()),
  /** Markup by file, without logic. */
  files: z.record(z.string(), z.string()),
  /** `files` in the order that matters: the page itself, what frames it, the shared pieces, then the rest. */
  screens: z.array(z.object({ path: z.string().max(200), name: z.string().max(200), files: z.array(z.string()) })).min(1),
});
export type Look = z.infer<typeof LookSchema> & LookStyle;
type Screen = Look['screens'][number];

export interface ChosenLook {
  look: Look;
  screens: readonly Screen[];
  /** The paths the BRD says this request changes. Empty: a new screen, and `screens` is only an example of the app's look. */
  changed: readonly string[];
}

/** A look, if that is what this is. */
export const readLook = (value: unknown): Look | null => LookSchema.safeParse(value).data ?? null;

/** Read at each use, so a new sync needs no restart. A missing folder is fine: mockups are then plain sketches. */
export async function loadLooks(dir: string, warn: (message: string) => void): Promise<Look[]> {
  const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') warn(`The folder with the looks of applications could not be read (${e.code ?? 'unknown'}).`);
    return [];
  });
  const read = await Promise.all(names.filter((n) => n.endsWith('.json')).sort().map(async (n) => {
    try {
      return LookSchema.parse(JSON.parse(await readFile(join(dir, n), 'utf8')));
    } catch {
      warn(`${n} is not a look FlightDeck can read. Run npm run looks:sync again.`);
      return null;
    }
  }));
  return read.filter((l) => l !== null);
}

const keyOf = (l: Look, s: Screen): string => `${l.app} ${s.path}`;
/** Every screen FlightDeck knows, one a line, for the Specs & Architect agent to pick from. */
export const screenList = (looks: readonly Look[]): string => looks.flatMap((l) => l.screens.map((s) => `${keyOf(l, s)}: ${s.name}`)).join('\n');
export const screenKeys = (list: string): Set<string> => new Set(list.split('\n').map((line) => line.split(': ')[0] ?? '').filter(Boolean));

const plain = (s: string): string => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const wordsOf = (s: string): string[] => plain(s).trim().split(' ').filter((w) => w.length > 3).map((w) => w.replace(/s$/, ''));

/** The screen that shares the most telling words with what is asked: a word few screens have says more. */
function nearest(look: Look, asked: string): Screen | undefined {
  const query = new Set(wordsOf(asked));
  const has = look.screens.map((s) => new Set(wordsOf(`${s.name} ${s.path}`)));
  const weight = (w: string): number => Math.log(1 + look.screens.length / has.filter((h) => h.has(w)).length);
  const score = has.map((h) => [...h].filter((w) => query.has(w)).reduce((sum, w) => sum + weight(w), 0));
  return look.screens[score.indexOf(Math.max(...score))];
}

const MAX_SCREENS = 2;

/** The look a mockup should have, or null: a new application, or one whose look FlightDeck was never given. */
export function lookFor(looks: readonly Look[], a: Pick<Analysis, 'kind' | 'fence' | 'projects' | 'screens' | 'summary'>): ChosenLook | null {
  if (a.kind === 'new_app' || a.fence.new_project) return null;
  const named = (keys: readonly string[], most: number): Pick<ChosenLook, 'look' | 'screens'> | null => {
    const found = looks.map((look) => ({ look, screens: look.screens.filter((s) => keys.includes(keyOf(look, s))).slice(0, most) }));
    return found.find((f) => f.screens.length > 0) ?? null;
  };
  const today = named(a.screens.map((s) => s.today), MAX_SCREENS);
  if (today) return { ...today, changed: today.screens.map((s) => s.path) };
  const like = named(a.screens.map((s) => s.like), 1);
  if (like) return { ...like, changed: [] };
  // The whole name: the web look of an application says nothing about its mobile app.
  const look = looks.find((l) => a.projects.some((p) => [l.app, ...l.names].some((n) => plain(p.name) === plain(n))));
  const example = look && nearest(look, [a.summary, ...a.screens.map((s) => `${s.name} ${s.purpose}`)].join(' '));
  return look && example ? { look, screens: [example], changed: [] } : null;
}

export const MAX_MARKUP = 52_000;

/** The markup of the chosen screens, most important first. A file that does not fit is named, not cut. */
export function lookText(c: ChosenLook, max = MAX_MARKUP): string {
  const files = [...new Set(c.screens.flatMap((s) => s.files))];
  const { text, out } = files.reduce<{ text: string; out: string[] }>((sum, f) => {
    const block = `--- ${f}\n${c.look.files[f] ?? ''}\n`;
    return sum.text.length + block.length > max ? { ...sum, out: [...sum.out, f] } : { ...sum, text: sum.text + block };
  }, { text: '', out: [] });
  return `${text}${out.length ? `Left out, too long: ${out.join(', ')}` : ''}`;
}

/** What Tailwind reads but gives no rule of its own. */
const MARKERS = new Set(['group', 'peer', 'dark', 'lucide']);
const MIN_KNOWN = 10;
const MAX_UNKNOWN = 0.25;

/** The page has to be made of the application's own classes; a few slips are no reason to draw it again. */
export function lookProblems(page: string, look: LookStyle): string[] {
  if (!page) return ['It was not a complete HTML page from <!DOCTYPE html> to </html>.'];
  const used = classesIn(page);
  const own = [...used].filter((c) => !FD_CLASSES.has(c) && !MARKERS.has(c));
  const known = classesIn(look.css, true);
  const unknown = own.filter((c) => !known.has(c));
  return [
    ...(used.has('fd-screen') ? [] : ['Put each screen in <section class="fd-screen">.']),
    ...(own.length - unknown.length < MIN_KNOWN || unknown.length > own.length * MAX_UNKNOWN
      ? [`It does not look like the application. Build it from the classes in the block screen_today. These do not exist there: ${unknown.slice(0, 25).join(', ') || 'none, but too few of its classes are used'}.`]
      : []),
  ];
}
