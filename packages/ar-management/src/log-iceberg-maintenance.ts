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
import { resolveTenantAssignedDatabaseSourcesFromRegistry } from '@authrim/ar-lib-core';
import { createAuditService } from '@authrim/ar-lib-core/services/audit/index';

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
  env: Env
): Promise<{ ran: boolean; mode?: 'pipeline' | 'scheduled' }> {
  if (event.cron !== '* * * * *') return { ran: false };
  const started = Date.now();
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
    const from = Date.now();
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
      stageMs[stage] = (stageMs[stage] ?? 0) + (Date.now() - from);
    }
  };
  const finish = () => {
    const details = { totalMs: Date.now() - started, stageMs, failures, deferred };
    const log = createLogger().module('LOG-ARCHIVE-MAINTENANCE');
    if (!failed) return log.info('Log archive maintenance run completed', details);
    log.warn('Log archive maintenance run had failed stages', details);
    throw new Error('log_iceberg_maintenance_deferred');
  };
  // Prepared publications must be reconciled even when this is not an export tick.
  await attempt('reconcile', () => writer.reconcileCorePublications({ limit: 16 }));
  if (config.hotOnly) {
    // Hot-only has no remote archive: no export, retention scan or snapshot GC. Its records are
    // Admin database rows, so every deletion duty is database-local and runs here: expiry by the
    // record's own expiry (never by hot age), requested tenant purges and subject erasures.
    // The PII purge resume is not run: it is driven by the remote retention jobs, which hot-only
    // does not keep; an erasure it started still completes through the erasure stage.
    await attempt('expiry', () =>
      runLogIcebergHotOnlyExpiry(env, { deadline: Date.now() + 10_000 })
    );
    await attempt('tenant_purge', () =>
      runLogIcebergHotOnlyTenantPurge(env, { deadline: Date.now() + 10_000 })
    );
    // Completed purges and erasures are re-verified in rotation for good, each with its own
    // deadline after the requested work, so neither starves the other: a writer that was
    // mid-commit when a fence committed can leave a record that only appears after completion.
    await attempt('tenant_purge_reverify', () =>
      runLogIcebergHotOnlyTenantPurgeReverification(env, {
        deadline: Date.now() + REVERIFY_BUDGET_MS,
      })
    );
    await resumeSubjectErasures(env, admin, config.generation, attempt);
    await attempt('erasure_reverify', () =>
      runLogIcebergHotOnlySubjectErasureReverification(env, {
        deadline: Date.now() + REVERIFY_BUDGET_MS,
      })
    );
    finish();
    return { ran: true, mode: config.mode };
  }
  if (config.localStagingOnly) {
    // Local dev deliberately has no remote Catalog or proof. Keep its encrypted
    // hot source; never report a successful cold export or delete on hot age.
    finish();
    return { ran: true, mode: config.mode };
  }
  if (config.mode === 'pipeline') {
    await attempt('delivery', () => runLogIcebergDelivery(env));
    await attempt('retry_cleanup', () => runLogIcebergRetryCleanup(env));
    // Intents a dead writer left `preparing` with no publication: resumed or abandoned.
    await attempt('intent_reclaim', () => runLogIcebergIntentReclaim(env));
  } else {
    if (config.exportIntervalMinutes === null) throw new Error('log_iceberg_schedule_invalid');
    if (Math.floor(event.scheduledTime / 60000) % config.exportIntervalMinutes === 0)
      await attempt('export', () => runLogIcebergExport(env));
  }
  const key = `jobs:log-iceberg:retention-cursor:${config.generation}`;
  const after = (await env.AUTHRIM_CONFIG.get(key)) ?? '';
  if (after !== '' && !/^[a-f0-9]{64}$/.test(after))
    throw new Error('log_iceberg_maintenance_cursor_invalid');
  const retentionRange = logIcebergRetentionScopeKeyRange(config.tableUuid, config.generation);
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
  const deadline = Date.now() + 10000;
  let visited = 0;
  let nextCursor = after;
  for (const scope of scopes) {
    if (Date.now() >= deadline) break;
    await attempt('retention', async () => {
      for (let step = 0; step < STEPS && Date.now() < deadline; step++) {
        const result = await runLogIcebergRetention(env, {
          tenantId: scope.tenant_id,
          sourceDataset: scope.source_dataset,
        });
        if (result.complete || !result.progressed) break;
      }
    });
    // A frozen or failing tenant must not starve all later scopes.
    visited++;
    nextCursor = scope.id;
  }
  if (visited === scopes.length && scopes.length < PAGE_SIZE) nextCursor = '';
  // Workers KV allows one write per key per second; checkpoint this idempotent
  // page once, rather than writing the cursor after every fast scope.
  await env.AUTHRIM_CONFIG.put(key, nextCursor);
  await resumeSubjectErasures(env, admin, config.generation, attempt);
  await attempt('snapshot', async () => {
    // Bounded by time, not by the per-scope step count: one snapshot of a large table takes many
    // steps to inventory, so a backlog of snapshots needs every step the minute can spare.
    const allowed = (await snapshotMaintenanceSeconds(env)) * 1000;
    const now = Date.now();
    const snapshotDeadline = Math.max(
      now + Math.min(allowed, SNAPSHOT_MINIMUM_MS),
      Math.min(now + allowed, started + SNAPSHOT_RUN_LIMIT_MS)
    );
    for (let step = 0; step < SNAPSHOT_STEPS && Date.now() < snapshotDeadline; step++) {
      const result = await runLogIcebergSnapshotMaintenance(env);
      if (result.complete || !result.progressed) break;
    }
  });
  // Purge completion has an independent cursor and time budget: a long TTL
  // rewrite must not prevent approved PII intents from ever being resumed.
  const purgeKey = `jobs:log-iceberg:pii-scope-cursor:${config.generation}`;
  const purgeAfter = (await env.AUTHRIM_CONFIG.get(purgeKey)) ?? '';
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
  const purgeDeadline = Date.now() + 10000;
  let purgeVisited = 0,
    nextPurge = purgeAfter;
  for (const scope of purgeScopes) {
    if (Date.now() >= purgeDeadline) break;
    await attempt('pii_purge', () =>
      resumePendingPiiPurges(env, config.generation, scope.tenant_id, purgeDeadline)
    );
    nextPurge = scope.id;
    purgeVisited++;
  }
  if (purgeVisited === purgeScopes.length && purgeScopes.length < PAGE_SIZE) nextPurge = '';
  await env.AUTHRIM_CONFIG.put(purgeKey, nextPurge);
  finish();
  return { ran: true, mode: config.mode };
}

