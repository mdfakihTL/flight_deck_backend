import type { Queryable } from '../db/db.js';
import { contextFor } from '../radar/contextRepo.js';
import { searchQuery } from '../radar/contextRules.js';
import { askEveryProject, type LookupResult } from '../radar/memoryLookup.js';
import { cleanField, memoryQuestion } from '../radar/memoryRules.js';
import type { ProjectMemoryClient } from '../radar/projectMemory.js';
import { listDocs, listEvents, listQuestions, listStories, similarRequests, type DocRow, type EventRow, type PastRequest, type QuestionRow, type RequestRow, type StoryRow } from './deliveryRepo.js';
import { pastLines } from './pastLines.js';
import { markInGraph, type ProjectRow } from './projectRepo.js';
import { projectMemory } from './projects.js';
import { canSeeAll, type AgentId, type MainAgent } from './deliveryRules.js';
import { findPublicUser } from '../users/usersRepo.js';
import { findAlike, type Alike } from './similar.js';

/**
 * Everything an agent is given besides its job: TLE's business context, what the team's project memory says,
 * earlier requests like this one, where the project's code lives and what happened to it, and this request's own
 * case file. Each run stores what it read, so a person can always see where an answer came from.
 */

export interface Gathered {
  context: string | null;
  memory: string | null;
  past: string | null;
  /** FlightDeck's record of projects: where the code lives, what was pushed. */
  projects: string;
  project: ProjectRow | null;
  /** May this agent repeat what other people's requests say? */
  whole: boolean;
  /** The projects project memory is asked about, this request's own among them once it is known there. */
  asks: readonly string[];
  caseFile: string;
  questions: QuestionRow[];
  docs: DocRow[];
  stories: StoryRow[];
  pastRequests: PastRequest[];
  /** Requests whose words are much like this one's, by counting, not by AI. */
  alike: Alike[];
  /** For the run's record. */
  read: {
    context: { sources: { id: string; title: string }[]; chars: number };
    memory: { asked: boolean; question?: string; text?: string; confidence?: string; projects?: unknown[]; failed?: LookupResult['failed'] };
    past: { requests: { id: string; title: string }[]; projects: string[] };
  };
}

const MAX_CASE_LINES = 60;

export const answerWords = (q: Pick<QuestionRow, 'answer'>): string => (q.answer ? [...q.answer.selected, q.answer.other ?? ''].filter(Boolean).join('; ') : '');

/** One story, when a job is about that and not about the whole request. */
export interface Focus {
  title: string;
  plain: string;
}

/**
 * What Intake and Requirements write goes straight back to the person who asked, so they get the whole of other
 * people's requests only if that person may open them. The others start after a product owner opened it.
 */
async function mayReadAll(db: Queryable, agent: AgentId, r: RequestRow): Promise<boolean> {
  if (agent !== 'intake' && agent !== 'requirements') return true;
  const asker = r.asked_by === null ? null : await findPublicUser(db, r.asked_by);
  return asker !== null && canSeeAll(asker);
}

/** What people said and decided so far, oldest first, newest kept when it is long. */
export function caseFileOf(questions: readonly QuestionRow[], events: readonly EventRow[]): string {
  const said = [
    ...questions.filter((q) => q.answered_at).map((q) => ({ at: q.answered_at as Date, line: `Q: ${q.question} A: ${answerWords(q)} (${q.answered_by ?? 'a person'})` })),
    ...events.filter((e) => e.actor_type === 'person' && (e.kind === 'comment' || e.msg_type === 'DECISION') && e.data.heard !== false).map((e) => ({ at: e.at, line: `${e.actor_name}: ${e.text}` })),
  ];
  return said.sort((a, b) => a.at.getTime() - b.at.getTime()).slice(-MAX_CASE_LINES).map((x) => x.line).join('\n');
}

/** What project memory is asked before each main agent's job. An agent without one uses its tools only. */
const MEMORY_QUESTION: Readonly<Partial<Record<MainAgent, string>>> = {
  intake: 'A message somebody sent. For each thing it asks for: does this project have it already, and where (screen, API, table)? At most 6 short bullets.',
  requirements: 'A request to research. For what it asks, what does this project already have (name the screens, APIs and tables), what is partly there, and what would be new? At most 6 short bullets.',
  specs: 'A request to specify. Which existing components, APIs, tables, roles and conventions in this project should it reuse or fit in with, and what are the limits? At most 6 short bullets.',
  devops: 'A request to prepare and release. Which files and conventions does it touch, and how is this project hosted and released: AWS services, pipeline, environments, alarms? At most 6 short bullets.',
  coding: 'A story to code. Which files, functions, components and conventions in this project should the change use or touch, and how are its tests written? At most 6 short bullets.',
  testing: 'A request to test. Which screens, APIs, roles and tests does this project already have around it, and what has broken there before? At most 6 short bullets.',
};
const templateFor = (agent: AgentId): string => MEMORY_QUESTION[agent as MainAgent] ?? '';

