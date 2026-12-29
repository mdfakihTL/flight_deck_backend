import type { Db, Queryable } from '../db/db.js';
import { cleanText } from '../radar/contextRules.js';
import { cleanField } from '../radar/memoryRules.js';
import type { Role } from '../users/seats.js';
import { askCode } from './codeRepo.js';
import {
  addAudit, docCardsOf, dropOpenQuestions, findRequest, insertRequest, listQuestions, listStories, openQuestions, patchRequest, raisedToday, saveAnswer, supersedeDocs, updateStory,
  type Candidate, type Channel, type Priority, type RequestPatch, type RequestRow, type StoryRow,
} from './deliveryRepo.js';
import {
  assertCan, can, infoOf, isAsker, isOver, labelOf, MAX_ATTEMPTS, MAX_RAISES_A_DAY, personId, Refused, signatureFor, type Actor, type Approval, type DocKind, type GateId, type Stage, type StoryStatus,
} from './deliveryRules.js';
import { buildWords, isInTheWay } from './builds.js';
import { buildNow, seriousNow } from './facts.js';
import { BUILD_FAILS, FAILING_OPTIONS, FAILS_OPTIONS, IS_LIVE, LIVE_OPTIONS, MERGED, MERGED_OPTIONS, STILL_FAILING, WAITS_FOR_BUILD, WHY_IT_WAITS } from './jobs/finish.js';
import { assertOpen, change, close, enter, fixesOf, sendBack, withDone } from './moves.js';
import { CODE_HOME } from './projects.js';
import { RUNS_ON } from './runsOn.js';
import { agentSays, auditPerson, controlSays, cut, FREE, personSays, plural } from './say.js';

/**
 * Everything a person can do to a request. The app and Jira both come through here, so a click and a comment meet the
 * same rules, change the same rows and leave the same line in the case file. Each is one transaction, with the
 * request locked.
 */

const MIN_NOTE = 3;
/** "Good" is no reason to merge something the security reading warns about. */
const MIN_REASON = 10;
const words = (s: string | undefined, max = 4_000): string => cleanText(s ?? '').text.slice(0, max);
const touched = (r: RequestRow, who: Actor): string[] => [...new Set([...r.touched_by, personId(who)])];
const by = (who: Actor): { id: number | null; name: string } => ({ id: who.user?.id ?? null, name: who.name });
const titleFrom = (text: string): string => cut(cleanField(text).replace(/^(hi|hello|hey|dear)\b[^,.!:]{0,40}[,.!:]\s*/i, '').replace(/[.?!]+$/, '') || 'A new request', 90);

// ------------------------------------------------------------------ raise

export interface GivenRaise {
  text: string;
  /** Its name, when the person gave one (an item in Jira has one). */
  title?: string;
  channel: Channel;
  priority: Priority;
  projects: readonly string[];
  dept: string;
  /** Makes raising the same thing twice a no-op (a double click, or a Jira item seen twice). */
  key?: string | null;
}

export async function raise(db: Db, who: Actor, g: GivenRaise): Promise<{ request: RequestRow; created: boolean }> {
  // Making an item in the Jira project is asking; only a seat that is linked is held to its FlightDeck rights.
  if (who.via === 'flightdeck' || who.user) assertCan(who, 'request.create', 'Your seat cannot raise requests.');
  const { text, masked } = cleanText(g.text);
  if (text.length < 8) throw new Refused('bad_request', 'Say what you need in a few words.');
  const source = text.slice(0, 120_000);
  const title = g.title ? cleanField(g.title).slice(0, 200) || titleFrom(source) : titleFrom(source.split('\n')[0] ?? source);
  return db.transaction(async (tx) => {
    const { row, created } = await insertRequest(tx, {
      title, source, origin: who.via, askedBy: who.user?.id ?? null, askedByName: who.name, askerId: personId(who), channel: g.channel, priority: g.priority, dept: g.dept, projects: g.projects, piiRemoved: masked, key: g.key ?? null,
      ...(who.account ? { askedByAccount: who.account } : {}),
    });
    if (!created) return { request: row, created };
    // Counted with this one in it; a refusal takes it back.
    const today = await raisedToday(tx, row);
    if (today.person > MAX_RAISES_A_DAY.person) throw new Refused('daily_cap', `One person can raise ${MAX_RAISES_A_DAY.person} requests a day, and that is reached. Try again tomorrow.`);
    if (today.all > MAX_RAISES_A_DAY.all) throw new Refused('daily_cap', `${MAX_RAISES_A_DAY.all} requests were raised today, which is the limit. Try again tomorrow.`);
    await personSays(tx, row, who, 'NOTE', `“${cut(source, 1_800)}”`, { to: 'intake', kind: 'raised', toStage: 'intake', tellJira: false, tech: masked ? `pii_shield: ${plural(masked, 'personal detail')} removed (E1)` : 'pii_shield: nothing found', feed: { tone: 'person', text: `${who.name} asked: ${title}. Intake is on it.` } });
    if (masked) await addAudit(tx, { actor: 'pii-shield', actorKind: 'system', action: `Removed ${plural(masked, 'personal detail')} at intake`, target: row.id, result: 'ok', control: 'E1', detail: 'Removed before anything was stored, sent to a model or indexed.' });
    await controlSays(tx, row, 'HANDOFF', 'intake', 'Hand-off: sort this message and check each need against what exists.', { kind: 'entered', toStage: 'intake', tech: `type: HANDOFF\ncase: ${row.id}\nto: intake` });
    return { request: row, created };
  });
}

