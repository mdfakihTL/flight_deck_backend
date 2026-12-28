import type { Queryable } from '../../db/db.js';
import { HOME_NAME, PACK_FOLDER, type CodeHost } from '../codeHost.js';
import { Refused } from '../deliveryRules.js';
import { askCode, dueCode, listCode, saveCode, type CodeRow } from '../codeRepo.js';
import { pickFiles, readBack, selfDiff, writeCode, type CodeFile, type LastVersion, type RepoView } from '../coder.js';
import { patchRequest, updateStory, type DocRow, type RequestRow, type StoryRow } from '../deliveryRepo.js';
import { packText, scanChange, scanText, scanWords, seriousOf, writeContextPack, writeSchematic } from '../devops.js';
import { ask, branchName, enter, fixesOf, isDone, withDone } from '../moves.js';
import { addNote, insertProject, madeProjects, markMade, type ProjectRow } from '../projectRepo.js';
import { CODE_HOME, homePicked, homeQuestion, projectNamed, samePicked, toProjectName } from '../projects.js';
import { isPackageList, isTestFile } from '../repoRules.js';
import { reachable } from '../repository.js';
import { lockProjects, projectCalled, sharedProject, waitsFor } from '../sameProject.js';
import { agentSays, FREE, plural } from '../say.js';
import { BLIND, codeText } from '../tester.js';
import { bullets } from '../words.js';
import { makeDoc, newest, type Apply, type Job, type JobInput } from './job.js';

/** From an approved spec to a pull request: the project's home, the branch with its spec pack, the code, the scan. */

const live = (stories: readonly StoryRow[]): StoryRow[] => stories.filter((s) => s.status !== 'removed');
const specOf = (docs: readonly DocRow[]): string => newest(docs, 'spec')?.body ?? '';

// ------------------------------------------------------------------ branch: where the code lives

/** It is about a project another request started: the same repository, and nobody is asked again. */
const joins = (project: ProjectRow, by: string | null): Apply => async (tx, now) => {
  await patchRequest(tx, now.id, { ...FREE, project_id: project.id });
  await addNote(tx, project.id, now.id, 'chosen', `${now.id} is about this project too.`);
  await agentSays(tx, now, 'devops', 'NOTE', `This is part of the project “${project.name}”${by ? `, like ${by}` : ''}. Its code goes into the same repository.`, { kind: 'same_project', to: 'people' });
};

/** A new project: a person says where its code lives, and then its private repository is made there. */
async function home(i: JobInput): Promise<Apply> {
  const { request: r, got, project } = i;
  const research = r.facts.research;
  if (project === null && research && !research.new_project) {
    const known = projectNamed(research, await madeProjects(i.db));
    return async (tx, now) => patchRequest(tx, now.id, { ...FREE, ...(known ? { project_id: known.id } : {}), facts: withDone(now, 'home') });
  }
  if (project === null && research?.new_project) {
    const name = toProjectName(research.new_project_name, r.title);
    const answer = got.questions.filter((q) => q.decision === CODE_HOME && q.answered_at !== null).at(-1);
    const picked = homePicked(answer?.answer?.selected[0]);
    const same = samePicked(answer?.answer?.selected[0]);
    return async (tx, now) => {
      // Another request about it may be at the same point: what counts is how things are now.
      await lockProjects(tx);
      const { sure, maybe } = await sharedProject(tx, now);
      if (sure) return joins(sure.project, sure.by)(tx, now);
      const there = same ? await projectCalled(tx, same) : null;
      if (there) return joins(there, there.first_request)(tx, now);
      if (!picked) return (await waitsFor(tx, now, 'home')) ? patchRequest(tx, now.id, FREE) : ask(tx, now, homeQuestion(name, reachable(i.homes), maybe));
      const by = answer?.answered_by ?? 'the tech lead';
      const p = await insertProject(tx, { name, about: now.analysis?.summary ?? research.problem, home: picked, requestId: now.id, chosenBy: by });
      await addNote(tx, p.id, now.id, 'chosen', `${by} chose ${HOME_NAME[picked]} for its code.`);
      await patchRequest(tx, now.id, { ...FREE, project_id: p.id });
    };
  }
  const account = project && !project.repo ? i.homes[project.home] : undefined;
  if (!project || !account) return async (tx, now) => patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'home') });
  const made = await account.make({ name: project.name, about: project.about || project.name, mark: `FlightDeck ${project.first_request ?? r.id} ${project.tag}` });
  return async (tx, now) => {
    if (!(await markMade(tx, project.id, made, 'the AWS DevOps agent'))) return void (await patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'home') }));
    await addNote(tx, project.id, now.id, 'made', `The private repository ${made.repo} was made on ${HOME_NAME[project.home]}. Work starts from ${made.baseBranch}.`);
    await patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'home') });
    await agentSays(tx, now, 'devops', 'DONE', `Made the private repository for “${project.name}” on ${HOME_NAME[project.home]}: ${made.url}`, { kind: 'repository_made', tellJira: true, feed: { tone: 'agent', text: `A private repository for “${project.name}” is ready.` } });
  };
}

