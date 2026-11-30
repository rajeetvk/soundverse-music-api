import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { apiKeys } from '../src/db/schema.js';
import { SCOPES } from '../src/keys/scopes.js';
import { bearer, createTestContext, uniqueEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database } = ctx;
afterAll(() => ctx.close());

describe('sign up and log in', () => {
  it('creates an account and returns a test key with every scope', async () => {
    const email = uniqueEmail();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/accounts',
      payload: { email, password: 'correct-horse' },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.account.email).toBe(email);
    expect(body.api_key.key).toMatch(/^sk_test_[A-Za-z0-9_-]{43}$/);
    expect(body.api_key.mode).toBe('test');
    expect(body.api_key.scopes).toEqual([...SCOPES]);
  });

  it('stores only a hash of the key, never the key itself', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/accounts',
      payload: { email: uniqueEmail(), password: 'correct-horse' },
    });
    const { api_key: apiKey } = res.json();

    const [row] = await database.db.select().from(apiKeys).where(eq(apiKeys.id, apiKey.id));
    expect(row!.keyHash).not.toContain(apiKey.key);
    expect(row!.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(apiKey.key);
  });

  it('rejects a duplicate email with 409', async () => {
    const email = uniqueEmail();
    const payload = { email, password: 'correct-horse' };
    await app.inject({ method: 'POST', url: '/v1/accounts', payload });

    const res = await app.inject({ method: 'POST', url: '/v1/accounts', payload });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('email_taken');
  });

  it('rejects invalid input with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/accounts',
      payload: { email: 'not-an-email', password: 'short' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('logs in with the right password and returns a new working key', async () => {
    const email = uniqueEmail();
    await app.inject({ method: 'POST', url: '/v1/accounts', payload: { email, password: 'correct-horse' } });

    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'correct-horse' },
    });
    expect(login.statusCode).toBe(200);

    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(login.json().api_key.key) });
    expect(me.statusCode).toBe(200);
    expect(me.json().account.email).toBe(email);
  });

  it('rejects a wrong password and an unknown email the same way', async () => {
    const email = uniqueEmail();
    await app.inject({ method: 'POST', url: '/v1/accounts', payload: { email, password: 'correct-horse' } });

    const wrongPassword = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'wrong-password' },
    });
    const unknownEmail = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: uniqueEmail(), password: 'correct-horse' },
    });

    expect(wrongPassword.statusCode).toBe(401);
    expect(unknownEmail.statusCode).toBe(401);
    // Same type, code and message (request_id differs per request, as it should).
    const { request_id: _a, ...wrong } = wrongPassword.json().error;
    const { request_id: _b, ...unknown } = unknownEmail.json().error;
    expect(wrong).toEqual(unknown);
  });
});
