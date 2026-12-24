import type { Role } from '../users/seats.js';
import type { PublicUser } from '../users/usersRepo.js';

/**
 * The request pipeline as FlightDeck's own screens draw it: fifteen steps, seven gates, who signs each, and who may
 * see what. The same rules hold whether a person acts in FlightDeck or in Jira. Plain data and functions, no AI.
 *
 * Steps, signatures and permissions are the app's (FlightDeck src/domain/pipeline.ts and roles.ts). Keep the two in step.
 */

export const STEP_IDS = ['intake', 'h0', 'research', 'h1', 'spec', 'h2', 'branch', 'h3', 'build', 'h4', 'test', 'h5', 'h6', 'release', 'close'] as const;
export type StepId = (typeof STEP_IDS)[number];
/** Where a request can stand: at a step, or over. */
export const STAGES = ['intake', 'h0', 'research', 'h1', 'spec', 'h2', 'branch', 'h3', 'build', 'h4', 'test', 'h5', 'h6', 'release', 'closed', 'not_taken'] as const;
export type Stage = (typeof STAGES)[number];

export type GateId = 'H0' | 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'H6';

// ------------------------------------------------------------------ agents

/** The main agents that work the pipeline, by the id FlightDeck's Crew page uses. */
export const MAIN_AGENTS = ['intake', 'requirements', 'uxui', 'specs', 'devops', 'coding', 'testing', 'context-agent'] as const;
export type MainAgent = (typeof MAIN_AGENTS)[number];
/** The subagents that are a model of their own in Open WebUI. The others are plain code on this server. */
export const AI_SUBAGENTS = ['dup-finder', 'plain-writer', 'brd-check', 'mockup-maker', 'coding-engine', 'build-selfdiff', 'scan-explainer', 'release-scribe', 'hidden-test-writer', 'bug-repro', 'uat-guide', 'ctx-schematic'] as const;
export type AiSubagent = (typeof AI_SUBAGENTS)[number];
export type AgentId = MainAgent | AiSubagent;

const SUBS: ReadonlySet<string> = new Set(AI_SUBAGENTS);
/** The agent's own id in Open WebUI. */
export const modelOf = (agent: AgentId): string => (SUBS.has(agent) ? `fd-sub-${agent}` : `fd-${agent}`);
export const agentOfModel = (model: string): AgentId => model.replace(/^fd-(?:sub-)?/, '') as AgentId;

export const AGENT_NAME: Readonly<Record<AgentId, string>> = {
  intake: 'Intake', requirements: 'Requirements', uxui: 'UX/UI', specs: 'Specs & Architect', devops: 'AWS DevOps', coding: 'Coding', testing: 'Testing', 'context-agent': 'Context Agent',
  'dup-finder': 'Duplicate Finder', 'plain-writer': 'Plain Words', 'brd-check': 'BRD Readiness Check', 'mockup-maker': 'Mockup Maker', 'coding-engine': 'Coding Engine', 'build-selfdiff': 'Self-diff Check',
  'scan-explainer': 'Scan Explainer', 'release-scribe': 'Release Scribe', 'hidden-test-writer': 'Hidden Test Writer', 'bug-repro': 'Bug Reproducer', 'uat-guide': 'UAT Guide Writer', 'ctx-schematic': 'Schematic Writer',
};

// ------------------------------------------------------------------ steps and gates

export type Permission =
  | 'request.create' | 'request.viewAll' | 'request.hold' | 'request.pipelineSwitch'
  | 'gate.H0' | 'gate.H1' | 'gate.H2.business' | 'gate.H2.tech' | 'gate.H3' | 'gate.H4' | 'gate.H5.qa' | 'gate.H5.business' | 'gate.H6.dev' | 'gate.H6.manager'
  | 'cmd.build' | 'cmd.test' | 'agents.pause' | 'budget.setDept' | 'budget.setOrg' | 'budget.setAgent' | 'budget.view' | 'audit.view'
  | 'see.hiddenTests' | 'see.buildPrompts' | 'see.codeDiff';

export type SignatureKey = 'requester' | 'po' | 'business' | 'tech' | 'dev' | 'reviewer' | 'qa' | 'manager';
export interface Signature {
  key: SignatureKey;
  label: string;
  roles: readonly Role[];
  permission: Permission;
  /** Belongs to the person who asked, whatever their role. */
  asker?: boolean;
}

