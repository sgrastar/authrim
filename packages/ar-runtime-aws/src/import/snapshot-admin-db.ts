import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type {
  DatabaseAdapter,
  ExecuteResult,
  HealthStatus,
  PreparedStatement,
  QueryOptions,
  TransactionContext,
} from '@authrim/ar-lib-core/db/adapter';
import type { PortableSqliteRow } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-dataset-inspector';
import { restoreMappingSnapshotMetadata } from '@authrim/ar-lib-core/services/mapping-snapshot-equivalence';
import { rowSqliteValue, rowText } from './verified-rows';

const require = createRequire(import.meta.url);

interface SqliteStatement {
  all(...values: readonly (string | number | null)[]): unknown[];
  get(...values: readonly (string | number | null)[]): unknown;
  run(...values: readonly (string | number | null)[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabase;
}

const MINIMUM_COLUMNS = {
  field_mapping_sets: ['id', 'tenant_id', 'is_template', 'activations_json', 'lifecycle_state'],
  field_mapping_versions: [
    'id',
    'tenant_id',
    'field_mapping_set_id',
    'version_label',
    'field_mapping_hash',
    'compatibility_range',
    'restore_id',
    'authoring_graph_json',
    'compiled_snapshots_json',
    'active_snapshot_id',
    'catalog_version_id',
    'compiled_snapshot_hash',
    'compiled_snapshot_state',
  ],
  schema_catalogs: ['id', 'tenant_id', 'catalog_kind', 'lifecycle_state'],
  schema_catalog_versions: [
    'id',
    'tenant_id',
    'version_kind',
    'catalog_id',
    'version_label',
    'bundle_hash',
    'compatibility_range',
    'entries_json',
    'lifecycle_state',
    'created_at',
  ],
  mapping_profiles: [
    'id',
    'tenant_id',
    'profile_kind',
    'profile_type',
    'owner_scope_type',
    'owner_scope_id',
    'active_version_id',
    'lifecycle_state',
    'updated_at',
  ],
  mapping_profile_versions: [
    'id',
    'tenant_id',
    'version_kind',
    'profile_id',
    'schema_json',
    'lifecycle_state',
  ],
} as const;

export type SnapshotAdminMappingTable = keyof typeof MINIMUM_COLUMNS;
export const SNAPSHOT_ADMIN_MAPPING_TABLES = Object.keys(
  MINIMUM_COLUMNS
) as SnapshotAdminMappingTable[];

const NUMERIC_COLUMNS = new Set([
  'activated_at',
  'created_at',
  'is_template',
  'revision',
  'updated_at',
  'version_number',
]);
const SAFE_COLUMN = /^[a-z][a-z0-9_]{0,127}$/u;

function invalid(): never {
  throw new Error('aws_admin_snapshot_invalid');
}

function sqliteValues(values: unknown[]): Array<string | number | null> {
  return values.map((value) => {
    if (value === null || typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    return invalid();
  });
}

function restoreCompiledSnapshotsJson(raw: string | null): string {
  if (!raw) return '[]';
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return invalid();
  return JSON.stringify(
    parsed.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid();
      const record = item as Record<string, unknown>;
      return {
        ...record,
        metadata_json: restoreMappingSnapshotMetadata(
          typeof record.metadata_json === 'string' ? record.metadata_json : null
        ),
      };
    })
  );
}

class SnapshotAdminAdapter implements DatabaseAdapter {
  constructor(private readonly db: SqliteDatabase) {}

  async query<T>(sql: string, params: unknown[] = [], _options?: QueryOptions): Promise<T[]> {
    return this.db.prepare(sql).all(...sqliteValues(params)) as T[];
  }

  async queryOne<T>(
    sql: string,
    params: unknown[] = [],
    _options?: QueryOptions
  ): Promise<T | null> {
    return (this.db.prepare(sql).get(...sqliteValues(params)) as T | undefined) ?? null;
  }

  async execute(_sql: string, _params?: unknown[]): Promise<ExecuteResult> {
    return invalid();
  }

  async transaction<T>(_fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return invalid();
  }

  async batch(_statements: PreparedStatement[]): Promise<ExecuteResult[]> {
    return invalid();
  }

  async isHealthy(): Promise<HealthStatus> {
    return { healthy: true, latencyMs: 0, type: 'sqlite-snapshot' };
  }

  getType(): string {
    return 'sqlite-snapshot';
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

/** Materialize only the mapping tables needed by the unchanged SAML release compiler. */
export function createSnapshotAdminAdapter(input: {
  tenantId: string;
  rows: Readonly<Record<SnapshotAdminMappingTable, readonly PortableSqliteRow[]>>;
  platformRows?: Partial<Readonly<Record<SnapshotAdminMappingTable, readonly PortableSqliteRow[]>>>;
}): DatabaseAdapter {
  const module = require('node:sqlite') as SqliteModule;
  const db = new module.DatabaseSync(':memory:');
  const restoreId = randomUUID();
  try {
    for (const table of SNAPSHOT_ADMIN_MAPPING_TABLES) {
      const tenantRows = input.rows[table];
      const platformRows = input.platformRows?.[table] ?? [];
      if (
        platformRows.length &&
        !['mapping_profiles', 'mapping_profile_versions'].includes(table)
      ) {
        invalid();
      }
      const rows = [...tenantRows, ...platformRows];
      const columns = new Set<string>(MINIMUM_COLUMNS[table]);
      for (const row of rows) {
        const owner = rowText(row, 'tenant_id');
        if (owner !== input.tenantId && !(platformRows.includes(row) && owner === 'platform')) {
          invalid();
        }
        for (const column of Object.keys(row)) {
          if (!SAFE_COLUMN.test(column)) invalid();
          columns.add(column);
        }
      }
      const names = [...columns].sort();
      const definitions = names.map(
        (name) => `"${name}" ${NUMERIC_COLUMNS.has(name) ? 'INTEGER' : 'TEXT'}`
      );
      db.exec(`CREATE TABLE "${table}" (${definitions.join(', ')})`);
      if (rows.length === 0) continue;
      const sql = `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`;
      const statement = db.prepare(sql);
      const seen = new Set<string>();
      for (const row of rows) {
        const id = row.id?.[0] === 'text' ? row.id[1] : null;
        const identity = `${rowText(row, 'tenant_id')}\0${id ?? JSON.stringify(row)}`;
        if (seen.has(identity)) invalid();
        seen.add(identity);
        statement.run(
          ...names.map((name) => {
            if (table === 'field_mapping_versions' && name === 'restore_id') return restoreId;
            if (table === 'field_mapping_sets' && name === 'is_template' && !row[name]) return 0;
            const value = row[name] ? rowSqliteValue(row, name) : null;
            return table === 'field_mapping_versions' && name === 'compiled_snapshots_json'
              ? restoreCompiledSnapshotsJson(typeof value === 'string' ? value : null)
              : value;
          })
        );
      }
    }
    return new SnapshotAdminAdapter(db);
  } catch {
    db.close();
    return invalid();
  }
}
