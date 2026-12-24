import type { Db } from '../db/db.js';
import { findRequest, listDocs, listEvents, listQuestions, listStories, type RequestRow, type StoryRow } from '../delivery/deliveryRepo.js';
import { isOver } from '../delivery/deliveryRules.js';
import type { Log } from '../delivery/engine.js';
import { UpstreamError } from '../radar/upstream.js';
import { adfText, toAdf, type AdfDoc } from './adf.js';
import { isDropped, isPassing, type Category, type JiraClient, type JiraIssueType, type JiraProject } from './jiraClient.js';
import { addLink, clearDirty, filesOf, linesForJira, lineTold, linksOf, markComment, markFile, patchLink, removeLink, toldComments, type LinkRow } from './jiraRepo.js';
import { endedUndone, isOwnMove, lastMove, movedSince } from './ownMove.js';
import { MARK, rootText } from './texts.js';
import { allWants, labelOf, madeSince, type Want } from './wants.js';

/**
 * Makes Jira show what the request is now: the epic, one item for every gate and every question, and
 * the stories, each with its text, files and status. It works out what should be there and changes only what is not,
 * so running it twice does nothing the second time and a half-finished run is simply finished later.
 * It only ever notes what it wrote itself, and looks at an item before it writes over it: what a person did there
 * meanwhile stays, for the next pull to read.
 */

export interface PushDeps {
  db: Db;
  jira: JiraClient;
  log: Log;
  urlOf: (requestId: string) => string | null;
}

/** What could not be done this time. The rest of the request is in Jira. */
export interface Left {
  /** Jira said no, and will again: somebody has to change something. */
  refused: string[];
  /** Something newer in Jira has to be read first. */
  waiting: string[];
}

interface Pushing extends PushDeps {
  left: Left;
}

/** Not now: the item changed in Jira, or an answer about it is still open. */
class NotYet extends Error {
  override name = 'NotYet';
}

const MAX_LINES = 25;
/** The gates' items are worked out from the history: all of it. */
const ALL_EVENTS = 5_000;
/** Jira refuses a long description: the whole text first, then as much as surely fits. */
const SIZES = [90_000, 30_000] as const;
/** Jira's search can take this long to show a new item. Until then, not found does not mean not made. */
const SEARCH_LAG_MS = 3 * 60_000;

/** One piece of the push. One that Jira refuses never stops the others; when Jira is down, all of it starts over later. */
async function piece(d: Pushing, what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (e) {
    if (e instanceof NotYet) {
      d.left.waiting.push(`${what}: ${e.message}`);
      return;
    }
    if (!(e instanceof UpstreamError) || isPassing(e)) throw e;
    d.log.warn({ err: e, piece: what }, 'jira refused one piece of a request');
    d.left.refused.push(`${what}: ${e.message}`);
  }
}

/** Jira answered no: whatever was asked for did not happen. Any other failure may still have landed. */
const saidNo = (e: unknown): boolean => e instanceof UpstreamError && e.status !== undefined && e.status < 500;

// ------------------------------------------------------------------ making it so

const typeFor = (types: readonly JiraIssueType[], level: number, prefer: readonly string[]): JiraIssueType | undefined => {
  const here = types.filter((t) => t.level === level);
  return prefer.map((p) => here.find((t) => t.name.toLowerCase() === p)).find((t) => t !== undefined) ?? here[0];
};

async function whatFits(markdown: string, write: (doc: AdfDoc) => Promise<void>): Promise<void> {
  try {
    await write(toAdf(markdown, SIZES[0]));
  } catch (e) {
    if (!(e instanceof UpstreamError) || e.status !== 400 || !/limit|too long|too large|exceed/i.test(e.message)) throw e;
    await write(toAdf(markdown, SIZES[1]));
  }
}

interface Text {
  summary: string;
  text: string;
  version: number;
}

const rewrite = (d: Pushing, key: string, t: Text): Promise<void> => whatFits(t.text, (description) => d.jira.update(key, { summary: t.summary, description }));

/** Notes that the text is written, and reads it back: the next pull compares with exactly how Jira keeps it. */
async function written(d: Pushing, link: LinkRow, key: string, version: number): Promise<void> {
  await patchLink(d.db, link.id, { shown_version: version, shown_at: new Date() });
  const now = await d.jira.issue(key);
  if (now) await patchLink(d.db, link.id, { summary: now.summary, description: now.description, text_unread: false });
}

