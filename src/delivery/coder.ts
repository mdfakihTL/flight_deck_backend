import { z } from 'zod';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askChecked, askJson, dataBlock, fence, joinPrompt, readJson, type Asked } from './askAgent.js';
import type { StoryRow } from './deliveryRepo.js';
import { modelOf } from './deliveryRules.js';
import { holdsSecret, isForPeople, isPackageList, isTestFile, packageListProblem } from './repoRules.js';
import { importsOf } from './imports.js';
import { SECURITY_LIST, sharedBlocks, type Shared } from './shared.js';
import { line, lines } from './words.js';

/**
 * The Coding agent, its Coding Engine and its Self-diff Check. The agent reads the spec and says what it will change;
 * after /confirm the engine writes one story's code and unit tests as whole files. Nothing it writes ever runs on this
 * server: the files go to a branch, are read by the Testing agent and reviewed by a person.
 */

export const CODER = modelOf('coding');
export const ENGINE = modelOf('coding-engine');

export interface CodeFile {
  /** new: the path is free. change: it replaces a file of the repository. */
  action: 'new' | 'change';
  path: string;
  content: string;
}

export interface CodeChange {
  summary: string;
  notes: string[];
  /** Which unit test shows each acceptance criterion (counted from 1). */
  covers: { criterion: number; test: string }[];
  packages: { name: string; why: string }[];
  files: CodeFile[];
}

const HeadSchema = z.object({
  summary: line(600),
  notes: z.array(line(400)).max(12).default([]),
  covers: z.array(z.object({ criterion: z.number().int().min(1).max(20), test: z.string().trim().min(3).max(300) })).max(40).default([]),
  packages: z.array(z.object({ name: line(120), why: line(300) })).max(100).default([]),
  /** Another round only: files of the last version that have to go. */
  drop: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
});

export const MAX_FILES = 12;
/** A story rarely needs a new package. The first one of a new project brings the whole starting set. */
const MAX_PACKAGES = 8;
const MAX_FIRST_PACKAGES = 30;
const mostPackages = (repo: RepoView | null): number => (repo?.fresh ? MAX_FIRST_PACKAGES : MAX_PACKAGES);
const MAX_FILE = 40_000;
const MAX_CHANGE = 120_000;

