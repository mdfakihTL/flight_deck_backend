import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import type { Db } from '../src/db/db.js';
import { readSettings } from '../src/settings/settingsRepo.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

const PW = 'Shared-Seat-Pass-1';
const URL = '/api/admin/demo-data';

interface WithSettings {
  settings: { demoData: boolean };
}

describe('the demo data switch', () => {
  let db: Db;
  let app: FastifyInstance;
  let boss: string;
  let seat: string;

  const seenBy = async (token: string) => (await call<WithSettings>(app, 'GET', '/api/auth/me', { token })).body.data?.settings;

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    // The pipeline owner is the most powerful seat, and still not the super admin.
    await addUser(db, { username: 'sam', password: PW, role: 'admin' });
    app = await testApp({ db });
    boss = await login(app, 'superadmin', PW);
    seat = await login(app, 'sam', PW);
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('starts off, and everyone reads it with their sign-in', async () => {
    expect(await seenBy(boss)).toEqual({ demoData: false });
    expect(await seenBy(seat)).toEqual({ demoData: false });
    const r = await call<WithSettings>(app, 'POST', '/api/auth/login', { body: { username: 'sam', password: PW } });
    expect(r.body.data?.settings).toEqual({ demoData: false });
  });

  it('refuses everyone but the super admin, and stays as it was', async () => {
    expect((await call(app, 'POST', URL, { body: { on: true } })).status).toBe(401);
    const r = await call(app, 'POST', URL, { token: seat, body: { on: true } });
    expect(r.status).toBe(403);
    expect(r.body.error?.message).toBe('Only the super admin can do this.');
    expect(await readSettings(db)).toEqual({ demoData: false });
  });

  it('lets the super admin turn it on and off for everyone, and records who did', async () => {
    const on = await call<WithSettings>(app, 'POST', URL, { token: boss, body: { on: true } });
    expect(on).toMatchObject({ status: 200, body: { success: true, data: { settings: { demoData: true } } } });
    expect(await seenBy(seat)).toEqual({ demoData: true });
    expect((await recentAudit(db, 1))[0]).toMatchObject({ action: 'settings.demo_data', outcome: 'ok', username: 'superadmin', detail: { on: true } });

    await call(app, 'POST', URL, { token: boss, body: { on: false } });
    expect(await seenBy(seat)).toEqual({ demoData: false });
    expect((await recentAudit(db, 1))[0]).toMatchObject({ action: 'settings.demo_data', detail: { on: false } });
  });

  it('takes only a plain true or false', async () => {
    for (const body of [{}, { on: 'yes' }, { on: 1 }]) expect((await call(app, 'POST', URL, { token: boss, body })).status).toBe(400);
    expect(await readSettings(db)).toEqual({ demoData: false });
  });

  it('reads as off if its row is ever missing, and the switch puts the row back', async () => {
    await db.query("DELETE FROM app_settings WHERE id = 'demo_data'");
    expect(await seenBy(seat)).toEqual({ demoData: false });
    await call(app, 'POST', URL, { token: boss, body: { on: true } });
    expect(await seenBy(seat)).toEqual({ demoData: true });
  });
});
