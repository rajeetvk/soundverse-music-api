import type { FastifyRequest } from 'fastify';
import type { DB, Tx } from '../db/client.js';
import { auditEvents } from '../db/schema.js';

export type AuditAction =
  | 'account.created'
  | 'account.email_verified'
  | 'account.login'
  | 'account.plan_changed'
  | 'dashboard.login'
  | 'api_key.created'
  | 'api_key.rotated'
  | 'api_key.revoked'
  | 'webhook_endpoint.created'
  | 'webhook_endpoint.deleted';

export interface AuditActor {
  actorType: 'api_key' | 'password' | 'admin' | 'email_link';
  actorKeyId?: string | null;
  ip?: string;
  requestId?: string;
}

// The actor for a request made with an API key.
export function keyActor(request: FastifyRequest): AuditActor {
  return { actorType: 'api_key', actorKeyId: request.auth.keyId, ip: request.ip, requestId: request.id };
}

// For requests with no API key: sign-up, login, email links, the admin token.
export function requestActor(request: FastifyRequest, actorType: AuditActor['actorType']): AuditActor {
  return { actorType, ip: request.ip, requestId: request.id };
}

// Writes one audit entry. Pass the same transaction as the change itself, so
// the change and its audit entry are saved together or not at all.
export async function recordAudit(
  db: DB | Tx,
  entry: { accountId: string; action: AuditAction; targetId?: string; details?: Record<string, unknown> },
  actor: AuditActor,
) {
  await db.insert(auditEvents).values({
    accountId: entry.accountId,
    action: entry.action,
    targetId: entry.targetId ?? null,
    details: entry.details ?? {},
    actorType: actor.actorType,
    actorKeyId: actor.actorKeyId ?? null,
    ip: actor.ip ?? null,
    requestId: actor.requestId ?? null,
  });
}