export interface StepInfo {
  label: string;
  kind: 'agent' | 'gate';
  gate?: GateId;
  signatures?: readonly Signature[];
  /** What a person can choose; the first one carries on. */
  options?: readonly string[];
  agents?: readonly MainAgent[];
  /** Usual minutes of agent work, for the progress bar only. */
  minutes?: number;
}

const DEVS: readonly Role[] = ['developer', 'tech_lead'];
export const STEP_INFO: Readonly<Record<Exclude<Stage, 'closed' | 'not_taken'>, StepInfo>> = {
  intake: { label: 'Capture the ask', kind: 'agent', agents: ['intake'], minutes: 1 },
  h0: { label: 'Requester picks the items', kind: 'gate', gate: 'H0', signatures: [{ key: 'requester', label: 'Requester', roles: ['requester'], permission: 'gate.H0', asker: true }], options: ['Submit picked items', 'Not now'] },
  research: { label: 'Research and file', kind: 'agent', agents: ['requirements'], minutes: 2 },
  h1: { label: 'Triage', kind: 'gate', gate: 'H1', signatures: [{ key: 'po', label: 'Product owner', roles: ['product_owner'], permission: 'gate.H1' }], options: ['Open it', 'Merge with existing', 'Close with a reason'] },
  spec: { label: 'Write the specs and mockup', kind: 'agent', agents: ['specs', 'uxui', 'testing'], minutes: 6 },
  h2: {
    label: 'Approve and push to JIRA', kind: 'gate', gate: 'H2', options: ['Approve', 'Ask for changes'],
    signatures: [
      { key: 'business', label: 'Product owner', roles: ['product_owner'], permission: 'gate.H2.business' },
      { key: 'tech', label: 'Tech lead', roles: ['tech_lead'], permission: 'gate.H2.tech' },
    ],
  },
  branch: { label: 'Prepare the branch', kind: 'agent', agents: ['devops', 'context-agent'], minutes: 2 },
  h3: { label: 'Choose how to build', kind: 'gate', gate: 'H3', signatures: [{ key: 'dev', label: 'Developer', roles: DEVS, permission: 'gate.H3' }], options: ['Way B: /agent build', 'Way A: I’ll build it'] },
  build: { label: 'Build', kind: 'agent', agents: ['coding'], minutes: 4 },
  h4: { label: 'Review, merge, scan gate', kind: 'gate', gate: 'H4', signatures: [{ key: 'reviewer', label: 'Reviewer (not the author)', roles: DEVS, permission: 'gate.H4' }], options: ['Approve and merge', 'Request changes'] },
  test: { label: 'Test in dev, promote to UAT', kind: 'agent', agents: ['testing'], minutes: 2 },
  h5: {
    label: 'Accept in UAT', kind: 'gate', gate: 'H5', options: ['Accept', 'Found a problem'],
    signatures: [
      { key: 'qa', label: 'QA', roles: ['qa'], permission: 'gate.H5.qa' },
      { key: 'business', label: 'Requester', roles: ['requester'], permission: 'gate.H5.business', asker: true },
    ],
  },
  h6: {
    label: 'Release to production', kind: 'gate', gate: 'H6', options: ['Release', 'Not yet'],
    signatures: [
      { key: 'dev', label: 'Developer', roles: DEVS, permission: 'gate.H6.dev' },
      { key: 'manager', label: 'Manager', roles: ['manager'], permission: 'gate.H6.manager' },
    ],
  },
  release: { label: 'Deploy and watch', kind: 'agent', agents: ['devops'], minutes: 2 },
};

export const isOver = (s: Stage): boolean => s === 'closed' || s === 'not_taken';
export const infoOf = (s: Stage): StepInfo | null => (s === 'closed' || s === 'not_taken' ? null : STEP_INFO[s]);
export const labelOf = (s: Stage): string => infoOf(s)?.label ?? (s === 'closed' ? 'Closed' : 'Not taken up');
/** Stages where an agent is due by itself. At h3 the Coding agent reads back its plan when it is asked to. */
export const AGENT_STAGES: readonly Stage[] = STAGES.filter((s) => infoOf(s)?.kind === 'agent');
export const gateStage = (gate: GateId): Stage => gate.toLowerCase() as Stage;

