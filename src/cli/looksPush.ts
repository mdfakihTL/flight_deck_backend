import { loadConfig, loadDotEnv } from '../config.js';
import { loadLooks } from '../delivery/looks.js';
import { hasLooksTable, saveLook } from '../delivery/looksRepo.js';
import { cliDb, run } from './shared.js';

/**
 * npm run looks:push -- <app>: saves the look `looks:sync` took of an application in the database of DATABASE_URL,
 * where the live server reads it. It changes one row and never the tables: those come with a deploy.
 */
run(async () => {
  loadDotEnv();
  const app = process.argv[2] ?? '';
  const dir = loadConfig(process.env).looksDir ?? 'looks.local';
  const look = (await loadLooks(dir, (m) => void process.stderr.write(`${m}\n`))).find((l) => l.app === app);
  if (!look) throw new Error(`There is no look called “${app}” in ${dir}. Use: npm run looks:push -- alumni, after npm run looks:sync.`);
  const db = cliDb();
  try {
    if (!(await hasLooksTable(db))) throw new Error('This database has no table for looks yet (migration 015). Deploy the server first, then run this again. Nothing was changed.');
    const before = await saveLook(db, look);
    process.stdout.write(`Saved the look of ${look.app} (${look.screens.length} screens, commit ${look.commit}) on ${URL.parse(process.env.DATABASE_URL ?? '')?.hostname ?? 'the database'}${before ? `, over the one from commit ${before}` : ''}.\n`);
  } finally {
    await db.close();
  }
});
