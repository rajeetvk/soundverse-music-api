import { pgTable, uuid, text, timestamp } from 'drizzle-orm/pg-core';

// Tables are defined here in TypeScript. `npm run db:generate` compares this
// file with the existing migrations and writes a new SQL migration for any change.

// Starter table so the migration pipeline has something to run.
// Part 2 (accounts + API keys) builds on it.
export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