const TELLING = /(^|\/)(readme(\.md)?|package\.json|composer\.json|requirements\.txt|pyproject\.toml|pubspec\.yaml|tsconfig\.json|routes?\/[^/]+|app\.(ts|js|py|php)|main\.(ts|js|py|dart)|index\.(ts|js|php)|schema\.[a-z]+)$/i;
const MAX_TELLING = 10;

/** The Context Agent reads the repository again when it changed since the last time, and keeps one page about it. */
async function schematic(i: JobInput): Promise<Apply> {
  const { host } = i;
  const skip: Apply = async (tx, now) => patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'schematic') });
  if (!host) return skip;
  const { commit, paths } = await host.tree();
  const known = (await i.db.query<{ commit: string }>('SELECT commit FROM repo_context WHERE repo = $1', [host.repo])).rows[0];
  if (known?.commit === commit || paths.length < 3) return skip;
  const read: CodeFile[] = [];
  for (const path of paths.filter((p) => TELLING.test(p)).sort((a, b) => a.split('/').length - b.split('/').length).slice(0, MAX_TELLING)) {
    const content = await host.read(path, commit);
    if (content !== null) read.push({ action: 'change', path, content });
  }
  const { value: page } = await writeSchematic(i.chat, host.repo, paths, read);
  return async (tx, now) => {
    await tx.query('INSERT INTO repo_context (repo, commit, body) VALUES ($1, $2, $3) ON CONFLICT (repo) DO UPDATE SET commit = EXCLUDED.commit, body = EXCLUDED.body, created_at = now()', [host.repo, commit, page]);
    await patchRequest(tx, now.id, { ...FREE, facts: withDone(now, 'schematic') });
    await agentSays(tx, now, 'context-agent', 'DONE', `Read ${host.repo} at ${commit.slice(0, 10)} and wrote a fresh repo-context.md for the agents.`, { kind: 'schematic' });
  };
}

const schematicOf = async (db: Queryable, host: CodeHost | undefined): Promise<string> =>
  host ? ((await db.query<{ body: string }>('SELECT body FROM repo_context WHERE repo = $1', [host.repo])).rows[0]?.body ?? '') : '';

/** The files of the spec pack, for whoever builds. The hidden tests are never in it. */
function packFiles(id: string, docs: readonly DocRow[], stories: readonly StoryRow[], context: string): CodeFile[] {
  const file = (name: string, content: string): CodeFile => ({ action: 'new', path: `${PACK_FOLDER}${id}/${name}`, content: `${content.trim()}\n` });
  const doc = (kind: DocRow['kind'], name: string): CodeFile[] => {
    const d = newest(docs, kind);
    return d ? [file(name, d.body)] : [];
  };
  return [
    ...doc('brd', 'prd.md'), ...doc('spec', 'spec.md'), ...doc('acceptance', 'acceptance.md'), ...doc('test_plan', 'test-plan.md'), file('context.md', context),
    file('unit-tests.md', stories.map((s) => `## ${s.ref}: ${s.title}\n\n${bullets(s.detail.tests ?? [])}`).join('\n\n')),
    file('VERSION', `${id} brd ${newest(docs, 'brd')?.version ?? '-'} spec ${newest(docs, 'spec')?.version ?? '-'}`),
  ];
}

const FENCE = 'No new tables, columns, repositories or projects.';

