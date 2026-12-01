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
  // The models live keys use, in order: the first is tried first, the rest
  // are the failover. Test keys always use the mock.
  //   mock              no real model (no key needed)
  //   fal-stable-audio  Stable Audio 2.5 via fal.ai (needs FAL_KEY)
  //   fal-eleven-music  Eleven Music via fal.ai (needs FAL_KEY; royalty_free only)
  LIVE_PROVIDERS: z
    .string()
    .default('mock')
    .transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(['mock', 'fal-stable-audio', 'fal-eleven-music'])).min(1)),
  // Your fal.ai API key. Only ever in .env, never in code or git.
  // (An empty value, like `FAL_KEY=` in .env, counts as not set.)
  FAL_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  FAL_BASE_URL: z.url().default('https://queue.fal.run'),
  // Spend guard: live songs longer than this are refused (422), whatever the
  // model allows. Keeps a demo under the brief's USD 10 budget.
  FAL_MAX_DURATION_SEC: z.coerce.number().int().positive().default(60),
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

// Checks that need more than one setting at a time.
function crossCheck(config: Config): string[] {
  const problems: string[] = [];
  if (config.LIVE_PROVIDERS.some((p) => p.startsWith('fal-')) && !config.FAL_KEY) {
    problems.push('  FAL_KEY: required because LIVE_PROVIDERS includes a fal model');
  }
  return problems;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
  }
  const problems = crossCheck(result.data);
  if (problems.length) throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
  return result.data;
}
