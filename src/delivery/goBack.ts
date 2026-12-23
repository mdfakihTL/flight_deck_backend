import type { Db, Queryable } from '../db/db.js';
import { designOf, READBACK, startDesign } from './architect.js';
import { assertKnownNotAsker, change, goTo, MIN_NOTE, words } from './changeTools.js';
import { isOpenStory, listCode, type CodeRow, type CodeStatus } from './codeRepo.js';
import { addEvent, insertRound, listDocs, listStories, type DocRow, type EventRow, type RequestRow, type StoryRow } from './deliveryRepo.js';
import { assertMay, DECIDES, may, Refused, STAGE_INFO, type Actor, type Stage } from './deliveryRules.js';
import { deleteStories, doneAfter, doneSince, dropInterview, setDocsAside, setStoriesAside, stopCodeOf, undecideDoc } from './goBackRepo.js';
import { newest } from './jobTools.js';

/**
 * Taking an approval back. Somebody pressed Approve and did not mean it, or read the document again: the request
 * waits for that decision once more, and what was made because of it is set aside. Whoever may take the decision
 * may take it back. Once a planned story is finished the approval has been built on, and it stays.
 */

export const BACK_TO = ['brd_review', 'interview', 'design_review', 'release'] as const;
export type BackTo = (typeof BACK_TO)[number];

export interface BackStep {
  to: BackTo;
  /** What is set aside, in words a person can weigh. */
  drops: string[];
  keeps: string[];
  /** Somebody's work or approval goes with it, so the others hear why. */
  needsReason: boolean;
}

export interface GivenBack {
  /** Left out: the nearest decision this person may take back. */
  to?: BackTo;
  /** The newest line of the history the person's page showed. */
  seen?: string;
  /** When the person wrote it down in Jira. */
  decidedAt?: Date;
  note?: string;
}

type Doc = Pick<DocRow, 'kind' | 'version' | 'status'>;
type Story = Pick<StoryRow, 'ref' | 'status' | 'origin'>;
type Code = Pick<CodeRow, 'story_ref' | 'status' | 'pull_url'>;
/** What a request has made so far. */
interface Made {
  docs: readonly Doc[];
  stories: readonly Story[];
  code: readonly Code[];
}

const PLANNED: readonly Stage[] = ['plan', 'test_plan', 'release_plan', 'build'];
const AFTER_BRD: readonly Stage[] = ['interview', 'design', 'design_review', ...PLANNED];
const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The agents are on it, or a person has yet to look at it. */
const UNDER_WAY: readonly CodeStatus[] = ['asked', 'written', 'checked'];

const plannedStories = (stories: readonly Story[]): Story[] => stories.filter((s) => s.origin === 'flightdeck' && s.status !== 'removed');
const stands = (d: Doc | undefined): d is Doc => d?.status === 'draft' || d?.status === 'approved';

/** Stories people added stay, but code for them that is under way was asked for under the plan that goes. */
const codeByHand = ({ stories, code }: Pick<Made, 'stories' | 'code'>): string[] =>
  stories.filter((s) => s.origin === 'jira' && isOpenStory(s) && code.some((c) => c.story_ref === s.ref && UNDER_WAY.includes(c.status))).map((s) => s.ref);

function storyDrops(made: Made): string[] {
  const { docs, stories, code } = made;
  const byHand = codeByHand(made);
  const extra = byHand.length ? [`the Coding agent’s work on ${byHand.join(', ')}`] : [];
  const planned = plannedStories(stories);
  if (planned.length === 0) return extra;
  const plans = (['test_plan', 'release_plan'] as const).filter((k) => stands(newest(docs, k))).map((k) => (k === 'test_plan' ? 'the test plan' : 'the release plan'));
  const begun = planned.filter((s) => s.status === 'doing').map((s) => s.ref);
  const pulls = planned.filter((s) => code.some((c) => c.story_ref === s.ref && c.pull_url)).map((s) => s.ref);
  return [
    `${count(planned.length, 'story', 'stories')}${plans.length ? `, with ${plans.join(' and ')}` : ''}`,
    ...(begun.length ? [`the work on ${begun.join(', ')}, which has started`] : []),
    ...extra,
    ...(pulls.length ? [`the pull request${pulls.length === 1 ? '' : 's'} for ${pulls.join(', ')}, which somebody has to close by hand`] : []),
  ];
}

const madeByHand = (stories: readonly Story[]): string[] => {
  const n = stories.filter((s) => s.origin === 'jira' && s.status !== 'removed').length;
  return n ? [`${count(n, 'story', 'stories')} people added by hand`] : [];
};

