import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg/schema';
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';

/** Business completion evidence has a lifetime separate from the display log.
 * The keyed digest binds the full event without copying its metadata/body.
 * `created_at` is cast because PostgreSQL types a bare `INSERT ... SELECT ?` as text. */
export function adminAuditReceiptStatement(
  record: LogArchiveRecord,
  tenantId: string,
  guard?: { where: string; params: readonly unknown[] }
): PreparedStatement {
  if (
    record.source_dataset !== 'admin.admin_audit_log' ||
    !tenantId ||
    !/^[a-f0-9]{64}$/.test(record.payload_hmac)
  )
    throw new Error('admin_audit_receipt_invalid');
  return {
    sql: `INSERT INTO admin_audit_log(id,tenant_id,event_kind,action,result,receipt_hmac,created_at) SELECT ?,?,'receipt','audit.receipt','recorded',?,CAST(? AS BIGINT) WHERE ${guard ? `(${guard.where})` : '1=1'} ON CONFLICT(id) DO UPDATE SET receipt_hmac=CASE WHEN admin_audit_log.event_kind='receipt' AND admin_audit_log.tenant_id=excluded.tenant_id AND admin_audit_log.receipt_hmac=excluded.receipt_hmac AND admin_audit_log.created_at=excluded.created_at THEN admin_audit_log.receipt_hmac ELSE 'conflict' END`,
    params: [
      record.event_id,
      tenantId,
      record.payload_hmac,
      record.event_at,
      ...(guard?.params ?? []),
    ],
  };
}
export async function confirmAdminAuditReceipt(
  adapter: DatabaseAdapter,
  record: LogArchiveRecord,
  tenantId: string
): Promise<void> {
  const receipt = await adapter.queryOne<{
    tenant_id: string;
    receipt_hmac: string | null;
    created_at: number | string;
  }>(
    "SELECT tenant_id,receipt_hmac,created_at FROM admin_audit_log WHERE id=? AND event_kind='receipt'",
    [record.event_id],
    { consistencyClass: 'primary_required' }
  );
  if (
    !receipt ||
    receipt.tenant_id !== tenantId ||
    receipt.receipt_hmac !== record.payload_hmac ||
    Number(receipt.created_at) !== record.event_at
  )
    throw new Error('admin_audit_receipt_conflict');
}
