import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { apiKeys, auditEvents, emailVerificationTokens, idempotencyKeys, webhookEndpoints } from '../src/db/schema.js';
import type { Mailer } from '../src/auth/mailer.js';
import { purgeExpired } from '../src/lib/housekeeping.js';
import { createUrlGuard } from '../src/webhooks/url-guard.js';
import { bearer, createTestContext, setPlan, signUp, TEST_ADMIN_TOKEN, uniqueEmail, verifyEmail } from './helpers.js';

// Captures "sent" emails instead of logging them.
const sent: { to: string; link: string }[] = [];
const mailer: Mailer = {
  async sendVerificationEmail(to, link) {
    sent.push({ to, link });
  },
};
const ctx = await createTestContext({ mailer, urlGuard: createUrlGuard({ allowPrivate: true }) });
const { app, database } = ctx;
const db = database.db;
afterAll(() => ctx.close());

const linkFor = (email: string) => sent.filter((m) => m.to === email).at(-1)!.link;
const pathOf = (link: string) => new URL(link).pathname + new URL(link).search;
const me = (key: string) => app.inject({ method: 'GET', url: '/v1/me', headers: bearer(key) });
const login = (email: string, mode: 'test' | 'live' = 'test') =>
  app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: 'correct-horse', mode } });
const rotate = (key: string, id: string, body: object = {}, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: `/v1/keys/${id}/rotate`, headers: { ...bearer(key), ...headers }, payload: body });
async function keyIdOf(key: string): Promise<string> {
  return (await me(key)).json().key.id;
}
async function auditOf(key: string, query = '') {
  return (await app.inject({ method: 'GET', url: `/v1/audit_events${query}`, headers: bearer(key) })).json();
}

