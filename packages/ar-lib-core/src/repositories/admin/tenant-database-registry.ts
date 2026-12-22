import type { DatabaseAdapter } from '../../db/adapter';

export type TenantDatabaseRole = 'tenant_core' | 'tenant_pii' | 'tenant_audit' | 'tenant_custom';
export type TenantDatabaseProvider = 'd1' | 'hyperdrive' | 'postgres' | 'mysql' | 'custom';
export type TenantDatabaseStatus =
  | 'requested'
  | 'provisioning'
  | 'ready'
  | 'active'
  | 'degraded'
  | 'degraded_pending_snapshot'
  | 'restored_pending'
  | 'failed'
  | 'disabled'
  | 'retired'
  | 'deleting'
  | 'deleted';
export type TenantDatabaseActivePointerStatus = 'active' | 'degraded_pending_snapshot' | 'disabled';
export type TenantDatabaseStatsWarningState = 'ok' | 'warning' | 'strong_warning';
export type TenantDatabaseD1FileSizeStatus = 'fresh' | 'stale' | 'unknown' | 'unavailable';

export interface TenantDatabaseRegistryKey {
  tenant_id: string;
  role: TenantDatabaseRole;
  generation: number;
  shard_group?: string;
  shard_index?: number;
}

/**
 * Runtime-facing database assignment.
 *
 * This table is the source of truth used by workers to resolve the active
 * database binding for a tenant. It intentionally does not model free capacity;
 * desired resources, placement ownership, and capacity are controlled by the Control Worker.
 */
export interface TenantDatabaseRegistryRow extends Required<TenantDatabaseRegistryKey> {
  provider: TenantDatabaseProvider;
  database_id: string | null;
  database_name: string | null;
  binding_ref: string | null;
  connection_ref: string | null;
  schema_version: number;
  status: TenantDatabaseStatus;
  shard_count: number;
  shard_key_strategy: string;
  worker_shard: string | null;
  compute_shard?: string | null;
  is_active_pointer?: number;
  pointer_status?: TenantDatabaseActivePointerStatus | null;
  runtime_generation?: number;
  warning_state?: TenantDatabaseStatsWarningState;
  latest_stats_json?: string | null;
  latest_probe_json?: string | null;
  deployment_target: string | null;
  region_hint: string | null;
  jurisdiction: string | null;
  signature: string | null;
  signature_key_id: string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
}

export interface TenantDatabaseRegistryInput extends TenantDatabaseRegistryKey {
  provider: TenantDatabaseProvider;
  database_id?: string | null;
  database_name?: string | null;
  binding_ref?: string | null;
  connection_ref?: string | null;
  schema_version?: number;
  status?: TenantDatabaseStatus;
  shard_count?: number;
  shard_key_strategy?: string;
  worker_shard?: string | null;
  deployment_target?: string | null;
  region_hint?: string | null;
  jurisdiction?: string | null;
  signature?: string | null;
  signature_key_id?: string | null;
  metadata_json?: string | null;
  actor_id?: string | null;
}

export interface TenantDatabaseActivePointer {
  tenant_id: string;
  role: TenantDatabaseRole;
  shard_group: string;
  generation: number;
  shard_count: number;
  shard_key_strategy: string;
  runtime_generation: number;
  status: TenantDatabaseActivePointerStatus;
  updated_at: string;
  updated_by: string | null;
  metadata_json: string | null;
}

export interface TenantDatabaseActivePointerInput {
  tenant_id: string;
  role: TenantDatabaseRole;
  shard_group?: string;
  generation: number;
  shard_count?: number;
  shard_key_strategy?: string;
  runtime_generation?: number;
  status?: TenantDatabaseActivePointerStatus;
  updated_by?: string | null;
  metadata_json?: string | null;
}

export type TenantRuntimeCacheNamespace =
  | 'settings'
  | 'policy'
  | 'runtime_registry'
  | 'identity_core'
  | 'identity_pii'
  | 'clients'
  | 'consent'
  | 'rebac'
  | 'flow_runtime';

export interface TenantRuntimeCacheGenerationRow {
  tenant_id: string;
  cache_namespace: TenantRuntimeCacheNamespace;
  generation: number;
  updated_at: string;
  updated_by: string | null;
  metadata_json: string | null;
}

export interface TenantRuntimeCacheGenerationInput {
  tenant_id: string;
  cache_namespace: TenantRuntimeCacheNamespace;
  generation: number;
  updated_by?: string | null;
  metadata_json?: string | null;
}

export type TenantRuntimeRegistrySnapshotScope = 'tenant' | 'deployment_target';
export type TenantRuntimeRegistrySnapshotStatus = 'active' | 'superseded' | 'expired' | 'invalid';

export interface TenantRuntimeRegistrySnapshotRow {
  tenant_id: string;
  snapshot_scope: TenantRuntimeRegistrySnapshotScope;
  deployment_target: string;
  runtime_generation: number;
  backend_provider: 'd1' | 'postgres';
  placement_policy: 'shared_pool' | 'tenant_exclusive';
  placement_policy_generation: number;
  snapshot_version: number;
  status: TenantRuntimeRegistrySnapshotStatus;
  object_ref: string | null;
  published_at: string;
  expires_at: string;
  signature: string | null;
  signature_key_id: string | null;
  metadata_json: string | null;
}

