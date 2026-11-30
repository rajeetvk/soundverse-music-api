import { createHash, randomBytes } from 'node:crypto';

export type KeyMode = 'test' | 'live';

// A key looks like sk_test_6Gx3...(43 chars). The mode is in the key itself so
// both the developer and our server can tell test from live at a glance.
export function generateApiKey(mode: KeyMode) {
  const secret = randomBytes(32).toString('base64url'); // 256 bits of randomness
  const key = `sk_${mode}_${secret}`;
  return { key, prefix: key.slice(0, 12), hash: hashApiKey(key) };
}

// Plain SHA-256 is enough here (unlike passwords): the key is 256 random bits,
// so it can't be guessed, and a fast hash lets us look it up on every request.
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}
