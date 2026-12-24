import { z } from 'zod';
import type { Db } from '../db/db.js';
import { addAudit } from './deliveryRepo.js';
import { assertCan, MAIN_AGENTS, personId, Refused, type Actor } from './deliveryRules.js';
import { DEPTS, floorSettings, saveSetting } from './money.js';
import { agentName } from './say.js';

/** What people set for the whole floor: agents on pause, ceilings, and the departments' AI budgets. */

const Dept = z.enum(DEPTS);
const Agent = z.enum(MAIN_AGENTS, 'Only an agent that works the pipeline can be changed here.');
const Money = z.number().min(0).max(100_000_000).transform(Math.round);
export const SettingBody = z.discriminatedUnion('what', [
  z.object({ what: z.literal('agent_paused'), agent: Agent, paused: z.boolean() }),
  z.object({ what: z.literal('agent_ceiling'), agent: Agent, daily: Money, perJob: Money.optional() }),
  z.object({ what: z.literal('dept_budget'), dept: Dept, monthly: Money }),
  z.object({ what: z.literal('dept_policy'), dept: Dept, policy: z.enum(['pause_non_urgent', 'ask_head', 'soft_limit']) }),
  z.object({ what: z.literal('request_cap'), dept: Dept, cap: Money }),
  z.object({ what: z.literal('org_cap'), monthly: Money }),
  z.object({ what: z.literal('top_up'), dept: Dept, amount: Money }),
  z.object({ what: z.literal('decide_top_up'), dept: Dept, approve: z.boolean() }),
]);
export type Setting = z.output<typeof SettingBody>;

const rupees = (n: number): string => `₹${n.toLocaleString('en-IN')}`;

export async function changeSetting(db: Db, who: Actor, s: Setting): Promise<void> {
  await db.transaction(async (tx) => {
    // One change at a time, so two people never save over each other.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('floor_settings'))");
    const now = await floorSettings(tx);
    const done = async (key: string, value: object, action: string, result: 'ok' | 'pending' = 'ok'): Promise<void> => {
      await saveSetting(tx, key, value, who.name);
      await addAudit(tx, { actor: personId(who), actorKind: 'person', ...(who.user ? { role: who.user.role } : {}), action, result, ...(who.superAdmin ? { detail: 'Done by the super admin in this seat.' } : {}) });
    };
    const money = (what: string): void => assertCan(who, 'budget.setDept', `Finance or the Head of Technology sets ${what}.`);
    switch (s.what) {
      case 'agent_paused':
        assertCan(who, 'agents.pause', 'The pipeline owner, Head of Tech or Security can pause agents.');
        return done(`agent:${s.agent}`, { ...now.agents[s.agent], paused: s.paused }, `${agentName(s.agent)} → ${s.paused ? 'paused' : 'live'}`);
      case 'agent_ceiling':
        assertCan(who, 'budget.setAgent', 'The pipeline owner sets agent ceilings.');
        return done(`agent:${s.agent}`, { ...now.agents[s.agent], dailyCeiling: s.daily, ...(s.perJob !== undefined ? { perJobCap: s.perJob } : {}) }, `Set the daily ceiling of the ${agentName(s.agent)} to ${rupees(s.daily)}`);
      case 'dept_budget':
        money('department budgets');
        return done(`dept:${s.dept}`, { ...now.depts[s.dept], monthly: s.monthly }, `Set ${s.dept} AI budget ${rupees(now.depts[s.dept].monthly)} → ${rupees(s.monthly)} a month`);
      case 'dept_policy':
        money('what happens at 100%');
        return done(`dept:${s.dept}`, { ...now.depts[s.dept], policy: s.policy }, `Set ${s.dept} policy at 100%: ${s.policy}`);
      case 'request_cap':
        money('request caps');
        return done(`dept:${s.dept}`, { ...now.depts[s.dept], requestCap: s.cap }, `Set ${s.dept} per-request cap to ${rupees(s.cap)}`);
      case 'org_cap':
        assertCan(who, 'budget.setOrg', 'Only Finance or the Head of Technology sets the company cap.');
        return done('org', { monthlyCap: s.monthly }, `Set company AI cap to ${rupees(s.monthly)}`);
      case 'top_up':
        assertCan(who, 'budget.view', 'Your seat cannot ask for a top-up.');
        return done(`dept:${s.dept}`, { ...now.depts[s.dept], topUp: { amount: s.amount, by: personId(who), at: Date.now(), status: 'pending' } }, `Asked for a ${rupees(s.amount)} top-up for ${s.dept}`, 'pending');
      case 'decide_top_up': {
        money('top-ups');
        const d = now.depts[s.dept];
        if (d.topUp?.status !== 'pending') throw new Refused('stale', 'This top-up was answered already.');
        return done(`dept:${s.dept}`, { ...d, monthly: s.approve ? d.monthly + d.topUp.amount : d.monthly, topUp: { ...d.topUp, status: s.approve ? 'approved' : 'rejected' } }, `${s.approve ? 'Approved' : 'Refused'} ${rupees(d.topUp.amount)} top-up for ${s.dept}`);
      }
    }
  });
}
