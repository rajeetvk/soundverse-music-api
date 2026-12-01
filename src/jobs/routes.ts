import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { LICENSES } from '../billing/pricing.js';
import { cancelGeneration, createGeneration, getOwnGeneration, listGenerations, type JobDeps } from './service.js';
import { generationSchema, toPublicGeneration } from './view.js';
import { errorSchema } from '../keys/schemas.js';
import { idempotencyHeader, sendOutcome, withIdempotency } from '../lib/idempotency.js';

const STATUSES = ['queued', 'running', 'succeeded', 'failed', 'canceled'] as const;

const createBody = z.object({
  prompt: z.string().trim().min(1).max(1000),
  duration_sec: z.number().int().min(1).max(300).default(30),
  license: z.enum(LICENSES).default('royalty_free'),
  instrumental: z.boolean().default(true),
  // Your own references (e.g. a video id), returned unchanged with the job.
  metadata: z
    .record(z.string().max(40), z.string().max(500))
    .refine((m) => Object.keys(m).length <= 20, 'At most 20 metadata keys')
    .default({}),
});

export const generationRoutes: FastifyPluginAsyncZod<AuthDeps & JobDeps> = async (app, deps) => {
  const { db, storage, urlTtlSeconds } = deps;
  const canWrite = requireAuth(deps, 'generations:write');
  const canRead = requireAuth(deps, 'generations:read');

  // Start a generation. Returns 202 at once: the job runs in the background.
  app.post(
    '/v1/generations',
    {
      preHandler: canWrite,
      schema: {
        headers: idempotencyHeader,
        body: createBody,
        response: {
          202: generationSchema,
          402: errorSchema.describe('Out of credits (and the plan has no overage)'),
          403: errorSchema.describe('Key lacks the scope, or the plan does not allow this license'),
          409: errorSchema.describe('Idempotency-Key reused with a different body, or the first request is still running'),
          422: errorSchema.describe('No model can serve this request (e.g. too long, or vocals for this license)'),
          429: errorSchema.describe('Rate limit or parallel-jobs limit reached. See Retry-After'),
        },
      },
    },
    async (request, reply) => {
      const outcome = await withIdempotency(db, request, (tx) => createGeneration(deps, tx, request.auth, request.body));
      reply.header('location', `/v1/generations/${(outcome.body as { id: string }).id}`);
      return sendOutcome(reply, outcome);
    },
  );

  app.get(
    '/v1/generations/:id',
    {
      preHandler: canRead,
      schema: { params: z.object({ id: z.string() }), response: { 200: generationSchema, 404: errorSchema } },
    },
    async (request) => {
      const job = await getOwnGeneration(db, request.auth.accountId, request.params.id);
      return toPublicGeneration(job, storage, urlTtlSeconds);
    },
  );

  // Newest first. Pass next_cursor as ?cursor= for the next page.
  app.get(
    '/v1/generations',
    {
      preHandler: canRead,
      schema: {
        querystring: z.object({
          status: z.enum(STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20),
          cursor: z.coerce.number().int().positive().optional(),
        }),
        response: { 200: z.object({ data: z.array(generationSchema), next_cursor: z.number().nullable() }) },
      },
    },
    async (request) => {
      const { rows, nextCursor } = await listGenerations(db, request.auth.accountId, request.query);
      return {
        data: await Promise.all(rows.map((j) => toPublicGeneration(j, storage, urlTtlSeconds))),
        next_cursor: nextCursor,
      };
    },
  );

  app.post(
    '/v1/generations/:id/cancel',
    {
      preHandler: canWrite,
      schema: {
        headers: idempotencyHeader,
        params: z.object({ id: z.string() }),
        response: {
          200: generationSchema,
          404: errorSchema,
          409: errorSchema.describe('The job already finished, so it cannot be canceled'),
        },
      },
    },
    async (request, reply) => {
      const outcome = await withIdempotency(db, request, async (tx) => {
        const job = await cancelGeneration(tx, request.auth.accountId, request.params.id);
        return { status: 200, body: await toPublicGeneration(job, storage, urlTtlSeconds) };
      });
      return sendOutcome(reply, outcome);
    },
  );
};
