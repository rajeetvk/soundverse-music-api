import { randomBytes } from 'node:crypto';
import { and, arrayContains, eq, isNull } from 'drizzle-orm';
import type { DB, Tx } from '../db/client.js';
import { webhookDeliveries, webhookEndpoints, webhookEvents } from '../db/schema.js';

export const EVENT_TYPES = ['generation.succeeded', 'generation.failed', 'generation.canceled'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

// Records that a job finished, and queues one delivery per endpoint that
// wants this event.
//
// Always called INSIDE the transaction that changes the job's status (the
// "transactional outbox" pattern). So either the job is marked succeeded AND
// its webhook is queued, or neither happens. There is no moment where a crash
// could leave a finished job whose webhook was never queued.
export async function recordGenerationEvent(
  tx: DB | Tx,
  job: { id: string; accountId: string; mode: 'test' | 'live' },
  type: EventType,
): Promise<string> {
  const eventId = `evt_${randomBytes(12).toString('hex')}`;
  await tx.insert(webhookEvents).values({ id: eventId, accountId: job.accountId, type, generationId: job.id });

  const endpoints = await tx
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.accountId, job.accountId),
        // test jobs go to test endpoints, live jobs to live endpoints
        eq(webhookEndpoints.mode, job.mode),
        isNull(webhookEndpoints.deletedAt),
        arrayContains(webhookEndpoints.events, [type]),
      ),
    );
  if (endpoints.length > 0) {
    await tx.insert(webhookDeliveries).values(
      endpoints.map((e) => ({
        id: `whd_${randomBytes(12).toString('hex')}`,
        eventId,
        endpointId: e.id,
        status: 'pending' as const,
      })),
    );
  }
  return eventId;
}