/** Makes the item. When an earlier try was never answered it is looked for first, long enough for Jira's search to know it. */
async function makeItem(d: Pushing, r: RequestRow, link: LinkRow, t: Text, typeId: string, parentKey?: string): Promise<string> {
  await patchLink(d.db, link.id, { text_unread: true });
  if (link.making_at) {
    const found = (await d.jira.search(`project = "${d.jira.projectKey}" AND labels = "${link.label}" AND ${madeSince(r, Date.now())} ORDER BY created ASC`))[0]?.key;
    if (found) {
      await patchLink(d.db, link.id, { issue_key: found, making_at: null });
      // It was made from the text of that moment.
      await rewrite(d, found, t);
      await written(d, link, found, t.version);
      return found;
    }
    if (Date.now() - link.making_at.getTime() < SEARCH_LAG_MS) throw new NotYet('Jira did not say whether it made this item. FlightDeck looks for it before it makes another.');
  }
  let key = '';
  await patchLink(d.db, link.id, { making_at: new Date() });
  try {
    await whatFits(t.text, async (description) => {
      key = await d.jira.create({ summary: t.summary, typeId, description, labels: ['flightdeck', link.label], ...(parentKey ? { parentKey } : {}) });
    });
  } catch (e) {
    if (saidNo(e)) await patchLink(d.db, link.id, { making_at: null });
    throw e;
  }
  await patchLink(d.db, link.id, { issue_key: key, making_at: null });
  await written(d, link, key, t.version);
  return key;
}

const CHANGED = 'A person changed it in Jira a moment ago. FlightDeck reads that first.';

/** Writes the new text over the old, unless a person edited it since FlightDeck last looked. */
async function updateText(d: Pushing, link: LinkRow, key: string, t: Text): Promise<void> {
  if (!link.text_unread) {
    const now = await d.jira.issue(key);
    if (!now || now.summary !== link.summary || now.description !== link.description) throw new NotYet(CHANGED);
  }
  await patchLink(d.db, link.id, { text_unread: true });
  try {
    await rewrite(d, key, t);
  } catch (e) {
    // The old text still stands there, so the next edit is a person's again.
    if (saidNo(e)) await patchLink(d.db, link.id, { text_unread: link.text_unread });
    throw e;
  }
  await written(d, link, key, t.version);
}

/**
 * Moves the item, unless a person moved it since FlightDeck last looked. The move is noted before it is sent (see ownMove.ts).
 * `cancelled`: to the Cancelled status, or to `status` where this workflow has none.
 */
async function moveTo(d: Pushing, link: LinkRow, key: string, status: Category, cancelled: boolean): Promise<void> {
  const now = await d.jira.issue(key);
  if (!now) throw new NotYet(CHANGED);
  if (movedSince(link, now) && lastMove(now) !== undefined && !(await isOwnMove(d.jira, link, now))) throw new NotYet(CHANGED);
  const settled = { moving_to: null, moving_at: null };
  // Where it stands is agreed on before the next move is noted: that note takes the place of the one that
  // says an earlier move, which got through without an answer, was FlightDeck's own.
  const stands = { category: now.category, status_name: now.statusName };
  const to: Category = cancelled ? 'done' : status;
  if (now.category === to && (to !== 'done' || isDropped(now.statusName) === cancelled)) return patchLink(d.db, link.id, { ...stands, ...settled });
  await patchLink(d.db, link.id, { ...stands, moving_to: to, moving_at: new Date(), moving_cancelled: cancelled });
  let went: string | null;
  try {
    went = await d.jira.move(key, cancelled ? 'cancelled' : status);
  } catch (e) {
    if (saidNo(e)) await patchLink(d.db, link.id, settled);
    throw e;
  }
  await patchLink(d.db, link.id, { ...(went === null ? {} : { category: to, status_name: went }), ...settled });
  if (went !== null) return;
  if (!cancelled) d.log.warn({ item: key, status }, 'this Jira workflow has no move to that status');
  else if (now.category !== status) await moveTo(d, { ...link, ...stands, ...settled }, key, status, false);
}

/** The link to use for an item. One that is gone from Jira stays gone, unless people have to decide on it now. */
async function linkFor(d: Pushing, r: RequestRow, links: readonly LinkRow[], w: Want): Promise<LinkRow | null> {
  const known = links.find((l) => l.role === w.role && l.ref === w.ref);
  if (known && !known.gone) return known;
  if (known) {
    if (w.as === 'story' || w.status !== 'new') return null;
    await removeLink(d.db, known.id);
  }
  return addLink(d.db, { requestId: r.id, role: w.role, ref: w.ref, label: labelOf(r.id, w.role, w.ref), origin: 'flightdeck' });
}

async function pushWant(d: Pushing, r: RequestRow, root: LinkRow, project: JiraProject, links: readonly LinkRow[], w: Want): Promise<void> {
  const type = root.is_epic ? typeFor(project.types, 0, w.as === 'story' ? ['story', 'task'] : ['task', 'story']) : typeFor(project.types, -1, []);
  if (!type) throw new UpstreamError('jira', `The Jira project has no ${root.is_epic ? 'task' : 'sub-task'} type to use.`, 400);
  const link = await linkFor(d, r, links, w);
  if (!link) return;
  const key = link.issue_key ?? (await makeItem(d, r, link, w, type.id, root.issue_key ?? ''));
  if (link.issue_key !== null && link.shown_version !== w.version) await updateText(d, link, key, w);
  const sent = new Set((w.files.length ? await filesOf(d.db, link.id) : []).filter((f) => f.direction === 'out').map((f) => f.name));
  for (const f of w.files) {
    if (sent.has(f.name)) continue;
    await piece(d, f.name, async () => markFile(d.db, link.id, { direction: 'out', name: f.name, jira_id: await d.jira.attach(key, f.name, f.type, f.bytes()) }));
  }
  // "Rejected" on what was approved or done says the opposite. A question, or a request that was stopped, may end either way.
  const saysNo = w.status === 'done' && endedUndone(link) && r.stage !== 'not_taken' && w.role !== 'questions';
  if (w.cancelled ? !endedUndone(link) : saysNo || !w.fine.includes(link.category)) await moveTo(d, link, key, w.status, w.cancelled);
}

