import { z } from 'zod';
import { SCOPES } from './scopes.js';

// Zod schemas describe request and response shapes. Fastify uses them to
// reject bad input with a 400, and to strip anything not listed from responses
// (so a key's hash can never leak by accident). Part 6 turns them into OpenAPI docs.

export const scopeSchema = z.enum(SCOPES);
export const modeSchema = z.enum(['test', 'live']);

export const publicKeySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  mode: modeSchema,
  prefix: z.string(),
  scopes: z.array(scopeSchema),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});

// Returned only when a key is created: includes the full key, once.
export const createdKeySchema = publicKeySchema.extend({
  key: z.string().describe('The full API key. Store it now: it cannot be shown again.'),
});

// Must list every field of the error body: Fastify serializes responses
// through these schemas and drops anything not listed.
export const errorSchema = z.object({
  error: z.object({ type: z.string(), code: z.string(), message: z.string(), request_id: z.string() }),
});
