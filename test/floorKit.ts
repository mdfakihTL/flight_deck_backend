import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../src/app.js';
import type { Db } from '../src/db/db.js';
import type { floorNow, RequestItem } from '../src/delivery/view.js';
import type { Role } from '../src/users/seats.js';
import { ASKED, fakeChat, type FakeChat } from './deliveryFakes.js';
import { addUser, call, login, testApp, testDb, type Answer } from './helpers.js';

/** A running floor with every seat signed in, and short words for what people do on it. */

export const SEATS: Readonly<Record<string, Role>> = { asha: 'requester', rohan: 'product_owner', kabir: 'developer', farah: 'tech_lead', ishita: 'qa', vikram: 'manager', neha: 'finance', sam: 'admin', superadmin: 'super_admin' };
export type Seat = 'asha' | 'rohan' | 'kabir' | 'farah' | 'ishita' | 'vikram' | 'neha' | 'sam' | 'superadmin';
type Floor = Awaited<ReturnType<typeof floorNow>>;
export type Full = Answer<{ request: RequestItem; names: Record<string, string> }>;

export interface Kit {
  app: FastifyInstance;
  db: Db;
  chat: FakeChat;
  /** One POST as a person, then every agent that is due works until it is people's turn. */
  act: (who: Seat, id: string, path: string, body?: object, as?: string) => Promise<Full>;
  /** The same, and it has to be taken. */
  ok: (who: Seat, id: string, path: string, body?: object, as?: string) => Promise<RequestItem>;
  raise: (who?: Seat, body?: object) => Promise<RequestItem>;
  see: (who: Seat, id: string) => Promise<RequestItem>;
  floor: (who: Seat, as?: string) => Promise<Floor>;
  gate: (who: Seat, id: string, choice: string, note?: string) => Promise<RequestItem>;
  tryGate: (who: Seat, id: string, choice: string, note?: string) => Promise<Full>;
  /** Walks a new request to a step, everybody saying yes. */
  to: (step: 'h0' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'live') => Promise<RequestItem>;
  tokens: Record<Seat, string>;
}

export async function floorKit(deps: Partial<AppDeps> = {}, chat: FakeChat = fakeChat()): Promise<Kit> {
  const db = deps.db ?? (await testDb());
  for (const [username, role] of Object.entries(SEATS)) await addUser(db, { username, password: 'a long password', role, displayName: username.charAt(0).toUpperCase() + username.slice(1) });
  const app = await testApp({ openWebUI: chat, delivery: { retryDelayMs: 0 }, ...deps, db });
  const tokens = Object.fromEntries(await Promise.all(Object.keys(SEATS).map(async (u) => [u, await login(app, u, 'a long password')]))) as Record<Seat, string>;
  const headers = (as?: string): { headers?: Record<string, string> } => (as ? { headers: { 'x-flightdeck-seat': as } } : {});
  const act: Kit['act'] = async (who, id, path, body = {}, as) => {
    const r = await call<{ request: RequestItem; names: Record<string, string> }>(app, 'POST', `/api/floor/requests/${id}/${path}`, { token: tokens[who], body, ...headers(as) });
    await app.delivery.settle();
    return r;
  };
  const see: Kit['see'] = async (who, id) => {
    const r = await call<{ request: RequestItem }>(app, 'GET', `/api/floor/requests/${id}`, { token: tokens[who] });
    if (!r.body.data) throw new Error(`${who} cannot see ${id}: ${JSON.stringify(r.body)}`);
    return r.body.data.request;
  };
  const ok: Kit['ok'] = async (who, id, path, body, as) => {
    const r = await act(who, id, path, body, as);
    if (r.status !== 200) throw new Error(`${path} by ${who}: ${JSON.stringify(r.body)}`);
    return see('rohan', id);
  };
  const tryGate: Kit['tryGate'] = async (who, id, choice, note = '') => {
    const now = await see('rohan', id);
    return act(who, id, 'gate', { choice, note, gate: now.stepId.toUpperCase(), since: now.stepStartedAt });
  };
  const gate: Kit['gate'] = async (who, id, choice, note) => {
    const r = await tryGate(who, id, choice, note);
    if (r.status !== 200) throw new Error(`${choice} by ${who}: ${JSON.stringify(r.body)}`);
    return see('rohan', id);
  };
  const raise: Kit['raise'] = async (who = 'asha', body = {}) => {
    const r = await call<{ request: RequestItem }>(app, 'POST', '/api/floor/requests', { token: tokens[who], body: { text: ASKED, channel: 'gchat', dept: 'ops', projects: ['fees_api'], ...body } });
    if (!r.body.data) throw new Error(JSON.stringify(r.body));
    await app.delivery.settle();
    return see('rohan', r.body.data.request.id);
  };
  const to: Kit['to'] = async (step) => {
    let r = await raise();
    const { id } = r;
    if (step === 'h0') return r;
    r = await ok('asha', id, 'pick', { ids: (r.candidates ?? []).map((c) => c.id) });
    if (step === 'h1') return r;
    r = await gate('rohan', id, 'Open it');
    if (step === 'h2') return r;
    await gate('rohan', id, 'Approve');
    r = await gate('farah', id, 'Approve');
    if (step === 'h3') return r;
    await ok('kabir', id, 'build');
    r = await ok('kabir', id, 'confirm');
    if (step === 'h4') return r;
    r = await gate('farah', id, 'Approve and merge');
    if (step === 'h5') return r;
    await gate('ishita', id, 'Accept');
    r = await gate('asha', id, 'Accept');
    if (step === 'h6') return r;
    await gate('kabir', id, 'Release');
    return gate('vikram', id, 'Release');
  };
  return { app, db, chat, act, ok, raise, see, gate, tryGate, to, tokens, floor: async (who, as) => (await call<Floor>(app, 'GET', '/api/floor', { token: tokens[who], ...headers(as) })).body.data as Floor };
}