// ------------------------------------------------------------------ H0: pick

/** All of them as one request: the message keeps its title, and the list says what was picked. */
const asOne = (r: RequestRow, all: readonly Candidate[]): Pick<RequestRow, 'source_text' | 'source_version'> => ({ source_text: `Asked for in this one request:\n${all.map((c, n) => `${n + 1}. ${c.text}`).join('\n')}\n\nFrom the message:\n${r.source_text}`, source_version: r.source_version + 1 });

/** The requester ticks needs. The first new one goes on here; each other one gets a case file of its own, unless they stay `together`. Returns the new ids. */
export async function pick(db: Db, id: string, who: Actor, pickedIds: readonly string[], together = false): Promise<string[]> {
  return change(db, id, async (tx, r) => {
    assertOpen(r);
    if (r.stage !== 'h0') throw new Refused('stale', `There is nothing to pick. This request is at “${labelOf(r.stage)}”.`);
    const sig = signatureFor(r, who);
    if (pickedIds.some((p) => !r.candidates.some((c) => c.id === p))) throw new Refused('stale', 'These items changed since the page loaded. Reload to see the latest.');
    const chosen = r.candidates.filter((c) => pickedIds.includes(c.id));
    // Ticking what exists says it is not enough: then it is taken up like the rest.
    const file = chosen.filter((c) => c.tag !== 'requested');
    const joined = chosen.filter((c) => c.tag === 'requested');
    const candidates = r.candidates.map((c) => ({ ...c, picked: pickedIds.includes(c.id) }));
    await patchRequest(tx, id, { candidates });
    for (const c of r.candidates.filter((x) => x.tag === 'exists' && !pickedIds.includes(x.id))) await agentSays(tx, r, 'intake', 'NOTE', `Already exists: ${c.evidence}`, { to: r.asker_id });
    for (const c of joined) {
      await agentSays(tx, r, 'intake', 'NOTE', `Joined the existing request: ${c.evidence}`, { to: r.asker_id });
      const other = c.joins ? await findRequest(tx, c.joins) : null;
      if (other) await controlSays(tx, other, 'NOTE', 'people', `Somebody else asked for this too (${r.id}).`, { kind: 'asked_again', data: { by: r.id } });
    }
    const audit = { action: 'H0 · picked items', target: r.id, result: 'ok' as const };
    const [first, ...rest] = file;
    if (!first) {
      await auditPerson(tx, who, audit);
      const same = joined[0]?.joins;
      await close(tx, r, { stage: chosen.length ? 'closed' : 'not_taken', outcome: joined.length ? `Joined ${joined.map((c) => c.joins).join(', ')}` : 'Nothing new to file', text: joined.length ? 'Joined what was asked for already. News about it goes there.' : 'Nothing was taken up.', ...(same ? { duplicateOf: same } : {}) });
      return [];
    }
    const many = file.length > 1;
    const asOneRequest = together && many;
    await personSays(tx, r, who, 'DECISION', `Picked${asOneRequest ? ', and kept together in one request' : ''}: ${file.map((c) => `“${cut(c.text, 90)}”`).join(', ')}.`, { kind: 'signed', tech: `gate: H0\nsignature: ${sig.key}` });
    await auditPerson(tx, who, audit);
    const made: string[] = [];
    if (asOneRequest) {
      await enter(tx, r, 'research', { touched_by: touched(r, who), ...asOne(r, file) });
      return made;
    }
    for (const c of rest) made.push(await split(tx, r, c));
    await enter(tx, r, 'research', { touched_by: touched(r, who), ...(many || r.candidates.length > 1 ? { title: titleFrom(first.text), source_text: `${first.text}\n\nFrom the message:\n${r.source_text}`, source_version: r.source_version + 1 } : {}) });
    return made;
  });
}

