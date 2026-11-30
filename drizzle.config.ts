import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

// Used by the drizzle-kit CLI (npm run db:generate), not by the running app.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
});
