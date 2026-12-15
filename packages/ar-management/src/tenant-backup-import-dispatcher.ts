import type { Env } from '@authrim/ar-lib-core';
import type { TenantPortableDataset } from '@authrim/ar-lib-core/services/tenant-portability/module-contract';
import type { TenantBackupSelection } from '@authrim/ar-lib-core/services/tenant-portability/selection-contract';
import type {
  TenantBackupStepContext,
  TenantBackupStepResult,
} from '@authrim/ar-lib-core/services/tenant-portability/operation-executor';
import { DatabaseTenantBackupRestorePlanInventory } from '@authrim/ar-lib-core/services/tenant-portability/restore-plan-inventory';
import {
  decodeTenantBackupRestoreApprovalCursor,
  encodeTenantBackupRestoreApprovalCursor,
  isTenantBackupRestorePreviewCurrent,
  type TenantBackupRestorePreview,
} from '@authrim/ar-lib-core/services/tenant-portability/restore-preview';
import { runSqliteRestoreSequenceStep } from '@authrim/ar-lib-core/services/tenant-portability/restore-sqlite-sequence';
import type { SqliteDatasetInspectionPolicy } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-dataset-inspector';
import type { TenantBackupSqliteRestorePlanTarget } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-restore-plan-step';
import { requireDedicatedAdminDatabaseAdapter } from '@authrim/ar-lib-core';
import {
  type TenantBackupValidationInputReader,
  runTenantBackupImportDecode,
  runTenantBackupImportPreparation,
  runTenantBackupImportRestorePlanning,
  runTenantBackupImportValidation,
} from './tenant-backup-execution';

type RestoreInput = Parameters<typeof runSqliteRestoreSequenceStep>[1];

/** Server-installed code only. Uploaded manifests cannot supply policies or target callbacks. */
export interface TenantBackupInstalledImportAdapter {
  datasets(selection: TenantBackupSelection): readonly TenantPortableDataset[];
  /** Load the complete installed policy set once for whole-plan validation. */
  loadPolicies?(
    context: TenantBackupStepContext
  ): Promise<readonly SqliteDatasetInspectionPolicy[]>;
  loadPolicy(
    context: TenantBackupStepContext,
    datasetId: string
  ): Promise<SqliteDatasetInspectionPolicy>;
  assertSources(context: TenantBackupStepContext): Promise<void>;
  restoreTargets(
    context: TenantBackupStepContext
  ): Promise<readonly TenantBackupSqliteRestorePlanTarget[]>;
  resolveRestoreTarget(
    context: TenantBackupStepContext,
    ...args: Parameters<RestoreInput['resolve']>
  ): ReturnType<RestoreInput['resolve']>;
  loadValidatedDataset(
    context: TenantBackupStepContext,
    ...args: Parameters<RestoreInput['loadValidatedDataset']>
  ): ReturnType<RestoreInput['loadValidatedDataset']>;
  assertValidatedUnpublishedPlan(
    context: TenantBackupStepContext,
    ...args: Parameters<RestoreInput['assertValidatedUnpublishedPlan']>
  ): ReturnType<RestoreInput['assertValidatedUnpublishedPlan']>;
  /** Apply installed KV/DO/R2 and secret sidecars before SQL targets are sealed. */
  restoreOtherStores(
    context: TenantBackupStepContext,
    planDigest: string,
    cursor: string | null
  ): Promise<{ cursor: string | null; done: boolean }>;
  /** Verify installed non-SQL stores and side-effect holds in bounded pages before activation. */
  verifyOtherStores(
    context: TenantBackupStepContext,
    planDigest: string,
    cursor: string | null
  ): Promise<{ cursor: string | null; done: boolean }>;
  /**
   * Re-runs, in bounded pages, the deletion of every restored `deleting`/`deleted` account on the
   * unpublished target (account deletion spec §4 "Restore"; phase `reassert_deletions`). Only an
   * adapter that restores the users installs it; without it the phase has nothing to do.
   */
  reassertDeletions?(
    context: TenantBackupStepContext,
    planDigest: string,
    cursor: { afterCreatedAt: number; afterId: string }
  ): Promise<{ cursor: { afterCreatedAt: number; afterId: string }; done: boolean }>;
  /** Build a secret-free preview for the sealed plan before any target writes start. */
  previewRestore?(
    context: TenantBackupStepContext,
    planDigest: string
  ): Promise<TenantBackupRestorePreview>;
  /** Recheck approval-only state that is deliberately excluded from the immutable preview. */
  assertRestoreApproval?(context: TenantBackupStepContext, planDigest: string): Promise<void>;
  /** Persist a recoverable activation intent without publishing routing. */
  prepareActivation(context: TenantBackupStepContext, planDigest: string): Promise<void>;
  /** Idempotently publish the validated target set. A lost response must be safe to retry. */
  activate(context: TenantBackupStepContext, planDigest: string): Promise<void>;
  /** Read routing and every selected store after publication. */
  verifyActivation(context: TenantBackupStepContext, planDigest: string): Promise<void>;
}

