import {
  createLogger,
  ensureDatabaseAdapter,
  isTenantBackupMutationDeferred,
  resolvePlatformSettingsWithSources,
  type Env,
} from '@authrim/ar-lib-core';
import {
  assertLogIcebergActivated,
  resolveLogIcebergConfig,
} from '@authrim/ar-lib-core/services/log-iceberg-config';
import { runLogIcebergDelivery } from '@authrim/ar-lib-core/services/log-iceberg-delivery';
import { runLogIcebergExport } from '@authrim/ar-lib-core/services/log-iceberg-export';
import { runLogIcebergRetryCleanup } from '@authrim/ar-lib-core/services/log-iceberg-retry-cleanup';
import { runLogIcebergIntentReclaim } from '@authrim/ar-lib-core/services/log-iceberg-intent-reclaim';
import {
  runLogIcebergRetention,
  runLogIcebergSnapshotMaintenance,
} from '@authrim/ar-lib-core/services/log-iceberg-retention';
import {
  logIcebergRetentionScopeKeyRange,
  parseLogIcebergRetentionJobConfig,
} from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import {
  eraseLogIcebergSubject,
  runLogIcebergHotOnlySubjectErasureReverification,
} from '@authrim/ar-lib-core/services/log-iceberg-subject-erasure';
import {
  runLogIcebergHotOnlyExpiry,
  runLogIcebergHotOnlyTenantPurge,
  runLogIcebergHotOnlyTenantPurgeReverification,
} from '@authrim/ar-lib-core/services/log-iceberg-hot-only-deletion';
import { createAuditService } from '@authrim/ar-lib-core/services/audit/index';
import { accountStoreResolverFromEnv } from './account-store-resolver';

const PAGE_SIZE = 8;
/** Time one hot-only re-verification stage may start fence visits in (a few fences per run). */
const REVERIFY_BUDGET_MS = 5_000;
const STEPS = 4;
/** Upper bound on snapshot clean-up steps in one run, whatever the time budget allows. */
const SNAPSHOT_STEPS = 128;
const SNAPSHOT_SECONDS = { default: 30, min: 5, max: 40 } as const;
/**
 * No snapshot step starts later than this after the run began (except inside the minimum below).
 * It is a limit on starting, not on finishing: a step that makes several slow catalog requests
 * can still run past the minute, and the next run is then skipped under the task lease.
 */
const SNAPSHOT_RUN_LIMIT_MS = 40_000;
/** What the clean-up had before the setting existed; kept however long the earlier stages took. */
const SNAPSHOT_MINIMUM_MS = 10_000;
/** Schedule rotation window for cursor-backed duties when an explicit caller deadline is set. */
const DUTY_ROTATION_WINDOW_MS = 15 * 60_000;

const MAX_LOGGED_FAILURES = 8;

/** The error's code when its message is one, never free text (which could carry data). */
function failureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[a-z0-9][a-z0-9_:-]{0,127}$/u.test(message) ? message : 'error';
}

/** Same reading as the settings resolver gives a number setting: leading integer, then the range. */
function clampSnapshotSeconds(value: unknown): number {
  const seconds = typeof value === 'string' ? Number.parseInt(value, 10) : value;
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds))
    return SNAPSHOT_SECONDS.default;
  return Math.min(SNAPSHOT_SECONDS.max, Math.max(SNAPSHOT_SECONDS.min, seconds));
}

/**
 * Seconds of this run the snapshot clean-up may use: KV override, else the environment variable,
 * else the default. A failed settings read keeps the variable.
 */
export async function snapshotMaintenanceSeconds(env: Env): Promise<number> {
  try {
    const { values } = await resolvePlatformSettingsWithSources(env, 'log-storage', {});
    return clampSnapshotSeconds(values['log-storage.archive_snapshot_maintenance_seconds']);
  } catch {
    return clampSnapshotSeconds(env.AUTHRIM_LOG_ARCHIVE_SNAPSHOT_MAINTENANCE_SECONDS);
  }
}
interface Scope {
  id: string;
  tenant_id: string;
  source_dataset: string;
}

