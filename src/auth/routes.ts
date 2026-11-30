import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { accounts } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { SCOPES } from '../keys/scopes.js';
import { createApiKey } from '../keys/service.js';
import { createdKeySchema, errorSchema, modeSchema, scopeSchema } from '../keys/schemas.js';
import { hashPassword, verifyPassword } from './password.js';
import { limitByIp, requireAuth, type AuthDeps } from './authenticate.js';
import { getAccountPlan } from '../billing/plans.js';

const credentials = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
});

const accountSchema = z.object({ id: z.uuid(), email: z.string(), createdAt: z.string() });

// Used when the email doesn't exist, so a failed login takes the same time
// either way and doesn't reveal which emails have accounts.
const DUMMY_HASH = await hashPassword('not-a-real-password');

export interface AuthRouteOptions extends AuthDeps {
  // Max sign-up/login attempts per IP per minute.
  authRateLimitPerMinute: number;
}

export const authRoutes: FastifyPluginAsyncZod<AuthRouteOptions> = async (app, opts) => {
  const { db, limiter } = opts;
  const ipLimit = limitByIp(limiter, 'auth', opts.authRateLimitPerMinute);

  // Sign up. New accounts start on the Sandbox plan (test keys only).
  // Returns the account plus a first test key with every scope.
  app.post(
    '/v1/accounts',
    {
      preHandler: ipLimit,
      schema: {
        body: credentials,
        response: { 201: z.object({ account: accountSchema, apiKey: createdKeySchema }), 409: errorSchema },
      },
    },
    async (request, reply) => {
      const { email, password } = request.body;
      const passwordHash = await hashPassword(password);

      // One transaction: if creating the key fails, the account is rolled back
      // too, so we never end up with an account that has no way to log in.
      const { account, apiKey } = await db.transaction(async (tx) => {
        // onConflictDoNothing + returning gives an empty array if the email is
        // taken, which is safe even if two sign-ups race each other.
        const [account] = await tx
          .insert(accounts)
          .values({ email, passwordHash })
          .onConflictDoNothing({ target: accounts.email })
          .returning();
        if (!account) throw new ApiError(409, 'email_taken', 'An account with this email already exists');

        const apiKey = await createApiKey(tx, {
          accountId: account.id,
          name: 'Default test key',
          mode: 'test',
          scopes: SCOPES,
        });
        return { account, apiKey };
      });

      return reply.code(201).send({
        account: { id: account.id, email: account.email, createdAt: account.createdAt.toISOString() },
        apiKey,
      });
    },
  );

  // Log in with email and password to get a fresh key. This is the only way
  // to get the first live key: the password is a stronger proof of identity
  // than a test key, which developers paste around casually.
  app.post(
    '/v1/auth/login',
    {
      preHandler: ipLimit,
      schema: {
        body: credentials.extend({ mode: modeSchema.default('test') }),
        response: { 200: z.object({ apiKey: createdKeySchema }), 401: errorSchema, 403: errorSchema },
      },
    },
    async (request) => {
      const { email, password, mode } = request.body;
      const [account] = await db.select().from(accounts).where(eq(accounts.email, email));
      const ok = await verifyPassword(password, account?.passwordHash ?? DUMMY_HASH);
      if (!account || !ok) throw new ApiError(401, 'invalid_credentials', 'Email or password is incorrect');
      if (mode === 'live' && !(await getAccountPlan(db, account.id)).liveModeAllowed) {
        throw new ApiError(403, 'live_mode_not_in_plan', 'Your plan is test keys only. Upgrade to use live keys');
      }

      const apiKey = await createApiKey(db, {
        accountId: account.id,
        name: `Login key ${new Date().toISOString()}`,
        mode,
        scopes: SCOPES,
      });
      return { apiKey };
    },
  );

  // Who am I? Works with any valid key, whatever its scopes.
  app.get(
    '/v1/me',
    {
      preHandler: requireAuth(opts),
      schema: {
        response: {
          200: z.object({
            account: accountSchema,
            key: z.object({ id: z.uuid(), mode: modeSchema, scopes: z.array(scopeSchema) }),
          }),
        },
      },
    },
    async (request) => {
      const { accountId, keyId, mode, scopes } = request.auth;
      const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
      return {
        account: { id: account!.id, email: account!.email, createdAt: account!.createdAt.toISOString() },
        key: { id: keyId, mode, scopes },
      };
    },
  );
};
