import type { Queryable } from '../../db/db.js';
import type { OpenWebUIClient } from '../../radar/openWebUI.js';
import type { CodeHomes, CodeHost } from '../codeHost.js';
import type { CodeFile } from '../coder.js';
import { insertDoc, type DocRow, type RequestRow } from '../deliveryRepo.js';
import type { DocKind, MainAgent } from '../deliveryRules.js';
import type { Focus, Gathered } from '../gather.js';
import type { Look } from '../looks.js';
import type { PackageIndex } from '../npm.js';
import type { ProjectRow } from '../projectRepo.js';
import { cut } from '../say.js';

/** What every agent job is made of. */

export interface JobInput {
  /** For reading only. What a job changes, it changes in apply. */
  db: Queryable;
  /** Calls any of FlightDeck's agents by its id. Each call is metered, and each agent has its own tools. */
  chat: OpenWebUIClient;
  request: RequestRow;
  got: Gathered;
  /** The repository this request's code is in, if there is one. */
  host: CodeHost | undefined;
  project: ProjectRow | null;
  homes: CodeHomes;
  /** How TLE's applications look today, for a mockup. */
  looks: () => Promise<readonly Look[]>;
  /** Where new packages are looked up. Unset: FlightDeck adds none, it only lists what the agents named. */
  packages?: PackageIndex;
  /** The files an agent read whole with its tools so far in this job. */
  opened: () => readonly CodeFile[];
  /** Files written for this request and not merged yet: the agents’ tools show them on top of the repository. */
  lay: (files: readonly CodeFile[]) => void;
}

/** Runs inside the transaction that ends the job, on the request as it is now. False: nobody wants the answer any more. */
export type Apply = (tx: Queryable, r: RequestRow) => Promise<void | false>;

export interface Job {
  name: string;
  /** The main agent whose job it is. */
  agent: MainAgent;
  /** For the history. */
  starts: string;
  /** What project memory is asked about, when that is not the whole request. */
  about?: Focus;
  /** Needs no reading up: Flight Control or a subagent of plain code does it. */
  plain?: boolean;
  run: (i: JobInput) => Promise<Apply>;
}

export const newest = (docs: readonly DocRow[], kind: DocKind): DocRow | undefined => docs.filter((d) => d.kind === kind && d.status !== 'superseded').sort((a, b) => b.version - a.version)[0];
const lastOf = (docs: readonly DocRow[], kind: DocKind): DocRow | undefined => docs.filter((d) => d.kind === kind).sort((a, b) => b.version - a.version)[0];
export const nextVersion = (docs: readonly DocRow[], kind: DocKind): number => (lastOf(docs, kind)?.version ?? 0) + 1;
/** The version a reviewer sent back, to start from. */
export const previousBody = (docs: readonly DocRow[], kind: DocKind): string => lastOf(docs, kind)?.body ?? '';

/** What the app calls each thing. */
export const TITLES: Readonly<Record<DocKind, string>> = {
  candidates: 'What Intake found', tdrf_item: 'Request write-up', brd: 'BRD', mockup: 'Clickable mockup', spec: 'Tech spec (ui/ + api/)', acceptance: 'Acceptance criteria', hidden_tests: 'Hidden acceptance tests',
  test_plan: 'Test plan', context_pack: 'context.md (from the graph)', branch: 'Story branch + spec pack', code_diff: 'Code diff', agent_prompts: 'Coding agent’s prompts and reasoning', scan_summary: 'Scan summary',
  test_report: 'Test evidence', uat_guide: '“How to check it” guide', release_notes: 'Release notes', rollback_point: 'Rollback point',
};

export const makeDoc = (tx: Queryable, r: RequestRow, kind: DocKind, by: string, body: string, preview: string, more: { title?: string; format?: 'html'; meta?: object; data?: object } = {}): Promise<number> =>
  insertDoc(tx, { requestId: r.id, kind, title: more.title ?? TITLES[kind], format: more.format ?? 'markdown', body, preview: cut(preview, 280), by, ...(more.meta ? { meta: more.meta } : {}), ...(more.data ? { data: more.data } : {}) });
