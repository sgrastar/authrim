import type { DatabaseAdapter } from '../../db/adapter';
import { resolveSqliteSnapshotBoundaryBackend } from './snapshot-boundary-table';

interface RetiredGenerationIdentity {
  id: string;
  tenant_key: string;
  bucket_binding: string;
  object_catalog_id: string;
  object_key: string;
  replacement_object_key: string | null;
  reason: string;
  key_registry_id: string | null;
  previous_key_version: number | null;
  replacement_key_version: number | null;
  record_count: number | null;
  accounting_applied: number;
  created_at: number;
}

interface RawRetiredGenerationRow {
  id: string;
  tenant_key: string;
  bucket_binding: string;
  object_catalog_id: string;
  object_key: string;
  replacement_object_key: string | null;
  reason: string;
  record_count: number | null;
  accounting_applied: number;
  metadata_json: string;
  created_at: number;
}

export type RetiredTenantBackupR2BucketBinding =
  | 'AUDIT_ARCHIVE'
  | 'DIAGNOSTIC_LOGS'
  | 'SENSITIVE_DETAILS'
  | 'EXPORT_ARTIFACTS'
  | 'IMPORT_ARTIFACTS';

export type RetiredTenantBackupR2Generation = RetiredGenerationIdentity;

type RetirementReason = 'catalog_delete';

interface RetirementIdentityInput {
  id: string;
  tenantKey: string;
  bucketBinding: RetiredTenantBackupR2BucketBinding;
  objectCatalogId: string;
  objectKey: string;
  replacementObjectKey: string | null;
  reason: RetirementReason;
  keyRegistryId: string | null;
  previousKeyVersion: number | null;
  replacementKeyVersion: number | null;
  recordCount: number | null;
  accountingApplied: 0 | 1;
  createdAt: number;
}

const RETIREMENT_MATCH = `artifact_kind = 'retired_generation'
  AND tenant_key = ? AND bucket_binding = ?
  AND record_key = ? AND object_key = ?
  AND (target_object_key = ? OR (target_object_key IS NULL AND ? IS NULL))
  AND sub_key = ?
  AND metadata_json = ?
  AND (part_count = ? OR (part_count IS NULL AND ? IS NULL))`;

function invalid(): never {
  throw new Error('tenant_backup_r2_generation_retention_invalid');
}

function encodeMetadata(input: {
  keyRegistryId: string | null;
  previousKeyVersion: number | null;
  replacementKeyVersion: number | null;
}): string {
  return JSON.stringify({
    key_registry_id: input.keyRegistryId,
    previous_key_version: input.previousKeyVersion,
    replacement_key_version: input.replacementKeyVersion,
  });
}

function decodeRetiredRow(row: RawRetiredGenerationRow): RetiredGenerationIdentity {
  let meta: {
    key_registry_id?: string | null;
    previous_key_version?: number | null;
    replacement_key_version?: number | null;
  } = {};
  try {
    meta = JSON.parse(row.metadata_json ?? '{}') as typeof meta;
  } catch {
    invalid();
  }
  return {
    id: row.id,
    tenant_key: row.tenant_key,
    bucket_binding: row.bucket_binding,
    object_catalog_id: row.object_catalog_id,
    object_key: row.object_key,
    replacement_object_key: row.replacement_object_key,
    reason: row.reason,
    key_registry_id: meta.key_registry_id ?? null,
    previous_key_version: meta.previous_key_version ?? null,
    replacement_key_version: meta.replacement_key_version ?? null,
    record_count: row.record_count !== null ? Number(row.record_count) : null,
    accounting_applied: Number(row.accounting_applied),
    created_at: Number(row.created_at),
  };
}

function matchParams(input: RetirementIdentityInput): unknown[] {
  return [
    input.tenantKey,
    input.bucketBinding,
    input.objectCatalogId,
    input.objectKey,
    input.replacementObjectKey,
    input.replacementObjectKey,
    input.reason,
    encodeMetadata(input),
    input.recordCount,
    input.recordCount,
  ];
}

