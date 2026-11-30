import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, timestamp, index, check, integer, bigserial, uniqueIndex } from 'drizzle-orm/pg-core';

// Tables are defined here in TypeScript. `npm run db:generate` compares this
// file with the existing migrations and writes a new SQL migration for any change.

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull().unique(),
    // Never the password itself: a salted scrypt hash (see src/auth/password.ts).
    passwordHash: text('password_hash').notNull(),
    plan: text('plan', { enum: ['free', 'pro'] }).notNull().default('free'),
    // Live-mode credits. Always equal to the sum of this account's rows in
    // credit_ledger; kept here so a debit is one fast, lockable row update.
    creditBalance: integer('credit_balance').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('accounts_plan_check', sql`${t.plan} in ('free', 'pro')`),
    // Last line of defence: even buggy code can't push a balance below zero.
    check('accounts_credit_balance_nonnegative', sql`${t.creditBalance} >= 0`),
  ],
);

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

// Append-only history of every credit change. Rows are never updated or
// deleted (a database trigger enforces this, see migration 0004), so the
// ledger is a full audit trail: balance = sum(amount).
export const creditLedger = pgTable(
  'credit_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    // No cascade: the ledger is permanent, so an account with credit history
    // can't be hard-deleted by accident.
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    // Positive adds credits (grant, refund), negative spends them (generation).
    amount: integer('amount').notNull(),
    reason: text('reason', { enum: ['plan_grant', 'generation', 'refund', 'adjustment'] }).notNull(),
    // What caused the entry, e.g. a generation job id. With reason, it makes
    // an entry unique, so the same job can never be charged or refunded twice.
    referenceId: text('reference_id'),
    // Balance right after this entry: handy for statements and for checking
    // the ledger and the cached balance agree.
    balanceAfter: integer('balance_after').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('credit_ledger_account_id_idx').on(t.accountId, t.id),
    uniqueIndex('credit_ledger_reason_reference_unique')
      .on(t.accountId, t.reason, t.referenceId)
      .where(sql`${t.referenceId} is not null`),
    check('credit_ledger_amount_nonzero', sql`${t.amount} <> 0`),
    check('credit_ledger_reason_check', sql`${t.reason} in ('plan_grant', 'generation', 'refund', 'adjustment')`),
  ],
);
