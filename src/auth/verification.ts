import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { accounts, emailVerificationTokens } from '../db/schema.js';

export const VERIFICATION_TTL_HOURS = 24;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

// Makes a one-time link token. Only its hash is stored.
export async function createVerificationToken(db: DB | Tx, accountId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.insert(emailVerificationTokens).values({
    tokenHash: hashToken(token),
    accountId,
    expiresAt: new Date(Date.now() + VERIFICATION_TTL_HOURS * 3600_000),
  });
  return token;
}

// Uses up a token and marks the account verified. Returns the account id, or
// null if the token is unknown, expired or already used. The UPDATE ... WHERE
// used_at IS NULL means a token works once, even if clicked twice at once.
export async function consumeVerificationToken(tx: Tx, token: string): Promise<{ accountId: string; email: string } | null> {
  const [used] = await tx
    .update(emailVerificationTokens)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(emailVerificationTokens.tokenHash, hashToken(token)),
        isNull(emailVerificationTokens.usedAt),
        gt(emailVerificationTokens.expiresAt, sql`now()`),
      ),
    )
    .returning({ accountId: emailVerificationTokens.accountId });
  if (!used) return null;
  const [account] = await tx
    .update(accounts)
    .set({ emailVerifiedAt: sql`coalesce(${accounts.emailVerifiedAt}, now())` })
    .where(eq(accounts.id, used.accountId))
    .returning({ id: accounts.id, email: accounts.email });
  return { accountId: account!.id, email: account!.email };
}