function fail(): never {
  throw new Error('backup_import_dispatch_invalid');
}
function validateAdapter(adapter: TenantBackupInstalledImportAdapter): void {
  if (
    typeof adapter.datasets !== 'function' ||
    typeof adapter.restoreOtherStores !== 'function' ||
    typeof adapter.verifyOtherStores !== 'function'
  )
    fail();
  let datasets: readonly TenantPortableDataset[];
  try {
    datasets = adapter.datasets({
      settings: true,
      users: true,
      admin: true,
      artifacts: true,
      logs: { audit: true, other: true, sensitive: true, period: 'all' },
    });
  } catch {
    return fail();
  }
  if (
    !datasets.length ||
    datasets.length > 4096 ||
    new Set(datasets.map((dataset) => dataset.id)).size !== datasets.length ||
    datasets.some(
      (dataset) =>
        !/^[A-Za-z0-9_.:-]{1,256}$/.test(dataset.id) ||
        !['database', 'kv', 'durable_object', 'object'].includes(dataset.store) ||
        dataset.disposition !== 'include'
    )
  )
    fail();
}

function activationCursor(value: string | null, expectedDigest?: string) {
  if (value === null) {
    if (expectedDigest === undefined) fail();
    return { version: 1 as const, planDigest: expectedDigest };
  }
  try {
    const cursor = JSON.parse(value) as Record<string, unknown>;
    if (
      !cursor ||
      Array.isArray(cursor) ||
      Object.keys(cursor).sort().join(',') !== 'planDigest,version' ||
      cursor.version !== 1 ||
      typeof cursor.planDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(cursor.planDigest) ||
      (expectedDigest !== undefined && cursor.planDigest !== expectedDigest)
    )
      fail();
    return cursor as { version: 1; planDigest: string };
  } catch {
    return fail();
  }
}

interface OtherStoreCursor {
  version: 1;
  planDigest: string;
  sequenceCursor: Record<string, unknown>;
  storeCursor: string | null;
}

interface StoreVerificationCursor {
  version: 1;
  planDigest: string;
  storeCursor: string | null;
}

function otherStoreCursor(value: string | null): OtherStoreCursor {
  try {
    if (value === null || new TextEncoder().encode(value).length > 16384) fail();
    const cursor = JSON.parse(value ?? 'null') as Record<string, unknown>;
    if (
      !cursor ||
      Array.isArray(cursor) ||
      Object.keys(cursor).sort().join(',') !== 'planDigest,sequenceCursor,storeCursor,version' ||
      cursor.version !== 1 ||
      typeof cursor.planDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(cursor.planDigest) ||
      !cursor.sequenceCursor ||
      typeof cursor.sequenceCursor !== 'object' ||
      Array.isArray(cursor.sequenceCursor) ||
      (cursor.storeCursor !== null &&
        (typeof cursor.storeCursor !== 'string' ||
          !cursor.storeCursor ||
          new TextEncoder().encode(cursor.storeCursor).length > 4096))
    )
      fail();
    return cursor as unknown as OtherStoreCursor;
  } catch {
    return fail();
  }
}

