import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import type { MigrationSchemaFamily } from './migration-stream-contract';

export type CoordinationNamespace =
  | 'shard_metadata'
  | 'schema_metadata'
  | 'runtime_probe'
  | 'guest_mutation_epoch'
  | 'pii_log_purge'
  | 'directory_job_cursor'
  | 'migration_state';

export interface ShardMetadataRecord {
  binding_ref: string;
  data_role: string;
  residency_partition: string;
  migration_generation: number;
  release_id: string;
  manifest_digest: string;
  expected_file_count: number;
  last_filename: string;
  updated_at: number;
}

const CONSOLIDATED_COORDINATION_FAMILIES: ReadonlySet<MigrationSchemaFamily> = new Set([
  'core',
  'pii',
  'admin',
  'control',
  'lookup',
  'plugin_runner',
]);

export function usesConsolidatedCoordinationState(family: MigrationSchemaFamily): boolean {
  return CONSOLIDATED_COORDINATION_FAMILIES.has(family);
}

export function coordinationTableName(family: MigrationSchemaFamily): string {
  switch (family) {
    case 'core':
      return 'core_coordination_state';
    case 'pii':
      return 'pii_coordination_state';
    case 'admin':
      return 'admin_coordination_state';
    case 'control':
      return 'control_coordination_state';
    case 'lookup':
      return 'lookup_coordination_state';
    case 'plugin_runner':
      return 'plugin_coordination_state';
  }
}

export function familyFromDataRole(dataRole: string): MigrationSchemaFamily {
  if (dataRole === 'tenant_pii' || dataRole === 'pii') return 'pii';
  if (dataRole === 'lookup') return 'lookup';
  if (dataRole === 'admin' || dataRole === 'management') return 'admin';
  if (dataRole === 'control') return 'control';
  if (dataRole === 'plugin_runner' || dataRole === 'plugin') return 'plugin_runner';
  return 'core';
}

export function parseShardMetadataCoordinationRow(
  row:
    | {
        epoch_or_version?: number | string | null;
        value_json?: string | Record<string, unknown> | null;
        updated_at?: number | string | null;
      }
    | null
    | undefined
): ShardMetadataRecord | null {
  if (!row || !row.value_json) return null;
  let parsed: Record<string, unknown>;
  if (typeof row.value_json === 'string') {
    try {
      const value = JSON.parse(row.value_json) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      parsed = value as Record<string, unknown>;
    } catch {
      return null;
    }
  } else {
    parsed = row.value_json;
  }
  if (
    typeof parsed.binding_ref !== 'string' ||
    typeof parsed.data_role !== 'string' ||
    typeof parsed.residency_partition !== 'string'
  ) {
    return null;
  }
  return {
    binding_ref: parsed.binding_ref,
    data_role: parsed.data_role,
    residency_partition: parsed.residency_partition,
    migration_generation:
      typeof parsed.migration_generation === 'number'
        ? parsed.migration_generation
        : typeof row.epoch_or_version === 'number'
          ? row.epoch_or_version
          : Number.NaN,
    release_id: typeof parsed.release_id === 'string' ? parsed.release_id : '',
    manifest_digest: typeof parsed.manifest_digest === 'string' ? parsed.manifest_digest : '',
    expected_file_count:
      typeof parsed.expected_file_count === 'number' ? parsed.expected_file_count : Number.NaN,
    last_filename: typeof parsed.last_filename === 'string' ? parsed.last_filename : '',
    updated_at: Number(row.updated_at ?? parsed.updated_at ?? 0),
  };
}

export function buildReadShardMetadataQuery(dataRole: string): {
  consolidated: boolean;
  sql: string;
  params: unknown[];
} {
  const family = familyFromDataRole(dataRole);
  if (usesConsolidatedCoordinationState(family)) {
    const table = coordinationTableName(family);
    return {
      consolidated: true,
      sql: `SELECT epoch_or_version, value_json, updated_at
              FROM ${table}
             WHERE scope_id = '__shard__'
               AND namespace = 'shard_metadata'
               AND state_key = 'singleton'`,
      params: [],
    };
  }
  return {
    consolidated: false,
    sql: `SELECT binding_ref, data_role, residency_partition, migration_generation,
                 release_id, manifest_digest, expected_file_count, last_filename, updated_at
            FROM authrim_control_plane_shard_metadata
           WHERE singleton_id = 1`,
    params: [],
  };
}

