import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from '../db/client.js';
import { accounts, apiKeys, plans } from '../db/schema.js';
import { hashApiKey, type KeyMode } from '../keys/keygen.js';
import type { Scope } from '../keys/scopes.js';
import { ApiError } from '../lib/errors.js';
import { enforceRateLimit, type RateLimiter } from '../lib/rate-limit.js';

export interface AuthContext {
  accountId: string;
  keyId: string;
  mode: KeyMode;
  scopes: Scope[];
  planId: string;
  kind: 'api' | 'dashboard';
}

// Lets TypeScript know that request.auth exists after authentication.
declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext;
  }
}

export const DASHBOARD_REQUESTS_PER_HOUR = 600;

export interface AuthDeps {
  db: DB;
  limiter: RateLimiter;
}

// Returns a Fastify preHandler hook: it runs before the route handler and
// rejects the request if the API key is missing, invalid, revoked, lacks the
// scope the route needs, or the account is over its plan's rate limit.
// Usage: { preHandler: requireAuth(deps, 'keys:manage') }
export function requireAuth({ db, limiter }: AuthDeps, scope?: Scope) {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    const key = readBearerToken(request);
    if (!key) {
      throw new ApiError(401, 'unauthorized', 'Missing API key. Send "Authorization: Bearer sk_..."');
    }

    // One query gets the key and its account's current plan.
    const [row] = await db
      .select({ key: apiKeys, plan: plans })
      .from(apiKeys)
      .innerJoin(accounts, eq(accounts.id, apiKeys.accountId))
      .innerJoin(plans, eq(plans.id, accounts.planId))
      .where(
        and(
          eq(apiKeys.keyHash, hashApiKey(key)),
          isNull(apiKeys.revokedAt),
          // A rotated key works until its grace period ends, then stops by itself.
          or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`)),
        ),
      );
    if (!row) {
      throw new ApiError(401, 'unauthorized', 'Invalid, revoked or expired API key');
    }

    if (row.key.kind === 'dashboard') {
      // Browsing the dashboard shouldn't use up the plan's API requests, so a
      // dashboard session has its own fixed limit. It can't start
      // generations (no generations:write scope), so it can't spend credits.
      await enforceRateLimit(limiter, request, reply, `dash:${row.key.id}`, [
        { name: 'hour', seconds: 3600, limit: DASHBOARD_REQUESTS_PER_HOUR },
      ]);
    } else {
      // Rate limit per account (not per key), so creating more keys doesn't
      // give more throughput.
      await enforceRateLimit(limiter, request, reply, `acct:${row.key.accountId}`, [
        { name: 'hour', seconds: 3600, limit: row.plan.requestsPerHour },
        { name: 'day', seconds: 86_400, limit: row.plan.requestsPerDay },
      ]);
    }

    const scopes = row.key.scopes as Scope[];
    if (scope && !scopes.includes(scope)) {
      throw new ApiError(403, 'forbidden', `This API key is missing the "${scope}" scope`);
    }

    request.auth = { accountId: row.key.accountId, keyId: row.key.id, mode: row.key.mode, scopes, planId: row.plan.id, kind: row.key.kind };

    // Record usage without making the request wait for it.
    db.update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, row.key.id))
      .catch((err) => request.log.warn({ err }, 'failed to update last_used_at'));
  };
}

// Rate limit by client IP, for routes that have no API key yet (sign-up, login).
// This is what slows down password guessing.
export function limitByIp(limiter: RateLimiter, name: string, perMinute: number) {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    await enforceRateLimit(limiter, request, reply, `ip:${name}:${request.ip}`, [
      { name: 'minute', seconds: 60, limit: perMinute },
    ]);
  };
}

function readBearerToken(request: FastifyRequest): string | null {
  // The scheme name is case-insensitive in HTTP, so "bearer" works too.
  const match = request.headers.authorization?.match(/^Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}
