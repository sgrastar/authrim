import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { resolveSqliteSnapshotBoundaryBackend } from '@authrim/ar-lib-core/services/tenant-portability/snapshot-boundary-table';
import {
  buildContractKey,
  deleteTenantExistsCache,
  requireDedicatedAdminDatabaseAdapter,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { plannedInstalledSqliteDatasetSources } from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import type { TenantBackupStepContext } from '@authrim/ar-lib-core/services/tenant-portability/operation-executor';
import { createPhase8SqliteInspectionPolicies } from '@authrim/ar-lib-core/services/tenant-portability/phase8-sqlite-references';
import {
  hasTenantDiscardRemaining,
  planTenantDiscard,
  runTenantDiscardPage,
  type TenantDiscardPlan,
} from '@authrim/ar-lib-core/services/tenant-portability/restore-target-discard';
import type { TenantBackupRestoreCleanupTarget } from '@authrim/ar-lib-core/services/tenant-portability/restore-target-cleanup';
import { decodeSqliteRestoreSequenceJobs } from '@authrim/ar-lib-core/services/tenant-portability/restore-sqlite-sequence';
import { invalidateSqliteRestoreTarget } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-restore-target';
import { readBackupSqliteSchemaDefinitions } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-schema-reader';
import type { BackupSchemaTable } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-schema-types';
import { parseValidationSummaryDocument } from '@authrim/ar-lib-core/services/tenant-portability/validation-index';
import {
  planPhase8InstalledSqliteResources,
  resolvePhase8SqlitePlanResources,
  type Phase8SqlitePlanResource,
} from './tenant-backup-phase8-plan-loader';

export const TENANT_BACKUP_IMPORT_DISCARD_LEASE_WAIT_MS = 210_000;
export const TENANT_BACKUP_IMPORT_DISCARD_PROJECTION_WAIT_MS = 17 * 60_000;

type Database = Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>;
type BlockerKind = 'legal_hold' | 'blocked_rows' | 'schema_changed';

export interface DiscardRow {
  first_seen_at: number;
  decision: 'none' | 'discard' | null;
  decided_at: number | null;
  schema_digests_json: string | null;
  settings_deleted_at: number | null;
  kv_sweep_json: string | null;
  blocker_kind: BlockerKind | null;
  blocker_json: string | null;
  updated_at: number;
}

interface RecordedTarget {
  targetId: string;
  resourceId: string;
  seedFingerprint: string;
}

interface Resource extends Phase8SqlitePlanResource {
  database: Database & Phase8SqlitePlanResource['database'];
  plan: TenantDiscardPlan;
  schema: readonly BackupSchemaTable[];
  planDigest: string;
}

export const TENANT_BACKUP_IMPORT_DISCARD_ERRORS: Readonly<Record<BlockerKind, string>> = {
  legal_hold: 'backup_import_cleanup_legal_hold',
  blocked_rows: 'backup_import_cleanup_blocked',
  schema_changed: 'backup_import_cleanup_schema_changed',
};

const SCHEMA_READER_SKIPPED_TABLES = [
  'tenant_backup_snapshots',
  'tenant_backup_preimages',
  'pii_snapshot_boundaries',
  'core_snapshot_boundaries',
  'admin_snapshot_boundaries',
  'control_backup_boundaries',
  'plugin_snapshot_boundaries',
  '_cf_METADATA',
  '_cf_KV',
];

const KV_KEYS_PER_PAGE = 100;
const KV_LIST_PAGES_PER_CALL = 10;
const CAS_ATTEMPTS = 12;

const LEASE = `EXISTS (SELECT 1 FROM tenant_backup_operations WHERE id=? AND tenant_id=?
  AND kind='import' AND state='cancelling' AND lease_owner=? AND fencing_token=?
  AND lease_expires_at>? AND updated_at<=?)`;

const unsupported = async (): Promise<never> => {
  throw new Error('backup_import_discard_policy_callback');
};

interface KvSweep {
  cursor: string | null;
  deleted: number;
  clean: boolean;
}

async function sweepKvPrefix(
  kv: KVNamespace | undefined,
  prefix: string,
  state: KvSweep
): Promise<KvSweep> {
  if (!kv || state.clean) return { cursor: null, deleted: 0, clean: true };
  let { cursor, deleted } = state;
  let deletedNow = 0;
  for (let page = 0; page < KV_LIST_PAGES_PER_CALL; page++) {
    const listed = await kv.list({ prefix, cursor: cursor ?? undefined, limit: KV_KEYS_PER_PAGE });
    await samlDrAll(listed.keys.map((key) => kv.delete(key.name)));
    deleted += listed.keys.length;
    deletedNow += listed.keys.length;
    if (listed.list_complete)
      return deleted === 0
        ? { cursor: null, deleted: 0, clean: true }
        : { cursor: null, deleted: 0, clean: false };
    cursor = listed.cursor;
    if (deletedNow >= KV_KEYS_PER_PAGE) break;
  }
  return { cursor, deleted, clean: false };
}

function parseDiscardState(raw: string | null | undefined): DiscardRow | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DiscardRow;
    if (!parsed || typeof parsed !== 'object' || !Number.isSafeInteger(parsed.first_seen_at))
      return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createTenantBackupImportDiscard(input: {
  env: Env;
  tenantKey: string;
  platform: Database;
  resolveCoreDefault(context: TenantBackupStepContext): Promise<Database>;
  now: () => number;
  resolveResources?: (
    context: TenantBackupStepContext
  ) => Promise<readonly Phase8SqlitePlanResource[]>;
}) {
  const { env, now } = input;
  let adminDatabase: Database | undefined;
  const admin: Database = {
    query: (...args) =>
      (adminDatabase ??= requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup')).query(...args),
    queryOne: (...args) =>
      (adminDatabase ??= requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup')).queryOne(
        ...args
      ),
    execute: (...args) =>
      (adminDatabase ??= requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup')).execute(
        ...args
      ),
  };
  const clock = () => {
    const timestamp = now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0)
      throw new Error('backup_import_discard_clock');
    return timestamp;
  };
  const leaseParams = (context: TenantBackupStepContext, timestamp: number) => [
    context.lease.operationId,
    context.lease.tenantId,
    context.lease.owner,
    context.lease.fencingToken,
    timestamp,
    timestamp,
  ];
  const authorize = async (context: TenantBackupStepContext) => {
    context.signal.throwIfAborted();
    if (!(await admin.queryOne(`SELECT 1 AS live WHERE ${LEASE}`, leaseParams(context, clock()))))
      throw new Error('backup_import_discard_fenced');
  };
  const load = async (context: TenantBackupStepContext): Promise<DiscardRow | null> => {
    const op = await admin.queryOne<{ discard_state_json: string | null }>(
      `SELECT discard_state_json FROM tenant_backup_operations WHERE id=? AND tenant_id=?`,
      [context.lease.operationId, context.lease.tenantId]
    );
    return parseDiscardState(op?.discard_state_json);
  };

  /** Writes of the discard state carry the cleanup lease and CAS in the same statement. */
  const updateState = async (
    context: TenantBackupStepContext,
    mutate: (current: DiscardRow, timestamp: number) => DiscardRow | null
  ): Promise<void> => {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const timestamp = clock();
      const op = await admin.queryOne<{ discard_state_json: string | null }>(
        `SELECT discard_state_json FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND kind='import' AND state='cancelling'
           AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
        leaseParams(context, timestamp)
      );
      if (!op) throw new Error('backup_import_discard_fenced');
      const current = parseDiscardState(op.discard_state_json);
      if (!current) throw new Error('backup_import_discard_fenced');
      const next = mutate(current, timestamp);
      if (!next) return;
      const result = await admin.execute(
        `UPDATE tenant_backup_operations SET discard_state_json=?
         WHERE id=? AND tenant_id=? AND kind='import' AND state='cancelling'
           AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
           AND discard_state_json=?`,
        [
          JSON.stringify({ ...next, updated_at: timestamp }),
          ...leaseParams(context, timestamp),
          op.discard_state_json,
        ]
      );
      if (!result.success) throw new Error('backup_import_discard_fenced');
      if (result.rowsAffected === 1) return;
    }
    throw new Error('backup_import_discard_fenced');
  };

  const block = async (
    context: TenantBackupStepContext,
    kind: BlockerKind,
    detail: Record<string, unknown>
  ): Promise<never> => {
    await updateState(context, (current) => ({
      ...current,
      blocker_kind: kind,
      blocker_json: JSON.stringify(detail),
    }));
    throw new Error(TENANT_BACKUP_IMPORT_DISCARD_ERRORS[kind]);
  };

  let resources:
    | { key: string; value: Promise<{ list: Resource[]; legalHoldsInBundle: number }> }
    | undefined;
  const loadResources = (context: TenantBackupStepContext) => {
    const key = `${context.lease.operationId}:${context.lease.owner}:${context.lease.fencingToken}`;
    if (resources?.key === key) return resources.value;
    const value = (async () => {
      await authorize(context);
      const planned = (
        input.resolveResources
          ? await input.resolveResources(context)
          : await resolvePhase8SqlitePlanResources(env, context.lease.tenantId, context.signal)
      ).map((resource) => ({ ...resource, database: resource.database as Resource['database'] }));
      const schemas = new Map<string, readonly BackupSchemaTable[]>();
      const datasets = await planPhase8InstalledSqliteResources(
        planned,
        context.signal,
        (resourceId, tables) => schemas.set(resourceId, tables)
      );
      const pinned = await Promise.all(
        planned.map(async (resource) => {
          const current = await readBackupSqliteSchemaDefinitions(
            resource.database,
            context.signal
          );
          const tablesSql = new Map(
            (
              JSON.parse(current.definitions) as {
                name: string;
                type: string;
                sql: string | null;
              }[]
            )
              .filter(({ type }) => type === 'table')
              .map(({ name, sql }) => [name, sql])
          );
          const read = schemas.get(resource.resourceId) ?? [];
          for (const name of SCHEMA_READER_SKIPPED_TABLES) tablesSql.delete(name);
          if (read.length !== tablesSql.size)
            throw new Error('backup_import_discard_schema_moving');
          for (const table of read)
            if (!tablesSql.has(table.name) || tablesSql.get(table.name) !== table.sql)
              throw new Error('backup_import_discard_schema_moving');
          return current.digest;
        })
      );
      const policies = new Map(
        createPhase8SqliteInspectionPolicies(datasets, {
          tenantKey: input.tenantKey,
          validateAdminEnvelope: unsupported,
          validatePhase8Envelope: unsupported,
          resolveAdminReference: unsupported,
          resolvePluginReference: unsupported,
          restoreHold: { write: unsupported, verify: unsupported },
        }).map((policy) => [policy.dataset.id, policy])
      );
      const list = planned.map((resource, index): Resource => {
        const schema = schemas.get(resource.resourceId);
        if (!schema) throw new Error('backup_import_discard_plan_invalid');
        return {
          ...resource,
          schema,
          planDigest: pinned[index],
          plan: planTenantDiscard({
            family: resource.family,
            schema,
            identity: { tenantId: context.lease.tenantId, tenantKey: input.tenantKey },
            datasets: datasets
              .filter((entry) =>
                plannedInstalledSqliteDatasetSources(entry).some(
                  ({ resourceId }) => resourceId === resource.resourceId
                )
              )
              .map((entry) => {
                const policy = policies.get(entry.dataset.id);
                if (!policy) throw new Error('backup_import_discard_plan_invalid');
                return {
                  id: entry.dataset.id,
                  kind: entry.dataset.kind,
                  capture: entry.capture,
                  partitions: entry.partitions,
                  tenantKey: policy.restoreTenantKey,
                  referenceOnly: policy.restoreDisposition === 'reference_only',
                  deferredColumns: policy.deferredColumns ?? [],
                };
              }),
          }),
        };
      });
      return { list, legalHoldsInBundle: 0 };
    })();
    resources = { key, value };
    value.catch(() => {
      if (resources?.value === value) resources = undefined;
    });
    return value;
  };

  /** The sealed restore plan's targets and its legal-hold count, read under the cleanup lease. */
  const sealedPlan = async (context: TenantBackupStepContext) => {
    const timestamp = clock();
    const head = await admin.queryOne<{ chain_digest: string }>(
      `SELECT p.digest_sha256 AS chain_digest FROM tenant_backup_operation_datasets p
      WHERE p.entry_kind='restore_plan_head' AND p.operation_id=? AND p.tenant_id=?
        AND p.state='sealed' AND ${LEASE}`,
      [context.lease.operationId, context.lease.tenantId, ...leaseParams(context, timestamp)]
    );
    if (!head) return null;
    const items = await admin.query<{ item_id: string; payload_json: string }>(
      `SELECT dataset_id AS item_id,payload_json FROM tenant_backup_operation_datasets
      WHERE entry_kind='restore_plan_item' AND operation_id=? AND tenant_id=?
        AND (dataset_id LIKE 'restore-target:%' OR dataset_id='sqlite-restore-sequence')
      ORDER BY ordinal`,
      [context.lease.operationId, context.lease.tenantId]
    );
    const targets: RecordedTarget[] = [];
    let legalHolds = 0;
    for (const item of items) {
      const payload = JSON.parse(item.payload_json) as Record<string, unknown>;
      if (item.item_id === 'sqlite-restore-sequence') {
        for (const job of decodeSqliteRestoreSequenceJobs(item.payload_json))
          if (job.datasetId === 'core.legal_holds') legalHolds += job.recordCount;
        continue;
      }
      if (
        payload.kind !== 'sqlite-restore-target' ||
        typeof payload.targetId !== 'string' ||
        typeof payload.resourceId !== 'string' ||
        typeof payload.seedFingerprint !== 'string' ||
        item.item_id !== `restore-target:${payload.targetId}`
      )
        throw new Error('backup_import_discard_plan_invalid');
      targets.push({
        targetId: payload.targetId,
        resourceId: payload.resourceId,
        seedFingerprint: payload.seedFingerprint,
      });
    }
    return { digest: head.chain_digest, targets, legalHolds };
  };

  const lifecycle = async (context: TenantBackupStepContext) => {
    const query = 'SELECT lifecycle_state FROM tenants WHERE id=?';
    const [platform, core] = await Promise.all([
      input.platform.queryOne<{ lifecycle_state: string }>(query, [context.lease.tenantId]),
      input
        .resolveCoreDefault(context)
        .then((database) =>
          database.queryOne<{ lifecycle_state: string }>(query, [context.lease.tenantId])
        ),
    ]);
    return { platform: platform?.lifecycle_state ?? null, core: core?.lifecycle_state ?? null };
  };
  const assertUnpublished = async (context: TenantBackupStepContext, discarding: boolean) => {
    const states = await lifecycle(context);
    const allowed = discarding ? ['provisioning', 'deleted'] : ['provisioning'];
    if (
      !states.platform ||
      !allowed.includes(states.platform) ||
      (states.core !== null && !allowed.includes(states.core))
    )
      throw new Error('backup_import_discard_tenant_published');
    return states;
  };

  const assertBlocker = (row: DiscardRow) => {
    if (row.blocker_kind) throw new Error(TENANT_BACKUP_IMPORT_DISCARD_ERRORS[row.blocker_kind]);
  };

  const prepare = async (context: TenantBackupStepContext): Promise<{ done: boolean }> => {
    await authorize(context);
    const timestamp = clock();
    const initial: DiscardRow = {
      first_seen_at: timestamp,
      decision: null,
      decided_at: null,
      schema_digests_json: null,
      settings_deleted_at: null,
      kv_sweep_json: null,
      blocker_kind: null,
      blocker_json: null,
      updated_at: timestamp,
    };
    await admin.execute(
      `UPDATE tenant_backup_operations SET discard_state_json=?
       WHERE id=? AND tenant_id=? AND kind='import' AND state='cancelling'
         AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
         AND discard_state_json IS NULL`,
      [JSON.stringify(initial), ...leaseParams(context, timestamp)]
    );
    const row = await load(context);
    if (!row) throw new Error('backup_import_discard_fenced');
    if (row.decision) {
      if (row.blocker_kind === 'legal_hold') assertBlocker(row);
      return { done: true };
    }
    await assertUnpublished(context, false);
    if (timestamp < row.first_seen_at + TENANT_BACKUP_IMPORT_DISCARD_LEASE_WAIT_MS)
      return { done: false };
    const plan = await sealedPlan(context);
    const databases = plan
      ? new Map(
          (input.resolveResources
            ? await input.resolveResources(context)
            : await resolvePhase8SqlitePlanResources(env, context.lease.tenantId, context.signal)
          ).map((resource) => [resource.resourceId, resource.database as Resource['database']])
        )
      : new Map<string, Resource['database']>();
    const written: RecordedTarget[] = [];
    for (const target of plan?.targets ?? []) {
      const database = databases.get(target.resourceId);
      if (!database) throw new Error('backup_import_discard_plan_invalid');
      const backend = await resolveSqliteSnapshotBoundaryBackend(database);
      const found =
        backend.mode === 'consolidated'
          ? await database.queryOne(
              `SELECT 1 AS found FROM "${backend.table}" WHERE boundary_kind='restore_target' AND operation_id=? AND tenant_id=? LIMIT 1`,
              [context.lease.operationId, context.lease.tenantId]
            )
          : await database.queryOne(
              'SELECT 1 AS found FROM tenant_backup_restore_targets WHERE operation_id=? AND tenant_id=? LIMIT 1',
              [context.lease.operationId, context.lease.tenantId]
            );
      if (found) written.push(target);
    }
    if (!plan || !written.length) {
      await updateState(context, (current, decidedTs) =>
        current.decision === null
          ? { ...current, decision: 'none', decided_at: decidedTs }
          : null
      );
      return { done: true };
    }
    const { list } = await loadResources(context);
    const byId = new Map(list.map((resource) => [resource.resourceId, resource]));
    const expiresAt = context.operation.lease_expires_at;
    if (!Number.isSafeInteger(expiresAt)) throw new Error('backup_import_discard_fenced');
    for (const target of written) {
      const resource = byId.get(target.resourceId);
      if (!resource) throw new Error('backup_import_discard_plan_invalid');
      await invalidateSqliteRestoreTarget({
        database: resource.database,
        identity: {
          id: target.targetId,
          tenantId: context.lease.tenantId,
          operationId: context.lease.operationId,
          resourceId: target.resourceId,
          planDigest: plan.digest,
          seedFingerprint: target.seedFingerprint,
        },
        lease: {
          owner: context.lease.owner,
          fencingToken: context.lease.fencingToken,
          expiresAt: expiresAt as number,
        },
        now: clock,
        authorize: () => authorize(context),
      });
    }
    const digests: Record<string, string> = {};
    for (const resource of list) {
      const current = await readBackupSqliteSchemaDefinitions(resource.database, context.signal);
      if (current.digest !== resource.planDigest)
        throw new Error('backup_import_discard_schema_moving');
      digests[resource.resourceId] = resource.planDigest;
    }
    const holds: string[] = [];
    let holdCount = 0;
    for (const resource of list) {
      if (!resource.schema.some(({ name }) => name === 'legal_holds')) continue;
      const rows = await resource.database.query<{ id: string }>(
        'SELECT id FROM legal_holds WHERE tenant_id=? ORDER BY id LIMIT 5',
        [context.lease.tenantId]
      );
      const count = await resource.database.queryOne<{ total: number }>(
        'SELECT count(*) AS total FROM legal_holds WHERE tenant_id=?',
        [context.lease.tenantId]
      );
      holds.push(...rows.map(({ id }) => id));
      holdCount += Number(count?.total ?? 0);
    }
    const bundleHoldIds: string[] = [];
    if (plan.legalHolds) {
      const opSummaryRow = await admin.queryOne<{ validation_summary_json: string | null }>(
        `SELECT validation_summary_json FROM tenant_backup_operations WHERE id=? AND tenant_id=?`,
        [context.lease.operationId, context.lease.tenantId]
      );
      const finalizedSessionId = parseValidationSummaryDocument(
        opSummaryRow?.validation_summary_json
      ).finalized?.session_id;
      if (finalizedSessionId) {
        for (const { record_id } of await admin.query<{ record_id: string }>(
          `SELECT DISTINCT r.record_key AS record_id
           FROM tenant_backup_operation_datasets r
           WHERE r.entry_kind='validation_record' AND r.operation_id=? AND r.tenant_id=?
             AND r.session_or_attempt_id=? AND r.dataset_id='core.legal_holds'
           ORDER BY r.record_key LIMIT 5`,
          [context.lease.operationId, context.lease.tenantId, finalizedSessionId]
        )) {
          const key = JSON.parse(record_id) as unknown;
          const id = Array.isArray(key) && Array.isArray(key[0]) ? key[0][1] : null;
          if (typeof id === 'string') bundleHoldIds.push(id);
        }
      }
    }
    const legalHold =
      holdCount || plan.legalHolds
        ? JSON.stringify({
            holdIds: holds.slice(0, 5),
            restoredHolds: holdCount,
            bundleHoldIds,
            bundleHolds: plan.legalHolds,
          })
        : null;
    await updateState(context, (current, decidedTs) =>
      current.decision === null
        ? {
            ...current,
            decision: 'discard',
            decided_at: decidedTs,
            schema_digests_json: JSON.stringify(digests),
            blocker_kind: legalHold ? 'legal_hold' : null,
            blocker_json: legalHold,
          }
        : null
    );
    if (legalHold) throw new Error(TENANT_BACKUP_IMPORT_DISCARD_ERRORS.legal_hold);
    return { done: true };
  };

  const decided = async (context: TenantBackupStepContext) => {
    let row = await load(context);
    if (!row?.decision) {
      if (!(await prepare(context)).done) return null;
      row = await load(context);
      if (!row?.decision) throw new Error('backup_import_discard_fenced');
    }
    if (row.blocker_kind === 'legal_hold') assertBlocker(row);
    return row;
  };

  const assertSchema = async (
    context: TenantBackupStepContext,
    row: DiscardRow,
    resource: Resource
  ): Promise<string> => {
    const recorded = (JSON.parse(row.schema_digests_json ?? '{}') as Record<string, unknown>)[
      resource.resourceId
    ];
    const current = await readBackupSqliteSchemaDefinitions(resource.database, context.signal);
    if (
      typeof recorded === 'string' &&
      recorded === current.digest &&
      recorded === resource.planDigest
    )
      return current.definitions;
    return block(context, 'schema_changed', { resourceId: resource.resourceId });
  };
  const clearRecoverable = async (context: TenantBackupStepContext, row: DiscardRow) => {
    if (row.blocker_kind === 'blocked_rows' || row.blocker_kind === 'schema_changed') {
      await updateState(context, (current) =>
        current.blocker_kind === 'blocked_rows' || current.blocker_kind === 'schema_changed'
          ? { ...current, blocker_kind: null, blocker_json: null }
          : null
      );
    }
  };

  const discardPage = async (
    context: TenantBackupStepContext,
    row: DiscardRow,
    resource: Resource
  ): Promise<boolean> => {
    const definitions = await assertSchema(context, row, resource);
    const result = await runTenantDiscardPage({
      database: resource.database,
      plan: resource.plan,
      authorize: () => authorize(context),
      signal: context.signal,
      schemaDefinitions: definitions,
    });
    await assertSchema(context, row, resource);
    if ('blocked' in result)
      await block(context, 'blocked_rows', {
        resourceId: resource.resourceId,
        table: result.blocked.table,
        reason: result.blocked.reason,
      });
    await clearRecoverable(context, row);
    return result.done;
  };

  const deleteConfigKv = async (tenantId: string) => {
    await samlDrAll([
      env.AUTHRIM_CONFIG?.delete(buildContractKey(env, 'tenant', tenantId)),
      env.AUTHRIM_CONFIG?.delete(`settings:tenant:${tenantId}:tenant`),
      env.AUTHRIM_CONFIG?.delete(`settings:tenant:${tenantId}:email-settings`),
      deleteTenantExistsCache(env.AUTHRIM_CONFIG, tenantId),
    ]);
  };
  const kvPrefixes = (tenantId: string) => [
    `settings:tenant:${tenantId}:`,
    `settings:client:${tenantId}:`,
  ];
  const kvSweeps = (row: DiscardRow, tenantId: string) => {
    const saved = JSON.parse(row.kv_sweep_json ?? '{}') as Record<string, KvSweep | undefined>;
    return kvPrefixes(tenantId).map(
      (prefix) => [prefix, saved[prefix] ?? { cursor: null, deleted: 0, clean: false }] as const
    );
  };
  const sweepSettingsKv = async (context: TenantBackupStepContext, row: DiscardRow) => {
    const next: Record<string, KvSweep> = {};
    for (const [prefix, state] of kvSweeps(row, context.lease.tenantId))
      next[prefix] = await sweepKvPrefix(env.SETTINGS, prefix, state);
    await updateState(context, (current) => ({
      ...current,
      kv_sweep_json: JSON.stringify(next),
    }));
    return Object.values(next).every(({ clean }) => clean);
  };

  const markDeleted = async (context: TenantBackupStepContext) => {
    await authorize(context);
    const sql =
      "UPDATE tenants SET lifecycle_state='deleted', updated_at=? WHERE id=? AND lifecycle_state IN ('provisioning','deleted')";
    const seconds = Math.floor(clock() / 1000);
    await input.platform.execute(sql, [seconds, context.lease.tenantId]);
    await (await input.resolveCoreDefault(context)).execute(sql, [seconds, context.lease.tenantId]);
    const states = await lifecycle(context);
    if (states.platform !== 'deleted' || (states.core !== null && states.core !== 'deleted'))
      throw new Error('backup_import_discard_tenant_published');
  };

  return {
    prepare,

    async cleanupTarget(
      context: TenantBackupStepContext,
      target: Readonly<TenantBackupRestoreCleanupTarget>
    ): Promise<{ done: boolean }> {
      const row = await decided(context);
      if (!row) return { done: false };
      if (row.decision === 'none') return { done: true };
      await assertUnpublished(context, true);
      const resource = (await loadResources(context)).list.find(
        ({ resourceId }) => resourceId === target.resourceId
      );
      if (!resource) throw new Error('backup_import_discard_plan_invalid');
      return { done: await discardPage(context, row, resource) };
    },

    async cleanupAdditional(context: TenantBackupStepContext): Promise<{ done: boolean }> {
      const row = await decided(context);
      if (!row) return { done: false };
      if (row.decision === 'none') return { done: true };
      const timestamp = clock();
      if (
        row.settings_deleted_at !== null &&
        timestamp < row.settings_deleted_at + TENANT_BACKUP_IMPORT_DISCARD_PROJECTION_WAIT_MS
      )
        return { done: false };
      await assertUnpublished(context, true);
      const { list } = await loadResources(context);
      for (const resource of list)
        if (await hasTenantDiscardRemaining(resource.database, resource.plan))
          if (!(await discardPage(context, row, resource))) return { done: false };
      if (row.blocker_kind) {
        for (const resource of list) await assertSchema(context, row, resource);
        await clearRecoverable(context, row);
      }
      if (row.settings_deleted_at === null) {
        await updateState(context, (current) =>
          current.settings_deleted_at === null
            ? { ...current, settings_deleted_at: timestamp }
            : null
        );
        await markDeleted(context);
        await deleteConfigKv(context.lease.tenantId);
        return { done: false };
      }
      await markDeleted(context);
      await deleteConfigKv(context.lease.tenantId);
      return { done: await sweepSettingsKv(context, row) };
    },

    async assertClean(context: TenantBackupStepContext): Promise<void> {
      const row = await load(context);
      if (!row?.decision) throw new Error('backup_import_discard_incomplete');
      if (row.decision === 'none') return;
      assertBlocker(row);
      if (
        row.settings_deleted_at === null ||
        clock() < row.settings_deleted_at + TENANT_BACKUP_IMPORT_DISCARD_PROJECTION_WAIT_MS
      )
        throw new Error('backup_import_discard_incomplete');
      const states = await lifecycle(context);
      if (states.platform !== 'deleted' || (states.core !== null && states.core !== 'deleted'))
        throw new Error('backup_import_discard_incomplete');
      for (const resource of (await loadResources(context)).list)
        if (await hasTenantDiscardRemaining(resource.database, resource.plan))
          throw new Error('backup_import_discard_incomplete');
      if (kvSweeps(row, context.lease.tenantId).some(([, state]) => !state.clean))
        throw new Error('backup_import_discard_incomplete');
    },
  };
}
