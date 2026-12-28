import type { Queryable } from '../db/db.js';
import { addAudit, addEvent, type MsgType, type NewAudit, type NewEvent, type RequestPatch, type RequestRow } from './deliveryRepo.js';
import { AGENT_NAME, personId, type Actor, type AgentId } from './deliveryRules.js';

/** Messages of the case file, from whoever says them. Everything that happens to a request leaves one. */

type More = Partial<Pick<NewEvent, 'kind' | 'tech' | 'fromStage' | 'toStage' | 'data' | 'tellJira' | 'feed'>> & { to?: string };
type About = Pick<RequestRow, 'id'>;

/** Context Agent already says what it is. */
export const agentName = (a: AgentId): string => (/agent$/i.test(AGENT_NAME[a]) ? AGENT_NAME[a] : `${AGENT_NAME[a]} agent`);

export const agentSays = (tx: Queryable, r: About, agent: AgentId, type: MsgType, text: string, o: More = {}): Promise<void> =>
  addEvent(tx, r.id, { kind: 'message', to: 'fc', ...o, type, text, from: agent, name: agentName(agent), actor: 'agent' });

export const controlSays = (tx: Queryable, r: About, type: MsgType, to: string, text: string, o: Omit<More, 'to'> = {}): Promise<void> =>
  addEvent(tx, r.id, { kind: 'message', ...o, type, to, text, from: 'fc', name: 'Flight Control', actor: 'flight_control' });

export const personSays = (tx: Queryable, r: About, who: Actor, type: MsgType, text: string, o: More = {}): Promise<void> =>
  addEvent(tx, r.id, {
    kind: 'message', to: 'fc', tellJira: who.via === 'flightdeck', ...o, type, text, from: personId(who), name: who.name, actor: who,
    data: { ...o.data, ...(who.superAdmin ? { superAdmin: true } : {}) },
  });

export const auditPerson = (tx: Queryable, who: Actor, a: Omit<NewAudit, 'actor' | 'actorKind' | 'role'>): Promise<void> =>
  addAudit(tx, {
    ...a, actor: personId(who), actorKind: 'person', ...(who.user ? { role: who.user.role } : {}),
    detail: [a.detail, who.superAdmin ? 'Done by the super admin in this seat.' : '', who.via === 'jira' ? 'In Jira.' : ''].filter(Boolean).join(' '),
  });

/** The request is free for the next job, and earlier failures are forgotten. */
export const FREE = { busy_since: null, busy_token: null, attempts: 0, last_error: null, jira_dirty: true } as const satisfies RequestPatch;

/** One, two and three. */
export const inWords = (items: readonly string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}` : (items[0] ?? ''));

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
export const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
