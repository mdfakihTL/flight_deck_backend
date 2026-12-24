import { z } from 'zod';
import type { AgentId } from '../deliveryRules.js';

/**
 * Every tool an agent can call, and which agent has which. The agent decides when to use one; Flight Control runs it
 * here (toolbox.ts), so an agent never holds a key and can do nothing that is not on this list. All of them only
 * read. What changes something outside, a repository or a pull request, always waits for a person.
 */

export const TOOL_NAMES = [
  'ask_project_memory', 'find_similar_feature', 'look_up_table', 'look_up_api', 'search_project_code', 'what_a_change_touches', 'find_existing_tests',
  'search_business_context', 'find_past_requests', 'read_standards', 'list_code_files', 'read_code_file',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** What it needs to work at all. */
export type Needs = 'memory' | 'repository' | 'nothing';

export interface ToolInfo {
  /** For the model: what it gives and when to use it. */
  description: string;
  /** For people, in the app. */
  plain: string;
  needs: Needs;
  input: z.ZodObject;
  /** How often in one job. */
  most: number;
}

const words = (what: string, max = 300) => z.string().trim().min(2).max(max).describe(what);

export const TOOLS: Readonly<Record<ToolName, ToolInfo>> = {
  ask_project_memory: {
    description: 'Ask the expert on TLE’s existing applications one question in plain words: how a feature works, which screens, APIs and tables are involved, what a change would break. Slow: use it for what the other tools cannot answer.',
    plain: 'Asks the team’s project memory a question about TLE’s applications', needs: 'memory', most: 3,
    input: z.object({ question: words('one question, in plain words', 500) }),
  },
  find_similar_feature: {
    description: 'Find code or features in TLE’s applications that look like something. Use it before you say that something is new.',
    plain: 'Looks for something like it in TLE’s applications', needs: 'memory', most: 4,
    input: z.object({ description: words('a short description, eg “fee payment reminder”') }),
  },
  look_up_table: {
    description: 'The real columns, types, keys and links of one database table. Use it before you name a column.',
    plain: 'Looks up a database table: its columns, types and links', needs: 'memory', most: 6,
    input: z.object({ table: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_.]{0,80}$/, 'a table name, eg users').describe('the table’s name, eg users') }),
  },
  look_up_api: {
    description: 'How one API route or screen route is built: its handler, what it calls, the columns it reads and writes, and who calls it.',
    plain: 'Looks up how an API or a screen is built', needs: 'memory', most: 5,
    input: z.object({ route: z.string().trim().regex(/^(GET|POST|PUT|PATCH|DELETE|PAGE) \/\S{0,200}$/, 'like GET /api/leads or PAGE /leads').describe('method and path, eg GET /api/leads or PAGE /leads') }),
  },
  search_project_code: {
    description: 'Search names of functions, routes, tables, columns and components across TLE’s applications.',
    plain: 'Searches the names in the code of TLE’s applications', needs: 'memory', most: 5,
    input: z.object({ words: words('a few words or part of a name') }),
  },
  what_a_change_touches: {
    description: 'What depends on one function or method: its callers, the routes that reach it, the columns it writes and its tests.',
    plain: 'Finds what else a change would touch', needs: 'memory', most: 4,
    input: z.object({ method: words('Class.method or module.function', 160) }),
  },
  find_existing_tests: {
    description: 'The tests that already cover one function or method.',
    plain: 'Finds tests that are already there', needs: 'memory', most: 4,
    input: z.object({ method: words('Class.method or module.function', 160) }),
  },
  search_business_context: {
    description: 'Search what TLE wrote down about its business: products, teams, rules, terms. Use it when a word or a rule in the request is not clear.',
    plain: 'Searches TLE’s business context', needs: 'nothing', most: 4,
    input: z.object({ words: words('what you want to know about') }),
  },
  find_past_requests: {
    description: 'Search earlier requests in FlightDeck, with what each was about and what was decided.',
    plain: 'Searches earlier requests and what was decided', needs: 'nothing', most: 3,
    input: z.object({ words: words('what the earlier request was about') }),
  },
  read_standards: {
    description: 'The wording of TLE’s mandatory standards in one group.',
    plain: 'Reads the wording of TLE’s standards', needs: 'nothing', most: 4,
    input: z.object({ group: z.string().trim().toUpperCase().regex(/^[A-Z]{2,4}$/, 'a group like SEC').describe('the group’s letters, eg SEC, DB, VAL') }),
  },
  list_code_files: {
    description: 'The files in this request’s code repository, as they are now. Give part of a path to see only those.',
    plain: 'Lists the files in the project’s repository', needs: 'repository', most: 4,
    input: z.object({ contains: z.string().trim().max(120).default('').describe('part of a path, eg src/fees, or empty for all') }),
  },
  read_code_file: {
    description: 'One file of this request’s code repository, whole, as it is now. Read a file before you say what is in it or change it.',
    plain: 'Reads a file in the project’s repository', needs: 'repository', most: 10,
    input: z.object({ path: z.string().trim().min(1).max(300).describe('the exact path from list_code_files') }),
  },
};

const CODE: readonly ToolName[] = ['list_code_files', 'read_code_file'];
/** What is not here has no tools: it works from what the job gives it. */
export const AGENT_TOOLS: Readonly<Partial<Record<AgentId, readonly ToolName[]>>> = {
  intake: ['search_business_context', 'ask_project_memory'],
  'dup-finder': ['find_similar_feature', 'find_past_requests', 'ask_project_memory'],
  requirements: ['find_similar_feature', 'ask_project_memory', 'search_business_context', 'find_past_requests'],
  specs: ['look_up_table', 'look_up_api', 'find_similar_feature', 'ask_project_memory', 'read_standards', 'search_business_context', ...CODE],
  uxui: ['find_similar_feature', 'search_business_context'],
  devops: ['ask_project_memory', 'what_a_change_touches', 'find_existing_tests', 'look_up_table', ...CODE],
  coding: ['look_up_table', 'look_up_api', 'search_project_code', ...CODE],
  'coding-engine': ['look_up_table', 'look_up_api', 'search_project_code', ...CODE],
  testing: ['find_existing_tests', 'what_a_change_touches', 'look_up_api', ...CODE],
  'hidden-test-writer': ['look_up_api', 'search_business_context'],
  'bug-repro': ['search_project_code', 'look_up_api', 'look_up_table', 'what_a_change_touches', 'ask_project_memory', ...CODE],
};
