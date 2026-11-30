import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { accounts, creditLedger } from '../src/db/schema.js';
import { debitCredits, refundCredits } from '../src/billing/credits.js';
import { bearer, createTestContext, uniqueEmail } from './helpers.js';

const ctx = await createTestContext();
const { app, database } = ctx;
const db = database.db;
afterAll(() => ctx.close());

async function signUp() {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/accounts',
    payload: { email: uniqueEmail(), password: 'correct-horse' },
  });
  const body = res.json();
  return { accountId: body.account.id as string, key: body.apiKey.key as string };
}

async function balanceOf(accountId: string) {
  const [row] = await db.select({ balance: accounts.creditBalance }).from(accounts).where(eq(accounts.id, accountId));
  return row!.balance;
}

async function ledgerSum(accountId: string) {
  const [row] = await db
    .select({ sum: sql<number>`coalesce(sum(${creditLedger.amount}), 0)::int` })
    .from(creditLedger)
    .where(eq(creditLedger.accountId, accountId));
  return row!.sum;
}

describe('credits', () => {
  it('grants the free plan credits on sign-up and records it in the ledger', async () => {
    const { accountId, key } = await signUp();

    const usage = await app.inject({ method: 'GET', url: '/v1/usage', headers: bearer(key) });
    expect(usage.statusCode).toBe(200);
    expect(usage.json().plan.id).toBe('free');
    expect(usage.json().credits.balance).toBe(100);

    const ledger = await app.inject({ method: 'GET', url: '/v1/usage/ledger', headers: bearer(key) });
    expect(ledger.json().data).toEqual([
      expect.objectContaining({ amount: 100, reason: 'plan_grant', referenceId: 'signup', balanceAfter: 100 }),
    ]);
    expect(await ledgerSum(accountId)).toBe(100);
  });

  it('debits and refunds, keeping balance equal to the ledger sum', async () => {
    const { accountId } = await signUp();

    expect(await debitCredits(db, accountId, 30, 'job-1')).toEqual({ balance: 70 });
    expect(await refundCredits(db, accountId, 30, 'job-1')).toEqual({ balance: 100 });
    expect(await balanceOf(accountId)).toBe(await ledgerSum(accountId));
  });

  it('rejects a debit larger than the balance with 402 and writes nothing', async () => {
    const { accountId } = await signUp();

    await expect(debitCredits(db, accountId, 101, 'too-big')).rejects.toMatchObject({
      statusCode: 402,
      code: 'insufficient_credits',
    });
    expect(await balanceOf(accountId)).toBe(100);
    expect(await ledgerSum(accountId)).toBe(100);
  });

  it('never charges the same job twice', async () => {
    const { accountId } = await signUp();
    await debitCredits(db, accountId, 10, 'job-dup');

    await expect(debitCredits(db, accountId, 10, 'job-dup')).rejects.toMatchObject({
      statusCode: 409,
      code: 'duplicate_ledger_entry',
    });
    expect(await balanceOf(accountId)).toBe(90);
  });

  it('cannot overspend when 20 debits arrive at the same moment', async () => {
    const { accountId } = await signUp(); // balance 100

    // 20 parallel debits of 10 credits each: only 10 can fit in 100.
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => debitCredits(db, accountId, 10, `parallel-${i}`)),
    );

    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(succeeded).toHaveLength(10);
    expect(failed).toHaveLength(10);
    for (const f of failed) {
      expect((f as PromiseRejectedResult).reason).toMatchObject({ code: 'insufficient_credits' });
    }
    expect(await balanceOf(accountId)).toBe(0);
    expect(await ledgerSum(accountId)).toBe(0);
  });

  it('the database refuses to edit or delete ledger entries', async () => {
    const { accountId } = await signUp();

    await expect(
      db.update(creditLedger).set({ amount: 1_000_000 }).where(eq(creditLedger.accountId, accountId)),
    ).rejects.toThrow();
    await expect(db.delete(creditLedger).where(eq(creditLedger.accountId, accountId))).rejects.toThrow();
    expect(await ledgerSum(accountId)).toBe(100);
  });

  it('the database refuses a negative balance even if code tries to set one', async () => {
    const { accountId } = await signUp();
    await expect(db.update(accounts).set({ creditBalance: -1 }).where(eq(accounts.id, accountId))).rejects.toThrow();
  });

  it('pages through the ledger newest first', async () => {
    const { accountId, key } = await signUp();
    for (let i = 0; i < 3; i++) await debitCredits(db, accountId, 1, `page-${i}`);

    const first = (await app.inject({ method: 'GET', url: '/v1/usage/ledger?limit=2', headers: bearer(key) })).json();
    expect(first.data.map((e: { referenceId: string }) => e.referenceId)).toEqual(['page-2', 'page-1']);

    const second = (
      await app.inject({ method: 'GET', url: `/v1/usage/ledger?limit=2&before=${first.nextBefore}`, headers: bearer(key) })
    ).json();
    expect(second.data.map((e: { referenceId: string }) => e.referenceId)).toEqual(['page-0', 'signup']);
  });

  it('requires the usage:read scope', async () => {
    const { key } = await signUp();
    const narrow = (
      await app.inject({
        method: 'POST',
        url: '/v1/keys',
        headers: bearer(key),
        payload: { name: 'gen only', scopes: ['generations:write'] },
      })
    ).json();

    const res = await app.inject({ method: 'GET', url: '/v1/usage', headers: bearer(narrow.key) });
    expect(res.statusCode).toBe(403);
  });
});
