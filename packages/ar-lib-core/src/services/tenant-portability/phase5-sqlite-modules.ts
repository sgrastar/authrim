import type { MigrationSchemaFamily } from '../control-plane/migration-stream-contract.js';
import type { InstalledSqliteDatasetRegistration } from './installed-sqlite-datasets.js';
import type { TenantPortabilityModuleId } from './module-contract.js';
import { PHASE4_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from './phase4-sqlite-modules.js';

type Phase5Module = Extract<
  TenantPortabilityModuleId,
  'authorization' | 'credentials' | 'flows-ui' | 'integrations'
>;

interface Phase5TableGroup {
  family: Extract<MigrationSchemaFamily, 'core' | 'admin'>;
  module: Phase5Module;
  tables: readonly string[];
}

/**
 * Remaining tenant settings stored in the Core and Admin databases. Physical placement,
 * caches, plugin-runner state and object bodies use explicit Phase 5 record contracts.
 */
export const PHASE5_SQLITE_TABLE_GROUPS: readonly Phase5TableGroup[] = [
  {
    family: 'core',
    module: 'flows-ui',
    tables: ['flow_assignments', 'flow_versions', 'flows', 'screens'],
  },
  {
    family: 'core',
    module: 'authorization',
    // The dynamic group rules and their immutable revisions: restored as settings, so
    // the target has the rules (and can evaluate again) before any reconcile runs. Results,
    // scans and the epoch are rebuilt there.
    tables: ['dynamic_group_rules'],
  },
  {
    family: 'core',
    module: 'credentials',
    // profile_registry is shared installed configuration without tenant-owned rows. Tenant
    // settings retain its logical ID and the target resolves that prerequisite separately.
    tables: ['status_lists'],
  },
  {
    family: 'core',
    module: 'integrations',
    tables: ['webhook_configs'],
  },
  {
    family: 'admin',
    module: 'credentials',
    tables: ['secret_key_vault'],
  },
  {
    family: 'admin',
    module: 'authorization',
    tables: [
      'admin_ip_allowlist',
      'admin_policies',
      'admin_roles',
      'agent_baseline_assignments',
      'agent_policy_definitions',
      'agent_policy_versions',
    ],
  },
  {
    family: 'admin',
    module: 'integrations',
    tables: ['admin_config_history', 'admin_destinations', 'internal_notification_routes'],
  },
];

const PHASE5_SETTINGS_PARTITIONS: Readonly<Record<string, readonly string[]>> = {
  'admin:admin_config_history': ['identity_mapping_level'],
  'admin:agent_baseline_assignments': ['baseline_assignment'],
};

export const PHASE5_SQLITE_DATASET_REGISTRATIONS: readonly InstalledSqliteDatasetRegistration[] =
  PHASE5_SQLITE_TABLE_GROUPS.flatMap(({ family, module, tables }) =>
    tables.map((table) => {
      const partitions = PHASE5_SETTINGS_PARTITIONS[`${family}:${table}`];
      return {
        family,
        table,
        dataset: {
          id: partitions ? `${family}.${table}.settings` : `${family}.${table}`,
          module,
          kind: 'settings' as const,
          store: 'database' as const,
          schemaVersion: 1,
          disposition: 'include' as const,
        },
        ...(partitions ? { partitions } : {}),
      };
    })
  );

const tenantRuntimeCacheGenerations = {
  family: 'admin',
  table: 'admin_coordination_state',
  dataset: {
    id: 'admin.admin_coordination_state.tenant_state',
    module: 'authorization',
    kind: 'tenant_state',
    store: 'database',
    schemaVersion: 1,
    disposition: 'include',
  },
  partitions: ['runtime_cache_generation'],
} as const satisfies InstalledSqliteDatasetRegistration;

/** Tables whose source rows are deliberately regenerated from restored authoritative state. */
export const PHASE5_REBUILT_TABLES = [
  'lookup_coordination_state',
  'lookup_identifiers',
  'lookup_tenant_aliases',
] as const;

export const PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS = [
  ...PHASE4_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS,
  ...PHASE5_SQLITE_DATASET_REGISTRATIONS,
  tenantRuntimeCacheGenerations,
] as const;
