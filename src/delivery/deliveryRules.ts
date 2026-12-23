import type { PublicUser } from '../users/usersRepo.js';
import type { Role } from '../users/seats.js';

/**
 * The delivery pipeline's rules, as plain data and functions: the stages, who may do what, and where a
 * request goes next. The same rules hold whether a person acts in FlightDeck or in Jira. No AI here.
 *
 * The permission names and each role's grants are the app's own (FlightDeck src/domain/roles.ts,
 * DEFAULT_PERMISSIONS); only the ones needed here are copied. Keep the two in step.
 */

export const STAGES = ['analyse', 'clarify', 'brd_review', 'interview', 'design', 'design_review', 'plan', 'test_plan', 'release_plan', 'build', 'release', 'done', 'cancelled'] as const;
export type Stage = (typeof STAGES)[number];

export type AgentId = 'flightdeck-poa' | 'flightdeck-architect' | 'flightdeck-tester' | 'flightdeck-devops' | 'flightdeck-coder';

export interface StageInfo {
  label: string;
  /** Plain words: what happens here. */
  plain: string;
  /** Who acts. mixed: the agent asks, people answer. */
  owner: 'agent' | 'people' | 'mixed' | 'none';
  agent?: AgentId;
  who: string;
}

export const STAGE_INFO: Readonly<Record<Stage, StageInfo>> = {
  analyse: { label: 'Read the request', plain: 'POA reads the request, checks what TLE already has and writes the BRD.', owner: 'agent', agent: 'flightdeck-poa', who: 'POA' },
  clarify: { label: 'Answer questions', plain: 'POA needs answers before it can write the BRD.', owner: 'people', who: 'The person who asked, a product owner or a tech lead' },
  brd_review: { label: 'Approve the BRD', plain: 'A product owner reads the BRD and approves it or asks for changes.', owner: 'people', who: 'A product owner, not the person who asked' },
  interview: { label: 'Design questions', plain: 'The Architecture agent asks about the decisions that matter, then reads every decision back.', owner: 'mixed', agent: 'flightdeck-architect', who: 'A developer, a tech lead or the Head of Technology' },
  design: { label: 'Write the architecture', plain: 'The Architecture agent writes the document from the confirmed decisions.', owner: 'agent', agent: 'flightdeck-architect', who: 'Architecture agent' },
  design_review: { label: 'Approve the architecture', plain: 'A tech lead reads the architecture and approves it or asks for changes.', owner: 'people', who: 'A tech lead or the Head of Technology, not the person who asked' },
  plan: { label: 'Split into stories', plain: 'POA turns the approved documents into stories with acceptance criteria.', owner: 'agent', agent: 'flightdeck-poa', who: 'POA' },
  test_plan: { label: 'Write the tests', plain: 'The Testing agent writes the acceptance tests from the BRD, before any code. The people and the agent who build never see them.', owner: 'agent', agent: 'flightdeck-tester', who: 'Testing agent' },
  release_plan: { label: 'Plan the release', plain: 'The AWS DevOps agent writes how this goes live: what changes in AWS, each step with its undo, and what to watch.', owner: 'agent', agent: 'flightdeck-devops', who: 'AWS DevOps agent' },
  build: { label: 'Build', plain: 'The team builds the stories, by hand or with the Coding agent. Moves in Jira show here, and moves here show in Jira.', owner: 'people', who: 'Developers, tech leads and QA' },
  release: { label: 'Accept and release', plain: 'QA checks the result on the test site against the release plan, then accepts it or sends stories back.', owner: 'people', who: 'QA, not the person who asked' },
  done: { label: 'Done', plain: 'Every story is done and QA accepted it.', owner: 'none', who: '' },
  cancelled: { label: 'Cancelled', plain: 'A person stopped this request.', owner: 'none', who: '' },
};

/** Stages where an agent works with no person needed. The interview is one while no question is open. */
export const AGENT_STAGES: readonly Stage[] = ['analyse', 'interview', 'design', 'plan', 'test_plan', 'release_plan'];
/** Stages in which the stories may move. */
export const STORY_STAGES: readonly Stage[] = ['build', 'release', 'done'];
export const isOver = (s: Stage): boolean => s === 'done' || s === 'cancelled';
/** Up to and including the BRD's approval, a change to what was asked sends POA back to read it again. */
export const isBeforeApproval = (s: Stage): boolean => s === 'analyse' || s === 'clarify' || s === 'brd_review';

