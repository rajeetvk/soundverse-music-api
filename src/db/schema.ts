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
  jsonb,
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
  // Set when the owner clicks the link from the verification email. Until
  // then the account can use test keys but not live ones.
  emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// One row per verification link sent. Like API keys, only a hash of the
// token is stored, so a database leak doesn't hand out working links.
export const emailVerificationTokens = pgTable(
  'email_verification_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('email_verification_tokens_account_idx').on(t.accountId)],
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
    // Set by rotation: the old key keeps working until this moment, so the
    // customer has time to deploy the new one (scenario 3).
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    // The key that replaced this one when it was rotated.
    rotatedToId: uuid('rotated_to_id'),
    // 'api' for keys a developer puts in their code. 'dashboard' for the
    // short-lived key the dashboard gets when you log in there: it can read
    // but not generate, it is hidden from the key list, and its requests
    // don't count against the account's API rate limit.
    kind: text('kind', { enum: ['api', 'dashboard'] }).notNull().default('api'),
  },
  (t) => [
    index('api_keys_account_id_idx').on(t.accountId),
    // The TypeScript enum above only protects our own code. This makes
    // Postgres itself reject any other value.
    check('api_keys_mode_check', sql`${t.mode} in ('test', 'live')`),
    check('api_keys_kind_check', sql`${t.kind} in ('api', 'dashboard')`),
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

// Generation jobs. This table is also the queue: workers claim rows with
// SELECT ... FOR UPDATE SKIP LOCKED (see src/jobs/queue.ts), so a job and its
// queue entry can never disagree, and jobs survive any process restart.
export const generations = pgTable(
  'generations',
  {
    id: text('id').primaryKey(), // gen_<24 hex>
    // Monotonic number for stable "newest first" pagination.
    seq: bigserial('seq', { mode: 'number' }).notNull().unique(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    apiKeyId: uuid('api_key_id').references(() => apiKeys.id),
    mode: text('mode', { enum: ['test', 'live'] }).notNull(),
    status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed', 'canceled'] }).notNull(),
    prompt: text('prompt').notNull(),
    durationSec: integer('duration_sec').notNull(),
    license: text('license').notNull(),
    instrumental: boolean('instrumental').notNull(),
    metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
    creditsCharged: integer('credits_charged').notNull(),
    // Which provider/model produced (or will produce) the audio. Recorded so a
    // customer always knows what their license covers: no silent model swaps.
    model: text('model').notNull(),
    // Queue bookkeeping
    attempts: integer('attempts').notNull().default(0),
    runAfter: timestamp('run_after', { withTimezone: true }).notNull().defaultNow(),
    // A running job's lease. If the worker dies, the lease runs out and another worker retakes the job.
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    // Result
    outputKey: text('output_key'),
    outputDurationSec: text('output_duration_sec'),
    outputFormat: text('output_format'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    index('generations_account_seq_idx').on(t.accountId, t.seq),
    // Fast lookup of "jobs ready to run" for the workers.
    index('generations_queue_idx').on(t.status, t.runAfter),
    check('generations_status_check', sql`${t.status} in ('queued', 'running', 'succeeded', 'failed', 'canceled')`),
    check('generations_mode_check', sql`${t.mode} in ('test', 'live')`),
  ],
);

// Remembers the response to each POST that carried an Idempotency-Key, so a
// retry gets the same answer instead of creating (and billing) a second job.
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    key: text('key').notNull(),
    // SHA-256 of the request body: reusing a key with a different body is an error.
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.key] })],
);

// ---- Webhooks ---------------------------------------------------------------

// Where an account wants events sent. An endpoint belongs to one mode: a test
// key registers test endpoints, which only hear about test jobs (and the same
// for live), so test traffic never reaches a production receiver.
export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: text('id').primaryKey(), // we_<24 hex>
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    mode: text('mode', { enum: ['test', 'live'] }).notNull(),
    url: text('url').notNull(),
    description: text('description'),
    events: text('events').array().notNull(),
    // Used to sign every delivery (HMAC-SHA256). We need the secret itself to
    // sign, so unlike API keys it can't be stored as a hash. See SECURITY.md.
    secret: text('secret').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Deleting is a soft delete, so old deliveries still point at a real row.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    index('webhook_endpoints_account_idx').on(t.accountId),
    check('webhook_endpoints_mode_check', sql`${t.mode} in ('test', 'live')`),
  ],
);

// One row per thing that happened (a job finished). The id is stable across
// every retry, so receivers can use it to ignore duplicates.
export const webhookEvents = pgTable('webhook_events', {
  id: text('id').primaryKey(), // evt_<24 hex>
  accountId: uuid('account_id')
    .notNull()
    .references(() => accounts.id),
  type: text('type').notNull(), // generation.succeeded | generation.failed | generation.canceled
  generationId: text('generation_id')
    .notNull()
    .references(() => generations.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// One row per (event, endpoint): the delivery queue. Works like the
// generations queue: workers claim rows with FOR UPDATE SKIP LOCKED and a lease.
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: text('id').primaryKey(), // whd_<24 hex>
    eventId: text('event_id')
      .notNull()
      .references(() => webhookEvents.id),
    endpointId: text('endpoint_id')
      .notNull()
      .references(() => webhookEndpoints.id),
    status: text('status', { enum: ['pending', 'delivering', 'succeeded', 'failed', 'canceled'] }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastStatusCode: integer('last_status_code'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('webhook_deliveries_event_endpoint_idx').on(t.eventId, t.endpointId),
    index('webhook_deliveries_queue_idx').on(t.status, t.nextAttemptAt),
    index('webhook_deliveries_endpoint_idx').on(t.endpointId, t.createdAt),
    check(
      'webhook_deliveries_status_check',
      sql`${t.status} in ('pending', 'delivering', 'succeeded', 'failed', 'canceled')`,
    ),
  ],
);

// ---- Audit log --------------------------------------------------------------

// Who did what to which key (and other account-level changes), and when.
// Append-only, like the credit ledger: a database trigger rejects UPDATE,
// DELETE and TRUNCATE, so history can't be quietly rewritten.
export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    // e.g. api_key.created, api_key.rotated, api_key.revoked, account.login
    action: text('action').notNull(),
    // Who did it: an API key (actor_key_id says which), the account's
    // password (sign-up, login), an operator (admin token), or a link (email verification).
    actorType: text('actor_type', { enum: ['api_key', 'password', 'admin', 'email_link'] }).notNull(),
    actorKeyId: uuid('actor_key_id'),
    // What it was done to: a key id, endpoint id, account id...
    targetId: text('target_id'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    ip: text('ip'),
    requestId: text('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_events_account_idx').on(t.accountId, t.id)],
);
