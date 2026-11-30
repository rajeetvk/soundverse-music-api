import { eq } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { accounts, plans } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';

export type Plan = typeof plans.$inferSelect;

// The account's current plan. Read fresh on every request (one indexed
// join), so a plan change applies to the very next request.
export async function getAccountPlan(db: DB | Tx, accountId: string): Promise<Plan> {
  const [row] = await db
    .select({ plan: plans })
    .from(accounts)
    .innerJoin(plans, eq(plans.id, accounts.planId))
    .where(eq(accounts.id, accountId));
  if (!row) throw new Error(`account ${accountId} not found`);
  return row.plan;
}

// Live keys cost real money, so two things must be true before an account can
// get one: its plan includes live mode (Sandbox doesn't), and its email is
// verified (so a throwaway sign-up can't run up a bill under someone else's address).
export async function assertLiveModeAllowed(db: DB | Tx, accountId: string): Promise<void> {
  const [row] = await db
    .select({ liveModeAllowed: plans.liveModeAllowed, emailVerifiedAt: accounts.emailVerifiedAt })
    .from(accounts)
    .innerJoin(plans, eq(plans.id, accounts.planId))
    .where(eq(accounts.id, accountId));
  if (!row?.liveModeAllowed) {
    throw new ApiError(403, 'live_mode_not_in_plan', 'Your plan is test keys only. Upgrade to use live keys');
  }
  if (!row.emailVerifiedAt) {
    throw new ApiError(
      403,
      'email_not_verified',
      'Verify your email address before using live keys. POST /v1/auth/resend-verification sends a new link',
    );
  }
}
