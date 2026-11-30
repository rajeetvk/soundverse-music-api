import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '../db/client.js';
import { generations } from '../db/schema.js';
import { refundGeneration } from '../billing/allowance.js';
import type { Providers } from '../providers/index.js';
import { ProviderError } from '../providers/types.js';
import type { Storage } from '../storage/s3.js';
import type { Generation } from './view.js';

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
  const leaseMs = deps.providerTimeoutMs + 30_000;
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

  const provider = deps.providers.forMode(job.mode);
  try {
    const result = await provider.generate(
      { prompt: job.prompt, durationSec: job.durationSec, instrumental: job.instrumental },
      AbortSignal.timeout(deps.providerTimeoutMs),
    );
    const key = `generations/${job.accountId}/${job.id}.${result.format}`;
    await deps.storage.put(key, result.audio, result.contentType);

    const done = await deps.db
      .update(generations)
      .set({
        status: 'succeeded',
        outputKey: key,
        outputFormat: result.format,
        outputDurationSec: String(result.durationSec),
        completedAt: new Date(),
        leaseExpiresAt: null,
      })
      .where(fence)
      .returning({ id: generations.id });
    deps.log?.(done.length ? 'generation succeeded' : 'generation finished but was canceled or taken over', {
      id: job.id,
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const code = timedOut ? 'provider_timeout' : err instanceof ProviderError ? err.code : 'provider_error';
    const retryable = timedOut || (err instanceof ProviderError ? err.retryable : true);

    if (retryable && job.attempts < deps.maxAttempts) {
      // Back off 2s, 4s, 8s... then let any worker pick it up again.
      const delayMs = 2000 * 2 ** (job.attempts - 1);
      await deps.db
        .update(generations)
        .set({ status: 'queued', runAfter: new Date(Date.now() + delayMs), leaseExpiresAt: null })
        .where(fence);
      deps.log?.('generation attempt failed, will retry', { id: job.id, code, attempt: job.attempts });
    } else {
      const message = timedOut ? 'The music model did not respond in time' : 'The music model returned an error';
      await failAndRefund(deps.db, job, fence, code, message);
      deps.log?.('generation failed', { id: job.id, code });
    }
  }
  return true;
}

// Marks the job failed and gives the credits back, in one transaction.
async function failAndRefund(db: DB, job: Generation, fence: ReturnType<typeof and>, code: string, message: string) {
  await db.transaction(async (tx) => {
    const failed = await tx
      .update(generations)
      .set({ status: 'failed', errorCode: code, errorMessage: message, completedAt: new Date(), leaseExpiresAt: null })
      .where(fence)
      .returning({ id: generations.id });
    if (failed.length) await refundGeneration(tx, job.accountId, job.id);
  });
}

// Runs `concurrency` loops that each take one job at a time.
export function startWorker(deps: WorkerDeps, opts: { concurrency: number; idleMs?: number }) {
  let stopping = false;
  const idleMs = opts.idleMs ?? 500;
  const loop = async () => {
    while (!stopping) {
      try {
        const didWork = await processNextJob(deps);
        if (!didWork) await new Promise((r) => setTimeout(r, idleMs));
      } catch (err) {
        // e.g. database restarting: wait and keep going
        deps.log?.('worker loop error', { err: (err as Error).message });
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  const loops = Array.from({ length: opts.concurrency }, loop);
  return {
    // Finish the jobs in hand, then stop. A job cut off mid-way by a hard
    // kill is retaken by another worker when its lease runs out.
    async stop() {
      stopping = true;
      await Promise.all(loops);
    },
  };
}
