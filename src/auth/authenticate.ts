import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import type { DB } from '../db/client.js';
import { apiKeys } from '../db/schema.js';
import { hashApiKey, type KeyMode } from '../keys/keygen.js';
import type { Scope } from '../keys/scopes.js';
import { ApiError } from '../lib/errors.js';

export interface AuthContext {
  accountId: string;
  keyId: string;
  mode: KeyMode;
  scopes: Scope[];
}

// Lets TypeScript know that request.auth exists after authentication.
declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext;
  }
}

// Returns a Fastify preHandler hook: it runs before the route handler and
// rejects the request if the API key is missing, invalid, revoked, or lacks
// the scope the route needs. Usage: { preHandler: requireAuth(db, 'keys:manage') }
export function requireAuth(db: DB, scope?: Scope) {
  return async function (request: FastifyRequest) {
    const key = readBearerToken(request);
    if (!key) {
      throw new ApiError(401, 'unauthorized', 'Missing API key. Send "Authorization: Bearer sk_..."');
    }

    const [row] = await db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, hashApiKey(key)), isNull(apiKeys.revokedAt)));
    if (!row) {
      throw new ApiError(401, 'unauthorized', 'Invalid or revoked API key');
    }

    const scopes = row.scopes as Scope[];
    if (scope && !scopes.includes(scope)) {
      throw new ApiError(403, 'forbidden', `This API key is missing the "${scope}" scope`);
    }

    request.auth = { accountId: row.accountId, keyId: row.id, mode: row.mode, scopes };

    // Record usage without making the request wait for it.
    db.update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, row.id))
      .catch((err) => request.log.warn({ err }, 'failed to update last_used_at'));
  };
}

function readBearerToken(request: FastifyRequest): string | null {
  // The scheme name is case-insensitive in HTTP, so "bearer" works too.
  const match = request.headers.authorization?.match(/^Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}
