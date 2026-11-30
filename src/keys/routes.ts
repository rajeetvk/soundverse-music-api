import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthContext, type AuthDeps } from '../auth/authenticate.js';
import { keyActor, recordAudit } from '../audit/log.js';
import { assertLiveModeAllowed } from '../billing/plans.js';
import { ApiError } from '../lib/errors.js';
import { idempotencyHeader, sendOutcome, withIdempotency } from '../lib/idempotency.js';
import { createApiKey, listApiKeys, lockActiveKey, revokeApiKey, rotateApiKey, withoutSecret } from './service.js';
import { createdKeySchema, errorSchema, modeSchema, publicKeySchema, scopeSchema } from './schemas.js';
import type { Scope } from './scopes.js';
import type { KeyMode } from './keygen.js';

// The rules for minting a key (by create or rotate), in one place:
// a key can't create a key more powerful than itself.
function assertCanMint(caller: AuthContext, mode: KeyMode, scopes: readonly Scope[]) {
  // Otherwise a leaked narrow key could mint a key with full access.
  const extra = scopes.filter((s) => !caller.scopes.includes(s));
  if (extra.length > 0) {
    throw new ApiError(403, 'forbidden', `Cannot grant scopes this key does not have: ${extra.join(', ')}`);
  }
  // Test keys are handled casually (pasted in examples, CI logs), so a
  // leaked test key must not be able to create (or rotate into) a live one.
  if (caller.mode === 'test' && mode === 'live') {
    throw new ApiError(403, 'forbidden', 'A test key cannot create live keys');
  }
}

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
        headers: idempotencyHeader,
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
      const { name, mode } = request.body;
      const scopes = request.body.scopes ?? caller.scopes;
      assertCanMint(caller, mode, scopes);

      const outcome = await withIdempotency(
        db,
        request,
        async (tx) => {
          if (mode === 'live') await assertLiveModeAllowed(tx, caller.accountId);
          const key = await createApiKey(tx, { accountId: caller.accountId, name, mode, scopes });
          await recordAudit(
            tx,
            { accountId: caller.accountId, action: 'api_key.created', targetId: key.id, details: { name, mode, scopes } },
            keyActor(request),
          );
          return { status: 201, body: key };
        },
        withoutSecret,
      );
      return sendOutcome(reply, outcome);
    },
  );

  // Rotate: get a new key, and the old one keeps working for
  // `expires_in_seconds` (default 24 hours) so you can deploy the new one
  // without a single failed request. 0 stops the old key immediately (use
  // that if the old key leaked).
  app.post(
    '/v1/keys/:id/rotate',
    {
      preHandler: auth,
      schema: {
        headers: idempotencyHeader,
        params: z.object({ id: z.uuid() }),
        // The body is optional. With no body at all Fastify passes null, so
        // treat null like {} (a plain .default() only covers undefined).
        body: z.preprocess(
          (v) => v ?? {},
          z.object({ expires_in_seconds: z.number().int().min(0).max(7 * 86_400).default(86_400) }),
        ),
        response: {
          200: z.object({ new_key: createdKeySchema, old_key: publicKeySchema }),
          403: errorSchema,
          404: errorSchema,
          409: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const caller = request.auth;
      const outcome = await withIdempotency(
        db,
        request,
        async (tx) => {
          const old = await lockActiveKey(tx, caller.accountId, request.params.id);
          assertCanMint(caller, old.mode, old.scopes as Scope[]);
          if (old.mode === 'live') await assertLiveModeAllowed(tx, caller.accountId);

          const { created, old: oldKey } = await rotateApiKey(tx, caller.accountId, old, request.body.expires_in_seconds);
          await recordAudit(
            tx,
            {
              accountId: caller.accountId,
              action: 'api_key.rotated',
              targetId: old.id,
              details: { new_key_id: created.id, old_key_expires_at: oldKey.expires_at },
            },
            keyActor(request),
          );
          return { status: 200, body: { new_key: created, old_key: oldKey } };
        },
        (body) => ({ ...body, new_key: withoutSecret(body.new_key) }),
      );
      return sendOutcome(reply, outcome);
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
      const { accountId } = request.auth;
      const revoked = await db.transaction(async (tx) => {
        const ok = await revokeApiKey(tx, accountId, request.params.id);
        if (ok) {
          await recordAudit(tx, { accountId, action: 'api_key.revoked', targetId: request.params.id }, keyActor(request));
        }
        return ok;
      });
      // Same 404 whether the key doesn't exist or belongs to another account,
      // so you can't probe for other people's key ids.
      if (!revoked) throw new ApiError(404, 'not_found', 'API key not found');
      return { id: request.params.id, revoked: true as const };
    },
  );
};
