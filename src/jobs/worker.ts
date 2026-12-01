import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '../db/client.js';
import { generations } from '../db/schema.js';
import { refundGeneration } from '../billing/allowance.js';
import type { Providers } from '../providers/index.js';
import type { License } from '../billing/pricing.js';
import { ProviderError, type GenerateResult, type MusicProvider } from '../providers/types.js';
import type { Storage } from '../storage/s3.js';
import type { Generation } from './view.js';
import { runLoops } from '../lib/loops.js';
import { recordGenerationEvent } from '../webhooks/events.js';

export interface WorkerDeps {
  db: DB;
  storage: Storage;
  providers: Providers;
  providerTimeoutMs: number;
  maxAttempts: number;
  log?: (msg: string, extra?: object) => void;
}

// Takes the next job that is ready, or null if there is none.
//   - queued jobs whose run_after has passed, and
//   - running jobs whose lease ran out (their worker crashed or was restarted).
// FOR UPDATE SKIP LOCKED lets many workers poll at once: each one skips rows
// another worker is busy claiming, so no job is ever taken twice.
// The lease is the provider timeout plus a margin: a live worker always
// finishes (or gives up) before its lease runs out.
export async function claimNextJob(db: DB, leaseMs: number): Promise<Generation | null> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE generations
    SET status = 'running',
        attempts = attempts + 1,
        started_at = COALESCE(started_at, now()),
        lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000})
    WHERE id = (
      SELECT id FROM generations
      WHERE (status = 'queued' AND run_after <= now())
         OR (status = 'running' AND lease_expires_at < now())
      ORDER BY run_after
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id
  `);
  const id = result.rows[0]?.id;
  if (!id) return null;
  const [job] = await db.select().from(generations).where(eq(generations.id, id));
  return job ?? null;
}

// Runs one job end to end. Returns false if there was nothing to do.
export async function processNextJob(deps: WorkerDeps): Promise<boolean> {
  // Long enough to try every model in the failover chain, plus a margin.
  const leaseMs = deps.providerTimeoutMs * deps.providers.maxChain + 30_000;
  const job = await claimNextJob(deps.db, leaseMs);
  if (!job) return false;

  // Every write below is "fenced": it only applies if the job is still
  // running AND still on this attempt. If the job was canceled, or our lease
  // expired and another worker took over, our late write changes nothing.
  const fence = and(eq(generations.id, job.id), eq(generations.status, 'running'), eq(generations.attempts, job.attempts));

  // Crashed too many times (each crash-and-retake counts as an attempt).
  if (job.attempts > deps.maxAttempts) {
    await failAndRefund(deps.db, job, fence, 'max_attempts_exceeded', 'The job was interrupted too many times');
    return true;
  }

  // Every model allowed to make this job, best first (see providers/index.ts).
  const candidates = deps.providers.candidates(job.mode, {
    license: job.license as License,
    durationSec: job.durationSec,
    instrumental: job.instrumental,
  });
  if (candidates.length === 0) {
    // Only possible if the configuration changed after the job was created.
    await failAndRefund(deps.db, job, fence, 'no_model_for_request', 'No configured model can make this job any more');
    return true;
  }

  const request = { prompt: job.prompt, durationSec: job.durationSec, instrumental: job.instrumental };
  let lastError: unknown;
  for (const provider of candidates) {
    let result: GenerateResult;
    try {
      result = await provider.generate(request, AbortSignal.timeout(deps.providerTimeoutMs));
    } catch (err) {
      lastError = err;
      deps.providers.recordFailure(provider.model);
      const { code, retryable } = classify(err);
      deps.log?.('model attempt failed', { id: job.id, model: provider.model, code });
      // A refused request (bad input, bad API key) would be refused by the
      // next model too, or means our setup is broken: don't fail over.
      if (!retryable) break;
      continue; // fail over to the next model
    }
    deps.providers.recordSuccess(provider.model);

    try {
      await saveResult(deps, job, fence, provider, result, provider !== candidates[0]);
      return true;
    } catch (err) {
      // Storage or database trouble, not the model's fault: don't try another
      // model (that would pay twice), just retry the job later.
      lastError = new ProviderError('storage_error', (err as Error).message, true);
      break;
    }
  }

  const { code, retryable, timedOut } = classify(lastError);
  if (retryable && job.attempts < deps.maxAttempts) {
    // Back off 2s, 4s, 8s... then let any worker pick it up again.
    const delayMs = 2000 * 2 ** (job.attempts - 1);
    await deps.db
      .update(generations)
      .set({ status: 'queued', runAfter: new Date(Date.now() + delayMs), leaseExpiresAt: null })
      .where(fence);
    deps.log?.('generation attempt failed, will retry', { id: job.id, code, attempt: job.attempts });
  } else {
    const message = timedOut
      ? 'The music model did not respond in time'
      : code === 'storage_error'
        ? 'The audio could not be stored'
        : 'The music model returned an error';
    await failAndRefund(deps.db, job, fence, code, message);
    deps.log?.('generation failed', { id: job.id, code });
  }
  return true;
}

// Stores the audio, marks the job done and queues its webhook.
async function saveResult(
  deps: WorkerDeps,
  job: Generation,
  fence: ReturnType<typeof and>,
  provider: MusicProvider,
  result: GenerateResult,
  failover: boolean,
) {
  const key = `generations/${job.accountId}/${job.id}.${result.format}`;
  await deps.storage.put(key, result.audio, result.contentType);

  // Marking the job done and queuing its webhook happen in one transaction.
  const done = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .update(generations)
      .set({
        status: 'succeeded',
        // The model that really made it (differs from the one recorded at
        // creation only after a failover).
        model: provider.model,
        outputKey: key,
        outputFormat: result.format,
        outputDurationSec: String(result.durationSec),
        completedAt: new Date(),
        leaseExpiresAt: null,
      })
      .where(fence)
      .returning({ id: generations.id });
    // Only if OUR write landed: a canceled job already sent generation.canceled.
    if (rows.length) await recordGenerationEvent(tx, job, 'generation.succeeded');
    return rows;
  });
  deps.log?.(done.length ? 'generation succeeded' : 'generation finished but was canceled or taken over', {
    id: job.id,
    model: provider.model,
    failover,
  });
}

function classify(err: unknown) {
  const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
  const code = timedOut ? 'provider_timeout' : err instanceof ProviderError ? err.code : 'provider_error';
  const retryable = timedOut || (err instanceof ProviderError ? err.retryable : true);
  return { code, retryable, timedOut };
}

// Marks the job failed and gives the credits back, in one transaction.
async function failAndRefund(db: DB, job: Generation, fence: ReturnType<typeof and>, code: string, message: string) {
  await db.transaction(async (tx) => {
    const failed = await tx
      .update(generations)
      .set({ status: 'failed', errorCode: code, errorMessage: message, completedAt: new Date(), leaseExpiresAt: null })
      .where(fence)
      .returning({ id: generations.id });
    if (failed.length) {
      await refundGeneration(tx, job.accountId, job.id);
      await recordGenerationEvent(tx, job, 'generation.failed');
    }
  });
}

// Runs `concurrency` loops that each take one job at a time.
export function startWorker(deps: WorkerDeps, opts: { concurrency: number; idleMs?: number }) {
  return runLoops(() => processNextJob(deps), { ...opts, log: deps.log, name: 'generation' });
}
