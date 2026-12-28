import type { Queryable } from '../db/db.js';
import { HOME_NAME, HOMES, type HomeId } from './codeHost.js';
import type { NewQuestion, RequestRow } from './deliveryRepo.js';
import { PLACE_LINE } from './runsOn.js';
import { findProject, knownProjects, listNotes, type ProjectNote, type ProjectRow } from './projectRepo.js';

/**
 * A new project's code needs a home, and a person says which: GitHub or TLE's in-house AWS. This is the question,
 * the project's name, and the lines every agent reads about it. Plain rules, no AI.
 */

/** Marks the question about the home among the ordinary ones. */
export const CODE_HOME = 'code_home';
/** The answer that it is no new project after all, and which one it is. */
const sameAs = (name: string): string => `The same project: “${name}”`;
export const samePicked = (label: string | undefined): string | null => /^The same project: “(.+)”$/.exec(label ?? '')?.[1] ?? null;

/** Which homes this server can reach. */
export type Reachable = Readonly<Record<HomeId, boolean>>;

const NAME = /^[a-z][a-z0-9-]{1,59}$/;
export const isProjectName = (s: string): boolean => NAME.test(s) && !s.endsWith('-');

/** "Visitor Log (Pune)" → visitor-log-pune. */
const asName = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 60).replace(/-+$/, '');
/** The first of these that makes a name every home accepts. */
export const toProjectName = (...candidates: readonly string[]): string => candidates.map((c) => asName(c).slice(0, 40).replace(/-+$/, '')).find(isProjectName) ?? 'new-project';

const PLAIN: Readonly<Record<HomeId, string>> = {
  github: 'A private repository on GitHub. Work starts from the branch main.',
  aws: 'A private repository in TLE’s own AWS account, in India. Work starts from the branch dev, then uat and master.',
};

/** Asked by the AWS DevOps agent, before it prepares the first branch of a new project. `maybe`: projects that are here and that it may be about. */
export function homeQuestion(name: string, reachable: Reachable, maybe: readonly string[] = []): NewQuestion {
  return {
    decision: CODE_HOME, from: 'devops', toRole: 'tech_lead', options: [...maybe.map(sameAs), ...HOMES.map((h) => HOME_NAME[h])],
    question: maybe.length ? `This asks for a new project, “${name}”, and ${maybe.map((m) => `“${m}”`).join(' and ')} ${maybe.length > 1 ? 'are' : 'is'} here already. Is it the same one? If it is a new one: where should its code live?` : `This is a new project, “${name}”. Where should its code live?`,
    why: `${maybe.length ? 'The same project: its code goes into the repository that is there. A new one: ' : ''}I make a private repository there now, and every agent works from it. ${HOMES.map((h) => `${HOME_NAME[h]}: ${PLAIN[h]}${reachable[h] ? '' : ' Not connected to FlightDeck yet: your choice is kept, and the code stays in FlightDeck until it is.'}`).join(' ')}`,
  };
}
export const homePicked = (label: string | undefined): HomeId | null => HOMES.find((h) => HOME_NAME[h] === label) ?? null;

/** The project this work is about, when the research named one FlightDeck made. */
export function projectNamed(a: { projects: readonly { name: string }[] }, known: readonly ProjectRow[]): ProjectRow | null {
  const names = a.projects.map((p) => asName(p.name)).filter(isProjectName);
  return known.find((k) => names.includes(k.name)) ?? null;
}

const day = (d: Date): string => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

export const whereWords = (p: ProjectRow): string =>
  p.repo ? `${HOME_NAME[p.home]}, private repository ${p.repo}, work starts from the branch ${p.base_branch ?? 'main'}` : `${HOME_NAME[p.home]}; its repository “${p.name}” is not made yet`;

/** The project's name and home, for people who may not see where in it the code is. */
export const homeWords = (p: Pick<ProjectRow, 'name' | 'home' | 'repo'>): string => `in the project “${p.name}”, on ${HOME_NAME[p.home]}${p.repo ? '' : ' (its private repository is made when the branch is prepared)'}`;

/**
 * What every agent is told, before every job. `whole`: the agent's words go to people who may see all of it. Without
 * that it gets the names of projects, and what its own request says about its own.
 */
export function projectLines(own: ProjectRow | null, notes: readonly ProjectNote[], others: readonly ProjectRow[], whole: boolean, requestId?: string): string {
  const mineToo = own !== null && own.first_request === requestId;
  const mine = own
    ? [
        `This request is about the project “${own.name}”${whole || mineToo ? `: ${own.about}` : '.'}`,
        whole ? `Its code: ${whereWords(own)}.` : `Its code lives ${homeWords(own)}.`,
        own.runs_on ? PLACE_LINE[own.runs_on] : '',
        own.repo ? '' : 'It is a new project: nothing of it exists yet.',
        whole && own.repo && !own.in_graph ? 'Project memory does not know this project yet: read its repository.' : '',
        ...(whole ? notes : []).map((n) => `- ${day(n.at)}${n.request_id ? `, ${n.request_id}` : ''}: ${n.text}`),
      ].filter(Boolean)
    : [];
  const rest = others.filter((p) => p.id !== own?.id);
  return [
    ...mine,
    ...(rest.length ? ['Projects that started here before (use these exact names when the work is about one of them):', ...rest.map((p) => (whole ? `- ${p.name}: ${p.about.slice(0, 200)} (${whereWords(p)})` : `- ${p.name}`))] : []),
  ].join('\n');
}

export async function projectMemory(db: Queryable, r: Pick<RequestRow, 'id' | 'project_id'>, whole: boolean): Promise<{ text: string; own: ProjectRow | null; names: string[] }> {
  const own = await findProject(db, r.project_id);
  const others = await knownProjects(db);
  const notes = own ? await listNotes(db, own.id) : [];
  return { own, text: projectLines(own, notes, others, whole, r.id), names: [...(own ? [own.name] : []), ...others.filter((p) => p.id !== own?.id).map((p) => p.name)] };
}
