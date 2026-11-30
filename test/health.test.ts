import { afterAll, describe, expect, it } from 'vitest';
import { createTestApp, createTestDatabase } from './helpers.js';

const database = createTestDatabase();
afterAll(() => database.close());

describe('unknown routes', () => {
  it('return 404 in the standard error format', async () => {
    const app = createTestApp(database);
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
    await app.close();
  });
});

describe('GET /health', () => {
  it('returns 200 when the database answers', async () => {
    const app = createTestApp(database);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok' });
    await app.close();
  });

  it('returns 503 when the database is down', async () => {
    // Same database object, but with ping replaced by one that always fails.
    const app = createTestApp({
      ...database,
      ping: async () => {
        throw new Error('connection refused');
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'error', db: 'unreachable' });
    await app.close();
  });
});
