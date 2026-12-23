import { fence } from './askAgent.js';

/**
 * What goes wrong most in code like TLE's. The agent that writes and the agent that reads get the same list, so
 * neither can say it did not know.
 */
export const SECURITY_LIST =
  'Security, each time: who may call it is checked on the server, also for this one record and not only the role; every input is checked; SQL takes parameters; text shown in a page is escaped; a cell in a CSV or Excel export that starts with = + - @ or a tab is defused, or it runs as a formula; files are checked by type and size; personal details never go to logs, addresses or error messages; no secret is in the code; a list has a limit.';

/** What every agent is given besides its job: the same five sources, in the same tags, put together in gather.ts. */
export interface Shared {
  caseFile: string;
  memory: string | null;
  context: string | null;
  past: string | null;
  projects: string;
}

export const sharedBlocks = (s: Shared, max = 6_000): string[] => [
  fence('case_file', s.caseFile, max),
  fence('projects', s.projects, 4_000),
  fence('memory', s.memory ?? '', max),
  fence('context', s.context ?? '', max),
  fence('past_requests', s.past ?? '', Math.min(max, 4_000)),
];