export const MAX_ATTEMPTS = 3;
/** How often the Testing agent sends code back by itself before a person has to look. */
export const MAX_AUTO_ROUNDS = 2;
/** An agent may stop to ask this often in one step. Then it goes on with assumptions and writes them down. */
export const MAX_QUESTIONS = 2;
export const JOB_BEAT_MS = 60_000;
/** A job silent for this long died (eg the server stopped while it was out). */
export const STALE_JOB_MS = 5 * 60_000;
/** Agent jobs a day: a runaway loop or a flood of Jira items stops here. */
export const MAX_RUNS_A_DAY = { all: 600, person: 300, request: 120 } as const;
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
  /** The super admin sits in this seat. It counts as the seat, and the audit log says who it really was. */
  superAdmin?: boolean;
}

export interface AskedBy {
  asked_by: number | null;
  asked_by_account: string | null;
}

export const isAsker = (actor: Pick<Actor, 'user' | 'account'>, r: AskedBy): boolean =>
  (actor.user !== null && r.asked_by === actor.user.id) || (actor.account !== undefined && r.asked_by_account === actor.account);

/** How the app names a person: their seat, or a mark of their own. */
export const personId = (a: Pick<Actor, 'user' | 'account'>): string => a.user?.personaId ?? (a.user ? `user-${a.user.id}` : a.account ? `jira-${a.account}` : 'people');

type SeatRole = Exclude<Role, 'super_admin'>;
export const ROLE_PERMISSIONS: Readonly<Record<SeatRole, readonly Permission[]>> = {
  requester: ['request.create', 'gate.H0', 'gate.H5.business'],
  product_owner: ['request.create', 'request.viewAll', 'request.hold', 'request.pipelineSwitch', 'gate.H1', 'gate.H2.business', 'budget.view'],
  developer: ['request.create', 'request.viewAll', 'request.pipelineSwitch', 'gate.H3', 'gate.H4', 'gate.H6.dev', 'cmd.build', 'cmd.test', 'see.buildPrompts', 'see.codeDiff'],
  tech_lead: ['request.create', 'request.viewAll', 'request.hold', 'request.pipelineSwitch', 'gate.H2.tech', 'gate.H3', 'gate.H4', 'cmd.build', 'cmd.test', 'budget.view', 'see.buildPrompts', 'see.codeDiff', 'audit.view'],
  qa: ['request.create', 'request.viewAll', 'gate.H5.qa', 'cmd.test', 'see.hiddenTests', 'see.codeDiff'],
  manager: ['request.create', 'request.viewAll', 'request.hold', 'gate.H6.manager', 'budget.view', 'see.codeDiff', 'audit.view'],
  head_of_tech: ['request.create', 'request.viewAll', 'request.hold', 'agents.pause', 'budget.view', 'budget.setOrg', 'budget.setDept', 'audit.view', 'see.hiddenTests', 'see.codeDiff'],
  finance: ['request.create', 'budget.view', 'budget.setDept', 'budget.setOrg', 'audit.view'],
  admin: ['request.create', 'request.viewAll', 'request.hold', 'request.pipelineSwitch', 'agents.pause', 'budget.view', 'budget.setAgent', 'audit.view', 'see.buildPrompts'],
  security: ['request.viewAll', 'request.hold', 'agents.pause', 'audit.view', 'see.hiddenTests', 'see.buildPrompts', 'see.codeDiff'],
  cloud: ['request.viewAll', 'audit.view', 'budget.view'],
};

export const has = (user: PublicUser, permission: Permission): boolean => user.role === 'super_admin' || ROLE_PERMISSIONS[user.role].includes(permission);
export const can = (actor: Pick<Actor, 'user'>, permission: Permission): boolean => actor.user !== null && has(actor.user, permission);
export const canSeeAll = (user: PublicUser): boolean => has(user, 'request.viewAll');
export const canSee = (user: PublicUser, askedBy: number | null): boolean => canSeeAll(user) || (askedBy !== null && askedBy === user.id);
export const rolesWith = (permission: Permission): SeatRole[] => (Object.keys(ROLE_PERMISSIONS) as SeatRole[]).filter((r) => ROLE_PERMISSIONS[r].includes(permission));

// ------------------------------------------------------------------ what was made, and the walls around it