/** The request's own item. Null when Jira would not make it: then there is nowhere to put the rest. */
async function pushRoot(d: Pushing, r: RequestRow, project: JiraProject, links: readonly LinkRow[]): Promise<LinkRow | null> {
  const known = links.find((l) => l.role === 'root');
  if (known?.gone) return known;
  const type = typeFor(project.types, 1, ['epic']) ?? typeFor(project.types, 0, ['task', 'story']);
  if (!type) throw new UpstreamError('jira', 'The Jira project has no epic or task type to use.', 400);
  const link = known ?? (await addLink(d.db, { requestId: r.id, role: 'root', ref: '', label: labelOf(r.id, 'root', ''), origin: 'flightdeck', isEpic: type.level > 0 }));
  const text: Text = { summary: `${r.id}: ${r.title}`, text: rootText(r, d.urlOf(r.id)), version: r.source_version };
  let key = link.issue_key;
  await piece(d, 'Its item', async () => {
    if (key === null) key = await makeItem(d, r, link, text, type.id);
    // A person's own item keeps their words, always.
    else if (link.origin === 'flightdeck' && link.shown_version !== r.source_version) await updateText(d, link, key, text);
  });
  if (key === null) return null;
  const at = key;
  const status: Category = isOver(r.stage) ? 'done' : 'indeterminate';
  const cancelled = r.stage === 'not_taken';
  if (link.category !== status || (status === 'done' && endedUndone(link) !== cancelled)) await piece(d, at, () => moveTo(d, link, at, status, cancelled));
  return { ...link, issue_key: at };
}

/** "S1 blocks S2" for every story that waits for another, once. */
async function pushDependencies(d: Pushing, stories: readonly StoryRow[], requestId: string): Promise<void> {
  const links = (await linksOf(d.db, requestId)).filter((l) => l.role === 'story');
  const keyOf = new Map(links.map((l) => [l.ref, l.gone ? null : l.issue_key]));
  for (const link of links) {
    if (link.links_done || link.gone || !link.issue_key) continue;
    const before = stories.find((s) => s.ref === link.ref)?.detail.dependsOn ?? [];
    for (const ref of before) {
      const from = keyOf.get(ref);
      if (from) await d.jira.linkBlocks(from, link.issue_key);
    }
    await patchLink(d.db, link.id, { links_done: true });
  }
}

/** The lines of the request's history that people in Jira should see, as comments on its item. One that is there already (its answer was lost) is not posted again. */
async function pushLines(d: Pushing, r: RequestRow, root: LinkRow): Promise<void> {
  const lines = (await linesForJira(d.db, r.id)).slice(0, MAX_LINES);
  if (lines.length === 0) return;
  const key = root.issue_key ?? '';
  const there = (await d.jira.comments(key)).filter((c) => c.text.startsWith(MARK));
  const told = await toldComments(d.db, r.id);
  const loose = new Map(there.filter((c) => !told.has(c.id)).map((c) => [c.text.trim(), c.id]));
  for (const l of lines) {
    const body = toAdf(`${MARK}**${l.actor_name}:** ${l.text}`);
    const said = adfText(body).trim();
    const id = loose.get(said) ?? (await d.jira.comment(key, body));
    loose.delete(said);
    await markComment(d.db, id, root.id);
    await lineTold(d.db, l.id, id);
  }
}

export async function pushRequest(deps: PushDeps, project: JiraProject, id: string): Promise<Left> {
  const d: Pushing = { ...deps, left: { refused: [], waiting: [] } };
  const r = await findRequest(d.db, id);
  if (!r) return d.left;
  const links = await linksOf(d.db, id);
  const root = await pushRoot(d, r, project, links);
  if (root && !root.gone) {
    const stories = await listStories(d.db, id);
    const wants = allWants(r, { questions: await listQuestions(d.db, id, true), docs: await listDocs(d.db, id), stories, events: await listEvents(d.db, id, ALL_EVENTS), links }, d.urlOf(id));
    for (const w of wants) await piece(d, w.summary, () => pushWant(d, r, root, project, links, w));
    await piece(d, 'Links between stories', () => pushDependencies(d, stories, id));
    await piece(d, 'Comments', () => pushLines(d, r, root));
  }
  // Last: a push that left something, or was cut off anywhere above, is still waiting and starts over.
  if (d.left.refused.length + d.left.waiting.length === 0) await clearDirty(d.db, id, r.jira_changes);
  return d.left;
}
