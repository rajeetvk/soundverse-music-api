import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DB, Tx } from '../db/client.js';
import { idempotencyKeys } from '../db/schema.js';
import { ApiError } from './errors.js';

// Idempotency-Key support for every authenticated POST (brief Must #5).
//
// How it works, in ONE transaction with the work itself:
//   1. Claim the key with an INSERT. If another request with the same key is
//      still running, Postgres makes this INSERT wait until that request's
//      transaction ends, then we see its saved response. So a retry that
//      arrives mid-processing gets the same answer, never a second result.
//   2. Do the work.
//   3. Save the response under the key.
// If the work fails, the whole transaction rolls back, the key is released,
// and a retry runs the request again. That's safe: nothing happened.
//
// A key is remembered for 24 hours. After that it can be used again.

export const IDEMPOTENCY_TTL_HOURS = 24;

// Add to a route's `headers` schema.
export const idempotencyHeader = z
  .object({ 'idempotency-key': z.string().min(1).max(255).optional() })
  .passthrough();

export interface Outcome<T> {
  status: number;
  body: T;
}

export async function withIdempotency<T>(
  db: DB,
  request: FastifyRequest,
  run: (tx: Tx) => Promise<Outcome<T>>,
  // What to save for replays. Routes that return a secret (a new API key or a
  // webhook secret) remove it here: the secret is shown once and is never
  // stored, not even for idempotency (scenario 1).
  redact: (body: T) => unknown = (body) => body,
): Promise<Outcome<T> & { replayed: boolean }> {
  const key = (request.headers as Record<string, string | undefined>)['idempotency-key'];
  if (!key) {
    return db.transaction(async (tx) => ({ ...(await run(tx)), replayed: false }));
  }

  const accountId = request.auth.accountId;
  // The fingerprint covers method, path and body, so the same key sent to a
  // different endpoint (or with a different body) is caught as a mistake.
  const path = request.url.split('?')[0];
  const requestHash = createHash('sha256')
    .update(`${request.method} ${path}\n${canonicalJson(request.body ?? null)}`)
    .digest('hex');
  const where = and(eq(idempotencyKeys.accountId, accountId), eq(idempotencyKeys.key, key));

  return db.transaction(async (tx) => {
    const claimed = await tx
      .insert(idempotencyKeys)
      .values({ accountId, key, requestHash, responseStatus: 0, responseBody: {} })
      // An expired key (older than 24 h) is taken over as if it were new.
      .onConflictDoUpdate({
        target: [idempotencyKeys.accountId, idempotencyKeys.key],
        set: { requestHash, responseStatus: 0, responseBody: {}, createdAt: sql`now()` },
        setWhere: sql`${idempotencyKeys.createdAt} < now() - make_interval(hours => ${IDEMPOTENCY_TTL_HOURS})`,
      })
      .returning({ key: idempotencyKeys.key });

    if (claimed.length === 0) {
      const [previous] = await tx.select().from(idempotencyKeys).where(where);
      if (previous!.requestHash !== requestHash) {
        throw new ApiError(
          422,
          'idempotency_key_reused',
          'This Idempotency-Key was already used with a different request (method, path or body)',
        );
      }
      return { status: previous!.responseStatus, body: previous!.responseBody as T, replayed: true };
    }

    const outcome = await run(tx);
    await tx
      .update(idempotencyKeys)
      .set({ responseStatus: outcome.status, responseBody: redact(outcome.body) })
      .where(where);
    return { ...outcome, replayed: false };
  });
}

// Sends an outcome, marking replays with the Idempotent-Replayed header.
export function sendOutcome<T>(reply: FastifyReply, outcome: Outcome<T> & { replayed: boolean }) {
  if (outcome.replayed) reply.header('idempotent-replayed', 'true');
  return reply.code(outcome.status).send(outcome.body);
}

// Same body in a different key order must hash the same.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
