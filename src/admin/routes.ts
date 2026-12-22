import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { recentAudit, writeAudit } from '../audit/auditRepo.js';
import { userOf, type Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { setDemoData } from '../settings/settingsRepo.js';
import { listAccounts } from '../users/usersRepo.js';

/** The super admin sees every account and the audit log, and flips app-wide switches. Nobody else reaches these. */

const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });
const SwitchBody = z.object({ on: z.boolean() });

export function registerAdminRoutes(app: FastifyInstance, deps: { db: Db; guards: Guards }): void {
  const { db, guards } = deps;

  app.get('/api/admin/users', { preHandler: guards.requireSuperAdmin }, async () => ok({ users: await listAccounts(db) }));

  /** What the API sees for the caller: to check that the visitor's real address comes through. */
  app.get('/api/admin/whoami', { preHandler: guards.requireSuperAdmin }, async (req) => {
    const h = (name: string): string | null => {
      const v = req.headers[name];
      return typeof v === 'string' ? v.slice(0, 300) : null;
    };
    return ok({
      clientIp: req.clientIp,
      proxyIp: req.ip,
      chain: req.ips ?? [],
      headers: { 'cf-connecting-ip': h('cf-connecting-ip'), 'true-client-ip': h('true-client-ip'), 'x-forwarded-for': h('x-forwarded-for'), 'x-real-ip': h('x-real-ip') },
    });
  });

  app.get('/api/admin/audit', { preHandler: guards.requireSuperAdmin }, async (req) => {
    const q = AuditQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, 'bad_request', 'limit must be 1–500.');
    return ok({ entries: await recentAudit(db, q.data.limit) });
  });

  /** The made-up demo data, on or off for everyone. The switch and its audit entry are saved together. */
  app.post('/api/admin/demo-data', { preHandler: guards.requireSuperAdmin }, async (req) => {
    const body = SwitchBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'bad_request', 'Send { "on": true } or { "on": false }.');
    const user = userOf(req);
    const { on } = body.data;
    const settings = await db.transaction(async (tx) => {
      const saved = await setDemoData(tx, on, user.id);
      await writeAudit(tx, { action: 'settings.demo_data', outcome: 'ok', userId: user.id, username: user.username, detail: { on }, ip: req.clientIp });
      return saved;
    });
    return ok({ settings });
  });
}
