import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { ApiError } from '../lib/errors.js';
import { getAccountPlan } from '../billing/plans.js';
import { createApiKey, listApiKeys, revokeApiKey } from './service.js';
import { createdKeySchema, errorSchema, modeSchema, publicKeySchema, scopeSchema } from './schemas.js';

export const keyRoutes: FastifyPluginAsyncZod<AuthDeps> = async (app, deps) => {
  const { db } = deps;
  const auth = requireAuth(deps, 'keys:manage');

  app.get(
    '/v1/keys',
    {
      preHandler: auth,
      schema: { response: { 200: z.object({ data: z.array(publicKeySchema) }) } },
    },
    async (request) => ({ data: await listApiKeys(db, request.auth.accountId) }),
  );

  app.post(
    '/v1/keys',
    {
      preHandler: auth,
      schema: {
        body: z.object({
          name: z.string().min(1).max(100),
          mode: modeSchema.default('test'),
          // Leave out to copy the scopes of the key making the request.
          scopes: z
            .array(scopeSchema)
            .min(1)
            .transform((list) => [...new Set(list)]) // drop duplicates
            .optional(),
        }),
        response: { 201: createdKeySchema, 403: errorSchema },
      },
    },
    async (request, reply) => {
      const caller = request.auth;
      const scopes = request.body.scopes ?? caller.scopes;

      // A key can't create a key more powerful than itself. Otherwise a leaked
      // narrow key could be used to mint a key with full access.
      const extra = scopes.filter((s) => !caller.scopes.includes(s));
      if (extra.length > 0) {
        throw new ApiError(403, 'forbidden', `Cannot grant scopes this key does not have: ${extra.join(', ')}`);
      }
      // Test keys are handled casually (pasted in examples, CI logs), so a
      // leaked test key must not be able to create a live one.
      if (caller.mode === 'test' && request.body.mode === 'live') {
        throw new ApiError(403, 'forbidden', 'A test key cannot create live keys');
      }
      if (request.body.mode === 'live' && !(await getAccountPlan(db, caller.accountId)).liveModeAllowed) {
        throw new ApiError(403, 'live_mode_not_in_plan', 'Your plan is test keys only. Upgrade to use live keys');
      }

      const key = await createApiKey(db, {
        accountId: caller.accountId,
        name: request.body.name,
        mode: request.body.mode,
        scopes,
      });
      return reply.code(201).send(key);
    },
  );

  app.delete(
    '/v1/keys/:id',
    {
      preHandler: auth,
      schema: {
        params: z.object({ id: z.uuid() }),
        response: { 200: z.object({ id: z.uuid(), revoked: z.literal(true) }), 404: errorSchema },
      },
    },
    async (request) => {
      const revoked = await revokeApiKey(db, request.auth.accountId, request.params.id);
      // Same 404 whether the key doesn't exist or belongs to another account,
      // so you can't probe for other people's key ids.
      if (!revoked) throw new ApiError(404, 'not_found', 'API key not found');
      return { id: request.params.id, revoked: true as const };
    },
  );
};