export const DOC_KINDS = [
  'candidates', 'tdrf_item', 'brd', 'mockup', 'spec', 'acceptance', 'hidden_tests', 'test_plan', 'context_pack', 'branch',
  'code_diff', 'agent_prompts', 'scan_summary', 'test_report', 'uat_guide', 'release_notes', 'rollback_point',
] as const;
export type DocKind = (typeof DOC_KINDS)[number];

/** The permission a wall asks for. Everything else is open to whoever sees the request. */
export const WALL: Readonly<Partial<Record<DocKind, Permission>>> = { hidden_tests: 'see.hiddenTests', agent_prompts: 'see.buildPrompts', code_diff: 'see.codeDiff' };
export const seesDoc = (user: PublicUser, kind: DocKind): boolean => {
  const needs = WALL[kind];
  return needs === undefined || has(user, needs);
};

// ------------------------------------------------------------------ refusing

/** A no, worded for the person: the page shows it, or FlightDeck replies with it in Jira. */
export class Refused extends Error {
  override name = 'Refused';
  constructor(
    readonly code: 'forbidden' | 'stale' | 'bad_request' | 'not_found' | 'daily_cap',
    message: string,
    /** Tried to approve their own work. */
    readonly own = false,
  ) {
    super(message);
  }
}

const unlinked = (a: Actor): string => (a.via === 'jira' && a.user === null ? ' This Jira account is not linked to a FlightDeck seat; the super admin links Jira accounts in FlightDeck.' : '');

export function assertCan(actor: Actor, permission: Permission, what: string): void {
  if (!can(actor, permission)) throw new Refused('forbidden', `${what}${unlinked(actor)}`);
}

// ------------------------------------------------------------------ signing a gate

export interface Approval {
  signatureKey: SignatureKey;
  personaId: string;
  name: string;
  role: Role;
  at: number;
  choice: string;
  note?: string;
}
export interface AtGate extends AskedBy {
  stage: Stage;
  approvals: readonly Approval[];
  /** Who built it: the seat that asked the Coding agent, or built it by hand. */
  builder: string | null;
  asker_id: string;
}

const words = (sigs: readonly Signature[]): string => sigs.map((g) => g.label).join(' + ');

/** Which signature this person may give now. Throws the reason when there is none. */
export function signatureFor(r: AtGate, actor: Actor): Signature {
  const info = infoOf(r.stage);
  if (!info?.gate || !info.signatures) throw new Refused('stale', `This request is not waiting for a decision. It is at “${labelOf(r.stage)}”.`);
  const me = personId(actor);
  const asked = isAsker(actor, r);
  const open = info.signatures.filter((g) => !r.approvals.some((a) => a.signatureKey === g.key));
  const role = actor.user?.role;
  // Two names on a gate are two people: one who already signed here never gives the other signature too.
  const signedBefore = r.approvals.some((a) => a.personaId === me);
  const mine = signedBefore ? undefined : actor.user?.superAdmin ? open[0] : open.find((g) => (g.asker && asked) || (role !== undefined && !g.asker && (g.roles as readonly string[]).includes(role) && can(actor, g.permission)) || standsIn(g, actor, asked, r));
  if (!mine) {
    if (signedBefore) throw new Refused('stale', `Your signature is in already. Waiting for ${words(open)}.`);
    if (open.length > 0 && open.every((g) => g.asker)) throw new Refused('forbidden', `Only the person who asked for it can do this.${unlinked(actor)}`);
    throw new Refused('forbidden', `${info.gate} needs ${words(open)}.${unlinked(actor)}`);
  }
  if (info.gate === 'H4' && me === r.builder) throw new Refused('forbidden', 'You built this. Nobody approves their own work: the review moves to the next reviewer.', true);
  if (info.gate === 'H5' && mine.key === 'qa' && me === r.builder) throw new Refused('forbidden', 'Nobody certifies work they built.', true);
  return mine;
}

/** QA asked for it and signs as QA: then a product owner gives the business side's yes, so two people still look. */
const standsIn = (g: Signature, actor: Actor, asked: boolean, r: AtGate): boolean =>
  g.asker === true && !asked && actor.user?.role === 'product_owner' && r.approvals.some((a) => a.signatureKey === 'qa' && a.role === 'qa' && a.personaId === r.asker_id);
