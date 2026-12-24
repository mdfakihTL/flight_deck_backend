import type { Queryable } from '../../db/db.js';
import { findPublicUser } from '../../users/usersRepo.js';
import type { Role } from '../../users/seats.js';
import { bugText, traceBug, tracedWords } from '../bugs.js';
import { clearStories, insertStory, patchRequest, type Candidate, type RequestRow } from '../deliveryRepo.js';
import { MAX_QUESTIONS } from '../deliveryRules.js';
import { answerWords } from '../gather.js';
import { findDuplicates, sortMessage } from '../intake.js';
import { ask, close, enter } from '../moves.js';
import { doResearch, plainWords, researchText, sizeWords } from '../research.js';
import { agentSays, plural } from '../say.js';
import { makeDoc, nextVersion, type Apply, type Job, type JobInput } from './job.js';

/** Intake and Requirements: from a message to something a product owner can decide on. */

/** An agent's question goes to the person who asked, in the seat they sit in. */
async function askerRole(db: Queryable, r: RequestRow): Promise<Role> {
  const user = r.asked_by === null ? null : await findPublicUser(db, r.asked_by);
  return user && !user.superAdmin ? user.role : 'product_owner';
}

const TAG = { exists: 'already exists', partly: 'partly exists', requested: 'asked for already', new: 'new' } as const;
const candidatesText = (list: readonly Candidate[]): string => ['# What Intake found', ...list.map((c, i) => `${i + 1}. **${c.text}** (${TAG[c.tag]})\n   ${c.evidence}`)].join('\n\n');

async function intake(i: JobInput): Promise<Apply> {
  const { request: r, got, chat } = i;
  const { value: s } = await sortMessage(chat, r.source_text, got);
  if (s.kind === 'question') {
    return async (tx, now) => {
      await patchRequest(tx, now.id, { kind: 'question', title: s.title });
      await agentSays(tx, now, 'intake', 'DONE', `${s.answered ? 'Answered from the knowledge base' : 'No sure answer was found'}: ${s.answer}`, { to: now.asker_id, kind: 'answered', tellJira: true });
      await close(tx, now, { stage: 'closed', outcome: s.answered ? 'Answered from the knowledge base' : 'A question without a sure answer', text: s.answered ? 'Answered straight away. No request was needed.' : 'Nothing sure was found. Ask the people Intake names, or send the message again as a wish.' });
    };
  }
  if (s.kind === 'bug') {
    const { value: b } = await traceBug(chat, s.title, r.source_text, got);
    return async (tx, now) => {
      await patchRequest(tx, now.id, { kind: 'bug', title: b.title, ...(b.project && now.projects.length === 0 ? { projects: [b.project] } : {}) });
      await agentSays(tx, now, 'intake', 'DONE', 'This is a bug, not a change: it goes straight to a fix, with no write-up to approve.', { kind: 'sorted', tellJira: true });
      await makeDoc(tx, now, 'spec', 'testing', bugText(b), `${b.expected} ${tracedWords(b)}`, { title: 'Bug report' });
      await insertStory(tx, now.id, { ref: `S${(await clearStories(tx, now.id)) + 1}`, title: `Fix: ${b.title}`, origin: 'flightdeck', detail: { description: `${b.cause}\nExpected: ${b.expected}\nHappens: ${b.actual}`, project: b.project, size: 'small', acceptance: b.acceptance, tests: [`Shows the bug before the fix: ${b.actual}`] } });
      await agentSays(tx, now, 'testing', 'DONE', `Wrote the bug report with ${plural(b.steps.length, 'step')}, expected against actual, and evidence. ${tracedWords(b)}`, { kind: 'bug_report', tellJira: true, feed: { tone: 'agent', text: `${now.id} is a bug: ${b.title}. ${tracedWords(b)}` } });
      await enter(tx, now, 'branch', { facts: { ...now.facts, bug: b } });
    };
  }
  const { value: candidates } = await findDuplicates(chat, s.needs, got, (n) => `${r.id}-v${r.source_version}-c${n}`);
  return async (tx, now) => {
    await patchRequest(tx, now.id, { kind: 'change', title: candidates.length === 1 ? s.title : now.title, candidates });
    await makeDoc(tx, now, 'candidates', 'intake', candidatesText(candidates), candidates.map((c) => `“${c.text}”: ${TAG[c.tag]}`).join('; '));
    await agentSays(tx, now, 'intake', 'DONE', `We found ${plural(candidates.length, 'thing')} in your message. Tick the ones to take up.`, { to: now.asker_id, kind: 'sorted', tellJira: true, tech: candidates.map((c) => `- ${c.tag}: ${c.text}`).join('\n'), feed: { tone: 'agent', text: `Intake split ${now.asked_by_name}’s message into ${plural(candidates.length, 'need')} (${now.id}).` } });
    await enter(tx, now, 'h0');
  };
}

async function research(i: JobInput): Promise<Apply> {
  const { request: r, got, chat, db } = i;
  const asked = got.questions.filter((q) => q.stage === 'research');
  const { value } = await doResearch(chat, { title: r.title, text: r.source_text, given: r.projects, answers: asked.map(answerWords).filter(Boolean).join('\n'), got, mayAsk: asked.length < MAX_QUESTIONS });
  const { question, ...found } = value;
  if (question) {
    const toRole = await askerRole(db, r);
    return (tx, now) => ask(tx, now, { question: question.text, why: question.why, options: question.options, toRole, from: 'requirements' });
  }
  const { value: plain } = await plainWords(chat, found);
  const version = nextVersion(got.docs, 'tdrf_item');
  return async (tx, now) => {
    const names = [...new Set([...now.projects, ...found.projects.map((p) => p.name)])].slice(0, 6);
    await makeDoc(tx, now, 'tdrf_item', 'requirements', researchText(found, { id: now.id, askedBy: now.asked_by_name, version, source: now.source_text, plain, memoryAsked: got.memory !== null }), plain);
    await agentSays(tx, now, 'requirements', 'DONE', `Wrote it up for a decision: ${sizeWords(found)}, touches ${names.join(', ')}.`, { kind: 'wrote', tellJira: true, feed: { tone: 'agent', text: `Requirements wrote up ${now.id} “${now.title}”.` } });
    await enter(tx, now, 'h1', { projects: names, facts: { ...now.facts, research: found } });
  };
}

export const INTAKE: Job = { name: 'intake', agent: 'intake', starts: 'Sorting the message and checking each need against what exists.', run: intake };
export const RESEARCH: Job = { name: 'research', agent: 'requirements', starts: 'Researching the request: what exists, who owns it, how big it is.', run: research };