async function split(tx: Queryable, r: RequestRow, c: Candidate): Promise<string> {
  const { row } = await insertRequest(tx, {
    title: titleFrom(c.text), source: `${c.text}\n\nFrom the message:\n${r.source_text}`, origin: r.origin, askedBy: r.asked_by, askedByName: r.asked_by_name, askerId: r.asker_id, channel: r.channel, priority: r.priority, dept: r.dept, projects: r.projects,
    piiRemoved: 0, key: `split:${r.id}:${c.id}`, splitFrom: r.id, stage: 'research', candidates: [{ ...c, picked: true }], ...(r.asked_by_account ? { askedByAccount: r.asked_by_account } : {}),
  });
  await controlSays(tx, row, 'NOTE', 'requirements', `Split from ${r.id}: its own case file from this moment.`, { kind: 'split', toStage: 'research', data: { from: r.id } });
  await controlSays(tx, row, 'HANDOFF', 'requirements', `Hand-off: research and file for ${row.id}.`, { kind: 'entered', toStage: 'research' });
  return row.id;
}

// ------------------------------------------------------------------ the gates

export interface GivenDecision {
  /** One of the gate's own options. */
  choice: string;
  note?: string;
  /** The gate and the visit the person looked at: a decision on an older one does not count. */
  gate?: GateId;
  since?: Date;
  /** H1: the request it is merged with. */
  mergeWith?: string;
}

/** What each gate opens when everybody said yes. */
const GO: Readonly<Partial<Record<Stage, Stage>>> = { h1: 'spec', h2: 'branch', h4: 'test', h5: 'h6', h6: 'release' };

export async function decide(db: Db, id: string, who: Actor, g: GivenDecision): Promise<void> {
  try {
    await change(db, id, (tx, r) => decideNow(tx, r, who, g));
  } catch (e) {
    // The wall held: that is worth a line in the black box, outside the change that was refused.
    if (e instanceof Refused && e.own) {
      await auditPerson(db, who, { action: 'Tried to approve their own work', target: id, result: 'blocked', detail: e.message });
      const r = await findRequest(db, id);
      if (r) await controlSays(db, r, 'NOTE', 'people', `${who.name} tried to approve their own work. Blocked by the wall.`, { kind: 'blocked', feed: { tone: 'warn', text: `${who.name} tried to approve their own work on ${id}. Blocked by the wall.` } });
    }
    throw e;
  }
}

/** A merge without a reason is only for a change the security reading has nothing serious to say about. */
async function assertNothingSerious(tx: Queryable, r: RequestRow, who: Actor): Promise<void> {
  if (r.stage !== 'h4') return;
  const reading = r.facts.serious ? undefined : (await docCardsOf(tx, [r.id])).filter((d) => d.kind === 'scan_summary').at(-1)?.preview;
  const n = seriousNow(r, reading).length;
  if (n > 0) throw new Refused('bad_request', `This change has ${plural(n, 'serious finding')} that nobody fixed yet. Send it back to have that fixed, or ${sayWhy(who)}.`);
}
const sayWhy = (who: Actor): string => (who.via === 'jira' ? 'comment `/approve` and, after it, a sentence on why it can be merged as it is' : 'say in a sentence why it can be merged as it is');

/** Nor is a change that does not build, or of which nobody knows yet. */
function assertItBuilds(r: RequestRow, who: Actor): void {
  const build = buildNow(r);
  if (!isInTheWay(build)) return;
  throw new Refused('bad_request', `This change ${buildWords(build)}. ${build.state === 'running' ? 'Wait for that' : 'Send it back to have that fixed'}, or ${sayWhy(who)}.`);
}

