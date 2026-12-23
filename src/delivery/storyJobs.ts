import type { Queryable } from '../db/db.js';
import type { CodeHost } from './codeHost.js';
import { askCode, dueCode, isOpenStory, latestCode, listCode, saveCheck, saveCode, type CodeRow } from './codeRepo.js';
import { isPackageList } from './repoRules.js';
import { CODER, pickFiles, writeCode, type CodeFile, type RepoView } from './coder.js';
import { patchRequest, type DocRow, type RequestRow, type StoryRow } from './deliveryRepo.js';
import { MAX_AUTO_ROUNDS } from './deliveryRules.js';
import { FREE, newest, say, type Job, type JobInput, type JobOutput } from './jobTools.js';
import { checkCode, feedbackFrom, TESTER, TestPlanSchema, type Findings, type TestCase, type TestPlan } from './tester.js';

/**
 * The two agents that work on one story while a request is in build: the Coding agent writes, the Testing agent
 * checks. What they find goes round between them a few times; then a person decides. One story at a time.
 */

const storyFor = (i: JobInput, c: CodeRow): StoryRow => {
  const s = i.got.stories.find((x) => x.ref === c.story_ref);
  if (!s) throw new Error(`no story ${c.story_ref}`);
  return s;
};

/** Still wanted: nobody stopped it, and the story is still open. */
async function stillDue(tx: Queryable, c: CodeRow): Promise<boolean> {
  const now = await latestCode(tx, c.request_id, c.story_ref);
  const { rows } = await tx.query<{ status: StoryRow['status'] }>('SELECT status FROM delivery_stories WHERE request_id = $1 AND ref = $2', [c.request_id, c.story_ref]);
  return now?.id === c.id && now.status === c.status && rows[0] !== undefined && isOpenStory(rows[0]);
}

export const approvedArchitecture = (r: RequestRow, docs: readonly DocRow[]): string | null => {
  const d = newest(docs, 'architecture');
  return r.needs_design && d?.status === 'approved' ? d.body : null;
};

/** The hidden tests, as data. Null for a request planned before there were any. */
export const testPlanOf = (docs: readonly DocRow[]): TestPlan | null => {
  const p = TestPlanSchema.safeParse(newest(docs, 'test_plan')?.data);
  return p.success ? p.data : null;
};

const filesFor = (c: CodeRow | null): readonly CodeFile[] => (c && (c.status === 'approved' || c.status === 'checked') ? c.files : []);

// ------------------------------------------------------------------ writing

/** At most this many files are simply given. */
const SMALL = 6;

/** What the agent may read and replace: the repository, with what was already written here for earlier stories on top. */
async function viewFor(i: JobInput, host: CodeHost | undefined, story: StoryRow, built: readonly CodeFile[]): Promise<{ repo: RepoView | null; commit: string }> {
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
  return { commit, repo: { paths: new Set(all), read: [...built, ...read], fresh: i.got.project?.repo === host.repo && !all.some(isPackageList) } };
}

async function code(i: JobInput, c: CodeRow): Promise<JobOutput> {
  const { request: r, got, host } = i;
  const story = storyFor(i, c);
  const all = await listCode(i.db, r.id);
  const lastOf = (ref: string, before = Infinity): CodeRow | null => all.filter((x) => x.story_ref === ref && x.version < before && x.files.length > 0).at(-1) ?? null;
  const built = (story.detail.dependsOn ?? []).flatMap((ref) => filesFor(lastOf(ref)));
  const { repo, commit } = await viewFor(i, host, story, built);
  const asked = await writeCode(i.chat, {
    story, repo, architecture: approvedArchitecture(r, got.docs), summary: r.analysis?.summary ?? r.title, rules: r.analysis?.rules ?? [], feedback: c.feedback,
    previous: lastOf(c.story_ref, c.version)?.files ?? [], shared: got, opened: i.opened,
  });
  const v = asked.value;
  return {
    prompt: asked.prompt, reply: asked.reply, tries: asked.tries,
    apply: async (tx) => {
      await patchRequest(tx, r.id, FREE);
      if (!(await stillDue(tx, c))) return false;
      await saveCode(tx, c.id, { summary: v.summary, notes: v.notes, files: v.files, covers: v.covers, packages: v.packages, base_commit: commit });
      await say(tx, r, CODER, {
        kind: 'code_written', data: { ref: c.story_ref, version: c.version, files: v.files.map((f) => f.path), repository: host?.repo ?? null },
        text: `Wrote the code for ${c.story_ref}, version ${c.version}: ${v.files.length} file${v.files.length > 1 ? 's' : ''}. ${host ? '' : 'No repository is connected, so it has not seen the project’s own code. '}The Testing agent checks it now.`,
      });
    },
  };
}

