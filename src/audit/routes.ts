import { and, desc, eq, lt } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { auditEvents } from '../db/schema.js';

// GET /v1/audit_events: the account's audit log, newest first.
// Needs keys:manage: whoever can manage keys can see who managed them.
export const auditRoutes: FastifyPluginAsyncZod<AuthDeps> = async (app, deps) => {
  app.get(
    '/v1/audit_events',
    {
      preHandler: requireAuth(deps, 'keys:manage'),
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
          cursor: z.coerce.number().int().positive().optional(),
          action: z.string().max(50).optional(),
        }),
        response: {
          200: z.object({
            data: z.array(
              z.object({
                id: z.number(),
                action: z.string(),
                actor_type: z.string(),
                actor_key_id: z.string().nullable(),
                target_id: z.string().nullable(),
                details: z.record(z.string(), z.unknown()),
                ip: z.string().nullable(),
                request_id: z.string().nullable(),
                created_at: z.string(),
              }),
            ),
            next_cursor: z.number().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { limit, cursor, action } = request.query;
      const rows = await deps.db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.accountId, request.auth.accountId),
            cursor ? lt(auditEvents.id, cursor) : undefined,
            action ? eq(auditEvents.action, action) : undefined,
          ),
        )
        .orderBy(desc(auditEvents.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      return {
        data: page.map((e) => ({
          id: e.id,
          action: e.action,
          actor_type: e.actorType,
          actor_key_id: e.actorKeyId,
          target_id: e.targetId,
          details: e.details,
          ip: e.ip,
          request_id: e.requestId,
          created_at: e.createdAt.toISOString(),
        })),
        next_cursor: rows.length > limit ? page.at(-1)!.id : null,
      };
    },
  );
};
