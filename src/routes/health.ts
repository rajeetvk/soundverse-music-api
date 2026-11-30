import type { FastifyInstance } from 'fastify';

export interface HealthDeps {
  pingDb: () => Promise<void>;
}

// GET /health: 200 when the database answers, 503 when it doesn't.
// Load balancers and docker use this to decide if the app is usable.
export async function healthRoutes(app: FastifyInstance, deps: HealthDeps) {
  app.get('/health', async (request, reply) => {
    try {
      await deps.pingDb();
      return { status: 'ok', db: 'ok' };
    } catch (err) {
      request.log.error({ err }, 'health check: database unreachable');
      return reply.code(503).send({ status: 'error', db: 'unreachable' });
    }
  });
}
