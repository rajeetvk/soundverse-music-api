import { z } from 'zod';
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

// The same shape as a Zod schema, for the OpenAPI spec and for Fastify to
// serialize responses with (which drops any field not listed here).
export const generationSchema = z.object({
  id: z.string().describe('Starts with gen_'),
  object: z.literal('generation'),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'canceled']),
  mode: z.enum(['test', 'live']).describe('test: mock model, free. live: real model, uses credits'),
  prompt: z.string(),
  duration_sec: z.number(),
  license: z.string(),
  instrumental: z.boolean(),
  metadata: z.record(z.string(), z.string()),
  credits_charged: z.number().describe('Always 0 in test mode. Refunded (shown in the usage ledger) if the job fails'),
  model: z.string().nullable().describe('The model that made (or is making) the song'),
  output: z
    .object({
      audio_url: z.string().describe('Signed link to the audio. Fetch the job again for a fresh one'),
      expires_at: z.string(),
      duration_sec: z.number(),
      format: z.string().nullable(),
    })
    .nullable()
    .describe('Set only when status is succeeded'),
  error: z.object({ code: z.string().nullable(), message: z.string().nullable() }).nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
});
