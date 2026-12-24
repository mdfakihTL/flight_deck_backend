import { findRequest, type RequestRow } from '../delivery/deliveryRepo.js';
import type { Actor, AskedBy } from '../delivery/deliveryRules.js';
import { fileText, FileTextError, fileTypeOf, MAX_UPLOAD_BYTES } from '../radar/fileText.js';
import { UpstreamError } from '../radar/upstream.js';
import type { JiraAttachment, JiraIssue, JiraPerson } from './jiraClient.js';
import { filesOf, markFile, type LinkRow } from './jiraRepo.js';
import { act, actorOf, assertMayChange, mayChange, record, reply, type PullDeps } from './pullActor.js';
import { FILE_NAMES } from './wants.js';

/** The words and files on a Jira item: what the agents read of them, and what people changed. */

const MAX_FILES_READ = 5;

// ------------------------------------------------------------------ files

async function fileWords(d: PullDeps, a: JiraAttachment): Promise<string> {
  try {
    if (a.size > MAX_UPLOAD_BYTES) throw new FileTextError(`over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
    const bytes = await d.jira.download(a.id, MAX_UPLOAD_BYTES);
    if (!bytes) throw new FileTextError('too big');
    const text = (await fileText(fileTypeOf(a.name, bytes), bytes)).trim();
    return text ? `From the file ${a.name}:\n${text}` : `(The file ${a.name} has no text in it, so it was not read.)`;
  } catch (e) {
    if (e instanceof FileTextError) return `(The file ${a.name} could not be read: ${e.message})`;
    // Jira will never hand this one over (deleted, or closed to this account): say so and go on.
    if (e instanceof UpstreamError && (e.status === 400 || e.status === 403 || e.status === 404 || e.status === 410)) return `(The file ${a.name} could not be read: Jira did not hand it over.)`;
    throw e;
  }
}

async function wordsOf(d: PullDeps, files: readonly JiraAttachment[]): Promise<string[]> {
  const read: string[] = [];
  for (const a of files.slice(0, MAX_FILES_READ)) read.push(await fileWords(d, a));
  return read;
}

/** The files put there by people who may say what is asked for. Anybody on the project can attach one. */
export async function trusted(d: PullDeps, files: readonly JiraAttachment[], r: AskedBy): Promise<JiraAttachment[]> {
  const ok = await Promise.all(files.map(async (a) => mayChange(await actorOf(d.db, a.author), r)));
  return files.filter((_a, i) => ok[i]);
}

/** The item's text (its name, when it has none) and the text of the files on it: what Intake reads. */
export const sourceOf = async (d: PullDeps, title: string, description: string, files: readonly JiraAttachment[]): Promise<string> => [description || title, ...(await wordsOf(d, files))].join('\n\n');

/** The names FlightDeck gives its own files. One is only its own if its account put it there. */
const OUR_FILE = new RegExp(`^ (?:${[...Object.values(FILE_NAMES), 'Architecture', 'Release plan'].join('|')}) v\\d+\\.(?:docx|md|html)$`);
const isOurName = (id: string, name: string): boolean => name.startsWith(`${id} `) && OUR_FILE.test(name.slice(id.length));

/** Files people added. An upload of FlightDeck's whose answer was lost is noted as its own, and not sent again. */
async function newFiles(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<JiraAttachment[]> {
  const known = new Set((await filesOf(d.db, link.id)).map((f) => f.jira_id));
  const added = issue.attachments.filter((a) => !known.has(a.id));
  const maybe = added.filter((a) => isOurName(link.request_id, a.name));
  if (maybe.length === 0) return added;
  const me = (await d.jira.myself()).accountId;
  const ours = maybe.filter((a) => a.author?.accountId === me);
  for (const a of ours) await markFile(d.db, link.id, { direction: 'out', name: a.name, jira_id: a.id });
  return added.filter((a) => !ours.includes(a));
}

// ------------------------------------------------------------------ who changed the text

interface TextChange {
  title: boolean;
  words: boolean;
  added: readonly JiraAttachment[];
}

/** Everyone who edited this field since FlightDeck last read the item, the latest first. */
function editorsOf(issue: JiraIssue, since: string, field: 'summary' | 'description'): (JiraPerson | null)[] {
  const from = Date.parse(since) || 0;
  const edits = issue.changes.filter((c) => Date.parse(c.at) > from && c.fields.includes(field));
  const people = edits.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((c) => c.author);
  return people.length ? people.filter((p, i) => people.findIndex((x) => x?.accountId === p?.accountId) === i) : [null];
}

/** Who to credit with an edit, and whether it counts: only when everyone who had a hand in it may change the request. */
async function editBy(d: PullDeps, link: LinkRow, issue: JiraIssue, r: RequestRow, field: 'summary' | 'description'): Promise<{ who: Actor; counts: boolean }> {
  const people = await Promise.all(editorsOf(issue, link.jira_updated, field).map((p) => actorOf(d.db, p)));
  const stranger = people.find((p) => !mayChange(p, r));
  return { who: stranger ?? (people[0] as Actor), counts: stranger === undefined };
}

/**
 * A request made in Jira follows its item: a new name, new words or a new file change what was asked. Only from
 * people who may. What somebody else wrote stays in Jira and is never read, not even when an allowed person changes
 * the name or adds a file later: only the part that person changed is taken.
 */
async function askedAgain(d: PullDeps, link: LinkRow, issue: JiraIssue, r: RequestRow, c: TextChange): Promise<void> {
  const title = c.title ? await editBy(d, link, issue, r, 'summary') : null;
  const words = c.words ? await editBy(d, link, issue, r, 'description') : null;
  for (const edit of [title, words]) if (edit && !edit.counts) await act(d, link, edit.who, async () => assertMayChange(edit.who, r));

  const files = await trusted(d, words?.counts ? issue.attachments.filter((a) => !isOurName(r.id, a.name)) : c.added, r);
  const who = words?.counts ? words.who : title?.counts ? title.who : files[0] ? await actorOf(d.db, files[0].author) : null;
  if (!who) return;
  const name = title?.counts ? issue.summary : r.title;
  // An item with no text of its own is read by its name.
  const before = !issue.description && r.source_text.startsWith(r.title) ? `${name}${r.source_text.slice(r.title.length)}` : r.source_text;
  const source = words?.counts ? await sourceOf(d, name, issue.description, files) : [before, ...(await wordsOf(d, files))].join('\n\n');
  await act(d, link, who, () => d.engine.changeSource(r.id, who, { title: name, source }));
}

/** FlightDeck's own text was edited: it is on record, and the person hears how to change the request itself. */
async function editedOurs(d: PullDeps, link: LinkRow, issue: JiraIssue, c: TextChange): Promise<void> {
  const who = await actorOf(d.db, editorsOf(issue, link.jira_updated, c.words ? 'description' : 'summary')[0] ?? null);
  await record(d, link.request_id, who, 'jira_edited', `Edited the text of ${issue.key} in Jira. Nothing in FlightDeck changed.`, { key: issue.key });
  const what = link.role === 'root' ? 'the request' : link.role === 'story' ? 'the story here' : 'the documents';
  await reply(d, issue.key, link, `${who.name}, editing this text does not change ${what}. Write what should be different in a comment${link.role === 'gate' ? ', eg `/changes` and what is wrong' : ': the agents read it'}.`);
}

/** Carries over what people changed in an item's name, text and files since FlightDeck last read it. */
export async function edited(d: PullDeps, link: LinkRow, issue: JiraIssue): Promise<void> {
  const c: TextChange = {
    added: await newFiles(d, link, issue),
    title: !link.text_unread && issue.summary !== link.summary,
    words: !link.text_unread && issue.description !== link.description,
  };
  if (!c.title && !c.words && c.added.length === 0) return;
  const r = await findRequest(d.db, link.request_id);
  if (r && link.role === 'root' && link.origin === 'jira') await askedAgain(d, link, issue, r, c);
  else if (c.title || c.words) await editedOurs(d, link, issue, c);

  for (const a of c.added) {
    await markFile(d.db, link.id, { direction: 'in', name: a.name, jira_id: a.id });
    await record(d, link.request_id, await actorOf(d.db, a.author), 'file_added', `Attached ${a.name} to ${issue.key} in Jira.`, { key: issue.key, file: a.name });
  }
}