export interface TenantRuntimeRegistrySnapshotInput {
  tenant_id: string;
  snapshot_scope?: TenantRuntimeRegistrySnapshotScope;
  deployment_target?: string;
  runtime_generation: number;
  backend_provider: 'd1' | 'postgres';
  placement_policy: 'shared_pool' | 'tenant_exclusive';
  placement_policy_generation: number;
  snapshot_version?: number;
  status?: TenantRuntimeRegistrySnapshotStatus;
  object_ref?: string | null;
  published_at: string;
  expires_at: string;
  signature?: string | null;
  signature_key_id?: string | null;
  metadata_json?: string | null;
}

export interface TenantDatabaseStatsKey {
  tenant_id: string;
  role: TenantDatabaseRole;
  generation: number;
  shard_group?: string;
  shard_index?: number;
}

export interface TenantDatabaseStatsRow extends Required<TenantDatabaseStatsKey> {
  account_count: number | null;
  active_user_count: number | null;
  active_pending_user_count: number | null;
  d1_file_size_bytes: number | null;
  d1_file_size_checked_at: string | null;
  d1_file_size_status: TenantDatabaseD1FileSizeStatus;
  table_size_estimate_json: string | null;
  row_count_estimate_json: string | null;
  warning_state: TenantDatabaseStatsWarningState;
  warning_reasons_json: string | null;
  stats_checked_at: string;
  updated_at: string;
}

export interface TenantDatabaseStatsInput extends TenantDatabaseStatsKey {
  account_count?: number | null;
  active_user_count?: number | null;
  active_pending_user_count?: number | null;
  d1_file_size_bytes?: number | null;
  d1_file_size_checked_at?: string | null;
  d1_file_size_status?: TenantDatabaseD1FileSizeStatus;
  table_size_estimate_json?: string | null;
  row_count_estimate_json?: string | null;
  warning_state?: TenantDatabaseStatsWarningState;
  warning_reasons_json?: string | null;
  stats_checked_at: string;
}

export interface TenantDatabaseStatsSummary {
  active_tenant_core_databases: number;
  stats_rows: number;
  missing_stats_count: number;
  stale_stats_count: number;
  warning_count: number;
  strong_warning_count: number;
  stale_file_size_count: number;
  unavailable_file_size_count: number;
}

const ALLOWED_RUNTIME_CACHE_NAMESPACES: ReadonlySet<string> = new Set<TenantRuntimeCacheNamespace>([
  'settings',
  'policy',
  'runtime_registry',
  'identity_core',
  'identity_pii',
  'clients',
  'consent',
  'rebac',
  'flow_runtime',
]);

function assertValidRuntimeCacheNamespace(
  value: string
): asserts value is TenantRuntimeCacheNamespace {
  if (!ALLOWED_RUNTIME_CACHE_NAMESPACES.has(value)) {
    throw new Error(`tenant_runtime_cache_namespace_invalid:${value}`);
  }
}

function assertValidRuntimeCacheGenerationValue(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error('tenant_runtime_cache_generation_invalid');
  }
}

function normalizeShardGroup(value: string | undefined): string {
  return value?.trim() || 'default';
}

function normalizeShardIndex(value: number | undefined): number {
  return value ?? 0;
}

function nowIso(): string {
  return new Date().toISOString();
}

type RawTenantDatabaseRegistryRow = Omit<TenantDatabaseRegistryRow, 'worker_shard'> & {
  worker_shard?: string | null;
  compute_shard?: string | null;
};

function normalizeRegistryRow(
  row: RawTenantDatabaseRegistryRow | null
): TenantDatabaseRegistryRow | null {
  if (!row) return null;
  if ('worker_shard' in row && row.worker_shard !== undefined) {
    return row as TenantDatabaseRegistryRow;
  }
  return {
    ...(row as Omit<TenantDatabaseRegistryRow, 'worker_shard'>),
    worker_shard: row.worker_shard ?? row.compute_shard ?? null,
  };
}

function normalizeRegistryRows(rows: RawTenantDatabaseRegistryRow[]): TenantDatabaseRegistryRow[] {
  if (rows.every((row) => 'worker_shard' in row && row.worker_shard !== undefined)) {
    return rows as TenantDatabaseRegistryRow[];
  }
  return rows.map((row) => normalizeRegistryRow(row)!);
}

const RAW_CACHE_METADATA_KEY = '__raw_metadata_json';

function encodeCacheGenerationValueJson(metadataJson: string | null | undefined): string | null {
  if (metadataJson === null || metadataJson === undefined) {
    return null;
  }
  try {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !(RAW_CACHE_METADATA_KEY in (parsed as Record<string, unknown>))
    ) {
      return metadataJson;
    }
  } catch {
    // Non-object string preserved via wrapper so admin_coordination_state CHECK passes.
  }
  return JSON.stringify({ [RAW_CACHE_METADATA_KEY]: metadataJson });
}

