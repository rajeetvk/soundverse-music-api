import { afterAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { creditLedger, usagePeriods } from '../src/db/schema.js';
import { chargeGeneration, getUsage, periodOf, refundGeneration, type ChargeInput } from '../src/billing/allowance.js';
import { creditsFor } from '../src/billing/pricing.js';
import { bearer, createTestContext, setPlan, signUp, TEST_ADMIN_TOKEN, verifyEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database } = ctx;
const db = database.db;
afterAll(() => ctx.close());

let jobCounter = 0;
const charge = (accountId: string, input: Partial<ChargeInput> = {}) =>
  chargeGeneration(db, {
    accountId,
    mode: 'live',
    license: 'royalty_free',
    durationSec: 30,
    referenceId: `job-${++jobCounter}-${Math.random()}`,
    ...input,
  });

async function accountOn(planId: string) {
  const acc = await signUp(app);
  await setPlan(database, acc.accountId, planId);
  await verifyEmail(database, acc.accountId);
  return acc;
}

// The reconciliation check: the usage row must equal the ledger, always.
async function expectLedgerMatchesUsage(accountId: string, period = periodOf(new Date())) {
  const [ledger] = await db
    .select({
      credits: sql<number>`coalesce(sum(${creditLedger.credits}), 0)::int`,
      overage: sql<number>`coalesce(sum(${creditLedger.overageCredits}), 0)::int`,
    })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, accountId), eq(creditLedger.period, period)));
  const [usage] = await db
    .select()
    .from(usagePeriods)
    .where(and(eq(usagePeriods.accountId, accountId), eq(usagePeriods.period, period)));
  expect(usage?.creditsUsed ?? 0).toBe(ledger!.credits);
  expect(usage?.overageCredits ?? 0).toBe(ledger!.overage);
}

describe('pricing', () => {
  it('charges license cost per started 60 seconds', () => {
    expect(creditsFor('royalty_free', 30)).toBe(1);
    expect(creditsFor('royalty_free', 60)).toBe(1);
    expect(creditsFor('royalty_free', 61)).toBe(2);
    expect(creditsFor('sync', 150)).toBe(18);
    expect(creditsFor('full_ownership', 60)).toBe(14);
  });
});

