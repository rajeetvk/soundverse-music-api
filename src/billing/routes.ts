import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { getUsage, listLedger } from './allowance.js';

const ledgerEntrySchema = z.object({
  id: z.number(),
  period: z.string(),
  type: z.string(),
  credits: z.number(),
  overage_credits: z.number(),
  license: z.string().nullable(),
  duration_sec: z.number().nullable(),
  reference_id: z.string().nullable(),
  api_key_id: z.string().nullable(),
  used_after: z.number(),
  created_at: z.string(),
});

export const billingRoutes: FastifyPluginAsyncZod<AuthDeps> = async (app, deps) => {
  const { db } = deps;
  const auth = requireAuth(deps, 'usage:read');

  // Usage and remaining allowance for the current period (calendar month, UTC).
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
              monthly_credits: z.number(),
              max_parallel: z.number(),
              requests_per_hour: z.number(),
              requests_per_day: z.number(),
              licenses: z.array(z.string()),
              overage_allowed: z.boolean(),
              live_mode_allowed: z.boolean(),
            }),
            period: z.object({ id: z.string(), start: z.string(), resets_at: z.string() }),
            credits: z.object({
              allowance: z.number(),
              used: z.number(),
              remaining: z.number(),
              overage: z.number(),
            }),
            by_day: z.array(z.object({ date: z.string(), credits: z.number() })),
            by_key: z.array(z.object({ key_id: z.string().nullable(), credits: z.number() })),
            note: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const u = await getUsage(db, request.auth.accountId);
      return {
        plan: {
          id: u.plan.id,
          name: u.plan.name,
          monthly_credits: u.plan.monthlyCredits,
          max_parallel: u.plan.maxParallel,
          requests_per_hour: u.plan.requestsPerHour,
          requests_per_day: u.plan.requestsPerDay,
          licenses: u.plan.licenses,
          overage_allowed: u.plan.overageAllowed,
          live_mode_allowed: u.plan.liveModeAllowed,
        },
        period: { id: u.period.id, start: u.period.start, resets_at: u.period.resetsAt },
        credits: u.credits,
        by_day: u.byDay,
        by_key: u.byKey.map((k) => ({ key_id: k.keyId, credits: k.credits })),
        note: 'Only live-mode generations use allowance. Test-mode generations are free.',
      };
    },
  );

  // Every charge and refund, newest first. Use ?before=<last id> to page back.
  app.get(
    '/v1/usage/ledger',
    {
      preHandler: auth,
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(20),
          before: z.coerce.number().int().positive().optional(),
        }),
        response: { 200: z.object({ data: z.array(ledgerEntrySchema), next_before: z.number().nullable() }) },
      },
    },
    async (request) => {
      const { limit, before } = request.query;
      const rows = await listLedger(db, request.auth.accountId, { limit, before });
      return {
        data: rows.map((r) => ({
          id: r.id,
          period: r.period,
          type: r.entryType,
          credits: r.credits,
          overage_credits: r.overageCredits,
          license: r.license,
          duration_sec: r.durationSec,
          reference_id: r.referenceId,
          api_key_id: r.apiKeyId,
          used_after: r.usedAfter,
          created_at: r.createdAt.toISOString(),
        })),
        next_before: rows.length === limit ? rows[rows.length - 1]!.id : null,
      };
    },
  );
};
