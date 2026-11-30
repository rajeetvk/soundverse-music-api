import { and, desc, eq, isNull } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { apiKeys } from '../db/schema.js';
import { generateApiKey, type KeyMode } from './keygen.js';
import type { Scope } from './scopes.js';

// Saves a new key and returns it in plain text. This is the only time the
// full key exists outside the developer's hands.
export async function createApiKey(
  db: DB | Tx,
  input: { accountId: string; name: string; mode: KeyMode; scopes: readonly Scope[] },
) {
  const { key, prefix, hash } = generateApiKey(input.mode);
  const [row] = await db
    .insert(apiKeys)
    .values({
      accountId: input.accountId,
      name: input.name,
      mode: input.mode,
      prefix,
      keyHash: hash,
      scopes: [...input.scopes],
    })
    .returning();
  return { ...toPublicKey(row!), key };
}

export async function listApiKeys(db: DB, accountId: string) {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.accountId, accountId))
    .orderBy(desc(apiKeys.createdAt));
  return rows.map(toPublicKey);
}

// Returns false if the key doesn't exist, belongs to someone else, or is already revoked.
export async function revokeApiKey(db: DB, accountId: string, keyId: string): Promise<boolean> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.accountId, accountId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  return rows.length > 0;
}

// What we show about a key: everything except its hash.
function toPublicKey(row: typeof apiKeys.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    prefix: row.prefix,
    scopes: row.scopes as Scope[],
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}