async function branch(i: JobInput): Promise<Apply> {
  const { request: r, got, host } = i;
  const stories = live(got.stories);
  const { value: pack } = await writeContextPack(i.chat, { stories, spec: specOf(got.docs), schematic: await schematicOf(i.db, host), hasRepo: host !== undefined, got });
  const at = host ? await host.tree() : null;
  const crossed = r.analysis?.fence.why && (r.analysis.fence.new_table || r.analysis.fence.new_column || r.analysis.fence.new_project) ? `Approved at H2: ${r.analysis.fence.why}` : FENCE;
  const context = packText(pack, { id: r.id, repo: host?.repo ?? null, commit: at?.commit ?? '', fence: crossed });
  const files = packFiles(r.id, got.docs, stories, context);
  const name = branchName(r);
  // Work of people that is on the branch already stays as it is: the pack is then only here, with the request.
  const theirs = host && at ? await host.commit({ branch: name, from: at.commit, message: `chore(${r.id}): spec pack`, files: files.filter((f) => !at.taken.includes(f.path)) }).then(() => false, (e: unknown) => {
    if (e instanceof Refused) return true;
    throw e;
  }) : false;
  return async (tx, now) => {
    await makeDoc(tx, now, 'context_pack', 'devops', context, pack.edit.length ? `Edit: ${pack.edit.map((e) => e.file).join(', ')}` : 'What this change touches, from project memory and the spec.');
    await makeDoc(tx, now, 'branch', 'devops', [`# ${name}`, host ? `In ${host.repo}, from ${at?.commit.slice(0, 10) ?? ''}.` : 'No repository is connected for this project, so the branch is only a name: the spec pack stays here, with the request.', '## Spec pack', bullets(files.map((f) => `\`${f.path}\``)), '> The hidden acceptance tests are not in it.'].join('\n\n'), `${name}, with the spec pack${host ? '' : ' (no repository connected)'}`);
    await agentSays(tx, now, 'devops', 'DONE', host ? (theirs ? `The branch ${name} in ${host.repo} holds people’s work already, so nothing was written there. The spec pack is here, with the request. Choose “I’ll build it” to go on with that work.` : `Made the branch ${name} in ${host.repo}, with the spec pack and context.md inside.`) : `Prepared the spec pack and context.md. No repository is connected for this project, so ${name} exists here only by name.`, { kind: 'branch_ready', tellJira: true, feed: { tone: 'agent', text: `${now.id} is ready to build.` } });
    await enter(tx, now, 'h3', { branch: name, facts: { ...now.facts, pack } });
  };
}

const BRANCH_JOBS: readonly Job[] = [
  { name: 'home', agent: 'devops', starts: 'Finding out where the code of this project lives.', plain: true, run: home },
  { name: 'schematic', agent: 'context-agent', starts: 'Checking whether the repository changed since it was last read.', plain: true, run: schematic },
  { name: 'branch', agent: 'devops', starts: 'Preparing the branch, the spec pack and context.md.', run: branch },
];
export const branchJob = (r: RequestRow): Job | null => BRANCH_JOBS.find((j) => !isDone(r, j.name)) ?? null;

// ------------------------------------------------------------------ h3: the readback

/** Several sentences as one, without a full stop in the middle. */
const inARow = (items: readonly string[]): string => items.map((x) => x.replace(/[.;\s]+$/, '')).join('; ');

async function readback(i: JobInput): Promise<Apply> {
  const { request: r, got } = i;
  const { value: b } = await readBack(i.chat, { stories: live(got.stories), spec: specOf(got.docs), pack: newest(got.docs, 'context_pack')?.body ?? '', fixes: fixesOf(r).map((f) => `${f.ref}: ${f.text}`).join('\n'), shared: got });
  return async (tx, now) => {
    if (now.readback !== 'asked') return false;
    await patchRequest(tx, now.id, { ...FREE, readback: 'ready' });
    const text = `I will: ${inARow(b.will_do)}. I won’t: ${inARow(b.will_not_do)}.${b.unsure.length ? ` I assume: ${inARow(b.unsure)}.` : ''} Type /confirm to start.`;
    await agentSays(tx, now, 'coding', 'READBACK', text, {
      to: now.builder ?? 'developer', kind: 'readback', tellJira: true,
      tech: `type: READBACK\ncase: ${r.id}\nbranch: ${now.branch ?? ''}\nwill_do:\n${b.will_do.map((x) => `  - ${x}`).join('\n')}\nwill_not_do:\n${b.will_not_do.map((x) => `  - ${x}`).join('\n')}\nfiles:\n${b.files.map((x) => `  - ${x}`).join('\n')}\nunsure:\n${b.unsure.map((x) => `  - ${x}`).join('\n')}`,
    });
  };
}
export const READBACK: Job = { name: 'readback', agent: 'coding', starts: 'Reading the spec pack and working out what it will change.', run: readback };

// ------------------------------------------------------------------ build: story by story

/** At most this many files are simply given. */
const SMALL = 6;

