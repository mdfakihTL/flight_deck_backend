import type { PublicUser } from '../users/usersRepo.js';
import type { Role } from '../users/seats.js';
import { DECIDE_ROLES } from '../architecture/archRules.js';

/**
 * Who may do what with POA's requests. FlightDeck's app decides who sees which screen and button; the server
 * decides again here, because hiding a button is a convenience, never the security.
 *
 * The permission names and each role's grants are the app's own (FlightDeck src/domain/roles.ts,
 * DEFAULT_PERMISSIONS); only the ones POA's decisions need are copied here. Keep the two in step.
 */

export type PoaPermission =
  | 'request.create' | 'request.viewAll' | 'request.hold'
  | 'gate.H1' | 'gate.H2.business' | 'gate.H2.tech' | 'gate.H3' | 'gate.H4' | 'gate.H5.qa' | 'gate.H5.business'
  | 'level.L3';

export const ROLE_PERMISSIONS: Readonly<Record<Exclude<Role, 'super_admin'>, readonly PoaPermission[]>> = {
  requester: ['request.create', 'gate.H5.business'],
  product_owner: ['request.create', 'request.viewAll', 'request.hold', 'gate.H1', 'gate.H2.business'],
  developer: ['request.create', 'request.viewAll', 'gate.H3', 'gate.H4'],
  tech_lead: ['request.create', 'request.viewAll', 'request.hold', 'gate.H2.tech', 'gate.H3', 'gate.H4'],
  qa: ['request.create', 'request.viewAll', 'gate.H5.qa'],
  manager: ['request.create', 'request.viewAll', 'request.hold', 'level.L3'],
  head_of_tech: ['request.create', 'request.viewAll', 'request.hold', 'level.L3'],
  finance: ['request.create'],
  admin: ['request.create', 'request.viewAll', 'request.hold'],
  security: ['request.viewAll', 'request.hold'],
  cloud: ['request.viewAll'],
};

export function has(user: PublicUser, permission: PoaPermission): boolean {
  if (user.superAdmin || user.role === 'super_admin') return true;
  return ROLE_PERMISSIONS[user.role]?.includes(permission) ?? false;
}

/** A decision POA waits for, as FlightDeck names it: who may take it and why. */
export interface DecisionRule {
  /** Plain words for the page: who decides this. */
  who: string;
  /** The person who asked may answer it themselves. */
  asker: boolean;
  /** Or anyone holding one of these. */
  anyOf: readonly PoaPermission[];
  /** Or anyone in one of these seats (for decisions no permission describes). */
  roles?: readonly Role[];
  /** An approval: the person who asked may not take it on their own request (the super admin excepted). */
  notAsker?: boolean;
}

const ABOUT_THE_REQUEST: DecisionRule = { who: 'The person who asked, or a product owner', asker: true, anyOf: ['gate.H1'] };

/**
 * Every kind of question POA and the team pipeline ask. Team questions (scope, project, ...) come from
 * /team-questions; the others are POA's own gates (/questions). An unknown kind is for the super admin only,
 * so a new kind in POA never opens up to everyone by accident.
 */
export const DECISION_RULES: Readonly<Record<string, DecisionRule>> = {
  // what the request is: the asker knows best, a product owner triages
  scope: ABOUT_THE_REQUEST,
  project: ABOUT_THE_REQUEST,
  existing: ABOUT_THE_REQUEST,
  clarification: ABOUT_THE_REQUEST,
  intake_review: ABOUT_THE_REQUEST,
  deliverables: ABOUT_THE_REQUEST,
  agent_question: { who: 'The person who asked, a product owner or a tech lead', asker: true, anyOf: ['gate.H1', 'gate.H2.tech'] },
  // approvals: never the asker alone
  plan_approval: { who: 'A product owner or a tech lead (H2), not the person who asked', asker: false, notAsker: true, anyOf: ['gate.H2.business', 'gate.H2.tech'] },
  // the same people as the Architecture screen's sign-off (archRules DECIDE_ROLES): not a manager
  arch_approval: { who: 'A tech lead or the Head of Technology, not the person who asked', asker: false, notAsker: true, anyOf: [], roles: DECIDE_ROLES },
  jira_confirm: { who: 'A product owner or a tech lead, not the person who asked', asker: false, notAsker: true, anyOf: ['gate.H1', 'gate.H2.tech'] },
  design_review: { who: 'A product owner (H2, business), not the person who asked', asker: false, notAsker: true, anyOf: ['gate.H2.business'] },
  blocked_task: { who: 'A developer or a tech lead', asker: false, anyOf: ['gate.H3', 'gate.H4'] },
  manual_verification: { who: 'QA, or the person who asked (H5)', asker: true, anyOf: ['gate.H5.qa'] },
  // testing with the Delulu Testing Agent on Open WebUI: QA takes it; the agent's own report closes it
  test_task: { who: 'QA (H5) or a tech lead', asker: false, anyOf: ['gate.H5.qa', 'gate.H2.tech'] },
  // the Architecture agent's questions (through Open WebUI): the developers who know the code, or a tech lead
  arch_question: { who: 'A developer or a tech lead', asker: false, anyOf: ['gate.H3', 'gate.H4', 'gate.H2.tech'] },
};

const UNKNOWN_KIND: DecisionRule = { who: 'The super admin', asker: false, anyOf: [] };

export const ruleFor = (kind: string): DecisionRule => DECISION_RULES[kind] ?? UNKNOWN_KIND;

export function canDecide(user: PublicUser, kind: string, askerId: number | null): boolean {
  if (user.superAdmin) return true;
  const rule = ruleFor(kind);
  const asked = askerId !== null && user.id === askerId;
  if (rule.notAsker && asked) return false;
  if (rule.asker && asked) return true;
  return rule.anyOf.some((p) => has(user, p)) || (rule.roles?.includes(user.role) ?? false);
}

export const canRaise = (user: PublicUser): boolean => has(user, 'request.create');

export const canSeeAll = (user: PublicUser): boolean => has(user, 'request.viewAll');

export const canSee = (user: PublicUser, askerId: number | null): boolean => canSeeAll(user) || (askerId !== null && user.id === askerId);

export const canCancel = (user: PublicUser, askerId: number | null): boolean =>
  has(user, 'request.hold') || (askerId !== null && user.id === askerId);
