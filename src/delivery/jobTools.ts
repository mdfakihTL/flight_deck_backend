import type { Queryable } from '../db/db.js';
import type { OpenWebUIClient } from '../radar/openWebUI.js';
import { addEvent, type DocRow, type RequestPatch, type RequestRow } from './deliveryRepo.js';
import type { AgentId, Stage } from './deliveryRules.js';
import type { Gathered } from './gather.js';
import type { Reachable } from './projects.js';
import type { CodeHost } from './codeHost.js';
import type { CodeFile } from './coder.js';
import type { Look } from './looks.js';

/** What every agent job is made of. */

export interface JobInput {
  /** For reading only. What a job changes, it changes in apply. */
  db: Queryable;
  chat: OpenWebUIClient;
  request: RequestRow;
  got: Gathered;
  /** The repository this request's code is in, if there is one. */
  host: CodeHost | undefined;
  /** The homes FlightDeck can reach, for the question where new code should live. */
  homes: Reachable;
  /** How TLE's applications look today, for a mockup. */
  looks: () => Promise<readonly Look[]>;
  /** The files the agent read whole with its tools so far in this job. */
  opened: () => readonly CodeFile[];
}

export interface JobOutput {
  prompt: string;
  reply: string;
  tries: number;
  /** Runs inside the transaction that ends the job. False: nobody wants the answer any more. */
  apply: (tx: Queryable) => Promise<void | false>;
}

export interface Job {
  agent: AgentId;
  name: string;
  /** For the history: "POA started: …". */
  starts: string;
  /** What project memory is asked about, when that is not the whole request. */
  about?: { title: string; plain: string };
  run: (i: JobInput) => Promise<JobOutput>;
}

const AGENT_NAME: Readonly<Record<AgentId, string>> = { 'flightdeck-poa': 'POA', 'flightdeck-architect': 'Architecture agent', 'flightdeck-tester': 'Testing agent', 'flightdeck-devops': 'AWS DevOps agent', 'flightdeck-coder': 'Coding agent' };
export const agentName = (a: AgentId): string => AGENT_NAME[a];

/** The end of a job: the request is free again, and its failures are forgotten. */
export const FREE = { busy_since: null, busy_token: null, attempts: 0, last_error: null, jira_dirty: true } as const satisfies RequestPatch;

export const newest = <D extends Pick<DocRow, 'kind' | 'version'>>(docs: readonly D[], kind: DocRow['kind']): D | undefined => docs.filter((d) => d.kind === kind).sort((a, b) => b.version - a.version)[0];

export const say = (tx: Queryable, r: RequestRow, agent: AgentId, e: { kind: string; text: string; from?: Stage; to?: Stage; data?: Record<string, unknown> }): Promise<void> =>
  addEvent(tx, r.id, { ...e, actor: 'agent', agentName: agentName(agent), tellJira: true });