describe('email verification', () => {
  it('sign-up sends a link; opening it verifies the account, once', async () => {
    const { email, key } = await signUp(app);
    expect((await me(key)).json().account.email_verified).toBe(false);

    const link = linkFor(email);
    expect(link).toMatch(/^http:\/\/localhost:3000\/v1\/auth\/verify-email\?token=[A-Za-z0-9_-]{43}$/);

    const res = await app.inject({ method: 'GET', url: pathOf(link) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ verified: true, email });
    expect((await me(key)).json().account.email_verified).toBe(true);

    const again = await app.inject({ method: 'GET', url: pathOf(link) });
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('invalid_verification_token');
  });

  it('the same link clicked twice at the same instant verifies exactly once', async () => {
    const { email } = await signUp(app);
    const path = pathOf(linkFor(email));
    const results = await Promise.all([1, 2, 3].map(() => app.inject({ method: 'GET', url: path })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400, 400]);
  });

  it('stores only a hash of the token', async () => {
    const { email, accountId } = await signUp(app);
    const token = new URL(linkFor(email)).searchParams.get('token')!;
    const rows = await db.select().from(emailVerificationTokens).where(eq(emailVerificationTokens.accountId, accountId));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it('an expired link is refused', async () => {
    const { email, accountId } = await signUp(app);
    await db
      .update(emailVerificationTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(emailVerificationTokens.accountId, accountId));
    const res = await app.inject({ method: 'GET', url: pathOf(linkFor(email)) });
    expect(res.statusCode).toBe(400);
  });

  it('live keys need a verified email, even on a paid plan', async () => {
    const { email, accountId } = await signUp(app);
    await setPlan(database, accountId, 'starter');

    const before = await login(email, 'live');
    expect(before.statusCode).toBe(403);
    expect(before.json().error.code).toBe('email_not_verified');

    await app.inject({ method: 'GET', url: pathOf(linkFor(email)) });
    const after = await login(email, 'live');
    expect(after.statusCode).toBe(200);
    expect(after.json().api_key.key).toMatch(/^sk_live_/);
  });

  it('test keys work without verifying (the quickstart needs no email round-trip)', async () => {
    const { key } = await signUp(app);
    const res = await app.inject({ method: 'POST', url: '/v1/generations', headers: bearer(key), payload: { prompt: 'x' } });
    expect(res.statusCode).toBe(202);
  });

  it('resend answers the same for unknown, unverified and verified emails, and only mails the unverified one', async () => {
    const unverified = await signUp(app);
    const verified = await signUp(app);
    await verifyEmail(database, verified.accountId);
    const unknown = uniqueEmail();

    const before = sent.length;
    const bodies = [];
    for (const email of [unknown, unverified.email, verified.email]) {
      const res = await app.inject({ method: 'POST', url: '/v1/auth/resend-verification', payload: { email } });
      expect(res.statusCode).toBe(202);
      bodies.push(res.body);
    }
    expect(new Set(bodies).size).toBe(1); // nothing to tell them apart
    expect(sent.slice(before).map((m) => m.to)).toEqual([unverified.email]);

    // and the new link works
    const res = await app.inject({ method: 'GET', url: pathOf(linkFor(unverified.email)) });
    expect(res.statusCode).toBe(200);
  });
});

describe('scenario 3: key rotation without failed requests', () => {
  it('both keys work during the grace period; the integration never sees a failure', async () => {
    const { key: oldKey } = await signUp(app);
    const oldId = await keyIdOf(oldKey);

    // The "integration": keeps calling the API with whichever key it has.
    let current = oldKey;
    let running = true;
    const statuses: number[] = [];
    const integration = (async () => {
      while (running) statuses.push((await me(current)).statusCode);
    })();

    const res = await rotate(oldKey, oldId);
    expect(res.statusCode).toBe(200);
    const { new_key, old_key } = res.json();
    expect(new_key.key).toMatch(/^sk_test_/);
    expect(new_key).toMatchObject({ name: 'Default test key', mode: 'test' });
    expect(old_key).toMatchObject({ id: oldId, rotated_to: new_key.id });
    const graceMs = new Date(old_key.expires_at).getTime() - Date.now();
    expect(graceMs).toBeGreaterThan(23.9 * 3600_000); // default: 24 hours
    expect(graceMs).toBeLessThanOrEqual(24 * 3600_000);

    // Both work right now.
    expect((await me(oldKey)).statusCode).toBe(200);
    expect((await me(new_key.key)).statusCode).toBe(200);

    // The customer deploys the new key...
    current = new_key.key;
    await new Promise((r) => setTimeout(r, 50));
    running = false;
    await integration;
    expect(statuses.length).toBeGreaterThan(5);
    expect(statuses.every((s) => s === 200)).toBe(true);

    // ...and when the grace period ends, the old key stops by itself.
    await db.update(apiKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiKeys.id, oldId));
    const expired = await me(oldKey);
    expect(expired.statusCode).toBe(401);
    expect((await me(new_key.key)).statusCode).toBe(200);
  });

  it('works with no request body at all (curl -X POST with nothing else)', async () => {
    const { key } = await signUp(app);
    const res = await app.inject({ method: 'POST', url: `/v1/keys/${await keyIdOf(key)}/rotate`, headers: bearer(key) });
    expect(res.statusCode).toBe(200);
    expect(res.json().old_key.expires_at).not.toBeNull();
  });

  it("works with PowerShell's empty body labelled as a form, or an empty JSON body", async () => {
    for (const contentType of ['application/x-www-form-urlencoded', 'application/json']) {
      const { key } = await signUp(app);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/keys/${await keyIdOf(key)}/rotate`,
        headers: { ...bearer(key), 'content-type': contentType },
        payload: '',
      });
      expect(res.statusCode, contentType).toBe(200);
    }
  });

  it('a non-empty body that is not JSON gets 415 in the usual error shape', async () => {
    const { key } = await signUp(app);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { ...bearer(key), 'content-type': 'text/plain' },
      payload: 'name=ci',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().error).toMatchObject({ type: 'invalid_request_error', code: 'unsupported_media_type' });
  });

  it('expires_in_seconds: 0 stops the old key at once (for a leaked key)', async () => {
    const { key } = await signUp(app);
    const res = await rotate(key, await keyIdOf(key), { expires_in_seconds: 0 });
    expect(res.statusCode).toBe(200);
    expect((await me(key)).statusCode).toBe(401);
    expect((await me(res.json().new_key.key)).statusCode).toBe(200);
  });

  it('two rotations of the same key at once: one wins, the other gets 409', async () => {
    const { key } = await signUp(app);
    const id = await keyIdOf(key);
    const results = await Promise.all([rotate(key, id), rotate(key, id), rotate(key, id)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    expect(results.find((r) => r.statusCode === 409)!.json().error.code).toBe('key_already_rotated');
    const keys = (await app.inject({ method: 'GET', url: '/v1/keys', headers: bearer(key) })).json().data;
    expect(keys).toHaveLength(2); // the original and exactly one replacement
  });

  it("can't be used to escalate: test key can't rotate a live key; narrow key can't rotate a wider one", async () => {
    const acc = await signUp(app);
    await setPlan(database, acc.accountId, 'starter');
    await verifyEmail(database, acc.accountId);
    const live = (await login(acc.email, 'live')).json().api_key;
    expect((await rotate(acc.key, live.id)).statusCode).toBe(403);

    const narrow = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: bearer(acc.key),
      payload: { name: 'keys only', scopes: ['keys:manage'] },
    });
    const res = await rotate(narrow.json().key, await keyIdOf(acc.key));
    expect(res.statusCode).toBe(403);
  });

  it("account B can't rotate account A's key (404)", async () => {
    const a = await signUp(app);
    const b = await signUp(app);
    const res = await rotate(b.key, await keyIdOf(a.key));
    expect(res.statusCode).toBe(404);
  });

  it('the list shows rotation, never the secret', async () => {
    const { key } = await signUp(app);
    const { new_key } = (await rotate(key, await keyIdOf(key))).json();
    const list = await app.inject({ method: 'GET', url: '/v1/keys', headers: bearer(new_key.key) });
    const text = list.body;
    expect(text).not.toContain(new_key.key);
    expect(text).not.toContain(key);
    const old = list.json().data.find((k: { rotated_to: string | null }) => k.rotated_to === new_key.id);
    expect(old.expires_at).not.toBeNull();
  });
});

describe('audit log', () => {
  it('records who created, rotated and revoked which key, with ip and request id', async () => {
    const { key, accountId } = await signUp(app);
    const myKeyId = await keyIdOf(key);
    const created = await app.inject({ method: 'POST', url: '/v1/keys', headers: bearer(key), payload: { name: 'ci' } });
    const ciId = created.json().id;
    const rotated = await rotate(key, ciId);
    const revoked = await app.inject({ method: 'DELETE', url: `/v1/keys/${rotated.json().new_key.id}`, headers: bearer(key) });

    const { data } = await auditOf(key);
    expect(data.map((e: { action: string }) => e.action)).toEqual([
      'api_key.revoked',
      'api_key.rotated',
      'api_key.created',
      'api_key.created', // the sign-up key
      'account.created',
    ]);
    const [rev, rot, cre] = data;
    expect(cre).toMatchObject({ actor_type: 'api_key', actor_key_id: myKeyId, target_id: ciId, details: { name: 'ci', mode: 'test' } });
    expect(cre.request_id).toBe(created.headers['x-request-id']);
    expect(cre.ip).toBe('127.0.0.1');
    expect(rot).toMatchObject({ target_id: ciId, details: { new_key_id: rotated.json().new_key.id } });
    expect(rev).toMatchObject({ target_id: rotated.json().new_key.id, request_id: revoked.headers['x-request-id'] });
    expect(data.at(-1)).toMatchObject({ action: 'account.created', actor_type: 'password', target_id: accountId });
  });

  it('records logins, email verification and admin plan changes', async () => {
    const { key, email, accountId } = await signUp(app);
    await login(email);
    await app.inject({ method: 'GET', url: pathOf(linkFor(email)) });
    await app.inject({
      method: 'PATCH',
      url: `/v1/admin/accounts/${accountId}/plan`,
      headers: { 'x-admin-token': TEST_ADMIN_TOKEN },
      payload: { plan: 'starter' },
    });
    const actions = (await auditOf(key)).data.map((e: { action: string; actor_type: string }) => `${e.action}:${e.actor_type}`);
    expect(actions.slice(0, 3)).toEqual(['account.plan_changed:admin', 'account.email_verified:email_link', 'account.login:password']);
    const planChange = (await auditOf(key, '?action=account.plan_changed')).data[0];
    expect(planChange.details).toEqual({ from: 'sandbox', to: 'starter' });
  });

  it('paginates, and only shows your own account', async () => {
    const a = await signUp(app);
    const b = await signUp(app);
    for (let i = 0; i < 3; i++) {
      await app.inject({ method: 'POST', url: '/v1/keys', headers: bearer(a.key), payload: { name: `k${i}` } });
    }
    const page1 = await auditOf(a.key, '?limit=2');
    expect(page1.data).toHaveLength(2);
    const page2 = await auditOf(a.key, `?limit=2&cursor=${page1.next_cursor}`);
    expect(page2.data[0].id).toBeLessThan(page1.data[1].id);
    const bIds = (await auditOf(b.key)).data.map((e: { target_id: string }) => e.target_id);
    expect(bIds).not.toContain(page1.data[0].target_id);
  });

  it('is append-only: the database refuses to change or delete entries', async () => {
    const { accountId } = await signUp(app);
    // Drizzle wraps the Postgres error; the trigger's message is in `cause`.
    const blocked = { cause: { message: expect.stringMatching(/audit_events is append-only/) } };
    await expect(db.update(auditEvents).set({ action: 'x' }).where(eq(auditEvents.accountId, accountId))).rejects.toMatchObject(blocked);
    await expect(db.delete(auditEvents).where(eq(auditEvents.accountId, accountId))).rejects.toMatchObject(blocked);
    await expect(db.execute(sql`TRUNCATE audit_events`)).rejects.toMatchObject(blocked);
  });
});

describe('Idempotency-Key on the other POST endpoints', () => {
  const idem = (k: string) => ({ 'idempotency-key': k });

  it('POST /v1/keys: a retry creates no second key, and the secret is never stored', async () => {
    const { key, accountId } = await signUp(app);
    const first = await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('k-1') }, payload: { name: 'ci' } });
    const retry = await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('k-1') }, payload: { name: 'ci' } });
    expect(first.statusCode).toBe(201);
    expect(first.json().key).toMatch(/^sk_test_/);
    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.json()).toMatchObject({ id: first.json().id, key: null }); // same key, no secret

    const rows = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.accountId, accountId));
    expect(JSON.stringify(rows)).not.toContain(first.json().key);
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.accountId, accountId));
    expect(keys).toHaveLength(2); // sign-up key + one
  });

  it('three concurrent retries create one key', async () => {
    const { key, accountId } = await signUp(app);
    const send = () =>
      app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('race') }, payload: { name: 'x' } });
    const results = await Promise.all([send(), send(), send()]);
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    expect(results.filter((r) => r.json().key !== null)).toHaveLength(1);
    expect(await db.select().from(apiKeys).where(eq(apiKeys.accountId, accountId))).toHaveLength(2);
  });

  it('the same key with a different body, or on a different endpoint, is refused', async () => {
    const { key } = await signUp(app);
    await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('k') }, payload: { name: 'a' } });
    const otherBody = await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('k') }, payload: { name: 'b' } });
    expect(otherBody.statusCode).toBe(422);
    expect(otherBody.json().error.code).toBe('idempotency_key_reused');
    const otherPath = await app.inject({
      method: 'POST',
      url: '/v1/generations',
      headers: { ...bearer(key), ...idem('k') },
      payload: { prompt: 'a' },
    });
    expect(otherPath.statusCode).toBe(422);
  });

  it('rotate: a retry returns the same rotation instead of 409', async () => {
    const { key } = await signUp(app);
    const id = await keyIdOf(key);
    const first = await rotate(key, id, {}, idem('rot-1'));
    const retry = await rotate(key, id, {}, idem('rot-1'));
    expect(retry.statusCode).toBe(200);
    expect(retry.json().new_key).toMatchObject({ id: first.json().new_key.id, key: null });
  });

  it('webhook endpoints: a retry creates one endpoint, and the replay has no secret', async () => {
    const { key, accountId } = await signUp(app);
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/v1/webhook_endpoints',
        headers: { ...bearer(key), ...idem('wh') },
        payload: { url: 'http://127.0.0.1:9/hook' },
      });
    const first = await send();
    const retry = await send();
    expect(first.json().secret).toMatch(/^whsec_/);
    expect(retry.json()).toMatchObject({ id: first.json().id, secret: null });
    expect(await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.accountId, accountId))).toHaveLength(1);
  });

  it('cancel: a retry replays the first answer instead of 409', async () => {
    const { key } = await signUp(app);
    const job = (await app.inject({ method: 'POST', url: '/v1/generations', headers: bearer(key), payload: { prompt: 'x' } })).json();
    const cancel = () =>
      app.inject({ method: 'POST', url: `/v1/generations/${job.id}/cancel`, headers: { ...bearer(key), ...idem('c') } });
    const first = await cancel();
    const retry = await cancel();
    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().status).toBe('canceled');
    // without the key, a second cancel is a 409 as before
    const plain = await app.inject({ method: 'POST', url: `/v1/generations/${job.id}/cancel`, headers: bearer(key) });
    expect(plain.statusCode).toBe(409);
  });

  it('keys expire after 24 hours: then the same key starts fresh, and housekeeping deletes old ones', async () => {
    const { key, accountId } = await signUp(app);
    await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('old') }, payload: { name: 'a' } });
    await db.execute(
      sql`UPDATE idempotency_keys SET created_at = now() - interval '25 hours' WHERE account_id = ${accountId} AND key = 'old'`,
    );
    const reused = await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('old') }, payload: { name: 'b' } });
    expect(reused.statusCode).toBe(201);
    expect(reused.json().name).toBe('b');

    await app.inject({ method: 'POST', url: '/v1/keys', headers: { ...bearer(key), ...idem('older') }, payload: { name: 'c' } });
    await db.execute(
      sql`UPDATE idempotency_keys SET created_at = now() - interval '25 hours' WHERE account_id = ${accountId} AND key = 'older'`,
    );
    const purged = await purgeExpired(db);
    expect(purged.idempotencyKeys).toBeGreaterThanOrEqual(1);
    const left = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.accountId, accountId));
    expect(left.map((r) => r.key)).toEqual(['old']);
  });
});
