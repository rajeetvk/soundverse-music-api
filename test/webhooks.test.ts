import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { generations, webhookDeliveries, webhookEvents } from '../src/db/schema.js';
import { processNextJob } from '../src/jobs/worker.js';
import { processNextDelivery, RETRY_SCHEDULE_SEC, type DeliveryDeps } from '../src/webhooks/delivery.js';
import { signPayload, verifySignature, WebhookVerificationError } from '../src/webhooks/signature.js';
import { classifyIp, createUrlGuard, type Resolver } from '../src/webhooks/url-guard.js';
import { bearer, createTestContext, createTestProviders, setPlan, signUp, verifyEmail } from './helpers.js';

// The app under test allows private URLs, so webhooks can reach the receiver
// these tests run on 127.0.0.1. The SSRF tests build strict guards of their own.
const devGuard = createUrlGuard({ allowPrivate: true });
const ctx = await createTestContext({ urlGuard: devGuard });
const { app, database, workerDeps, storage } = ctx;
const db = database.db;

const deliveryDeps: DeliveryDeps = { db, storage, urlTtlSeconds: 3600, guard: devGuard, timeoutMs: 1000 };

// A tiny webhook receiver. `respond` decides the status code for each request.
interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
}
async function startReceiver(respond: (n: number) => number | 'hang' = () => 200) {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      const status = respond(received.length);
      if (status === 'hang') return; // never answer
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hooks`,
    received,
    close: () => {
      server.closeAllConnections(); // includes the ones a 'hang' receiver left open
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}
const receivers: { close: () => Promise<void> }[] = [];
afterAll(async () => {
  await Promise.all(receivers.map((r) => r.close()));
  await ctx.close();
});
async function receiver(respond?: (n: number) => number | 'hang') {
  const r = await startReceiver(respond);
  receivers.push(r);
  return r;
}

function register(key: string, payload: object) {
  return app.inject({ method: 'POST', url: '/v1/webhook_endpoints', headers: bearer(key), payload });
}

// Runs one job to the end (a test key: the mock provider, instantly).
async function finishJob(key: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/generations',
    headers: bearer(key),
    payload: { prompt: 'lofi beat', duration_sec: 10 },
  });
  const id = res.json().id as string;
  for (let i = 0; i < 100; i++) {
    const [job] = await db.select().from(generations).where(eq(generations.id, id));
    if (job!.status !== 'queued' && job!.status !== 'running') return job!;
    await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, id));
    await processNextJob(workerDeps);
  }
  throw new Error('job never finished');
}

async function deliveriesFor(generationId: string) {
  return db
    .select({ d: webhookDeliveries })
    .from(webhookDeliveries)
    .innerJoin(webhookEvents, eq(webhookEvents.id, webhookDeliveries.eventId))
    .where(eq(webhookEvents.generationId, generationId))
    .then((rows) => rows.map((r) => r.d));
}

// Makes this delivery due now (time travel) and runs the sender until it has
// been attempted once more. Other test files' deliveries may be in the queue
// too, so keep going until ours has moved.
async function attemptOnce(deliveryId: string) {
  const [before] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId));
  await db.update(webhookDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(webhookDeliveries.id, deliveryId));
  for (let i = 0; i < 50; i++) {
    await processNextDelivery(deliveryDeps);
    const [now] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId));
    if (now!.attempts > before!.attempts && now!.status !== 'delivering') return now!;
  }
  throw new Error('delivery never attempted');
}

describe('webhook endpoints API', () => {
  it('shows the secret once on create, never in the list; delete stops it', async () => {
    const { key } = await signUp(app);
    const r = await receiver();
    const created = await register(key, { url: r.url, description: 'my server' });
    expect(created.statusCode).toBe(201);
    const endpoint = created.json();
    expect(endpoint).toMatchObject({
      object: 'webhook_endpoint',
      url: r.url,
      mode: 'test',
      events: ['generation.succeeded', 'generation.failed', 'generation.canceled'],
    });
    expect(endpoint.secret).toMatch(/^whsec_/);

    const list = await app.inject({ method: 'GET', url: '/v1/webhook_endpoints', headers: bearer(key) });
    expect(list.json().data).toHaveLength(1);
    expect(list.json().data[0].secret).toBeUndefined();
    expect(JSON.stringify(list.json())).not.toContain(endpoint.secret);

    const del = await app.inject({ method: 'DELETE', url: `/v1/webhook_endpoints/${endpoint.id}`, headers: bearer(key) });
    expect(del.json()).toEqual({ id: endpoint.id, deleted: true });
    const after = await app.inject({ method: 'GET', url: '/v1/webhook_endpoints', headers: bearer(key) });
    expect(after.json().data).toHaveLength(0);
  });

  it("account B can't see or delete account A's endpoint (404, same as missing)", async () => {
    const a = await signUp(app);
    const b = await signUp(app);
    const ep = (await register(a.key, { url: (await receiver()).url })).json();
    const del = await app.inject({ method: 'DELETE', url: `/v1/webhook_endpoints/${ep.id}`, headers: bearer(b.key) });
    expect(del.statusCode).toBe(404);
    expect(del.json().error.code).toBe('webhook_endpoint_not_found');
    const list = await app.inject({ method: 'GET', url: '/v1/webhook_endpoints', headers: bearer(b.key) });
    expect(list.json().data).toHaveLength(0);
  });

  it('a key without webhooks:manage gets 403', async () => {
    const { key } = await signUp(app);
    const narrow = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: bearer(key),
      payload: { name: 'gen only', scopes: ['generations:write'] },
    });
    const res = await register(narrow.json().key, { url: 'http://127.0.0.1:1/x' });
    expect(res.statusCode).toBe(403);
  });

  it('caps endpoints per account, even when 15 are registered at once', async () => {
    const { key } = await signUp(app);
    const r = await receiver();
    const results = await Promise.all(Array.from({ length: 15 }, (_, i) => register(key, { url: `${r.url}/${i}` })));
    expect(results.filter((x) => x.statusCode === 201)).toHaveLength(10);
    expect(results.filter((x) => x.statusCode === 409).every((x) => x.json().error.code === 'webhook_endpoint_limit')).toBe(true);
  });
});

describe('scenario 11: SSRF', () => {
  const strict = createUrlGuard({ allowPrivate: false });

  it('rejects http://169.254.169.254/latest/meta-data/ with 422, even with private URLs allowed', async () => {
    const { key } = await signUp(app); // this app allows private URLs: metadata is still refused
    const res = await register(key, { url: 'http://169.254.169.254/latest/meta-data/' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ type: 'invalid_request_error', code: 'webhook_url_forbidden' });
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/', // 169.254.169.254 written as one number
    'http://0xa9.0xfe.0xa9.0xfe/', // ... in hex
    'http://[::ffff:169.254.169.254]/', // ... inside an IPv6 address
    'http://[::ffff:a9fe:a9fe]/',
    'http://[64:ff9b::a9fe:a9fe]/', // ... via NAT64
    'http://[fd00:ec2::254]/', // AWS metadata over IPv6
    'http://0.0.0.0:5432/',
    'http://127.0.0.1:6379/',
    'http://localhost:5432/',
    'http://10.0.0.5/',
    'http://172.17.0.1/', // Docker host
    'http://192.168.1.1/',
    'http://[::1]/',
    'http://[fc00::1]/',
  ])('blocks %s by default', async (url) => {
    await expect(strict.assertSafeUrl(url)).rejects.toMatchObject({ statusCode: 422, code: 'webhook_url_forbidden' });
  });

  it.each(['ftp://example.com/', 'file:///etc/passwd', 'gopher://x/', 'http://user:pass@example.com/', 'not a url'])(
    'rejects %s as invalid',
    async (url) => {
      await expect(strict.assertSafeUrl(url)).rejects.toMatchObject({ statusCode: 422, code: 'invalid_webhook_url' });
    },
  );

  it('blocks a hostname that resolves to the metadata address', async () => {
    const guard = createUrlGuard({ allowPrivate: false, resolve: async () => [{ address: '169.254.169.254', family: 4 }] });
    await expect(guard.assertSafeUrl('https://innocent.example.com/hook')).rejects.toMatchObject({ code: 'webhook_url_forbidden' });
  });

  it('blocks a hostname if ANY of its addresses is internal', async () => {
    const resolve: Resolver = async () => [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ];
    const guard = createUrlGuard({ allowPrivate: false, resolve });
    await expect(guard.assertSafeUrl('https://mixed.example.com/')).rejects.toMatchObject({ code: 'webhook_url_forbidden' });
  });

  it('allows public addresses', async () => {
    const guard = createUrlGuard({ allowPrivate: false, resolve: async () => [{ address: '93.184.215.14', family: 4 }] });
    await expect(guard.assertSafeUrl('https://hooks.example.com/x')).resolves.toBeInstanceOf(URL);
    expect(classifyIp('8.8.8.8')).toBe('public');
    expect(classifyIp('2606:4700::1111')).toBe('public');
  });

  it('DNS rebinding: public at registration, metadata at delivery time: the delivery is never sent', async () => {
    // The hostname answers "public" the first time and "169.254.169.254" after.
    let calls = 0;
    const rebinding: Resolver = async () =>
      calls++ === 0 ? [{ address: '93.184.215.14', family: 4 }] : [{ address: '169.254.169.254', family: 4 }];
    const guard = createUrlGuard({ allowPrivate: false, resolve: rebinding });
    const rebindCtx = await createTestContext({ urlGuard: guard });
    const rebindApp = rebindCtx.app;

    const { key } = await signUp(rebindApp);
    const created = await rebindApp.inject({
      method: 'POST',
      url: '/v1/webhook_endpoints',
      headers: bearer(key),
      payload: { url: 'http://rebind.example.com/hook' },
    });
    expect(created.statusCode).toBe(201); // looked public when registered

    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    await db.update(webhookDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(webhookDeliveries.id, delivery!.id));
    // Run the sender with the rebinding guard until our delivery has been tried.
    for (let i = 0; i < 50; i++) {
      await processNextDelivery({ ...deliveryDeps, guard });
      const [d] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, delivery!.id));
      if (d!.attempts > 0 && d!.status !== 'delivering') {
        expect(d!.status).toBe('pending'); // failed, will retry (and be refused again)
        expect(d!.lastStatusCode).toBeNull(); // no connection was ever made
        expect(d!.lastError).toContain('169.254.169.254');
        await rebindCtx.close();
        return;
      }
    }
    throw new Error('delivery never attempted');
  });

  it('does not follow redirects (a 302 to the metadata address is just a failure)', async () => {
    const { key } = await signUp(app);
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await register(key, { url });
    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    const after = await attemptOnce(delivery!.id);
    expect(after).toMatchObject({ status: 'pending', lastStatusCode: 302 });
    server.close();
  });
});

describe('delivery', () => {
  it('a finished job is POSTed to the endpoint, signed, and the signature verifies', async () => {
    const { key } = await signUp(app);
    const r = await receiver();
    const { secret } = (await register(key, { url: r.url })).json();

    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    const after = await attemptOnce(delivery!.id);
    expect(after).toMatchObject({ status: 'succeeded', attempts: 1, lastStatusCode: 200 });

    expect(r.received).toHaveLength(1);
    const { headers, body } = r.received[0]!;
    // Throws if the signature is wrong or old.
    verifySignature({ payload: body, header: headers['soundverse-signature'] as string, secret });
    const event = JSON.parse(body);
    expect(event).toMatchObject({ object: 'event', type: 'generation.succeeded', data: { object: { id: job.id, status: 'succeeded' } } });
    expect(event.id).toMatch(/^evt_/);
    expect(headers['soundverse-event-id']).toBe(event.id);
    expect(event.data.object.output.audio_url).toContain('X-Amz-Signature');
  });

  it('sends generation.failed for a failed job and generation.canceled for a canceled one', async () => {
    const { key } = await signUp(app);
    await register(key, { url: (await receiver()).url });

    // failed: a provider that always fails
    const failing = { ...workerDeps, providers: createTestProviders({ failureRate: 1 }), maxAttempts: 1 };
    const res = await app.inject({ method: 'POST', url: '/v1/generations', headers: bearer(key), payload: { prompt: 'x', duration_sec: 5 } });
    const id = res.json().id;
    for (let i = 0; i < 50; i++) {
      const [j] = await db.select().from(generations).where(eq(generations.id, id));
      if (j!.status === 'failed') break;
      // put our job first in the queue (other files leave jobs there too)
      await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, id));
      await processNextJob(failing);
    }
    const failedEvents = await db.select().from(webhookEvents).where(eq(webhookEvents.generationId, id));
    expect(failedEvents.map((e) => e.type)).toEqual(['generation.failed']);

    // canceled
    const queued = await app.inject({ method: 'POST', url: '/v1/generations', headers: bearer(key), payload: { prompt: 'y', duration_sec: 5 } });
    await app.inject({ method: 'POST', url: `/v1/generations/${queued.json().id}/cancel`, headers: bearer(key) });
    const canceledEvents = await db.select().from(webhookEvents).where(eq(webhookEvents.generationId, queued.json().id));
    expect(canceledEvents.map((e) => e.type)).toEqual(['generation.canceled']);
  });

  it('only sends the events an endpoint subscribed to', async () => {
    const { key } = await signUp(app);
    await register(key, { url: (await receiver()).url, events: ['generation.failed'] });
    const job = await finishJob(key); // succeeds
    expect(await deliveriesFor(job.id)).toHaveLength(0);
  });

  it('test jobs only go to test endpoints, live jobs only to live endpoints', async () => {
    const acc = await signUp(app);
    await setPlan(database, acc.accountId, 'starter');
    await verifyEmail(database, acc.accountId);
    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: acc.email, password: 'correct-horse', mode: 'live' },
    });
    const liveKey = login.json().api_key.key;
    const testEp = (await register(acc.key, { url: (await receiver()).url })).json();
    const liveEp = (await register(liveKey, { url: (await receiver()).url })).json();
    expect(liveEp.mode).toBe('live');

    const testJob = await finishJob(acc.key);
    expect((await deliveriesFor(testJob.id)).map((d) => d.endpointId)).toEqual([testEp.id]);
    const liveJob = await finishJob(liveKey);
    expect((await deliveriesFor(liveJob.id)).map((d) => d.endpointId)).toEqual([liveEp.id]);

    // and a test key can't delete the live endpoint
    const del = await app.inject({ method: 'DELETE', url: `/v1/webhook_endpoints/${liveEp.id}`, headers: bearer(acc.key) });
    expect(del.statusCode).toBe(404);
  });

  it('scenario 10a: endpoint down for 10 minutes, then recovers: retried with backoff, delivered once, same event id', async () => {
    const { key } = await signUp(app);
    // Time is simulated: simulatedSec adds up the backoff delays we have "waited".
    let simulatedSec = 0;
    const r = await receiver(() => (simulatedSec < 600 ? 503 : 200));
    const { secret } = (await register(key, { url: r.url })).json();
    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);

    let d = await attemptOnce(delivery!.id);
    while (d.status === 'pending') {
      expect(d.lastStatusCode).toBe(503);
      simulatedSec += Math.round((d.nextAttemptAt.getTime() - Date.now()) / 1000);
      d = await attemptOnce(d.id);
    }
    expect(d.status).toBe('succeeded');
    // 30s, 1m, 2m, 5m fail (8.5 min in); the attempt after the 10-minute wait succeeds.
    expect(d.attempts).toBe(6);
    expect(simulatedSec).toBeGreaterThanOrEqual(600);
    expect(r.received).toHaveLength(6);

    // Every attempt is the same event (receivers dedupe on this id), and every
    // attempt is freshly signed so a late retry still verifies.
    const ids = r.received.map((x) => JSON.parse(x.body).id);
    expect(new Set(ids).size).toBe(1);
    for (const x of r.received) verifySignature({ payload: x.body, header: x.headers['soundverse-signature'] as string, secret });
  });

  it('gives up after the last retry and marks the delivery failed', async () => {
    const { key } = await signUp(app);
    const r = await receiver(() => 500);
    await register(key, { url: r.url });
    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    let d = await attemptOnce(delivery!.id);
    while (d.status === 'pending') d = await attemptOnce(d.id);
    expect(d).toMatchObject({ status: 'failed', attempts: RETRY_SCHEDULE_SEC.length + 1, lastStatusCode: 500 });
  });

  it('a receiver that never answers times out and is retried', async () => {
    const { key } = await signUp(app);
    const r = await receiver(() => 'hang');
    await register(key, { url: r.url });
    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    const d = await attemptOnce(delivery!.id);
    expect(d.status).toBe('pending');
    expect(d.lastError).toContain('No response within 1000ms');
  });

  it('deleting the endpoint cancels its pending deliveries', async () => {
    const { key } = await signUp(app);
    const r = await receiver(() => 503);
    const ep = (await register(key, { url: r.url })).json();
    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    await attemptOnce(delivery!.id); // fails once
    await app.inject({ method: 'DELETE', url: `/v1/webhook_endpoints/${ep.id}`, headers: bearer(key) });
    const [d] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, delivery!.id));
    expect(d!.status).toBe('canceled');
  });

  it('many senders at once: every delivery is sent exactly once', async () => {
    const { key } = await signUp(app);
    const r = await receiver();
    await register(key, { url: r.url });
    // Sandbox allows 1 job at a time, so finish them one by one.
    const jobs = [];
    for (let i = 0; i < 6; i++) jobs.push(await finishJob(key));
    // 12 senders race for 6 deliveries. The queue is shared with other test
    // files (and older runs' retries that are now due), so keep going until
    // ours have arrived instead of assuming 5 rounds are enough.
    for (let round = 0; round < 50 && r.received.length < jobs.length; round++) {
      await Promise.all(Array.from({ length: 12 }, () => processNextDelivery(deliveryDeps)));
    }
    // One more round, so a duplicate send would have its chance to show up.
    await Promise.all(Array.from({ length: 12 }, () => processNextDelivery(deliveryDeps)));
    const ids = r.received.map((x) => JSON.parse(x.body).data.object.id).sort();
    expect(ids).toEqual(jobs.map((j) => j.id).sort());
  });

  it('the deliveries endpoint shows attempts and errors', async () => {
    const { key } = await signUp(app);
    const r = await receiver(() => 503);
    const ep = (await register(key, { url: r.url })).json();
    const job = await finishJob(key);
    const [delivery] = await deliveriesFor(job.id);
    await attemptOnce(delivery!.id);
    const res = await app.inject({ method: 'GET', url: `/v1/webhook_endpoints/${ep.id}/deliveries`, headers: bearer(key) });
    expect(res.json().data[0]).toMatchObject({
      event_type: 'generation.succeeded',
      status: 'pending',
      attempts: 1,
      last_status_code: 503,
      last_error: 'Receiver answered HTTP 503',
    });
  });
});

describe('scenario 10b: a captured payload re-sent a day later', () => {
  const secret = 'whsec_test_secret';
  const payload = JSON.stringify({ id: 'evt_123', type: 'generation.succeeded' });
  const now = Math.floor(Date.now() / 1000);

  it('verifies when fresh', () => {
    expect(() => verifySignature({ payload, header: signPayload(secret, payload, now), secret, now })).not.toThrow();
  });

  it('is rejected a day later: the signed timestamp is too old', () => {
    const captured = signPayload(secret, payload, now);
    expect(() => verifySignature({ payload, header: captured, secret, now: now + 86_400 })).toThrow(/tolerance/);
  });

  it('changing the timestamp to "now" breaks the signature', () => {
    const captured = signPayload(secret, payload, now);
    const forged = captured.replace(`t=${now}`, `t=${now + 86_400}`);
    expect(() => verifySignature({ payload, header: forged, secret, now: now + 86_400 })).toThrow(WebhookVerificationError);
  });

  it('a changed body or the wrong secret fails', () => {
    const header = signPayload(secret, payload, now);
    expect(() => verifySignature({ payload: payload.replace('123', '124'), header, secret, now })).toThrow(/does not match/);
    expect(() => verifySignature({ payload, header, secret: 'whsec_other', now })).toThrow(/does not match/);
    expect(() => verifySignature({ payload, header: undefined, secret, now })).toThrow(/Missing/);
    expect(() => verifySignature({ payload, header: 'garbage', secret, now })).toThrow(/Malformed/);
  });
});
