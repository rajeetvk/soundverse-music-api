import type { FastifyInstance } from 'fastify';

export interface HealthDeps {
  pingDb: () => Promise<void>;
  pingRedis: () => Promise<unknown>;
}

// GET /health
//   200 ok        everything works
//   200 degraded  Redis is down: the API still works, but without rate limits
//   503 error     Postgres is down: the API can't do anything useful
export async function healthRoutes(app: FastifyInstance, deps: HealthDeps) {
  app.get('/health', async (request, reply) => {
    const [db, redis] = await Promise.all([check(deps.pingDb), check(deps.pingRedis)]);

    if (db !== 'ok') {
      request.log.error('health check: database unreachable');
      return reply.code(503).send({ status: 'error', db, redis });
    }
    if (redis !== 'ok') request.log.warn('health check: redis unreachable');
    return { status: redis === 'ok' ? 'ok' : 'degraded', db, redis };
  });
}

async function check(ping: () => Promise<unknown>): Promise<'ok' | 'unreachable'> {
  try {
    await ping();
    return 'ok';
  } catch {
    return 'unreachable';
  }
}