function sameRetirement(row: RetiredGenerationIdentity, input: RetirementIdentityInput): boolean {
  return (
    row.tenant_key === input.tenantKey &&
    row.bucket_binding === input.bucketBinding &&
    row.object_catalog_id === input.objectCatalogId &&
    row.object_key === input.objectKey &&
    row.replacement_object_key === input.replacementObjectKey &&
    row.reason === input.reason &&
    row.key_registry_id === input.keyRegistryId &&
    row.previous_key_version === input.previousKeyVersion &&
    row.replacement_key_version === input.replacementKeyVersion &&
    row.record_count === input.recordCount
  );
}

function validateIdentity(input: RetirementIdentityInput): void {
  if (
    !input.id ||
    !input.tenantKey ||
    !input.objectCatalogId ||
    !input.objectKey ||
    input.objectKey === input.replacementObjectKey ||
    ![
      'AUDIT_ARCHIVE',
      'DIAGNOSTIC_LOGS',
      'SENSITIVE_DETAILS',
      'EXPORT_ARTIFACTS',
      'IMPORT_ARTIFACTS',
    ].includes(input.bucketBinding) ||
    !Number.isSafeInteger(input.createdAt) ||
    input.createdAt < 0
  )
    invalid();
}

async function readRetirement(
  adapter: Pick<DatabaseAdapter, 'queryOne'>,
  input: RetirementIdentityInput
): Promise<RetiredGenerationIdentity> {
  const raw = await adapter.queryOne<RawRetiredGenerationRow>(
    `SELECT id, tenant_key, bucket_binding, record_key AS object_catalog_id, object_key,
            target_object_key AS replacement_object_key, sub_key AS reason,
            part_count AS record_count, ordinal AS accounting_applied, metadata_json, created_at
       FROM tenant_backup_artifacts
      WHERE artifact_kind = 'retired_generation'
        AND bucket_binding = ? AND object_key = ? AND record_key = ?`,
    [input.bucketBinding, input.objectKey, input.objectCatalogId]
  );
  if (!raw) invalid();
  const saved = decodeRetiredRow(raw);
  if (!sameRetirement(saved, input)) invalid();
  return saved;
}

function insertRetirement(input: RetirementIdentityInput) {
  return {
    sql: `INSERT INTO tenant_backup_artifacts (
            id, tenant_id, tenant_key, artifact_kind, bucket_binding, record_key, object_key,
            target_object_key, sub_key, part_count, ordinal, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, 'retired_generation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO NOTHING`,
    params: [
      input.id,
      input.tenantKey,
      input.tenantKey,
      input.bucketBinding,
      input.objectCatalogId,
      input.objectKey,
      input.replacementObjectKey,
      input.reason,
      input.recordCount,
      input.accountingApplied,
      encodeMetadata(input),
      input.createdAt,
      input.createdAt,
    ],
  };
}

export async function retireDeletedLogObjectGeneration(
  adapter: DatabaseAdapter,
  input: {
    retirementId: string;
    tenantKey: string;
    objectCatalogId: string;
    objectKey: string;
    deletedAt: number;
    bucketBinding: RetiredTenantBackupR2BucketBinding;
  }
): Promise<void> {
  const retirement: RetirementIdentityInput = {
    id: input.retirementId,
    tenantKey: input.tenantKey,
    bucketBinding: input.bucketBinding,
    objectCatalogId: input.objectCatalogId,
    objectKey: input.objectKey,
    replacementObjectKey: null,
    reason: 'catalog_delete',
    keyRegistryId: null,
    previousKeyVersion: null,
    replacementKeyVersion: null,
    recordCount: null,
    accountingApplied: 1,
    createdAt: input.deletedAt,
  };
  validateIdentity(retirement);
  const match = matchParams(retirement);
  await adapter.batch([
    insertRetirement(retirement),
    {
      sql: `UPDATE log_object_catalog
               SET status = 'deleted', deleted_at = (
                 SELECT created_at FROM tenant_backup_artifacts
                  WHERE ${RETIREMENT_MATCH} LIMIT 1
               )
             WHERE id = ? AND tenant_key = ? AND object_key = ? AND status <> 'deleted'
               AND EXISTS (SELECT 1 FROM tenant_backup_artifacts
                 WHERE ${RETIREMENT_MATCH})`,
      params: [...match, input.objectCatalogId, input.tenantKey, input.objectKey, ...match],
    },
    {
      sql: `UPDATE log_chunk_record_index
               SET status = 'deleted'
             WHERE object_catalog_id = ? AND status <> 'deleted'
               AND EXISTS (SELECT 1 FROM tenant_backup_artifacts
                 WHERE ${RETIREMENT_MATCH})
               AND EXISTS (SELECT 1 FROM log_object_catalog
                 WHERE id = ? AND tenant_key = ? AND object_key = ? AND status = 'deleted'
                   AND deleted_at = (SELECT created_at
                     FROM tenant_backup_artifacts
                    WHERE ${RETIREMENT_MATCH} LIMIT 1))`,
      params: [
        input.objectCatalogId,
        ...match,
        input.objectCatalogId,
        input.tenantKey,
        input.objectKey,
        ...match,
      ],
    },
  ]);
  const saved = await readRetirement(adapter, retirement);
  const current = await adapter.queryOne<{ status: string; deleted_at: number | null }>(
    `SELECT status, deleted_at FROM log_object_catalog
      WHERE id = ? AND tenant_key = ? AND object_key = ?`,
    [input.objectCatalogId, input.tenantKey, input.objectKey]
  );
  if (!current || current.status !== 'deleted' || current.deleted_at !== saved.created_at)
    invalid();
}

