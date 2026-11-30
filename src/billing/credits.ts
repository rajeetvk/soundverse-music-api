import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { accounts, creditLedger } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';

type LedgerReason = (typeof creditLedger.$inferInsert)['reason'];

// Every credit change goes through this one function. In a single transaction it:
//   1. updates the cached balance, but only if the result stays >= 0
//   2. appends a ledger row recording the change
// Either both happen or neither does.
//
// Why it can't overspend when many requests arrive at once: the UPDATE locks
// the account's row. A second debit for the same account waits for the first
// to commit, then Postgres re-checks the WHERE condition against the new
// balance. So 20 parallel debits of 10 credits on a balance of 100 give
// exactly 10 successes, never 11.
export async function changeCredits(
  db: DB | Tx,
  input: { accountId: string; amount: number; reason: LedgerReason; referenceId?: string },
): Promise<{ balance: number }> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .update(accounts)
        .set({ creditBalance: sql`${accounts.creditBalance} + ${input.amount}` })
        .where(and(eq(accounts.id, input.accountId), sql`${accounts.creditBalance} + ${input.amount} >= 0`))
        .returning({ balance: accounts.creditBalance });

      if (!row) {
        throw new ApiError(402, 'insufficient_credits', 'Not enough credits for this request');
      }

      await tx.insert(creditLedger).values({
        accountId: input.accountId,
        amount: input.amount,
        reason: input.reason,
        referenceId: input.referenceId,
        balanceAfter: row.balance,
      });

      return { balance: row.balance };
    });
  } catch (err) {
    // The unique index on (account, reason, reference) fired: this exact
    // charge or refund was already recorded. The transaction rolled back, so
    // the balance is untouched.
    if (isUniqueViolation(err)) {
      throw new ApiError(409, 'duplicate_ledger_entry', 'This credit change was already recorded');
    }
    throw err;
  }
}

export function grantCredits(db: DB | Tx, accountId: string, amount: number, reason: LedgerReason, referenceId?: string) {
  return changeCredits(db, { accountId, amount, reason, referenceId });
}

export function debitCredits(db: DB | Tx, accountId: string, amount: number, referenceId: string) {
  return changeCredits(db, { accountId, amount: -amount, reason: 'generation', referenceId });
}

export function refundCredits(db: DB | Tx, accountId: string, amount: number, referenceId: string) {
  return changeCredits(db, { accountId, amount, reason: 'refund', referenceId });
}

// Newest first. Pass the last id you received as `before` to get the next page.
export async function listLedger(db: DB, accountId: string, opts: { limit: number; before?: number }) {
  const rows = await db
    .select()
    .from(creditLedger)
    .where(
      and(eq(creditLedger.accountId, accountId), opts.before ? lt(creditLedger.id, opts.before) : undefined),
    )
    .orderBy(desc(creditLedger.id))
    .limit(opts.limit);
  return rows;
}

function isUniqueViolation(err: unknown): boolean {
  // Drizzle wraps driver errors, so the Postgres code may be on err.cause.
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}
