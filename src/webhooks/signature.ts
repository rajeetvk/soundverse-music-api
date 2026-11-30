import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// How deliveries are signed, and how a receiver checks them.
//
// Every delivery carries this header:
//   Soundverse-Signature: t=1764489600,v1=5257a869e7...
// where v1 = hex(HMAC-SHA256(secret, `${t}.${rawBody}`)).
//
// Why the timestamp is inside the signature: without it, anyone who captured
// one delivery (from a log, a proxy, a shared screenshot) could re-send it
// forever and it would still verify. With it, the receiver rejects anything
// signed more than 5 minutes ago, and the attacker can't change t without the
// secret. Each retry is signed again with a fresh t, so a real retry an hour
// later still verifies.
//
// The timestamp check stops old replays. A fast replay (within 5 minutes) is
// stopped by the receiver remembering event ids it has processed: the event
// id in the body is the same on every retry of the same event.

export const SIGNATURE_HEADER = 'soundverse-signature';
export const DEFAULT_TOLERANCE_SEC = 300;

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

function hmac(secret: string, timestamp: number, payload: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
}

export function signPayload(secret: string, payload: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${hmac(secret, timestamp, payload)}`;
}

export class WebhookVerificationError extends Error {}

// For receivers (see examples/webhook-receiver.ts). `payload` must be the raw
// request body exactly as received: re-serializing parsed JSON can change
// spacing or key order and break the signature.
export function verifySignature(opts: {
  payload: string;
  header: string | undefined;
  secret: string;
  toleranceSec?: number;
  now?: number; // unix seconds, for tests
}): void {
  if (!opts.header) throw new WebhookVerificationError('Missing signature header');
  const parts = new Map<string, string[]>();
  for (const item of opts.header.split(',')) {
    const [k, v] = item.split('=', 2);
    if (k && v) parts.set(k.trim(), [...(parts.get(k.trim()) ?? []), v.trim()]);
  }
  const t = Number(parts.get('t')?.[0]);
  const signatures = parts.get('v1') ?? [];
  if (!Number.isInteger(t) || signatures.length === 0) {
    throw new WebhookVerificationError('Malformed signature header');
  }

  const expected = Buffer.from(hmac(opts.secret, t, opts.payload), 'hex');
  // timingSafeEqual: comparing byte by byte with === would leak, through
  // response timing, how many leading bytes of a guess were right.
  const ok = signatures.some((s) => {
    const given = Buffer.from(s, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) throw new WebhookVerificationError('Signature does not match');

  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const tolerance = opts.toleranceSec ?? DEFAULT_TOLERANCE_SEC;
  if (Math.abs(now - t) > tolerance) {
    throw new WebhookVerificationError(`Timestamp is outside the ${tolerance}s tolerance (possible replay)`);
  }
}
