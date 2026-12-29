import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import type { Db } from '../src/db/db.js';
import { addUser, call, login, testApp, testConfig, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';
const SUPER_PW = 'Sup3r-Adm1n-Pass-Word-Long-Enough';

describe('sign-in', () => {
  let db: Db;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'kabir', password: PW, role: 'developer', displayName: 'Kabir Rao' });
    await addUser(db, { username: 'farah', password: PW, role: 'tech_lead' });
    await addUser(db, { username: 'lockme', password: PW, role: 'qa', personaId: 'ishita' });
    await addUser(db, { username: 'gone', password: PW, role: 'qa', personaId: 'sneha' });
    await addUser(db, { username: 'superadmin', password: SUPER_PW, role: 'super_admin' });
    await db.query("UPDATE users SET active = false WHERE username = 'gone'");
    app = await testApp({ db });
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('gives a token, its expiry and the account (never the hash) for the right password', async () => {
    const r = await call<{ token: string; expiresAt: string; user: Record<string, unknown> }>(app, 'POST', '/api/auth/login', { body: { username: 'kabir', password: PW } });
    expect(r.status).toBe(200);
    expect(r.body.data?.token).toMatch(/^fd_[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(r.body.data?.expiresAt ?? '')).toBeGreaterThan(Date.now() + 11 * 3_600_000);
    expect(r.body.data?.user).toEqual({ id: expect.any(Number), username: 'kabir', displayName: 'Kabir Rao', role: 'developer', personaId: 'kabir', superAdmin: false });
    expect(JSON.stringify(r.body)).not.toContain('scrypt');
  });

  it('takes the username in any case and with spaces around it', async () => {
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: '  KABIR ', password: PW } })).status).toBe(200);
  });

  it('says the same thing for a wrong password and an unknown user', async () => {
    const wrong = await call(app, 'POST', '/api/auth/login', { body: { username: 'farah', password: 'nope-nope-nope' } });
    const unknown = await call(app, 'POST', '/api/auth/login', { body: { username: 'nobody', password: 'nope-nope-nope' } });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.body.error?.code).toBe('wrong_credentials');
  });

  it('refuses a switched-off account like an unknown one', async () => {
    const r = await call(app, 'POST', '/api/auth/login', { body: { username: 'gone', password: PW } });
    expect(r.status).toBe(401);
  });

  it('refuses a bad body with a plain message', async () => {
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'kabir' } })).status).toBe(400);
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'kabir', password: 'x'.repeat(300) } })).status).toBe(400);
    const text = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/xml' }, payload: '<hi/>' });
    expect(text.statusCode).toBe(415);
    expect(text.json().success).toBe(false);
  });

  it('locks an account after five wrong passwords, even for the right one, and logs each try', async () => {
    const tries = [];
    for (let i = 0; i < 5; i += 1) tries.push((await call(app, 'POST', '/api/auth/login', { body: { username: 'lockme', password: `wrong-${i}-password` } })).status);
    expect(tries).toEqual([401, 401, 401, 401, 423]);
    const right = await call(app, 'POST', '/api/auth/login', { body: { username: 'lockme', password: PW } });
    expect(right.status).toBe(423);
    expect(right.body.error?.message).toMatch(/locked for 15 minutes/);
    const log = (await recentAudit(db, 100)).filter((e) => e.username === 'lockme');
    expect(log.map((e) => e.detail.reason)).toContain('wrong_password_now_locked');
    expect(log.map((e) => e.detail.reason)).toContain('locked');
    expect(JSON.stringify(log)).not.toContain('wrong-0-password');
  });

  it('unlocks once the lock time has passed', async () => {
    await db.query("UPDATE users SET locked_until = now() - interval '1 second' WHERE username = 'lockme'");
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'lockme', password: PW } })).status).toBe(200);
  });

  it('lets only the allowed number of parallel guesses reach the password check', async () => {
    await addUser(db, { username: 'racer', password: PW, role: 'qa', personaId: 'sneha' });
    const statuses = await Promise.all(
      Array.from({ length: 12 }, (_, i) => call(app, 'POST', '/api/auth/login', { body: { username: 'racer', password: `parallel-guess-${i}` } }).then((r) => r.status)),
    );
    const checked = (await recentAudit(db, 100)).filter((e) => e.username === 'racer' && String(e.detail.reason).startsWith('wrong_password'));
    expect(checked).toHaveLength(5);
    expect(statuses.every((s) => s === 401 || s === 423)).toBe(true);
    expect(statuses.filter((s) => s === 423).length).toBeGreaterThanOrEqual(7);
    const { rows } = await db.query<{ locked: boolean }>("SELECT locked_until > now() AS locked FROM users WHERE username = 'racer'");
    expect(rows[0]?.locked).toBe(true);
  });

  it('forgets old wrong passwords after the window', async () => {
    await addUser(db, { username: 'slowpoke', password: PW, role: 'qa', personaId: 'sneha' });
    for (let i = 0; i < 4; i += 1) await call(app, 'POST', '/api/auth/login', { body: { username: 'slowpoke', password: `old-wrong-${i}-pass` } });
    await db.query("UPDATE users SET last_failed_at = now() - interval '2 hours' WHERE username = 'slowpoke'");
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'slowpoke', password: 'one-more-wrong' } })).status).toBe(401);
    const { rows } = await db.query<{ failed_logins: number }>("SELECT failed_logins FROM users WHERE username = 'slowpoke'");
    expect(rows[0]?.failed_logins).toBe(1);
  });

  it('never writes a password typed in the username box to the log', async () => {
    await call(app, 'POST', '/api/auth/login', { body: { username: 'My Secret Pass 123!', password: 'whatever-it-is' } });
    const last = (await recentAudit(db, 1))[0];
    expect(last?.username).toBe('(not a username)');
  });

  it('tells who is signed in from the token, and refuses a missing, malformed or unknown one', async () => {
    const token = await login(app, 'kabir', PW);
    const me = await call<{ user: { username: string }; expiresAt: string }>(app, 'GET', '/api/auth/me', { token });
    expect(me.status).toBe(200);
    expect(me.body.data?.user.username).toBe('kabir');
    expect(me.body.data?.expiresAt).toEqual(expect.any(String));
    expect((await call(app, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await call(app, 'GET', '/api/auth/me', { headers: { authorization: 'Bearer not-ours' } })).status).toBe(401);
    expect((await call(app, 'GET', '/api/auth/me', { token: `fd_${'A'.repeat(43)}` })).status).toBe(401);
  });

  it('keeps only a hash of the token in the database', async () => {
    const token = await login(app, 'farah', PW);
    const { rows } = await db.query<{ token_hash: string }>('SELECT token_hash FROM sessions');
    expect(rows.some((r) => r.token_hash === token)).toBe(false);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
  });

  it('ends the session on sign-out', async () => {
    const token = await login(app, 'kabir', PW);
    expect((await call(app, 'POST', '/api/auth/logout', { token })).status).toBe(200);
    expect((await call(app, 'GET', '/api/auth/me', { token })).status).toBe(401);
  });

  it('ends an expired session, and a session of an account that is switched off', async () => {
    const token = await login(app, 'farah', PW);
    await db.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
    expect((await call(app, 'GET', '/api/auth/me', { token })).status).toBe(401);
    const again = await login(app, 'farah', PW);
    await db.query("UPDATE users SET active = false WHERE username = 'farah'");
    expect((await call(app, 'GET', '/api/auth/me', { token: again })).status).toBe(401);
    await db.query("UPDATE users SET active = true WHERE username = 'farah'");
  });

  it('marks the super admin, who has no fixed seat', async () => {
    const r = await call<{ user: { superAdmin: boolean; personaId: string | null; role: string } }>(app, 'POST', '/api/auth/login', { body: { username: 'superadmin', password: SUPER_PW } });
    expect(r.body.data?.user).toMatchObject({ superAdmin: true, personaId: null, role: 'super_admin' });
  });

  it('lets only the super admin list accounts and read the audit log', async () => {
    const dev = await login(app, 'kabir', PW);
    const boss = await login(app, 'superadmin', SUPER_PW);
    expect((await call(app, 'GET', '/api/admin/users', { token: dev })).status).toBe(403);
    expect((await call(app, 'GET', '/api/admin/audit', { token: dev })).status).toBe(403);
    const users = await call<{ users: { username: string; lastLoginAt: string | null }[] }>(app, 'GET', '/api/admin/users', { token: boss });
    expect(users.status).toBe(200);
    expect(users.body.data?.users.map((u) => u.username)).toContain('kabir');
    expect(JSON.stringify(users.body)).not.toContain('scrypt');
    const audit = await call<{ entries: { action: string }[] }>(app, 'GET', '/api/admin/audit?limit=5', { token: boss });
    expect(audit.body.data?.entries).toHaveLength(5);
    expect((await call(app, 'GET', '/api/admin/audit?limit=9999', { token: boss })).status).toBe(400);
  });
});

