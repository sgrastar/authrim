import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupStepContext, TenantBackupStepResult } from './operation-executor';
import type { TenantBackupExecutionInventory } from './execution-inventory';

export interface StoredPublication {
  attempt_id: string;
  inventory_digest: string;
  published_at: number;
  expires_at: number;
}

function fail(): never {
  throw new Error('backup_artifact_publication_failed');
}

export async function runTenantBackupArtifactPublicationStep(
  context: TenantBackupStepContext,
  input: {
    database: Pick<DatabaseAdapter, 'queryOne'>;
    inventory: TenantBackupExecutionInventory;
    now: () => number;
    assertPublishable: (inventoryDigest: string) => Promise<void>;
  }
): Promise<TenantBackupStepResult> {
  const { operation, lease, signal } = context;
  if (
    operation.kind !== 'export' ||
    operation.state !== 'running' ||
    operation.phase !== 'publish_artifact' ||
    operation.id !== lease.operationId ||
    operation.tenant_id !== lease.tenantId
  )
    fail();
  let cursor: { version: number; attemptId: string; nextPart: number; verifiedBytes: number };
  try {
    cursor = JSON.parse(operation.cursor_json ?? 'null') as typeof cursor;
  } catch {
    return fail();
  }
  if (
    !cursor ||
    Object.keys(cursor).sort().join(',') !== 'attemptId,nextPart,verifiedBytes,version' ||
    cursor.version !== 2 ||
    typeof cursor.attemptId !== 'string' ||
    !cursor.attemptId ||
    !Number.isSafeInteger(cursor.nextPart) ||
    cursor.nextPart < 1 ||
    !Number.isSafeInteger(cursor.verifiedBytes) ||
    cursor.verifiedBytes < 1
  )
    fail();
  const head = await input.inventory.headForLease(lease);
  if (head.state !== 'sealed') fail();
  signal.throwIfAborted();
  await input.assertPublishable(head.chain_digest);
  const now = input.now();
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + 604800000)) fail();
  const publication: StoredPublication = {
    attempt_id: cursor.attemptId,
    inventory_digest: head.chain_digest,
    published_at: now,
    expires_at: now + 604800000,
  };
  await input.database.queryOne(
    `UPDATE tenant_backup_operations
     SET published_attempt_id=?,publication_expires_at=?,publication_json=?
     WHERE id=? AND tenant_id=? AND state='running' AND kind='export'
       AND phase='publish_artifact' AND cursor_json=?
       AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
       AND publication_json IS NULL
       AND EXISTS (
         SELECT 1 FROM tenant_backup_artifacts a
         WHERE a.artifact_kind='export_attempt' AND a.id=? AND a.operation_id=tenant_backup_operations.id
           AND a.tenant_id=tenant_backup_operations.tenant_id AND a.state='sealed'
           AND a.part_count=? AND a.byte_count=?
           AND (SELECT count(*) FROM tenant_backup_artifacts t WHERE t.artifact_kind='export_part' AND t.parent_artifact_id=a.id AND t.secondary_ordinal=1)=a.part_count
           AND CAST(COALESCE((SELECT sum(byte_count) FROM tenant_backup_artifacts t WHERE t.artifact_kind='export_part' AND t.parent_artifact_id=a.id),0) AS BIGINT)=a.byte_count
           AND (SELECT max(ordinal) FROM tenant_backup_artifacts t WHERE t.artifact_kind='export_part' AND t.parent_artifact_id=a.id)=a.part_count-1
       )
       AND EXISTS (
         SELECT 1 FROM tenant_backup_operation_datasets p
         WHERE p.entry_kind='execution_inventory_head' AND p.operation_id=tenant_backup_operations.id
           AND p.tenant_id=tenant_backup_operations.tenant_id AND p.state='sealed' AND p.digest_sha256=?
       )
     RETURNING id`,
    [
      cursor.attemptId,
      publication.expires_at,
      JSON.stringify(publication),
      lease.operationId,
      lease.tenantId,
      operation.cursor_json,
      lease.owner,
      lease.fencingToken,
      now,
      now,
      cursor.attemptId,
      cursor.nextPart,
      cursor.verifiedBytes,
      head.chain_digest,
    ]
  );
  await input.inventory.headForLease(lease);
  await input.assertPublishable(head.chain_digest);
  const savedRow = await input.database.queryOne<{
    publication_json: string | null;
    published_attempt_id: string | null;
    publication_expires_at: number | null;
  }>(
    `SELECT o.publication_json,o.published_attempt_id,o.publication_expires_at
     FROM tenant_backup_operations o
     JOIN tenant_backup_artifacts a
       ON a.artifact_kind='export_attempt' AND a.id=o.published_attempt_id AND a.tenant_id=o.tenant_id
     WHERE o.id=? AND o.tenant_id=? AND a.state='sealed' AND a.part_count=? AND a.byte_count=?
       AND o.state='running' AND o.phase='publish_artifact' AND o.cursor_json=?
       AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>?`,
    [
      lease.operationId,
      lease.tenantId,
      cursor.nextPart,
      cursor.verifiedBytes,
      operation.cursor_json,
      lease.owner,
      lease.fencingToken,
      input.now(),
    ]
  );
  if (!savedRow?.publication_json) fail();
  let saved: StoredPublication;
  try {
    saved = JSON.parse(savedRow.publication_json) as StoredPublication;
  } catch {
    return fail();
  }
  const checkNow = input.now();
  if (
    !saved ||
    saved.attempt_id !== cursor.attemptId ||
    savedRow.published_attempt_id !== cursor.attemptId ||
    savedRow.publication_expires_at !== saved.expires_at ||
    saved.inventory_digest !== head.chain_digest ||
    saved.expires_at !== saved.published_at + 604800000 ||
    saved.expires_at <= checkNow ||
    saved.published_at > checkNow
  )
    fail();
  signal.throwIfAborted();
  return {
    phase: 'export_complete',
    cursor: JSON.stringify({
      version: 1,
      attemptId: cursor.attemptId,
      expiresAt: saved.expires_at,
    }),
    disposition: 'ready',
  };
}
