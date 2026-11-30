import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { creditLedger, generations } from '../src/db/schema.js';
import { getUsage } from '../src/billing/allowance.js';
import { createMockProvider } from '../src/providers/mock.js';
import { createProviders } from '../src/providers/index.js';
import { claimNextJob, processNextJob } from '../src/jobs/worker.js';
import { bearer, createTestContext, setPlan, signUp, verifyEmail } from './helpers.js';
import { createTestStorage } from './helpers.js';

const ctx = await createTestContext();
const { app, database, workerDeps } = ctx;
const db = database.db;
afterAll(() => ctx.close());

const body = (over: object = {}) => ({ prompt: 'uplifting acoustic pop for a travel vlog', duration_sec: 30, ...over });

function create(key: string, payload: object = body(), headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url: '/v1/generations', headers: { ...bearer(key), ...headers }, payload });
}
const get = (key: string, id: string) => app.inject({ method: 'GET', url: `/v1/generations/${id}`, headers: bearer(key) });

// Live keys need a paid plan. Returns a live key on the given plan.
async function liveAccount(planId: 'starter' | 'growth') {
  const acc = await signUp(app);
  await setPlan(database, acc.accountId, planId);
  await verifyEmail(database, acc.accountId);
  const login = await app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    payload: { email: acc.email, password: 'correct-horse', mode: 'live' },
  });
  return { ...acc, liveKey: login.json().api_key.key as string };
}

// Run the worker until no job for this account is waiting. Other test files
// share the queue, so we only stop once *our* job is finished.
async function runUntilDone(id: string, deps = workerDeps) {
  for (let i = 0; i < 200; i++) {
    const [job] = await db.select().from(generations).where(eq(generations.id, id));
    if (['succeeded', 'failed', 'canceled'].includes(job!.status)) return job!;
    // Make retries due now instead of waiting for the backoff.
    await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, id));
    await processNextJob(deps);
  }
  throw new Error(`job ${id} never finished`);
}

describe('generation lifecycle', () => {
  it('test key: 202 queued, then a worker makes it succeed with a signed audio URL that downloads', async () => {
    const { key } = await signUp(app);
    const res = await create(key, body({ metadata: { customer_ref: 'vid_8812' } }));

    expect(res.statusCode).toBe(202);
    const job = res.json();
    expect(job).toMatchObject({ status: 'queued', mode: 'test', credits_charged: 0, license: 'royalty_free', output: null });
    expect(job.id).toMatch(/^gen_[0-9a-f]{24}$/);
    expect(res.headers.location).toBe(`/v1/generations/${job.id}`);

    await runUntilDone(job.id);
    const done = (await get(key, job.id)).json();
    expect(done).toMatchObject({ status: 'succeeded', metadata: { customer_ref: 'vid_8812' }, model: 'soundverse/mock-sine-1' });
    expect(done.output.format).toBe('wav');
    expect(done.output.audio_url).toContain('X-Amz-Expires=3600');

    const audio = await fetch(done.output.audio_url);
    expect(audio.status).toBe(200);
    expect(Buffer.from(await audio.arrayBuffer()).subarray(0, 4).toString()).toBe('RIFF');
  });

  it('live key on Starter: charges the allowance at creation, recorded in the ledger', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const res = await create(liveKey, body({ license: 'sync', duration_sec: 90 })); // 6 x 2
    expect(res.json()).toMatchObject({ mode: 'live', credits_charged: 12 });
    expect((await getUsage(db, accountId)).credits.used).toBe(12);
  });

  it('lists jobs newest first, filters by status, and paginates', async () => {
    const { key } = await signUp(app); // Sandbox: 1 parallel
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = (await create(key)).json().id;
      ids.push(id);
      await runUntilDone(id);
    }
    const page1 = (await app.inject({ method: 'GET', url: '/v1/generations?limit=2', headers: bearer(key) })).json();
    expect(page1.data.map((j: { id: string }) => j.id)).toEqual([ids[2], ids[1]]);
    const page2 = (
      await app.inject({ method: 'GET', url: `/v1/generations?limit=2&cursor=${page1.next_cursor}`, headers: bearer(key) })
    ).json();
    expect(page2.data.map((j: { id: string }) => j.id)).toEqual([ids[0]]);

    const failedOnly = (await app.inject({ method: 'GET', url: '/v1/generations?status=failed', headers: bearer(key) })).json();
    expect(failedOnly.data).toEqual([]);
  });

  it('validates the request body', async () => {
    const { key } = await signUp(app);
    const res = await create(key, { prompt: '', duration_sec: 9999, license: 'exclusive' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe('invalid_request_error');
  });

  it('Scenario 13 via the API: Starter asking for full_ownership gets 403 and no job', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const res = await create(liveKey, body({ license: 'full_ownership' }));
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('license_not_in_plan');
    const jobs = await db.select().from(generations).where(eq(generations.accountId, accountId));
    expect(jobs).toHaveLength(0);
  });
});