async function decideNow(tx: Queryable, r: RequestRow, who: Actor, g: GivenDecision): Promise<void> {
  assertOpen(r);
  const info = infoOf(r.stage);
  if (!info?.gate || (g.gate && g.gate !== info.gate)) throw new Refused('stale', `This was decided already, or is not open yet. The request is at “${labelOf(r.stage)}”.`);
  if (g.since && r.stage_since > g.since) throw new Refused('stale', 'This gate opened again after you looked. Read what is new, then decide.');
  if (r.stage === 'h0' || r.stage === 'h3') throw new Refused('bad_request', r.stage === 'h0' ? 'Tick the items to take up.' : 'Choose /agent build, or build it yourself.');
  const sig = signatureFor(r, who);
  const [go, ...others] = info.options ?? [];
  if (g.choice !== go && !others.includes(g.choice)) throw new Refused('bad_request', `Choose one of: ${(info.options ?? []).join(', ')}.`);
  const note = words(g.note);
  const needsNote = g.choice !== go && r.stage !== 'h6';
  if (needsNote && note.length < MIN_NOTE && !g.mergeWith) throw new Refused('bad_request', 'Say why in a few words, so the next person or agent knows what to do.');
  if (g.choice === go && note.length < MIN_REASON) {
    await assertNothingSerious(tx, r, who);
    assertItBuilds(r, who);
  }
  const said = `${sig.label}: ${g.choice}${note ? ` — “${note}”` : ''}`;
  await personSays(tx, r, who, 'DECISION', said, { kind: 'signed', data: { gate: info.gate, signature: sig.key, choice: g.choice }, tech: `gate: ${info.gate}\nsignature: ${sig.key}\nby: ${personId(who)}` });
  await auditPerson(tx, who, { action: `${info.gate} · ${g.choice}`, target: r.id, result: 'ok', ...(info.gate === 'H6' ? { level: 3 } : {}), ...(note ? { detail: note } : {}) });
  if (g.choice !== go) return sayNo(tx, { ...r, touched_by: touched(r, who) }, who, g, note);

  const approval: Approval = { signatureKey: sig.key, personaId: personId(who), name: who.name, role: who.user?.role ?? 'requester', at: Date.now(), choice: g.choice, ...(note ? { note } : {}) };
  const approvals = [...r.approvals, approval];
  await patchRequest(tx, r.id, { approvals, touched_by: touched(r, who) });
  const open = (info.signatures ?? []).filter((s) => !approvals.some((a) => a.signatureKey === s.key));
  if (open.length > 0) return;
  const next = GO[r.stage];
  if (!next) return;
  if (r.stage === 'h2') await tx.query("UPDATE delivery_documents SET status = 'approved', decided_by = $2, decided_via = $3, decided_at = now() WHERE request_id = $1 AND status = 'draft' AND kind IN ('brd', 'mockup', 'spec', 'acceptance', 'test_plan')", [r.id, approvals.map((a) => a.name).join(' and ').slice(0, 120), who.via]);
  await enter(tx, { ...r, approvals }, next, r.stage === 'h2' ? { facts: { ...r.facts, feedback: r.facts.feedback ?? [] } } : {});
  await controlSays(tx, r, 'ACK', 'people', `${info.gate} is passed. Next: ${labelOf(next).toLowerCase()}.`, { kind: 'passed', data: { gate: info.gate }, feed: { tone: 'person', text: `${who.name} passed ${info.gate} on ${r.id}.` } });
}

async function sayNo(tx: Queryable, r: RequestRow, who: Actor, g: GivenDecision, note: string): Promise<void> {
  const patch = { touched_by: r.touched_by };
  switch (r.stage) {
    case 'h1': {
      if (g.choice.startsWith('Merge')) {
        const target = g.mergeWith ?? /\bREQ-\d{1,9}\b/i.exec(note)?.[0]?.toUpperCase();
        const other = target && target !== r.id ? await findRequest(tx, target) : null;
        if (!other) throw new Refused('bad_request', 'Say which request it is merged with, eg REQ-1001.');
        await controlSays(tx, other, 'NOTE', 'people', `${r.id} was merged into this one: somebody else asked for it too.`, { kind: 'asked_again', data: { by: r.id } });
        return close(tx, r, { stage: 'closed', outcome: `Merged with ${other.id}`, text: `Merged with ${other.id}. News about it goes there.`, duplicateOf: other.id });
      }
      return close(tx, r, { stage: 'not_taken', outcome: 'Closed with a reason', text: `Closed: ${note}` });
    }
    case 'h2':
      await tx.query("UPDATE delivery_documents SET status = 'changes_requested', decided_by = $2, decided_via = $3, decided_at = now(), note = $4 WHERE request_id = $1 AND status = 'draft' AND kind IN ('brd', 'mockup', 'spec', 'acceptance', 'test_plan', 'hidden_tests')", [r.id, who.name.slice(0, 120), who.via, note]);
      return enter(tx, r, 'spec', { ...patch, rework_count: r.rework_count + 1, facts: { ...r.facts, feedback: [...(r.facts.feedback ?? []), `${who.name}: ${note}`] } });
    case 'h4':
      await patchRequest(tx, r.id, patch);
      return sendBack(tx, r, [{ text: `The reviewer: ${note}` }], { byAgent: false, askedBy: by(who) });
    case 'h5':
      await patchRequest(tx, r.id, patch);
      return sendBack(tx, r, [{ text: `Found in UAT: ${note}` }], { byAgent: false, askedBy: by(who) });
    default:
      // H6, "Not yet": it stays accepted and ready. Signatures that were in stay in.
      return controlSays(tx, r, 'NOTE', 'people', 'Release held for now. It stays accepted and ready.', { kind: 'not_yet' });
  }
}

// ------------------------------------------------------------------ H3: who builds

const signedBuild = (who: Actor, choice: string): Approval[] => [{ signatureKey: 'dev', personaId: personId(who), name: who.name, role: who.user?.role ?? 'developer', at: Date.now(), choice }];

function atBuildChoice(r: RequestRow): void {
  assertOpen(r);
  if (r.stage !== 'h3') throw new Refused('stale', `/agent build works on a request that waits at H3. This one is at “${labelOf(r.stage)}”.`);
}

