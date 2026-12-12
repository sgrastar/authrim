import type { DatabaseAdapter } from '../../db/adapter';
import { cleanupCancelledTenantBackupArtifactPage } from './cancelled-artifact-cleanup';
import type { TenantBackupStepContext } from './operation-executor';
import { TenantBackupSnapshotResources } from './snapshot-resources';
import {
  DatabaseTenantBundleReferenceIndex,
  parseValidationSummaryDocument,
} from './validation-index';

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>;
type Stage =
  | 'prepare'
  | 'boundary'
  | 'snapshots'
  | 'artifact'
  | 'validation'
  | 'staging'
  | 'additional';

interface CleanupCursor {
  version: 1;
  stage: Stage;
}

export interface TenantBackupOperationCleanupAdapter {
  prepareImportCleanup?(context: TenantBackupStepContext): Promise<{ done: boolean }>;
  abortBoundary(context: TenantBackupStepContext): Promise<void>;
  resolveSnapshotSource(
    resourceId: string,
    signal: AbortSignal
  ): Promise<{ resourceId: string; database: Database }>;
  cleanupStagingPage(context: TenantBackupStepContext): Promise<{ done: boolean }>;
  cleanupAdditionalPage(context: TenantBackupStepContext): Promise<{ done: boolean }>;
  assertClean(context: TenantBackupStepContext): Promise<void>;
}

interface CleanupBucket {
  head(key: string): Promise<object | null>;
  delete(key: string): Promise<void>;
}

function parseCursor(operation: TenantBackupStepContext['operation']): CleanupCursor {
  if (operation.cursor_json === null)
    return { version: 1, stage: operation.kind === 'export' ? 'boundary' : 'prepare' };
  try {
    const value = JSON.parse(operation.cursor_json) as Record<string, unknown>;
    if (
      !value ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'stage,version' ||
      value.version !== 1 ||
      ![
        'prepare',
        'boundary',
        'snapshots',
        'artifact',
        'validation',
        'staging',
        'additional',
      ].includes(value.stage as string)
    )
      throw new Error();
    return value as unknown as CleanupCursor;
  } catch {
    throw new Error('backup_cleanup_cursor');
  }
}

function next(stage: Stage): string {
  return JSON.stringify({
    version: 1,
    stage:
      stage === 'prepare'
        ? 'validation'
        : stage === 'boundary'
          ? 'snapshots'
          : stage === 'snapshots'
            ? 'artifact'
            : stage === 'artifact'
              ? 'validation'
              : stage === 'validation'
                ? 'staging'
                : 'additional',
  } satisfies CleanupCursor);
}

