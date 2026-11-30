import { afterAll, describe, expect, it } from 'vitest';
import { createTestApp, createTestDatabase, createTestRedis } from './helpers.js';

const database = createTestDatabase();
const redis = await createTestRedis();
afterAll(async () => {
  await database.close();
  redis.disconnect();
});

const fail = async () => {
  throw new Error('connection refused');
};

describe('unknown routes', () => {
  it('return 404 in the standard error format', async () => {
    const app = createTestApp(database, redis);
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
    await app.close();
  });
});

describe('GET /health', () => {
  it('returns 200 ok when Postgres and Redis answer', async () => {
    const app = createTestApp(database, redis);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok', redis: 'ok' });
    await app.close();
  });

  it('returns 503 when the database is down', async () => {
    // Same database object, but with ping replaced by one that always fails.
    const app = createTestApp({ ...database, ping: fail }, redis);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'error', db: 'unreachable', redis: 'ok' });
    await app.close();
  });

  it('returns 200 degraded when only Redis is down', async () => {
    const brokenRedis = Object.assign(Object.create(redis), { ping: fail });
    const app = createTestApp(database, brokenRedis);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'degraded', db: 'ok', redis: 'unreachable' });
    await app.close();
  });
});

describe('error format', () => {
  it('every error has type, code, message and a request_id matching the x-request-id header', async () => {
    const app = createTestApp(database, redis);
    const res = await app.inject({ method: 'GET', url: '/v1/me' });

    expect(res.statusCode).toBe(401);
    const { error } = res.json();
    expect(error).toEqual({
      type: 'authentication_error',
      code: 'unauthorized',
      message: expect.any(String),
      request_id: expect.stringMatching(/^req_[0-9a-f]{24}$/),
    });
    expect(res.headers['x-request-id']).toBe(error.request_id);
    await app.close();
  });

  it('ignores a request id sent by the client', async () => {
    const app = createTestApp(database, redis);
    const res = await app.inject({ method: 'GET', url: '/nope', headers: { 'request-id': 'evil' } });
    expect(res.json().error.request_id).toMatch(/^req_/);
    await app.close();
  });
});
