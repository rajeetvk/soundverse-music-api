import pg from 'pg';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from '../../src/db/client.js';
import { TEST_DATABASE_URL } from '../helpers.js';

// Runs once before all tests: makes sure a separate "soundverse_test"
// database exists and is migrated, so tests never touch your dev data.
export default async function setup() {
  const url = new URL(TEST_DATABASE_URL);
  const dbName = url.pathname.slice(1);

  const adminUrl = new URL(TEST_DATABASE_URL);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  const exists = await admin.query('select 1 from pg_database where datname = $1', [dbName]);
  if (exists.rowCount === 0) await admin.query(`create database "${dbName}"`);
  await admin.end();

  const database = createDb(TEST_DATABASE_URL);
  await migrate(database.db, { migrationsFolder: './drizzle' });
  await database.close();
}
