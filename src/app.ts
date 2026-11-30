import Fastify from 'fastify';
import { healthRoutes, type HealthDeps } from './routes/health.js';

export interface AppOptions extends HealthDeps {
  logLevel?: string;
}

// Builds the app without starting a server. Tests call this directly and
// send fake requests with app.inject(); server.ts calls it and then listens.
export function buildApp(opts: AppOptions) {
  const app = Fastify({ logger: { level: opts.logLevel ?? 'info' } });

  app.register(healthRoutes, { pingDb: opts.pingDb });

  return app;
}
