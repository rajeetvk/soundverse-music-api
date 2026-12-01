import { and, desc, eq, isNull } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { apiKeys } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { generateApiKey, type KeyMode } from './keygen.js';
import type { Scope } from './scopes.js';

type KeyRow = typeof apiKeys.$inferSelect;

// Saves a new key and returns it in plain text. This is the only time the
// full key exists outside the developer's hands.
export async function createApiKey(
  db: DB | Tx,
  input: {
    accountId: string;
    name: string;
    mode: KeyMode;
    scopes: readonly Scope[];
    kind?: 'api' | 'dashboard';
    expiresAt?: Date;
  },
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
      kind: input.kind ?? 'api',
      expiresAt: input.expiresAt,
    })
    .returning();
  return { ...toPublicKey(row!), key: key as string | null };
}

export type CreatedKey = Awaited<ReturnType<typeof createApiKey>>;

// For saving a create/rotate response under an Idempotency-Key: everything
// but the secret.
export function withoutSecret<T extends { key: string | null }>(body: T): T {
  return { ...body, key: null };
}

export async function listApiKeys(db: DB, accountId: string) {
  const rows = await db
    .select()
    .from(apiKeys)
    // Dashboard sessions are not API keys a developer manages.
    .where(and(eq(apiKeys.accountId, accountId), eq(apiKeys.kind, 'api')))
    .orderBy(desc(apiKeys.createdAt));
  return rows.map(toPublicKey);
}

// Locks and returns one of this account's keys that still works, or 404.
// The lock makes two simultaneous rotations of the same key take turns.
export async function lockActiveKey(tx: Tx, accountId: string, keyId: string): Promise<KeyRow> {
  const [row] = await tx
    .select()
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.accountId, accountId),
        eq(apiKeys.kind, 'api'), // a dashboard session can't be rotated into an API key
        isNull(apiKeys.revokedAt),
      ),
    )
    .for('update');
  if (!row || (row.expiresAt && row.expiresAt <= new Date())) {
    throw new ApiError(404, 'not_found', 'API key not found');
  }
  return row;
}

// Rotation (scenario 3: "rotate without any failed requests"):
//   1. A new key is created with the same name, mode and scopes.
//   2. The old key keeps working for a grace period (default 24 h), then
//      stops on its own. The customer deploys the new key in that window,
//      and no request ever hits a key that has already stopped.
// Both happen in one transaction with the old key's row locked, so two
// rotations of the same key at once produce one new key, not two.
export async function rotateApiKey(tx: Tx, accountId: string, old: KeyRow, graceSeconds: number) {
  if (old.rotatedToId) {
    throw new ApiError(409, 'key_already_rotated', 'This key was already rotated. Rotate the new key instead');
  }
  const created = await createApiKey(tx, {
    accountId,
    name: old.name,
    mode: old.mode,
    scopes: old.scopes as Scope[],
  });
  const expiresAt = new Date(Date.now() + graceSeconds * 1000);
  const [updated] = await tx
    .update(apiKeys)
    .set({ expiresAt, rotatedToId: created.id })
    .where(eq(apiKeys.id, old.id))
    .returning();
  return { created, old: toPublicKey(updated!) };
}

// Returns false if the key doesn't exist, belongs to someone else, or is already revoked.
export async function revokeApiKey(db: DB | Tx, accountId: string, keyId: string): Promise<boolean> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.accountId, accountId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  return rows.length > 0;
}

// What we show about a key: everything except its hash.
export function toPublicKey(row: KeyRow) {
  return {
    id: row.id,
    object: 'api_key' as const,
    name: row.name,
    mode: row.mode,
    prefix: row.prefix,
    scopes: row.scopes as Scope[],
    created_at: row.createdAt.toISOString(),
    last_used_at: row.lastUsedAt?.toISOString() ?? null,
    revoked_at: row.revokedAt?.toISOString() ?? null,
    expires_at: row.expiresAt?.toISOString() ?? null,
    rotated_to: row.rotatedToId,
  };
}
