import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { limitByIp, requireAuth, type AuthDeps } from '../auth/authenticate.js';
import { checkCredentials, credentials } from '../auth/credentials.js';
import { recordAudit, requestActor } from '../audit/log.js';
import { ApiError } from '../lib/errors.js';
import { errorSchema } from '../keys/schemas.js';
import { createApiKey, revokeApiKey } from '../keys/service.js';
import type { Scope } from '../keys/scopes.js';

// What a dashboard session can do: look, and revoke keys. Not generate
// (so it can't spend credits) and not create keys (it has no
// generations:write to hand on, so a key it made would be useless anyway).
export const DASHBOARD_SCOPES: Scope[] = ['usage:read', 'keys:manage', 'generations:read'];
export const DASHBOARD_SESSION_HOURS = 8;

// The dashboard's files sit in /dashboard at the repo root. The path works
// from src/dashboard (tsx) and from dist/dashboard (the Docker image).
const dir = new URL('../../dashboard/', import.meta.url);
const FILES: Record<string, { body: string; type: string }> = {
  '/dashboard': { body: readFileSync(new URL('index.html', dir), 'utf8'), type: 'text/html; charset=utf-8' },
  '/dashboard/app.js': { body: readFileSync(new URL('app.js', dir), 'utf8'), type: 'text/javascript; charset=utf-8' },
  '/dashboard/style.css': { body: readFileSync(new URL('style.css', dir), 'utf8'), type: 'text/css; charset=utf-8' },
};

// The page holds a session token, so it only runs our own script: no
// inline scripts, no third-party code, and it can't be framed by another site.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export interface DashboardOptions extends AuthDeps {
  authRateLimitPerMinute: number;
}

export const dashboardRoutes: FastifyPluginAsyncZod<DashboardOptions> = async (app, opts) => {
  const { db, limiter } = opts;

  for (const [path, file] of Object.entries(FILES)) {
    app.get(path, { schema: { hide: true } }, async (_request, reply) =>
      reply
        .type(file.type)
        .header('content-security-policy', CSP)
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-store')
        .send(file.body),
    );
  }

  // Log in to the dashboard with email and password. Returns a short-lived
  // token the dashboard sends as its API key. It's a real API key row
  // (kind 'dashboard') so all the normal checks apply: revocation, expiry,
  // scopes. It is hidden from GET /v1/keys and has its own rate limit.
  app.post(
    '/v1/dashboard/sessions',
    {
      preHandler: limitByIp(limiter, 'auth', opts.authRateLimitPerMinute),
      schema: {
        body: credentials,
        response: {
          201: z.object({ token: z.string(), expires_at: z.string() }),
          401: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const { email, password } = request.body;
      const account = await checkCredentials(db, email, password);
      const expiresAt = new Date(Date.now() + DASHBOARD_SESSION_HOURS * 3600_000);
      const session = await db.transaction(async (tx) => {
        const key = await createApiKey(tx, {
          accountId: account.id,
          name: 'Dashboard session',
          mode: 'test',
          scopes: DASHBOARD_SCOPES,
          kind: 'dashboard',
          expiresAt,
        });
        await recordAudit(
          tx,
          { accountId: account.id, action: 'dashboard.login', targetId: key.id },
          requestActor(request, 'password'),
        );
        return key;
      });
      return reply.code(201).send({ token: session.key!, expires_at: expiresAt.toISOString() });
    },
  );

  // Log out: the session token stops working at once.
  app.delete(
    '/v1/dashboard/sessions/current',
    {
      preHandler: requireAuth(opts),
      schema: {
        response: { 200: z.object({ logged_out: z.literal(true) }), 400: errorSchema },
      },
    },
    async (request) => {
      const { accountId, keyId, kind } = request.auth;
      // Without this check, "log out" with a real API key would revoke it.
      if (kind !== 'dashboard') {
        throw new ApiError(400, 'not_a_dashboard_session', 'This is an API key, not a dashboard session. Revoke it with DELETE /v1/keys/{id}');
      }
      await revokeApiKey(db, accountId, keyId);
      return { logged_out: true as const };
    },
  );
};
