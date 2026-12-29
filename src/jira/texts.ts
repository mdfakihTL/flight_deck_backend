import type { DocRow, EventRow, QuestionRow, RequestRow, StoryRow } from '../delivery/deliveryRepo.js';
import { AGENT_NAME, infoOf, gateStage, rolesWith, type DocKind, type GateId } from '../delivery/deliveryRules.js';
import { buildWords, isInTheWay } from '../delivery/builds.js';
import { buildNow, packagesNow, seriousNow } from '../delivery/facts.js';
import { packagesText } from '../delivery/packageList.js';
import { plural } from '../delivery/say.js';
import type { Analysis } from '../delivery/specs.js';
import { isOpenGate, isPast, openGate, readbackNow, signedSince } from './gates.js';

/** The words FlightDeck puts into Jira, as markdown. Pure. */

/** Every comment FlightDeck writes starts with this, so it never reads its own words as a person's. */
export const MARK = 'FlightDeck · ';

export const letter = (n: number): string => String.fromCharCode(65 + n);
const openIn = (url: string | null): string => (url ? `[Open this request in FlightDeck](${url})` : '');
const parts = (...p: (string | false | null | undefined)[]): string => p.filter(Boolean).join('\n\n');
const list = (items: readonly string[] | undefined): string => (items ?? []).map((i) => `- ${i}`).join('\n');
/** What was asked, cut when it is very long: a Jira description has a limit. */
const verbatim = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}\n\n(cut: the whole text is in FlightDeck)` : s);

export const COMMANDS = [
  '`/approve`, or `/changes` and what should be different: decide what waits now. Its own item says what else it takes.',
  '`/hold` or `/resume`: pause the request, or go on. `/retry` lets an agent that failed try again.',
  '`/cancel` and the reason: stop it. `/reopen` brings it back.',
  '`/back`: take back the last decision, if it was not meant. Whoever may take it may take it back.',
  'Any other comment joins the case file, and the agents read it.',
];

export function rootText(r: RequestRow, url: string | null): string {
  return parts(
    `**${r.id}**, asked by ${r.asked_by_name} in FlightDeck. FlightDeck’s agents do the work; people decide at the gates. Each gate that waits for people, each question an agent has and each story is an item under this one. Work in Jira or in FlightDeck: each shows what happens in the other.`,
    openIn(url),
    '## What was asked',
    verbatim(r.source_text, 20_000),
    '## What you can write in a comment here',
    list(COMMANDS),
  );
}

/** The first comment on an item a person made. */
export const welcome = (r: RequestRow, url: string | null): string =>
  parts(
    `${MARK}This is now request **${r.id}**. Intake reads it and asks you to pick what to take up, in an item under this one; every step shows here and in FlightDeck. Your text stays as you wrote it.`,
    'Until a product owner opens it, editing this item or attaching a file makes Intake read it again.',
    list(COMMANDS),
    openIn(url),
  );

export const EARLIER = 'this item belongs to the earlier flow of FlightDeck, so nothing here is read any more. The request goes on in its own item, one level up: comment there.';

// ------------------------------------------------------------------ an agent's question

export function questionText(q: QuestionRow, url: string | null): string {
  return parts(
    `The ${AGENT_NAME[q.from_agent]} agent asks this instead of guessing. The request waits for the answer.`,
    `## ${q.question}`,
    q.why && `Why it matters: ${q.why}`,
    q.options.length > 0 && list(q.options.map((o, n) => `**${letter(n)}.** ${o.label}`)),
    '## How to answer',
    list([
      q.options.length ? `Comment the letter, eg \`A\`${q.decision === null ? ', or answer in your own words' : '. You can add words after it, eg `B: the alarms went off`'}.` : 'Comment here with the answer, in your own words.',
      `Who can answer: ${q.to_role === 'requester' ? 'the person who asked for this' : `the ${q.to_role.replace(/_/g, ' ')}`}.`,
      'This item moves to Done by itself once it is answered.',
    ]),
    openIn(url),
  );
}

// ------------------------------------------------------------------ the gates