function extractRetentionScopeDataset(row: {
  config?: string | null;
  scope_key?: string | null;
  source_dataset?: string | null;
}): string | null {
  const cfg = parseLogIcebergRetentionJobConfig(row.config);
  if (cfg) return cfg.source_dataset;
  if (typeof row.scope_key === 'string') {
    const parts = row.scope_key.split('\t');
    if (parts.length === 4 && parts[3]) return parts[3];
  }
  return typeof row.source_dataset === 'string' && row.source_dataset ? row.source_dataset : null;
}

/** The existing minute tick owns recovery and lifecycle for both modes. Only
 * scheduled mode may reread DB log bodies and export them to Iceberg. */
export async function runLogIcebergScheduledMaintenance(
  event: { cron: string; scheduledTime: number },
  env: Env,
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<{ ran: boolean; mode?: 'pipeline' | 'scheduled' }> {
  if (event.cron !== '* * * * *') return { ran: false };
  const clock = options?.clock ?? (() => Date.now());
  const outerDeadlineMs = options?.deadlineMs;
  const hasTime = () => outerDeadlineMs === undefined || clock() < outerDeadlineMs;
  const stageDeadline = (budgetMs: number) =>
    outerDeadlineMs !== undefined
      ? Math.min(outerDeadlineMs, clock() + budgetMs)
      : clock() + budgetMs;
  const started = clock();
  const config = resolveLogIcebergConfig(env);
  assertLogIcebergActivated(config);
  if (!Number.isSafeInteger(event.scheduledTime) || event.scheduledTime < 0)
    throw new Error('log_iceberg_schedule_invalid');
  const writer = env.LOG_ARCHIVE_WRITER;
  if (!writer) throw new Error('log_iceberg_writer_unavailable');
  if (!env.DB_ADMIN || !env.AUTHRIM_CONFIG)
    throw new Error('log_iceberg_maintenance_metadata_unavailable');
  const admin = ensureDatabaseAdapter(env.DB_ADMIN, 'log-iceberg-maintenance');
  let failed = false;
  // One line per run says where the minute went and which stage failed: a failed stage is
  // otherwise only visible as `log_iceberg_maintenance_deferred`, with no cause.
  const stageMs: Record<string, number> = {};
  const failures: { stage: string; code: string }[] = [];
  // Work a stage reported as deferred (a tenant backup asked it to wait, or a re-verification visit
  // found the lease busy): not a failure, but logged, so a stage that never gets through is seen.
  const deferred: Record<string, number> = {};
  const fail = (stage: string, code: string) => {
    failed = true;
    if (failures.length < MAX_LOGGED_FAILURES) failures.push({ stage, code });
  };
  const attempt = async (stage: string, run: () => Promise<unknown>) => {
    const from = clock();
    try {
      const result = await run();
      if (
        result !== null &&
        typeof result === 'object' &&
        'failed' in result &&
        typeof result.failed === 'number' &&
        result.failed > 0
      )
        fail(stage, 'reported_failed');
      if (
        result !== null &&
        typeof result === 'object' &&
        'deferred' in result &&
        typeof result.deferred === 'number' &&
        result.deferred > 0
      )
        deferred[stage] = (deferred[stage] ?? 0) + result.deferred;
    } catch (error) {
      // A tenant backup export asked background work to wait: this scope skips the run, which
      // is not a failure of the maintenance.
      if (!isTenantBackupMutationDeferred(error)) fail(stage, failureCode(error));
    } finally {
      stageMs[stage] = (stageMs[stage] ?? 0) + (clock() - from);
    }
  };
  const finish = () => {
    const details = { totalMs: clock() - started, stageMs, failures, deferred };
    const log = createLogger().module('LOG-ARCHIVE-MAINTENANCE');
    if (!failed) return log.info('Log archive maintenance run completed', details);
    log.warn('Log archive maintenance run had failed stages', details);
    throw new Error('log_iceberg_maintenance_deferred');
  };
  const kv = env.AUTHRIM_CONFIG;
  if (config.hotOnly) {
    // Hot-only has no remote archive: no export, retention scan or snapshot GC. Its records are
    // Admin database rows, so every deletion duty is database-local and runs here: expiry by the
    // record's own expiry (never by hot age), requested tenant purges and subject erasures.
    // The PII purge resume is not run: it is driven by the remote retention jobs, which hot-only
    // does not keep; an erasure it started still completes through the erasure stage.
    const hotStages: Array<(remainingStagesAfterThis: number) => Promise<void>> = [
      async (remainingAfter) => {
        if (!hasTime()) return;
        const budget =
          outerDeadlineMs !== undefined
            ? Math.min(
                10_000,
                Math.max(
                  1_000,
                  Math.floor(Math.max(0, outerDeadlineMs - clock()) / (remainingAfter + 1))
                )
              )
            : 10_000;
        await attempt('reconcile', () =>
          writer.reconcileCorePublications({
            limit: 16,
            ...(outerDeadlineMs !== undefined ? { deadlineMs: stageDeadline(budget), clock } : {}),
          })
        );
      },
      async (remainingAfter) => {
        if (!hasTime()) return;
        const budget =
          outerDeadlineMs !== undefined
            ? Math.min(
                10_000,
                Math.max(
                  1_000,
                  Math.floor(Math.max(0, outerDeadlineMs - clock()) / (remainingAfter + 1))
                )
              )
            : 10_000;
        await attempt('expiry', () =>
          runLogIcebergHotOnlyExpiry(env, { deadline: stageDeadline(budget) })
        );
      },
      async (remainingAfter) => {
        if (!hasTime()) return;
        const budget =
          outerDeadlineMs !== undefined
            ? Math.min(
                10_000,
                Math.max(
                  1_000,
                  Math.floor(Math.max(0, outerDeadlineMs - clock()) / (remainingAfter + 1))
                )
              )
            : 10_000;
        await attempt('tenant_purge', () =>
          runLogIcebergHotOnlyTenantPurge(env, { deadline: stageDeadline(budget) })
        );
      },
      async () => {
        if (!hasTime()) return;
        await attempt('tenant_purge_reverify', () =>
          runLogIcebergHotOnlyTenantPurgeReverification(env, {
            deadline: stageDeadline(REVERIFY_BUDGET_MS),
          })
        );
      },
      async (remainingAfter) => {
        if (!hasTime()) return;
        const erasureBudget =
          outerDeadlineMs !== undefined
            ? Math.min(
                10_000,
                Math.max(
                  1_000,
                  Math.floor(Math.max(0, outerDeadlineMs - clock()) / (remainingAfter + 1))
                )
              )
            : 10_000;
        await resumeSubjectErasures(env, admin, config.generation, attempt, {
          ...(outerDeadlineMs !== undefined ? { deadlineMs: stageDeadline(erasureBudget) } : {}),
          clock,
        });
        if (hasTime()) {
          await attempt('erasure_reverify', () =>
            runLogIcebergHotOnlySubjectErasureReverification(env, {
              deadline: stageDeadline(REVERIFY_BUDGET_MS),
            })
          );
        }
      },
    ];
    let hotRotation = 0;
    const hotRotationKey = `jobs:log-iceberg:hot-stage-rotation:${config.generation}`;
    if (outerDeadlineMs !== undefined) {
      const saved = await kv.get(hotRotationKey);
      hotRotation =
        saved !== null && saved !== '' && /^[0-9]+$/.test(saved)
          ? Number.parseInt(saved, 10) % hotStages.length
          : Math.floor(event.scheduledTime / DUTY_ROTATION_WINDOW_MS) % hotStages.length;
    }
    const orderedHotStages = [...hotStages.slice(hotRotation), ...hotStages.slice(0, hotRotation)];
    try {
      for (let idx = 0; idx < orderedHotStages.length; idx += 1) {
        await orderedHotStages[idx](orderedHotStages.length - 1 - idx);
      }
    } finally {
      if (outerDeadlineMs !== undefined) {
        await kv.put(hotRotationKey, String((hotRotation + 1) % hotStages.length));
      }
    }
    finish();
    return { ran: true, mode: config.mode };
  }
  if (config.localStagingOnly) {
    // Local dev deliberately has no remote Catalog or proof. Keep its encrypted
    // hot source; never report a successful cold export or delete on hot age.
    if (hasTime()) {
      await attempt('reconcile', () =>
        writer.reconcileCorePublications({
          limit: 16,
          ...(outerDeadlineMs !== undefined ? { deadlineMs: outerDeadlineMs, clock } : {}),
        })
      );
    }
    finish();
    return { ran: true, mode: config.mode };
  }
  if (config.mode !== 'pipeline' && config.exportIntervalMinutes === null) {
    throw new Error('log_iceberg_schedule_invalid');
  }
  const retentionRange = logIcebergRetentionScopeKeyRange(config.tableUuid, config.generation);
  const dutyShareBudgetMs = (remainingStagesAfterThis: number): number => {
    if (outerDeadlineMs === undefined) return 10_000;
    const remainingOuterMs = Math.max(0, outerDeadlineMs - clock());
    const divisor = Math.max(1, remainingStagesAfterThis + 1);
    return Math.min(10_000, Math.max(1_000, Math.floor(remainingOuterMs / divisor)));
  };

  // Prepared publications must be reconciled even when this is not an export tick.
  const runReconcileStage = async (remainingStagesAfterThis: number): Promise<void> => {
    if (!hasTime()) return;
    const reconcileDeadlineMs =
      outerDeadlineMs !== undefined
        ? stageDeadline(dutyShareBudgetMs(remainingStagesAfterThis))
        : undefined;
    await attempt('reconcile', () =>
      writer.reconcileCorePublications({
        limit: 16,
        ...(reconcileDeadlineMs !== undefined ? { deadlineMs: reconcileDeadlineMs, clock } : {}),
      })
    );
  };

  const runIngestStage = async (remainingStagesAfterThis: number): Promise<void> => {
    if (!hasTime()) return;
    if (config.mode === 'pipeline') {
      await attempt('delivery', () => runLogIcebergDelivery(env));
      if (hasTime()) await attempt('retry_cleanup', () => runLogIcebergRetryCleanup(env));
      // Intents a dead writer left `preparing` with no publication: resumed or abandoned.
      if (hasTime()) await attempt('intent_reclaim', () => runLogIcebergIntentReclaim(env));
    } else if (
      config.exportIntervalMinutes !== null &&
      Math.floor(event.scheduledTime / 60000) % config.exportIntervalMinutes === 0
    ) {
      const exportDeadlineMs =
        outerDeadlineMs !== undefined
          ? stageDeadline(dutyShareBudgetMs(remainingStagesAfterThis))
          : undefined;
      await attempt('export', () =>
        exportDeadlineMs !== undefined
          ? runLogIcebergExport(env, { deadlineMs: exportDeadlineMs, clock })
          : runLogIcebergExport(env)
      );
    }
  };

  const runRetentionStage = async (remainingStagesAfterThis: number): Promise<void> => {
    if (!hasTime()) return;
    const key = `jobs:log-iceberg:retention-cursor:${config.generation}`;
    const after = (await kv.get(key)) ?? '';
    if (after !== '' && !/^[a-f0-9]{64}$/.test(after))
      throw new Error('log_iceberg_maintenance_cursor_invalid');
    const rawScopes = await admin.query<{
      id: string;
      tenant_id: string;
      scope_key?: string | null;
      config?: string | null;
      source_dataset?: string | null;
    }>(
      `SELECT id,tenant_id,scope_key,config FROM admin_jobs
       WHERE job_type='log_iceberg_retention' AND scope_key>=? AND scope_key<? AND scope_key NOT LIKE ? ESCAPE '!' AND id>?
       ORDER BY id LIMIT ?`,
      [retentionRange.lower, retentionRange.upper, '%\tsystem.snapshot!_gc', after, PAGE_SIZE],
      { consistencyClass: 'primary_required' }
    );
    const scopes: Scope[] = rawScopes.flatMap((row) => {
      const sourceDataset = extractRetentionScopeDataset(row);
      return sourceDataset
        ? [{ id: row.id, tenant_id: row.tenant_id, source_dataset: sourceDataset }]
        : [];
    });
    const deadline = stageDeadline(dutyShareBudgetMs(remainingStagesAfterThis));
    let visited = 0;
    let nextCursor = after;
    for (const scope of scopes) {
      if (clock() >= deadline) break;
      let stoppedByDeadline = false;
      await attempt('retention', async () => {
        for (let step = 0; step < STEPS; step++) {
          if (clock() >= deadline) {
            stoppedByDeadline = true;
            break;
          }
          const result =
            outerDeadlineMs !== undefined
              ? await runLogIcebergRetention(
                  env,
                  {
                    tenantId: scope.tenant_id,
                    sourceDataset: scope.source_dataset,
                  },
                  { deadlineMs: deadline, clock }
                )
              : await runLogIcebergRetention(env, {
                  tenantId: scope.tenant_id,
                  sourceDataset: scope.source_dataset,
                });
          if (result.complete) break;
          if (clock() >= deadline) {
            stoppedByDeadline = true;
            break;
          }
          if (!result.progressed) break;
        }
      });
      if (stoppedByDeadline) break;
      // A frozen or failing tenant must not starve all later scopes.
      visited++;
      nextCursor = scope.id;
    }
    if (visited === scopes.length && scopes.length < PAGE_SIZE) nextCursor = '';
    // Workers KV allows one write per key per second; checkpoint this idempotent
    // page once, rather than writing the cursor after every fast scope.
    await kv.put(key, nextCursor);
  };

  const runErasureStage = async (remainingStagesAfterThis: number): Promise<void> => {
    if (!hasTime()) return;
    const erasureDeadlineMs =
      outerDeadlineMs !== undefined
        ? stageDeadline(dutyShareBudgetMs(remainingStagesAfterThis))
        : undefined;
    await resumeSubjectErasures(env, admin, config.generation, attempt, {
      ...(erasureDeadlineMs !== undefined ? { deadlineMs: erasureDeadlineMs } : {}),
      clock,
    });
  };

  // Purge completion has an independent cursor and time budget, and participates in the full
  // stage rotation when `outerDeadlineMs` is set so neither a slow export/reconcile pass nor a
  // multi-step snapshot GC backlog can starve approved PII purge resumption.
  const runPiiPurgeStage = async (remainingStagesAfterThis: number): Promise<void> => {
    if (!hasTime()) return;
    const purgeKey = `jobs:log-iceberg:pii-scope-cursor:${config.generation}`;
    const purgeAfter = (await kv.get(purgeKey)) ?? '';
    if (purgeAfter !== '' && !/^[a-f0-9]{64}$/.test(purgeAfter))
      throw new Error('log_iceberg_maintenance_cursor_invalid');
    const rawPurgeScopes = await admin.query<{
      id: string;
      tenant_id: string;
      scope_key?: string | null;
      config?: string | null;
      source_dataset?: string | null;
    }>(
      `SELECT id,tenant_id,scope_key,config FROM admin_jobs
       WHERE job_type='log_iceberg_retention' AND scope_key>=? AND scope_key<? AND scope_key LIKE ? ESCAPE '!' AND id>?
       ORDER BY id LIMIT ?`,
      [retentionRange.lower, retentionRange.upper, '%\tpii.pii!_log', purgeAfter, PAGE_SIZE],
      { consistencyClass: 'primary_required' }
    );
    const purgeScopes: Scope[] = rawPurgeScopes.flatMap((row) => {
      const sourceDataset = extractRetentionScopeDataset(row);
      return sourceDataset
        ? [{ id: row.id, tenant_id: row.tenant_id, source_dataset: sourceDataset }]
        : [];
    });
    const purgeDeadline = stageDeadline(dutyShareBudgetMs(remainingStagesAfterThis));
    let purgeVisited = 0,
      nextPurge = purgeAfter;
    for (const scope of purgeScopes) {
      if (clock() >= purgeDeadline) break;
      let stoppedByDeadline = false;
      await attempt('pii_purge', async () => {
        const outcome = await resumePendingPiiPurges(
          env,
          config.generation,
          scope.tenant_id,
          purgeDeadline,
          clock
        );
        if (outcome.stoppedByDeadline) stoppedByDeadline = true;
        return outcome;
      });
      if (stoppedByDeadline) break;
      nextPurge = scope.id;
      purgeVisited++;
    }
    if (purgeVisited === purgeScopes.length && purgeScopes.length < PAGE_SIZE) nextPurge = '';
    await kv.put(purgeKey, nextPurge);
  };

  const runSnapshotStage = async (remainingStagesAfterThis: number): Promise<void> => {
    if (!hasTime()) return;
    await attempt('snapshot', async () => {
      // Bounded by time, not by the per-scope step count: one snapshot of a large table takes many
      // steps to inventory, so a backlog of snapshots needs every step the minute can spare.
      const allowed = (await snapshotMaintenanceSeconds(env)) * 1000;
      const now = clock();
      const uncappedSnapshotDeadline = Math.max(
        now + Math.min(allowed, SNAPSHOT_MINIMUM_MS),
        Math.min(now + allowed, started + SNAPSHOT_RUN_LIMIT_MS)
      );
      const outerCap =
        outerDeadlineMs !== undefined
          ? remainingStagesAfterThis > 0
            ? stageDeadline(dutyShareBudgetMs(remainingStagesAfterThis))
            : outerDeadlineMs
          : uncappedSnapshotDeadline;
      const snapshotDeadline = Math.min(outerCap, uncappedSnapshotDeadline);
      for (let step = 0; step < SNAPSHOT_STEPS && clock() < snapshotDeadline; step++) {
        const result = await runLogIcebergSnapshotMaintenance(env, {
          deadlineMs: snapshotDeadline,
          ...(outerDeadlineMs !== undefined ? { clock } : {}),
        });
        if (result.complete || !result.progressed) break;
      }
    });
  };

  const baseStages: Array<(remainingStagesAfterThis: number) => Promise<void>> = [
    runReconcileStage,
    runIngestStage,
    runRetentionStage,
    runErasureStage,
    runPiiPurgeStage,
    runSnapshotStage,
  ];
  let rotation = 0;
  const rotationKey = `jobs:log-iceberg:stage-rotation:${config.generation}`;
  if (outerDeadlineMs !== undefined) {
    const saved = await kv.get(rotationKey);
    rotation =
      saved !== null && saved !== '' && /^[0-9]+$/.test(saved)
        ? Number.parseInt(saved, 10) % baseStages.length
        : Math.floor(event.scheduledTime / DUTY_ROTATION_WINDOW_MS) % baseStages.length;
  }
  const orderedStages = [...baseStages.slice(rotation), ...baseStages.slice(0, rotation)];
  try {
    for (let idx = 0; idx < orderedStages.length; idx += 1) {
      await orderedStages[idx](orderedStages.length - 1 - idx);
    }
  } finally {
    if (outerDeadlineMs !== undefined) {
      await kv.put(rotationKey, String((rotation + 1) % baseStages.length));
    }
  }
  finish();
  return { ran: true, mode: config.mode };
}

/** Resume physical erasure independently of a caller keeping an HTTP request open. */
async function resumeSubjectErasures(
  env: Env,
  admin: ReturnType<typeof ensureDatabaseAdapter>,
  generation: string,
  attempt: (stage: string, run: () => Promise<unknown>) => Promise<void>,
  options?: { deadlineMs?: number; clock?: () => number }
): Promise<void> {
  const clock = options?.clock ?? (() => Date.now());
  if (options?.deadlineMs !== undefined && clock() >= options.deadlineMs) return;
  const kv = env.AUTHRIM_CONFIG;
  if (!kv) throw new Error('log_iceberg_maintenance_metadata_unavailable');
  const erasureKey = `jobs:log-iceberg:erasure-cursor:${generation}`;
  const erasureAfter = (await kv.get(erasureKey)) ?? '';
  if (erasureAfter !== '' && !/^[a-f0-9]{64}$/.test(erasureAfter))
    throw new Error('log_iceberg_maintenance_cursor_invalid');
  const erasures = await admin.query<{ id: string; tenant_id: string; subject_id: string }>(
    `SELECT id,tenant_id,subject_id FROM log_iceberg_governance
     WHERE governance_kind='subject_erasure' AND source_dataset='pii.pii_log' AND state<>'completed' AND id>?
     ORDER BY id LIMIT ?`,
    [erasureAfter, PAGE_SIZE],
    { consistencyClass: 'primary_required' }
  );
  const erasureDeadline =
    options?.deadlineMs !== undefined
      ? Math.min(options.deadlineMs, clock() + 10_000)
      : clock() + 10_000;
  let erasedVisited = 0;
  let nextErasureCursor = erasureAfter;
  for (const row of erasures) {
    if (clock() >= erasureDeadline) break;
    await attempt('erasure', () =>
      eraseLogIcebergSubject(env, {
        tenantId: row.tenant_id,
        sourceDataset: 'pii.pii_log',
        subjectId: row.subject_id,
      })
    );
    erasedVisited++;
    nextErasureCursor = row.id;
  }
  if (erasedVisited === erasures.length && erasures.length < PAGE_SIZE) nextErasureCursor = '';
  await kv.put(erasureKey, nextErasureCursor);
}

/** Keyset checkpoints advance past pending/failed operations and rotate stores;
 * an old compaction/DR pin must not starve the fifth purge or a later shard. */
export async function resumePendingPiiPurges(
  env: Env,
  generation: string,
  tenantId: string,
  deadline: number,
  clock: () => number = () => Date.now()
): Promise<{ failed: number; stoppedByDeadline?: boolean }> {
  if (clock() >= deadline) return { failed: 0, stoppedByDeadline: true };
  const kv = env.AUTHRIM_CONFIG;
  if (!kv) throw new Error('log_iceberg_maintenance_metadata_unavailable');
  const stores = (await accountStoreResolverFromEnv(env).activeSources(tenantId, 'tenant_pii'))
    .map((source) => ({ bindingRef: source.bindingRef, source: source.store }))
    .sort((a, b) => (a.bindingRef < b.bindingRef ? -1 : a.bindingRef > b.bindingRef ? 1 : 0));
  if (!stores.length) return { failed: 0 };
  const storeKey = `jobs:log-iceberg:pii-purge-store:${generation}:${tenantId}`;
  const afterStore = (await kv.get(storeKey)) ?? '';
  if (afterStore.length > 256) throw new Error('log_iceberg_maintenance_cursor_invalid');
  const store = stores.find((value) => value.bindingRef > afterStore) ?? stores[0];
  const key = `jobs:log-iceberg:pii-purge-cursor:${generation}:${tenantId}:${store.bindingRef}`;
  const raw = await kv.get(key);
  let afterTime = 0,
    afterId = '';
  if (raw) {
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      !('at' in value) ||
      typeof value.at !== 'number' ||
      !Number.isSafeInteger(value.at) ||
      value.at < 0 ||
      !('id' in value) ||
      typeof value.id !== 'string' ||
      !/^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})?$/.test(value.id) ||
      Object.keys(value).length !== 2
    )
      throw new Error('log_iceberg_maintenance_cursor_invalid');
    afterTime = value.at;
    afterId = value.id;
  }
  const pii = ensureDatabaseAdapter(store.source, 'log-iceberg-pii-purge-resume');
  const rows = await pii.query<{ id: string; user_id: string; created_at: number }>(
    `SELECT correlation_id AS id,state_key AS user_id,updated_at AS created_at
     FROM pii_coordination_state
     WHERE scope_id=? AND namespace='pii_log_purge' AND correlation_id IS NOT NULL
       AND (updated_at>? OR (updated_at=? AND correlation_id>?))
     ORDER BY updated_at,correlation_id LIMIT 4`,
    [tenantId, afterTime, afterTime, afterId],
    { consistencyClass: 'primary_required' }
  );
  const service = createAuditService({ env, piiSource: store.source });
  let visited = 0,
    failed = 0,
    stoppedByDeadline = false;
  for (const row of rows) {
    if (clock() >= deadline) {
      stoppedByDeadline = true;
      break;
    }
    try {
      const result = await service.resumePendingPIIPurge(tenantId, row.user_id, row.id);
      if (!result.success && !result.pending) failed++;
    } catch {
      failed++;
    }
    visited++;
    afterTime = row.created_at;
    afterId = row.id;
  }
  if (visited === rows.length && rows.length < 4) {
    afterTime = 0;
    afterId = '';
  }
  if (!stoppedByDeadline || visited > 0) {
    await kv.put(key, JSON.stringify({ at: afterTime, id: afterId }));
  }
  if (!stoppedByDeadline) {
    await kv.put(storeKey, store.bindingRef);
  }
  return stoppedByDeadline ? { failed, stoppedByDeadline: true } : { failed };
}
