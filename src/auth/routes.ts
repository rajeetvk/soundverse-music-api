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
import { assertLiveModeAllowed } from '../billing/plans.js';
import { recordAudit, requestActor } from '../audit/log.js';
import type { Mailer } from './mailer.js';
import { consumeVerificationToken, createVerificationToken } from './verification.js';

const credentials = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
});

const accountSchema = z.object({
  id: z.uuid(),
  object: z.literal('account'),
  email: z.string(),
  email_verified: z.boolean(),
  plan: z.string(),
  created_at: z.string(),
});

function toPublicAccount(a: typeof accounts.$inferSelect) {
  return {
    id: a.id,
    object: 'account' as const,
    email: a.email,
    email_verified: a.emailVerifiedAt !== null,
    plan: a.planId,
    created_at: a.createdAt.toISOString(),
  };
}

// Used when the email doesn't exist, so a failed login takes the same time
// either way and doesn't reveal which emails have accounts.
const DUMMY_HASH = await hashPassword('not-a-real-password');

export interface AuthRouteOptions extends AuthDeps {
  // Max sign-up/login attempts per IP per minute.
  authRateLimitPerMinute: number;
  mailer: Mailer;
  // Where this API is reachable from a browser, for the link in the email.
  publicBaseUrl: string;
}

export const authRoutes: FastifyPluginAsyncZod<AuthRouteOptions> = async (app, opts) => {
  const { db, limiter, mailer } = opts;
  const ipLimit = limitByIp(limiter, 'auth', opts.authRateLimitPerMinute);
  const verifyLink = (token: string) => `${opts.publicBaseUrl.replace(/\/$/, '')}/v1/auth/verify-email?token=${token}`;

  // Sign up. New accounts start on the Sandbox plan (test keys only).
  // Returns the account plus a first test key with every scope, so a
  // developer can make their first call right away (scenario 9). A
  // verification link is "emailed" (printed to the server log); verifying
  // is needed before live keys, not before trying the API with a test key.
  app.post(
    '/v1/accounts',
    {
      preHandler: ipLimit,
      schema: {
        body: credentials,
        response: { 201: z.object({ account: accountSchema, api_key: createdKeySchema }), 409: errorSchema },
      },
    },
    async (request, reply) => {
      const { email, password } = request.body;
      const passwordHash = await hashPassword(password);

      // One transaction: if creating the key fails, the account is rolled back
      // too, so we never end up with an account that has no way to log in.
      const { account, apiKey, token } = await db.transaction(async (tx) => {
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
        const actor = requestActor(request, 'password');
        await recordAudit(tx, { accountId: account.id, action: 'account.created', targetId: account.id }, actor);
        await recordAudit(
          tx,
          { accountId: account.id, action: 'api_key.created', targetId: apiKey.id, details: { name: apiKey.name, mode: 'test', scopes: SCOPES } },
          actor,
        );
        const token = await createVerificationToken(tx, account.id);
        return { account, apiKey, token };
      });

      await mailer.sendVerificationEmail(account.email, verifyLink(token), request.log);
      return reply.code(201).send({ account: toPublicAccount(account), api_key: apiKey });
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
        response: { 200: z.object({ api_key: createdKeySchema }), 401: errorSchema, 403: errorSchema },
      },
    },
    async (request) => {
      const { email, password, mode } = request.body;
      const [account] = await db.select().from(accounts).where(eq(accounts.email, email));
      const ok = await verifyPassword(password, account?.passwordHash ?? DUMMY_HASH);
      if (!account || !ok) throw new ApiError(401, 'invalid_credentials', 'Email or password is incorrect');
      if (mode === 'live') await assertLiveModeAllowed(db, account.id);

      const apiKey = await db.transaction(async (tx) => {
        const key = await createApiKey(tx, {
          accountId: account.id,
          name: `Login key ${new Date().toISOString()}`,
          mode,
          scopes: SCOPES,
        });
        await recordAudit(
          tx,
          { accountId: account.id, action: 'account.login', targetId: key.id, details: { new_key_id: key.id, mode } },
          requestActor(request, 'password'),
        );
        return key;
      });
      return { api_key: apiKey };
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
        account: toPublicAccount(account!),
        key: { id: keyId, mode, scopes },
      };
    },
  );

  // The link from the verification email. A GET, because it's opened in a browser.
  app.get(
    '/v1/auth/verify-email',
    {
      preHandler: ipLimit,
      schema: {
        querystring: z.object({ token: z.string().min(1).max(200) }),
        response: { 200: z.object({ verified: z.literal(true), email: z.string() }), 400: errorSchema },
      },
    },
    async (request) => {
      const result = await db.transaction(async (tx) => {
        const verified = await consumeVerificationToken(tx, request.query.token);
        if (verified) {
          await recordAudit(
            tx,
            { accountId: verified.accountId, action: 'account.email_verified', targetId: verified.accountId },
            requestActor(request, 'email_link'),
          );
        }
        return verified;
      });
      if (!result) {
        throw new ApiError(400, 'invalid_verification_token', 'This link is invalid, expired or already used. Request a new one');
      }
      return { verified: true as const, email: result.email };
    },
  );

  // Sends a new link. Always answers the same, whether or not the email has
  // an account (or is already verified), so it can't be used to discover
  // which emails are registered.
  app.post(
    '/v1/auth/resend-verification',
    {
      preHandler: ipLimit,
      schema: {
        body: z.object({ email: z.email().transform((e) => e.toLowerCase()) }),
        response: { 202: z.object({ message: z.string() }) },
      },
    },
    async (request, reply) => {
      const [account] = await db.select().from(accounts).where(eq(accounts.email, request.body.email));
      if (account && !account.emailVerifiedAt) {
        const token = await createVerificationToken(db, account.id);
        await mailer.sendVerificationEmail(account.email, verifyLink(token), request.log);
      }
      return reply.code(202).send({ message: 'If that account exists and is not verified yet, a new link has been sent' });
    },
  );
};