/** Every decision that can be taken back now, the nearest first. */
export function backSteps(r: RequestRow, made: Made): BackStep[] {
  const { docs, stories } = made;
  if (r.on_hold || r.stage === 'cancelled') return [];
  if (r.stage === 'done') return [{ to: 'release', drops: [], keeps: ['every finished story'], needsReason: false }];
  const planned = plannedStories(stories);
  if (planned.some((s) => s.status === 'done')) return [];
  const started = planned.some((s) => s.status === 'doing') || codeByHand(made).length > 0;
  const architecture = newest(docs, 'architecture');
  const people = designOf(r.design).decisions.filter((d) => d.by === 'person').length;
  const decided = people ? [`${count(people, 'design decision', 'design decisions')} a person made`] : [];
  const steps: BackStep[] = [];
  if (PLANNED.includes(r.stage) && r.needs_design && architecture?.status === 'approved') {
    steps.push({ to: 'design_review', drops: storyDrops(made), keeps: ['the approved BRD', ...madeByHand(stories)], needsReason: started });
  }
  if (r.stage === 'design') steps.push({ to: 'interview', drops: [], keeps: ['the approved BRD', ...decided], needsReason: false });
  if (AFTER_BRD.includes(r.stage) && newest(docs, 'brd')?.status === 'approved') {
    const approved = architecture?.status === 'approved';
    const drops = stands(architecture) ? [`the architecture, version ${architecture.version}${approved ? ', which was approved' : ''}`] : [];
    steps.push({ to: 'brd_review', drops: [...drops, ...storyDrops(made)], keeps: [...decided, ...madeByHand(stories)], needsReason: started || approved });
  }
  return steps;
}

const WAITS: Readonly<Record<BackTo, string>> = { brd_review: 'The BRD', interview: 'The readback of the design decisions', design_review: 'The architecture', release: 'The result' };

/** Why there is nothing to take back, or not this. */
function nothingToTakeBack(r: RequestRow, stories: readonly Story[], to?: BackTo): Refused {
  if (r.stage === 'cancelled') return new Refused('stale', 'This request was cancelled. Reopen it first.');
  if (r.on_hold) return new Refused('stale', 'This request is on hold. Resume it first.');
  if (to && r.stage === to) return new Refused('stale', `${WAITS[to]} waits for a decision already.`);
  const done = plannedStories(stories).filter((s) => s.status === 'done').map((s) => s.ref);
  if (to !== 'release' && done.length) {
    return new Refused('stale', `${done.join(', ')} ${done.length === 1 ? 'is' : 'are'} finished already, so the approval has been built on. If that work does not count, move it back to In progress first. Or raise a new request for what should be different.`);
  }
  return new Refused('stale', `There is no such approval to take back. The request is at “${STAGE_INFO[r.stage].label}”.`);
}

function pick(r: RequestRow, stories: readonly Story[], steps: readonly BackStep[], actor: Actor, to?: BackTo): BackStep {
  const step = to ? steps.find((s) => s.to === to) : (steps.find((s) => may(actor, DECIDES[s.to], r)) ?? steps[0]);
  if (!step) throw nothingToTakeBack(r, stories, to);
  return step;
}

export async function goBack(db: Db, id: string, actor: Actor, given: GivenBack): Promise<void> {
  await change(db, id, async (tx, r) => {
    const docs = await listDocs(tx, id);
    const stories = await listStories(tx, id);
    if (given.to) assertMay(actor, DECIDES[given.to], r);
    const step = pick(r, stories, backSteps(r, { docs, stories, code: await listCode(tx, id) }), actor, given.to);
    assertMay(actor, DECIDES[step.to], r);
    if (step.to !== 'interview') await assertKnownNotAsker(tx, actor, r);
    await assertNothingSince(tx, id, actor, given);
    const note = words(given.note, 2_000);
    if (step.needsReason && note.length < MIN_NOTE) throw new Refused('bad_request', `Say why. Going back sets aside ${step.drops.join('; ')}.`);
    const doc = step.to === 'brd_review' ? newest(docs, 'brd') : step.to === 'design_review' ? newest(docs, 'architecture') : undefined;
    // Before the move: the line below says where it came from, and the stories go by the stage they were in.
    const aside = step.to === 'brd_review' || step.to === 'design_review' ? await withdrawStories(tx, r, stories, actor) : [];
    await TAKE_BACK[step.to](tx, r);
    await addEvent(tx, id, {
      kind: 'taken_back', actor, from: r.stage, to: step.to, tellJira: actor.via === 'flightdeck',
      data: { ...(doc ? { doc: doc.kind, version: doc.version } : {}), stories: aside }, text: tellBack(step, doc, note),
    });
  });
}