/** A model does not always draw the marks exactly: bold, a missing word, a space at the end. */
const BEGIN = /^[\s>*#`]*={2,}\s*FILE\b:?\s*(?:(new|change)\b:?\s*)?(\S.*?)\s*={2,}[\s*`]*$/i;
/** Without the word FILE at its place it is a mark only when a path follows: “=== New rules ===” is a comment. */
const BEGIN_SHORT = /^[\s*`]*={2,}\s*(new|change)\b:?\s*(?:FILE\b:?\s*)?([^\s=]*[./][^\s=]*)\s*={2,}[\s*`]*$/i;
const END = /^[\s>*#`]*={2,}\s*END(?:\s+OF)?\s+FILE\b.*$/i;

const markOf = (l: string): Pick<CodeFile, 'action' | 'path'> | null => {
  const m = BEGIN_SHORT.exec(l) ?? BEGIN.exec(l);
  return m ? { action: m[1]?.toLowerCase() === 'change' ? 'change' : 'new', path: (m[2] ?? '').trim().replace(/^[`"]|[`"]$/g, '') } : null;
};

interface Reading {
  files: CodeFile[];
  open: { action: CodeFile['action']; path: string; lines: string[] } | null;
}
/** A model likes to put a code fence around each file: that is not part of it. */
const closed = (r: Reading): CodeFile[] => {
  if (!r.open) return r.files;
  const body = r.open.lines.join('\n');
  const fenced = /^\s*```[\w.+-]*\n([\s\S]*?)\n```\s*$/.exec(body);
  return [...r.files, { action: r.open.action, path: r.open.path, content: `${(fenced?.[1] ?? body).replace(/\s+$/, '')}\n` }];
};

/** The JSON about the change. It belongs before the files; an agent sometimes puts it after them. */
function headOf(reply: string): unknown {
  const all = reply.split('\n');
  const first = all.findIndex((l) => markOf(l) !== null);
  if (first < 0) return readJson(reply);
  return readJson(all.slice(0, first).join('\n')) ?? readJson(all.slice(all.findLastIndex((l) => END.test(l)) + 1).join('\n'));
}

/** The files in a reply. `cut` names the one the answer stops in the middle of. */
export function readFilesOf(reply: string): { files: CodeFile[]; cut: string | null } {
  const end = reply.split(/\r?\n/).reduce<Reading>((r, l) => {
    if (r.open && END.test(l)) return { files: closed(r), open: null };
    const mark = markOf(l);
    if (mark) return { files: closed(r), open: { ...mark, lines: [] } };
    return r.open ? { ...r, open: { ...r.open, lines: [...r.open.lines, l] } } : r;
  }, { files: [], open: null });
  return { files: end.files, cut: end.open?.path ?? null };
}

const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_@()[\]. +-]+(?:\/[A-Za-z0-9_@()[\]. +-]+)*$/;
const SHORTENED = /\/\/\s*\.\.\.|\.\.\.\s*(?:existing|rest of|remaining)|(?:rest|remainder) of (?:the |this )?(?:code|file|function|component)|(?:TODO|FIXME)[:\s].*\b(?:implement|add|write|finish)\b|not implemented yet/i;
export interface RepoView {
  /** Every path in the repository, also those the agent may not read. */
  paths: ReadonlySet<string>;
  /** The files the agent was given whole. */
  read: readonly CodeFile[];
  /** A new project with no package list yet: then this story may bring one. */
  fresh?: boolean;
  /** FlightDeck itself puts the packages an agent names into package.json. */
  adds?: boolean;
}

const IN_THE_CODE = 'it holds something that looks like a password or a key. Read it from a setting, with no value to fall back on: without it the program must not start';
const IN_A_TEST = 'it holds something with the shape of a real key, or a database address with a password. Write a value that is plainly made up, eg "test-only", or an address on localhost';

/** The tests a story has: those of this change, and those of its merged rounds that this change does not replace. */
const testsOf = (files: readonly CodeFile[], merged: readonly CodeFile[]): CodeFile[] => [...files, ...merged.filter((m) => !files.some((f) => f.path === m.path))].filter((f) => isTestFile(f.path));

const NAMED = /\b(?:it|test)(?:\.\w+)*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])+)\1|\bdef (test_\w+)|\bfunction (test\w+)/g;
/** The names of the tests in these files, as they stand there. */
export const testNames = (files: readonly CodeFile[]): string[] => [...new Set(files.flatMap((f) => [...f.content.matchAll(NAMED)].map((m) => m[2] ?? m[3] ?? m[4] ?? '')))].filter(Boolean);
/** Somebody may have renamed a test since, and an agent likes to add a full stop: words count, signs do not. */
const inPlain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const hasTest = (tests: readonly CodeFile[], name: string): boolean => tests.some((t) => t.content.includes(name)) || (inPlain(name) !== '' && testNames(tests).some((n) => inPlain(n) === inPlain(name)));
const MAX_NAMES = 2_000;
const namesText = (files: readonly CodeFile[]): string => testNames(files).map((n) => `“${n}”`).join(', ').slice(0, MAX_NAMES);

/** `kept`: files of the last version that stay as they are. They were checked then. `merged`: the story's tests that are in the repository already. */
export function codeProblems(c: CodeChange, story: Pick<StoryRow, 'detail'>, repo: RepoView | null, kept: readonly CodeFile[] = [], merged: readonly CodeFile[] = []): string[] {
  const files = c.files.filter((f) => !kept.includes(f));
  const paths = files.map((f) => f.path);
  const total = files.reduce((n, f) => n + f.content.length, 0);
  const tests = testsOf(c.files, merged);
  const criteria = story.detail.acceptance ?? [];
  const lost = c.covers.filter((x) => tests.length > 0 && !hasTest(tests, x.test));
  if (files.length === 0) return ['There were no files. Write each as === FILE new path/to/file === , the whole file, then === END FILE ==='];
  return [
    ...(files.length > MAX_FILES ? [`${files.length} files is too many for one story: at most ${MAX_FILES}`] : []),
    ...(c.packages.length > mostPackages(repo) ? [`${c.packages.length} new packages is too many for one story: at most ${mostPackages(repo)}. Name only those this story uses`] : []),
    ...(total > MAX_CHANGE ? [`The change is ${total} characters: at most ${MAX_CHANGE}`] : []),
    ...paths.filter((p, i) => paths.indexOf(p) !== i).map((p) => `${p} is there twice`),
    ...paths.filter((p) => !SAFE_PATH.test(p)).map((p) => `${p.slice(0, 100)}: use a path inside the repository, eg src/fees/reminder.ts`),
    ...paths.filter((p) => isForPeople(p) && !(repo?.fresh && isPackageList(p))).map((p) => `${p}: pipelines, containers, package lists, lock files and secrets are for people. Leave it out: name new packages in "packages", and say in "notes" what else they should change`),
    ...files.filter((f) => isPackageList(f.path)).flatMap((f) => { const no = packageListProblem(f.content); return no ? [`${f.path}: ${no}`] : []; }),
    ...files.filter((f) => f.content.length > MAX_FILE).map((f) => `${f.path} is over ${MAX_FILE} characters: split it`),
    ...files.filter((f) => f.content.trim().length < 10).map((f) => `${f.path} is empty`),
    ...files.filter((f) => SHORTENED.test(f.content)).map((f) => `${f.path}: part of it is left out or still to do. Write every file whole and finished`),
    ...files.filter(holdsSecret).map((f) => `${f.path}: ${isTestFile(f.path) ? IN_A_TEST : IN_THE_CODE}`),
    ...files.filter((f) => /[‹›]/.test(f.content)).map((f) => `${f.path}: it uses ‹ › where code needs < >`),
    ...(tests.length === 0 ? ['There is no unit test file'] : []),
    ...criteria.map((_, i) => i + 1).filter((n) => !c.covers.some((x) => x.criterion === n)).map((n) => `covers: criterion ${n} has no unit test`),
    ...(lost.length ? [...lost.map((x) => `covers: no test file has a test named “${x.test.slice(0, 80)}”. Copy the name exactly`), `covers: these tests are there, name one of them for the criterion it shows, or write the test: ${namesText(tests)}`] : []),
    ...(repo ? repoProblems(files, repo) : files.filter((f) => f.action === 'change').map((f) => `${f.path}: no repository is connected, so nothing can be changed. Write it as new`)),
  ];
}

const repoProblems = (files: readonly CodeFile[], repo: RepoView): string[] => [
  ...files.filter((f) => f.action === 'change' && !repo.read.some((r) => r.path === f.path)).map((f) => `${f.path}: you have not read this file, so you cannot replace it. Read it with read_code_file first`),
  ...files.filter((f) => f.action === 'new' && repo.paths.has(f.path)).map((f) => `${f.path} is there already: use change, and only if you were given it`),
];

const HEAD = '{"summary": "what the change does, two sentences", "notes": ["what the reviewer must know: settings, commands, anything you were unsure of"], "covers": [{"criterion": 1, "test": "exact name of the unit test"}], "packages": [{"name": "new package", "why": "why nothing that is there will do"}]}';

const storyBlock = (s: StoryRow): string =>
  [`${s.ref}: ${s.title}`, s.detail.project ? `Project: ${s.detail.project}` : '', s.detail.description ?? '', 'Acceptance criteria:', ...(s.detail.acceptance ?? ['none given']).map((c, i) => `${i + 1}. ${c}`), 'Unit tests to write first:', ...(s.detail.tests ?? []).map((t) => `- ${t}`)].filter(Boolean).join('\n');

/** The version that has to be better, as its files are now. No files when all of it is merged: then they are the repository's. */
export type LastVersion = Pick<CodeChange, 'files' | 'covers' | 'packages'>;

/** Another round on top of the last version: what was not sent stays, and a file stays new or changed as it was. Only its own new files can go. */
export function onTop(v: CodeChange, last: LastVersion, drop: readonly string[], merged: readonly CodeFile[] = []): { value: CodeChange; kept: CodeFile[] } {
  const sent = v.files.map((f): CodeFile => ({ ...f, action: last.files.find((l) => l.path === f.path)?.action ?? f.action }));
  const kept = last.files.filter((f) => !(f.action === 'new' && drop.includes(f.path)) && !sent.some((s) => s.path === f.path));
  const files = [...kept, ...sent];
  const tests = testsOf(files, merged);
  // A name that is nowhere does not push out one that holds.
  const stands = last.covers.filter((c) => hasTest(tests, c.test));
  const said = v.covers.filter((x) => hasTest(tests, x.test) || !stands.some((c) => c.criterion === x.criterion));
  const covers = [...said, ...stands.filter((c) => !said.some((x) => x.criterion === c.criterion))];
  // One that the code used and does not use any more goes too.
  const usedIn = (all: readonly CodeFile[], name: string): boolean => all.some((f) => importsOf(f).some((x) => x.name === name));
  const packages = [...last.packages.filter((p) => !v.packages.some((x) => x.name === p.name) && (usedIn(files, p.name) || !usedIn(last.files, p.name))), ...v.packages];
  return { value: { ...v, files, covers, packages }, kept };
}

export interface CodeInputs {
  story: StoryRow;
  /** The parts of the approved documents that decide how it is built. */
  architecture: string | null;
  summary: string;
  rules: readonly string[];
  feedback: string;
  last: LastVersion | null;
  /** The story's tests from rounds that are merged, as they are in the repository now. */
  merged?: readonly CodeFile[];
  repo: RepoView | null;
  /** Files the agent opened with its tools while it worked. */
  opened?: () => readonly CodeFile[];
  shared: Shared;
}

const oneFile = (f: CodeFile): string => `--- ${f.path} ---\n${f.content}`;
const asText = (files: readonly CodeFile[]): string => files.map(oneFile).join('\n');

const MAX_GIVEN = 30_000;
/** In another round the last version matters most. */
const MAX_LAST = 36_000;
const MAX_GIVEN_AGAIN = 16_000;
/** The files that fit, each one whole: half a file given is half a file lost when the agent replaces it. */
export function thatFit(files: readonly CodeFile[], max = MAX_GIVEN): CodeFile[] {
  let room = max;
  return files.filter((f) => {
    const size = oneFile(f).length + 1;
    if (size > room) return false;
    room -= size;
    return true;
  });
}

/** Which files the agent wants to read first. Only with a repository connected. */
export async function pickFiles(chat: OpenWebUIClient, story: StoryRow, paths: readonly string[], shared: Shared): Promise<Asked<string[]>> {
  const known = new Set(paths);
  const Schema = z.object({ files: z.array(z.string()).max(MAX_FILES) });
  const prompt = joinPrompt([
    'REAL RUN. Job (2): choose the files to read before this story is written.',
    `Reply with one JSON object only: {"files": ["path"]}. At most ${MAX_FILES}, copied exactly from the list: the files the story changes, one that shows how this project does the same kind of thing, and one of its tests.`,
    fence('documents', storyBlock(story), 6_000),
    dataBlock('every file in the repository', paths.join('\n').slice(0, 50_000)),
    ...sharedBlocks(shared, 3_000),
  ]);
  const got = await askJson(chat, CODER, prompt, Schema, (v) => v.files.filter((f) => !known.has(f)).slice(0, 5).map((f) => `${f.slice(0, 120)} is not in the list`));
  return { ...got, value: [...new Set(got.value.files)] };
}

const FORM = (head: string): string => `Reply with one JSON object, then every file:\n${head}\n=== FILE new path/of/the/file.ts ===\nthe whole file, with no code fence\n=== END FILE ===`;
const AGAIN_HEAD = HEAD.replace(/}$/, ', "drop": ["path of a new file of your last version that has to go"]}');

