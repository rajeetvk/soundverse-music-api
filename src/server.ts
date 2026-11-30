import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { createRedis } from './lib/redis.js';
import { createUrlGuard } from './webhooks/url-guard.js';
import { buildApp } from './app.js';
import { createServices } from './services.js';

const config = loadConfig();
const database = createDb(config.DATABASE_URL);
const redis = createRedis(config.REDIS_URL);

// Start even if Redis is down: rate limiting fails open, and /health reports "degraded".
await redis.connect().catch((err) => console.error('redis not reachable at startup:', err.message));

const { storage, providers } = createServices(config);
await storage.ensureBucket();

const app = buildApp({
  database,
  redis,
  storage,
  providers,
  audioUrlTtlSeconds: config.AUDIO_URL_TTL_SECONDS,
  logLevel: config.LOG_LEVEL,
  authRateLimitPerMinute: config.AUTH_RATE_LIMIT_PER_MINUTE,
  adminToken: config.ADMIN_TOKEN,
  publicBaseUrl: config.PUBLIC_BASE_URL,
  urlGuard: createUrlGuard({ allowPrivate: config.WEBHOOK_ALLOW_PRIVATE_URLS }),
});

// Close connections cleanly on Ctrl+C or `docker compose down`.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await database.close();
    redis.disconnect();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