export const MAX_CLARIFY_ROUNDS = 3;
export const MAX_ATTEMPTS = 3;
/** How often the Testing agent sends code back by itself before a person has to look. */
export const MAX_AUTO_ROUNDS = 2;
/** A running job says so this often, however long it takes. */
export const JOB_BEAT_MS = 60_000;
/** A job silent for this long died (eg the server stopped while it was out). */
export const STALE_JOB_MS = 5 * 60_000;
/** Agent jobs a day: a runaway loop or a flood of Jira items stops here. The smaller limits keep one request, or one person, from using up everybody's. */
export const MAX_RUNS_A_DAY = { all: 400, person: 200, request: 80 } as const;
export const MAX_RAISES_A_DAY = { all: 60, person: 10 } as const;

export type StoryStatus = 'todo' | 'doing' | 'done' | 'removed';

// ------------------------------------------------------------------ people

export type Via = 'flightdeck' | 'jira';

/** Whoever acts: a signed-in account, or a person in Jira (user is null until the super admin links them). */
export interface Actor {
  user: PublicUser | null;
  name: string;
  via: Via;
  /** Their Jira account, when they act in Jira. */
  account?: string;
}

/** Who asked for a request: a FlightDeck seat, a Jira account, or both. */
export interface AskedBy {
  asked_by: number | null;
  asked_by_account: string | null;
}
/** What the rules need to know of a request. */
export interface RequestRowLike extends AskedBy {
  stage: Stage;
  on_hold: boolean;
}
export const NOBODY: AskedBy = { asked_by: null, asked_by_account: null };

export const isAsker = (actor: Pick<Actor, 'user' | 'account'>, r: AskedBy): boolean =>
  (actor.user !== null && r.asked_by === actor.user.id) || (actor.account !== undefined && r.asked_by_account === actor.account);

export type Permission =
  | 'request.create' | 'request.viewAll' | 'request.hold'
  | 'gate.H1' | 'gate.H2.business' | 'gate.H2.tech' | 'gate.H3' | 'gate.H4' | 'gate.H5.qa' | 'see.hiddenTests' | 'see.codeDiff';

export const ROLE_PERMISSIONS: Readonly<Record<Exclude<Role, 'super_admin'>, readonly Permission[]>> = {
  requester: ['request.create'],
  product_owner: ['request.create', 'request.viewAll', 'request.hold', 'gate.H1', 'gate.H2.business'],
  developer: ['request.create', 'request.viewAll', 'gate.H3', 'gate.H4', 'see.codeDiff'],
  tech_lead: ['request.create', 'request.viewAll', 'request.hold', 'gate.H2.tech', 'gate.H3', 'gate.H4', 'see.codeDiff'],
  qa: ['request.create', 'request.viewAll', 'gate.H5.qa', 'see.hiddenTests', 'see.codeDiff'],
  manager: ['request.create', 'request.viewAll', 'request.hold', 'see.codeDiff'],
  head_of_tech: ['request.create', 'request.viewAll', 'request.hold', 'see.hiddenTests', 'see.codeDiff'],
  finance: ['request.create'],
  admin: ['request.create', 'request.viewAll', 'request.hold'],
  security: ['request.viewAll', 'request.hold', 'see.hiddenTests', 'see.codeDiff'],
  cloud: ['request.viewAll'],
};

export type Action = 'raise' | 'clarify' | 'approve_brd' | 'answer_design' | 'approve_design' | 'hold' | 'cancel' | 'move_story' | 'change_request' | 'ask_code' | 'approve_code' | 'run_checks' | 'approve_release';

interface Rule {
  who: string;
  /** The person who asked may do it. */
  asker?: boolean;
  /** Nobody approves their own request (the super admin excepted). */
  notAsker?: boolean;
  anyOf?: readonly Permission[];
  roles?: readonly Role[];
}