export function writeCode(chat: OpenWebUIClient, i: CodeInputs): Promise<Asked<CodeChange>> {
  const { last, merged = [] } = i;
  const own = last?.files ?? [];
  const again = own.length > 0;
  const head = again ? AGAIN_HEAD : HEAD;
  // What the feedback names comes first, in case not all of it fits.
  const shown = thatFit([...own.filter((f) => i.feedback.includes(f.path)), ...own.filter((f) => !i.feedback.includes(f.path))], MAX_LAST);
  const others = (i.repo?.read ?? []).filter((f) => !own.some((o) => o.path === f.path));
  const given = thatFit(others, again ? MAX_GIVEN_AGAIN : MAX_GIVEN);
  const left = [...own.filter((f) => !shown.includes(f)), ...others.filter((f) => !given.includes(f))].map((f) => f.path);
  const prompt = joinPrompt([
    `REAL RUN. Job: write the code and the unit tests for this story${i.feedback ? ' again, and fix what the feedback says' : ''}.`,
    `${FORM(head)}\nUse "change" in place of "new" for a file you were given and replace. At most ${MAX_FILES} files and ${mostPackages(i.repo)} new packages.`,
    again ? 'Send only the files you change or add, each of them whole. Every other file of your last version stays as it is, with its tests.' : '',
    merged.length ? `What you wrote for this story before is merged: it is in the repository now. Send only the files you change or add, each of them whole. Its unit tests still count under the names they have there now (in ${merged.map((f) => f.path).join(', ').slice(0, 600)}): ${namesText(merged)}. In "covers" copy the names from this list, not from the story.` : '',
    i.repo ? 'What is in <projects> about the repository is so now. Read more of it with your tools when you need to: never guess what is in a file.' : '',
    i.repo?.fresh ? 'This is a new project and its repository is nearly empty: this story lays the first stones. Write only the folders and settings files the architecture names and this story needs. You may write the package list (package.json or composer.json) with exact versions and no install scripts; lock files, containers and pipelines are for people: name them in "notes".' : '',
    i.repo?.adds ? 'Name in "packages" every package your code needs that package.json does not list, by its exact npm name. Once a person approves, FlightDeck adds it in its newest version, so write for that one. What package.json lists keeps the version it has there.' : '',
    i.repo ? '' : 'No repository is connected, so you have not seen the project’s code. Follow <memory> and <documents> for its language, folders and conventions, and keep every file new. Use what such a project surely has (its users, learners, base tables, route files) and never write those again: name in "notes" the lines a person adds there. Say in "notes" what you had to assume: every table, column, role, address and helper you named without having seen it.',
    SECURITY_LIST,
    fence('documents', storyBlock(i.story), 8_000),
    fence('documents', [i.summary, ...i.rules.map((r) => `Rule: ${r}`)].join('\n'), 5_000),
    fence('feedback', i.feedback, 6_000),
    shown.length ? dataBlock('your last version', asText(shown)) : '',
    given.length ? dataBlock('files of the repository', asText(given)) : '',
    left.length ? `These did not fit here. Read one with read_code_file before you change it: ${left.join(', ').slice(0, 2_000)}` : '',
    fence('documents', i.architecture ?? '', 14_000),
    ...sharedBlocks(i.shared, 4_000),
  ]);
  return askChecked<CodeChange>(chat, ENGINE, prompt, (reply) => {
    const top = HeadSchema.safeParse(headOf(reply));
    if (!top.success) return { problems: [`The JSON object at the top is missing or wrong: ${top.error.issues.slice(0, 5).map((x) => `${x.path.join('.') || 'it'}: ${x.message}`).join('; ')}. Begin your answer with it: ${head}`] };
    const { files, cut } = readFilesOf(reply);
    const { drop, ...said } = top.data;
    const sent: CodeChange = { ...said, files };
    if (cut) return { value: sent, problems: [`The answer stops in the middle of ${cut.slice(0, 120)}. Close every file with === END FILE ===, and write less: only the files this story needs`] };
    const { value, kept } = last ? onTop(sent, last, drop, merged) : { value: sent, kept: [] };
    const read = [...shown, ...given, ...(i.opened?.() ?? [])];
    // Its own new files are not in the repository, so to the repository they stay new.
    const paths = new Set([...(i.repo?.paths ?? [])].filter((p) => !own.some((f) => f.path === p && f.action === 'new')));
    return { value, problems: codeProblems(value, i.story, i.repo || last ? { ...i.repo, paths, read } : null, kept, merged) };
  });
}

