import { createHash } from 'node:crypto';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import { sanitizeEventDetails } from '@authrim/ar-lib-core/services/audit/utils';
import { DEFAULT_PII_CONFIG } from '@authrim/ar-lib-core/services/audit/types';
import { logIcebergCanonicalJson } from '@authrim/ar-lib-core/services/log-iceberg-record';
import type { PostgresQueryClient } from './postgres-transient-state';

const VALID_AUDIT_TENANT_ID = /^[a-z0-9][a-z0-9-]*$/u;
export const AWS_AUDIT_DRAIN_RECEIPT_KEY_PREFIX = 'authrim-audit-drain-receipt:';

export function awsAuditDrainReceiptKey(eventId: string): string {
  return `${AWS_AUDIT_DRAIN_RECEIPT_KEY_PREFIX}${eventId}`;
}

export function computeAwsAuditStagingInputDigest(input: {
  tenantId: string;
  id: string;
  createdAt: number;
  action: string;
  payload: Record<string, unknown>;
}): string {
  const canonicalPayload = logIcebergCanonicalJson(
    JSON.parse(JSON.stringify(input.payload)) as unknown
  );
  return createHash('sha256')
    .update(
      JSON.stringify([input.tenantId, input.id, input.createdAt, input.action, canonicalPayload])
    )
    .digest('hex');
}

export interface PostgresAuditRuntimePortsOptions {
  /**
   * When `true` (environments whose `stateDb` has `authrim_aws_transient_state`), checks for an
   * unexpired post-drain receipt before inserting into `authrim_aws_audit_events` so a late resend
   * of an already-drained event succeeds idempotently (or rejects conflicting content with
   * `aws_audit_event_conflict`) without re-staging or colliding after pseudonym rotation.
   */
  checkDrainedReceipt?: boolean;
  clock?: () => number;
}

/** Durable local delivery for the initial AWS profile; external fanout is unsupported. */
export function createPostgresAuditRuntimePorts(
  db: PostgresQueryClient,
  tenantIds: readonly string[] | '*',
  options: PostgresAuditRuntimePortsOptions = {}
): AuditRuntimePorts {
  if (
    tenantIds !== '*' &&
    (tenantIds.length === 0 || tenantIds.some((id) => !VALID_AUDIT_TENANT_ID.test(id)))
  ) {
    throw new Error('aws_audit_tenant_inventory_invalid');
  }
  const allowed = tenantIds === '*' ? null : new Set(tenantIds);
  const clock = options.clock ?? Date.now;
  return {
    async append(entry) {
      if (
        allowed !== null
          ? !allowed.has(entry.tenantId)
          : !VALID_AUDIT_TENANT_ID.test(entry.tenantId) || entry.tenantId.length > 63
      ) {
        throw new Error('aws_audit_tenant_unknown');
      }
      if (entry.requireDurableFanout) throw new Error('aws_audit_external_fanout_unsupported');
      if (entry.resource === 'session' && !/^sid_[0-9a-f]{64}$/u.test(entry.resourceId)) {
        throw new Error('aws_audit_session_reference_invalid');
      }
      if (
        !/^[A-Za-z0-9._:-]{1,200}$/u.test(entry.id) ||
        !Number.isSafeInteger(entry.createdAt) ||
        entry.createdAt < 0
      ) {
        throw new Error('aws_audit_event_invalid');
      }
      const metadata: unknown = JSON.parse(entry.metadata || '{}');
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw new Error('aws_audit_metadata_invalid');
      }
      const payloadObj: Record<string, unknown> = {
        ...entry,
        metadata: sanitizeEventDetails(metadata as Record<string, unknown>, DEFAULT_PII_CONFIG),
      };
      const payload = JSON.stringify(payloadObj);
      if (new TextEncoder().encode(payload).byteLength > 64 * 1024)
        throw new Error('aws_audit_event_too_large');
      if (options.checkDrainedReceipt) {
        const incomingDigest = computeAwsAuditStagingInputDigest({
          tenantId: entry.tenantId,
          id: entry.id,
          createdAt: entry.createdAt,
          action: entry.action,
          payload: payloadObj,
        });
        const receiptRes = await db.query<{ payload: unknown }>(
          `SELECT payload
             FROM authrim_aws_transient_state
            WHERE tenant_id = $1 AND kind = 'kv' AND id = $2 AND expires_at_ms > $3`,
          [entry.tenantId, awsAuditDrainReceiptKey(entry.id), clock()]
        );
        const receiptPayload = receiptRes.rows[0]?.payload;
        if (receiptPayload !== undefined) {
          const parsedReceipt =
            typeof receiptPayload === 'string'
              ? (JSON.parse(receiptPayload) as Record<string, unknown>)
              : receiptPayload && typeof receiptPayload === 'object'
                ? (receiptPayload as Record<string, unknown>)
                : {};
          if (parsedReceipt.inputDigest === incomingDigest) {
            return;
          }
          throw new Error('aws_audit_event_conflict');
        }
      }
      const result = await db.query<{ id: string }>(
        `INSERT INTO authrim_aws_audit_events AS current
           (tenant_id, id, created_at_ms, action, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (tenant_id, id) DO UPDATE SET id = EXCLUDED.id
           WHERE current.payload = EXCLUDED.payload
         RETURNING id`,
        [entry.tenantId, entry.id, entry.createdAt, entry.action, payload]
      );
      if (result.rows.length !== 1) throw new Error('aws_audit_event_conflict');
    },
  };
}