/** What is not in the repository yet: of each story, the versions after the newest one that was merged. Oldest first, as listCode gives them. */
const sinceMerge = (all: readonly CodeRow[]): CodeRow[] => all.filter((c, n) => !all.slice(n).some((x) => x.story_ref === c.story_ref && x.status === 'approved'));

/** The newest code of a story that still counts. What was merged is in the repository. */
const standing = (all: readonly CodeRow[], ref: string): CodeRow | undefined => sinceMerge(all).filter((c) => c.story_ref === ref && c.files.length > 0 && c.status !== 'stopped').at(-1);

/** The code as it stands: the newest of each story, and of a file two of them wrote, the one written last. */
export function builtFiles(all: readonly CodeRow[], stories: readonly StoryRow[]): CodeFile[] {
  const newestOf = new Set(live(stories).map((s) => standing(all, s.ref)?.id));
  const files = new Map<string, CodeFile>();
  for (const c of all.filter((x) => newestOf.has(x.id))) {
    for (const f of c.files) files.set(f.path, files.get(f.path)?.action === 'new' ? { ...f, action: 'new' } : f);
  }
  return [...files.values()];
}

/** New files of an earlier version that nobody has any more: they leave the branch too. A file of the project never does. */
const droppedFiles = (all: readonly CodeRow[], files: readonly CodeFile[]): string[] =>
  [...new Set(sinceMerge(all).flatMap((c) => c.files.filter((f) => f.action === 'new').map((f) => f.path)))].filter((p) => !files.some((f) => f.path === p));

/** The rounds of a story that are merged, oldest first. */
const mergedRounds = (all: readonly CodeRow[], ref: string): CodeRow[] => all.filter((c) => c.story_ref === ref && c.status === 'approved' && c.files.length > 0);
/** Which test stands for which criterion, by the newest merged round that says so. */
const mergedCovers = (rounds: readonly CodeRow[]): LastVersion['covers'] =>
  rounds.reduce<LastVersion['covers']>((covers, c) => [...covers.filter((x) => !c.covers.some((n) => n.criterion === x.criterion)), ...c.covers], []);

/** The tests those rounds wrote, as they are now: with what this round did to them on top. */
async function mergedTests(i: JobInput, rounds: readonly CodeRow[], built: readonly CodeFile[], commit: string): Promise<CodeFile[]> {
  const paths = [...new Set(rounds.flatMap((c) => c.files.map((f) => f.path)))].filter(isTestFile);
  const found = await Promise.all(paths.map(async (path): Promise<CodeFile[]> => {
    const content = built.find((f) => f.path === path)?.content ?? (await i.host?.read(path, commit)) ?? null;
    return content === null ? [] : [{ action: 'change', path, content }];
  }));
  return found.flat();
}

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

/** What the agent may read and replace: the repository, with what was already written for earlier stories on top. */
async function viewFor(i: JobInput, story: StoryRow, built: readonly CodeFile[]): Promise<{ repo: RepoView | null; commit: string }> {
  const { host } = i;
  if (!host) return { repo: built.length ? { paths: new Set(built.map((f) => f.path)), read: built } : null, commit: '' };
  const { commit, paths, taken } = await host.tree();
  // A small repository is read whole; in a bigger one the agent says what it wants to see first.
  const wanted = paths.length <= SMALL ? paths : (await pickFiles(i.chat, story, paths, i.got)).value;
  const read: CodeFile[] = [];
  for (const path of wanted) {
    const content = built.some((f) => f.path === path) ? null : await host.read(path, commit);
    if (content !== null) read.push({ action: 'change', path, content });
  }
  const all = [...taken, ...built.map((f) => f.path)];
  return { commit, repo: { paths: new Set(all), read: [...built, ...read], fresh: i.project?.repo === host.repo && !all.some(isPackageList) } };
}

