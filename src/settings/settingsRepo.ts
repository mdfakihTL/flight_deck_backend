import type { Queryable } from '../db/db.js';

/** App-wide switches, the same for everyone. Only the super admin's route writes them. */

export interface AppSettings {
  /** The app shows its made-up demo data on every seat. Off: real data only. */
  demoData: boolean;
}

export async function readSettings(db: Queryable): Promise<AppSettings> {
  const { rows } = await db.query<{ enabled: boolean }>("SELECT enabled FROM app_settings WHERE id = 'demo_data'");
  return { demoData: rows[0]?.enabled ?? false };
}

export async function setDemoData(db: Queryable, on: boolean, userId: number): Promise<AppSettings> {
  await db.query(
    `INSERT INTO app_settings (id, enabled, updated_by) VALUES ('demo_data', $1, $2)
     ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [on, userId],
  );
  return { demoData: on };
}
