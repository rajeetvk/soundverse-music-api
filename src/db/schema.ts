import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, timestamp, index, check } from 'drizzle-orm/pg-core';

// Tables are defined here in TypeScript. `npm run db:generate` compares this
// file with the existing migrations and writes a new SQL migration for any change.

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  // Never the password itself: a salted scrypt hash (see src/auth/password.ts).
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    mode: text('mode', { enum: ['test', 'live'] }).notNull(),
    // First few characters, e.g. "sk_test_a1b2". Safe to show in a dashboard
    // so a user can tell their keys apart.
    prefix: text('prefix').notNull(),
    // SHA-256 of the full key. The full key is shown once and never stored.
    keyHash: text('key_hash').notNull().unique(),
    scopes: text('scopes').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    // Revoking sets this instead of deleting, so we keep a record of the key.
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    index('api_keys_account_id_idx').on(t.accountId),
    // The TypeScript enum above only protects our own code. This makes
    // Postgres itself reject any other value.
    check('api_keys_mode_check', sql`${t.mode} in ('test', 'live')`),
  ],
);
