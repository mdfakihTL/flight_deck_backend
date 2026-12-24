import type { DocRow, EventRow, QuestionRow, RequestRow, StoryRow } from '../delivery/deliveryRepo.js';
import { AGENT_NAME, gateStage, isOver, type DocKind, type GateId } from '../delivery/deliveryRules.js';
import { toDocx } from '../delivery/docx.js';
import { IS_LIVE } from '../delivery/jobs/finish.js';
import { GATE_IDS, gateVersion, isEarlier, isOpenGate, isPast, openVersion, questionRef, storiesOut } from './gates.js';
import type { Category } from './jiraClient.js';
import type { LinkRole, LinkRow } from './jiraRepo.js';
import { gateText, gateTitle, questionText, storyText } from './texts.js';

/** What Jira should show for a request: one item for every gate people came to, each question of an agent and every story. Pure: nothing is read or sent here. */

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

/** Jira's clock and ours may differ by this much. */
const CLOCKS_DIFFER_MINUTES = 5;
const MINUTE = 60_000;
/**
 * A label alone does not prove that an item is a request's own: with a new database the numbers start again, and Jira
 * still has the items of the earlier request with that number. What was there before the request was is never its own.
 */
export const isOlder = (r: Pick<RequestRow, 'created_at'>, itemCreated: string): boolean => Date.parse(itemCreated) < r.created_at.getTime() - CLOCKS_DIFFER_MINUTES * MINUTE;
/** The same for a search in Jira, in minutes back from now: a date there would be in the time zone of the token's account. */
export const madeSince = (r: Pick<RequestRow, 'created_at'>, now: number): string => `created >= "-${Math.ceil((now - r.created_at.getTime()) / MINUTE) + CLOCKS_DIFFER_MINUTES}m"`;

const newest = (docs: readonly DocRow[], kind: DocKind): DocRow | undefined => docs.filter((d) => d.kind === kind && d.status !== 'superseded').sort((a, b) => b.version - a.version)[0];

/**
 * What may leave FlightDeck as a file, and its name in Jira. The hidden tests, the code and the Coding agent's own
 * notes are not here, so they can never be attached.
 */
export const FILE_NAMES = {
  tdrf_item: 'Write-up', brd: 'BRD', spec: 'Tech spec', acceptance: 'Acceptance criteria', test_plan: 'Test plan', mockup: 'Mockup', scan_summary: 'Scan summary', test_report: 'Test evidence', uat_guide: 'How to check it',
  release_notes: 'Release notes', rollback_point: 'Rollback point',
} as const satisfies Partial<Record<DocKind, string>>;
type FileKind = keyof typeof FILE_NAMES;
const FILES_AT: Readonly<Partial<Record<GateId, readonly FileKind[]>>> = {
  H1: ['tdrf_item'], H2: ['brd', 'spec', 'acceptance', 'test_plan', 'mockup'], H4: ['scan_summary'], H5: ['test_report', 'uat_guide'], H6: ['test_report'],
};

const filesOf = (r: RequestRow, docs: readonly DocRow[], kinds: readonly FileKind[]): OutFile[] =>
  kinds.flatMap((kind) => {
    const d = newest(docs, kind);
    if (!d) return [];
    const html = d.format === 'html';
    return [{ name: `${r.id} ${FILE_NAMES[kind]} v${d.version}.${html ? 'html' : 'docx'}`, type: html ? 'text/html' : DOCX, bytes: () => (html ? utf8(d.body) : toDocx(d.body)) }];
  });

const has = (links: readonly LinkRow[], role: LinkRole, ref: string): boolean => links.some((l) => l.role === role && l.ref === ref);