const GATE_NAME: Readonly<Record<GateId, string>> = { H0: 'Pick what to take up', H1: 'Triage', H2: 'Approve the BRD, mockup and tech spec', H3: 'Choose how to build', H4: 'Review the change', H5: 'Accept the result', H6: 'Release to production' };
export const gateTitle = (r: Pick<RequestRow, 'id'>, gate: GateId): string => `${r.id}: ${gate} · ${GATE_NAME[gate]}`;

const ASKS: Readonly<Record<GateId, string>> = {
  H0: 'Intake read the message and found the needs below. Pick the ones to take up: each becomes a request with its own case file, or they stay together in this one.',
  H1: 'The Requirements agent researched this request. A product owner decides whether it is opened.',
  H2: 'The BRD, the tech spec, the test plan and the mockup are written. A product owner and a tech lead both approve them; then the build is prepared.',
  H3: 'The spec pack is ready. A developer hands the work to the Coding agent, or builds it by hand.',
  H4: 'The change is built. A developer who did not build it reviews it.',
  H5: 'The Testing agent read the change against the hidden tests. QA and the person who asked both accept it, or say what is wrong.',
  H6: 'It is accepted. A developer and a manager agree that it goes to production.',
};
const HOW: Readonly<Record<GateId, readonly string[]>> = {
  H0: ['Comment `/pick` and the numbers, eg `/pick 1 3`: each becomes a request of its own. `/pick 1 3 together` keeps them in this one. `/pick none` takes up nothing.', 'Or move this item to Done: the ticked ones are taken up.'],
  H1: ['To open it: move this item to Done, or comment `/approve`.', 'To close it: comment `/close` and the reason.', 'It was asked for before: comment `/merge` and that request, eg `/merge REQ-1001`.'],
  H2: ['To approve: move this item to Done, or comment `/approve`. It stays open until both have signed.', 'To ask for changes: comment `/changes` and say what should be different. The next version comes to this item.', 'Editing the text here does not change the documents.'],
  H3: ['For the Coding agent: comment `/build`. It says here what it will change; then the same person comments `/confirm`.', 'To build it yourself: comment `/mine`. Comment `/pushed` when your work is on the branch.', 'Moving this item does not choose for you.'],
  H4: ['To approve and merge: move this item to Done, or comment `/approve`.', 'To send it back: comment `/changes` and what is wrong.', 'Nobody approves what they built.'],
  H5: ['To accept: move this item to Done, or comment `/approve`. It stays open until both have signed.', 'Something is wrong: comment `/changes` and what you saw. It goes back to Build.'],
  H6: ['To release: move this item to Done, or comment `/approve`. It stays open until both have signed.', 'Not now: comment `/changes` and why. It stays ready.'],
};

/** At the review, while the security reading warns or the change does not build, a yes needs its reason: then moving the item is not enough. */
const howTo = (r: RequestRow, gate: GateId, docs: GateDocs): readonly string[] => {
  const n = gate === 'H4' ? seriousNow(r, docs.of('scan_summary')?.preview).length : 0;
  const build = gate === 'H4' ? buildNow(r) : null;
  const wrong = [...(n > 0 ? [`This change has ${plural(n, 'serious finding')}.`] : []), ...(isInTheWay(build) ? [`This change ${buildWords(build)}.`] : [])];
  return wrong.length === 0 ? HOW[gate] : [`**${wrong.join(' ')}** To approve and merge it all the same, comment \`/approve\` and the reason. Moving this item to Done does not count here.`, ...HOW[gate].slice(1)];
};

const TAG = { exists: 'exists already', partly: 'exists in part', requested: 'asked for already', new: 'new' } as const;
const needs = (r: RequestRow): string => r.candidates.map((c, n) => `${n + 1}. ${c.picked ? '[ticked] ' : ''}**${c.text}** (${TAG[c.tag]}). ${c.evidence}`).join('\n');

/** Who has to sign, and who did. */
function signatures(r: RequestRow, gate: GateId, events: readonly EventRow[]): string {
  if (!isOpenGate(r, gate)) return signedSince(events, gate).map((e) => `- ${e.actor_name}: ${e.text}`).join('\n');
  return list(infoOf(gateStage(gate))?.signatures?.map((g) => {
    const done = r.approvals.find((a) => a.signatureKey === g.key);
    const who = g.asker ? 'the person who asked' : `a seat with that right (${rolesWith(g.permission).map((x) => x.replace(/_/g, ' ')).join(', ')})`;
    return done ? `**${g.label}:** ${done.name} signed.` : `**${g.label}:** waiting for ${who}.`;
  }));
}

