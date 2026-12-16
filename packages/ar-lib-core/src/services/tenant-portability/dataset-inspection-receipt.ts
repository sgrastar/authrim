import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupStepContext } from './operation-executor';
import type { TenantBundleManifest } from './bundle-manifest';
import { encodeTenantBundleManifest } from './bundle-manifest';
import {
  sqliteDatasetInspectionPolicyDescriptor,
  type SqliteDatasetInspectionPolicy,
} from './sqlite-dataset-inspector';
import { TenantBackupContainerInputStore } from './container-input-store';
import {
  DatabaseTenantBundleReferenceIndex,
  parseValidationSummaryDocument,
} from './validation-index';

function fail(): never {
  throw new Error('backup_dataset_inspection_receipt_invalid');
}
function inspectionRowId(sessionId: string, bundleId: string, datasetId: string): string {
  return `inspect:${sessionId}:${bundleId}:${datasetId}`;
}
async function hash(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function assertOpenValidationSessionUnderCursor(
  database: Pick<DatabaseAdapter, 'queryOne'>,
  input: {
    operationId: string;
    tenantId: string;
    sessionId: string;
    phase: string;
    operationCursorGuard: string;
    owner: string;
    fencingToken: number;
    timestamp: number;
  }
): Promise<string> {
  const op = await database.queryOne<{ validation_summary_json: string | null }>(
    `SELECT validation_summary_json FROM tenant_backup_operations
     WHERE id=? AND tenant_id=? AND kind='import' AND state='running' AND phase=?
       AND cursor_json=? AND lease_owner=? AND fencing_token=?
       AND lease_expires_at>? AND updated_at<=?`,
    [
      input.operationId,
      input.tenantId,
      input.phase,
      input.operationCursorGuard,
      input.owner,
      input.fencingToken,
      input.timestamp,
      input.timestamp,
    ]
  );
  if (!op?.validation_summary_json) fail();
  const summary = parseValidationSummaryDocument(op.validation_summary_json);
  const session = Object.hasOwn(summary.sessions, input.sessionId)
    ? summary.sessions[input.sessionId]
    : undefined;
  if (!session || session.state !== 'open' || session.fencing_token !== input.fencingToken) fail();
  return op.validation_summary_json;
}

export async function finalizeSqliteDatasetInspection(
  context: TenantBackupStepContext,
  input: {
    database: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>;
    manifest: TenantBundleManifest;
    policy: SqliteDatasetInspectionPolicy;
    now: () => number;
    assertPinnedInput: () => Promise<void>;
    operationCursorGuard: string;
  }
): Promise<{ manifestSha256: string; policySha256: string; recordCount: number }> {
  const { operation, lease, signal } = context;
  if (
    operation.kind !== 'import' ||
    operation.state !== 'running' ||
    operation.phase !== 'advance_validation_dataset' ||
    operation.id !== lease.operationId ||
    operation.tenant_id !== lease.tenantId ||
    input.manifest.source.tenantId !== lease.tenantId
  )
    fail();
  let cursor: {
    sessionId: string;
    bundleId: string;
    datasetId: string;
    rows: number;
    sourceCursor: string | null;
    version: number;
    /** Schema generation of the rows, kept by input validation (see validate-sqlite-input-step). */
    era?: 'legacy' | 'current';
  };
  try {
    cursor = JSON.parse(operation.cursor_json ?? 'null') as typeof cursor;
  } catch {
    return fail();
  }
  if (
    !cursor ||
    ![
      'bundleId,datasetId,rows,sessionId,sourceCursor,version',
      'bundleId,datasetId,era,rows,sessionId,sourceCursor,version',
    ].includes(Object.keys(cursor).sort().join(',')) ||
    (cursor.era !== undefined && cursor.era !== 'legacy' && cursor.era !== 'current') ||
    cursor.version !== 1 ||
    cursor.bundleId !== input.manifest.bundleId ||
    cursor.datasetId !== input.policy.dataset.id ||
    !Number.isSafeInteger(cursor.rows) ||
    cursor.rows < 0 ||
    typeof cursor.sessionId !== 'string' ||
    !cursor.sessionId ||
    (cursor.rows === 0) !== (cursor.sourceCursor === null)
  )
    fail();
  const dataset = input.manifest.datasets.find((item) => item.id === cursor.datasetId);
  if (
    !dataset ||
    !['database', 'kv', 'durable_object', 'object'].includes(dataset.store) ||
    dataset.disposition !== 'include' ||
    Object.keys(input.policy.dataset).some(
      (key) =>
        dataset[key as keyof typeof dataset] !== input.policy.dataset[key as keyof typeof dataset]
    )
  )
    fail();
  const manifestSha256 = await hash(encodeTenantBundleManifest(input.manifest, input.manifest));
  const policySha256 = await hash(
    new TextEncoder().encode(JSON.stringify(sqliteDatasetInspectionPolicyDescriptor(input.policy)))
  );
  signal.throwIfAborted();
  await input.assertPinnedInput();
  await DatabaseTenantBundleReferenceIndex.resume(
    input.database,
    cursor.sessionId,
    lease,
    input.now
  );
  const decoded = await new TenantBackupContainerInputStore(input.database, lease, input.now).load(
    cursor.bundleId
  );
  if (decoded.manifest_sha256 !== manifestSha256) fail();
  const timestamp = input.now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !input.operationCursorGuard) fail();
  const rawSummary = await assertOpenValidationSessionUnderCursor(input.database, {
    operationId: lease.operationId,
    tenantId: lease.tenantId,
    sessionId: cursor.sessionId,
    phase: 'advance_validation_dataset',
    operationCursorGuard: input.operationCursorGuard,
    owner: lease.owner,
    fencingToken: lease.fencingToken,
    timestamp,
  });
  await input.database.queryOne(
    `INSERT INTO tenant_backup_operation_datasets
      (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,dataset_id,
       digest_sha256,secondary_digest_sha256,ordinal,state,created_at)
    SELECT ?,?,?,'dataset_inspection',?,?,?,?,?,?,?,?
    WHERE EXISTS (
      SELECT 1 FROM tenant_backup_operations o
      WHERE o.id=? AND o.tenant_id=? AND o.kind='import' AND o.state='running'
        AND o.phase='advance_validation_dataset' AND o.cursor_json=?
        AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
        AND o.validation_summary_json=?
    ) AND (
      SELECT count(*) FROM tenant_backup_operation_datasets r
      WHERE r.entry_kind='validation_record' AND r.session_or_attempt_id=? AND r.tenant_id=?
        AND r.bundle_id=? AND r.dataset_id=? AND r.source_id IS NOT NULL
        AND r.source_id NOT LIKE '%:alias:%'
    )=?
    ON CONFLICT(id) DO NOTHING RETURNING dataset_id`,
    [
      inspectionRowId(cursor.sessionId, cursor.bundleId, cursor.datasetId),
      lease.tenantId,
      lease.operationId,
      cursor.sessionId,
      cursor.bundleId,
      cursor.datasetId,
      manifestSha256,
      policySha256,
      cursor.rows,
      cursor.era ?? null,
      timestamp,
      lease.operationId,
      lease.tenantId,
      input.operationCursorGuard,
      lease.owner,
      lease.fencingToken,
      timestamp,
      timestamp,
      rawSummary,
      cursor.sessionId,
      lease.tenantId,
      cursor.bundleId,
      cursor.datasetId,
      cursor.rows,
    ]
  );
  await assertOpenValidationSessionUnderCursor(input.database, {
    operationId: lease.operationId,
    tenantId: lease.tenantId,
    sessionId: cursor.sessionId,
    phase: 'advance_validation_dataset',
    operationCursorGuard: input.operationCursorGuard,
    owner: lease.owner,
    fencingToken: lease.fencingToken,
    timestamp: input.now(),
  });
  const saved = await input.database.queryOne<{
    manifest_sha256: string;
    policy_sha256: string;
    record_count: number;
    state: string | null;
  }>(
    `SELECT digest_sha256 AS manifest_sha256,secondary_digest_sha256 AS policy_sha256,
            ordinal AS record_count,state
     FROM tenant_backup_operation_datasets
     WHERE entry_kind='dataset_inspection' AND session_or_attempt_id=? AND tenant_id=?
       AND bundle_id=? AND dataset_id=?`,
    [cursor.sessionId, lease.tenantId, cursor.bundleId, cursor.datasetId]
  );
  if (
    !saved ||
    saved.manifest_sha256 !== manifestSha256 ||
    saved.policy_sha256 !== policySha256 ||
    Number(saved.record_count) !== cursor.rows ||
    // A receipt that already existed (DO NOTHING) must carry the era just determined.
    (saved.state ?? null) !== (cursor.era ?? null)
  )
    fail();
  await input.assertPinnedInput();
  signal.throwIfAborted();
  return { manifestSha256, policySha256, recordCount: cursor.rows };
}