describe('parallel limit', () => {
  it('Scenario 4: a Starter account fires 20 requests at once, exactly 3 are accepted', async () => {
    const { accountId, liveKey } = await liveAccount('starter');

    const responses = await Promise.all(Array.from({ length: 20 }, () => create(liveKey)));

    const accepted = responses.filter((r) => r.statusCode === 202);
    const rejected = responses.filter((r) => r.statusCode === 429);
    expect(accepted).toHaveLength(3);
    expect(rejected).toHaveLength(17);
    expect(rejected[0]!.json().error).toMatchObject({ type: 'rate_limit_error', code: 'parallel_limit_reached' });
    // Only the 3 accepted jobs were charged.
    expect((await getUsage(db, accountId)).credits.used).toBe(3);
  });

  it('frees a slot when a job finishes', async () => {
    const { key } = await signUp(app); // Sandbox: 1 at a time
    const first = (await create(key)).json();
    expect((await create(key)).statusCode).toBe(429);
    await runUntilDone(first.id);
    expect((await create(key)).statusCode).toBe(202);
  });

  it('Scenario 14: polling a running job every "second" at the parallel limit keeps working', async () => {
    const { key } = await signUp(app);
    const job = (await create(key)).json();
    for (let i = 0; i < 10; i++) expect((await get(key, job.id)).statusCode).toBe(200);
  });
});

describe('idempotency', () => {
  it('Scenario 6: same key 3 times (2nd during the 1st) gives one job and one charge; a different body is 422', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const headers = { 'idempotency-key': 'retry-abc-1' };

    const [first, second] = await Promise.all([create(liveKey, body(), headers), create(liveKey, body(), headers)]);
    const third = await create(liveKey, body(), headers);

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(third.statusCode).toBe(202);
    const ids = new Set([first, second, third].map((r) => r.json().id));
    expect(ids.size).toBe(1);
    expect([first, second, third].filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(2);
    expect((await getUsage(db, accountId)).credits.used).toBe(1);

    const reused = await create(liveKey, body({ prompt: 'something else' }), headers);
    expect(reused.statusCode).toBe(422);
    expect(reused.json().error.code).toBe('idempotency_key_reused');
  });

  it('keys are per account: the same key on two accounts makes two jobs', async () => {
    const a = await signUp(app);
    const b = await signUp(app);
    const headers = { 'idempotency-key': 'shared-key' };
    const ja = (await create(a.key, body(), headers)).json();
    const jb = (await create(b.key, body(), headers)).json();
    expect(ja.id).not.toBe(jb.id);
  });

  it('a rejected request is not remembered, so retrying after the cause is fixed works', async () => {
    const { key } = await signUp(app);
    const busy = (await create(key)).json(); // uses the 1 Sandbox slot
    const headers = { 'idempotency-key': 'after-busy' };
    expect((await create(key, body(), headers)).statusCode).toBe(429);
    await runUntilDone(busy.id);
    expect((await create(key, body(), headers)).statusCode).toBe(202);
  });
});

describe('cancel', () => {
  it('cancels a queued live job and refunds it', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const job = (await create(liveKey, body({ license: 'sync' }))).json();

    const res = await app.inject({ method: 'POST', url: `/v1/generations/${job.id}/cancel`, headers: bearer(liveKey) });
    expect(res.json().status).toBe('canceled');
    expect((await getUsage(db, accountId)).credits.used).toBe(0);

    const again = await app.inject({ method: 'POST', url: `/v1/generations/${job.id}/cancel`, headers: bearer(liveKey) });
    expect(again.statusCode).toBe(409);
  });

  it('a job canceled while the model is running stays canceled, and is refunded once', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const job = (await create(liveKey, body({ license: 'sync' }))).json();

    // A provider that lets the customer cancel while it is "generating".
    const mock = createMockProvider({ latencyMs: 0, failureRate: 0 });
    const cancelMidway = {
      ...workerDeps,
      providers: {
        forMode: () => ({
          model: mock.model,
          generate: async (req: Parameters<typeof mock.generate>[0], signal: AbortSignal) => {
            await app.inject({ method: 'POST', url: `/v1/generations/${job.id}/cancel`, headers: bearer(liveKey) });
            return mock.generate(req, signal);
          },
        }),
      },
    };

    const finished = await runUntilDone(job.id, cancelMidway);

    expect(finished.status).toBe('canceled'); // the worker's "succeeded" write was fenced out
    expect(finished.outputKey).toBeNull();
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
  });
});

