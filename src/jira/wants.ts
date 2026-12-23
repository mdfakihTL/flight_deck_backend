import type { DocRow, QuestionRow, RequestRow, StoryRow } from '../delivery/deliveryRepo.js';
import { isOver } from '../delivery/deliveryRules.js';
import { toDocx } from '../delivery/docx.js';
import type { Category } from './jiraClient.js';
import type { LinkRole, LinkRow } from './jiraRepo.js';
import { clarifyText, designQuestionsText, documentText, releaseText, storyText } from './texts.js';

/** What Jira should show for a request: one item for every question round, each approval and every story. Pure: nothing is read or sent here. */

export interface OutFile {
  name: string;
  type: string;
  bytes: () => Uint8Array;
}

export interface Want {
  role: LinkRole;
  ref: string;
  summary: string;
  text: string;
  /** Goes up when the text must be written again. */
  version: number;
  status: Category;
  /** Ended with its request, not finished: it goes to Cancelled. `status` is for a board that has no such status. */
  cancelled: boolean;
  /** Statuses a person may leave it in without it being put back. */
  fine: readonly Category[];
  files: readonly OutFile[];
  as: 'task' | 'story';
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const OPEN: readonly Category[] = ['new', 'indeterminate'];
const STATUS = { todo: 'new', doing: 'indeterminate', done: 'done' } as const satisfies Record<Exclude<StoryRow['status'], 'removed'>, Category>;

export const labelOf = (id: string, role: LinkRole, ref: string): string => ['fd', id.toLowerCase(), role === 'root' ? '' : role.replace('_', '-'), ref.toLowerCase()].filter(Boolean).join('-');

const newest = (docs: readonly DocRow[], kind: DocRow['kind']): DocRow | undefined => docs.filter((d) => d.kind === kind).sort((a, b) => b.version - a.version)[0];

function roundWants(r: RequestRow, questions: readonly QuestionRow[], links: readonly LinkRow[], url: string | null): Want[] {
  const rounds = new Map<string, QuestionRow[]>();
  for (const q of questions) rounds.set(`${q.stage}:${q.round}`, [...(rounds.get(`${q.stage}:${q.round}`) ?? []), q]);
  return [...rounds.values()].flatMap((qs) => {
    const first = qs[0];
    if (!first) return [];
    const role = first.stage === 'clarify' ? 'questions' : 'design_questions';
    const ref = String(first.round);
    const dropped = qs.some((q) => q.dropped);
    const unanswered = !dropped && qs.some((q) => q.answered_at === null);
    const open = unanswered && !isOver(r.stage);
    // A round answered before Jira ever heard of it needs no item of its own: the answers are in the BRD or the architecture.
    if (!open && !links.some((l) => l.role === role && l.ref === ref)) return [];
    const summary = role === 'questions' ? `${r.id}: Answer POA’s questions${first.round > 1 ? ` (round ${ref})` : ''}` : first.kind === 'readback' ? `${r.id}: Confirm the design decisions` : `${r.id}: Design questions, ${first.round_title || `round ${ref}`}`;
    const asked = role === 'questions' ? clarifyText(qs, url) : designQuestionsText(qs, r, url);
    const text = dropped ? `**No answer is needed any more:** what was asked changed, or the request went back a step, after these questions were written.\n\n${asked}` : asked;
    return [{ role, ref, summary, text, version: dropped ? 2 : 1, status: open ? 'new' : 'done', cancelled: unanswered && r.stage === 'cancelled', fine: open ? OPEN : ['done'], files: [], as: 'task' } as Want];
  });
}

function docWant(r: RequestRow, docs: readonly DocRow[], kind: 'brd' | 'architecture', links: readonly LinkRow[], url: string | null): Want[] {
  const doc = newest(docs, kind);
  if (!doc) return [];
  const isBrd = kind === 'brd';
  const mockup = isBrd ? docs.find((d) => d.kind === 'mockup' && Number(d.meta.brdVersion) === doc.version) : undefined;
  const name = `${r.id} ${isBrd ? 'BRD' : 'Architecture'} v${doc.version}`;
  // Set aside when an approval before it was taken back. The next version takes its place, unless no design is needed any more.
  const aside = doc.status === 'superseded';
  if (aside && !links.some((l) => l.role === (isBrd ? 'brd' : 'design'))) return [];
  const settled = doc.status === 'approved' || isOver(r.stage) || (aside && r.needs_design === false);
  return [
    {
      role: isBrd ? 'brd' : 'design', ref: '', version: doc.version, as: 'task',
      summary: `${r.id}: Approve the ${isBrd ? 'BRD' : 'architecture'} (version ${doc.version})`,
      text: documentText(doc, url, mockup !== undefined),
      status: settled ? 'done' : aside || doc.status === 'changes_requested' ? 'indeterminate' : 'new',
      cancelled: settled && (aside || (r.stage === 'cancelled' && doc.status !== 'approved')),
      fine: settled ? ['done'] : aside ? ['indeterminate'] : OPEN,
      files: [
        { name: `${name}.docx`, type: DOCX, bytes: () => toDocx(doc.body) },
        ...(isBrd ? [] : [{ name: `${name}.md`, type: 'text/markdown', bytes: () => utf8(doc.body) }]),
        ...(mockup ? [{ name: `${r.id} Mockup v${mockup.version}.html`, type: 'text/html', bytes: () => utf8(mockup.body) }] : []),
      ],
    },
  ];
}

/** The item QA accepts the result on. It appears when every story is done, and waits there while stories are back in build. */
function releaseWant(r: RequestRow, docs: readonly DocRow[], links: readonly LinkRow[], url: string | null): Want[] {
  const open = r.stage === 'release';
  if (!open && !links.some((l) => l.role === 'release')) return [];
  const plan = newest(docs, 'release_plan');
  const settled = isOver(r.stage);
  return [
    {
      role: 'release', ref: '', as: 'task', version: plan?.version ?? 1, summary: `${r.id}: Accept the result and release it`,
      text: releaseText(plan ?? null, newest(docs, 'test_plan') ?? null, url),
      status: settled ? 'done' : open ? 'new' : 'indeterminate', cancelled: r.stage === 'cancelled', fine: settled ? ['done'] : OPEN,
      files: plan ? [{ name: `${r.id} Release plan v${plan.version}.docx`, type: DOCX, bytes: () => toDocx(plan.body) }] : [],
    },
  ];
}

/**
 * Stories may move from build on. Until then, while the tests and the release are planned, they are not in Jira yet,
 * and a request cancelled by then does not bring them there. One that is out (a person removed it, or the approval it
 * came from was taken back) ends in Cancelled, or stays where it is on a board without that status: it is not done.
 */
const storyWants = (r: RequestRow, stories: readonly StoryRow[], links: readonly LinkRow[], url: string | null): Want[] =>
  stories
    .filter((s) => s.status === 'removed' || (r.stage !== 'test_plan' && r.stage !== 'release_plan'))
    .map((s) => ({ s, link: links.find((l) => l.role === 'story' && l.ref === s.ref) }))
    .filter(({ s, link }) => (r.stage !== 'cancelled' && s.status !== 'removed') || link !== undefined)
    // A story's text is written once: after that people may edit it in Jira. Its status always follows.
    .map(({ s, link }) => {
      const status: Category = s.status === 'removed' ? (link?.category ?? 'new') : STATUS[s.status];
      return { role: 'story', ref: s.ref, summary: s.origin === 'jira' ? s.title : `${s.ref}: ${s.title}`, text: storyText(s, r.analysis, url), version: 1, status, cancelled: s.status === 'removed' || (r.stage === 'cancelled' && s.status !== 'done'), fine: [status], files: [], as: 'story' };
    });

/** Every item below the request's own, as Jira should show it now. */
export const allWants = (r: RequestRow, has: { questions: readonly QuestionRow[]; docs: readonly DocRow[]; stories: readonly StoryRow[]; links: readonly LinkRow[] }, url: string | null): Want[] => [
  ...roundWants(r, has.questions, has.links, url),
  ...docWant(r, has.docs, 'brd', has.links, url),
  ...docWant(r, has.docs, 'architecture', has.links, url),
  ...storyWants(r, has.stories, has.links, url),
  ...releaseWant(r, has.docs, has.links, url),
];
