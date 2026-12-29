import { UpstreamError } from '../radar/upstream.js';

/** Reading what GitHub's API answers: nothing in it is taken for granted. */

export type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const nullOn = (statuses: readonly number[]) => async (work: Promise<unknown>): Promise<unknown> =>
  work.catch((e: unknown) => {
    if (e instanceof UpstreamError && e.status !== undefined && statuses.includes(e.status)) return null;
    throw e;
  });
export const orNull = nullOn([404]);
/** Null when the token may not see it. */
export const orClosed = nullOn([403, 404]);