/** Resume physical erasure independently of a caller keeping an HTTP request open. */
async function resumeSubjectErasures(
  env: Env,
  admin: ReturnType<typeof ensureDatabaseAdapter>,
  generation: string,
  attempt: (stage: string, run: () => Promise<unknown>) => Promise<void>
): Promise<void> {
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
  const erasureDeadline = Date.now() + 10_000;
  let erasedVisited = 0;
  let nextErasureCursor = erasureAfter;
  for (const row of erasures) {
    if (Date.now() >= erasureDeadline) break;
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
  deadline: number
): Promise<{ failed: number }> {
  const kv = env.AUTHRIM_CONFIG;
  if (!kv) throw new Error('log_iceberg_maintenance_metadata_unavailable');
  const stores = (
    await resolveTenantAssignedDatabaseSourcesFromRegistry(env, {
      tenantId,
      role: 'tenant_pii',
      dataRole: 'tenant_pii',
      maxStores: 32,
      concurrency: 4,
    })
  ).sort((a, b) => (a.bindingRef < b.bindingRef ? -1 : a.bindingRef > b.bindingRef ? 1 : 0));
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
    failed = 0;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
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
  await kv.put(key, JSON.stringify({ at: afterTime, id: afterId }));
  await kv.put(storeKey, store.bindingRef);
  return { failed };
}
