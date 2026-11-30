import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { generations } from '../src/db/schema.js';
import { getUsage } from '../src/billing/allowance.js';
import { loadConfig } from '../src/config.js';
import { processNextJob } from '../src/jobs/worker.js';
import { createFalProvider, ELEVEN_MUSIC, STABLE_AUDIO_25 } from '../src/providers/fal.js';
import { createProviders } from '../src/providers/index.js';
import { createMockProvider } from '../src/providers/mock.js';
import { ProviderError, type MusicProvider } from '../src/providers/types.js';
import { createServices } from '../src/services.js';
import { startFakeFal, TINY_WAV } from './fake-fal.js';
import { bearer, createTestApp, createTestContext, providersOf, setPlan, signUp, verifyEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database, workerDeps } = ctx;
const db = database.db;
afterAll(() => ctx.close());

const req = { prompt: 'warm acoustic guitars', durationSec: 30, instrumental: true };
const fal = (baseUrl: string, spec = STABLE_AUDIO_25, extra = {}) =>
  createFalProvider({ apiKey: 'test-fal-key', spec, baseUrl, pollIntervalMs: 5, ...extra });

describe('fal.ai adapter (against a fake fal server)', () => {
  it('submits, polls until done, downloads the audio', async () => {
    const server = await startFakeFal({ pollsBeforeDone: 3 });
    try {
      const result = await fal(server.baseUrl).generate(req, AbortSignal.timeout(5000));
      expect(result).toMatchObject({ format: 'wav', contentType: 'audio/wav', durationSec: 30 });
      expect(result.audio.equals(TINY_WAV)).toBe(true);
      expect(server.submissions).toEqual([
        {
          model: 'fal-ai/stable-audio-25/text-to-audio',
          body: { prompt: 'warm acoustic guitars', seconds_total: 30 },
          auth: 'Key test-fal-key',
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it('sends Eleven Music its own fields, including vocals on or off', async () => {
    const server = await startFakeFal({ audio: Buffer.from('ID3fake-mp3'), audioContentType: 'audio/mpeg' });
    try {
      const result = await fal(server.baseUrl, ELEVEN_MUSIC).generate({ ...req, instrumental: false }, AbortSignal.timeout(5000));
      expect(result.format).toBe('mp3');
      expect(server.submissions[0]!.body).toEqual({
        prompt: 'warm acoustic guitars',
        music_length_ms: 30_000,
        force_instrumental: false,
        output_format: 'mp3_44100_128',
      });
    } finally {
      await server.close();
    }
  });

  it.each([
    [401, 'provider_auth', false],
    [422, 'provider_rejected', false],
    [429, 'provider_error', true],
    [503, 'provider_error', true],
  ])('HTTP %i on submit -> %s (retryable: %s)', async (status, code, retryable) => {
    const server = await startFakeFal({ submitStatus: status });
    try {
      await expect(fal(server.baseUrl).generate(req, AbortSignal.timeout(5000))).rejects.toMatchObject({ code, retryable });
    } finally {
      await server.close();
    }
  });

  it('a model that fails mid-generation is a retryable error', async () => {
    const server = await startFakeFal({ completedError: 'GPU fell over' });
    try {
      const err = await fal(server.baseUrl).generate(req, AbortSignal.timeout(5000)).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ code: 'provider_error', retryable: true });
      expect(err.message).toContain('GPU fell over');
    } finally {
      await server.close();
    }
  });

  it('on timeout it stops polling and asks fal to cancel (so we are not billed for it)', async () => {
    const server = await startFakeFal({ neverFinishes: true });
    try {
      const err = await fal(server.baseUrl).generate(req, AbortSignal.timeout(100)).catch((e) => e);
      expect(err.name).toMatch(/TimeoutError|AbortError/);
      await new Promise((r) => setTimeout(r, 50));
      expect(server.cancels).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('refuses to follow a result URL on another host (our API key would go with it)', async () => {
    const server = await startFakeFal({ responseUrlOverride: 'http://169.254.169.254/latest/meta-data/' });
    try {
      await expect(fal(server.baseUrl).generate(req, AbortSignal.timeout(5000))).rejects.toMatchObject({
        message: 'fal returned an unexpected URL',
      });
    } finally {
      await server.close();
    }
  });

  it('refuses an audio file larger than the limit', async () => {
    const server = await startFakeFal({ audio: Buffer.alloc(2048) });
    try {
      await expect(fal(server.baseUrl, STABLE_AUDIO_25, { maxAudioBytes: 1024 }).generate(req, AbortSignal.timeout(5000))).rejects.toMatchObject({
        message: 'The audio file is too large',
      });
    } finally {
      await server.close();
    }
  });

  it('FAL_MAX_DURATION_SEC lowers the longest song a model will take', () => {
    expect(fal('http://x.example', STABLE_AUDIO_25, { maxDurationSec: 60 }).capabilities.maxDurationSec).toBe(60);
    expect(fal('http://x.example', STABLE_AUDIO_25, { maxDurationSec: 500 }).capabilities.maxDurationSec).toBe(190);
  });
});

describe('which model may make which job (licenses come from each model’s terms)', () => {
  const stable = fal('http://x.example', STABLE_AUDIO_25);
  const eleven = fal('http://x.example', ELEVEN_MUSIC);
  const mock = createMockProvider({ latencyMs: 0, failureRate: 0 });
  const providers = createProviders({ test: mock, live: [stable, eleven] });
  const models = (mode: 'test' | 'live', license: 'royalty_free' | 'sync' | 'full_ownership', instrumental = true, durationSec = 30) =>
    providers.candidates(mode, { license, instrumental, durationSec }).map((p) => p.model);

  it('royalty_free instrumental: both, Stable Audio first, Eleven Music as failover', () => {
    expect(models('live', 'royalty_free')).toEqual([STABLE_AUDIO_25.id, ELEVEN_MUSIC.id]);
  });
  it('sync and full_ownership: only Stable Audio (Eleven Music terms exclude film/TV and ownership)', () => {
    expect(models('live', 'sync')).toEqual([STABLE_AUDIO_25.id]);
    expect(models('live', 'full_ownership')).toEqual([STABLE_AUDIO_25.id]);
  });
  it('vocals: only Eleven Music, and only royalty_free', () => {
    expect(models('live', 'royalty_free', false)).toEqual([ELEVEN_MUSIC.id]);
    expect(models('live', 'sync', false)).toEqual([]);
  });
  it('longer than Stable Audio allows: only Eleven Music', () => {
    expect(models('live', 'royalty_free', true, 250)).toEqual([ELEVEN_MUSIC.id]);
  });
  it('test keys never get a paid model', () => {
    expect(models('test', 'full_ownership')).toEqual([mock.model]);
  });

  it('a model that keeps failing is moved to the back for a while, then comes back', () => {
    let now = 0;
    const p = createProviders({ test: mock, live: [stable, eleven], failureThreshold: 3, coolDownMs: 60_000, now: () => now });
    const order = () => p.candidates('live', { license: 'royalty_free', instrumental: true, durationSec: 30 }).map((x) => x.model);
    p.recordFailure(stable.model);
    p.recordFailure(stable.model);
    expect(order()[0]).toBe(stable.model); // 2 failures: still first
    p.recordFailure(stable.model);
    expect(order()).toEqual([eleven.model, stable.model]); // breaker open
    now += 60_001;
    expect(order()[0]).toBe(stable.model); // cooled down
  });
});

describe('creating jobs', () => {
  // An app whose live keys use the real fal adapters (never actually called here).
  const liveApp = createTestApp(database, ctx.redis, {
    providers: createProviders({
      test: createMockProvider({ latencyMs: 0, failureRate: 0 }),
      live: [fal('http://x.example', STABLE_AUDIO_25, { maxDurationSec: 60 }), fal('http://x.example', ELEVEN_MUSIC, { maxDurationSec: 60 })],
    }),
  });
  afterAll(() => liveApp.close());

  async function liveKey() {
    const acc = await signUp(liveApp);
    await setPlan(database, acc.accountId, 'growth');
    await verifyEmail(database, acc.accountId);
    const login = await liveApp.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: acc.email, password: 'correct-horse', mode: 'live' },
    });
    return { ...acc, liveKey: login.json().api_key.key as string };
  }
  const create = (key: string, body: object) =>
    liveApp.inject({ method: 'POST', url: '/v1/generations', headers: bearer(key), payload: { prompt: 'x', ...body } });

  it('records the model that will make it', async () => {
    const { liveKey: key } = await liveKey();
    const res = await create(key, { license: 'sync', duration_sec: 30 });
    expect(res.statusCode).toBe(202);
    expect(res.json().model).toBe(STABLE_AUDIO_25.id);
  });

  it('a request no model can legally make gets 422 and is not charged', async () => {
    const { liveKey: key, accountId } = await liveKey();
    const vocalSync = await create(key, { license: 'sync', instrumental: false });
    expect(vocalSync.statusCode).toBe(422);
    expect(vocalSync.json().error.code).toBe('no_model_for_request');
    const tooLong = await create(key, { duration_sec: 120 }); // over the 60 s spend guard
    expect(tooLong.statusCode).toBe(422);
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
  });

  it('test keys can still ask for anything (the mock makes it)', async () => {
    const { key, accountId } = await signUp(liveApp);
    await setPlan(database, accountId, 'growth'); // the plan allows full_ownership
    const res = await create(key, { license: 'full_ownership', instrumental: false, duration_sec: 120 });
    expect(res.statusCode).toBe(202);
    expect(res.json().model).toBe('soundverse/mock-sine-1');
  });
});

describe('failover in the worker', () => {
  async function liveJob(body: object) {
    const acc = await signUp(app);
    await setPlan(database, acc.accountId, 'growth');
    await verifyEmail(database, acc.accountId);
    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: acc.email, password: 'correct-horse', mode: 'live' },
    });
    const key = login.json().api_key.key;
    const job = (await app.inject({ method: 'POST', url: '/v1/generations', headers: bearer(key), payload: { prompt: 'x', ...body } })).json();
    return { ...acc, key, job };
  }
  async function run(id: string, providers: ReturnType<typeof providersOf>) {
    for (let i = 0; i < 50; i++) {
      const [job] = await db.select().from(generations).where(eq(generations.id, id));
      if (!['queued', 'running'].includes(job!.status)) return job!;
      await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, id));
      await processNextJob({ ...workerDeps, providers });
    }
    throw new Error('never finished');
  }
  const calls: string[] = [];
  const tracked = (p: MusicProvider): MusicProvider => ({
    ...p,
    generate: (r, s) => {
      calls.push(p.model);
      return p.generate(r, s);
    },
  });

  it('first model down: the second makes it, in the same attempt; job.model says which; charged once', async () => {
    calls.length = 0;
    const down = tracked(createMockProvider({ latencyMs: 0, failureRate: 1, model: 'model-a' }));
    const up = tracked(createMockProvider({ latencyMs: 0, failureRate: 0, model: 'model-b' }));
    const { job, accountId, key } = await liveJob({ license: 'royalty_free' });

    const done = await run(job.id, providersOf(down, up));
    expect(done).toMatchObject({ status: 'succeeded', attempts: 1, model: 'model-b' });
    expect(calls).toEqual(['model-a', 'model-b']);
    expect((await getUsage(db, accountId)).credits.used).toBe(1);
    const shown = (await app.inject({ method: 'GET', url: `/v1/generations/${job.id}`, headers: bearer(key) })).json();
    expect(shown.model).toBe('model-b');
  });

  it('never fails over to a model whose terms do not cover the license', async () => {
    calls.length = 0;
    const syncCapable = tracked(createMockProvider({ latencyMs: 0, failureRate: 1, model: 'sync-model' }));
    const royaltyFreeOnly = tracked({
      ...createMockProvider({ latencyMs: 0, failureRate: 0, model: 'rf-only-model' }),
      capabilities: { licenses: ['royalty_free'], maxDurationSec: 300, vocals: true },
    });
    const { job, accountId } = await liveJob({ license: 'sync' });

    const done = await run(job.id, providersOf(syncCapable, royaltyFreeOnly));
    expect(done).toMatchObject({ status: 'failed', errorCode: 'provider_error' });
    expect(calls).toEqual(['sync-model', 'sync-model', 'sync-model']); // 3 attempts, never the other model
    expect((await getUsage(db, accountId)).credits.used).toBe(0); // refunded
  });

  it('a refused request (e.g. bad API key) is not failed over or retried: it fails at once and is refunded', async () => {
    calls.length = 0;
    const refusing = tracked({
      ...createMockProvider({ latencyMs: 0, failureRate: 0, model: 'refuses' }),
      generate: async () => {
        throw new ProviderError('provider_auth', 'bad key', false);
      },
    });
    const other = tracked(createMockProvider({ latencyMs: 0, failureRate: 0, model: 'other' }));
    const { job, accountId } = await liveJob({ license: 'royalty_free' });
    const done = await run(job.id, providersOf(refusing, other));
    expect(done).toMatchObject({ status: 'failed', errorCode: 'provider_auth', attempts: 1 });
    expect(calls).toEqual(['refuses']);
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
  });

  it('a storage failure after the model succeeded does not call another model (no paying twice)', async () => {
    calls.length = 0;
    const a = tracked(createMockProvider({ latencyMs: 0, failureRate: 0, model: 'model-a' }));
    const b = tracked(createMockProvider({ latencyMs: 0, failureRate: 0, model: 'model-b' }));
    const { job } = await liveJob({ license: 'royalty_free' });
    const brokenStorage = { ...workerDeps.storage, put: async () => Promise.reject(new Error('disk full')) };
    await db.update(generations).set({ runAfter: new Date(0) }).where(eq(generations.id, job.id));
    for (let i = 0; i < 20 && !calls.length; i++) await processNextJob({ ...workerDeps, storage: brokenStorage, providers: providersOf(a, b) });
    const [after] = await db.select().from(generations).where(eq(generations.id, job.id));
    expect(calls).toEqual(['model-a']);
    expect(after!.status).toBe('queued'); // will retry later
  });
});

