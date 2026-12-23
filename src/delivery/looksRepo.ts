import type { Queryable } from '../db/db.js';
import { loadLooks, readLook, type Look } from './looks.js';

/**
 * Where looks are kept: in the database for the live server, and in a folder on a laptop, where `looks:sync` writes
 * them. A look in the folder goes before the one in the database, so a new one can be tried before it is saved.
 */

export async function listLooks(db: Queryable, warn: (message: string) => void): Promise<Look[]> {
  const { rows } = await db.query<{ app: string; body: unknown }>('SELECT app, body FROM app_looks ORDER BY app');
  return rows.flatMap(({ app, body }) => {
    const look = readLook(body);
    if (!look) warn(`The look of ${app} in the database is not one FlightDeck can read. Run npm run looks:sync and looks:push again.`);
    return look ? [look] : [];
  });
}

/** Saves a look over the one that was there. Gives back the commit that one was from, or null. */
export async function saveLook(db: Queryable, look: Look): Promise<string | null> {
  const { rows } = await db.query<{ commit: string }>('SELECT commit FROM app_looks WHERE app = $1', [look.app]);
  await db.query(
    `INSERT INTO app_looks (app, commit, taken_at, body) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (app) DO UPDATE SET commit = EXCLUDED.commit, taken_at = EXCLUDED.taken_at, body = EXCLUDED.body, saved_at = now()`,
    [look.app, look.commit, look.takenAt, JSON.stringify(look)],
  );
  return rows[0]?.commit ?? null;
}

/** Whether this database has a place for looks: migration 015 comes with the server's next deploy. */
export async function hasLooksTable(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ name: string | null }>("SELECT to_regclass('app_looks')::text AS name");
  return (rows[0]?.name ?? null) !== null;
}

/** Every look there is. A mockup is a help, not a need: when the database does not answer, the folder's still count. */
export async function allLooks(db: Queryable, dir: string | undefined, warn: (message: string) => void): Promise<Look[]> {
  const here = dir ? await loadLooks(dir, warn) : [];
  const kept = await listLooks(db, warn).catch((e: unknown) => {
    warn(`The looks in the database could not be read: ${e instanceof Error ? e.message : 'no answer'}`);
    return [];
  });
  return [...here, ...kept.filter((k) => !here.some((h) => h.app === k.app))];
}
