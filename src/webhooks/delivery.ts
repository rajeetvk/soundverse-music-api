import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '../db/client.js';
import { generations, webhookDeliveries, webhookEndpoints, webhookEvents } from '../db/schema.js';
import { toPublicGeneration } from '../jobs/view.js';
import type { Storage } from '../storage/s3.js';
import { sendWebhook } from './send.js';
import { SIGNATURE_HEADER, signPayload } from './signature.js';
import type { UrlGuard } from './url-guard.js';
import { runLoops } from '../lib/loops.js';

// Seconds to wait after each failed attempt: 30s, 1m, 2m, 5m, 10m, 30m, 1h,
// 3h, 6h, 12h, 24h. That's 12 attempts over about two days. An endpoint that
// is down for 10 minutes (brief scenario 10) has had 5 failures by then
// (30+60+120+300 = 8.5 min) and gets the next try at ~18.5 min, which succeeds.
export const RETRY_SCHEDULE_SEC = [30, 60, 120, 300, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];

export interface DeliveryDeps {
  db: DB;
  storage: Storage;
  urlTtlSeconds: number;
  guard: UrlGuard;
  timeoutMs: number;
  retryScheduleSec?: number[];
  log?: (msg: string, extra?: object) => void;
}

type Delivery = typeof webhookDeliveries.$inferSelect;

// Same pattern as claimNextJob: take one due delivery (or one whose worker
// died mid-send and whose lease ran out), skipping rows other workers hold.
export async function claimNextDelivery(db: DB, leaseMs: number): Promise<Delivery | null> {
  const result = await db.execute<{ id: string }>(sql`
    UPDATE webhook_deliveries
    SET status = 'delivering',
        attempts = attempts + 1,
        lease_expires_at = now() + make_interval(secs => ${leaseMs / 1000})
    WHERE id = (
      SELECT id FROM webhook_deliveries
      WHERE (status = 'pending' AND next_attempt_at <= now())
         OR (status = 'delivering' AND lease_expires_at < now())
      ORDER BY next_attempt_at
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id
  `);
  const id = result.rows[0]?.id;
  if (!id) return null;
  const [row] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id));
  return row ?? null;
}

// Sends one delivery. Returns false if nothing was due.
export async function processNextDelivery(deps: DeliveryDeps): Promise<boolean> {
  const schedule = deps.retryScheduleSec ?? RETRY_SCHEDULE_SEC;
  const delivery = await claimNextDelivery(deps.db, deps.timeoutMs + 30_000);
  if (!delivery) return false;

  // Fenced like the job worker: our writes only land if this is still our attempt.
  const fence = and(
    eq(webhookDeliveries.id, delivery.id),
    eq(webhookDeliveries.status, 'delivering'),
    eq(webhookDeliveries.attempts, delivery.attempts),
  );

  const [row] = await deps.db
    .select({ endpoint: webhookEndpoints, event: webhookEvents, job: generations })
    .from(webhookDeliveries)
    .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookDeliveries.endpointId))
    .innerJoin(webhookEvents, eq(webhookEvents.id, webhookDeliveries.eventId))
    .innerJoin(generations, eq(generations.id, webhookEvents.generationId))
    .where(eq(webhookDeliveries.id, delivery.id));

  if (!row || row.endpoint.deletedAt) {
    await deps.db
      .update(webhookDeliveries)
      .set({ status: 'canceled', leaseExpiresAt: null, lastError: 'Endpoint was deleted' })
      .where(fence);
    return true;
  }

  // The body is built at send time so the audio URL inside is freshly signed
  // (a URL signed at event time would have expired before a late retry).
  // Everything else is stable: same event id, same job, which has finished
  // and no longer changes.
  const payload = JSON.stringify({
    id: row.event.id,
    object: 'event',
    type: row.event.type,
    created_at: row.event.createdAt.toISOString(),
    data: { object: await toPublicGeneration(row.job, deps.storage, deps.urlTtlSeconds) },
  });
  const result = await sendWebhook(
    deps.guard,
    row.endpoint.url,
    payload,
    {
      [SIGNATURE_HEADER]: signPayload(row.endpoint.secret, payload),
      'soundverse-event-id': row.event.id,
      'soundverse-event-type': row.event.type,
    },
    deps.timeoutMs,
  );

  if (result.ok) {
    await deps.db
      .update(webhookDeliveries)
      .set({ status: 'succeeded', deliveredAt: new Date(), leaseExpiresAt: null, lastStatusCode: result.statusCode, lastError: null })
      .where(fence);
    deps.log?.('webhook delivered', { delivery: delivery.id, event: row.event.id, attempt: delivery.attempts });
    return true;
  }

  const delaySec = schedule[delivery.attempts - 1];
  if (delaySec === undefined) {
    await deps.db
      .update(webhookDeliveries)
      .set({ status: 'failed', leaseExpiresAt: null, lastStatusCode: result.statusCode, lastError: result.error })
      .where(fence);
    deps.log?.('webhook gave up', { delivery: delivery.id, attempts: delivery.attempts, error: result.error });
  } else {
    await deps.db
      .update(webhookDeliveries)
      .set({
        status: 'pending',
        nextAttemptAt: new Date(Date.now() + delaySec * 1000),
        leaseExpiresAt: null,
        lastStatusCode: result.statusCode,
        lastError: result.error,
      })
      .where(fence);
    deps.log?.('webhook failed, will retry', { delivery: delivery.id, attempt: delivery.attempts, in_sec: delaySec, error: result.error });
  }
  return true;
}

export function startDeliveryWorker(deps: DeliveryDeps, opts: { concurrency: number; idleMs?: number }) {
  return runLoops(() => processNextDelivery(deps), { ...opts, log: deps.log, name: 'webhook' });
}