export function buildUpsertShardMetadataStatement(record: ShardMetadataRecord): PreparedStatement {
  const family = familyFromDataRole(record.data_role);
  if (usesConsolidatedCoordinationState(family)) {
    const table = coordinationTableName(family);
    return {
      sql: `INSERT INTO ${table} (
              scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json, updated_at
            ) VALUES ('__shard__', 'shard_metadata', 'singleton', ?, ?, ?, ?)
            ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
              epoch_or_version = excluded.epoch_or_version,
              correlation_id = excluded.correlation_id,
              value_json = excluded.value_json,
              updated_at = excluded.updated_at`,
      params: [
        record.migration_generation,
        record.release_id,
        JSON.stringify({
          binding_ref: record.binding_ref,
          data_role: record.data_role,
          residency_partition: record.residency_partition,
          migration_generation: record.migration_generation,
          release_id: record.release_id,
          manifest_digest: record.manifest_digest,
          expected_file_count: record.expected_file_count,
          last_filename: record.last_filename,
        }),
        record.updated_at,
      ],
    };
  }
  return {
    sql: `INSERT INTO authrim_control_plane_shard_metadata (
            singleton_id, binding_ref, data_role, residency_partition, migration_generation,
            release_id, manifest_digest, expected_file_count, last_filename, updated_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (singleton_id) DO UPDATE SET
            binding_ref = excluded.binding_ref,
            data_role = excluded.data_role,
            residency_partition = excluded.residency_partition,
            migration_generation = excluded.migration_generation,
            release_id = excluded.release_id,
            manifest_digest = excluded.manifest_digest,
            expected_file_count = excluded.expected_file_count,
            last_filename = excluded.last_filename,
            updated_at = excluded.updated_at`,
    params: [
      record.binding_ref,
      record.data_role,
      record.residency_partition,
      record.migration_generation,
      record.release_id,
      record.manifest_digest,
      record.expected_file_count,
      record.last_filename,
      record.updated_at,
    ],
  };
}

export async function runRuntimeProbeRoundtrip(
  adapter: DatabaseAdapter,
  input: {
    family: MigrationSchemaFamily;
    probeId: string;
    tenantId: string;
    role: string;
    probeKind: string;
    nonce: string;
    now: number;
  }
): Promise<boolean> {
  if (usesConsolidatedCoordinationState(input.family)) {
    const table = coordinationTableName(input.family);
    await adapter.execute(
      `INSERT INTO ${table} (
         scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json, updated_at
       ) VALUES (?, 'runtime_probe', ?, 1, ?, ?, ?)
       ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
         correlation_id = excluded.correlation_id,
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      [
        input.tenantId,
        input.probeId,
        input.nonce,
        JSON.stringify({ role: input.role, probe_kind: input.probeKind, nonce: input.nonce }),
        input.now,
      ]
    );
    const readBack = await adapter.queryOne<{ correlation_id: string | null }>(
      `SELECT correlation_id FROM ${table}
        WHERE scope_id = ? AND namespace = 'runtime_probe' AND state_key = ?`,
      [input.tenantId, input.probeId],
      { consistencyClass: 'primary_required' }
    );
    await adapter.execute(
      `DELETE FROM ${table}
        WHERE scope_id = ? AND namespace = 'runtime_probe' AND state_key = ?`,
      [input.tenantId, input.probeId]
    );
    return readBack?.correlation_id === input.nonce;
  }

  await adapter.execute(
    `INSERT INTO authrim_runtime_probes (id, tenant_id, role, probe_kind, nonce, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [input.probeId, input.tenantId, input.role, input.probeKind, input.nonce, input.now]
  );
  const readBack = await adapter.queryOne<{ nonce: string | null }>(
    'SELECT nonce FROM authrim_runtime_probes WHERE id = ? AND tenant_id = ?',
    [input.probeId, input.tenantId],
    { consistencyClass: 'primary_required' }
  );
  await adapter.execute('DELETE FROM authrim_runtime_probes WHERE id = ? AND tenant_id = ?', [
    input.probeId,
    input.tenantId,
  ]);
  return readBack?.nonce === input.nonce;
}
