import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import * as schema from './schema.js';

// A Pool keeps a few open connections to Postgres and reuses them per query.
export function createDb(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // If Postgres drops an idle connection (restart, network blip), pg emits an
  // 'error' event. Without this listener Node treats it as fatal and crashes.
  pool.on('error', (err) => console.error('postgres pool error:', err.message));
  const db = drizzle(pool, { schema });

  return {
    db,
    pool,
    // Cheapest possible round trip: proves Postgres is reachable and answering.
    async ping(): Promise<void> {
      await db.execute(sql`select 1`);
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export type Database = ReturnType<typeof createDb>;
// The Drizzle query object that routes use: db.select(), db.insert(), ...
export type DB = Database['db'];