function decodeCacheGenerationMetadataJson(valueJson: string | null | undefined): string | null {
  if (valueJson === null || valueJson === undefined) {
    return null;
  }
  try {
    const parsed = JSON.parse(valueJson) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>)[RAW_CACHE_METADATA_KEY] === 'string'
    ) {
      return (parsed as Record<string, unknown>)[RAW_CACHE_METADATA_KEY] as string;
    }
  } catch {
    // Fall through and return raw string.
  }
  return valueJson;
}

interface RawCoordinationCacheGenerationRow {
  scope_id?: string;
  state_key?: string;
  epoch_or_version?: number;
  correlation_id?: string | null;
  value_json?: string | null;
  lease_owner?: string | null;
  updated_at?: number | string;
  tenant_id?: string;
  cache_namespace?: TenantRuntimeCacheNamespace;
  generation?: number;
  updated_by?: string | null;
  metadata_json?: string | null;
}

function decodeCacheGenerationRow(
  row: RawCoordinationCacheGenerationRow | null
): TenantRuntimeCacheGenerationRow | null {
  if (!row) return null;
  if (
    typeof row.tenant_id === 'string' &&
    typeof row.cache_namespace === 'string' &&
    typeof row.generation === 'number' &&
    typeof row.updated_at === 'string'
  ) {
    return row as TenantRuntimeCacheGenerationRow;
  }
  if (typeof row.scope_id !== 'string' || typeof row.state_key !== 'string') {
    return null;
  }
  const updatedAtIso =
    typeof row.correlation_id === 'string' && row.correlation_id.length > 0
      ? row.correlation_id
      : typeof row.updated_at === 'number'
        ? new Date(row.updated_at).toISOString()
        : String(row.updated_at ?? '');
  return {
    tenant_id: row.scope_id,
    cache_namespace: row.state_key as TenantRuntimeCacheNamespace,
    generation: Number(row.epoch_or_version ?? 0),
    updated_at: updatedAtIso,
    updated_by: row.lease_owner ?? null,
    metadata_json: decodeCacheGenerationMetadataJson(row.value_json),
  };
}

interface RawRegistryStatsQueryRow {
  tenant_id: string;
  role: TenantDatabaseRole;
  generation: number;
  shard_group: string;
  shard_index: number;
  warning_state?: TenantDatabaseStatsWarningState;
  latest_stats_json?: string | null;
  updated_at: string;
  stats_checked_at?: string;
}

function decodeStatsRow(row: RawRegistryStatsQueryRow | null): TenantDatabaseStatsRow | null {
  if (!row) return null;
  if (typeof row.stats_checked_at === 'string') {
    return row as unknown as TenantDatabaseStatsRow;
  }
  if (!row.latest_stats_json) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.latest_stats_json) as Partial<TenantDatabaseStatsRow>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.stats_checked_at !== 'string') {
      return null;
    }
    return {
      tenant_id: row.tenant_id,
      role: row.role,
      generation: row.generation,
      shard_group: row.shard_group,
      shard_index: row.shard_index,
      account_count: parsed.account_count ?? null,
      active_user_count: parsed.active_user_count ?? null,
      active_pending_user_count: parsed.active_pending_user_count ?? null,
      d1_file_size_bytes: parsed.d1_file_size_bytes ?? null,
      d1_file_size_checked_at: parsed.d1_file_size_checked_at ?? null,
      d1_file_size_status: parsed.d1_file_size_status ?? 'unknown',
      table_size_estimate_json: parsed.table_size_estimate_json ?? null,
      row_count_estimate_json: parsed.row_count_estimate_json ?? null,
      warning_state: row.warning_state ?? parsed.warning_state ?? 'ok',
      warning_reasons_json: parsed.warning_reasons_json ?? null,
      stats_checked_at: parsed.stats_checked_at,
      updated_at: parsed.updated_at ?? row.updated_at,
    };
  } catch {
    return null;
  }
}

export class TenantDatabaseRegistryRepository {
  constructor(private readonly adapter: DatabaseAdapter) {}

