import type { Queryable } from '../db/db.js';
import type { CodeHomes, CodeHost } from './codeHost.js';
import type { RequestRow } from './deliveryRepo.js';
import { findProject, type ProjectRow } from './projectRepo.js';
import type { Reachable } from './projects.js';

/** Which repository a request works in. */

export interface CodePlaces {
  /** The accounts FlightDeck can make repositories in. */
  homes: CodeHomes;
  /** The repository for work on what TLE already has (GITHUB_REPO). */
  usual: CodeHost | undefined;
}

export const reachable = (homes: CodeHomes): Reachable => ({ github: homes.github !== undefined, aws: homes.aws !== undefined });

export interface Place {
  project: ProjectRow | null;
  /** What the agents read and push to. Unset: they work from the documents alone. */
  host: CodeHost | undefined;
}

/** A request about a FlightDeck project works in that project's own repository, and in no other. */
export async function placeOf(db: Queryable, places: CodePlaces, r: Pick<RequestRow, 'project_id'>): Promise<Place> {
  const project = await findProject(db, r.project_id);
  if (!project) return { project, host: places.usual };
  return { project, host: project.repo ? places.homes[project.home]?.open(project.repo, project.base_branch ?? 'main') : undefined };
}
