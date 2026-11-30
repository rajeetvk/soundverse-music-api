import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { LICENSES } from '../billing/pricing.js';
import { cancelGeneration, createGeneration, getOwnGeneration, listGenerations, type JobDeps } from './service.js';
import { toPublicGeneration } from './view.js';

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
        headers: z.object({ 'idempotency-key': z.string().min(1).max(255).optional() }).passthrough(),
        body: createBody,
      },
    },
    async (request, reply) => {
      const result = await createGeneration(deps, request.auth, request.body, request.headers['idempotency-key']);
      const body = result.body as { id: string };
      if (result.replayed) reply.header('idempotent-replayed', 'true');
      reply.header('location', `/v1/generations/${body.id}`);
      return reply.code(result.status).send(result.body);
    },
  );

  app.get(
    '/v1/generations/:id',
    { preHandler: canRead, schema: { params: z.object({ id: z.string() }) } },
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
    { preHandler: canWrite, schema: { params: z.object({ id: z.string() }) } },
    async (request) => {
      const job = await cancelGeneration(db, request.auth.accountId, request.params.id);
      return toPublicGeneration(job, storage, urlTtlSeconds);
    },
  );
};
