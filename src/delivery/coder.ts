import { z } from 'zod';
import { cleanText } from '../radar/contextRules.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { askChecked, askJson, dataBlock, fence, joinPrompt, readJson, type Asked } from './askAgent.js';
import type { StoryRow } from './deliveryRepo.js';
import { holdsSecret, isForPeople, isPackageList, isTestFile, packageListProblem } from './repoRules.js';
import { SECURITY_LIST, sharedBlocks, type Shared } from './shared.js';

/**
 * The Coding agent. It writes one story's code and unit tests as whole files. Nothing it writes ever runs on this
 * server: the files are kept, checked by the Testing agent, and reviewed by a person before they go anywhere.
 */

export const CODER = 'flightdeck-coder';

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

const line = (max: number) => z.string().trim().min(1).max(max * 2).transform((s) => cleanText(s).text.slice(0, max));
const HeadSchema = z.object({
  summary: line(600),
  notes: z.array(line(400)).max(12).default([]),
  covers: z.array(z.object({ criterion: z.number().int().min(1).max(20), test: z.string().trim().min(3).max(300) })).min(1).max(40),
  packages: z.array(z.object({ name: line(120), why: line(300) })).max(100).default([]),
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
const END = /^[\s>*#`]*={2,}\s*END(?:\s+OF)?\s+FILE\b.*$/i;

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

const firstFile = (reply: string): number => {
  const at = reply.split('\n').findIndex((l) => BEGIN.test(l));
  return at < 0 ? Infinity : at;
};

/** The files in a reply. `cut` names the one the answer stops in the middle of. */
export function readFilesOf(reply: string): { files: CodeFile[]; cut: string | null } {
  const end = reply.split(/\r?\n/).reduce<Reading>((r, l) => {
    if (r.open && END.test(l)) return { files: closed(r), open: null };
    const m = BEGIN.exec(l);
    if (m) return { files: closed(r), open: { action: m[1]?.toLowerCase() === 'change' ? 'change' : 'new', path: (m[2] ?? '').trim().replace(/^[`"]|[`"]$/g, ''), lines: [] } };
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
}

const IN_THE_CODE = 'it holds something that looks like a password or a key. Read it from a setting, with no value to fall back on: without it the program must not start';
const IN_A_TEST = 'it holds something with the shape of a real key, or a database address with a password. Write a value that is plainly made up, eg "test-only", or an address on localhost';

export function codeProblems(c: CodeChange, story: Pick<StoryRow, 'detail'>, repo: RepoView | null): string[] {
  const paths = c.files.map((f) => f.path);
  const total = c.files.reduce((n, f) => n + f.content.length, 0);
  const tests = c.files.filter((f) => isTestFile(f.path));
  const criteria = story.detail.acceptance ?? [];
  if (c.files.length === 0) return ['There were no files. Write each as === FILE new path/to/file === , the whole file, then === END FILE ==='];
  return [
    ...(c.files.length > MAX_FILES ? [`${c.files.length} files is too many for one story: at most ${MAX_FILES}`] : []),
    ...(c.packages.length > mostPackages(repo) ? [`${c.packages.length} new packages is too many for one story: at most ${mostPackages(repo)}. Name only those this story uses`] : []),
    ...(total > MAX_CHANGE ? [`The change is ${total} characters: at most ${MAX_CHANGE}`] : []),
    ...paths.filter((p, i) => paths.indexOf(p) !== i).map((p) => `${p} is there twice`),
    ...paths.filter((p) => !SAFE_PATH.test(p)).map((p) => `${p.slice(0, 100)}: use a path inside the repository, eg src/fees/reminder.ts`),
    ...paths.filter((p) => isForPeople(p) && !(repo?.fresh && isPackageList(p))).map((p) => `${p}: pipelines, containers, package lists, lock files and secrets are for people. Leave it out: name new packages in "packages", and say in "notes" what else they should change`),
    ...c.files.filter((f) => isPackageList(f.path)).flatMap((f) => { const no = packageListProblem(f.content); return no ? [`${f.path}: ${no}`] : []; }),
    ...c.files.filter((f) => f.content.length > MAX_FILE).map((f) => `${f.path} is over ${MAX_FILE} characters: split it`),
    ...c.files.filter((f) => f.content.trim().length < 10).map((f) => `${f.path} is empty`),
    ...c.files.filter((f) => SHORTENED.test(f.content)).map((f) => `${f.path}: part of it is left out or still to do. Write every file whole and finished`),
    ...c.files.filter(holdsSecret).map((f) => `${f.path}: ${isTestFile(f.path) ? IN_A_TEST : IN_THE_CODE}`),
    ...c.files.filter((f) => /[‹›]/.test(f.content)).map((f) => `${f.path}: it uses ‹ › where code needs < >`),
    ...(tests.length === 0 ? ['There is no unit test file'] : []),
    ...criteria.map((_, i) => i + 1).filter((n) => !c.covers.some((x) => x.criterion === n)).map((n) => `covers: criterion ${n} has no unit test`),
    ...c.covers.filter((x) => tests.length > 0 && !tests.some((t) => t.content.includes(x.test))).map((x) => `covers: no test file has a test named “${x.test.slice(0, 80)}”. Copy the name exactly`),
    ...(repo ? repoProblems(c.files, repo) : c.files.filter((f) => f.action === 'change').map((f) => `${f.path}: no repository is connected, so nothing can be changed. Write it as new`)),
  ];
}

const repoProblems = (files: readonly CodeFile[], repo: RepoView): string[] => [
  ...files.filter((f) => f.action === 'change' && !repo.read.some((r) => r.path === f.path)).map((f) => `${f.path}: you have not read this file, so you cannot replace it. Read it with read_code_file first`),
  ...files.filter((f) => f.action === 'new' && repo.paths.has(f.path)).map((f) => `${f.path} is there already: use change, and only if you were given it`),
];

const HEAD = '{"summary": "what the change does, two sentences", "notes": ["what the reviewer must know: settings, commands, anything you were unsure of"], "covers": [{"criterion": 1, "test": "exact name of the unit test"}], "packages": [{"name": "new package", "why": "why nothing that is there will do"}]}';

const storyBlock = (s: StoryRow): string =>
  [`${s.ref}: ${s.title}`, s.detail.project ? `Project: ${s.detail.project}` : '', s.detail.description ?? '', 'Acceptance criteria:', ...(s.detail.acceptance ?? ['none given']).map((c, i) => `${i + 1}. ${c}`), 'Unit tests to write first:', ...(s.detail.tests ?? []).map((t) => `- ${t}`)].filter(Boolean).join('\n');

export interface CodeInputs {
  story: StoryRow;
  /** The parts of the approved documents that decide how it is built. */
  architecture: string | null;
  summary: string;
  rules: readonly string[];
  feedback: string;
  previous: readonly CodeFile[];
  repo: RepoView | null;
  /** Files the agent opened with its tools while it worked. */
  opened?: () => readonly CodeFile[];
  shared: Shared;
}

const oneFile = (f: CodeFile): string => `--- ${f.path} ---\n${f.content}`;
const asText = (files: readonly CodeFile[]): string => files.map(oneFile).join('\n');

const MAX_GIVEN = 30_000;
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
    'REAL RUN. Job (1): choose the files to read before you write this story.',
    `Reply with one JSON object only: {"files": ["path"]}. At most ${MAX_FILES}, copied exactly from the list: the files the story changes, one that shows how this project does the same kind of thing, and one of its tests.`,
    fence('documents', storyBlock(story), 6_000),
    dataBlock('every file in the repository', paths.join('\n').slice(0, 50_000)),
    ...sharedBlocks(shared, 3_000),
  ]);
  const got = await askJson(chat, CODER, prompt, Schema, (v) => v.files.filter((f) => !known.has(f)).slice(0, 5).map((f) => `${f.slice(0, 120)} is not in the list`));
  return { ...got, value: [...new Set(got.value.files)] };
}

export function writeCode(chat: OpenWebUIClient, i: CodeInputs): Promise<Asked<CodeChange>> {
  const given = thatFit(i.repo?.read ?? []);
  const left = (i.repo?.read ?? []).filter((f) => !given.includes(f)).map((f) => f.path);
  const prompt = joinPrompt([
    `REAL RUN. Job (2): write the code and the unit tests for this story${i.feedback ? ' again, and fix what the feedback says' : ''}.`,
    `Reply with one JSON object, then every file:\n${HEAD}\n=== FILE new path/of/the/file.ts ===\nthe whole file, with no code fence\n=== END FILE ===\nUse "change" in place of "new" for a file you were given and replace. At most ${MAX_FILES} files and ${mostPackages(i.repo)} new packages.`,
    i.repo ? 'What is in <projects> about the repository is so now. Read more of it with your tools when you need to: never guess what is in a file.' : '',
    i.repo?.fresh ? 'This is a new project and its repository is nearly empty: this story lays the first stones. Write only the folders and settings files the architecture names and this story needs. You may write the package list (package.json or composer.json) with exact versions and no install scripts; lock files, containers and pipelines are for people: name them in "notes".' : '',
    i.repo ? '' : 'No repository is connected, so you have not seen the project’s code. Follow <memory> and <documents> for its language, folders and conventions, and keep every file new. Use what such a project surely has (its users, learners, base tables, route files) and never write those again: name in "notes" the lines a person adds there. Say in "notes" what you had to assume: every table, column, role, address and helper you named without having seen it.',
    SECURITY_LIST,
    fence('documents', storyBlock(i.story), 8_000),
    fence('documents', [i.summary, ...i.rules.map((r) => `Rule: ${r}`)].join('\n'), 5_000),
    fence('feedback', i.feedback, 6_000),
    i.previous.length ? dataBlock('your last version', asText(i.previous).slice(0, 26_000)) : '',
    given.length ? dataBlock('files of the repository', asText(given)) : '',
    left.length ? `These did not fit here. Read one with read_code_file before you change it: ${left.join(', ').slice(0, 2_000)}` : '',
    fence('documents', i.architecture ?? '', 14_000),
    ...sharedBlocks(i.shared, 4_000),
  ]);
  return askChecked<CodeChange>(chat, CODER, prompt, (reply) => {
    const head = HeadSchema.safeParse(readJson(reply.split('\n').slice(0, firstFile(reply)).join('\n')));
    if (!head.success) return { problems: [`The JSON object at the top is missing or wrong: ${head.error.issues.slice(0, 5).map((x) => `${x.path.join('.') || 'it'}: ${x.message}`).join('; ')}`] };
    const { files, cut } = readFilesOf(reply);
    const value: CodeChange = { ...head.data, files };
    if (cut) return { value, problems: [`The answer stops in the middle of ${cut.slice(0, 120)}. Close every file with === END FILE ===, and write less: only the files this story needs`] };
    return { value, problems: codeProblems(value, i.story, i.repo ? { ...i.repo, read: [...given, ...(i.opened?.() ?? [])] } : null) };
  });
}