function storeVerificationCursor(value: string | null): StoreVerificationCursor {
  try {
    if (value === null || new TextEncoder().encode(value).length > 8192) fail();
    const cursor = JSON.parse(value) as Record<string, unknown>;
    if (
      !cursor ||
      Array.isArray(cursor) ||
      Object.keys(cursor).sort().join(',') !== 'planDigest,storeCursor,version' ||
      cursor.version !== 1 ||
      typeof cursor.planDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(cursor.planDigest) ||
      (cursor.storeCursor !== null &&
        (typeof cursor.storeCursor !== 'string' ||
          !cursor.storeCursor ||
          new TextEncoder().encode(cursor.storeCursor).length > 4096))
    )
      fail();
    return cursor as unknown as StoreVerificationCursor;
  } catch {
    return fail();
  }
}

interface ReassertCursor {
  version: 1;
  planDigest: string;
  afterCreatedAt: number;
  afterId: string;
}

function reassertCursor(value: string | null): ReassertCursor {
  try {
    if (value === null || new TextEncoder().encode(value).length > 2048) fail();
    const cursor = JSON.parse(value ?? 'null') as Record<string, unknown>;
    if (
      !cursor ||
      Array.isArray(cursor) ||
      Object.keys(cursor).sort().join(',') !== 'afterCreatedAt,afterId,planDigest,version' ||
      cursor.version !== 1 ||
      typeof cursor.planDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(cursor.planDigest) ||
      !Number.isSafeInteger(cursor.afterCreatedAt) ||
      (cursor.afterCreatedAt as number) < 0 ||
      typeof cursor.afterId !== 'string' ||
      (cursor.afterId !== '' && !/^[A-Za-z0-9_.:-]{1,512}$/.test(cursor.afterId))
    )
      fail();
    return cursor as unknown as ReassertCursor;
  } catch {
    return fail();
  }
}

function validateStoreProgress(
  result: unknown,
  previous: string | null
): asserts result is { cursor: string | null; done: boolean } {
  if (
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    !('done' in result) ||
    !('cursor' in result) ||
    typeof result.done !== 'boolean' ||
    (result.done && result.cursor !== null) ||
    (!result.done &&
      (typeof result.cursor !== 'string' ||
        !result.cursor ||
        new TextEncoder().encode(result.cursor).length > 4096 ||
        result.cursor === previous))
  )
    fail();
  const cursor = result.cursor;
  if (typeof cursor === 'string') {
    try {
      JSON.parse(cursor);
    } catch {
      fail();
    }
  } else if (cursor !== null) fail();
}

// The handler may coalesce up to four independent object writes. Keep the outer
// lease batch bounded so a slow R2 store still reaches a durable checkpoint well
// before the Worker execution deadline.
const STORE_EXECUTION_BATCH_LIMIT = 4;

/**
 * Keep row-level sidecar handlers retryable, but checkpoint only after a bounded execution batch.
 * Every handler is required to be idempotent because a failed batch resumes from `initialCursor`.
 */
async function runStoreExecutionBatch(
  initialCursor: string | null,
  run: (cursor: string | null) => Promise<{ cursor: string | null; done: boolean }>
) {
  let cursor = initialCursor;
  for (let index = 0; index < STORE_EXECUTION_BATCH_LIMIT; index++) {
    const result = await run(cursor);
    validateStoreProgress(result, cursor);
    if (result.done) return result;
    cursor = result.cursor;
  }
  return { cursor, done: false } as const;
}

