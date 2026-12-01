import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { generations } from '../db/schema.js';
import type { AuthContext } from '../auth/authenticate.js';
import { assertPlanAllows, chargeGeneration, refundGeneration } from '../billing/allowance.js';
import { getAccountPlan } from '../billing/plans.js';
import type { License } from '../billing/pricing.js';
import { ApiError } from '../lib/errors.js';
import type { Providers } from '../providers/index.js';
import type { Storage } from '../storage/s3.js';
import { toPublicGeneration, type Generation, type PublicGeneration } from './view.js';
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

// Creates a job, inside the caller's transaction (the route wraps it in
// withIdempotency, which also claims the Idempotency-Key in that transaction).
// Either all of this happens or none of it does:
//   1. lock the account row, so this account's creations run one at a time
//   2. check the plan's license and parallel limit
//   3. charge the allowance (live keys only)
//   4. insert the job (which also queues it: the table is the queue)
export async function createGeneration(
  deps: JobDeps,
  tx: Tx,
  auth: AuthContext,
  input: CreateInput,
): Promise<{ status: number; body: PublicGeneration }> {
  // Serialize this account's job creations. Without this lock, 20
  // simultaneous requests would all count 0 active jobs and all get in.
  await tx.execute(sql`SELECT id FROM accounts WHERE id = ${auth.accountId} FOR UPDATE`);

  const plan = await getAccountPlan(tx, auth.accountId);
  assertPlanAllows(plan, auth.mode, input.license);

  // Is there a model whose terms allow this license, at this length, with
  // or without vocals? If not, say so now, before charging anything.
  const needs = { license: input.license, durationSec: input.duration_sec, instrumental: input.instrumental };
  const [model] = deps.providers.candidates(auth.mode, needs);
  if (!model) {
    throw new ApiError(
      422,
      'no_model_for_request',
      `No available model can make a ${input.instrumental ? 'instrumental' : 'vocal'} ${input.duration_sec}s track ` +
        `under a ${input.license} license. Try a shorter duration${input.instrumental ? '' : ', instrumental: true'} or another license`,
    );
  }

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
      // The model we expect to use. If the worker has to fail over, it
      // overwrites this with the model that actually made the audio.
      model: model.model,
    })
    .returning();

  const body = await toPublicGeneration(job!, deps.storage, deps.urlTtlSeconds);
  return { status: 202, body };
}

// A job that doesn't exist and a job owned by another account look the same
// (404), so ids can't be probed across tenants.
export async function getOwnGeneration(db: DB | Tx, accountId: string, id: string): Promise<Generation> {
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
export async function cancelGeneration(tx: Tx, accountId: string, id: string): Promise<Generation> {
  const [job] = await tx
    .update(generations)
    .set({ status: 'canceled', completedAt: new Date(), leaseExpiresAt: null })
    .where(and(eq(generations.id, id), eq(generations.accountId, accountId), inArray(generations.status, [...ACTIVE])))
    .returning();
  if (!job) {
    const existing = await getOwnGeneration(tx, accountId, id); // 404 if not ours
    throw new ApiError(409, 'generation_not_cancelable', `Generation is already ${existing.status}`);
  }
  await refundGeneration(tx, accountId, id);
  await recordGenerationEvent(tx, job, 'generation.canceled');
  return job;
}