/** /agent build: the Coding agent reads the spec pack and says what it will change. */
export async function askBuild(db: Db, id: string, who: Actor): Promise<void> {
  await change(db, id, async (tx, r) => {
    atBuildChoice(r);
    assertCan(who, 'cmd.build', 'Only a developer or the tech lead can command the Coding agent.');
    if (r.readback === 'asked') throw new Refused('stale', 'The Coding agent is reading already.');
    await patchRequest(tx, id, { ...FREE, builder: personId(who), readback: 'asked', touched_by: touched(r, who) });
    await personSays(tx, r, who, 'COMMAND', '/agent build', { to: 'coding', kind: 'command' });
    await auditPerson(tx, who, { action: '/agent build', target: id, result: 'pending', level: 0 });
  });
}

/** /confirm: the readback is right. Every open story is written, one after the other. */
export async function confirmBuild(db: Db, id: string, who: Actor): Promise<void> {
  await change(db, id, async (tx, r) => {
    atBuildChoice(r);
    if (r.readback !== 'ready') throw new Refused('stale', r.readback === 'asked' ? 'The Coding agent has not read back its plan yet.' : 'Nothing to confirm. Type /agent build first.');
    if (r.builder !== personId(who) && !who.user?.superAdmin) throw new Refused('forbidden', 'Only the person who typed /agent build can confirm.');
    await personSays(tx, r, who, 'COMMAND', '/confirm', { to: 'coding', kind: 'signed', data: { gate: 'H3' }, tech: 'gate: H3\nsignature: dev' });
    await auditPerson(tx, who, { action: '/confirm (Coding agent starts)', target: id, result: 'ok', level: 0 });
    await codeForAll(tx, r, by(who));
    await enter(tx, r, 'build', { build_way: 'B', approvals: signedBuild(who, 'Way B: /agent build'), facts: { ...r.facts, autoRounds: 0, runRounds: 0 } });
    await agentSays(tx, r, 'coding', 'WORKING', 'Started, story by story, on the story branch only.', { kind: 'build_started', feed: { tone: 'agent', text: `The Coding agent started on ${id} after ${who.name}’s /confirm.` } });
  });
}
const codeForAll = async (tx: Queryable, r: RequestRow, asked: { id: number | null; name: string }): Promise<void> => {
  const fixes = fixesOf(r);
  // In a round of rework only the stories that were sent back are done again.
  const due = (await listStories(tx, r.id)).filter((x) => x.status !== 'removed' && (fixes.length === 0 || fixes.some((f) => f.ref === x.ref)));
  for (const s of due) await askCode(tx, { requestId: r.id, ref: s.ref, feedback: fixes.find((f) => f.ref === s.ref)?.text ?? '', askedBy: asked.id, askedByName: asked.name, autoRound: 0 });
};

/** Way A: the developer builds it, with the spec pack in the branch. */
export async function buildMyself(db: Db, id: string, who: Actor): Promise<void> {
  await change(db, id, async (tx, r) => {
    atBuildChoice(r);
    assertCan(who, 'gate.H3', 'Only a developer chooses how to build.');
    await personSays(tx, r, who, 'DECISION', 'Developer: Way A: I’ll build it', { kind: 'signed', data: { gate: 'H3' }, tech: 'gate: H3\nsignature: dev' });
    await auditPerson(tx, who, { action: 'H3 · Way A (own AI assistant)', target: id, result: 'ok' });
    await enter(tx, r, 'build', { builder: personId(who), build_way: 'A', touched_by: touched(r, who) });
    await controlSays(tx, r, 'NOTE', personId(who), 'The spec pack and context.md are ready for you. Say it is pushed when your work is on the branch.', { kind: 'way_a' });
  });
}

/** Way A: the work is on the branch, so it can be read and reviewed. */
export async function pushed(db: Db, id: string, who: Actor): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertOpen(r);
    if (r.stage !== 'build' || r.build_way !== 'A') throw new Refused('stale', 'Nobody is building this by hand right now.');
    if (r.builder !== personId(who)) assertCan(who, 'gate.H3', 'Only a developer can say it is pushed.');
    await patchRequest(tx, id, { ...FREE, facts: withDone(r, 'pushed'), touched_by: touched(r, who) });
    await personSays(tx, r, who, 'DONE', 'My work is on the branch.', { kind: 'pushed' });
  });
}