/** It counts for what the person had in front of them: the page they opened, or the item as it was when they wrote. */
async function assertNothingSince(tx: Queryable, id: string, actor: Actor, given: GivenBack): Promise<void> {
  const since = given.seen !== undefined ? await doneSince(tx, id, given.seen) : given.decidedAt ? await doneAfter(tx, id, given.decidedAt, actor) : null;
  if (since) throw new Refused('stale', `${since.actor_name} did something here ${given.seen !== undefined ? 'since you opened this' : 'after you wrote this'}: “${since.text.slice(0, 200)}” Look again, then decide.`);
}

const tellBack = (step: BackStep, doc: Doc | undefined, note: string): string => {
  const what =
    step.to === 'interview' ? 'Took back the go-ahead for the architecture. The design decisions wait to be confirmed again.'
    : step.to === 'release' ? 'Took back the acceptance of the result. It waits for a decision again.'
    : `Took back the approval of the ${step.to === 'brd_review' ? 'BRD' : 'architecture'}, version ${doc?.version ?? 1}. It waits for a decision again.`;
  return [what, step.drops.length ? `Set aside: ${step.drops.join('; ')}.` : '', note].filter(Boolean).join(' ');
};

/** Until build nobody has seen the planned stories, so they simply go. From then on they stay to look up. Every one that is out is named, so none comes back by itself. */
async function withdrawStories(tx: Queryable, r: RequestRow, stories: readonly StoryRow[], actor: Actor): Promise<string[]> {
  const refs = plannedStories(stories).map((s) => s.ref);
  if (r.stage !== 'build') await deleteStories(tx, r.id, refs);
  else await setStoriesAside(tx, r.id, refs, actor);
  await stopCodeOf(tx, r.id, stories.filter((s) => s.origin === 'jira' && isOpenStory(s)).map((s) => s.ref), UNDER_WAY, actor);
  return stories.filter((s) => s.origin === 'flightdeck').map((s) => s.ref);
}

const TAKE_BACK: Readonly<Record<BackTo, (tx: Queryable, r: RequestRow) => Promise<void>>> = {
  brd_review: async (tx, r) => {
    // The mockup belongs to the BRD: one decision covers both.
    await undecideDoc(tx, r.id, 'brd');
    await undecideDoc(tx, r.id, 'mockup');
    await setDocsAside(tx, r.id, ['architecture', 'test_plan', 'release_plan']);
    await dropInterview(tx, r.id);
    await goTo(tx, r, 'brd_review', { needs_design: null, design: startDesign(designOf(r.design)) });
  },
  interview: async (tx, r) => {
    await insertRound(tx, r.id, 'interview', 'readback', 'Readback', [READBACK]);
    await goTo(tx, r, 'interview', { design: { ...designOf(r.design), confirmed: false } });
  },
  design_review: async (tx, r) => {
    await undecideDoc(tx, r.id, 'architecture');
    await setDocsAside(tx, r.id, ['test_plan', 'release_plan']);
    await goTo(tx, r, 'design_review');
  },
  release: async (tx, r) => {
    await undecideDoc(tx, r.id, 'release_plan');
    await goTo(tx, r, 'release');
  },
};

// ------------------------------------------------------------------ for the page

export interface BackView extends BackStep {
  label: string;
  /** Who took the decision, and when. */
  by: string | null;
  at: string | null;
}

const TAKEN: Readonly<Record<BackTo, { kind: string; from: Stage }>> = {
  brd_review: { kind: 'approved', from: 'brd_review' },
  interview: { kind: 'confirmed', from: 'interview' },
  design_review: { kind: 'approved', from: 'design_review' },
  release: { kind: 'accepted', from: 'release' },
};

/** The decisions this person may take back. */
export function backView(r: RequestRow, made: Made, events: readonly EventRow[], user: Actor['user']): BackView[] {
  return backSteps(r, made)
    .filter((s) => may({ user }, DECIDES[s.to], r))
    .map((s) => {
      const taken = events.filter((e) => e.kind === TAKEN[s.to].kind && e.from_stage === TAKEN[s.to].from).at(-1);
      return { ...s, label: STAGE_INFO[s.to].label, by: taken?.actor_name ?? null, at: taken?.at.toISOString() ?? null };
    });
}
