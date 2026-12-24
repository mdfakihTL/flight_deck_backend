import { moveRequests } from '../delivery/sameProject.js';
import { cliDb, run } from './shared.js';

/**
 * npm run project:move -- <project> <REQ-…> [<REQ-…> …]: puts requests that got a repository of their own into the
 * project they belong to, in the database of DATABASE_URL. They start again at the branch step; what was approved
 * stays. All of them or none. Repositories are never deleted here: it names those that nobody needs any more.
 */
run(async () => {
  const [project, ...given] = process.argv.slice(2);
  const ids = [...new Set(given.map((x) => x.toUpperCase()))];
  if (!project || ids.length === 0 || ids.some((x) => !/^REQ-\d{1,9}$/.test(x))) throw new Error('Use: npm run project:move -- <project> <REQ-…> [<REQ-…> …], eg npm run project:move -- desk-flow REQ-1003 REQ-1004');
  const db = cliDb();
  try {
    const { moved, held, left } = await moveRequests(db, project, ids);
    process.stdout.write(`Moved ${moved.join(', ')} into “${project}”. They are built there one after the other.\n`);
    if (held.length) process.stdout.write(`Still on hold, press Resume on each when it may go on: ${held.join(', ')}\n`);
    if (left.length) process.stdout.write(`No request is about these any more. Look into them, then delete them by hand: ${left.join(', ')}\n`);
  } finally {
    await db.close();
  }
});
