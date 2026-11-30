import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadConfig } from '../config.js';
import { createDb } from './client.js';

// Applies every SQL file in ./drizzle that hasn't run yet. Drizzle records
// applied migrations in a table, so running this twice is safe.
const config = loadConfig();
const database = createDb(config.DATABASE_URL);

try {
  await migrate(database.db, { migrationsFolder: './drizzle' });
  console.log('Migrations applied');
} finally {
  await database.close();
}
