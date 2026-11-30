import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  timestamp,
  index,
  check,
  integer,
  bigserial,
  boolean,
  primaryKey,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// Tables are defined here in TypeScript. `npm run db:generate` compares this
// file with the existing migrations and writes a new SQL migration for any change.

// Plans are rows, not code, so an account's plan (or a plan's limits) can be
// changed without a deploy. Seeded by migration 0004.
export const plans = pgTable('plans', {
  id: text('id').primaryKey(), // 'sandbox' | 'starter' | 'growth'
  name: text('name').notNull(),
  monthlyCredits: integer('monthly_credits').notNull(),
  maxParallel: integer('max_parallel').notNull(), // enforced in part 4 (jobs)
  requestsPerHour: integer('requests_per_hour').notNull(),
  requestsPerDay: integer('requests_per_day').notNull(),
  licenses: text('licenses').array().notNull(),
  // Growth may go past its allowance (billed as overage). Others hard-stop.
  overageAllowed: boolean('overage_allowed').notNull(),
  // Sandbox is "test keys only": live keys can't be created or used.
  liveModeAllowed: boolean('live_mode_allowed').notNull(),
});

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  // Never the password itself: a salted scrypt hash (see src/auth/password.ts).
  passwordHash: text('password_hash').notNull(),
  // New self-serve accounts start on Sandbox.
  planId: text('plan_id')
    .notNull()
    .default('sandbox')
    .references(() => plans.id),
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

// One row per account per calendar month (UTC), e.g. period '2026-11'.
// Allowance isn't stored here: it's read from the account's *current* plan at
// the moment of each charge, so a plan change takes effect immediately.
// A new month means a new row starting at 0, which is how the allowance
// resets with no rollover.
export const usagePeriods = pgTable(
  'usage_periods',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    period: text('period').notNull(),
    creditsUsed: integer('credits_used').notNull().default(0),
    // Part of creditsUsed that went beyond the allowance (Growth only): what finance bills.
    overageCredits: integer('overage_credits').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.period] }),
    check('usage_periods_nonnegative', sql`${t.creditsUsed} >= 0 and ${t.overageCredits} >= 0`),
  ],
);

// Append-only record of every credit charge and refund. Rows are never
// updated or deleted (a trigger enforces it, migration 0004). For any account
// and period: usage_periods.credits_used = sum(credit_ledger.credits).
export const creditLedger = pgTable(
  'credit_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    // No cascade: an account with billing history can't be hard-deleted by accident.
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    period: text('period').notNull(),
    entryType: text('entry_type', { enum: ['generation', 'refund', 'adjustment'] }).notNull(),
    // Positive = credits consumed, negative = credits given back.
    credits: integer('credits').notNull(),
    // How much of `credits` was beyond the allowance (billable overage).
    overageCredits: integer('overage_credits').notNull().default(0),
    license: text('license'),
    durationSec: integer('duration_sec'),
    // What caused the entry, e.g. a generation job id. Unique per entry type,
    // so the same job can never be charged, or refunded, twice.
    referenceId: text('reference_id'),
    // Which key made the request, for per-key usage.
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id),
    usedAfter: integer('used_after').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('credit_ledger_account_period_idx').on(t.accountId, t.period, t.id),
    uniqueIndex('credit_ledger_type_reference_unique')
      .on(t.accountId, t.entryType, t.referenceId)
      .where(sql`${t.referenceId} is not null`),
    check('credit_ledger_credits_nonzero', sql`${t.credits} <> 0`),
    check('credit_ledger_entry_type_check', sql`${t.entryType} in ('generation', 'refund', 'adjustment')`),
  ],
);