/** A story moved in Jira while somebody builds by hand. When the last one is done, the work is pushed. */
export async function moveStory(db: Db, id: string, who: Actor, ref: string, status: Exclude<StoryStatus, 'removed'>): Promise<void> {
  const all = await change(db, id, async (tx, r) => {
    assertOpen(r);
    if (r.stage !== 'build' || r.build_way !== 'A') throw new Refused('stale', 'A story moves by itself here: it follows the request. Only while somebody builds by hand do people move it.');
    assertCan(who, 'gate.H3', 'Only a developer moves a story.');
    const stories = (await listStories(tx, id)).filter((s) => s.status !== 'removed');
    const story: StoryRow | undefined = stories.find((s) => s.ref === ref);
    if (!story) throw new Refused('not_found', 'No such story.');
    await updateStory(tx, id, ref, { status });
    await personSays(tx, r, who, 'NOTE', `${ref} is ${{ todo: 'open again', doing: 'being built', done: 'built' }[status]}.`, { kind: 'story_moved', data: { ref, from: story.status, to: status } });
    return stories.every((s) => (s.ref === ref ? status : s.status) === 'done');
  });
  if (all) await pushed(db, id, who);
}

// ------------------------------------------------------------------ answers

/** Who may answer: the role the agent asked, or the person who asked for all this. */
function assertAsked(r: RequestRow, who: Actor, role: Role): void {
  if (who.user?.superAdmin || (role === 'requester' ? isAsker(who, r) : who.user?.role === role) || (r.stage === 'research' && isAsker(who, r))) return;
  if (role === 'developer' && who.user?.role === 'tech_lead') return;
  throw new Refused('forbidden', `This question was sent to the ${role === 'requester' ? 'person who asked' : role.replace(/_/g, ' ')}.`);
}

/** The job that asked goes on with these answers. The rest is acted on here. */
const READ_BY_ITS_JOB: ReadonlySet<string> = new Set([CODE_HOME, RUNS_ON]);

export async function answer(db: Db, id: string, who: Actor, text: string, since?: Date): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertOpen(r);
    const q = openQuestions(await listQuestions(tx, id)).at(0);
    if (!q || (since && q.created_at > since)) throw new Refused('stale', 'There is no open question, or a newer one. Reload to see the latest.');
    assertAsked(r, who, q.to_role);
    const said = words(text, 2_000);
    const option = q.options.find((o) => o.label.toLowerCase() === said.toLowerCase())?.label ?? q.options.find((o) => q.decision !== null && said.toLowerCase().startsWith(o.label.toLowerCase()))?.label;
    const rest = option ? said.slice(option.length).replace(/^[\s:.,-]+/, '') : said;
    if (q.decision !== null && !option) throw new Refused('bad_request', `Pick one of: ${q.options.map((o) => o.label).join(', ')}.`);
    if (!option && said.length < 1) throw new Refused('bad_request', 'Write an answer.');
    await saveAnswer(tx, q.id, { selected: option ? [option] : [], ...(rest ? { other: rest } : {}) }, who);
    await personSays(tx, r, who, 'DECISION', `Answer: ${said}`, { to: q.from_agent, kind: 'answered', data: { question: q.question }, feed: { tone: 'person', text: `${who.name} answered a question on ${id}. Work carries on.` } });
    await auditPerson(tx, who, { action: 'Answered an agent question', target: id, result: 'ok', detail: said });
    const now: RequestRow = { ...r, touched_by: touched(r, who) };
    await patchRequest(tx, id, { ...FREE, touched_by: now.touched_by });
    if (q.decision === null || READ_BY_ITS_JOB.has(q.decision)) return;
    await afterDecision(tx, now, who, q.decision, option ?? '', rest);
  });
}

/** Answers Flight Control acts on itself. */
async function afterDecision(tx: Queryable, r: RequestRow, who: Actor, decision: string, option: string, rest: string): Promise<void> {
  const back = (text: string): Promise<void> => sendBack(tx, r, [{ text }], { byAgent: false, askedBy: by(who) });
  if (decision === MERGED) return option === MERGED_OPTIONS[0] ? patchRequest(tx, r.id, { merged: true, facts: withDone(r, 'merge') }) : back(rest || 'It could not be merged. Bring the branch up to date with the base branch.');
  if (decision === STILL_FAILING) return option === FAILING_OPTIONS[0] ? back(rest || 'It still does not do what was asked. Read the test evidence.') : patchRequest(tx, r.id, { facts: withDone(r, 'accepted_failing') });
  if (decision === BUILD_FAILS && option === FAILS_OPTIONS[1]) return patchRequest(tx, r.id, { facts: withDone(r, WAITS_FOR_BUILD), last_error: WHY_IT_WAITS });
  if (decision === BUILD_FAILS) {
    if (rest.length < MIN_REASON) throw new Refused('bad_request', 'Add the error from the build log, so whoever builds it knows what to fix.');
    return back(`The project does not build with this change in it. ${rest}`);
  }
  if (decision === IS_LIVE && option === LIVE_OPTIONS[1]) return back(`Rolled back after the release. ${rest || 'Find out why from the test evidence and the alarms.'}`);
  if (decision === IS_LIVE) return close(tx, r, { stage: 'closed', outcome: 'Released and closed', text: `It is live. ${r.asked_by_name}, thank you for asking: the release notes say where to find it.` });
}