describe('tenant isolation', () => {
  it("Scenario 8: account B cannot see, list or cancel account A's job", async () => {
    const a = await signUp(app);
    const b = await signUp(app);
    const job = (await create(a.key)).json();

    const read = await get(b.key, job.id);
    expect(read.statusCode).toBe(404);
    expect(read.json().error.code).toBe('generation_not_found');
    const cancel = await app.inject({ method: 'POST', url: `/v1/generations/${job.id}/cancel`, headers: bearer(b.key) });
    expect(cancel.statusCode).toBe(404);
    const list = (await app.inject({ method: 'GET', url: '/v1/generations', headers: bearer(b.key) })).json();
    expect(list.data).toEqual([]);
    expect((await get(a.key, job.id)).json().status).toBe('queued'); // untouched
  });
});

describe('provider failures', () => {
  it('Scenario 7: the model errors halfway every time: retried, then failed, and the credits come back', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const failing = { ...workerDeps, providers: createProviders({ liveProvider: 'mock', mock: { latencyMs: 10, failureRate: 1 } }) };
    const job = (await create(liveKey, body({ license: 'sync' }))).json();
    expect((await getUsage(db, accountId)).credits.used).toBe(6);

    const finished = await runUntilDone(job.id, failing);

    expect(finished).toMatchObject({ status: 'failed', errorCode: 'provider_error', attempts: 3 });
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
    const entries = await db.select().from(creditLedger).where(eq(creditLedger.referenceId, job.id));
    expect(entries.map((e) => [e.entryType, e.credits])).toEqual([
      ['generation', 6],
      ['refund', -6],
    ]);
    const shown = (await get(liveKey, job.id)).json();
    expect(shown.error).toEqual({ code: 'provider_error', message: 'The music model returned an error' });
  });

  it('Scenario 7: the model times out: retried, then failed with provider_timeout and refunded', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const slow = {
      ...workerDeps,
      providerTimeoutMs: 50,
      providers: createProviders({ liveProvider: 'mock', mock: { latencyMs: 5000, failureRate: 0 } }),
    };
    const job = (await create(liveKey)).json();
    const finished = await runUntilDone(job.id, slow);
    expect(finished).toMatchObject({ status: 'failed', errorCode: 'provider_timeout' });
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
  });

  it('a failure that succeeds on retry is charged once', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    let calls = 0;
    const flaky = {
      ...workerDeps,
      providers: { forMode: () => createMockProvider({ latencyMs: 0, failureRate: 1, random: () => (calls++ === 0 ? 0 : 1) }) },
    };
    const job = (await create(liveKey)).json();
    const finished = await runUntilDone(job.id, flaky);
    expect(finished).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await getUsage(db, accountId)).credits.used).toBe(1);
  });
});

describe('worker restarts', () => {
  it('a job whose worker died mid-run is taken over when its lease expires, and finishes once', async () => {
    const { accountId, liveKey } = await liveAccount('starter');
    const job = (await create(liveKey)).json();
    await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, job.id));

    // Worker 1 claims the job, then "crashes" (never finishes).
    let claimed = await claimNextJob(db, 60_000);
    while (claimed && claimed.id !== job.id) claimed = await claimNextJob(db, 60_000);
    expect(claimed!.status).toBe('running');

    // While the lease is valid, no other worker takes it.
    const others: string[] = [];
    for (let next = await claimNextJob(db, 60_000); next; next = await claimNextJob(db, 60_000)) others.push(next.id);
    expect(others).not.toContain(job.id);
    // (put back any other jobs we just claimed, so they don't sit on a lease)
    for (const id of others) {
      await db.update(generations).set({ status: 'queued', leaseExpiresAt: null }).where(eq(generations.id, id));
    }

    // The lease runs out; worker 2 takes over and finishes it.
    await db.update(generations).set({ leaseExpiresAt: new Date(Date.now() - 1000) }).where(eq(generations.id, job.id));
    const finished = await runUntilDone(job.id);

    expect(finished).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await getUsage(db, accountId)).credits.used).toBe(1); // charged once, at creation
  });
});

describe('signed audio URLs', () => {
  it('are signed with the configured lifetime', async () => {
    const storage = createTestStorage();
    await storage.put('ttl-check.txt', Buffer.from('hi'), 'text/plain');
    const { url, expiresAt } = await storage.signedUrl('ttl-check.txt', 60);
    expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('60');
    expect(Math.abs(expiresAt.getTime() - (Date.now() + 60_000))).toBeLessThan(2000);
  });

  // moto_server (used in some CI sandboxes) doesn't enforce expiry; RustFS and AWS S3 do.
  it.skipIf(process.env.TEST_S3_IS_MOTO === '1')('stop working after they expire', async () => {
    const storage = createTestStorage();
    await storage.put('expiry-check.txt', Buffer.from('hi'), 'text/plain');
    const { url } = await storage.signedUrl('expiry-check.txt', 1);
    expect((await fetch(url)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    expect((await fetch(url)).status).toBe(403);
  });
});
