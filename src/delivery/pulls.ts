import type { Db } from '../db/db.js';
import { change, storyOf } from './changeTools.js';
import { HOME_NAME } from './codeHost.js';
import { latestCode, savePull, type CodeRow } from './codeRepo.js';
import { addEvent, findRequest, type RequestRow } from './deliveryRepo.js';
import { assertMay, Refused, type Actor } from './deliveryRules.js';
import { branchOf } from './devops.js';
import { addNote } from './projectRepo.js';
import { placeOf, type CodePlaces } from './repository.js';

/** Approved code on its way to the repository: one branch, one draft pull request, always because a person asked. */

const list = (items: readonly string[]): string => items.map((i) => `- ${i}`).join('\n');

export function pullText(r: RequestRow, c: CodeRow, title: string): string {
  return [
    `**${r.id} · ${c.story_ref}: ${title}**`,
    c.summary,
    `## Acceptance criteria and their tests\n\n${list(c.covers.map((x) => `Criterion ${x.criterion}: \`${x.test}\``))}`,
    c.packages.length ? `## New packages\n\n${list(c.packages.map((p) => `\`${p.name}\`: ${p.why}`))}` : '',
    c.notes.length ? `## Notes\n\n${list(c.notes)}` : '',
    `Written by FlightDeck’s Coding agent (version ${c.version}), read by its Testing agent, approved by ${c.decided_by ?? 'a person'} in FlightDeck. **Nothing here has been run yet:** the pipeline’s own checks and a review come before a merge.`,
  ].filter(Boolean).join('\n\n');
}

/** Pull requests being opened now, so a double click opens one. */
const opening = new Set<string>();
export const isOpening = (id: string, ref: string): boolean => opening.has(`${id} ${ref}`);

export async function openPull(db: Db, places: CodePlaces, id: string, actor: Actor, ref: string): Promise<string> {
  const key = `${id} ${ref}`;
  if (opening.has(key)) throw new Refused('stale', `The pull request for ${ref} is being opened right now.`);
  opening.add(key);
  try {
    return await open(db, places, id, actor, ref);
  } finally {
    opening.delete(key);
  }
}

async function open(db: Db, places: CodePlaces, id: string, actor: Actor, ref: string): Promise<string> {
  const r = await findRequest(db, id);
  if (!r) throw new Refused('not_found', 'No such request.');
  const { project, host } = await placeOf(db, places, r);
  if (!host) throw new Refused('bad_request', project && !project.repo ? 'This project has no repository yet. Make it first.' : 'No repository is connected, so there is nowhere to push this. Copy or download the files instead.');
  assertMay(actor, 'approve_code', r);
  if (r.stage === 'cancelled' || r.on_hold) throw new Refused('stale', r.on_hold ? 'This request is on hold. Resume it first.' : 'This request was cancelled.');
  const c = await latestCode(db, id, ref);
  if (c?.status !== 'approved') throw new Refused('stale', `The code for ${ref} is not approved yet.`);
  if (c.pull_url) return c.pull_url;
  const story = await storyOf(db, id, ref);
  const url = await host.propose({
    branch: branchOf(id, ref), commit: c.base_commit || (await host.tree()).commit, title: `${ref}: ${story.title} (${id})`, message: `feat(${id}): ${ref} ${story.title}`.slice(0, 200), body: pullText(r, c, story.title), files: c.files,
  });
  await change(db, id, async (tx) => {
    await savePull(tx, c.id, url);
    if (project) await addNote(tx, project.id, id, 'pushed', `${ref} “${story.title}” pushed to the branch ${branchOf(id, ref)}, for people to review and merge: ${url} Files: ${c.files.map((f) => f.path).join(', ')}`);
    await addEvent(tx, id, { kind: 'pull_opened', actor, data: { ref, version: c.version, url }, tellJira: true, text: `Pushed the code for ${ref} to ${HOME_NAME[host.home]} as a pull request for people to review: ${url}` });
  });
  return url;
}