/** Record consecutive authenticated datasets in one batch and one operation slice. */
export async function finalizeSqliteDatasetBatchInspections(
  context: TenantBackupStepContext,
  input: {
    database: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute' | 'batch'>;
    manifest: TenantBundleManifest;
    datasets: readonly {
      policy: SqliteDatasetInspectionPolicy;
      recordCount: number;
      era: 'legacy' | 'current' | null;
    }[];
    sessionId: string;
    now: () => number;
    assertPinnedInput: () => Promise<void>;
    operationCursorGuard: string;
  }
): Promise<void> {
  const { operation, lease, signal } = context;
  if (
    operation.kind !== 'import' ||
    operation.state !== 'running' ||
    operation.phase !== 'validate_input_modules' ||
    operation.id !== lease.operationId ||
    operation.tenant_id !== lease.tenantId ||
    input.manifest.source.tenantId !== lease.tenantId ||
    !input.datasets.length ||
    input.datasets.length > 256 ||
    !input.operationCursorGuard
  )
    fail();
  const manifestSha256 = await hash(encodeTenantBundleManifest(input.manifest, input.manifest));
  const entries = await Promise.all(
    input.datasets.map(async ({ policy, recordCount, era }) => {
      const dataset = input.manifest.datasets.find((item) => item.id === policy.dataset.id);
      if (
        !dataset ||
        dataset.disposition !== 'include' ||
        Object.keys(policy.dataset).some(
          (key) =>
            dataset[key as keyof typeof dataset] !== policy.dataset[key as keyof typeof dataset]
        )
      )
        fail();
      if (!Number.isSafeInteger(recordCount) || recordCount < 0 || recordCount > 500) fail();
      return {
        datasetId: dataset.id,
        recordCount,
        era,
        policySha256: await hash(
          new TextEncoder().encode(JSON.stringify(sqliteDatasetInspectionPolicyDescriptor(policy)))
        ),
      };
    })
  );
  if (new Set(entries.map(({ datasetId }) => datasetId)).size !== entries.length) fail();
  signal.throwIfAborted();
  await input.assertPinnedInput();
  await DatabaseTenantBundleReferenceIndex.resume(
    input.database,
    input.sessionId,
    lease,
    input.now
  );
  const decoded = await new TenantBackupContainerInputStore(input.database, lease, input.now).load(
    input.manifest.bundleId
  );
  if (decoded.manifest_sha256 !== manifestSha256) fail();
  const timestamp = input.now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) fail();
  const rawSummary = await assertOpenValidationSessionUnderCursor(input.database, {
    operationId: lease.operationId,
    tenantId: lease.tenantId,
    sessionId: input.sessionId,
    phase: 'validate_input_modules',
    operationCursorGuard: input.operationCursorGuard,
    owner: lease.owner,
    fencingToken: lease.fencingToken,
    timestamp,
  });
  const results = await input.database.batch(
    entries.map(({ datasetId, policySha256, recordCount, era }) => ({
      sql: `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,session_or_attempt_id,bundle_id,dataset_id,
         digest_sha256,secondary_digest_sha256,ordinal,state,created_at)
        SELECT ?,?,?,'dataset_inspection',?,?,?,?,?,?,?,?
        WHERE EXISTS (
          SELECT 1 FROM tenant_backup_operations o
          WHERE o.id=? AND o.tenant_id=? AND o.kind='import' AND o.state='running'
            AND o.phase='validate_input_modules' AND o.cursor_json=?
            AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
            AND o.validation_summary_json=?
        ) AND (
          SELECT count(*) FROM tenant_backup_operation_datasets r
          WHERE r.entry_kind='validation_record' AND r.session_or_attempt_id=? AND r.tenant_id=?
            AND r.bundle_id=? AND r.dataset_id=? AND r.source_id IS NOT NULL
            AND r.source_id NOT LIKE '%:alias:%'
        )=?
        ON CONFLICT(id) DO NOTHING`,
      params: [
        inspectionRowId(input.sessionId, input.manifest.bundleId, datasetId),
        lease.tenantId,
        lease.operationId,
        input.sessionId,
        input.manifest.bundleId,
        datasetId,
        manifestSha256,
        policySha256,
        recordCount,
        era,
        timestamp,
        lease.operationId,
        lease.tenantId,
        input.operationCursorGuard,
        lease.owner,
        lease.fencingToken,
        timestamp,
        timestamp,
        rawSummary,
        input.sessionId,
        lease.tenantId,
        input.manifest.bundleId,
        datasetId,
        recordCount,
      ],
    }))
  );
  if (results.length !== entries.length || results.some((result) => !result.success)) fail();
  await assertOpenValidationSessionUnderCursor(input.database, {
    operationId: lease.operationId,
    tenantId: lease.tenantId,
    sessionId: input.sessionId,
    phase: 'validate_input_modules',
    operationCursorGuard: input.operationCursorGuard,
    owner: lease.owner,
    fencingToken: lease.fencingToken,
    timestamp: input.now(),
  });
  const saved = await input.database.query<{
    dataset_id: string;
    policy_sha256: string;
    record_count: number;
    state: string | null;
  }>(
    `SELECT dataset_id,secondary_digest_sha256 AS policy_sha256,ordinal AS record_count,state
     FROM tenant_backup_operation_datasets
     WHERE entry_kind='dataset_inspection' AND session_or_attempt_id=? AND tenant_id=? AND bundle_id=?`,
    [input.sessionId, lease.tenantId, input.manifest.bundleId]
  );
  const byId = new Map(saved.map((row) => [row.dataset_id, row]));
  if (
    entries.some((entry) => {
      const row = byId.get(entry.datasetId);
      return (
        row?.policy_sha256 !== entry.policySha256 ||
        Number(row.record_count) !== entry.recordCount ||
        (row.state ?? null) !== entry.era
      );
    })
  )
    fail();
  await input.assertPinnedInput();
  signal.throwIfAborted();
}

/**
 * The schema generation input validation recorded per dataset of one bundle ('legacy': a backup
 * from before core migration 010; absent where it does not matter). Validation may have run in
 * several sessions over the same immutable input; they must agree.
 */
export async function loadSqliteDatasetInspectionEras(
  database: Pick<DatabaseAdapter, 'query'>,
  input: { tenantId: string; operationId: string; bundleId: string }
): Promise<ReadonlyMap<string, 'legacy' | 'current'>> {
  const rows = await database.query<{ dataset_id: string; state: string | null }>(
    `SELECT dataset_id,state FROM tenant_backup_operation_datasets
     WHERE entry_kind='dataset_inspection' AND tenant_id=? AND operation_id=? AND bundle_id=?
     LIMIT 8192`,
    [input.tenantId, input.operationId, input.bundleId]
  );
  const eras = new Map<string, 'legacy' | 'current'>();
  const seen = new Set<string>();
  for (const { dataset_id, state } of rows) {
    if (state !== null && state !== 'legacy' && state !== 'current') fail();
    const known = eras.get(dataset_id);
    if (seen.has(dataset_id) && known !== (state ?? undefined)) fail();
    seen.add(dataset_id);
    if (state) eras.set(dataset_id, state);
  }
  return eras;
}
