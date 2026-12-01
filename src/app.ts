import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Database } from './db/client.js';
import type { RedisClient } from './lib/redis.js';
import { createRateLimiter } from './lib/rate-limit.js';
import { ApiError, errorHandler, notFoundHandler } from './lib/errors.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './auth/routes.js';
import { keyRoutes } from './keys/routes.js';
import { billingRoutes } from './billing/routes.js';
import { adminRoutes } from './admin/routes.js';
import { generationRoutes } from './jobs/routes.js';
import type { Storage } from './storage/s3.js';
import type { Providers } from './providers/index.js';
import { webhookRoutes } from './webhooks/routes.js';
import { auditRoutes } from './audit/routes.js';
import { logMailer, type Mailer } from './auth/mailer.js';
import { createUrlGuard, type UrlGuard } from './webhooks/url-guard.js';
import { dashboardRoutes } from './dashboard/routes.js';
import { registerOpenApi } from './docs/openapi.js';

export interface AppOptions {
  database: Database;
  redis: RedisClient;
  storage: Storage;
  providers: Providers;
  audioUrlTtlSeconds?: number;
  logLevel?: string;
  authRateLimitPerMinute?: number;
  // Namespace for rate-limit counters in Redis. Tests use a random one so
  // they never share counters.
  rateLimitPrefix?: string;
  // Enables PATCH /v1/admin/accounts/:id/plan when set.
  adminToken?: string;
  // SSRF checks for webhook URLs. Defaults to public internet only.
  urlGuard?: UrlGuard;
  // Sends verification emails. Defaults to printing the link to the log.
  mailer?: Mailer;
  // Base URL for links in emails, e.g. http://localhost:3000
  publicBaseUrl?: string;
}

// Builds the app without starting a server. Tests call this directly and
// send fake requests with app.inject(); server.ts calls it and then listens.
export function buildApp(opts: AppOptions) {
  const { database, redis } = opts;
  const app = Fastify({
    logger: { level: opts.logLevel ?? 'info' },
    // Every request gets an id like req_3f9a..., returned in errors and the
    // x-request-id header, so a developer can quote it in a support ticket.
    // We ignore any id the client sends, so ids in our logs are always ours.
    genReqId: () => `req_${randomBytes(12).toString('hex')}`,
    requestIdHeader: false,
  });
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // Let Fastify validate requests and serialize responses with Zod schemas.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);

  // Request bodies are JSON. Two tweaks so clients that send an EMPTY body
  // don't get refused (many POSTs here have no required body, e.g. rotate):
  //   - an empty body labelled application/json counts as "no body"
  //   - an empty body with any other label too (PowerShell's Invoke-RestMethod
  //     labels it application/x-www-form-urlencoded). A non-empty body that
  //     isn't JSON still gets 415.
  const defaultJson = app.getDefaultJsonParser('error', 'error'); // also blocks __proto__ tricks
  app.removeContentTypeParser(['application/json', 'text/plain']); // text/plain goes to the '*' rule below
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, raw, done) => {
    if (raw === '') return done(null, null);
    return defaultJson(req, raw as string, done);
  });
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, raw, done) => {
    if (raw === '') return done(null, null);
    done(new ApiError(415, 'unsupported_media_type', 'Send the request body as JSON with Content-Type: application/json'), undefined);
  });
  app.setNotFoundHandler(notFoundHandler);

  const deps = { db: database.db, limiter: createRateLimiter(redis, opts.rateLimitPrefix) };

  registerOpenApi(app);
  app.register(healthRoutes, { pingDb: database.ping, pingRedis: () => redis.ping() });
  app.register(authRoutes, {
    ...deps,
    authRateLimitPerMinute: opts.authRateLimitPerMinute ?? 10,
    mailer: opts.mailer ?? logMailer,
    publicBaseUrl: opts.publicBaseUrl ?? 'http://localhost:3000',
  });
  app.register(auditRoutes, deps);
  app.register(dashboardRoutes, { ...deps, authRateLimitPerMinute: opts.authRateLimitPerMinute ?? 10 });
  app.register(keyRoutes, deps);
  app.register(billingRoutes, deps);
  app.register(generationRoutes, {
    ...deps,
    storage: opts.storage,
    providers: opts.providers,
    urlTtlSeconds: opts.audioUrlTtlSeconds ?? 3600,
  });
  app.register(webhookRoutes, { ...deps, guard: opts.urlGuard ?? createUrlGuard({ allowPrivate: false }) });
  if (opts.adminToken) app.register(adminRoutes, { db: database.db, adminToken: opts.adminToken });

  return app;
}