/** A gate has an item from the first time it waits for people. Sent back a step it is in progress; it opens again when the work comes back. */
function gateWants(r: RequestRow, docs: readonly DocRow[], events: readonly EventRow[], links: readonly LinkRow[], url: string | null): Want[] {
  return GATE_IDS.filter((g) => isOpenGate(r, g) || has(links, 'gate', g)).map((g) => {
    const open = isOpenGate(r, g);
    const passed = r.stage === 'closed' || isPast(r, gateStage(g));
    const stopped = r.stage === 'not_taken' && !passed;
    const files = filesOf(r, docs, FILES_AT[g] ?? []);
    const link = links.find((l) => l.role === 'gate' && l.ref === g);
    // Back at this gate: it is something to do again, wherever it stood while the work was elsewhere. After that people may start on it.
    const again = link !== undefined && link.shown_version < openVersion(events, g);
    const status: Category = passed || stopped ? 'done' : open && r.approvals.length === 0 ? 'new' : 'indeterminate';
    return {
      role: 'gate', ref: g, as: 'task', summary: gateTitle(r, g), version: gateVersion(events, g), files,
      text: gateText(r, g, { of: (kind) => newest(docs, kind), files: files.map((f) => f.name) }, events, url),
      status, cancelled: stopped, fine: open && status === 'new' && !again ? OPEN : [status],
    } satisfies Want;
  });
}

function questionWants(r: RequestRow, docs: readonly DocRow[], questions: readonly QuestionRow[], links: readonly LinkRow[], url: string | null): Want[] {
  return questions.flatMap((q) => {
    const ref = questionRef(q);
    const open = q.answered_at === null && !q.dropped && !isOver(r.stage);
    // One answered before Jira ever heard of it needs no item: the answer is in the case file.
    if (!open && !has(links, 'questions', ref)) return [];
    const asked = questionText(q, url);
    return [{
      role: 'questions', ref, as: 'task', summary: `${r.id}: Answer a question from ${AGENT_NAME[q.from_agent]}`, version: q.dropped ? 2 : 1,
      text: q.dropped ? `**No answer is needed any more:** the request changed or went back a step after this was asked.\n\n${asked}` : asked,
      status: open ? 'new' : 'done', cancelled: q.answered_at === null && r.stage === 'not_taken', fine: open ? OPEN : ['done'], files: q.decision === IS_LIVE ? filesOf(r, docs, ['release_notes', 'rollback_point']) : [],
    } satisfies Want];
  });
}

/**
 * The stories go to Jira once the spec is approved. One that is out (a new spec took its place) ends in Cancelled, or
 * stays where it is on a board without that status: it is not done. One of a stopped request is not made just to be cancelled.
 */
const storyWants = (r: RequestRow, stories: readonly StoryRow[], links: readonly LinkRow[], url: string | null): Want[] =>
  stories
    .map((s) => ({ s, link: links.find((l) => l.role === 'story' && l.ref === s.ref) }))
    .filter(({ s, link }) => link !== undefined || (storiesOut(r) && s.status !== 'removed'))
    // A story's text is written once: after that people may add to it in Jira. Its status always follows.
    .map(({ s, link }) => {
      const status: Category = s.status === 'removed' ? (link?.category ?? 'new') : STATUS[s.status];
      return { role: 'story', ref: s.ref, summary: s.origin === 'jira' ? s.title : `${s.ref}: ${s.title}`, text: storyText(s, r.analysis, url), version: 1, status, cancelled: s.status === 'removed' || (r.stage === 'not_taken' && s.status !== 'done'), fine: [status], files: [], as: 'story' };
    });

/** Every item below the request's own, as Jira should show it now. Items of the earlier flow are not among them: they are left as they are. */
export const allWants = (r: RequestRow, x: { questions: readonly QuestionRow[]; docs: readonly DocRow[]; stories: readonly StoryRow[]; events: readonly EventRow[]; links: readonly LinkRow[] }, url: string | null): Want[] => {
  const links = x.links.filter((l) => !isEarlier(l));
  return [...gateWants(r, x.docs, x.events, links, url), ...questionWants(r, x.docs, x.questions, links, url), ...storyWants(r, x.stories, links, url)];
};
