import type { MigrationSchemaFamily } from '../control-plane/migration-stream-contract.js';
import type { InstalledSqliteDatasetRegistration } from './installed-sqlite-datasets.js';
import type { TenantPortabilityModuleId } from './module-contract.js';

type Phase3Module = Extract<
  TenantPortabilityModuleId,
  'tenant-runtime' | 'applications' | 'authorization' | 'consent' | 'mapping'
>;

interface Phase3TableGroup {
  family: MigrationSchemaFamily;
  module: Phase3Module;
  tables: readonly string[];
}

/**
 * Phase 3 SQL scope. This list is intentionally independent from the physical table classifier:
 * classification alone never makes a table exportable or assigns it to a module.
 */
export const PHASE3_SQLITE_TABLE_GROUPS: readonly Phase3TableGroup[] = [
  {
    family: 'admin',
    module: 'tenant-runtime',
    tables: ['settings_documents'],
  },
  {
    family: 'core',
    module: 'tenant-runtime',
    tables: ['tenant_domains', 'tenants'],
  },
  {
    family: 'core',
    module: 'applications',
    tables: ['application_launchers', 'check_api_keys', 'oauth_clients', 'web_origin_registry'],
  },
  {
    family: 'core',
    module: 'authorization',
    tables: [
      'check_resources',
      'custom_claim_schemas',
      'group_role_assignments',
      'groups',
      'oidc_scopes',
      'policy_rules',
      'relation_definitions',
      'resource_permissions',
      'role_assignment_rules',
      'roles',
      'token_claim_rules',
    ],
  },
  {
    family: 'core',
    module: 'consent',
    tables: ['consent_statement_versions', 'consent_statements'],
  },
  {
    family: 'admin',
    module: 'mapping',
    tables: [
      'field_mapping_sets',
      'field_mapping_versions',
      'identity_mapping_reviews',
      'mapping_profile_versions',
      'mapping_profiles',
      'schema_catalog_versions',
      'schema_catalogs',
    ],
  },
];

const PHASE3_SETTINGS_PARTITIONS: Readonly<Record<string, readonly string[]>> = {
  'core:resource_permissions': ['role', 'group'],
  'admin:identity_mapping_reviews': ['test_fixture'],
  'admin:settings_documents': ['tenant', 'client'],
};

export const PHASE3_SQLITE_DATASET_REGISTRATIONS: readonly InstalledSqliteDatasetRegistration[] =
  PHASE3_SQLITE_TABLE_GROUPS.flatMap(({ family, module, tables }) =>
    tables.map((table) => {
      const partitions = PHASE3_SETTINGS_PARTITIONS[`${family}:${table}`];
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
