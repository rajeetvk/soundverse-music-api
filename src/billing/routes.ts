import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { accounts } from '../db/schema.js';
import { listLedger } from './credits.js';
import { PLANS } from './plans.js';

const ledgerEntrySchema = z.object({
  id: z.number(),
  amount: z.number(),
  reason: z.string(),
  referenceId: z.string().nullable(),
  balanceAfter: z.number(),
  createdAt: z.string(),
});

export const billingRoutes: FastifyPluginAsyncZod<AuthDeps> = async (app, deps) => {
  const { db } = deps;
  const auth = requireAuth(deps, 'usage:read');

  // Current plan, its limits, and the credit balance.
  app.get(
    '/v1/usage',
    {
      preHandler: auth,
      schema: {
        response: {
          200: z.object({
            plan: z.object({
              id: z.string(),
              name: z.string(),
              monthlyCredits: z.number(),
              requestsPerMinute: z.number(),
              maxConcurrentJobs: z.number(),
            }),
            credits: z.object({
              balance: z.number(),
              note: z.string(),
            }),
          }),
        },
      },
    },
    async (request) => {
      const [account] = await db
        .select({ plan: accounts.plan, balance: accounts.creditBalance })
        .from(accounts)
        .where(eq(accounts.id, request.auth.accountId));
      return {
        plan: { id: account!.plan, ...PLANS[account!.plan] },
        credits: {
          balance: account!.balance,
          note: 'Live-mode generations spend credits. Test-mode generations are free.',
        },
      };
    },
  );

  // Credit history, newest first. Use ?before=<last id> to page back.
  app.get(
    '/v1/usage/ledger',
    {
      preHandler: auth,
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(20),
          before: z.coerce.number().int().positive().optional(),
        }),
        response: {
          200: z.object({ data: z.array(ledgerEntrySchema), nextBefore: z.number().nullable() }),
        },
      },
    },
    async (request) => {
      const { limit, before } = request.query;
      const rows = await listLedger(db, request.auth.accountId, { limit, before });
      return {
        data: rows.map((r) => ({
          id: r.id,
          amount: r.amount,
          reason: r.reason,
          referenceId: r.referenceId,
          balanceAfter: r.balanceAfter,
          createdAt: r.createdAt.toISOString(),
        })),
        // A full page means there may be more; pass this as ?before= to continue.
        nextBefore: rows.length === limit ? rows[rows.length - 1]!.id : null,
      };
    },
  );
};