async function code(i: JobInput, c: CodeRow): Promise<Apply> {
  const { request: r, got } = i;
  const story = got.stories.find((s) => s.ref === c.story_ref);
  if (!story) throw new Error(`no story ${c.story_ref}`);
  const all = await listCode(i.db, r.id);
  const built = builtFiles(all, got.stories);
  i.lay(built);
  const { repo, commit } = await viewFor(i, story, built);
  const { value: v } = await writeCode(i.chat, {
    story, repo, architecture: specOf(got.docs) || null, summary: r.analysis?.summary ?? r.title, rules: r.analysis?.rules ?? [], feedback: c.feedback,
    last: lastVersion(all, c, built), merged: c.feedback ? await mergedTests(i, mergedRounds(all, c.story_ref), built, commit) : [], shared: got, opened: i.opened,
  });
  return async (tx, now) => {
    const { rows } = await tx.query<{ status: string }>('SELECT status FROM delivery_code WHERE id = $1', [c.id]);
    await patchRequest(tx, now.id, FREE);
    if (rows[0]?.status !== 'asked') return false;
    await saveCode(tx, c.id, { summary: v.summary, notes: v.notes, files: v.files, covers: v.covers, packages: v.packages, base_commit: commit });
    await updateStory(tx, now.id, story.ref, { status: 'doing' });
    await agentSays(tx, now, 'coding', 'WORKING', `${story.ref} is written: ${plural(v.files.length, 'file')} with unit tests. ${v.summary}`, { kind: 'code_written', data: { ref: story.ref, version: c.version }, tellJira: true });
  };
}

const lineCount = (files: readonly CodeFile[]): number => files.reduce((n, f) => n + f.content.split('\n').length, 0);

