import type { Db } from '../db/db.js';
import { loadWords, runLoad, runSmoke, smokeWords } from '../checks/run.js';
import type { Fetch } from '../radar/upstream.js';
import { insertCheck } from './codeRepo.js';
import { findRequest, listDocs } from './deliveryRepo.js';
import { assertCan, Refused, type Actor, type Stage } from './deliveryRules.js';
import { hiddenOf } from './jobs/finish.js';
import { makeDoc } from './jobs/job.js';
import { assertOpen, change } from './moves.js';
import { agentSays, auditPerson, personSays } from './say.js';

/** /agent test: the smoke and load test of a test site that is set up on the server. The Test Runner, plain code. */

export type Scope = 'smoke' | 'load' | 'all';
const WHEN: readonly Stage[] = ['h4', 'test', 'h5', 'h6', 'release'];

export function siteChecks(db: Db, sites: readonly string[], fetchSite: Fetch): (id: string, who: Actor, scope: Scope) => Promise<void> {
  // One at a time from this server, so two tests never measure each other.
  let busy = false;
  return async (id, who, scope) => {
    assertCan(who, 'cmd.test', 'Only QA, developers and tech leads command the Testing agent.');
    const r = await findRequest(db, id);
    if (!r) throw new Refused('not_found', 'No such request.');
    assertOpen(r);
    if (!WHEN.includes(r.stage)) throw new Refused('stale', '/agent test works once the change is built.');
    const site = sites[0];
    if (!site) throw new Refused('bad_request', 'No test site is connected to FlightDeck yet, so there is nothing to run. Whoever runs the server adds its address (CHECK_TARGETS).');
    const plan = hiddenOf(await listDocs(db, id));
    if (busy) throw new Refused('stale', 'Another test is running. Try again in half a minute.');
    busy = true;
    try {
      const smoke = scope === 'load' ? null : await runSmoke(fetchSite, site, plan?.smoke ?? [{ name: 'The first page opens', path: '/', expect_status: 200, expect_text: '' }]);
      const load = scope === 'smoke' ? null : await runLoad(fetchSite, site, plan?.load ?? { paths: ['/'], users: 5, seconds: 10, p95_ms: 1_000, max_error_rate: 0.01, why: 'A usual start.' });
      const said = [smoke ? smokeWords(site, smoke) : '', load ? loadWords(site, load) : ''].filter(Boolean);
      await change(db, id, async (tx, now) => {
        await personSays(tx, now, who, 'COMMAND', `/agent test ${scope}`, { to: 'testing', kind: 'command' });
        if (smoke) await insertCheck(tx, id, { kind: 'smoke', target: site, passed: smoke.passed, result: smoke, runBy: who.name });
        if (load) await insertCheck(tx, id, { kind: 'load', target: site, passed: load.passed, result: load, runBy: who.name });
        const before = (await listDocs(tx, id)).find((d) => d.kind === 'test_report' && d.status !== 'superseded');
        await makeDoc(tx, now, 'test_report', 'testing', [`# /agent test ${scope}`, ...said, ...(before ? ['---', before.body] : [])].join('\n\n'), said.join(' '));
        await agentSays(tx, now, 'testing', 'DONE', said.join(' '), { kind: 'site_checked', tellJira: true });
        await auditPerson(tx, who, { action: `/agent test ${scope}`, target: id, result: 'ok', level: scope === 'smoke' ? 0 : 2 });
      });
    } finally {
      busy = false;
    }
  };
}
