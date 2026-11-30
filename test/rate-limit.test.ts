import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { plans } from '../src/db/schema.js';
import { bearer, createTestApp, createTestContext, setPlan, signUp, uniqueEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database, redis } = ctx;
afterAll(() => ctx.close());

const me = (key: string, a = app) => a.inject({ method: 'GET', url: '/v1/me', headers: bearer(key) });

describe('per-account rate limits', () => {
  it('Sandbox allows 60 requests per hour, then 429 with headers and the standard error', async () => {
    const { key } = await signUp(app);
    for (let i = 0; i < 60; i++) expect((await me(key)).statusCode).toBe(200);

    const blocked = await me(key);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toMatchObject({ type: 'rate_limit_error', code: 'hourly_rate_limit_exceeded' });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.headers['x-ratelimit-limit-hour']).toBe('60');
    expect(blocked.headers['x-ratelimit-remaining-hour']).toBe('0');
    expect(blocked.headers['x-ratelimit-limit-day']).toBe('500');
  });

  it('enforces the daily window separately from the hourly one', async () => {
    // A throwaway plan with a tiny daily limit, so the test doesn't need 500 requests.
    const planId = `test-${randomUUID()}`;
    await database.db.insert(plans).values({
      id: planId,
      name: 'Tiny',
      monthlyCredits: 0,
      maxParallel: 1,
      requestsPerHour: 100,
      requestsPerDay: 3,
      licenses: ['royalty_free'],
      overageAllowed: false,
      liveModeAllowed: false,
    });
    const { accountId, key } = await signUp(app);
    await setPlan(database, accountId, planId);

    for (let i = 0; i < 3; i++) expect((await me(key)).statusCode).toBe(200);
    const blocked = await me(key);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('daily_rate_limit_exceeded');
    expect(blocked.headers['x-ratelimit-remaining-day']).toBe('0');
    expect(Number(blocked.headers['x-ratelimit-remaining-hour'])).toBeGreaterThan(0);
  });

  it('counts per account, so another key on the same account shares the limit', async () => {
    const { key } = await signUp(app);
    const second = (await app.inject({ method: 'POST', url: '/v1/keys', headers: bearer(key), payload: { name: 'second' } })).json();
    for (let i = 0; i < 59; i++) await me(key); // + 1 for the key creation = 60
    expect((await me(second.key)).statusCode).toBe(429);
  });

  it('uses the higher Starter limits after an upgrade', async () => {
    const { accountId, key } = await signUp(app);
    await setPlan(database, accountId, 'starter');
    const res = await me(key);
    expect(res.headers['x-ratelimit-limit-hour']).toBe('300');
    expect(res.headers['x-ratelimit-limit-day']).toBe('3000');
  });
});

describe('per-IP limit on sign-up and login', () => {
  it('blocks the 4th attempt when the limit is 3', async () => {
    const strict = createTestApp(database, redis, { authRateLimitPerMinute: 3 });
    const attempt = () =>
      strict.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: uniqueEmail(), password: 'wrong-password' } });

    for (let i = 0; i < 3; i++) expect((await attempt()).statusCode).toBe(401);
    expect((await attempt()).statusCode).toBe(429);
    await strict.close();
  });
});

describe('when Redis is down', () => {
  it('lets requests through instead of failing (fail open)', async () => {
    const { key } = await signUp(app);
    const brokenRedis = Object.assign(Object.create(redis), {
      multi: () => {
        throw new Error('redis down');
      },
    });
    const degraded = createTestApp(database, brokenRedis);
    expect((await me(key, degraded)).statusCode).toBe(200);
    await degraded.close();
  });
});
