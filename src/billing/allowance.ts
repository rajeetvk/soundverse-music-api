import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { creditLedger, usagePeriods } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import type { KeyMode } from '../keys/keygen.js';
import { getAccountPlan, type Plan } from './plans.js';
import { creditsFor, type License } from './pricing.js';

// Billing periods are calendar months in UTC: '2026-11'.
export function periodOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function periodBounds(period: string) {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

// Rules that don't depend on how much has been used: the plan must offer
// this license, and live mode at all.
export function assertPlanAllows(plan: Plan, mode: KeyMode, license: License) {
  if (!plan.licenses.includes(license)) {
    throw new ApiError(
      403,
      'license_not_in_plan',
      `The ${plan.name} plan does not include the "${license}" license. Available: ${plan.licenses.join(', ')}`,
    );
  }
  if (mode === 'live' && !plan.liveModeAllowed) {
    throw new ApiError(403, 'live_mode_not_in_plan', `The ${plan.name} plan is test keys only. Upgrade to use live keys`);
  }
}

export interface ChargeInput {
  accountId: string;
  apiKeyId?: string;
  mode: KeyMode;
  license: License;
  durationSec: number;
  referenceId: string; // the generation job id
  now?: Date; // for tests
}

// Charges a generation against the account's monthly allowance.
// Test mode checks the license (so tests behave like production) but never
// consumes allowance.
//
// Concurrency: the charge is ONE conditional UPDATE on the account's
// usage row. Postgres locks that row, so parallel charges for the same
// account run one after another, and each re-checks the condition against
// the latest usage. A Starter account with 5 credits left that fires 10
// requests at once gets exactly 5 successes.
export async function chargeGeneration(db: DB | Tx, input: ChargeInput) {
  const plan = await getAccountPlan(db, input.accountId);
  assertPlanAllows(plan, input.mode, input.license);
  if (input.mode === 'test') return { credits: 0, overageCredits: 0 };

  const credits = creditsFor(input.license, input.durationSec);
  const period = periodOf(input.now ?? new Date());

  try {
    return await db.transaction(async (tx) => {
      // Make sure this month's usage row exists (first charge of the month starts at 0).
      await tx.insert(usagePeriods).values({ accountId: input.accountId, period }).onConflictDoNothing();

      // The allowance comes from the plan *now*, inside the same statement,
      // so a downgrade applies at once. Growth may go past it (overage);
      // other plans stop at it.
      const result = await tx.execute<{ credits_used: number; allowance: number }>(sql`
        UPDATE usage_periods u
        SET credits_used = u.credits_used + ${credits},
            overage_credits = u.overage_credits
              + GREATEST(0, u.credits_used + ${credits} - p.monthly_credits)
              - GREATEST(0, u.credits_used - p.monthly_credits)
        FROM accounts a JOIN plans p ON p.id = a.plan_id
        WHERE u.account_id = ${input.accountId}
          AND u.period = ${period}
          AND a.id = u.account_id
          AND (u.credits_used + ${credits} <= p.monthly_credits OR p.overage_allowed)
        RETURNING u.credits_used, p.monthly_credits AS allowance
      `);
      const row = result.rows[0];
      if (!row) {
        throw new ApiError(
          402,
          'allowance_exhausted',
          `This generation costs ${credits} credits, which is more than your remaining monthly allowance`,
        );
      }

      const usedAfter = Number(row.credits_used);
      const allowance = Number(row.allowance);
      // How much of *this* charge landed beyond the allowance.
      const overageCredits =
        Math.max(0, usedAfter - allowance) - Math.max(0, usedAfter - credits - allowance);

      await tx.insert(creditLedger).values({
        accountId: input.accountId,
        period,
        entryType: 'generation',
        credits,
        overageCredits,
        license: input.license,
        durationSec: Math.ceil(input.durationSec),
        referenceId: input.referenceId,
        apiKeyId: input.apiKeyId,
        usedAfter,
      });
      return { credits, overageCredits };
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ApiError(409, 'already_charged', 'This generation was already charged');
    }
    throw err;
  }
}

// Gives back the credits of a generation that failed or was canceled.
// The refund goes to the period the charge was made in, and can happen once.
export async function refundGeneration(db: DB | Tx, accountId: string, referenceId: string) {
  try {
    return await db.transaction(async (tx) => {
      const [charge] = await tx
        .select()
        .from(creditLedger)
        .where(
          and(
            eq(creditLedger.accountId, accountId),
            eq(creditLedger.entryType, 'generation'),
            eq(creditLedger.referenceId, referenceId),
          ),
        );
      if (!charge) return { credits: 0 }; // test mode or never charged: nothing to refund

      // Lock the usage row first, then check for an earlier refund. Two
      // refunds racing for the same job queue up on this lock, and the second
      // one sees the first one's refund and stops. (Checking after the
      // UPDATE would subtract twice before the unique index could object.)
      await tx.execute(
        sql`SELECT 1 FROM usage_periods WHERE account_id = ${accountId} AND period = ${charge.period} FOR UPDATE`,
      );
      const [already] = await tx
        .select({ id: creditLedger.id })
        .from(creditLedger)
        .where(
          and(
            eq(creditLedger.accountId, accountId),
            eq(creditLedger.entryType, 'refund'),
            eq(creditLedger.referenceId, referenceId),
          ),
        );
      if (already) return { credits: 0 }; // already refunded: refunding again is a no-op

      const [row] = await tx
        .update(usagePeriods)
        .set({
          creditsUsed: sql`${usagePeriods.creditsUsed} - ${charge.credits}`,
          overageCredits: sql`${usagePeriods.overageCredits} - ${charge.overageCredits}`,
        })
        .where(and(eq(usagePeriods.accountId, accountId), eq(usagePeriods.period, charge.period)))
        .returning({ creditsUsed: usagePeriods.creditsUsed });

      await tx.insert(creditLedger).values({
        accountId,
        period: charge.period,
        entryType: 'refund',
        credits: -charge.credits,
        overageCredits: -charge.overageCredits,
        license: charge.license,
        durationSec: charge.durationSec,
        referenceId,
        apiKeyId: charge.apiKeyId,
        usedAfter: row!.creditsUsed,
      });
      return { credits: charge.credits };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { credits: 0 }; // already refunded: refunding again is a no-op
    throw err;
  }
}

export async function getUsage(db: DB, accountId: string, now = new Date()) {
  const plan = await getAccountPlan(db, accountId);
  const period = periodOf(now);
  const [row] = await db
    .select()
    .from(usagePeriods)
    .where(and(eq(usagePeriods.accountId, accountId), eq(usagePeriods.period, period)));
  const used = row?.creditsUsed ?? 0;

  const byDay = await db
    .select({
      date: sql<string>`to_char(${creditLedger.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`,
      credits: sql<number>`sum(${creditLedger.credits})::int`,
    })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), eq(creditLedger.period, period)))
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  const byKey = await db
    .select({ keyId: creditLedger.apiKeyId, credits: sql<number>`sum(${creditLedger.credits})::int` })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), eq(creditLedger.period, period)))
    .groupBy(creditLedger.apiKeyId);

  const { start, end } = periodBounds(period);
  return {
    plan,
    period: { id: period, start: start.toISOString(), resetsAt: end.toISOString() },
    credits: {
      allowance: plan.monthlyCredits,
      used,
      remaining: Math.max(0, plan.monthlyCredits - used),
      overage: row?.overageCredits ?? 0,
    },
    byDay,
    byKey,
  };
}

// Newest first. Pass the last id you received as `before` to get the next page.
export function listLedger(db: DB, accountId: string, opts: { limit: number; before?: number }) {
  return db
    .select()
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), opts.before ? lt(creditLedger.id, opts.before) : undefined))
    .orderBy(desc(creditLedger.id))
    .limit(opts.limit);
}

function isUniqueViolation(err: unknown): boolean {
  // Drizzle wraps driver errors, so the Postgres code may be on err.cause.
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}
