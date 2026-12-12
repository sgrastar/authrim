import type { MigrationSchemaFamily } from '../control-plane/migration-stream-contract.js';
import type { BackupRowOwnership } from './row-ownership.js';

const byTenantId: BackupRowOwnership = {
  kind: 'tenant',
  column: 'tenant_id',
  identity: 'tenantId',
};
const byTenantKey: BackupRowOwnership = {
  kind: 'tenant',
  column: 'tenant_key',
  identity: 'tenantKey',
};
const tenantScope: BackupRowOwnership = {
  kind: 'scope',
  typeColumn: 'scope_type',
  idColumn: 'scope_id',
};

function parent(
  table: string,
  child: string,
  parentColumn: string,
  ownership: BackupRowOwnership = byTenantId
): BackupRowOwnership {
  return { kind: 'parent', table, keys: [{ child, parent: parentColumn }], ownership };
}

/**
 * Reviewed row selectors for indirect/scoped ownership. This registry is intentionally
 * incomplete; an absent entry is unresolved, never permission to export every row.
 * Platform-scoped defaults require separate dependency handling, not a broader selector.
 */
export const TENANT_BACKUP_OWNERSHIP_RULES: ReadonlyArray<{
  family: MigrationSchemaFamily;
  table: string;
  ownership: BackupRowOwnership;
}> = [
  {
    family: 'core',
    table: 'tenants',
    ownership: { kind: 'tenant', column: 'id', identity: 'tenantId' },
  },
  {
    family: 'core',
    table: 'core_coordination_state',
    ownership: { kind: 'tenant', column: 'scope_id', identity: 'tenantId' },
  },
  {
    family: 'admin',
    table: 'admin_coordination_state',
    ownership: { kind: 'tenant', column: 'scope_id', identity: 'tenantId' },
  },
  ...['admin_destinations', 'internal_notification_routes', 'storage_destinations'].map(
    (table) => ({
      family: 'admin' as const,
      table,
      ownership: tenantScope,
    })
  ),
  ...[
    'log_chunk_record_index',
    'log_object_catalog',
    'logging_delivery_events',
    'logging_usage_aggregates',
  ].map((table) => ({
    family: 'admin' as const,
    table,
    ownership: byTenantKey,
  })),
  {
    family: 'admin',
    table: 'agent_bulk_tenant_executions',
    ownership: {
      kind: 'parent',
      table: 'agent_execution_plans',
      keys: [
        { child: 'bulk_plan_id', parent: 'id' },
        { child: 'bulk_plan_version', parent: 'version' },
      ],
      ownership: byTenantId,
    },
  },
];

export function requireBackupOwnership(
  family: MigrationSchemaFamily,
  table: string
): BackupRowOwnership {
  const matches = TENANT_BACKUP_OWNERSHIP_RULES.filter(
    (entry) => entry.family === family && entry.table === table
  );
  if (matches.length !== 1) throw new Error(`backup_ownership_unresolved:${family}:${table}`);
  return matches[0].ownership;
}
