import type { DatabaseAdapter } from '../../db/adapter';
import type { MigrationSchemaFamily } from '../control-plane/migration-stream-contract';

export const SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY = {
  core: 'core_snapshot_boundaries',
  pii: 'pii_snapshot_boundaries',
  admin: 'admin_snapshot_boundaries',
  control: 'control_backup_boundaries',
  plugin_runner: 'plugin_snapshot_boundaries',
} as const;

export type SnapshotBoundaryTableName =
  (typeof SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY)[keyof typeof SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY];

const ALL_SNAPSHOT_BOUNDARY_TABLES: ReadonlySet<string> = new Set(
  Object.values(SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY)
);

const CONSOLIDATED_SNAPSHOT_BOUNDARY_FAMILIES: ReadonlySet<MigrationSchemaFamily> = new Set([
  'core',
  'pii',
  'admin',
  'control',
  'plugin_runner',
]);

export function isSnapshotBoundaryTableName(tableName: string): boolean {
  return ALL_SNAPSHOT_BOUNDARY_TABLES.has(tableName);
}

export function usesConsolidatedSnapshotBoundaries(family: MigrationSchemaFamily): boolean {
  return CONSOLIDATED_SNAPSHOT_BOUNDARY_FAMILIES.has(family);
}

export function snapshotBoundaryTableForFamily(
  family: MigrationSchemaFamily
): SnapshotBoundaryTableName | null {
  if (!CONSOLIDATED_SNAPSHOT_BOUNDARY_FAMILIES.has(family)) return null;
  if (family === 'lookup') return null;
  return SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY[family];
}

export type SqliteSnapshotBoundaryBackend =
  | { readonly mode: 'legacy' }
  | { readonly mode: 'consolidated'; readonly table: SnapshotBoundaryTableName };

const backendCache = new WeakMap<object, SqliteSnapshotBoundaryBackend>();

/**
 * Detect whether a physical database uses a trigger-free v0.6.0 `<family>_snapshot_boundaries`
 * table or the legacy `tenant_backup_snapshots` / `tenant_backup_restore_targets` tables.
 */
export async function resolveSqliteSnapshotBoundaryBackend(
  database: Pick<DatabaseAdapter, 'queryOne'> & Partial<Pick<DatabaseAdapter, 'getType'>>
): Promise<SqliteSnapshotBoundaryBackend> {
  const cached = backendCache.get(database);
  if (cached) return cached;
  let resolved: SqliteSnapshotBoundaryBackend = { mode: 'legacy' };
  const isPostgres =
    typeof database.getType === 'function' && /postgres|hyperdrive/u.test(database.getType());
  try {
    const row = isPostgres
      ? await database.queryOne<{ name: string }>(
          `SELECT table_name AS name
             FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN (
                'pii_snapshot_boundaries',
                'core_snapshot_boundaries',
                'admin_snapshot_boundaries',
                'control_backup_boundaries',
                'plugin_snapshot_boundaries'
              )
            ORDER BY table_name
            LIMIT 1`
        )
      : await database.queryOne<{ name: string }>(
          `SELECT name FROM sqlite_schema
            WHERE type = 'table'
              AND name IN (
                'tenant_backup_snapshots',
                'tenant_backup_restore_targets',
                'pii_snapshot_boundaries',
                'core_snapshot_boundaries',
                'admin_snapshot_boundaries',
                'control_backup_boundaries',
                'plugin_snapshot_boundaries'
              )
            ORDER BY CASE WHEN name LIKE 'tenant_backup_%' THEN 1 ELSE 0 END, name
            LIMIT 1`
        );
    if (row?.name && isSnapshotBoundaryTableName(row.name)) {
      resolved = {
        mode: 'consolidated',
        table: row.name as SnapshotBoundaryTableName,
      };
    }
  } catch {
    resolved = { mode: 'legacy' };
  }
  backendCache.set(database, resolved);
  return resolved;
}
