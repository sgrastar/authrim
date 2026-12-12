import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupStepContext } from './operation-executor';

type Database = Pick<DatabaseAdapter, 'queryOne'>;

export interface TenantBackupRestoreCleanupTarget {
  ordinal: number;
  targetId: string;
  resourceId: string;
  provisioningId: string;
  seedFingerprint: string;
  planDigest: string;
}

interface StoredCleanupReceipt {
  item_id: string;
  payload_digest: string;
  cleaned_at: number;
}

interface TargetRow {
  ordinal: number;
  item_id: string;
  payload_json: string;
  payload_digest: string;
  plan_digest: string;
}

const CAS_ATTEMPTS = 12;

function parseReceipts(raw: string | null | undefined): Record<string, StoredCleanupReceipt> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, StoredCleanupReceipt>)
      : {};
  } catch {
    return {};
  }
}

function decode(row: TargetRow): TenantBackupRestoreCleanupTarget {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    throw new Error('backup_restore_cleanup_inventory');
  }
  const targetId = parsed.targetId;
  const resourceId = parsed.resourceId;
  const provisioningId = parsed.provisioningId;
  if (
    !parsed ||
    Array.isArray(parsed) ||
    Object.keys(parsed).sort().join(',') !==
      'kind,provisioningId,resourceId,seedFingerprint,targetId,version' ||
    parsed.version !== 1 ||
    parsed.kind !== 'sqlite-restore-target' ||
    typeof targetId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(targetId) ||
    typeof resourceId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(resourceId) ||
    typeof provisioningId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(provisioningId) ||
    typeof parsed.seedFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(parsed.seedFingerprint) ||
    row.item_id !== `restore-target:${targetId}` ||
    !/^[a-f0-9]{64}$/.test(row.payload_digest) ||
    !/^[a-f0-9]{64}$/.test(row.plan_digest)
  )
    throw new Error('backup_restore_cleanup_inventory');
  return {
    ordinal: Number(row.ordinal),
    targetId,
    resourceId,
    provisioningId,
    seedFingerprint: parsed.seedFingerprint,
    planDigest: row.plan_digest,
  };
}

export async function cleanupTenantBackupRestoreTargetPage(input: {
  database: Database;
  context: TenantBackupStepContext;
  cleanup(target: Readonly<TenantBackupRestoreCleanupTarget>): Promise<{ done: boolean }>;
  now?: () => number;
}): Promise<{ done: boolean }> {
  const now = input.now ?? Date.now;
  const timestamp = now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0)
    throw new Error('backup_restore_cleanup_clock');
  input.context.signal.throwIfAborted();
  const params = [
    input.context.lease.operationId,
    input.context.lease.tenantId,
    input.context.lease.owner,
    input.context.lease.fencingToken,
    timestamp,
    timestamp,
  ];
  const op = await input.database.queryOne<{ cleanup_receipts_json: string }>(
    `SELECT cleanup_receipts_json FROM tenant_backup_operations
     WHERE id=? AND tenant_id=? AND state='cancelling'
       AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
    params
  );
  if (!op) throw new Error('backup_restore_cleanup_fenced');
  const receipts = parseReceipts(op.cleanup_receipts_json);

  let afterOrdinal = -1;
  let row: TargetRow | null = null;
  while (true) {
    const candidate = await input.database.queryOne<TargetRow>(
      `SELECT i.ordinal,i.dataset_id AS item_id,i.payload_json,
              i.secondary_digest_sha256 AS payload_digest,p.digest_sha256 AS plan_digest
       FROM tenant_backup_operation_datasets i
       JOIN tenant_backup_operation_datasets p
         ON p.entry_kind='restore_plan_head' AND p.operation_id=i.operation_id AND p.tenant_id=i.tenant_id
       JOIN tenant_backup_operations o ON o.id=p.operation_id AND o.tenant_id=p.tenant_id
       WHERE i.entry_kind='restore_plan_item' AND o.id=? AND o.tenant_id=? AND o.state='cancelling'
         AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
         AND i.dataset_id LIKE 'restore-target:%' AND i.ordinal>?
       ORDER BY i.ordinal LIMIT 1`,
      [...params, afterOrdinal]
    );
    if (!candidate) break;
    const ord = Number(candidate.ordinal);
    if (!Object.hasOwn(receipts, String(ord))) {
      row = { ...candidate, ordinal: ord };
      break;
    }
    afterOrdinal = ord;
  }

  if (!row) {
    const active = await input.database.queryOne(
      `SELECT id FROM tenant_backup_operations WHERE id=? AND tenant_id=? AND state='cancelling'
      AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
      params
    );
    if (!active) throw new Error('backup_restore_cleanup_fenced');
    return { done: true };
  }

  const target = Object.freeze(decode(row));
  const cleaned = await input.cleanup(target);
  input.context.signal.throwIfAborted();
  if (cleaned.done !== true) return { done: false };

  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const commitTs = now();
    if (!Number.isSafeInteger(commitTs) || commitTs < 0)
      throw new Error('backup_restore_cleanup_clock');
    const currentOp = await input.database.queryOne<{ cleanup_receipts_json: string }>(
      `SELECT o.cleanup_receipts_json FROM tenant_backup_operations o
       JOIN tenant_backup_operation_datasets i
         ON i.entry_kind='restore_plan_item' AND i.operation_id=o.id AND i.tenant_id=o.tenant_id
       WHERE o.id=? AND o.tenant_id=? AND o.state='cancelling'
         AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
         AND i.ordinal=? AND i.dataset_id=? AND i.secondary_digest_sha256=?`,
      [
        input.context.lease.operationId,
        input.context.lease.tenantId,
        input.context.lease.owner,
        input.context.lease.fencingToken,
        commitTs,
        commitTs,
        row.ordinal,
        row.item_id,
        row.payload_digest,
      ]
    );
    if (!currentOp) throw new Error('backup_restore_cleanup_fenced');
    const currentReceipts = parseReceipts(currentOp.cleanup_receipts_json);
    const key = String(row.ordinal);
    if (Object.hasOwn(currentReceipts, key)) {
      const existing = currentReceipts[key];
      if (existing.payload_digest !== row.payload_digest || existing.item_id !== row.item_id)
        throw new Error('backup_restore_cleanup_fenced');
      return { done: false };
    }
    const nextReceipts: Record<string, StoredCleanupReceipt> = {
      ...currentReceipts,
      [key]: {
        item_id: row.item_id,
        payload_digest: row.payload_digest,
        cleaned_at: commitTs,
      },
    };
    const updated = await input.database.queryOne<{ id: string }>(
      `UPDATE tenant_backup_operations SET cleanup_receipts_json=?
       WHERE id=? AND tenant_id=? AND state='cancelling'
         AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
         AND cleanup_receipts_json=?
       RETURNING id`,
      [
        JSON.stringify(nextReceipts),
        input.context.lease.operationId,
        input.context.lease.tenantId,
        input.context.lease.owner,
        input.context.lease.fencingToken,
        commitTs,
        commitTs,
        currentOp.cleanup_receipts_json,
      ]
    );
    if (updated) return { done: false };
  }
  throw new Error('backup_restore_cleanup_fenced');
}
