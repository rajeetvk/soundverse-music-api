import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { DB } from '../db/client.js';
import { generations, idempotencyKeys } from '../db/schema.js';
import type { AuthContext } from '../auth/authenticate.js';
import { assertPlanAllows, chargeGeneration, refundGeneration } from '../billing/allowance.js';
import { getAccountPlan } from '../billing/plans.js';
import type { License } from '../billing/pricing.js';
import { ApiError } from '../lib/errors.js';
import type { Providers } from '../providers/index.js';
import type { Storage } from '../storage/s3.js';
import { toPublicGeneration, type Generation } from './view.js';
import { recordGenerationEvent } from '../webhooks/events.js';

export interface CreateInput {
  prompt: string;
  duration_sec: number;
  license: License;
  instrumental: boolean;
  metadata: Record<string, string>;
}

export interface JobDeps {
  db: DB;
  storage: Storage;
  providers: Providers;
  urlTtlSeconds: number;
}

const ACTIVE = ['queued', 'running'] as const;

// Creates a job. Everything happens in ONE transaction, so it either all
// happens or none of it does:
//   1. claim the Idempotency-Key (if sent)
//   2. lock the account row, so this account's creations run one at a time
//   3. check the plan's license and parallel limit
//   4. charge the allowance (live keys only)
//   5. insert the job (which also queues it: the table is the queue)
//   6. store the response under the Idempotency-Key
export async function createGeneration(
  deps: JobDeps,
  auth: AuthContext,
  input: CreateInput,
  idempotencyKey?: string,
): Promise<{ status: number; body: unknown; replayed: boolean }> {
  const { db } = deps;
  const requestHash = createHash('sha256').update(canonicalJson(input)).digest('hex');

  return db.transaction(async (tx) => {
    if (idempotencyKey) {
      // If another request with this key is still in its transaction, this
      // INSERT waits for it to finish, then sees its row. So a retry that
      // arrives mid-processing gets the same answer, never a second job.
      const claimed = await tx
        .insert(idempotencyKeys)
        .values({ accountId: auth.accountId, key: idempotencyKey, requestHash, responseStatus: 0, responseBody: {} })
        .onConflictDoNothing()
        .returning();
      if (claimed.length === 0) {
        const [previous] = await tx
          .select()
          .from(idempotencyKeys)
          .where(and(eq(idempotencyKeys.accountId, auth.accountId), eq(idempotencyKeys.key, idempotencyKey)));
        if (previous!.requestHash !== requestHash) {
          throw new ApiError(
            422,
            'idempotency_key_reused',
            'This Idempotency-Key was already used with a different request body',
            'invalid_request_error',
          );
        }
        return { status: previous!.responseStatus, body: previous!.responseBody, replayed: true };
      }
    }

    // Serialize this account's job creations. Without this lock, 20
    // simultaneous requests would all count 0 active jobs and all get in.
    await tx.execute(sql`SELECT id FROM accounts WHERE id = ${auth.accountId} FOR UPDATE`);

    const plan = await getAccountPlan(tx, auth.accountId);
    assertPlanAllows(plan, auth.mode, input.license);

    const [{ active }] = (await tx
      .select({ active: sql<number>`count(*)::int` })
      .from(generations)
      .where(and(eq(generations.accountId, auth.accountId), inArray(generations.status, [...ACTIVE])))) as [
      { active: number },
    ];
    if (active >= plan.maxParallel) {
      throw new ApiError(
        429,
        'parallel_limit_reached',
        `Your ${plan.name} plan allows ${plan.maxParallel} generation(s) at a time. Wait for one to finish`,
        'rate_limit_error',
      );
    }

    const id = `gen_${randomBytes(12).toString('hex')}`;
    const charge = await chargeGeneration(tx, {
      accountId: auth.accountId,
      apiKeyId: auth.keyId,
      mode: auth.mode,
      license: input.license,
      durationSec: input.duration_sec,
      referenceId: id,
    });

    const [job] = await tx
      .insert(generations)
      .values({
        id,
        accountId: auth.accountId,
        apiKeyId: auth.keyId,
        mode: auth.mode,
        status: 'queued',
        prompt: input.prompt,
        durationSec: input.duration_sec,
        license: input.license,
        instrumental: input.instrumental,
        metadata: input.metadata,
        creditsCharged: charge.credits,
        model: deps.providers.forMode(auth.mode).model,
      })
      .returning();

    const body = await toPublicGeneration(job!, deps.storage, deps.urlTtlSeconds);
    if (idempotencyKey) {
      await tx
        .update(idempotencyKeys)
        .set({ responseStatus: 202, responseBody: body })
        .where(and(eq(idempotencyKeys.accountId, auth.accountId), eq(idempotencyKeys.key, idempotencyKey)));
    }
    return { status: 202, body, replayed: false };
  });
}

// A job that doesn't exist and a job owned by another account look the same
// (404), so ids can't be probed across tenants.
export async function getOwnGeneration(db: DB, accountId: string, id: string): Promise<Generation> {
  const [job] = await db
    .select()
    .from(generations)
    .where(and(eq(generations.id, id), eq(generations.accountId, accountId)));
  if (!job) throw new ApiError(404, 'generation_not_found', `No generation ${id}`);
  return job;
}

export async function listGenerations(
  db: DB,
  accountId: string,
  opts: { limit: number; status?: Generation['status']; cursor?: number },
) {
  const rows = await db
    .select()
    .from(generations)
    .where(
      and(
        eq(generations.accountId, accountId),
        opts.status ? eq(generations.status, opts.status) : undefined,
        opts.cursor ? lt(generations.seq, opts.cursor) : undefined,
      ),
    )
    .orderBy(desc(generations.seq))
    .limit(opts.limit);
  return { rows, nextCursor: rows.length === opts.limit ? rows[rows.length - 1]!.seq : null };
}

// Cancels a queued or running job and refunds its credits, atomically.
// A running job's worker notices on completion: its final UPDATE only
// applies to a job that is still 'running', so a canceled job stays canceled.
export async function cancelGeneration(db: DB, accountId: string, id: string): Promise<Generation> {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .update(generations)
      .set({ status: 'canceled', completedAt: new Date(), leaseExpiresAt: null })
      .where(and(eq(generations.id, id), eq(generations.accountId, accountId), inArray(generations.status, [...ACTIVE])))
      .returning();
    if (!job) {
      const existing = await getOwnGeneration(tx as unknown as DB, accountId, id); // 404 if not ours
      throw new ApiError(409, 'generation_not_cancelable', `Generation is already ${existing.status}`);
    }
    await refundGeneration(tx, accountId, id);
    await recordGenerationEvent(tx, job, 'generation.canceled');
    return job;
  });
}

// Same body in a different key order must hash the same.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
