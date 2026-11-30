import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { createDb, type Database } from '../src/db/client.js';

// Tests need Postgres running: `docker compose up -d postgres`
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://soundverse:soundverse@localhost:5432/soundverse_test';

export function createTestDatabase(): Database {
  return createDb(TEST_DATABASE_URL);
}

export function createTestApp(database: Database) {
  return buildApp({ database, logLevel: 'silent' });
}

// Every test signs up with its own random email, so tests never collide
// and the database never needs to be wiped.
export function uniqueEmail() {
  return `test-${randomUUID()}@example.com`;
}

export function bearer(key: string) {
  return { authorization: `Bearer ${key}` };
}
