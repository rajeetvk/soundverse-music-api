import { eq } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { accounts, plans } from '../db/schema.js';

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
