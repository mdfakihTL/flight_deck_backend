import { isCancelled, isDropped, type JiraChange, type JiraClient, type JiraIssue } from './jiraClient.js';
import type { LinkRow } from './jiraRepo.js';

/**
 * FlightDeck's Jira account may also be a person's, and that person may be the one who approves. So who made a
 * move never says whether FlightDeck made it. What does: FlightDeck notes every move before it sends it, and
 * crosses it out when Jira answers. A move still on that note, by its account, at that moment, is its own.
 */

/** A move can land after FlightDeck stopped waiting for the answer, and the two clocks may differ a little. */
const OWN_MOVE_MS = 5 * 60_000;

/** The latest status change in the item's own history. */
export const lastMove = (issue: JiraIssue): JiraChange | undefined =>
  issue.changes.filter((c) => c.toStatus !== undefined).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];

/** What FlightDeck last saw there was "Rejected" or the like: ended, and not done. */
export const endedUndone = (link: LinkRow): boolean => link.category === 'done' && isDropped(link.status_name);

/** It stands somewhere else than FlightDeck last saw. "Done" and "Rejected" are both done to Jira, and opposites to people. */
export const movedSince = (link: LinkRow, issue: JiraIssue): boolean =>
  issue.category !== link.category || (issue.category === 'done' && isDropped(issue.statusName) !== endedUndone(link));

export async function isOwnMove(jira: JiraClient, link: LinkRow, issue: JiraIssue): Promise<boolean> {
  if (!link.moving_to || !link.moving_at || issue.category !== link.moving_to) return false;
  // FlightDeck never moves anything to "Rejected", and to "Cancelled" only when its note says so.
  if (issue.category === 'done' && isDropped(issue.statusName) && !(link.moving_cancelled && isCancelled(issue.statusName))) return false;
  const last = lastMove(issue);
  if (!last || Math.abs(Date.parse(last.at) - link.moving_at.getTime()) > OWN_MOVE_MS) return false;
  return last.author?.accountId === (await jira.myself()).accountId;
}
