import type { EventRow, RequestRow } from '../delivery/deliveryRepo.js';
import { gateStage, infoOf, isOver, STAGES, type GateId, type Stage } from '../delivery/deliveryRules.js';
import type { LinkRow } from './jiraRepo.js';

/** Where a gate stands, for its item in Jira. Pure. */

export const GATE_IDS: readonly GateId[] = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
export const isGateId = (s: string): s is GateId => (GATE_IDS as readonly string[]).includes(s);

const at = (s: Stage): number => STAGES.indexOf(s);
/** Where the request got to: a stopped one counts where it was. */
export const reached = (r: Pick<RequestRow, 'stage' | 'previous_stage'>): Stage => (r.stage === 'not_taken' ? (r.previous_stage ?? 'intake') : r.stage);
export const isPast = (r: Pick<RequestRow, 'stage' | 'previous_stage'>, stage: Stage): boolean => at(reached(r)) > at(stage);
export const isOpenGate = (r: Pick<RequestRow, 'stage'>, gate: GateId): boolean => r.stage === gateStage(gate);
/** The gate it waits at now, or null. */
export const openGate = (r: Pick<RequestRow, 'stage'>): GateId | null => infoOf(r.stage)?.gate ?? null;
/** The stories are the team's from the moment the spec is approved. */
export const storiesOut = (r: Pick<RequestRow, 'stage' | 'previous_stage'>): boolean => !isOver(r.stage) && at(r.stage) >= at('branch');

const gateOf = (e: EventRow): string => (typeof e.data.gate === 'string' ? e.data.gate : (/^gate: (H\d)/m.exec(e.tech ?? '')?.[1] ?? ''));
const opened = (e: EventRow, gate: GateId): boolean => e.kind === 'gate_open' && e.to_stage === gateStage(gate);

/** What happened at this gate, oldest first: each time it opened, was signed, or a signature was taken back. At H3 also the Coding agent's readback, at H4 what became of the build. */
export const gateEvents = (events: readonly EventRow[], gate: GateId): EventRow[] =>
  events.filter((e) => opened(e, gate) || ((e.kind === 'signed' || e.kind === 'taken_back') && gateOf(e) === gate) || (gate === 'H3' && e.kind === 'readback') || (gate === 'H4' && e.kind === 'build_seen' && gateOf(e) === gate));

/** Goes up with everything that changes what the item says: the number of the newest of those lines. */
export const gateVersion = (events: readonly EventRow[], gate: GateId): number => Number(gateEvents(events, gate).at(-1)?.id ?? 1);
/** The number the gate had when it opened this time. An item that shows less shows an earlier visit. */
export const openVersion = (events: readonly EventRow[], gate: GateId): number => Number(events.filter((e) => opened(e, gate)).at(-1)?.id ?? 1);
/** What people decided since it last opened. */
export function signedSince(events: readonly EventRow[], gate: GateId): EventRow[] {
  const own = gateEvents(events, gate);
  const from = own.map((e) => e.kind).lastIndexOf('gate_open');
  return own.slice(from + 1).filter((e) => e.kind === 'signed');
}
export const readbackNow = (events: readonly EventRow[]): EventRow | undefined => {
  const own = gateEvents(events, 'H3');
  return own.slice(own.map((e) => e.kind).lastIndexOf('gate_open') + 1).filter((e) => e.kind === 'readback').at(-1);
};

/** An item of the flow before this one: its approvals and question rounds mean nothing any more. */
export const isEarlier = (l: Pick<LinkRow, 'role' | 'ref'>): boolean =>
  l.role === 'brd' || l.role === 'design' || l.role === 'design_questions' || l.role === 'release' || (l.role === 'questions' && !l.ref.includes('-'));
export const questionRef = (q: { stage: Stage; round: number }): string => `${q.stage}-${q.round}`;
