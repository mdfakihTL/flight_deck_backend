import type { Queryable } from '../../db/db.js';
import type { RequestRow } from '../deliveryRepo.js';
import { branchJob, buildJob, READBACK } from './build.js';
import { releaseJob, testJob } from './finish.js';
import { INTAKE, RESEARCH } from './front.js';
import type { Job } from './job.js';
import { specJob } from './spec.js';

/** The job an agent is due to do on this request now, if any. */
export async function jobFor(db: Queryable, r: RequestRow): Promise<Job | null> {
  switch (r.stage) {
    case 'intake': return INTAKE;
    case 'research': return RESEARCH;
    case 'spec': return specJob(r);
    case 'branch': return branchJob(r);
    case 'h3': return r.readback === 'asked' ? READBACK : null;
    case 'build': return buildJob(db, r);
    case 'test': return testJob(db, r);
    case 'release': return releaseJob(r);
    default: return null;
  }
}
