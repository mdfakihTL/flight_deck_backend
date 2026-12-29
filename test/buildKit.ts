import type { BuildCheck, BuildState } from '../src/delivery/builds.js';
import { brd, fakeChat, fakeHome, research, sorted, vercelPlan, type FakeRepo } from './deliveryFakes.js';
import { floorKit, type Kit } from './floorKit.js';

/** A request about a project in a repository of FlightDeck's own, whose checks the test decides. */

export const LINK = 'https://vercel.com/tle/desk-flow/1';
export const vercel = (state: BuildState): BuildCheck => ({ name: 'Vercel', state, url: LINK });
export const REASON = 'It is a trial with made-up data only.';

const newApp = {
  research: { ...research, new_project: true, new_project_name: 'desk-flow', projects: [{ name: 'desk-flow', why: 'New' }] },
  brd: brd({ kind: 'change', fence: { new_table: true, new_column: false, new_repository: true, new_project: true, why: 'It is a new application.' } }), sort: { ...sorted, needs: ['Book a desk'] }, release: vercelPlan,
};
export interface AtReview {
  id: string;
  repo: FakeRepo;
  kit: Kit;
  say: (who: 'farah' | 'kabir', text: string) => ReturnType<Kit['act']>;
}
/** Up to its review. `first`: what the checks say from the start. */
/** `prepare`: what is so in the repository before the build starts. */
export async function atReview(first: BuildState | null = null, prepare: (repo: FakeRepo) => void = () => undefined, over: Parameters<typeof fakeChat>[0] = {}): Promise<AtReview> {
  const home = fakeHome();
  const kit = await floorKit({ codeHomes: { github: home } }, fakeChat({ ...newApp, ...over }));
  const { id } = await kit.to('h2');
  await kit.gate('rohan', id, 'Approve');
  await kit.gate('farah', id, 'Approve');
  const say = async (who: 'farah' | 'kabir', text: string) => kit.act(who, id, 'answer', { text, askedAt: (await kit.see('rohan', id)).question?.askedAt ?? 0 });
  await say('farah', 'GitHub');
  await say('farah', 'Vercel');
  const repo = home.repos.get('tle/desk-flow');
  if (!repo) throw new Error('no repository was made');
  if (first) repo.checks = () => [vercel(first)];
  prepare(repo);
  await kit.ok('kabir', id, 'build');
  await kit.ok('kabir', id, 'confirm');
  return { id, repo, kit, say };
}
/** What the server does every minute. */
export const look = async (kit: Kit): Promise<void> => {
  await kit.app.delivery.lookAtBuilds();
  await kit.app.delivery.settle();
};
/** Everybody says yes, up to the release. */
export const toRelease = async (kit: Kit, id: string, note = ''): ReturnType<Kit['gate']> => {
  await kit.gate('farah', id, 'Approve and merge', note);
  await kit.gate('ishita', id, 'Accept');
  await kit.gate('asha', id, 'Accept');
  await kit.gate('kabir', id, 'Release');
  return kit.gate('vikram', id, 'Release');
};