/** Project memory is asked about the request in a few cleaned words, never sent the whole text. */
async function lookUp(client: ProjectMemoryClient | undefined, asks: readonly string[], agent: AgentId, r: RequestRow, focus?: Focus): Promise<Gathered['read']['memory'] & { answer: string | null }> {
  if (!client || !templateFor(agent)) return { asked: false, answer: null };
  const plain = focus ? `${focus.plain} (part of: ${r.title})` : (r.analysis?.summary ?? r.facts.research?.problem ?? r.source_text);
  const question = memoryQuestion(templateFor(agent), [{ title: cleanField(focus?.title ?? r.title).slice(0, 160), plain: cleanField(plain).slice(0, 700) }]);
  const found = await askEveryProject({ ...client, projects: asks }, question, r.id);
  return {
    asked: true,
    answer: found.combined?.text ?? null,
    question,
    ...(found.combined ? { text: found.combined.text, projects: found.combined.projects } : {}),
    ...(found.combined?.confidence ? { confidence: found.combined.confidence } : {}),
    failed: found.failed,
  };
}

/** How long a "no" from the team's memory about a project holds. */
const LOOK_AGAIN_MS = 10 * 60_000;
/** The team's project memory calls a project visitor_log. */
const graphName = (p: ProjectRow): string => p.name.replace(/-/g, '_');

/** Has the team's own project memory learned about this project yet? Then it is asked about it from now on. */
async function askedProjects(db: Queryable, client: ProjectMemoryClient | undefined, p: ProjectRow | null, task: string): Promise<{ asks: readonly string[]; project: ProjectRow | null }> {
  if (!client) return { asks: [], project: p };
  if (!p?.repo) return { asks: client.projects, project: p };
  const own = [...new Set([graphName(p), ...client.projects])];
  if (p.in_graph) return { asks: own, project: p };
  if (p.graph_seen_at && Date.now() - p.graph_seen_at.getTime() < LOOK_AGAIN_MS) return { asks: client.projects, project: p };
  const known = await client.knows(graphName(p), task).catch(() => null);
  if (known === null) return { asks: client.projects, project: p };
  await markInGraph(db, p.id, known);
  return { asks: known ? own : client.projects, project: { ...p, in_graph: known } };
}

export async function gather(db: Queryable, client: ProjectMemoryClient | undefined, agent: AgentId, r: RequestRow, focus?: Focus): Promise<Gathered> {
  const about = `${focus ? `${focus.title} ${focus.plain} ` : ''}${r.title} ${r.analysis?.summary ?? r.facts.research?.problem ?? ''} ${r.source_text.slice(0, 2_000)}`;
  const whole = await mayReadAll(db, agent, r);
  const places = await projectMemory(db, r, whole);
  const { asks, project } = await askedProjects(db, client, places.own, r.id);
  const memoryWork = lookUp(client, asks, agent, r, focus);
  const context = await contextFor(db, about);
  const past = await similarRequests(db, r.id, searchQuery(about));
  const questions = await listQuestions(db, r.id);
  const docs = await listDocs(db, r.id);
  const stories = await listStories(db, r.id);
  const alike = await findAlike(db, { title: r.title, text: r.source_text, not: r.id });
  const events = await listEvents(db, r.id);
  const { answer, ...memory } = await memoryWork;
  return {
    context: context.text,
    memory: answer,
    past: past.length ? pastLines(past, whole) : null,
    projects: places.text,
    project,
    whole,
    asks,
    caseFile: caseFileOf(questions, events),
    questions,
    docs,
    stories,
    pastRequests: past,
    alike,
    read: {
      context: { sources: context.sources.map(({ id, title }) => ({ id, title })), chars: context.chars },
      memory,
      past: { requests: past.map(({ id, title }) => ({ id, title })), projects: places.names },
    },
  };
}

/** Before anything was looked up. */
export const NOTHING_READ: Gathered = {
  context: null, memory: null, past: null, projects: '', project: null, whole: false, asks: [], caseFile: '', questions: [], docs: [], stories: [], pastRequests: [], alike: [],
  read: { context: { sources: [], chars: 0 }, memory: { asked: false }, past: { requests: [], projects: [] } },
};