// ------------------------------------------------------------------ hold, agents off, cancel, comment, words changed

export async function hold(db: Db, id: string, who: Actor, on: boolean, reason = ''): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertCan(who, 'request.hold', 'Your seat cannot hold or resume requests.');
    if (isOver(r.stage)) throw new Refused('stale', 'This request is over.');
    const stopped = !on && !r.on_hold && r.attempts >= MAX_ATTEMPTS;
    if (r.on_hold === on && !stopped) throw new Refused('stale', on ? 'This request is on hold already.' : 'This request is not on hold.');
    const note = words(reason, 400);
    // A job that is out when the hold lands is dropped; it starts again on resume.
    await patchRequest(tx, id, { ...FREE, on_hold: on, hold_reason: on ? `Held by ${who.name}${note ? `: ${note}` : ''}` : null });
    await personSays(tx, r, who, on ? 'HOLD' : 'RESUME', on ? `/hold: paused until someone resumes it.${note ? ` ${note}` : ''}` : stopped ? 'Try again.' : `/resume by ${who.name}: carried on from where it stopped.`, { kind: on ? 'held' : 'resumed' });
    await auditPerson(tx, who, { action: on ? '/hold' : '/resume', target: id, result: 'ok' });
  });
}

/** /pipeline off: agents stop helping on this one; what they did stays. */
export async function setAgents(db: Db, id: string, who: Actor, on: boolean): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertCan(who, 'request.pipelineSwitch', 'Your seat cannot switch agents off for one item.');
    if (isOver(r.stage)) throw new Refused('stale', 'This request is over.');
    await patchRequest(tx, id, { ...FREE, agents_on: on });
    await personSays(tx, r, who, on ? 'RESUME' : 'HOLD', on ? '/pipeline on: agents help again from this step.' : '/pipeline off: agents stop helping on this item.', { kind: 'agents_switched' });
    await auditPerson(tx, who, { action: on ? '/pipeline on' : '/pipeline off', target: id, result: 'ok' });
  });
}

export async function cancel(db: Db, id: string, who: Actor, reason: string): Promise<void> {
  await change(db, id, async (tx, r) => {
    if (!isAsker(who, r)) assertCan(who, 'request.hold', 'Only the person who asked, or somebody who can hold requests, can stop one.');
    if (isOver(r.stage)) throw new Refused('stale', 'This request is over already.');
    const note = words(reason, 500);
    if (note.length < MIN_NOTE) throw new Refused('bad_request', 'Say why it is stopped.');
    await personSays(tx, r, who, 'DECISION', `Stopped this request: ${note}`, { kind: 'cancelled' });
    await auditPerson(tx, who, { action: 'Stopped the request', target: id, result: 'ok', detail: note });
    await dropOpenQuestions(tx, id);
    await close(tx, r, { stage: 'not_taken', outcome: 'Stopped', text: `Stopped by ${who.name}: ${note}` });
  });
}

export async function reopen(db: Db, id: string, who: Actor): Promise<void> {
  await change(db, id, async (tx, r) => {
    if (!isAsker(who, r)) assertCan(who, 'request.hold', 'Only the person who asked, or somebody who can hold requests, can open it again.');
    if (r.stage !== 'not_taken') throw new Refused('stale', 'Only a request that was stopped can be opened again.');
    await personSays(tx, r, who, 'RESUME', 'Opened this request again.', { kind: 'reopened' });
    await auditPerson(tx, who, { action: 'Opened the request again', target: id, result: 'ok' });
    await enter(tx, r, r.previous_stage ?? 'intake', { outcome: null, previous_stage: null, duplicate_of: null });
  });
}

export async function comment(db: Db, id: string, who: Actor, text: string): Promise<void> {
  await change(db, id, async (tx, r) => {
    const said = words(text, 2_000);
    if (!said) throw new Refused('bad_request', 'Write a comment.');
    // Somebody nobody linked to a seat is on record, and no agent acts on their words.
    const heard = who.user !== null || isAsker(who, r);
    await personSays(tx, r, who, 'NOTE', said, { kind: 'comment', to: 'people', data: { heard } });
  });
}