describe('configuration', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost/db',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET: 'b',
    S3_ACCESS_KEY: 'a',
    S3_SECRET_KEY: 's',
  };

  it('refuses to start with a fal model but no FAL_KEY', () => {
    expect(() => loadConfig({ ...base, LIVE_PROVIDERS: 'fal-stable-audio' })).toThrow(/FAL_KEY/);
  });

  it('builds the chain in the configured order, with the spend guard applied', () => {
    const config = loadConfig({ ...base, LIVE_PROVIDERS: 'fal-stable-audio, fal-eleven-music', FAL_KEY: 'k', FAL_MAX_DURATION_SEC: '45' });
    const { providers } = createServices(config);
    const chain = providers.candidates('live', { license: 'royalty_free', instrumental: true, durationSec: 30 });
    expect(chain.map((p) => p.model)).toEqual([STABLE_AUDIO_25.id, ELEVEN_MUSIC.id]);
    expect(chain.every((p) => p.capabilities.maxDurationSec === 45)).toBe(true);
  });

  it('an empty FAL_KEY (as docker compose passes when unset) counts as not set', () => {
    expect(() => loadConfig({ ...base, FAL_KEY: '' })).not.toThrow();
    expect(() => loadConfig({ ...base, FAL_KEY: '', LIVE_PROVIDERS: 'fal-stable-audio' })).toThrow(/FAL_KEY/);
  });

  it('defaults to the mock when nothing is configured', () => {
    const { providers } = createServices(loadConfig(base));
    expect(providers.candidates('live', { license: 'sync', instrumental: true, durationSec: 30 }).map((p) => p.model)).toEqual([
      'soundverse/mock-sine-1',
    ]);
  });
});
