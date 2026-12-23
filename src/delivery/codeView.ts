import type { PublicUser } from '../users/usersRepo.js';
import type { CheckRow, CodeRow } from './codeRepo.js';
import { has, may, type RequestRowLike, type StoryStatus } from './deliveryRules.js';
import type { DocRow } from './deliveryRepo.js';
import { publicPlanText, TestPlanSchema } from './tester.js';

/** The code of the stories and the tests of the result, as each seat may see them. The hidden tests are for QA and above. */

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const linesIn = (s: string): number => (s ? s.split('\n').length : 0);

/** Nobody reviews what they asked for themselves. */
export const mayReview = (user: PublicUser, r: RequestRowLike, c: Pick<CodeRow, 'asked_by'>): boolean => may({ user }, 'approve_code', r) && (user.superAdmin || c.asked_by !== user.id);

/** `story`: how the story stands. `newest`: no later version of its code. */
export function codeView(c: CodeRow, r: RequestRowLike, user: PublicUser, story: StoryStatus | undefined, newest: boolean) {
  const reads = has(user, 'see.codeDiff');
  const storyOpen = story === 'todo' || story === 'doing';
  return {
    ref: c.story_ref, version: c.version, status: c.status, autoRound: c.auto_round, summary: c.summary, verdict: c.verdict, tests: c.findings?.tests ?? null,
    askedBy: c.asked_by_name, decidedBy: c.decided_by, decidedVia: c.decided_via, decidedAt: iso(c.decided_at), note: c.note, pullUrl: reads ? c.pull_url : null, createdAt: c.created_at.toISOString(), checkedAt: iso(c.checked_at),
    // Null says "not for this seat".
    inside: reads
      ? { feedback: c.feedback, notes: c.notes, packages: c.packages, covers: c.covers, findings: c.findings, files: c.files.map((f) => ({ path: f.path, action: f.action, lines: linesIn(f.content) })), readRepository: c.base_commit !== '' }
      : null,
    canDecide: storyOpen && r.stage === 'build' && !r.on_hold && c.status === 'checked' && mayReview(user, r, c),
    canTakeBack: newest && story === 'done' && c.status === 'approved' && !c.pull_url && (r.stage === 'build' || r.stage === 'release') && !r.on_hold && mayReview(user, r, c),
  };
}
export type CodeView = ReturnType<typeof codeView>;

/** Everything of one version: the files, and for QA what each hidden test found. */
export const codeInFull = (c: CodeRow, user: PublicUser) => ({
  ref: c.story_ref, version: c.version, files: c.files, hiddenResults: has(user, 'see.hiddenTests') ? (c.hidden_results ?? []) : null,
});

export const checkView = (c: CheckRow) => ({ id: c.id, kind: c.kind, target: c.target, passed: c.passed, result: c.result, runBy: c.run_by, at: c.created_at.toISOString() });

/** The document's words for this seat. Without the right to the hidden tests, the test plan is its open part. */
export function bodyFor(d: DocRow, user: PublicUser): string {
  if (d.kind !== 'test_plan' || has(user, 'see.hiddenTests')) return d.body;
  const p = TestPlanSchema.safeParse(d.data);
  const title = d.body.split('\n', 1)[0] ?? '';
  const count = p.success ? p.data.tests.length : 0;
  return [title, `> There are ${count} hidden acceptance tests. Only QA, the Head of Technology and Security can read them, so the code cannot be written to fit them.`, p.success ? publicPlanText(p.data) : ''].filter(Boolean).join('\n\n');
}
