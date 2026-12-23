import type { Db, Queryable } from '../db/db.js';
import { cleanField } from '../radar/memoryRules.js';
import { assertStage, change } from './changeTools.js';
import { HOME_NAME, type CodeHome, type CodeHomes, type CodeHost, type HomeId } from './codeHost.js';
import { addEvent, findRequest, type RequestRow } from './deliveryRepo.js';
import { assertMay, Refused, type Actor } from './deliveryRules.js';
import { addNote, changeProject, findProject, markMade, type ProjectRow } from './projectRepo.js';
import { isProjectName, type Reachable } from './projects.js';

/**
 * From a chosen home to a repository that is there. Only because a developer or a tech lead asked: by pressing the
 * button, or by asking the Coding agent for the first code of a new project.
 */

export interface CodePlaces {
  /** The accounts FlightDeck can make repositories in. */
  homes: CodeHomes;
  /** The repository for work on what TLE already has (GITHUB_REPO). */
  usual: CodeHost | undefined;
}

export const reachable = (homes: CodeHomes): Reachable => ({ github: homes.github !== undefined, aws: homes.aws !== undefined });

export interface Place {
  project: ProjectRow | null;
  /** What the agents read and propose to. Unset: they work from the documents alone. */
  host: CodeHost | undefined;
}

/** A request about a FlightDeck project works in that project's own repository, and in no other. */
export async function placeOf(db: Queryable, places: CodePlaces, r: Pick<RequestRow, 'project_id'>): Promise<Place> {
  const project = await findProject(db, r.project_id);
  if (!project) return { project, host: places.usual };
  return { project, host: project.repo ? places.homes[project.home]?.open(project.repo, project.base_branch ?? 'main') : undefined };
}

export interface GivenRepository {
  name?: string;
  home?: HomeId;
}

/** Repositories being made now, so a double click makes one. */
const making = new Set<string>();

export async function makeRepository(db: Db, places: CodePlaces, id: string, actor: Actor, given: GivenRepository = {}): Promise<void> {
  if (making.has(id)) throw new Refused('stale', 'The repository is being made right now.');
  making.add(id);
  try {
    const { project, home } = await settle(db, places, id, actor, given);
    const made = await home.make({ name: project.name, about: project.about || project.name, mark: `FlightDeck ${project.first_request ?? id} ${project.tag}` });
    await change(db, id, async (tx) => {
      await markMade(tx, project.id, made, actor.name);
      await addNote(tx, project.id, id, 'made', `${actor.name} had the repository ${made.repo} made on ${HOME_NAME[project.home]}. Work starts from ${made.baseBranch}.`);
      await addEvent(tx, id, {
        kind: 'repository_made', actor, tellJira: true, data: { project: project.name, home: project.home, repository: made.repo, url: made.url },
        text: `Made the private repository for “${project.name}” on ${HOME_NAME[project.home]}: ${made.url}`,
      });
    });
  } finally {
    making.delete(id);
  }
}

/** Which project, under which name and where, checked and written down before anything is made outside. */
async function settle(db: Db, places: CodePlaces, id: string, actor: Actor, given: GivenRepository): Promise<{ project: ProjectRow; home: CodeHome }> {
  return change(db, id, async (tx, r) => {
    assertStage(r, ['build', 'release'], 'The repository is made once the documents are approved and the work is in build.');
    assertMay(actor, 'ask_code', r);
    const project = await findProject(tx, r.project_id, true);
    if (!project) throw new Refused('stale', 'This request is not about a new project, so it needs no new repository.');
    if (project.repo) throw new Refused('stale', `The repository is there already: ${project.repo}.`);
    const name = given.name === undefined ? project.name : cleanField(given.name).toLowerCase();
    if (!isProjectName(name)) throw new Refused('bad_request', 'Use a name like visitor-log: small letters, digits and dashes, starting with a letter.');
    const homeId = given.home ?? project.home;
    const home = places.homes[homeId];
    if (!home) throw new Refused('bad_request', `${HOME_NAME[homeId]} is not connected to FlightDeck yet. docs/code-homes.md says how, in a few lines.`);
    if (name === project.name && homeId === project.home) return { project, home };
    if (!(await changeProject(tx, project.id, name, homeId))) throw new Refused('stale', `FlightDeck has a project called ${name} already. Choose another name.`);
    await addNote(tx, project.id, id, 'chosen', `${actor.name} changed it to “${name}” on ${HOME_NAME[homeId]}.`);
    return { project: { ...project, name, home: homeId }, home };
  });
}

/** The first code of a new project needs its repository. True when it was made just now. */
export async function repositoryFirst(db: Db, places: CodePlaces, id: string, actor: Actor): Promise<boolean> {
  const r = await findRequest(db, id);
  const project = r ? await findProject(db, r.project_id) : null;
  if (!project || project.repo || !places.homes[project.home]) return false;
  await makeRepository(db, places, id, actor);
  return true;
}
