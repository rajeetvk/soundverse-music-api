import { describe, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';

// These tests swap the real database ping for a fake one, so they run
// without Postgres. app.inject() sends a request without opening a port.
describe('GET /health', () => {
  it('returns 200 when the database answers', async () => {
    const app = buildApp({ logLevel: 'silent', pingDb: async () => {} });

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok' });
    await app.close();
  });

  it('returns 503 when the database is down', async () => {
    const app = buildApp({
      logLevel: 'silent',
      pingDb: async () => {
        throw new Error('connection refused');
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'error', db: 'unreachable' });
    await app.close();
  });
});
