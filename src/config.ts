import 'dotenv/config';
import { z } from 'zod';

// Every setting the app needs, in one place. If a required value is missing
// or malformed, the app refuses to start and says which one.
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.string().default('info'),

  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  // Enables the admin plan-change endpoint. Leave unset to disable it.
  ADMIN_TOKEN: z.string().min(16).optional(),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  // Where a browser reaches this API. Used in email verification links.
  PUBLIC_BASE_URL: z.url().default('http://localhost:3000'),

  S3_ENDPOINT: z.url(),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  // The address browsers use to download audio. Signed URLs are signed for
  // this host. Inside Docker the app reaches storage as http://rustfs:9000,
  // but your browser needs http://localhost:9000.
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  AUDIO_URL_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

  // Generation workers
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  // Which provider live keys use. Test keys always use the mock.
  LIVE_PROVIDER: z.enum(['mock']).default('mock'),
  MOCK_LATENCY_MS: z.coerce.number().int().nonnegative().default(3000),
  MOCK_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),

  // Webhooks
  // Lets webhook URLs point at localhost and private networks, so you can
  // receive webhooks on your own machine while developing. NEVER turn this on
  // in production: it re-opens SSRF to your internal network. (Cloud metadata
  // addresses like 169.254.169.254 stay blocked even when it is on.)
  WEBHOOK_ALLOW_PRIVATE_URLS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  WEBHOOK_CONCURRENCY: z.coerce.number().int().positive().default(2),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}