describe('plans', () => {
  it('puts new accounts on Sandbox with 0 allowance', async () => {
    const { key } = await signUp(app);
    const usage = (await app.inject({ method: 'GET', url: '/v1/usage', headers: bearer(key) })).json();
    expect(usage.plan.id).toBe('sandbox');
    expect(usage.credits).toEqual({ allowance: 0, used: 0, remaining: 0, overage: 0 });
  });

  it('Sandbox is test keys only: no live key from login or key creation', async () => {
    const { email, key } = await signUp(app);
    const login = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'correct-horse', mode: 'live' },
    });
    expect(login.statusCode).toBe(403);
    expect(login.json().error.code).toBe('live_mode_not_in_plan');

    const create = await app.inject({ method: 'POST', url: '/v1/keys', headers: bearer(key), payload: { name: 'x', mode: 'live' } });
    expect(create.statusCode).toBe(403);
  });

  it('can change an account plan through the admin endpoint, without a deploy', async () => {
    const { accountId, key } = await signUp(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/admin/accounts/${accountId}/plan`,
      headers: { 'x-admin-token': TEST_ADMIN_TOKEN },
      payload: { plan: 'growth' },
    });
    expect(res.statusCode).toBe(200);
    const usage = (await app.inject({ method: 'GET', url: '/v1/usage', headers: bearer(key) })).json();
    expect(usage.plan.id).toBe('growth');
  });

  it('rejects the admin endpoint without the right token', async () => {
    const { accountId } = await signUp(app);
    const res = await app.inject({
      method: 'PATCH',
      url: `/v1/admin/accounts/${accountId}/plan`,
      headers: { 'x-admin-token': 'wrong' },
      payload: { plan: 'growth' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('allowance', () => {
  it('test mode never consumes allowance', async () => {
    const { accountId } = await accountOn('starter');
    for (let i = 0; i < 5; i++) expect(await charge(accountId, { mode: 'test' })).toEqual({ credits: 0, overageCredits: 0 });
    const usage = await getUsage(db, accountId);
    expect(usage.credits.used).toBe(0);
  });

  it('Scenario 13: a Starter account requesting full_ownership is refused (403), live or test', async () => {
    const { accountId } = await accountOn('starter');
    for (const mode of ['live', 'test'] as const) {
      await expect(charge(accountId, { mode, license: 'full_ownership' })).rejects.toMatchObject({
        statusCode: 403,
        type: 'permission_error',
        code: 'license_not_in_plan',
      });
    }
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
  });

  it('Scenario 5: Starter with 5 credits left fires 10 royalty_free at once, exactly 5 succeed', async () => {
    const { accountId } = await accountOn('starter');
    await charge(accountId, { durationSec: 195 * 60 }); // 195 of 200 used

    const results = await Promise.allSettled(Array.from({ length: 10 }, () => charge(accountId)));

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(5);
    for (const r of rejected) expect(r.reason).toMatchObject({ statusCode: 402, code: 'allowance_exhausted' });
    expect((await getUsage(db, accountId)).credits).toMatchObject({ used: 200, remaining: 0, overage: 0 });
    await expectLedgerMatchesUsage(accountId);
  });

  it('cannot overspend when 20 requests race on a fresh Starter allowance', async () => {
    const { accountId } = await accountOn('starter');
    // 20 parallel sync generations of 120s cost 12 each: only 16 fit in 200 (16 x 12 = 192).
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => charge(accountId, { license: 'sync', durationSec: 120 })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(16);
    expect((await getUsage(db, accountId)).credits.used).toBe(192);
    await expectLedgerMatchesUsage(accountId);
  });

  it('Growth may go beyond its allowance, and the extra is recorded as overage', async () => {
    const { accountId } = await accountOn('growth');
    await charge(accountId, { durationSec: 1999 * 60 }); // 1999 of 2000
    const res = await charge(accountId, { license: 'sync', durationSec: 60 }); // 6 credits

    expect(res).toEqual({ credits: 6, overageCredits: 5 });
    expect((await getUsage(db, accountId)).credits).toMatchObject({ used: 2005, remaining: 0, overage: 5 });
    await expectLedgerMatchesUsage(accountId);
  });

  it('Scenario 12: Growth with 1,500 used is downgraded to Starter mid-month', async () => {
    const { accountId, key } = await accountOn('growth');
    await charge(accountId, { durationSec: 1500 * 60 });

    const downgrade = await app.inject({
      method: 'PATCH',
      url: `/v1/admin/accounts/${accountId}/plan`,
      headers: { 'x-admin-token': TEST_ADMIN_TOKEN },
      payload: { plan: 'starter' },
    });
    expect(downgrade.statusCode).toBe(200);

    // Usage is kept (no reset, no clawback); Starter's allowance applies at once.
    const usage = (await app.inject({ method: 'GET', url: '/v1/usage', headers: bearer(key) })).json();
    expect(usage.plan.id).toBe('starter');
    expect(usage.credits).toEqual({ allowance: 200, used: 1500, remaining: 0, overage: 0 });

    // Starter hard-stops: no more live generations this month...
    await expect(charge(accountId)).rejects.toMatchObject({ statusCode: 402, code: 'allowance_exhausted' });
    // ...full_ownership is no longer in the plan at all...
    await expect(charge(accountId, { license: 'full_ownership' })).rejects.toMatchObject({ statusCode: 403 });
    // ...and test mode keeps working.
    await expect(charge(accountId, { mode: 'test' })).resolves.toEqual({ credits: 0, overageCredits: 0 });
    // Next month starts fresh at Starter's 200.
    const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
    await expect(charge(accountId, { now: nextMonth })).resolves.toMatchObject({ credits: 1 });
  });

  it('resets monthly with no rollover', async () => {
    const { accountId } = await accountOn('starter');
    const nov = new Date('2030-11-15T00:00:00Z');
    const dec = new Date('2030-12-01T00:00:00Z');
    await charge(accountId, { durationSec: 50 * 60, now: nov }); // 50 used in Nov, 150 unused

    expect((await getUsage(db, accountId, nov)).credits).toMatchObject({ used: 50, remaining: 150 });
    // December: back to 200, not 350.
    expect((await getUsage(db, accountId, dec)).credits).toMatchObject({ used: 0, remaining: 200 });
  });

  it('never charges the same job twice', async () => {
    const { accountId } = await accountOn('starter');
    await charge(accountId, { referenceId: 'job-once' });
    await expect(charge(accountId, { referenceId: 'job-once' })).rejects.toMatchObject({ statusCode: 409 });
    expect((await getUsage(db, accountId)).credits.used).toBe(1);
  });

  it('refunds once, to the period of the charge', async () => {
    const { accountId } = await accountOn('starter');
    await charge(accountId, { referenceId: 'job-refund', license: 'sync' }); // 6
    expect(await refundGeneration(db, accountId, 'job-refund')).toEqual({ credits: 6 });
    expect(await refundGeneration(db, accountId, 'job-refund')).toEqual({ credits: 0 }); // second is a no-op
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
    await expectLedgerMatchesUsage(accountId);
  });

  it('refunds exactly once even when two refunds race', async () => {
    const { accountId } = await accountOn('starter');
    await charge(accountId, { referenceId: 'job-race', license: 'sync' });
    const results = await Promise.all([1, 2, 3].map(() => refundGeneration(db, accountId, 'job-race')));
    expect(results.map((r) => r.credits).sort()).toEqual([0, 0, 6]);
    expect((await getUsage(db, accountId)).credits.used).toBe(0);
    await expectLedgerMatchesUsage(accountId);
  });
});

describe('ledger', () => {
  it('records each charge with license, key and usage after, newest first', async () => {
    const { accountId, key } = await accountOn('starter');
    const keyId = (await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(key) })).json().key.id;
    for (let i = 0; i < 3; i++) await charge(accountId, { referenceId: `page-${i}`, apiKeyId: keyId });

    const first = (await app.inject({ method: 'GET', url: '/v1/usage/ledger?limit=2', headers: bearer(key) })).json();
    expect(first.data.map((e: { reference_id: string }) => e.reference_id)).toEqual(['page-2', 'page-1']);
    expect(first.data[0]).toMatchObject({ type: 'generation', credits: 1, license: 'royalty_free', api_key_id: keyId, used_after: 3 });

    const second = (
      await app.inject({ method: 'GET', url: `/v1/usage/ledger?limit=2&before=${first.next_before}`, headers: bearer(key) })
    ).json();
    expect(second.data.map((e: { reference_id: string }) => e.reference_id)).toEqual(['page-0']);

    const usage = (await app.inject({ method: 'GET', url: '/v1/usage', headers: bearer(key) })).json();
    expect(usage.by_key).toEqual([{ key_id: keyId, credits: 3 }]);
  });

  it('the database refuses to edit or delete ledger entries', async () => {
    const { accountId } = await accountOn('starter');
    await charge(accountId);
    // Check it's the trigger that refuses, not some other error.
    const blocked = { cause: { message: expect.stringMatching(/credit_ledger is append-only/) } };
    await expect(db.update(creditLedger).set({ credits: 1000 }).where(eq(creditLedger.accountId, accountId))).rejects.toMatchObject(blocked);
    await expect(db.delete(creditLedger).where(eq(creditLedger.accountId, accountId))).rejects.toMatchObject(blocked);
    await expectLedgerMatchesUsage(accountId);
  });
});