export async function hasCapturingTenantBackupSnapshot(
  adapter: Pick<DatabaseAdapter, 'queryOne'>
): Promise<boolean> {
  const backend = await resolveSqliteSnapshotBoundaryBackend(adapter);
  if (backend.mode === 'consolidated') {
    return Boolean(
      await adapter.queryOne<{ id: string }>(
        `SELECT boundary_id AS id FROM "${backend.table}" WHERE boundary_kind = 'backup_snapshot' AND state = 'capturing' LIMIT 1`
      )
    );
  }
  return Boolean(
    await adapter.queryOne<{ id: string }>(
      `SELECT id FROM tenant_backup_snapshots WHERE state = 'capturing' LIMIT 1`
    )
  );
}

export async function listCapturingTenantBackupTenantKeys(
  adapter: Pick<DatabaseAdapter, 'query'> & Partial<Pick<DatabaseAdapter, 'queryOne' | 'getType'>>
): Promise<Set<string>> {
  const backend = adapter.queryOne
    ? await resolveSqliteSnapshotBoundaryBackend(adapter as Pick<DatabaseAdapter, 'queryOne'>)
    : ({ mode: 'legacy' } as const);
  if (backend.mode === 'consolidated') {
    const rows = await adapter.query<{ tenant_key: string }>(
      `SELECT DISTINCT tenant_key FROM "${backend.table}"
        WHERE boundary_kind = 'backup_snapshot' AND state = 'capturing' AND tenant_key IS NOT NULL`
    );
    return new Set(rows.map((row) => row.tenant_key));
  }
  const rows = await adapter.query<{ tenant_key: string }>(
    `SELECT DISTINCT tenant_key FROM tenant_backup_snapshots
      WHERE state = 'capturing' AND tenant_key IS NOT NULL`
  );
  return new Set(rows.map((row) => row.tenant_key));
}

export async function listRetiredTenantBackupR2Generations(
  adapter: Pick<DatabaseAdapter, 'query'>,
  limit: number
): Promise<RetiredTenantBackupR2Generation[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) invalid();
  const rows = await adapter.query<RawRetiredGenerationRow>(
    `SELECT id, tenant_key, bucket_binding, record_key AS object_catalog_id, object_key,
            target_object_key AS replacement_object_key, sub_key AS reason,
            part_count AS record_count, ordinal AS accounting_applied, metadata_json, created_at
       FROM tenant_backup_artifacts
      WHERE artifact_kind = 'retired_generation'
      ORDER BY created_at ASC, id ASC LIMIT ?`,
    [limit]
  );
  return rows.map(decodeRetiredRow);
}

export async function completeRetiredTenantBackupR2Generation(
  adapter: Pick<DatabaseAdapter, 'execute'>,
  input: { id: string; objectKey: string }
): Promise<void> {
  const result = await adapter.execute(
    `DELETE FROM tenant_backup_artifacts
      WHERE artifact_kind = 'retired_generation' AND id = ? AND object_key = ?`,
    [input.id, input.objectKey]
  );
  if (result.rowsAffected !== 1) invalid();
}