/** Dispatch one import phase; the common scheduler owns its outer lease and checkpoint. */
// The installed adapter lives for one lease (see the operation dispatcher), so readers cached on it
// are shared by that invocation's validation transitions and dropped with it.
const inputReaderCaches = new WeakMap<
  TenantBackupInstalledImportAdapter,
  Map<string, TenantBackupValidationInputReader>
>();

function validationInputReaders(adapter: TenantBackupInstalledImportAdapter) {
  let cache = inputReaderCaches.get(adapter);
  if (!cache) {
    cache = new Map();
    inputReaderCaches.set(adapter, cache);
  }
  return cache;
}

export async function runTenantBackupImportOperationStep(
  env: Env,
  context: TenantBackupStepContext,
  adapter: TenantBackupInstalledImportAdapter,
  now: () => number = Date.now
): Promise<TenantBackupStepResult> {
  if (context.operation.kind !== 'import' || context.operation.state !== 'running') fail();
  validateAdapter(adapter);
  if (context.operation.phase === 'prepare')
    return runTenantBackupImportPreparation(
      env,
      context,
      (selection) => adapter.datasets(selection),
      now
    );
  if (context.operation.phase === 'decode_input')
    return runTenantBackupImportDecode(
      env,
      context,
      (selection) => adapter.datasets(selection),
      now
    );
  if (
    [
      'validate_input_modules',
      'validate_sqlite_dataset',
      'advance_validation_dataset',
      'validate_input_references',
      'finalize_input_validation',
    ].includes(context.operation.phase)
  )
    return runTenantBackupImportValidation(
      env,
      context,
      {
        datasets: (selection) => adapter.datasets(selection),
        ...(adapter.loadPolicies ? { loadPolicies: () => adapter.loadPolicies!(context) } : {}),
        loadPolicy: (datasetId) => adapter.loadPolicy(context, datasetId),
        assertSources: () => adapter.assertSources(context),
        inputReaders: validationInputReaders(adapter),
      },
      now
    );
  if (context.operation.phase === 'prepare_restore_plan') {
    const targets = await adapter.restoreTargets(context);
    const result = await runTenantBackupImportRestorePlanning(
      env,
      context,
      { targets, assertSources: () => adapter.assertSources(context) },
      now
    );
    if (result.phase !== 'start_sqlite_restore_sequence') return result;
    if (typeof adapter.previewRestore !== 'function' || result.cursor === null) fail();
    const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
    const inventory = new DatabaseTenantBackupRestorePlanInventory(database, context.lease, now);
    const head = await inventory.headForLease(context.lease);
    if (head.state !== 'sealed' || !/^[a-f0-9]{64}$/.test(head.chain_digest)) fail();
    await adapter.assertSources(context);
    const preview = await adapter.previewRestore(context, head.chain_digest);
    await adapter.assertSources(context);
    return {
      phase: 'await_restore_approval',
      cursor: encodeTenantBackupRestoreApprovalCursor({
        planDigest: head.chain_digest,
        restoreCursor: result.cursor,
        preview,
      }),
      disposition: 'wait',
    };
  }
  if (context.operation.phase === 'await_restore_approval') {
    if (typeof adapter.previewRestore !== 'function') fail();
    const cursor = decodeTenantBackupRestoreApprovalCursor(context.operation.cursor_json);
    await adapter.assertSources(context);
    const preview = await adapter.previewRestore(context, cursor.planDigest);
    await adapter.assertSources(context);
    if (
      preview.blockers.length > 0 ||
      cursor.preview.blockers.length > 0 ||
      !isTenantBackupRestorePreviewCurrent(cursor.preview, preview)
    )
      fail();
    await adapter.assertRestoreApproval?.(context, cursor.planDigest);
    await adapter.assertSources(context);
    return {
      phase: 'start_sqlite_restore_sequence',
      cursor: JSON.stringify(cursor.restoreCursor),
      disposition: 'continue',
    };
  }
  if (
    [
      'start_sqlite_restore_sequence',
      'apply_sqlite_dataset',
      'apply_sqlite_dataset_deferred',
      'verify_sqlite_dataset',
      'advance_restore_dataset',
      'verify_restore_targets',
      'verify_sealed_sqlite_datasets',
    ].includes(context.operation.phase)
  ) {
    const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
    let cursor: { sequenceOrdinal?: unknown };
    try {
      cursor = JSON.parse(context.operation.cursor_json ?? 'null') as typeof cursor;
    } catch {
      return fail();
    }
    if (!cursor || !Number.isSafeInteger(cursor.sequenceOrdinal)) fail();
    await adapter.assertSources(context);
    const inventory = new DatabaseTenantBackupRestorePlanInventory(database, context.lease, now);
    const result = await runSqliteRestoreSequenceStep(context, {
      inventory,
      now,
      resolve: (resourceId, provisioningId) =>
        adapter.resolveRestoreTarget(context, resourceId, provisioningId),
      loadValidatedDataset: (job) => adapter.loadValidatedDataset(context, job),
      assertValidatedUnpublishedPlan: (digest) =>
        adapter.assertValidatedUnpublishedPlan(context, digest),
      sequenceOrdinal: cursor.sequenceOrdinal as number,
    });
    await adapter.assertSources(context);
    if (result.phase === 'restore_other_stores') {
      if (!result.cursor) fail();
      const head = await inventory.headForLease(context.lease);
      if (head.state !== 'sealed' || !/^[a-f0-9]{64}$/.test(head.chain_digest)) fail();
      let sequenceCursor: unknown;
      try {
        sequenceCursor = JSON.parse(result.cursor) as unknown;
      } catch {
        return fail();
      }
      if (!sequenceCursor || typeof sequenceCursor !== 'object' || Array.isArray(sequenceCursor))
        fail();
      const cursor = JSON.stringify({
        version: 1,
        planDigest: head.chain_digest,
        sequenceCursor,
        storeCursor: null,
      });
      if (new TextEncoder().encode(cursor).length > 16384) fail();
      return { ...result, cursor };
    }
    if (result.phase === 'verify_other_restore_stores') {
      const head = await inventory.headForLease(context.lease);
      if (head.state !== 'sealed' || !/^[a-f0-9]{64}$/.test(head.chain_digest)) fail();
      return {
        ...result,
        cursor: JSON.stringify({
          version: 1,
          planDigest: head.chain_digest,
          storeCursor: null,
        }),
      };
    }
    return result;
  }
  if (context.operation.phase === 'restore_other_stores') {
    const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
    const inventory = new DatabaseTenantBackupRestorePlanInventory(database, context.lease, now);
    const head = await inventory.headForLease(context.lease);
    if (head.state !== 'sealed') fail();
    const cursor = otherStoreCursor(context.operation.cursor_json);
    if (cursor.planDigest !== head.chain_digest) fail();
    await adapter.assertSources(context);
    const result = await runStoreExecutionBatch(cursor.storeCursor, (storeCursor) =>
      adapter.restoreOtherStores(context, cursor.planDigest, storeCursor)
    );
    await adapter.assertSources(context);
    if (result.done) {
      const sequenceCursor = JSON.stringify(cursor.sequenceCursor);
      if (new TextEncoder().encode(sequenceCursor).length > 16384) fail();
      return { phase: 'verify_restore_targets', cursor: sequenceCursor, disposition: 'continue' };
    }
    const nextCursor = JSON.stringify({ ...cursor, storeCursor: result.cursor });
    if (new TextEncoder().encode(nextCursor).length > 16384) fail();
    return { phase: 'restore_other_stores', cursor: nextCursor, disposition: 'continue' };
  }
  if (context.operation.phase === 'verify_other_restore_stores') {
    const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
    const inventory = new DatabaseTenantBackupRestorePlanInventory(database, context.lease, now);
    const head = await inventory.headForLease(context.lease);
    if (head.state !== 'sealed') fail();
    const cursor = storeVerificationCursor(context.operation.cursor_json);
    if (cursor.planDigest !== head.chain_digest) fail();
    await adapter.assertSources(context);
    const result = await runStoreExecutionBatch(cursor.storeCursor, (storeCursor) =>
      adapter.verifyOtherStores(context, cursor.planDigest, storeCursor)
    );
    await adapter.assertSources(context);
    if (result.done)
      return {
        phase: 'reassert_deletions',
        cursor: JSON.stringify({
          version: 1,
          planDigest: cursor.planDigest,
          afterCreatedAt: 0,
          afterId: '',
        } satisfies ReassertCursor),
        disposition: 'continue',
      };
    return {
      phase: 'verify_other_restore_stores',
      cursor: JSON.stringify({ ...cursor, storeCursor: result.cursor }),
      disposition: 'continue',
    };
  }
  if (context.operation.phase === 'reassert_deletions') {
    // Before activation publishes routing (account deletion spec §4 "Restore"): every restored
    // deleting/deleted account is run again on the unpublished target.
    const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
    const inventory = new DatabaseTenantBackupRestorePlanInventory(database, context.lease, now);
    const head = await inventory.headForLease(context.lease);
    if (head.state !== 'sealed') fail();
    const cursor = reassertCursor(context.operation.cursor_json);
    if (cursor.planDigest !== head.chain_digest) fail();
    await adapter.assertSources(context);
    const result = adapter.reassertDeletions
      ? await adapter.reassertDeletions(context, cursor.planDigest, {
          afterCreatedAt: cursor.afterCreatedAt,
          afterId: cursor.afterId,
        })
      : { cursor: { afterCreatedAt: cursor.afterCreatedAt, afterId: cursor.afterId }, done: true };
    await adapter.assertSources(context);
    if (result.done)
      return {
        phase: 'prepare_restore_activation',
        cursor: JSON.stringify({ version: 1, planDigest: cursor.planDigest }),
        disposition: 'continue',
      };
    const next = reassertCursor(
      JSON.stringify({
        version: 1,
        planDigest: cursor.planDigest,
        afterCreatedAt: result.cursor.afterCreatedAt,
        afterId: result.cursor.afterId,
      })
    );
    // An unfinished page must move the cursor forward, or the phase would never end.
    if (
      next.afterCreatedAt < cursor.afterCreatedAt ||
      (next.afterCreatedAt === cursor.afterCreatedAt && next.afterId <= cursor.afterId)
    )
      fail();
    return { phase: 'reassert_deletions', cursor: JSON.stringify(next), disposition: 'continue' };
  }
  if (
    ['prepare_restore_activation', 'activate_restore', 'verify_restore_activation'].includes(
      context.operation.phase
    )
  ) {
    const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
    const inventory = new DatabaseTenantBackupRestorePlanInventory(database, context.lease, now);
    const head = await inventory.headForLease(context.lease);
    if (head.state !== 'sealed') fail();
    const cursor = activationCursor(context.operation.cursor_json, head.chain_digest);
    await adapter.assertSources(context);
    if (context.operation.phase === 'prepare_restore_activation')
      await adapter.prepareActivation(context, cursor.planDigest);
    else if (context.operation.phase === 'activate_restore')
      await adapter.activate(context, cursor.planDigest);
    else await adapter.verifyActivation(context, cursor.planDigest);
    await adapter.assertSources(context);
    const phase = {
      prepare_restore_activation: 'activate_restore',
      activate_restore: 'verify_restore_activation',
      verify_restore_activation: 'ready',
    }[context.operation.phase];
    if (!phase) fail();
    return {
      phase,
      cursor: JSON.stringify(cursor),
      disposition: context.operation.phase === 'verify_restore_activation' ? 'ready' : 'continue',
    };
  }
  fail();
}
