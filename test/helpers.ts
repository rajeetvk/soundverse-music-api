import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { accounts } from '../src/db/schema.js';
import { buildApp, type AppOptions } from '../src/app.js';
import { createDb, type Database } from '../src/db/client.js';
import { createRedis, type RedisClient } from '../src/lib/redis.js';
import { createStorage, type Storage } from '../src/storage/s3.js';
import { createProviders, type Providers } from '../src/providers/index.js';
import { createMockProvider, type MockOptions } from '../src/providers/mock.js';
import type { MusicProvider } from '../src/providers/types.js';
import type { WorkerDeps } from '../src/jobs/worker.js';

// Tests need Postgres and Redis running: `docker compose up -d postgres redis`
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://soundverse:soundverse@localhost:5432/soundverse_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';

// Any S3-compatible server: RustFS from docker compose, or moto_server.
export const TEST_S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? 'http://localhost:9000';

export function createTestStorage(): Storage {
  return createStorage({
    endpoint: TEST_S3_ENDPOINT,
    region: 'us-east-1',
    bucket: 'audio-test',
    accessKey: process.env.TEST_S3_ACCESS_KEY ?? 'rustfsadmin',
    secretKey: process.env.TEST_S3_SECRET_KEY ?? 'rustfsadmin',
  });
}

// The mock provider, instant by default. Tests pass latency/failure options.
export function createTestProviders(mock: Partial<MockOptions> = {}): Providers {
  return providersOf(createMockProvider({ latencyMs: 0, failureRate: 0, ...mock }));
}

// Providers where live keys use exactly these models, in this order (and
// test keys use the first one).
export function providersOf(...live: MusicProvider[]): Providers {
  return createProviders({ test: live[0]!, live });
}

export const TEST_ADMIN_TOKEN = 'test-admin-token-0123456789';

export function createTestDatabase(): Database {
  return createDb(TEST_DATABASE_URL);
}

export async function createTestRedis(): Promise<RedisClient> {
  const redis = createRedis(TEST_REDIS_URL);
  await redis.connect();
  return redis;
}

export function createTestApp(database: Database, redis: RedisClient, overrides: Partial<AppOptions> = {}) {
  return buildApp({
    database,
    redis,
    storage: overrides.storage ?? createTestStorage(),
    providers: overrides.providers ?? createTestProviders(),
    logLevel: 'silent',
    // Many tests sign up from the same IP, so the sign-up limit is high here
    // (rate-limit.test.ts tests it with a low one).
    authRateLimitPerMinute: 10_000,
    // Fresh counters for every app, so tests never affect each other's limits.
    rateLimitPrefix: `test-${randomUUID()}`,
    adminToken: TEST_ADMIN_TOKEN,
    ...overrides,
  });
}

// One database, Redis and app for a whole test file.
export async function createTestContext(overrides: Partial<AppOptions> = {}) {
  const database = createTestDatabase();
  const redis = await createTestRedis();
  const storage = overrides.storage ?? createTestStorage();
  await storage.ensureBucket();
  const providers = overrides.providers ?? createTestProviders();
  const app = createTestApp(database, redis, { ...overrides, storage, providers });
  // Worker settings for tests: run jobs by calling processNextJob(workerDeps).
  const workerDeps: WorkerDeps = { db: database.db, storage, providers, providerTimeoutMs: 2000, maxAttempts: 3 };
  return {
    database,
    redis,
    storage,
    providers,
    workerDeps,
    app,
    async close() {
      await app.close();
      await database.close();
      redis.disconnect();
    },
  };
}

// Every test signs up with its own random email, so tests never collide
// and the database never needs to be wiped.
export function uniqueEmail() {
  return `test-${randomUUID()}@example.com`;
}

export function bearer(key: string) {
  return { authorization: `Bearer ${key}` };
}

// Signs up a fresh account (Sandbox plan) and returns its id and full-access test key.
export async function signUp(app: FastifyInstance) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/accounts',
    payload: { email: uniqueEmail(), password: 'correct-horse' },
  });
  const body = res.json();
  return { accountId: body.account.id as string, email: body.account.email as string, key: body.api_key.key as string };
}

export async function setPlan(database: Database, accountId: string, planId: string) {
  await database.db.update(accounts).set({ planId }).where(eq(accounts.id, accountId));
}

// Marks the email verified directly in the database (live keys need it).
// The real link flow is tested in accounts.test.ts.
export async function verifyEmail(database: Database, accountId: string) {
  await database.db.update(accounts).set({ emailVerifiedAt: new Date() }).where(eq(accounts.id, accountId));
}
