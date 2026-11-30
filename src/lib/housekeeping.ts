import { sql } from 'drizzle-orm';
import type { DB } from '../db/client.js';
import { IDEMPOTENCY_TTL_HOURS } from './idempotency.js';

// Deletes rows that are no longer needed. Run by the worker once an hour.
// (The audit log and the credit ledger are never cleaned: they're history.)
export async function purgeExpired(db: DB) {
  const idem = await db.execute(
    sql`DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => ${IDEMPOTENCY_TTL_HOURS})`,
  );
  const tokens = await db.execute(
    sql`DELETE FROM email_verification_tokens WHERE expires_at < now() - interval '7 days'`,
  );
  return { idempotencyKeys: idem.rowCount ?? 0, verificationTokens: tokens.rowCount ?? 0 };
}