export function pullBody(r: RequestRow, stories: readonly StoryRow[], codes: readonly CodeRow[], own: boolean): string {
  const last = live(stories).flatMap((s) => codes.filter((c) => c.story_ref === s.ref && c.files.length > 0).at(-1) ?? []);
  return [
    `**${r.id}: ${r.title}**`, r.analysis?.summary ?? '',
    ...last.map((c) => [`### ${c.story_ref}: ${stories.find((s) => s.ref === c.story_ref)?.title ?? ''}`, c.summary, c.packages.length ? `New packages: ${c.packages.map((p) => `\`${p.name}\` (${p.why})`).join(', ')}` : '', c.notes.length ? bullets(c.notes) : ''].filter(Boolean).join('\n\n')),
    r.build_way === 'B' ? 'Written by FlightDeck’s Coding agent. **Nothing here has been run yet.**' : 'Built by hand; opened by FlightDeck.',
    own ? 'It is merged when a reviewer approves it in FlightDeck (gate H4).' : 'A draft: review it at gate H4 in FlightDeck, and merge it here once this repository’s own checks pass.',
  ].filter(Boolean).join('\n\n');
}

/** Everything is written, or pushed by hand: read it once more, look for security problems, and open the pull request. */
async function publish(i: JobInput): Promise<Apply> {
  const { request: r, got, host } = i;
  // Built by hand, or the branch moved after the review: then what is on the branch is what counts.
  const byHand = r.build_way === 'A' || r.facts.reread === true;
  const codes = await listCode(i.db, r.id);
  const pushed = byHand && host && r.branch ? await host.changes(r.branch) : null;
  const unread = pushed?.unread ?? [];
  if (byHand && host && !pushed?.files.length && unread.length === 0) {
    return async (tx, now) => {
      await patchRequest(tx, now.id, { ...FREE, facts: { ...now.facts, done: [] } });
      await agentSays(tx, now, 'devops', 'UNABLE', `There is nothing new on ${now.branch ?? 'the branch'} in ${host.repo} yet. Push your work there, then say it is pushed again.`, { to: now.builder ?? 'developer', kind: 'nothing_pushed', tellJira: true });
    };
  }
  const files = byHand ? (pushed?.files ?? []) : builtFiles(codes, got.stories);
  const pack = newest(got.docs, 'context_pack')?.body ?? '';
  const scan = files.length || unread.length ? await scanChange(i.chat, files, unread) : null;
  const self = !byHand && files.length ? (await selfDiff(i.chat, files, pack)).value : null;
  const own = host !== undefined && i.project?.repo === host.repo;
  let url: string | null = null;
  let head: string | undefined;
  if (host && r.branch) {
    const at = await host.tree();
    // The spec pack was for the builder: it never goes into the project.
    const remove = [...packFiles(r.id, got.docs, live(got.stories), pack).map((f) => f.path), ...(byHand ? [] : droppedFiles(codes, files))];
    head = await host.commit({ ...(pushed ? { onto: pushed.head } : {}), branch: r.branch, from: at.commit, message: `${r.kind === 'bug' || r.rework_count ? 'fix' : 'feat'}(${r.id}): ${r.title}`.slice(0, 200), files: byHand ? [] : files, remove });
    url = await host.openPull({ branch: r.branch, title: `${r.id}: ${r.title}`, body: pullBody(r, got.stories, codes, own), draft: !own });
  }
  return async (tx, now) => {
    if (byHand) {
      for (const s of live(got.stories)) {
        await askCode(tx, { requestId: now.id, ref: s.ref, feedback: '', askedBy: null, askedByName: now.builder ?? 'a developer', autoRound: 0 });
        const row = (await listCode(tx, now.id)).filter((c) => c.story_ref === s.ref).at(-1);
        if (row) await saveCode(tx, row.id, { summary: r.build_way === 'A' ? 'Built by hand.' : 'As it is on the branch now.', notes: [], files, covers: [], packages: [], base_commit: host ? 'branch' : '' });
      }
    }
    const lines = `${plural(files.length, 'file')}, ${lineCount(files)} lines`;
    const blind = !host && !byHand;
    await makeDoc(tx, now, 'code_diff', byHand ? (now.builder ?? 'developer') : 'coding', files.length ? [`${lines} on ${now.branch ?? ''}${url ? `\n${url}` : ''}`, ...(blind ? [`NOTE: ${BLIND}`] : []), ...(unread.length ? [`NOT SHOWN, look at them in the repository: ${unread.map((u) => u.path).join(', ')}`] : []), codeText(files, 200_000)].join('\n\n') : 'Built by hand. No repository is connected, so FlightDeck has not seen the code.', files.length ? `${blind ? 'Written without seeing the project’s code. ' : ''}${lines}: ${files.map((f) => f.path).join(', ')}` : 'Built by hand; FlightDeck has not seen the code.', { meta: { url, files: files.length } });
    if (!byHand) {
      const notes = codes.filter((c) => c.files.length > 0).flatMap((c) => [`## ${c.story_ref}, version ${c.version}`, c.summary, ...(c.feedback ? [`Asked to fix:\n${c.feedback}`] : []), ...(c.notes.length ? [`What it noted:\n${bullets(c.notes)}`] : []), `Unit tests:\n${bullets(c.covers.map((x) => `Criterion ${x.criterion}: ${x.test}`))}`]);
      await makeDoc(tx, now, 'agent_prompts', 'coding', ['# How the Coding agent worked', ...(self ? [`**For the reviewer:** ${self.summary}`, ...(self.odd.length ? ['Does not follow the project’s ways:', bullets(self.odd.map((o) => `\`${o.file}\`: ${o.what}`))] : [])] : []), ...notes].join('\n\n'), self?.summary ?? 'Its plan, notes and tests for this build.');
    }
    await makeDoc(tx, now, 'scan_summary', 'devops', scan ? scanText(scan, now.title) : 'There was no code to read.', scan ? scanWords(scan) : 'There was no code to read.');
    await agentSays(tx, now, byHand ? 'devops' : 'coding', 'DONE', `${byHand ? `Read what ${host ? 'was pushed' : 'was built'}` : 'The build is done'}: ${lines}.${url ? ` The pull request is open: ${url}` : host ? '' : ' No repository is connected, so the files stay in FlightDeck, and they were written without seeing the project’s code.'}`, { kind: 'built', tellJira: true, data: { url }, feed: { tone: 'agent', text: `${now.id} is built and waits for a review.` } });
    if (scan) await agentSays(tx, now, 'devops', 'NOTE', scanWords(scan), { kind: 'scanned' });
    const { reread: _, ...facts } = now.facts;
    await enter(tx, now, 'h4', { pull_url: url, facts: { ...facts, unread: unread.map((u) => u.path), serious: scan ? seriousOf(scan) : [], ...(head ? { head } : {}) } });
  };
}

export async function buildJob(db: Queryable, r: RequestRow): Promise<Job | null> {
  const c = r.build_way === 'B' ? await dueCode(db, r.id) : null;
  if (c) {
    const s = (await db.query<{ title: string; detail: StoryRow['detail'] }>('SELECT title, detail FROM delivery_stories WHERE request_id = $1 AND ref = $2', [r.id, c.story_ref])).rows[0];
    return { name: `code ${c.story_ref} v${c.version}`, agent: 'coding', starts: `Writing ${c.story_ref}: ${s?.title ?? ''}${c.feedback ? ' again, with what has to be fixed' : ''}.`, about: { title: s?.title ?? r.title, plain: s?.detail.description ?? '' }, run: (i) => code(i, c) };
  }
  // By hand: only once the developer says it is pushed.
  if (r.build_way === 'A' && !r.facts.reread && !isDone(r, 'pushed')) return null;
  return { name: 'publish', agent: r.build_way === 'A' || r.facts.reread ? 'devops' : 'coding', starts: 'Checking the change and opening the pull request.', plain: true, run: publish };
}

