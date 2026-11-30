import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { DB } from '../db/client.js';
import { accounts, plans } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit, requestActor } from '../audit/log.js';

// Operator-only endpoint to change an account's plan without a deploy.
// Protected by ADMIN_TOKEN (sent as "x-admin-token"). If ADMIN_TOKEN is not
// set, the route isn't registered at all.
export const adminRoutes: FastifyPluginAsyncZod<{ db: DB; adminToken: string }> = async (app, { db, adminToken }) => {
  app.addHook('preHandler', async (request) => {
    const given = Buffer.from(String(request.headers['x-admin-token'] ?? ''));
    const expected = Buffer.from(adminToken);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ApiError(401, 'invalid_admin_token', 'Missing or invalid admin token');
    }
  });

  app.patch(
    '/v1/admin/accounts/:id/plan',
    {
      schema: {
        params: z.object({ id: z.uuid() }),
        body: z.object({ plan: z.string().min(1) }),
        response: { 200: z.object({ account_id: z.string(), plan: z.string() }) },
      },
    },
    async (request) => {
      const [plan] = await db.select().from(plans).where(eq(plans.id, request.body.plan));
      if (!plan) throw new ApiError(400, 'unknown_plan', `No plan called "${request.body.plan}"`);

      const row = await db.transaction(async (tx) => {
        const [before] = await tx
          .select({ planId: accounts.planId })
          .from(accounts)
          .where(eq(accounts.id, request.params.id))
          .for('update');
        if (!before) throw new ApiError(404, 'not_found', 'Account not found');
        const [updated] = await tx
          .update(accounts)
          .set({ planId: plan.id })
          .where(eq(accounts.id, request.params.id))
          .returning({ id: accounts.id });
        await recordAudit(
          tx,
          { accountId: updated!.id, action: 'account.plan_changed', targetId: updated!.id, details: { from: before.planId, to: plan.id } },
          requestActor(request, 'admin'),
        );
        return updated!;
      });

      request.log.info({ accountId: row.id, plan: plan.id }, 'plan changed by admin');
      return { account_id: row.id, plan: plan.id };
    },
  );
};
