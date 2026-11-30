import { randomBytes } from 'node:crypto';
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { accounts, webhookDeliveries, webhookEndpoints, webhookEvents } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { errorSchema } from '../keys/schemas.js';
import { EVENT_TYPES } from './events.js';
import { keyActor, recordAudit } from '../audit/log.js';
import { idempotencyHeader, sendOutcome, withIdempotency } from '../lib/idempotency.js';
import { generateWebhookSecret } from './signature.js';
import type { UrlGuard } from './url-guard.js';

export const MAX_ENDPOINTS_PER_ACCOUNT = 10;

type Endpoint = typeof webhookEndpoints.$inferSelect;

const endpointSchema = z.object({
  id: z.string(),
  object: z.literal('webhook_endpoint'),
  url: z.string(),
  mode: z.enum(['test', 'live']),
  events: z.array(z.string()),
  description: z.string().nullable(),
  created_at: z.string(),
});

function toPublicEndpoint(e: Endpoint) {
  return {
    id: e.id,
    object: 'webhook_endpoint' as const,
    url: e.url,
    mode: e.mode,
    events: e.events,
    description: e.description,
    created_at: e.createdAt.toISOString(),
  };
}

export const webhookRoutes: FastifyPluginAsyncZod<AuthDeps & { guard: UrlGuard }> = async (app, deps) => {
  const { db, guard } = deps;
  const auth = requireAuth(deps, 'webhooks:manage');

  // Endpoints belong to the mode of the key that made them, and a key only
  // sees and deletes endpoints of its own mode. A leaked test key can't read
  // or remove the endpoints that receive live traffic.
  const ownEndpoint = (accountId: string, mode: 'test' | 'live', id: string) =>
    and(
      eq(webhookEndpoints.id, id),
      eq(webhookEndpoints.accountId, accountId),
      eq(webhookEndpoints.mode, mode),
      isNull(webhookEndpoints.deletedAt),
    );

  app.post(
    '/v1/webhook_endpoints',
    {
      preHandler: auth,
      schema: {
        body: z.object({
          url: z.string().max(2048),
          events: z
            .array(z.enum(EVENT_TYPES))
            .min(1)
            .transform((list) => [...new Set(list)])
            .default([...EVENT_TYPES]),
          description: z.string().max(200).optional(),
        }),
        headers: idempotencyHeader,
        response: { 201: endpointSchema.extend({ secret: z.string().nullable() }), 409: errorSchema, 422: errorSchema },
      },
    },
    async (request, reply) => {
      const { accountId, mode } = request.auth;
      const url = await guard.assertSafeUrl(request.body.url); // 422 for 169.254.169.254 and friends

      const outcome = await withIdempotency(
        db,
        request,
        async (tx) => {
          // Lock the account row so two concurrent requests can't both see
          // "9 endpoints" and both add a 10th and 11th.
          await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, accountId)).for('update');
          const [{ n }] = await tx
            .select({ n: count() })
            .from(webhookEndpoints)
            .where(and(eq(webhookEndpoints.accountId, accountId), isNull(webhookEndpoints.deletedAt)));
          if (n >= MAX_ENDPOINTS_PER_ACCOUNT) {
            throw new ApiError(409, 'webhook_endpoint_limit', `An account can have at most ${MAX_ENDPOINTS_PER_ACCOUNT} webhook endpoints`);
          }
          const [created] = await tx
            .insert(webhookEndpoints)
            .values({
              id: `we_${randomBytes(12).toString('hex')}`,
              accountId,
              mode,
              url: url.toString(),
              events: request.body.events,
              description: request.body.description ?? null,
              secret: generateWebhookSecret(),
            })
            .returning();
          await recordAudit(
            tx,
            { accountId, action: 'webhook_endpoint.created', targetId: created!.id, details: { url: created!.url, mode } },
            keyActor(request),
          );
          // The secret is in this response and never again (like API keys).
          return { status: 201, body: { ...toPublicEndpoint(created!), secret: created!.secret as string | null } };
        },
        // Not saved for Idempotency-Key replays: a replay returns secret: null.
        (body) => ({ ...body, secret: null }),
      );
      return sendOutcome(reply, outcome);
    },
  );

  app.get(
    '/v1/webhook_endpoints',
    { preHandler: auth, schema: { response: { 200: z.object({ data: z.array(endpointSchema) }) } } },
    async (request) => {
      const rows = await db
        .select()
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.accountId, request.auth.accountId),
            eq(webhookEndpoints.mode, request.auth.mode),
            isNull(webhookEndpoints.deletedAt),
          ),
        )
        .orderBy(desc(webhookEndpoints.createdAt));
      return { data: rows.map(toPublicEndpoint) };
    },
  );

  app.delete(
    '/v1/webhook_endpoints/:id',
    {
      preHandler: auth,
      schema: {
        params: z.object({ id: z.string().max(100) }),
        response: { 200: z.object({ id: z.string(), deleted: z.literal(true) }), 404: errorSchema },
      },
    },
    async (request) => {
      const { accountId, mode } = request.auth;
      const deleted = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(webhookEndpoints)
          .set({ deletedAt: new Date() })
          .where(ownEndpoint(accountId, mode, request.params.id))
          .returning({ id: webhookEndpoints.id });
        if (row) {
          await recordAudit(tx, { accountId, action: 'webhook_endpoint.deleted', targetId: row.id }, keyActor(request));
          // Nothing more goes to a deleted endpoint.
          await tx
            .update(webhookDeliveries)
            .set({ status: 'canceled', lastError: 'Endpoint was deleted' })
            .where(and(eq(webhookDeliveries.endpointId, row.id), eq(webhookDeliveries.status, 'pending')));
        }
        return row;
      });
      // Same 404 for "doesn't exist", "another account's" and "other mode's".
      if (!deleted) throw new ApiError(404, 'webhook_endpoint_not_found', 'No webhook endpoint with that id');
      return { id: deleted.id, deleted: true as const };
    },
  );

  // Not in the brief's minimum surface, but without it a developer whose
  // webhooks aren't arriving has no way to see why.
  app.get(
    '/v1/webhook_endpoints/:id/deliveries',
    {
      preHandler: auth,
      schema: {
        params: z.object({ id: z.string().max(100) }),
        response: {
          200: z.object({
            data: z.array(
              z.object({
                id: z.string(),
                event_id: z.string(),
                event_type: z.string(),
                status: z.string(),
                attempts: z.number(),
                last_status_code: z.number().nullable(),
                last_error: z.string().nullable(),
                next_attempt_at: z.string().nullable(),
                delivered_at: z.string().nullable(),
                created_at: z.string(),
              }),
            ),
          }),
          404: errorSchema,
        },
      },
    },
    async (request) => {
      const { accountId, mode } = request.auth;
      const [endpoint] = await db
        .select({ id: webhookEndpoints.id })
        .from(webhookEndpoints)
        .where(and(eq(webhookEndpoints.id, request.params.id), eq(webhookEndpoints.accountId, accountId), eq(webhookEndpoints.mode, mode)));
      if (!endpoint) throw new ApiError(404, 'webhook_endpoint_not_found', 'No webhook endpoint with that id');

      const rows = await db
        .select({ d: webhookDeliveries, type: webhookEvents.type })
        .from(webhookDeliveries)
        .innerJoin(webhookEvents, eq(webhookEvents.id, webhookDeliveries.eventId))
        .where(eq(webhookDeliveries.endpointId, endpoint.id))
        .orderBy(desc(webhookDeliveries.createdAt), sql`${webhookDeliveries.id} desc`)
        .limit(50);
      return {
        data: rows.map(({ d, type }) => ({
          id: d.id,
          event_id: d.eventId,
          event_type: type,
          status: d.status,
          attempts: d.attempts,
          last_status_code: d.lastStatusCode,
          last_error: d.lastError,
          next_attempt_at: d.status === 'pending' ? d.nextAttemptAt.toISOString() : null,
          delivered_at: d.deliveredAt?.toISOString() ?? null,
          created_at: d.createdAt.toISOString(),
        })),
      };
    },
  );
};
