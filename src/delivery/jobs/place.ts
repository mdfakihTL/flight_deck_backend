import type { Queryable } from '../../db/db.js';
import { patchRequest, type RequestRow } from '../deliveryRepo.js';
import { ask } from '../moves.js';
import { addNote, choosePlace, dropSameQuestion, findProject } from '../projectRepo.js';
import { PLACE_NAME, placePicked, placeQuestion, RUNS_ON, type RunsOn } from '../runsOn.js';
import { FREE } from '../say.js';
import type { Apply, JobInput } from './job.js';

/** Where the project runs, or the question about it. Asked before its first branch, and at a release when nobody was asked yet. */
export interface Placed {
  place: RunsOn | null;
  /** Nobody said yet: this ends the job with the question. */
  ask: Apply | null;
  /** Writes a fresh answer down, inside the transaction that ends the job. False: another request's answer came first, so the job runs again for that place. */
  keep: (tx: Queryable, now: RequestRow) => Promise<boolean>;
}

const known = (place: RunsOn | null): Placed => ({ place, ask: null, keep: async () => true });

export function placeOfProject({ project, got }: JobInput): Placed {
  if (!project?.repo) return known(null);
  if (project.runs_on) return known(project.runs_on);
  // Vercel cannot read a repository in CodeCommit.
  if (project.home === 'aws') return known('aws');
  const said = got.questions.filter((q) => q.decision === RUNS_ON && q.answered_at !== null).at(-1);
  const place = placePicked(said?.answer?.selected[0]);
  if (!place) {
    // Another request about the project may have had the answer meanwhile: then the job just runs again.
    return { ...known(null), ask: async (tx, now) => ((await findProject(tx, project.id))?.runs_on ? patchRequest(tx, now.id, FREE) : ask(tx, now, placeQuestion(project.name))) };
  }
  return {
    place, ask: null,
    keep: async (tx, now) => {
      if (await choosePlace(tx, project.id, place)) {
        await dropSameQuestion(tx, project.id, RUNS_ON);
        await addNote(tx, project.id, now.id, 'chosen', `${said?.answered_by ?? 'The tech lead'} chose where it runs: ${PLACE_NAME[place]}.`);
        return true;
      }
      if ((await findProject(tx, project.id))?.runs_on === place) return true;
      await patchRequest(tx, now.id, FREE);
      return false;
    },
  };
}
