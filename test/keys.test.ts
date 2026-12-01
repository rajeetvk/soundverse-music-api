import { afterAll, describe, expect, it } from 'vitest';
import { bearer, createTestContext, setPlan, uniqueEmail, verifyEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database } = ctx;
afterAll(() => ctx.close());

// Signs up a fresh account and returns its full-access test key.
async function signUp() {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/accounts',
    payload: { email: uniqueEmail(), password: 'correct-horse' },
  });
  return res.json().api_key as { id: string; key: string };
}

async function createKey(key: string, payload: object) {
  return app.inject({ method: 'POST', url: '/v1/keys', headers: bearer(key), payload });
}

describe('authentication', () => {
  it('rejects a request with no key', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a made-up key', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer('sk_test_nope') });
    expect(res.statusCode).toBe(401);
  });

  it('accepts a lowercase "bearer" scheme', async () => {
    const owner = await signUp();
    const res = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `bearer ${owner.key}` } });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a key that lacks the required scope with 403', async () => {
    const owner = await signUp();
    const narrow = (await createKey(owner.key, { name: 'read only', scopes: ['generations:read'] })).json();

    const res = await app.inject({ method: 'GET', url: '/v1/keys', headers: bearer(narrow.key) });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
  });
});

describe('API key management', () => {
  it('creates a key that works, and lists keys without exposing secrets', async () => {
    const owner = await signUp();
    const created = await createKey(owner.key, { name: 'CI', scopes: ['generations:write'] });
    expect(created.statusCode).toBe(201);
    expect(created.json().key).toMatch(/^sk_test_/);

    const list = await app.inject({ method: 'GET', url: '/v1/keys', headers: bearer(owner.key) });
    expect(list.statusCode).toBe(200);
    const keys = list.json().data;
    expect(keys).toHaveLength(2);
    for (const k of keys) {
      expect(k).not.toHaveProperty('key');
      expect(k).not.toHaveProperty('keyHash');
    }
  });

  it('stores each scope once even if the request repeats it', async () => {
    const owner = await signUp();
    const res = await createKey(owner.key, { name: 'dupes', scopes: ['usage:read', 'usage:read'] });
    expect(res.json().scopes).toEqual(['usage:read']);
  });

  it('does not let a key grant scopes it does not have', async () => {
    const owner = await signUp();
    const manager = (await createKey(owner.key, { name: 'manager', scopes: ['keys:manage'] })).json();

    const res = await createKey(manager.key, { name: 'escalate', scopes: ['keys:manage', 'generations:write'] });

    expect(res.statusCode).toBe(403);
  });

  it('does not let a test key create a live key', async () => {
    const owner = await signUp();
    const res = await createKey(owner.key, { name: 'prod', mode: 'live' });
    expect(res.statusCode).toBe(403);
  });

  it('gets a live key by logging in with the password, and that key can create live keys', async () => {
    const email = uniqueEmail();
    const signup = await app.inject({ method: 'POST', url: '/v1/accounts', payload: { email, password: 'correct-horse' } });
    await setPlan(database, signup.json().account.id, 'starter'); // Sandbox is test keys only
    await verifyEmail(database, signup.json().account.id); // and live keys need a verified email

    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'correct-horse', mode: 'live' },
    });
    const liveKey = login.json().api_key;
    expect(liveKey.key).toMatch(/^sk_live_/);

    const res = await createKey(liveKey.key, { name: 'prod server', mode: 'live' });
    expect(res.statusCode).toBe(201);
    expect(res.json().mode).toBe('live');
  });

  it('Scenario 2: revokes a key so it fails on its very next request', async () => {
    const owner = await signUp();
    const extra = (await createKey(owner.key, { name: 'temp' })).json();

    const del = await app.inject({ method: 'DELETE', url: `/v1/keys/${extra.id}`, headers: bearer(owner.key) });
    expect(del.statusCode).toBe(200);

    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(extra.key) });
    expect(me.statusCode).toBe(401);
  });

  it('Scenario 2: a revoked key cannot replay an earlier idempotent request either', async () => {
    const owner = await signUp();
    const extra = (await createKey(owner.key, { name: 'temp' })).json();
    const headers = { ...bearer(extra.key), 'idempotency-key': 'replay-after-revoke' };
    const first = await app.inject({ method: 'POST', url: '/v1/keys', headers, payload: { name: 'child' } });
    expect(first.statusCode).toBe(201);

    await app.inject({ method: 'DELETE', url: `/v1/keys/${extra.id}`, headers: bearer(owner.key) });
    // Authentication runs before the idempotency lookup, so no stored response leaks out.
    const replay = await app.inject({ method: 'POST', url: '/v1/keys', headers, payload: { name: 'child' } });
    expect(replay.statusCode).toBe(401);
  });

  it("cannot revoke another account's key", async () => {
    const alice = await signUp();
    const bob = await signUp();

    const res = await app.inject({ method: 'DELETE', url: `/v1/keys/${bob.id}`, headers: bearer(alice.key) });

    expect(res.statusCode).toBe(404);
    const bobStillWorks = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(bob.key) });
    expect(bobStillWorks.statusCode).toBe(200);
  });
});

describe('Scenario 1: a key secret is never retrievable after creation', () => {
  it('not from the API, the dashboard or any table in the database', async () => {
    const owner = await signUp();
    // Create a key with an Idempotency-Key (so a stored response exists), use
    // it, rotate it, and look at it through every route that shows keys.
    const created = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { ...bearer(owner.key), 'idempotency-key': 'scenario-1' },
      payload: { name: 'secret-hunt' },
    });
    const secret = created.json().key as string;
    expect(secret).toMatch(/^sk_test_/);
    await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(secret) });
    const rotated = await app.inject({ method: 'POST', url: `/v1/keys/${created.json().id}/rotate`, headers: bearer(secret) });
    const newSecret = rotated.json().new_key.key as string;

    // The API: every route that returns keys or key events, and a replay of the creation.
    const replay = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { ...bearer(owner.key), 'idempotency-key': 'scenario-1' },
      payload: { name: 'secret-hunt' },
    });
    expect(replay.json().key).toBeNull();
    const session = await app.inject({
      method: 'POST',
      url: '/v1/dashboard/sessions',
      payload: { email: (await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(owner.key) })).json().account.email, password: 'correct-horse' },
    });
    const dashboardToken = session.json().token as string;
    const responses = [replay.body];
    for (const url of ['/v1/keys', '/v1/audit_events', '/v1/me', '/v1/usage']) {
      responses.push((await app.inject({ method: 'GET', url, headers: bearer(owner.key) })).body);
      responses.push((await app.inject({ method: 'GET', url, headers: bearer(dashboardToken) })).body);
    }
    responses.push((await app.inject({ method: 'GET', url: '/dashboard/app.js' })).body);
    for (const body of responses) {
      expect(body).not.toContain(secret);
      expect(body).not.toContain(newSecret);
    }

    // The database: every row of every table, as text.
    const tables = await database.pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
    );
    expect(tables.rows.length).toBeGreaterThan(5);
    for (const { table_name } of tables.rows) {
      for (const s of [secret, newSecret, dashboardToken]) {
        const hit = await database.pool.query(`select count(*)::int as n from "${table_name}" t where t::text like $1`, [`%${s}%`]);
        expect(hit.rows[0].n, `${table_name} contains a secret`).toBe(0);
      }
    }
  });
});