  async upsertRegistryRow(input: TenantDatabaseRegistryInput): Promise<TenantDatabaseRegistryRow> {
    const shardGroup = normalizeShardGroup(input.shard_group);
    const shardIndex = normalizeShardIndex(input.shard_index);
    const now = nowIso();
    const existing = await this.getRegistryRow({
      tenant_id: input.tenant_id,
      role: input.role,
      generation: input.generation,
      shard_group: shardGroup,
      shard_index: shardIndex,
    });

    if (existing) {
      await this.adapter.execute(
        `UPDATE tenant_database_registry
            SET provider = ?, database_id = ?, database_name = ?, binding_ref = ?,
                connection_ref = ?, schema_version = ?, status = ?, shard_count = ?,
                shard_key_strategy = ?, compute_shard = ?, deployment_target = ?,
                region_hint = ?, jurisdiction = ?, signature = ?, signature_key_id = ?,
                metadata_json = ?, updated_at = ?, updated_by = ?
          WHERE tenant_id = ? AND role = ? AND generation = ?
            AND shard_group = ? AND shard_index = ?`,
        [
          input.provider,
          input.database_id === undefined ? existing.database_id : input.database_id,
          input.database_name === undefined ? existing.database_name : input.database_name,
          input.binding_ref === undefined ? existing.binding_ref : input.binding_ref,
          input.connection_ref === undefined ? existing.connection_ref : input.connection_ref,
          input.schema_version ?? existing.schema_version,
          input.status ?? existing.status,
          input.shard_count ?? existing.shard_count,
          input.shard_key_strategy ?? existing.shard_key_strategy,
          input.worker_shard === undefined ? existing.worker_shard : input.worker_shard,
          input.deployment_target === undefined
            ? existing.deployment_target
            : input.deployment_target,
          input.region_hint === undefined ? existing.region_hint : input.region_hint,
          input.jurisdiction === undefined ? existing.jurisdiction : input.jurisdiction,
          input.signature === undefined ? existing.signature : input.signature,
          input.signature_key_id === undefined ? existing.signature_key_id : input.signature_key_id,
          input.metadata_json === undefined ? existing.metadata_json : input.metadata_json,
          now,
          input.actor_id ?? null,
          input.tenant_id,
          input.role,
          input.generation,
          shardGroup,
          shardIndex,
        ]
      );
    } else {
      await this.adapter.execute(
        `INSERT INTO tenant_database_registry (
           tenant_id, role, generation, shard_group, shard_index, provider,
           database_id, database_name, binding_ref, connection_ref, schema_version,
           status, shard_count, shard_key_strategy, compute_shard, deployment_target,
           region_hint, jurisdiction, signature, signature_key_id, metadata_json,
           created_at, updated_at, created_by, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.tenant_id,
          input.role,
          input.generation,
          shardGroup,
          shardIndex,
          input.provider,
          input.database_id ?? null,
          input.database_name ?? null,
          input.binding_ref ?? null,
          input.connection_ref ?? null,
          input.schema_version ?? 1,
          input.status ?? 'requested',
          input.shard_count ?? 1,
          input.shard_key_strategy ?? 'none',
          input.worker_shard ?? null,
          input.deployment_target ?? null,
          input.region_hint ?? null,
          input.jurisdiction ?? null,
          input.signature ?? null,
          input.signature_key_id ?? null,
          input.metadata_json ?? null,
          now,
          now,
          input.actor_id ?? null,
          input.actor_id ?? null,
        ]
      );
    }

    const saved = await this.getRegistryRow({
      tenant_id: input.tenant_id,
      role: input.role,
      generation: input.generation,
      shard_group: shardGroup,
      shard_index: shardIndex,
    });
    if (!saved) {
      throw new Error('tenant_database_registry_upsert_failed');
    }
    return saved;
  }

  async getRegistryRow(key: TenantDatabaseRegistryKey): Promise<TenantDatabaseRegistryRow | null> {
    const row = await this.adapter.queryOne<RawTenantDatabaseRegistryRow>(
      `SELECT * FROM tenant_database_registry
        WHERE tenant_id = ? AND role = ? AND generation = ?
          AND shard_group = ? AND shard_index = ?`,
      [
        key.tenant_id,
        key.role,
        key.generation,
        normalizeShardGroup(key.shard_group),
        normalizeShardIndex(key.shard_index),
      ]
    );
    return normalizeRegistryRow(row);
  }

  async updateRegistryStatus(
    key: TenantDatabaseRegistryKey,
    status: TenantDatabaseStatus,
    actorId: string | null = null
  ): Promise<void> {
    await this.adapter.execute(
      `UPDATE tenant_database_registry
          SET status = ?, updated_at = ?, updated_by = ?
        WHERE tenant_id = ? AND role = ? AND generation = ?
          AND shard_group = ? AND shard_index = ?`,
      [
        status,
        nowIso(),
        actorId,
        key.tenant_id,
        key.role,
        key.generation,
        normalizeShardGroup(key.shard_group),
        normalizeShardIndex(key.shard_index),
      ]
    );
  }

  async updateRegistryStatusAndMetadata(
    key: TenantDatabaseRegistryKey,
    status: TenantDatabaseStatus,
    metadataJson: string | null,
    actorId: string | null = null
  ): Promise<void> {
    await this.adapter.execute(
      `UPDATE tenant_database_registry
          SET status = ?, metadata_json = ?, updated_at = ?, updated_by = ?
        WHERE tenant_id = ? AND role = ? AND generation = ?
          AND shard_group = ? AND shard_index = ?`,
      [
        status,
        metadataJson,
        nowIso(),
        actorId,
        key.tenant_id,
        key.role,
        key.generation,
        normalizeShardGroup(key.shard_group),
        normalizeShardIndex(key.shard_index),
      ]
    );
  }

  async listRegistryRowsForTenant(tenantId: string): Promise<TenantDatabaseRegistryRow[]> {
    const rows = await this.adapter.query<RawTenantDatabaseRegistryRow>(
      `SELECT * FROM tenant_database_registry
        WHERE tenant_id = ?
        ORDER BY role ASC, shard_group ASC, generation DESC, shard_index ASC`,
      [tenantId]
    );
    return normalizeRegistryRows(rows);
  }

  async getActivePointer(
    tenantId: string,
    role: TenantDatabaseRole,
    shardGroup: string = 'default'
  ): Promise<TenantDatabaseActivePointer | null> {
    return this.adapter.queryOne<TenantDatabaseActivePointer>(
      `SELECT tenant_id, role, shard_group, generation, shard_count, shard_key_strategy,
              runtime_generation, pointer_status AS status, updated_at, updated_by, metadata_json
         FROM tenant_database_registry
        WHERE tenant_id = ? AND role = ? AND shard_group = ? AND is_active_pointer = 1
        LIMIT 1`,
      [tenantId, role, normalizeShardGroup(shardGroup)]
    );
  }

  async listActivePointersForTenant(tenantId: string): Promise<TenantDatabaseActivePointer[]> {
    return this.adapter.query<TenantDatabaseActivePointer>(
      `SELECT tenant_id, role, shard_group, generation, shard_count, shard_key_strategy,
              runtime_generation, pointer_status AS status, updated_at, updated_by, metadata_json
         FROM tenant_database_registry
        WHERE tenant_id = ?
          AND is_active_pointer = 1
          AND pointer_status IN ('active', 'degraded_pending_snapshot')
        ORDER BY role ASC, shard_group ASC`,
      [tenantId]
    );
  }

  async updateActivePointerStatus(
    tenantId: string,
    role: TenantDatabaseRole,
    shardGroup: string,
    status: TenantDatabaseActivePointerStatus,
    actorId: string | null = null,
    metadataJson: string | null = null
  ): Promise<void> {
    await this.adapter.execute(
      `UPDATE tenant_database_registry
          SET pointer_status = ?,
              metadata_json = COALESCE(?, metadata_json),
              updated_at = ?,
              updated_by = ?
        WHERE tenant_id = ? AND role = ? AND shard_group = ? AND is_active_pointer = 1`,
      [status, metadataJson, nowIso(), actorId, tenantId, role, normalizeShardGroup(shardGroup)]
    );
  }

  /**
   * Raises the runtime generation of every pointer that is published as a snapshot store
   * (`active` / `degraded_pending_snapshot`, the same set as `listActivePointersForTenant`) to at
   * least `minimumGeneration`. Monotonic and idempotent: a pointer that is already at or above the
   * value is never touched, so this can never lower a generation. A single statement, so it is
   * atomic. Returns the number of pointers raised.
   */
  async raiseActivePointerRuntimeGeneration(
    tenantId: string,
    minimumGeneration: number,
    actorId: string | null = null
  ): Promise<number> {
    if (!Number.isSafeInteger(minimumGeneration) || minimumGeneration < 1) {
      throw new Error('tenant_database_active_pointer_runtime_generation_invalid');
    }
    const result = await this.adapter.execute(
      `UPDATE tenant_database_registry
          SET runtime_generation = ?, updated_at = ?, updated_by = ?
        WHERE tenant_id = ?
          AND is_active_pointer = 1
          AND pointer_status IN ('active', 'degraded_pending_snapshot')
          AND runtime_generation < ?`,
      [minimumGeneration, nowIso(), actorId, tenantId, minimumGeneration]
    );
    return result.rowsAffected;
  }

  async setActivePointer(
    input: TenantDatabaseActivePointerInput
  ): Promise<TenantDatabaseActivePointer> {
    const shardGroup = normalizeShardGroup(input.shard_group);
    const now = nowIso();

    await this.adapter.transaction(async (tx) => {
      const registry = await tx.queryOne<RawTenantDatabaseRegistryRow>(
        `SELECT * FROM tenant_database_registry
          WHERE tenant_id = ? AND role = ? AND generation = ? AND shard_group = ?
          ORDER BY shard_index ASC LIMIT 1`,
        [input.tenant_id, input.role, input.generation, shardGroup]
      );
      if (!registry) {
        throw new Error('tenant_database_active_pointer_missing_registry_row');
      }

      const existing = await tx.queryOne<TenantDatabaseActivePointer>(
        `SELECT tenant_id, role, shard_group, generation, shard_count, shard_key_strategy,
                runtime_generation, pointer_status AS status, updated_at, updated_by, metadata_json
           FROM tenant_database_registry
          WHERE tenant_id = ? AND role = ? AND shard_group = ? AND is_active_pointer = 1
          LIMIT 1`,
        [input.tenant_id, input.role, shardGroup]
      );

      const nextRuntimeGeneration = existing
        ? (input.runtime_generation ?? existing.runtime_generation + 1)
        : (input.runtime_generation ?? 1);

      if (existing && existing.generation !== input.generation) {
        await tx.execute(
          `UPDATE tenant_database_registry
              SET is_active_pointer = 0,
                  pointer_status = NULL,
                  updated_at = ?,
                  updated_by = ?
            WHERE tenant_id = ? AND role = ? AND shard_group = ?
              AND is_active_pointer = 1 AND generation <> ?`,
          [now, input.updated_by ?? null, input.tenant_id, input.role, shardGroup, input.generation]
        );
      }

      await tx.execute(
        `UPDATE tenant_database_registry
            SET is_active_pointer = 1,
                pointer_status = ?,
                runtime_generation = ?,
                shard_count = ?,
                shard_key_strategy = ?,
                metadata_json = COALESCE(?, metadata_json),
                updated_at = ?,
                updated_by = ?
          WHERE tenant_id = ? AND role = ? AND generation = ?
            AND shard_group = ? AND shard_index = ?`,
        [
          input.status ?? 'active',
          nextRuntimeGeneration,
          input.shard_count ?? registry.shard_count,
          input.shard_key_strategy ?? registry.shard_key_strategy,
          input.metadata_json ?? null,
          now,
          input.updated_by ?? null,
          input.tenant_id,
          input.role,
          input.generation,
          shardGroup,
          registry.shard_index,
        ]
      );
    });

    const saved = await this.getActivePointer(input.tenant_id, input.role, shardGroup);
    if (!saved) {
      throw new Error('tenant_database_active_pointer_upsert_failed');
    }
    return saved;
  }

  async listActiveRegistryRowsForRole(
    role: TenantDatabaseRole,
    limit: number = 100,
    offset: number = 0
  ): Promise<TenantDatabaseRegistryRow[]> {
    const rows = await this.adapter.query<RawTenantDatabaseRegistryRow>(
      `SELECT r.*
         FROM tenant_database_registry p
         JOIN tenant_database_registry r
           ON r.tenant_id = p.tenant_id
          AND r.role = p.role
          AND r.generation = p.generation
          AND r.shard_group = p.shard_group
        WHERE p.is_active_pointer = 1
          AND p.role = ?
          AND p.pointer_status IN ('active', 'degraded_pending_snapshot')
          AND r.status IN ('ready', 'active', 'degraded', 'degraded_pending_snapshot')
        ORDER BY p.updated_at ASC, p.tenant_id ASC, r.shard_index ASC
        LIMIT ? OFFSET ?`,
      [role, limit, offset]
    );
    return normalizeRegistryRows(rows);
  }

  async listActiveRegistryRowsForTenantRole(
    tenantId: string,
    role: TenantDatabaseRole
  ): Promise<TenantDatabaseRegistryRow[]> {
    const rows = await this.adapter.query<RawTenantDatabaseRegistryRow>(
      `SELECT r.*
         FROM tenant_database_registry p
         JOIN tenant_database_registry r
           ON r.tenant_id = p.tenant_id
          AND r.role = p.role
          AND r.generation = p.generation
          AND r.shard_group = p.shard_group
        WHERE p.tenant_id = ?
          AND p.role = ?
          AND p.is_active_pointer = 1
          AND p.pointer_status IN ('active', 'degraded_pending_snapshot')
          AND r.status IN ('ready', 'active', 'degraded', 'degraded_pending_snapshot')
        ORDER BY p.updated_at ASC, r.shard_index ASC`,
      [tenantId, role]
    );
    return normalizeRegistryRows(rows);
  }

  async upsertRuntimeCacheGeneration(
    input: TenantRuntimeCacheGenerationInput
  ): Promise<TenantRuntimeCacheGenerationRow> {
    assertValidRuntimeCacheNamespace(input.cache_namespace);
    assertValidRuntimeCacheGenerationValue(input.generation);
    const now = nowIso();
    const nowMs = Date.parse(now);
    const encodedValueJson = encodeCacheGenerationValueJson(input.metadata_json);
    await this.adapter.execute(
      `INSERT INTO admin_coordination_state (
         scope_id, namespace, state_key, epoch_or_version, correlation_id,
         value_json, lease_owner, updated_at
       ) VALUES (?, 'runtime_cache_generation', ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
         epoch_or_version = excluded.epoch_or_version,
         correlation_id = excluded.correlation_id,
         value_json = excluded.value_json,
         lease_owner = excluded.lease_owner,
         updated_at = excluded.updated_at`,
      [
        input.tenant_id,
        input.cache_namespace,
        input.generation,
        now,
        encodedValueJson,
        input.updated_by ?? null,
        nowMs,
      ]
    );

    const saved = await this.getRuntimeCacheGeneration(input.tenant_id, input.cache_namespace);
    if (!saved) {
      throw new Error('tenant_runtime_cache_generation_upsert_failed');
    }
    return saved;
  }

  async getRuntimeCacheGeneration(
    tenantId: string,
    cacheNamespace: TenantRuntimeCacheNamespace
  ): Promise<TenantRuntimeCacheGenerationRow | null> {
    assertValidRuntimeCacheNamespace(cacheNamespace);
    const row = await this.adapter.queryOne<RawCoordinationCacheGenerationRow>(
      `SELECT scope_id, state_key, epoch_or_version, correlation_id, value_json,
              lease_owner, updated_at
         FROM admin_coordination_state
        WHERE scope_id = ? AND namespace = 'runtime_cache_generation' AND state_key = ?`,
      [tenantId, cacheNamespace]
    );
    return decodeCacheGenerationRow(row);
  }

  async compareAndSetRuntimeCacheGeneration(
    input: TenantRuntimeCacheGenerationInput,
    expected: TenantRuntimeCacheGenerationRow | null
  ): Promise<boolean> {
    assertValidRuntimeCacheNamespace(input.cache_namespace);
    assertValidRuntimeCacheGenerationValue(input.generation);
    const now = nowIso();
    const nowMs = Date.parse(now);
    const encodedValueJson = encodeCacheGenerationValueJson(input.metadata_json);
    if (!expected) {
      const inserted = await this.adapter.execute(
        `INSERT INTO admin_coordination_state (
           scope_id, namespace, state_key, epoch_or_version, correlation_id,
           value_json, lease_owner, updated_at
         ) VALUES (?, 'runtime_cache_generation', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
        [
          input.tenant_id,
          input.cache_namespace,
          input.generation,
          now,
          encodedValueJson,
          input.updated_by ?? null,
          nowMs,
        ]
      );
      return inserted.rowsAffected === 1;
    }

    const expectedValueJson = encodeCacheGenerationValueJson(expected.metadata_json);
    const valuePredicate = expectedValueJson === null ? 'value_json IS NULL' : 'value_json = ?';
    const expectedUpdatedAtMs = Number.isFinite(Date.parse(expected.updated_at))
      ? Date.parse(expected.updated_at)
      : -1;
    const params: unknown[] = [
      input.generation,
      now,
      encodedValueJson,
      input.updated_by ?? null,
      nowMs,
      input.tenant_id,
      input.cache_namespace,
      expected.generation,
      expected.updated_at,
      expectedUpdatedAtMs,
    ];
    if (expectedValueJson !== null) {
      params.push(expectedValueJson);
    }

    const updated = await this.adapter.execute(
      `UPDATE admin_coordination_state
          SET epoch_or_version = ?,
              correlation_id = ?,
              value_json = ?,
              lease_owner = ?,
              updated_at = ?
        WHERE scope_id = ?
          AND namespace = 'runtime_cache_generation'
          AND state_key = ?
          AND epoch_or_version = ?
          AND (correlation_id = ? OR (correlation_id IS NULL AND updated_at = ?))
          AND ${valuePredicate}`,
      params
    );
    return updated.rowsAffected === 1;
  }

  async commitRuntimeCacheGenerationPublication(
    input: TenantRuntimeCacheGenerationInput,
    expected: TenantRuntimeCacheGenerationRow | null
  ): Promise<boolean> {
    return this.compareAndSetRuntimeCacheGeneration(input, expected);
  }

  async upsertRuntimeRegistrySnapshot(
    input: TenantRuntimeRegistrySnapshotInput
  ): Promise<TenantRuntimeRegistrySnapshotRow> {
    const snapshotScope = input.snapshot_scope ?? 'tenant';
    const deploymentTarget = input.deployment_target ?? 'default';
    const snapshotVersion = input.snapshot_version ?? 3;
    const status = input.status ?? 'active';

    await this.adapter.execute(
      `INSERT INTO tenant_runtime_registry_snapshots (
         tenant_id, snapshot_scope, deployment_target, runtime_generation,
         backend_provider, placement_policy, placement_policy_generation,
         snapshot_version, status, object_ref, published_at,
         expires_at, signature, signature_key_id, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, snapshot_scope, deployment_target, runtime_generation)
       DO UPDATE SET
         backend_provider = excluded.backend_provider,
         placement_policy = excluded.placement_policy,
         placement_policy_generation = excluded.placement_policy_generation,
         snapshot_version = excluded.snapshot_version,
         status = excluded.status,
         object_ref = excluded.object_ref,
         published_at = excluded.published_at,
         expires_at = excluded.expires_at,
         signature = excluded.signature,
         signature_key_id = excluded.signature_key_id,
         metadata_json = excluded.metadata_json`,
      [
        input.tenant_id,
        snapshotScope,
        deploymentTarget,
        input.runtime_generation,
        input.backend_provider,
        input.placement_policy,
        input.placement_policy_generation,
        snapshotVersion,
        status,
        input.object_ref ?? null,
        input.published_at,
        input.expires_at,
        input.signature ?? null,
        input.signature_key_id ?? null,
        input.metadata_json ?? null,
      ]
    );

    const saved = await this.adapter.queryOne<TenantRuntimeRegistrySnapshotRow>(
      `SELECT * FROM tenant_runtime_registry_snapshots
        WHERE tenant_id = ? AND snapshot_scope = ?
          AND deployment_target = ? AND runtime_generation = ?`,
      [input.tenant_id, snapshotScope, deploymentTarget, input.runtime_generation]
    );
    if (!saved) {
      throw new Error('tenant_runtime_registry_snapshot_upsert_failed');
    }
    return saved;
  }

  async getLatestRuntimeRegistrySnapshot(
    tenantId: string,
    deploymentTarget: string = 'default',
    snapshotScope: TenantRuntimeRegistrySnapshotScope = 'tenant'
  ): Promise<TenantRuntimeRegistrySnapshotRow | null> {
    return this.adapter.queryOne<TenantRuntimeRegistrySnapshotRow>(
      `SELECT * FROM tenant_runtime_registry_snapshots
        WHERE tenant_id = ? AND snapshot_scope = ?
          AND deployment_target = ? AND status = 'active'
        ORDER BY runtime_generation DESC, published_at DESC
        LIMIT 1`,
      [tenantId, snapshotScope, deploymentTarget]
    );
  }

  async upsertStats(input: TenantDatabaseStatsInput): Promise<TenantDatabaseStatsRow> {
    const shardGroup = normalizeShardGroup(input.shard_group);
    const shardIndex = normalizeShardIndex(input.shard_index);
    const now = nowIso();
    const warningState = input.warning_state ?? 'ok';
    const latestStatsJson = JSON.stringify({
      account_count: input.account_count ?? null,
      active_user_count: input.active_user_count ?? null,
      active_pending_user_count: input.active_pending_user_count ?? null,
      d1_file_size_bytes: input.d1_file_size_bytes ?? null,
      d1_file_size_checked_at: input.d1_file_size_checked_at ?? null,
      d1_file_size_status: input.d1_file_size_status ?? 'unknown',
      table_size_estimate_json: input.table_size_estimate_json ?? null,
      row_count_estimate_json: input.row_count_estimate_json ?? null,
      warning_state: warningState,
      warning_reasons_json: input.warning_reasons_json ?? null,
      stats_checked_at: input.stats_checked_at,
      updated_at: now,
    });

    await this.adapter.execute(
      `UPDATE tenant_database_registry
          SET warning_state = ?,
              latest_stats_json = ?,
              updated_at = ?
        WHERE tenant_id = ? AND role = ? AND generation = ?
          AND shard_group = ? AND shard_index = ?`,
      [
        warningState,
        latestStatsJson,
        now,
        input.tenant_id,
        input.role,
        input.generation,
        shardGroup,
        shardIndex,
      ]
    );

    const saved = await this.getStats({
      tenant_id: input.tenant_id,
      role: input.role,
      generation: input.generation,
      shard_group: shardGroup,
      shard_index: shardIndex,
    });
    if (!saved) {
      throw new Error('tenant_database_stats_upsert_failed');
    }
    return saved;
  }

  async getStats(key: TenantDatabaseStatsKey): Promise<TenantDatabaseStatsRow | null> {
    const row = await this.adapter.queryOne<RawRegistryStatsQueryRow>(
      `SELECT tenant_id, role, generation, shard_group, shard_index,
              warning_state, latest_stats_json, updated_at
         FROM tenant_database_registry
        WHERE tenant_id = ? AND role = ? AND generation = ?
          AND shard_group = ? AND shard_index = ?`,
      [
        key.tenant_id,
        key.role,
        key.generation,
        normalizeShardGroup(key.shard_group),
        normalizeShardIndex(key.shard_index),
      ]
    );
    return decodeStatsRow(row);
  }

  async listStatsOlderThan(
    cutoffIso: string,
    limit: number = 100
  ): Promise<TenantDatabaseStatsRow[]> {
    const rows = await this.adapter.query<RawRegistryStatsQueryRow>(
      `SELECT tenant_id, role, generation, shard_group, shard_index,
              warning_state, latest_stats_json, updated_at
         FROM tenant_database_registry
        WHERE latest_stats_json IS NOT NULL
        ORDER BY updated_at ASC`,
      []
    );
    return rows
      .map((row) => decodeStatsRow(row))
      .filter(
        (row): row is TenantDatabaseStatsRow => row !== null && row.stats_checked_at < cutoffIso
      )
      .sort((left, right) => left.stats_checked_at.localeCompare(right.stats_checked_at))
      .slice(0, limit);
  }

  async getStatsSummary(cutoffIso: string): Promise<TenantDatabaseStatsSummary> {
    const rows = await this.adapter.query<RawRegistryStatsQueryRow>(
      `SELECT r.tenant_id, r.role, r.generation, r.shard_group, r.shard_index,
              r.warning_state, r.latest_stats_json, r.updated_at
         FROM tenant_database_registry p
         JOIN tenant_database_registry r
           ON r.tenant_id = p.tenant_id
          AND r.role = p.role
          AND r.generation = p.generation
          AND r.shard_group = p.shard_group
        WHERE p.is_active_pointer = 1
          AND p.role = 'tenant_core'
          AND p.pointer_status IN ('active', 'degraded_pending_snapshot')
          AND r.status IN ('ready', 'active', 'degraded', 'degraded_pending_snapshot')`,
      []
    );

    let statsRows = 0;
    let missingStatsCount = 0;
    let staleStatsCount = 0;
    let warningCount = 0;
    let strongWarningCount = 0;
    let staleFileSizeCount = 0;
    let unavailableFileSizeCount = 0;

    for (const raw of rows) {
      const stats = decodeStatsRow(raw);
      if (!stats) {
        missingStatsCount += 1;
        continue;
      }
      statsRows += 1;
      if (stats.stats_checked_at < cutoffIso) {
        staleStatsCount += 1;
      }
      if (stats.warning_state === 'warning') {
        warningCount += 1;
      } else if (stats.warning_state === 'strong_warning') {
        strongWarningCount += 1;
      }
      if (stats.d1_file_size_status === 'stale') {
        staleFileSizeCount += 1;
      } else if (stats.d1_file_size_status === 'unavailable') {
        unavailableFileSizeCount += 1;
      }
    }

    return {
      active_tenant_core_databases: rows.length,
      stats_rows: statsRows,
      missing_stats_count: missingStatsCount,
      stale_stats_count: staleStatsCount,
      warning_count: warningCount,
      strong_warning_count: strongWarningCount,
      stale_file_size_count: staleFileSizeCount,
      unavailable_file_size_count: unavailableFileSizeCount,
    };
  }
}
