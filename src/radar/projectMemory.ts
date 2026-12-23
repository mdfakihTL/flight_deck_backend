import type { ProjectMemoryConfig } from '../config.js';
import {
  askCall,
  freshnessCall,
  MEMORY_MAX_UPSTREAM,
  readFreshness,
  readIndexed,
  readLookUp,
  readMemoryAnswer,
  readRpc,
  toolCall,
  type Freshness,
  type McpToolCall,
  type MemoryAnswer,
} from './memoryRules.js';
import { isTimeout, readCapped, UpstreamError, type Fetch } from './upstream.js';

/**
 * The team's project memory (an MCP server over streamable HTTP), called with the Radar's own key.
 * Every call is logged on their side under radar-agent, with our question and task.
 */

export interface ProjectMemoryClient {
  readonly projects: readonly string[];
  ask(project: string, question: string, task: string): Promise<MemoryAnswer>;
  freshness(project: string, task: string): Promise<Freshness>;
  /** One exact look-up in the code graph (a table, a route, a name), without AI. Empty when it finds nothing. */
  lookUp(project: string, tool: string, q: string, task: string): Promise<string>;
  /** Whether the graph has this project at all. */
  knows(project: string, task: string): Promise<boolean>;
}

const ASK_TIMEOUT_MS = 45_000;
const FRESHNESS_TIMEOUT_MS = 15_000;
const LOOKUP_TIMEOUT_MS = 20_000;

export function createProjectMemoryClient(cfg: ProjectMemoryConfig, fetchImpl: Fetch = fetch): ProjectMemoryClient {
  async function rpc(project: string, body: McpToolCall, timeoutMs: number): Promise<unknown> {
    const url = new URL(cfg.url);
    url.searchParams.set('project', project);
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new UpstreamError('project_memory', isTimeout(e) ? 'Project memory took too long to answer.' : 'Project memory could not be reached.');
    }
    if (res.status === 401) throw new UpstreamError('project_memory', 'Project memory refused FlightDeck’s key. Check PROJECT_MEMORY_KEY on the server.', 401);
    if (res.status === 403) throw new UpstreamError('project_memory', `Project memory does not let the Radar’s key use this tool or project (${project}).`, 403);
    if (res.status === 404) throw new UpstreamError('project_memory', `Project memory has no project called ${project}.`, 404);
    if (res.status === 502) throw new UpstreamError('project_memory', 'Project memory’s AI service had a problem. Try again in a minute.', 502);
    if (!res.ok) throw new UpstreamError('project_memory', `Project memory answered with an error (HTTP ${res.status}).`, res.status);
    const text = await readCapped(res, MEMORY_MAX_UPSTREAM);
    if (text === null) throw new UpstreamError('project_memory', 'Project memory’s answer was too long.');
    return readRpc(text, res.headers.get('content-type') ?? '');
  }

  return {
    projects: cfg.projects,
    async ask(project, question, task) {
      const answer = readMemoryAnswer(await rpc(project, askCall(project, question, task), ASK_TIMEOUT_MS));
      if (!answer) throw new UpstreamError('project_memory', 'Project memory answered, but with nothing to use.');
      return answer;
    },
    async freshness(project, task) {
      const f = readFreshness(await rpc(project, freshnessCall(project, task), FRESHNESS_TIMEOUT_MS));
      if (!f) throw new UpstreamError('project_memory', 'Project memory did not say whether it is up to date.');
      return f;
    },
    async lookUp(project, tool, q, task) {
      return readLookUp(await rpc(project, toolCall(tool, { q, question: `Look up: ${q}`, task, project }), LOOKUP_TIMEOUT_MS));
    },
    async knows(project, task) {
      return readIndexed(await rpc(project, freshnessCall(project, task), FRESHNESS_TIMEOUT_MS));
    },
  };
}