export interface GateDocs {
  /** The newest version that counts. */
  of: (kind: DocKind) => DocRow | undefined;
  files: readonly string[];
}

/** What people read before they decide. The code, the agent's notes and the hidden tests stay in FlightDeck. */
const READS: Readonly<Partial<Record<GateId, DocKind>>> = { H1: 'tdrf_item', H2: 'brd', H4: 'scan_summary', H5: 'uat_guide', H6: 'test_report' };

export function gateText(r: RequestRow, gate: GateId, docs: GateDocs, events: readonly EventRow[], url: string | null): string {
  const open = isOpenGate(r, gate);
  const signed = signatures(r, gate, events);
  const plan = gate === 'H3' && open ? readbackNow(events) : undefined;
  const main = READS[gate];
  return parts(
    !open && `**Nothing waits here now.** ${isPast(r, gateStage(gate)) ? 'This was decided.' : 'It went back a step. When it comes to this gate again, this item opens again.'}`,
    ASKS[gate],
    signed && `## ${open ? 'Who signs' : 'What was decided'}\n\n${signed}`,
    open && `## How to decide\n\n${list([...howTo(r, gate, docs), 'Only accounts linked to a FlightDeck seat with that right count. Anyone else’s move is put back.'])}`,
    plan && `## What the Coding agent will do\n\n${plan.text}\n\nIs that right? The person who wrote \`/build\` comments \`/confirm\`.`,
    gate === 'H3' && r.branch && `**Branch:** \`${r.branch}\``,
    gate === 'H4' && (r.pull_url ? `**Pull request:** ${r.pull_url}` : 'No repository is connected, so the code is read in FlightDeck.'),
    gate === 'H4' && packagesNow(r).length > 0 && `## New packages\n\n${packagesText(packagesNow(r))}`,
    docs.files.length > 0 && `**Attached:** ${docs.files.join(', ')}. ${docs.files.some((f) => f.endsWith('.html')) ? 'Download the mockup and open it in a browser.' : ''}`.trim(),
    openIn(url),
    gate === 'H0' && `## The needs\n\n${needs(r)}`,
    main && docs.of(main) && '---',
    main && docs.of(main)?.body,
  );
}

/** "It is still waiting for …", once somebody signed a gate that takes two. */
export function stillToSign(r: RequestRow): string | null {
  const gate = openGate(r);
  const open = (infoOf(r.stage)?.signatures ?? []).filter((g) => !r.approvals.some((a) => a.signatureKey === g.key));
  return gate && r.approvals.length > 0 && open.length > 0 ? `${gate} still needs ${open.map((g) => g.label.toLowerCase()).join(' and ')}.` : null;
}

export function storyText(s: StoryRow, a: Analysis | null, url: string | null): string {
  const d = s.detail;
  const req = new Map((a?.requirements ?? []).map((r) => [r.id, r.text]));
  return parts(
    d.description,
    list([d.project ? `**Project:** ${d.project}` : '', d.size ? `**Size:** ${d.size}` : '', d.dependsOn?.length ? `**Starts after:** ${d.dependsOn.join(', ')}` : ''].filter(Boolean)),
    (d.requirements?.length ?? 0) > 0 && `## Needs it covers\n\n${list(d.requirements?.map((r) => `**${r}** ${req.get(r) ?? ''}`.trim()))}`,
    (d.acceptance?.length ?? 0) > 0 && `## Acceptance criteria\n\n${list(d.acceptance)}`,
    (d.tests?.length ?? 0) > 0 && `## Tests to write first\n\n${list(d.tests)}`,
    `## How it moves\n\n${list(['The Coding agent builds it: this item moves by itself.', 'A developer builds it by hand: move it as you go. When the last story is in Done, FlightDeck takes the work as pushed.', 'How the request is built is chosen at gate H3, on its own item.'])}`,
    openIn(url),
  );
}