/** What was asked changed (its item in Jira was edited). Before H1 it is read again from the start; later it is on record. */
export async function changeSource(db: Db, id: string, who: Actor, g: { title: string; source: string }): Promise<'read_again' | 'recorded'> {
  return change(db, id, async (tx, r) => {
    if (!isAsker(who, r)) assertCan(who, 'gate.H1', 'Only the person who asked, or a product owner, can change what was asked.');
    const title = cleanField(g.title).slice(0, 200) || r.title;
    const source = words(g.source, 120_000);
    if (isOver(r.stage)) throw new Refused('stale', 'This request is over. Send a new one.');
    const early: readonly Stage[] = ['intake', 'h0', 'research', 'h1'];
    if (!early.includes(r.stage)) {
      await personSays(tx, r, who, 'CORRECT', `Changed what was asked, after it was opened. The agents go on with the words that were opened. New words: ${cut(source, 1_500)}`, { kind: 'source_changed', data: { heard: false } });
      return 'recorded';
    }
    await dropOpenQuestions(tx, id);
    await personSays(tx, r, who, 'CORRECT', 'Changed what was asked. Intake reads it again.', { kind: 'source_changed' });
    await enter(tx, r, 'intake', { title, source_text: source, source_version: r.source_version + 1, candidates: [] });
    return 'read_again';
  });
}

// ------------------------------------------------------------------ taking a decision back

interface Back {
  /** The gate it goes back to. */
  gate: Stage;
  /** The steps from which that is still possible. */
  from: readonly Stage[];
  /** What was made after it no longer counts. */
  drops: readonly DocKind[];
}
/** Not H0 (its items have case files of their own) and not H4 (that is merged): those are undone by sending the work back. */
const BACKS: readonly Back[] = [
  { gate: 'h6', from: ['release'], drops: ['release_notes', 'rollback_point'] },
  { gate: 'h5', from: ['h6'], drops: [] },
  { gate: 'h3', from: ['build'], drops: [] },
  { gate: 'h2', from: ['branch', 'h3'], drops: ['context_pack', 'branch'] },
  { gate: 'h1', from: ['spec', 'h2'], drops: ['brd', 'mockup', 'spec', 'acceptance', 'hidden_tests', 'test_plan'] },
];

/** The decision that can be taken back now, and whether this person may. A single signature on an open gate comes first. */
export function takeBack(r: RequestRow, who: Actor): { gate: Stage; own: boolean } | null {
  if (isOver(r.stage) || r.on_hold) return null;
  if (r.stage !== 'h0' && r.approvals.some((a) => a.personaId === personId(who))) return { gate: r.stage, own: true };
  const b = BACKS.find((x) => x.from.includes(r.stage));
  // A bug never had a triage or a spec to go back to.
  if (!b || (r.kind === 'bug' && (b.gate === 'h1' || b.gate === 'h2'))) return null;
  const sigs = infoOf(b.gate)?.signatures ?? [];
  return sigs.some((s) => (s.asker ? isAsker(who, r) : can(who, s.permission) && (who.user?.superAdmin || (s.roles as readonly string[]).includes(who.user?.role ?? '')))) ? { gate: b.gate, own: false } : null;
}

export async function goBack(db: Db, id: string, who: Actor, g: { gate?: Stage; note?: string }): Promise<void> {
  await change(db, id, async (tx, r) => {
    assertOpen(r);
    const t = takeBack(r, who);
    if (!t || (g.gate && g.gate !== t.gate)) throw new Refused(t ? 'stale' : 'forbidden', t ? 'Something changed since you looked. Reload to see the latest.' : 'There is no decision here that you can take back.');
    const note = words(g.note, 500);
    const gate = infoOf(t.gate)?.gate ?? '';
    await auditPerson(tx, who, { action: `Took back ${gate}`, target: id, result: 'undone', ...(note ? { detail: note } : {}) });
    if (t.own) {
      await patchRequest(tx, id, { approvals: r.approvals.filter((a) => a.personaId !== personId(who)) });
      return personSays(tx, r, who, 'CORRECT', `Took the signature on ${gate} back.${note ? ` ${note}` : ''}`, { kind: 'taken_back', data: { gate } });
    }
    const b = BACKS.find((x) => x.gate === t.gate);
    await dropOpenQuestions(tx, id);
    await supersedeDocs(tx, id, b?.drops ?? []);
    await tx.query("UPDATE delivery_code SET status = 'stopped' WHERE request_id = $1 AND status IN ('asked', 'written')", [id]);
    if (t.gate === 'h2') await tx.query("UPDATE delivery_documents SET status = 'draft', decided_by = NULL, decided_via = NULL, decided_at = NULL WHERE request_id = $1 AND status = 'approved'", [id]);
    await personSays(tx, r, who, 'CORRECT', `Took the decision at ${gate} back. It waits there again.${note ? ` ${note}` : ''}`, { kind: 'taken_back', data: { gate }, feed: { tone: 'warn', text: `${who.name} took the decision at ${gate} on ${id} back.` } });
    const more: RequestPatch = t.gate === 'h3' ? { build_way: null, builder: null } : {};
    await enter(tx, r, t.gate, more);
  });
}
