import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Database } from './db/client.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './auth/routes.js';
import { keyRoutes } from './keys/routes.js';

export interface AppOptions {
  database: Database;
  logLevel?: string;
}

// Builds the app without starting a server. Tests call this directly and
// send fake requests with app.inject(); server.ts calls it and then listens.
export function buildApp({ database, logLevel = 'info' }: AppOptions) {
  const app = Fastify({ logger: { level: logLevel } });

  // Let Fastify validate requests and serialize responses with Zod schemas.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  app.register(healthRoutes, { pingDb: database.ping });
  app.register(authRoutes, { db: database.db });
  app.register(keyRoutes, { db: database.db });

  return app;
}
