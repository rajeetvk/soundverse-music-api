import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { DB } from '../db/client.js';
import { accounts } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { hashPassword, verifyPassword } from './password.js';

export const credentials = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
});

// Used when the email doesn't exist, so a failed login takes the same time
// either way and doesn't reveal which emails have accounts.
const DUMMY_HASH = await hashPassword('not-a-real-password');

// Returns the account if the email and password match, otherwise 401.
// Shared by API login and dashboard login.
export async function checkCredentials(db: DB, email: string, password: string) {
  const [account] = await db.select().from(accounts).where(eq(accounts.email, email));
  const ok = await verifyPassword(password, account?.passwordHash ?? DUMMY_HASH);
  if (!account || !ok) throw new ApiError(401, 'invalid_credentials', 'Email or password is incorrect');
  return account;
}