describe('the API around sign-in', () => {
  let db: Db;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = await testDb();
    app = await testApp({ db });
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('answers the health check with the database state', async () => {
    const r = await call(app, 'GET', '/healthz');
    expect(r).toEqual({ status: 200, body: { success: true, data: { status: 'ok', db: 'up' } } });
  });

  it('says in the health check which version runs', async () => {
    const live = await testApp({ db, config: testConfig({ version: '387543e' }) });
    expect((await call(live, 'GET', '/healthz')).body.data).toEqual({ status: 'ok', db: 'up', version: '387543e' });
    await live.close();
  });

  it('says 503 when the database is down', async () => {
    const down = await testApp({ db: { ...db, ping: async () => false } });
    expect((await call(down, 'GET', '/healthz')).status).toBe(503);
    await down.close();
  });

  it('answers an unknown route in the same shape', async () => {
    const r = await call(app, 'GET', '/nope');
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ success: false, error: { code: 'not_found', message: 'No such route.' } });
  });

  it('lets the FlightDeck app call it from its own address only', async () => {
    const mine = await app.inject({ method: 'OPTIONS', url: '/api/auth/login', headers: { origin: 'https://flightdeck.example', 'access-control-request-method': 'POST' } });
    expect(mine.headers['access-control-allow-origin']).toBe('https://flightdeck.example');
    const other = await app.inject({ method: 'OPTIONS', url: '/api/auth/login', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sends security headers', async () => {
    const r = await app.inject({ method: 'GET', url: '/healthz' });
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['strict-transport-security']).toBeDefined();
  });

  it('slows password guessing from one address', async () => {
    const limited = await testApp({ db, config: testConfig({ loginRatePerMinute: 10 }) });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await call(limited, 'POST', '/api/auth/login', { body: { username: 'x-user', password: 'guess-guess' } })).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    await limited.close();
  });

  it('makes one address wait after a few wrong passwords for a username, without locking it for others', async () => {
    await addUser(db, { username: 'target', password: PW, role: 'qa', personaId: 'sneha' });
    const guarded = await testApp({ db, config: testConfig({ loginIpMaxFailures: 3, trustProxyHops: 1 }) });
    const from = (ip: string, password: string) => call(guarded, 'POST', '/api/auth/login', { body: { username: 'target', password }, headers: { 'x-forwarded-for': ip } });
    for (let i = 0; i < 3; i += 1) expect((await from('203.0.113.9', `bad-guess-${i}-x`)).status).toBe(401);
    const blocked = await from('203.0.113.9', PW);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error?.code).toBe('too_many_tries');
    expect((await from('198.51.100.7', PW)).status).toBe(200);
    await guarded.close();
  });

  it('reads the caller’s address from the last proxy only, so a faked X-Forwarded-For entry is ignored', async () => {
    const guarded = await testApp({ db, config: testConfig({ loginIpMaxFailures: 2, trustProxyHops: 1 }) });
    const spoof = (fake: string) => call(guarded, 'POST', '/api/auth/login', { body: { username: 'nobody-here', password: 'whatever-pass' }, headers: { 'x-forwarded-for': `${fake}, 192.0.2.1` } });
    expect((await spoof('10.0.0.1')).status).toBe(401);
    expect((await spoof('10.0.0.2')).status).toBe(401);
    expect((await spoof('10.0.0.3')).status).toBe(429);
    await guarded.close();
  });

  it('reads the visitor from CF-Connecting-IP when set up to, for limits and the audit log alike', async () => {
    await addUser(db, { username: 'cfuser', password: PW, role: 'qa', personaId: 'sneha' });
    await addUser(db, { username: 'cfboss', password: PW, role: 'super_admin' });
    const cf = await testApp({ db, config: testConfig({ loginIpMaxFailures: 2, clientIpHeader: 'cf-connecting-ip' }) });
    const from = (ip: string, password: string) => call(cf, 'POST', '/api/auth/login', { body: { username: 'cfuser', password }, headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': '6.6.6.6' } });
    expect((await from('203.0.113.5', 'bad-guess-one')).status).toBe(401);
    expect((await from('203.0.113.5', 'bad-guess-two')).status).toBe(401);
    expect((await from('203.0.113.5', PW)).status).toBe(429);
    expect((await from('198.51.100.9', PW)).status).toBe(200);
    expect((await recentAudit(db, 1))[0]).toMatchObject({ action: 'auth.login', ip: '198.51.100.9' });

    const boss = (await call<{ token: string }>(cf, 'POST', '/api/auth/login', { body: { username: 'cfboss', password: PW }, headers: { 'cf-connecting-ip': '198.51.100.20' } })).body.data?.token ?? '';
    const who = await call<{ clientIp: string; headers: Record<string, string | null> }>(cf, 'GET', '/api/admin/whoami', { token: boss, headers: { 'cf-connecting-ip': '198.51.100.20' } });
    expect(who.body.data).toMatchObject({ clientIp: '198.51.100.20', headers: { 'cf-connecting-ip': '198.51.100.20' } });
    const dev = (await call<{ token: string }>(cf, 'POST', '/api/auth/login', { body: { username: 'cfuser', password: PW }, headers: { 'cf-connecting-ip': '198.51.100.21' } })).body.data?.token ?? '';
    expect((await call(cf, 'GET', '/api/admin/whoami', { token: dev })).status).toBe(403);
    await cf.close();
  });

  it('turns an unexpected failure into a plain 500 without details', async () => {
    const broken = await testApp({ db: { ...db, query: async () => { throw new Error('secret internals'); } } });
    const r = await call(broken, 'POST', '/api/auth/login', { body: { username: 'kabir', password: 'whatever-pass' } });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain('secret internals');
    await broken.close();
  });
});
