import type { generations } from '../db/schema.js';
import type { Storage } from '../storage/s3.js';

export type Generation = typeof generations.$inferSelect;

// The public JSON for a job (shape from the brief). For a finished job the
// audio URL is signed fresh on every read, so it always has its full lifetime.
export async function toPublicGeneration(job: Generation, storage: Storage, urlTtlSeconds: number) {
  let output = null;
  if (job.status === 'succeeded' && job.outputKey) {
    const { url, expiresAt } = await storage.signedUrl(job.outputKey, urlTtlSeconds);
    output = {
      audio_url: url,
      expires_at: expiresAt.toISOString(),
      duration_sec: Number(job.outputDurationSec),
      format: job.outputFormat,
    };
  }
  return {
    id: job.id,
    object: 'generation' as const,
    status: job.status,
    mode: job.mode,
    prompt: job.prompt,
    duration_sec: job.durationSec,
    license: job.license,
    instrumental: job.instrumental,
    metadata: job.metadata,
    credits_charged: job.creditsCharged,
    model: job.model,
    output,
    error: job.status === 'failed' ? { code: job.errorCode, message: job.errorMessage } : null,
    created_at: job.createdAt.toISOString(),
    started_at: job.startedAt?.toISOString() ?? null,
    completed_at: job.completedAt?.toISOString() ?? null,
  };
}

export type PublicGeneration = Awaited<ReturnType<typeof toPublicGeneration>>;