async function assertAdminResourcesClean(
  database: Database,
  context: TenantBackupStepContext,
  now: () => number
): Promise<void> {
  const timestamp = now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('backup_cleanup_clock');
  const op = await database.queryOne<{
    container_inputs_json: string;
    validation_summary_json: string | null;
  }>(
    `SELECT container_inputs_json,validation_summary_json FROM tenant_backup_operations
     WHERE id=? AND tenant_id=? AND state='cancelling' AND lease_owner=? AND fencing_token=?
       AND lease_expires_at>? AND updated_at<=?`,
    [
      context.lease.operationId,
      context.lease.tenantId,
      context.lease.owner,
      context.lease.fencingToken,
      timestamp,
      timestamp,
    ]
  );
  if (!op) throw new Error('backup_cleanup_fenced');
  const summary = parseValidationSummaryDocument(op.validation_summary_json);
  const hasSessions = Object.keys(summary.sessions).length > 0;
  let hasContainerInputs = true;
  try {
    const parsed = JSON.parse(op.container_inputs_json) as Record<string, unknown>;
    hasContainerInputs = Object.keys(parsed).length > 0;
  } catch {
    hasContainerInputs = true;
  }

  const row = await database.queryOne<{ dirty: number }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM tenant_backup_operation_datasets
         WHERE entry_kind='snapshot_resource' AND operation_id=? AND tenant_id=? AND ordinal=0
       )
       OR EXISTS (
         SELECT 1 FROM tenant_backup_operation_datasets
         WHERE entry_kind IN ('validation_record','validation_reference')
           AND operation_id=? AND tenant_id=?
       )
       OR EXISTS (
         SELECT 1 FROM tenant_backup_artifacts
         WHERE artifact_kind IN ('export_attempt','input_frame','input_receipt')
           AND operation_id=? AND tenant_id=?
       )
     ) AS dirty`,
    [
      context.lease.operationId,
      context.lease.tenantId,
      context.lease.operationId,
      context.lease.tenantId,
      context.lease.operationId,
      context.lease.tenantId,
    ]
  );
  if (hasSessions || hasContainerInputs || row?.dirty) throw new Error('backup_cleanup_incomplete');
}

/** One bounded cancellation slice. Final completion requires a second empty check per resource kind. */
export async function runTenantBackupOperationCleanupStep(input: {
  database: Database;
  context: TenantBackupStepContext;
  adapter: TenantBackupOperationCleanupAdapter;
  artifactBucket?: CleanupBucket;
  now?: () => number;
}): Promise<{ cursor: string | null; done: boolean }> {
  const now = input.now ?? Date.now;
  input.context.signal.throwIfAborted();
  if (input.context.operation.state !== 'cancelling' || input.context.operation.phase !== 'cleanup')
    throw new Error('backup_cleanup_state');
  const cursor = parseCursor(input.context.operation);

  if (cursor.stage === 'prepare') {
    if (input.context.operation.kind !== 'import') throw new Error('backup_cleanup_cursor');
    const result = input.adapter.prepareImportCleanup
      ? await input.adapter.prepareImportCleanup(input.context)
      : { done: true };
    return result.done
      ? { cursor: next('prepare'), done: false }
      : { cursor: JSON.stringify(cursor), done: false };
  }
  if (cursor.stage === 'boundary') {
    if (input.context.operation.kind !== 'export') throw new Error('backup_cleanup_cursor');
    await input.adapter.abortBoundary(input.context);
    return { cursor: next('boundary'), done: false };
  }
  if (cursor.stage === 'snapshots') {
    if (input.context.operation.kind !== 'export') throw new Error('backup_cleanup_cursor');
    const result = await new TenantBackupSnapshotResources(
      input.database,
      now
    ).cleanupCancellationPage(input.context, (resourceId, signal) =>
      input.adapter.resolveSnapshotSource(resourceId, signal)
    );
    return result.done
      ? { cursor: next('snapshots'), done: false }
      : { cursor: JSON.stringify(cursor), done: false };
  }
  if (cursor.stage === 'artifact') {
    if (input.context.operation.kind !== 'export') throw new Error('backup_cleanup_cursor');
    const result = await cleanupCancelledTenantBackupArtifactPage({
      database: input.database,
      bucket: input.artifactBucket,
      context: input.context,
      now,
    });
    return result.done
      ? { cursor: next('artifact'), done: false }
      : { cursor: JSON.stringify(cursor), done: false };
  }
  if (cursor.stage === 'validation') {
    const result = await DatabaseTenantBundleReferenceIndex.cleanupAbandonedPage(
      input.database,
      input.context.lease,
      now
    );
    if (result.found || !result.done) return { cursor: JSON.stringify(cursor), done: false };
    const timestamp = now();
    const frames = await input.database.execute(
      `DELETE FROM tenant_backup_artifacts WHERE id IN (
        SELECT id FROM tenant_backup_artifacts
        WHERE artifact_kind IN ('input_frame','input_receipt')
          AND operation_id=? AND tenant_id=?
        ORDER BY id LIMIT 1000
      ) AND EXISTS (
        SELECT 1 FROM tenant_backup_operations
        WHERE id=? AND tenant_id=? AND state='cancelling' AND lease_owner=? AND fencing_token=?
          AND lease_expires_at>? AND updated_at<=?
      )`,
      [
        input.context.lease.operationId,
        input.context.lease.tenantId,
        input.context.lease.operationId,
        input.context.lease.tenantId,
        input.context.lease.owner,
        input.context.lease.fencingToken,
        timestamp,
        timestamp,
      ]
    );
    if (frames.rowsAffected) return { cursor: JSON.stringify(cursor), done: false };
    const removed = await input.database.execute(
      `UPDATE tenant_backup_operations SET container_inputs_json='{}'
       WHERE id=? AND tenant_id=? AND state='cancelling' AND lease_owner=? AND fencing_token=?
         AND lease_expires_at>? AND updated_at<=? AND container_inputs_json<>'{}'`,
      [
        input.context.lease.operationId,
        input.context.lease.tenantId,
        input.context.lease.owner,
        input.context.lease.fencingToken,
        timestamp,
        timestamp,
      ]
    );
    return removed.rowsAffected
      ? { cursor: JSON.stringify(cursor), done: false }
      : { cursor: next('validation'), done: false };
  }
  if (cursor.stage === 'staging') {
    const result = await input.adapter.cleanupStagingPage(input.context);
    return result.done
      ? { cursor: next('staging'), done: false }
      : { cursor: JSON.stringify(cursor), done: false };
  }
  const result = await input.adapter.cleanupAdditionalPage(input.context);
  if (!result.done) return { cursor: JSON.stringify(cursor), done: false };
  await assertAdminResourcesClean(input.database, input.context, now);
  await input.adapter.assertClean(input.context);
  input.context.signal.throwIfAborted();
  await assertAdminResourcesClean(input.database, input.context, now);
  return { cursor: null, done: true };
}