// ------------------------------------------------------------------ the readback before it starts

const ReadbackSchema = z.object({
  will_do: z.array(line(240)).min(1).max(8),
  will_not_do: z.array(line(240)).min(1).max(8),
  files: z.array(line(200)).max(20).default([]),
  unsure: lines(6, 240),
});
export type Readback = z.output<typeof ReadbackSchema>;

/** What it understood, for the developer to confirm. Nothing is written before that. */
export function readBack(chat: OpenWebUIClient, i: { stories: readonly StoryRow[]; spec: string; pack: string; fixes: string; shared: Shared }): Promise<Asked<Readback>> {
  return askJson(chat, CODER, joinPrompt([
    'REAL RUN. Job (1): read back what you will change, so a developer can say /confirm.',
    'Reply with one JSON object only, no code fence: {"will_do": ["one plain sentence"], "will_not_do": ["what you leave alone"], "files": ["path you expect to add or change"], "unsure": ["what the spec leaves open, and what you will assume"]}',
    i.fixes ? 'This is another round: only what the feedback says is to be fixed.' : '',
    fence('documents', i.stories.map(storyBlock).join('\n\n'), 16_000),
    fence('documents', i.pack, 10_000),
    fence('documents', i.spec, 16_000),
    fence('feedback', i.fixes, 6_000),
    ...sharedBlocks(i.shared, 3_000),
  ]), ReadbackSchema);
}

// ------------------------------------------------------------------ a last look at its own change

const SelfDiffSchema = z.object({ summary: line(600), odd: z.array(z.object({ file: z.string().max(300), what: line(300) })).max(10).default([]) });
export type SelfDiff = z.output<typeof SelfDiffSchema>;

export function selfDiff(chat: OpenWebUIClient, files: readonly CodeFile[], pack: string): Promise<Asked<SelfDiff>> {
  return askJson(chat, modelOf('build-selfdiff'), joinPrompt([
    'REAL RUN. Job: compare this change with how the project does things, and sum it up for the reviewer.',
    'Reply with one JSON object only, no code fence: {"summary": "what changed and where to look first, in two or three sentences", "odd": [{"file": "path in the change", "what": "where it does not follow the conventions, or does more than was asked"}]}',
    fence('documents', pack, 10_000),
    dataBlock('the change', asText(files).slice(0, 48_000)),
  ]), SelfDiffSchema, (d) => d.odd.filter((o) => !files.some((f) => f.path === o.file)).map((o) => `odd: ${o.file.slice(0, 100)} is not in the change`));
}
