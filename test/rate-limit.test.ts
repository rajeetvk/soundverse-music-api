import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '../src/db/schema.js';
import { PLANS } from '../src/billing/plans.js';
import { bearer, createTestApp, createTestContext, uniqueEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database, redis } = ctx;
afterAll(() => ctx.close());

async function signUp() {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/accounts',
    payload: { email: uniqueEmail(), password: 'correct-horse' },
  });
  return res.json() as { account: { id: string }; apiKey: { key: string } };
}

describe('per-account rate limit', () => {
  it('allows the plan limit per minute, then returns 429 with Retry-After', async () => {
    const { apiKey } = await signUp();
    const limit = PLANS.free.requestsPerMinute;

    for (let i = 0; i < limit; i++) {
      const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(apiKey.key) });
      expect(res.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(apiKey.key) });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('rate_limited');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.headers['x-ratelimit-remaining']).toBe('0');
  });

  it('counts per account, so a second key on the same account shares the limit', async () => {
    const { apiKey } = await signUp();
    const second = (
      await app.inject({ method: 'POST', url: '/v1/keys', headers: bearer(apiKey.key), payload: { name: 'second' } })
    ).json();

    // The key creation above already used 1 request.
    for (let i = 0; i < PLANS.free.requestsPerMinute - 1; i++) {
      await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(apiKey.key) });
    }
    const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(second.key) });
    expect(res.statusCode).toBe(429);
  });

  it('gives a pro account a higher limit', async () => {
    const { account, apiKey } = await signUp();
    await database.db.update(accounts).set({ plan: 'pro' }).where(eq(accounts.id, account.id));

    for (let i = 0; i < PLANS.free.requestsPerMinute + 5; i++) {
      const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(apiKey.key) });
      expect(res.statusCode).toBe(200);
    }
    const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(apiKey.key) });
    expect(res.headers['x-ratelimit-limit']).toBe(String(PLANS.pro.requestsPerMinute));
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
    const { apiKey } = await signUp();
    const brokenRedis = Object.assign(Object.create(redis), {
      multi: () => {
        throw new Error('redis down');
      },
    });
    const degraded = createTestApp(database, brokenRedis);

    const res = await degraded.inject({ method: 'GET', url: '/v1/me', headers: bearer(apiKey.key) });

    expect(res.statusCode).toBe(200);
    await degraded.close();
  });
});
