import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Database } from './db/client.js';
import type { RedisClient } from './lib/redis.js';
import { createRateLimiter } from './lib/rate-limit.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './auth/routes.js';
import { keyRoutes } from './keys/routes.js';
import { billingRoutes } from './billing/routes.js';

export interface AppOptions {
  database: Database;
  redis: RedisClient;
  logLevel?: string;
  authRateLimitPerMinute?: number;
  // Namespace for rate-limit counters in Redis. Tests use a random one so
  // they never share counters.
  rateLimitPrefix?: string;
}

// Builds the app without starting a server. Tests call this directly and
// send fake requests with app.inject(); server.ts calls it and then listens.
export function buildApp(opts: AppOptions) {
  const { database, redis } = opts;
  const app = Fastify({ logger: { level: opts.logLevel ?? 'info' } });

  // Let Fastify validate requests and serialize responses with Zod schemas.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  const deps = { db: database.db, limiter: createRateLimiter(redis, opts.rateLimitPrefix) };

  app.register(healthRoutes, { pingDb: database.ping, pingRedis: () => redis.ping() });
  app.register(authRoutes, { ...deps, authRateLimitPerMinute: opts.authRateLimitPerMinute ?? 10 });
  app.register(keyRoutes, deps);
  app.register(billingRoutes, deps);

  return app;
}