// ------------------------------------------------------------------ checking

/** A story somebody added by hand has no hidden tests: then its own acceptance criteria are checked. */
export function testsFor(story: StoryRow, plan: TestPlan | null): TestCase[] {
  const own = plan?.tests.filter((t) => t.story === story.ref) ?? [];
  if (own.length) return own;
  return (story.detail.acceptance ?? []).map((text, n) => ({ id: `T${n + 1}`, story: story.ref, requirement: `C${n + 1}`, kind: 'acceptance' as const, title: `Criterion ${n + 1}`, given: 'the story is built', when: 'it is used', then: text }));
}

const resultWords = (f: Findings): string => {
  const bad = f.security.filter((s) => s.severity === 'critical' || s.severity === 'high').length;
  return [f.tests.total ? `${f.tests.met} of ${f.tests.total} checks met` : 'the story has no acceptance criteria, so there was nothing to check it against', f.tests.notMet ? `${f.tests.notMet} not met` : '', f.tests.cannotTell ? `${f.tests.cannotTell} a person must judge` : '', bad ? `${bad} serious security finding${bad > 1 ? 's' : ''}` : ''].filter(Boolean).join(', ');
};

async function check(i: JobInput, c: CodeRow): Promise<JobOutput> {
  const { request: r, got } = i;
  const story = storyFor(i, c);
  const asked = await checkCode(i.chat, { story, tests: testsFor(story, testPlanOf(got.docs)), files: c.files, summary: c.summary, architecture: approvedArchitecture(r, got.docs), shared: got, sawRepository: c.base_commit !== '' });
  const v = asked.value;
  const again = v.verdict === 'fail' && c.auto_round < MAX_AUTO_ROUNDS;
  return {
    prompt: asked.prompt, reply: asked.reply, tries: asked.tries,
    apply: async (tx) => {
      await patchRequest(tx, r.id, FREE);
      if (!(await stillDue(tx, c))) return false;
      await saveCheck(tx, c.id, again ? 'changes_requested' : 'checked', v);
      if (again) await askCode(tx, { requestId: r.id, ref: c.story_ref, feedback: feedbackFrom(v.findings), askedBy: c.asked_by, askedByName: c.asked_by_name, autoRound: c.auto_round + 1 });
      await say(tx, r, TESTER, {
        kind: 'code_checked', data: { ref: c.story_ref, version: c.version, verdict: v.verdict, tests: v.findings.tests },
        text: `Read the code for ${c.story_ref}, version ${c.version}: ${resultWords(v.findings)}. ${again ? `It goes back to the Coding agent (${c.auto_round + 1} of ${MAX_AUTO_ROUNDS}).` : v.verdict === 'fail' ? 'It still is not right: a person decides.' : 'A person reviews it now.'} It was read, not run.`,
      });
    },
  };
}

/** What an agent is due to do on the stories now, if anything. */
export async function storyJob(db: Queryable, r: RequestRow): Promise<Job | null> {
  const c = await dueCode(db, r.id);
  if (!c) return null;
  const s = (await db.query<{ title: string; detail: StoryRow['detail'] }>('SELECT title, detail FROM delivery_stories WHERE request_id = $1 AND ref = $2', [r.id, c.story_ref])).rows[0];
  const about = { title: s?.title ?? c.story_ref, plain: s?.detail.description ?? '' };
  return c.status === 'asked'
    ? { agent: CODER, name: 'code', about, starts: `Writing the code for ${c.story_ref}, version ${c.version}.`, run: (i) => code(i, c) }
    : { agent: TESTER, name: 'check', about, starts: `Checking the code for ${c.story_ref}, version ${c.version}.`, run: (i) => check(i, c) };
}
