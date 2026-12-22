import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { writeAudit } from '../audit/auditRepo.js';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { findPasswordHash, findUserByUsername, recordFailedLogin, recordSuccessfulLogin, reserveLoginAttempt, setPassword, toPublicUser, type PublicUser } from '../users/usersRepo.js';
import { readSettings, type AppSettings } from '../settings/settingsRepo.js';
import { userOf, type Guards } from './guard.js';
import { burnPasswordCheck, hashPassword, MAX_PASSWORD_LENGTH, verifyPassword } from './password.js';
import { newPasswordProblem } from './passwordRules.js';
import { createSession, purgeOldSessions, revokeOtherSessions, revokeSession } from './sessionsRepo.js';
import { BusyError, createFailureThrottle, createLimiter } from './throttle.js';
import { hashToken, newSessionToken } from './tokens.js';

const USERNAME = /^[a-z][a-z0-9._-]{2,31}$/;

const LoginBody = z.object({
  username: z.string().trim().toLowerCase().min(1).max(64),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

const ChangeBody = z.object({
  currentPassword: z.string().min(1).max(MAX_PASSWORD_LENGTH),
  newPassword: z.string().max(MAX_PASSWORD_LENGTH),
});

export interface LoginResult {
  token: string;
  expiresAt: string;
  user: PublicUser;
  settings: AppSettings;
}

const WRONG = 'Wrong username or password.';
const lockedMessage = (lockMs: number): string =>
  `Too many wrong passwords. This account is locked for ${Math.round(lockMs / 60_000)} minutes. Ask the super admin if you need in sooner.`;

/** Only a well-formed username goes into the audit log, so a password typed in the wrong box never does. */
const safeName = (name: string): string => (USERNAME.test(name) ? name : '(not a username)');

const minutes = (ms: number): number => Math.max(1, Math.ceil(ms / 60_000));

export function registerAuthRoutes(app: FastifyInstance, deps: { db: Db; config: Config; guards: Guards }): void {
  const { db, config, guards } = deps;
  const audit = (req: FastifyRequest, entry: Parameters<typeof writeAudit>[1]) =>
    writeAudit(db, { ip: req.clientIp, ...entry }).catch((err: unknown) => req.log.error({ err }, 'audit write failed'));
  /** Wrong passwords per address and username, so one address cannot lock an account for everyone. */
  const throttle = createFailureThrottle(config.loginIpMaxFailures, config.loginLockMs);
  /** Two scrypt checks at a time, fifty waiting. */
  const slot = createLimiter(2, 50);

  async function checkPassword(password: string, hash: string | null): Promise<boolean> {
    try {
      return await slot(() => (hash === null ? burnPasswordCheck(password) : verifyPassword(password, hash)));
    } catch (e) {
      if (e instanceof BusyError) throw new HttpError(503, 'busy', e.message);
      throw e;
    }
  }

  app.post(
    '/api/auth/login',
    // Per address: slows password guessing. The throttle and the account lock stop it per account.
    { config: { rateLimit: { max: config.loginRatePerMinute, timeWindow: '1 minute' } } },
    async (req) => {
      const parsed = LoginBody.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, 'bad_request', 'Send a username and a password.');
      const { username, password } = parsed.data;
      const key = `${req.clientIp}|${username}`;

      const wait = throttle.blockedFor(key);
      if (wait > 0) {
        await audit(req, { action: 'auth.login_failed', outcome: 'refused', username: safeName(username), detail: { reason: 'throttled' } });
        throw new HttpError(429, 'too_many_tries', `Too many wrong passwords from here. Try again in ${minutes(wait)} minutes.`);
      }

      const user = await findUserByUsername(db, username);
      if (!user || !user.active) {
        await checkPassword(password, null);
        throttle.fail(key);
        await audit(req, { action: 'auth.login_failed', outcome: 'refused', username: safeName(username), detail: { reason: 'unknown_or_inactive' } });
        throw new HttpError(401, 'wrong_credentials', WRONG);
      }
      // Book the attempt before checking, atomically: parallel guesses cannot pass the limit.
      if (!(await reserveLoginAttempt(db, user.id, config.loginMaxFailures, config.loginFailureWindowMs))) {
        await audit(req, { action: 'auth.login_failed', outcome: 'refused', userId: user.id, username: user.username, detail: { reason: 'locked' } });
        throw new HttpError(423, 'locked', lockedMessage(config.loginLockMs));
      }
      if (!(await checkPassword(password, user.password_hash))) {
        const { locked } = await recordFailedLogin(db, user.id, config.loginMaxFailures, config.loginLockMs);
        throttle.fail(key);
        await audit(req, { action: 'auth.login_failed', outcome: 'refused', userId: user.id, username: user.username, detail: { reason: locked ? 'wrong_password_now_locked' : 'wrong_password' } });
        if (locked) throw new HttpError(423, 'locked', lockedMessage(config.loginLockMs));
        throw new HttpError(401, 'wrong_credentials', WRONG);
      }

      const token = newSessionToken();
      const { expiresAt } = await db.transaction(async (tx) => {
        await recordSuccessfulLogin(tx, user.id);
        return createSession(tx, { userId: user.id, tokenHash: hashToken(token), ttlMs: config.sessionTtlMs, ip: req.clientIp, userAgent: req.headers['user-agent'] });
      });
      throttle.clear(key);
      purgeOldSessions(db).catch((err: unknown) => req.log.warn({ err }, 'session purge failed'));
      await audit(req, { action: 'auth.login', outcome: 'ok', userId: user.id, username: user.username });
      const result: LoginResult = { token, expiresAt: expiresAt.toISOString(), user: toPublicUser(user), settings: await readSettings(db) };
      return ok(result);
    },
  );

  /** Wrong current passwords per account on the change-password form: a stolen session can't guess its way to the password. */
  const changeThrottle = createFailureThrottle(5, config.loginLockMs);

  app.post(
    '/api/auth/password',
    { preHandler: guards.requireUser, config: { rateLimit: { max: config.loginRatePerMinute, timeWindow: '1 minute' } } },
    async (req) => {
      const user = userOf(req);
      const parsed = ChangeBody.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, 'bad_request', 'Send your current password and a new one.');
      const { currentPassword, newPassword } = parsed.data;
      const key = `change|${user.id}`;
      const wait = changeThrottle.blockedFor(key);
      if (wait > 0) throw new HttpError(429, 'too_many_tries', `Too many wrong current passwords. Try again in ${minutes(wait)} minutes.`);

      const hash = await findPasswordHash(db, user.id);
      // 403, not 401: the session is fine, only the password typed is wrong (a 401 would sign the app out).
      if (!hash || !(await checkPassword(currentPassword, hash))) {
        changeThrottle.fail(key);
        await audit(req, { action: 'auth.password_change_failed', outcome: 'refused', userId: user.id, username: user.username, detail: { reason: 'wrong_current_password' } });
        throw new HttpError(403, 'wrong_current_password', 'Your current password is not right.');
      }
      const problem = newPasswordProblem(user.username, currentPassword, newPassword);
      if (problem) throw new HttpError(400, 'weak_password', problem);

      const newHash = await hashPassword(newPassword);
      const signedOut = await db.transaction(async (tx) => {
        await setPassword(tx, user.username, newHash);
        return req.sessionTokenHash ? revokeOtherSessions(tx, user.id, req.sessionTokenHash) : 0;
      });
      changeThrottle.clear(key);
      await audit(req, { action: 'auth.password_changed', outcome: 'ok', userId: user.id, username: user.username, detail: { otherSessionsSignedOut: signedOut } });
      return ok({ otherSessionsSignedOut: signedOut });
    },
  );

  app.get('/api/auth/me', { preHandler: guards.requireUser }, async (req) =>
    ok({ user: userOf(req), expiresAt: req.sessionExpiresAt?.toISOString() ?? null, settings: await readSettings(db) }),
  );

  app.post('/api/auth/logout', { preHandler: guards.requireUser }, async (req) => {
    const user = userOf(req);
    if (req.sessionTokenHash) await revokeSession(db, req.sessionTokenHash);
    await audit(req, { action: 'auth.logout', outcome: 'ok', userId: user.id, username: user.username });
    return ok(null);
  });
}