/** The H2 tech sign-off: the tech lead or the Head of Technology, never a manager. */
const SIGN_OFF_ROLES: readonly Role[] = ['tech_lead', 'head_of_tech'];

export const RULES: Readonly<Record<Action, Rule>> = {
  raise: { who: 'Anyone whose seat can raise a request', anyOf: ['request.create'] },
  clarify: { who: STAGE_INFO.clarify.who, asker: true, anyOf: ['gate.H1', 'gate.H2.tech'] },
  approve_brd: { who: STAGE_INFO.brd_review.who, notAsker: true, anyOf: ['gate.H2.business'] },
  answer_design: { who: STAGE_INFO.interview.who, roles: ['developer', 'tech_lead', 'head_of_tech'] },
  approve_design: { who: STAGE_INFO.design_review.who, notAsker: true, roles: SIGN_OFF_ROLES },
  hold: { who: 'Someone who can hold requests (product owner, tech lead, manager and above)', anyOf: ['request.hold'] },
  cancel: { who: 'The person who asked, or someone who can hold requests', asker: true, anyOf: ['request.hold'] },
  move_story: { who: 'A developer, a tech lead or QA', anyOf: ['gate.H3', 'gate.H4', 'gate.H5.qa'] },
  ask_code: { who: 'A developer or a tech lead', anyOf: ['gate.H3'] },
  approve_code: { who: 'A developer or a tech lead who did not ask the Coding agent for it', anyOf: ['gate.H4'] },
  run_checks: { who: 'A developer, a tech lead or QA', anyOf: ['gate.H3', 'gate.H4', 'gate.H5.qa'] },
  approve_release: { who: STAGE_INFO.release.who, notAsker: true, anyOf: ['gate.H5.qa'] },
  change_request: { who: 'The person who asked, a product owner or a tech lead', asker: true, anyOf: ['gate.H1', 'gate.H2.tech'] },
};

/** The decision each stage waits for a person to take. Whoever may take it may also take it back. */
export const DECIDES = { clarify: 'clarify', brd_review: 'approve_brd', interview: 'answer_design', design_review: 'approve_design', release: 'approve_release' } as const satisfies Partial<Record<Stage, Action>>;

export function has(user: PublicUser, permission: Permission): boolean {
  if (user.superAdmin || user.role === 'super_admin') return true;
  return ROLE_PERMISSIONS[user.role].includes(permission);
}

export function may(actor: Pick<Actor, 'user' | 'account'>, action: Action, r: AskedBy): boolean {
  const { user } = actor;
  if (user?.superAdmin) return true;
  const rule = RULES[action];
  const asked = isAsker(actor, r);
  if (rule.notAsker && asked) return false;
  if (rule.asker && asked) return true;
  if (!user) return false;
  return (rule.anyOf?.some((p) => has(user, p)) ?? false) || (rule.roles?.includes(user.role) ?? false);
}

export const canSeeAll = (user: PublicUser): boolean => has(user, 'request.viewAll');
export const canSee = (user: PublicUser, askedBy: number | null): boolean => canSeeAll(user) || (askedBy !== null && askedBy === user.id);

/** A no, worded for the person: the page shows it, or FlightDeck replies with it in Jira. */
export class Refused extends Error {
  override name = 'Refused';
  constructor(
    readonly code: 'forbidden' | 'stale' | 'bad_request' | 'not_found' | 'daily_cap',
    message: string,
  ) {
    super(message);
  }
}

/** "It needs a product owner, not the person who asked." */
const needs = (rule: { who: string }): string => `It needs ${rule.who.charAt(0).toLowerCase()}${rule.who.slice(1)}.`;

export function assertMay(actor: Actor, action: Action, r: AskedBy): void {
  if (may(actor, action, r)) return;
  const rule = RULES[action];
  if (rule.notAsker && isAsker(actor, r)) throw new Refused('forbidden', `Nobody approves their own request. ${needs(rule)}`);
  if (!actor.user) {
    throw new Refused('forbidden', `This Jira account is not linked to a FlightDeck seat. ${needs(rule)} The super admin links Jira accounts in FlightDeck.`);
  }
  throw new Refused('forbidden', needs(rule));
}
