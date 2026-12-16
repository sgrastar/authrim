import {
  TenantBackupContainerInputStore,
  legacyCompletedDatasetIds,
} from './container-input-store';
import { encodeTenantBundleManifest, type TenantBundleManifest } from './bundle-manifest';
import type { TenantBackupInputIdentity } from './input-frame-reader';
import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupStepContext } from './operation-executor';
import type { TenantBackupExecutionInventory } from './execution-inventory';
import {
  DatabaseTenantBundleReferenceIndex,
  parseValidationSummaryDocument,
  type ValidationSummaryDocument,
} from './validation-index';

function fail(): never {
  throw new Error('backup_input_validation_incomplete');
}

export async function finalizeTenantBackupInputValidation(
  context: TenantBackupStepContext,
  input: {
    database: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>;
    inventory: TenantBackupExecutionInventory;
    now: () => number;
  }
): Promise<void> {
  const { operation, lease, signal } = context;
  if (
    operation.kind !== 'import' ||
    operation.state !== 'running' ||
    operation.phase !== 'finalize_input_validation' ||
    operation.id !== lease.operationId ||
    operation.tenant_id !== lease.tenantId
  )
    fail();
  let cursor: {
    version: number;
    sessionId: string;
    inputSetDigest: string;
    after: string;
    examined: number;
    unresolvedProvenance: number;
  };
  try {
    cursor = JSON.parse(operation.cursor_json ?? 'null') as typeof cursor;
  } catch {
    return fail();
  }
  if (
    !cursor ||
    Object.keys(cursor).sort().join(',') !==
      'after,examined,inputSetDigest,sessionId,unresolvedProvenance,version' ||
    cursor.version !== 1 ||
    typeof cursor.sessionId !== 'string' ||
    !cursor.sessionId ||
    typeof cursor.after !== 'string' ||
    !Number.isSafeInteger(cursor.examined) ||
    cursor.examined < 0 ||
    !Number.isSafeInteger(cursor.unresolvedProvenance) ||
    cursor.unresolvedProvenance < 0 ||
    cursor.unresolvedProvenance > cursor.examined
  )
    fail();
  signal.throwIfAborted();
  const head = await input.inventory.headForLease(lease);
  if (head.state !== 'sealed' || head.chain_digest !== cursor.inputSetDigest) fail();
  await DatabaseTenantBundleReferenceIndex.resume(
    input.database,
    cursor.sessionId,
    lease,
    input.now
  );
  const receipts = new TenantBackupContainerInputStore(input.database, lease, input.now);

  interface InputEntry {
    ordinal: number;
    bundleId: string;
    boundaryUnixMs: number;
    manifestHash: string;
    datasets: string[];
  }
  const inputEntries: InputEntry[] = [];
  // Bundles whose manifest was completed because they predate core migration 010.
  const completedBundles = new Set<string>();
  // Bundles that really hold the settings dataset of migration 010 (selected, not completed).
  const settingsBundles = new Set<string>();
  const bundleIds = new Set<string>();
  for (let offset = 0; offset < head.item_count; ) {
    const page = await input.inventory.readPage(offset);
    if (!page.length) fail();
    for (const item of page) {
      const value = JSON.parse(item.payload_json) as {
        kind: string;
        manifest: TenantBundleManifest;
        identity: TenantBackupInputIdentity;
      };
      if (value.kind !== 'backup-input') continue;
      if (inputEntries.length + 1 > 32 || bundleIds.has(value.manifest.bundleId)) fail();
      bundleIds.add(value.manifest.bundleId);
      const decoded = await receipts.load(value.manifest.bundleId);
      const manifestHash = [
        ...new Uint8Array(
          await crypto.subtle.digest(
            'SHA-256',
            new Uint8Array(encodeTenantBundleManifest(value.manifest, value.manifest))
          )
        ),
      ]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
      if (
        decoded.manifest_sha256 !== manifestHash ||
        ['key', 'version', 'etag', 'size'].some(
          (key) =>
            decoded[`object_${key === 'key' ? 'key' : key}` as keyof typeof decoded] !==
            value.identity[key as keyof TenantBackupInputIdentity]
        )
      )
        fail();
      const completedIds = legacyCompletedDatasetIds(decoded.dataset_stats_json);
      if (completedIds.length) completedBundles.add(value.manifest.bundleId);
      if (
        value.manifest.datasets.some((d) => d.id === 'core.credential_issuance_settings') &&
        !completedIds.includes('core.credential_issuance_settings')
      )
        settingsBundles.add(value.manifest.bundleId);
      inputEntries.push({
        ordinal: item.ordinal,
        bundleId: value.manifest.bundleId,
        boundaryUnixMs: value.manifest.boundaryUnixMs,
        manifestHash,
        datasets: value.manifest.datasets.map((d) => d.id),
      });
    }
    offset += page.length;
  }
  if (!inputEntries.length) fail();

  // Compute expected winning (bundle_id, dataset_id) pairs identically to the ranked window:
  // newest boundaryUnixMs wins; ties break by highest ordinal.
  const expectedByDataset = new Map<
    string,
    { bundleId: string; boundaryUnixMs: number; ordinal: number; manifestHash: string }
  >();
  for (const entry of inputEntries) {
    for (const datasetId of entry.datasets) {
      const prev = expectedByDataset.get(datasetId);
      if (
        !prev ||
        entry.boundaryUnixMs > prev.boundaryUnixMs ||
        (entry.boundaryUnixMs === prev.boundaryUnixMs && entry.ordinal > prev.ordinal)
      ) {
        expectedByDataset.set(datasetId, {
          bundleId: entry.bundleId,
          boundaryUnixMs: entry.boundaryUnixMs,
          ordinal: entry.ordinal,
          manifestHash: entry.manifestHash,
        });
      }
    }
  }

  const inspections = await input.database.query<{
    bundle_id: string;
    dataset_id: string;
    manifest_sha256: string;
    state: string | null;
  }>(
    `SELECT bundle_id,dataset_id,digest_sha256 AS manifest_sha256,state
     FROM tenant_backup_operation_datasets
     WHERE entry_kind='dataset_inspection' AND session_or_attempt_id=? AND tenant_id=?`,
    [cursor.sessionId, lease.tenantId]
  );
  if (inspections.length !== expectedByDataset.size) fail();
  const seenDatasets = new Set<string>();
  for (const row of inspections) {
    const exp = expectedByDataset.get(row.dataset_id);
    if (
      !exp ||
      seenDatasets.has(row.dataset_id) ||
      row.bundle_id !== exp.bundleId ||
      row.manifest_sha256 !== exp.manifestHash ||
      // The manifest was completed on the strength of the backup predating migration 010; rows
      // that carry the 010 columns contradict that, so the missing datasets are not excused.
      (row.state === 'current' && completedBundles.has(row.bundle_id)) ||
      // The reverse: the settings dataset of migration 010 really is in the bundle, so rows in
      // the old shape contradict it (the status list HAIP mark would be recomputed as legacy).
      (row.state === 'legacy' &&
        settingsBundles.has(row.bundle_id) &&
        (row.dataset_id === 'core.issued_credentials' || row.dataset_id === 'core.status_lists'))
    )
      fail();
    seenDatasets.add(row.dataset_id);
  }
  if (seenDatasets.size !== expectedByDataset.size) fail();

  const refSummary = await input.database.queryOne<{
    ref_count: number;
    max_ref_id: string;
  }>(
    `SELECT count(*) AS ref_count,COALESCE(max(record_key),'') AS max_ref_id
     FROM tenant_backup_operation_datasets
     WHERE entry_kind='validation_reference' AND session_or_attempt_id=? AND tenant_id=?`,
    [cursor.sessionId, lease.tenantId]
  );
  if (
    !refSummary ||
    Number(refSummary.ref_count) !== cursor.examined ||
    refSummary.max_ref_id !== cursor.after
  )
    fail();

  const now = input.now();
  if (!Number.isSafeInteger(now) || now < 0) fail();
  const opRow = await input.database.queryOne<{
    validation_summary_json: string | null;
    container_inputs_json: string;
  }>(
    `SELECT o.validation_summary_json,o.container_inputs_json
     FROM tenant_backup_operations o
     JOIN tenant_backup_operation_datasets p
       ON p.entry_kind='execution_inventory_head' AND p.operation_id=o.id AND p.tenant_id=o.tenant_id
     WHERE o.id=? AND o.tenant_id=? AND o.state='running' AND o.kind='import'
       AND o.phase='finalize_input_validation' AND o.cursor_json=?
       AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
       AND p.state='sealed' AND p.digest_sha256=?`,
    [
      lease.operationId,
      lease.tenantId,
      operation.cursor_json,
      lease.owner,
      lease.fencingToken,
      now,
      now,
      head.chain_digest,
    ]
  );
  if (!opRow?.validation_summary_json) fail();
  const summary = parseValidationSummaryDocument(opRow.validation_summary_json);
  const session = Object.hasOwn(summary.sessions, cursor.sessionId)
    ? summary.sessions[cursor.sessionId]
    : undefined;
  if (!session || session.state !== 'sealed' || session.fencing_token !== lease.fencingToken)
    fail();
  let containerMap: Record<string, { manifest_sha256?: string }>;
  try {
    containerMap = JSON.parse(opRow.container_inputs_json) as typeof containerMap;
  } catch {
    return fail();
  }
  for (const entry of inputEntries) {
    if (
      !Object.hasOwn(containerMap, entry.bundleId) ||
      containerMap[entry.bundleId]?.manifest_sha256 !== entry.manifestHash
    )
      fail();
  }

  if (!summary.finalized) {
    const nextSummary: ValidationSummaryDocument = {
      ...summary,
      finalized: {
        session_id: cursor.sessionId,
        input_inventory_digest: head.chain_digest,
        examined_references: cursor.examined,
        unresolved_provenance: cursor.unresolvedProvenance,
      },
    };
    await input.database.queryOne(
      `UPDATE tenant_backup_operations SET validation_summary_json=?
       WHERE id=? AND tenant_id=? AND state='running' AND kind='import'
         AND phase='finalize_input_validation' AND cursor_json=?
         AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
         AND validation_summary_json=?
       RETURNING id`,
      [
        JSON.stringify(nextSummary),
        lease.operationId,
        lease.tenantId,
        operation.cursor_json,
        lease.owner,
        lease.fencingToken,
        now,
        now,
        opRow.validation_summary_json,
      ]
    );
  }

  await input.inventory.headForLease(lease);
  const checkOp = await input.database.queryOne<{ validation_summary_json: string | null }>(
    `SELECT validation_summary_json FROM tenant_backup_operations WHERE id=? AND tenant_id=?`,
    [lease.operationId, lease.tenantId]
  );
  const saved = parseValidationSummaryDocument(checkOp?.validation_summary_json).finalized;
  if (
    !saved ||
    saved.session_id !== cursor.sessionId ||
    saved.input_inventory_digest !== head.chain_digest ||
    saved.examined_references !== cursor.examined ||
    saved.unresolved_provenance !== cursor.unresolvedProvenance
  )
    fail();
  signal.throwIfAborted();
}
