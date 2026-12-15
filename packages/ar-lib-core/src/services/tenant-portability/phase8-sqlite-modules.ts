import type { InstalledSqliteDatasetRegistration } from './installed-sqlite-datasets.js';
import type { TenantPortabilityModuleId } from './module-contract.js';
import {
  TENANT_DATASET_POLICIES,
  TENANT_DATASET_ROW_PARTITIONS,
  type TenantDatasetKind,
} from './dataset-registry.js';
import { PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from './phase5-sqlite-modules.js';

type Phase8Kind = Extract<
  TenantDatasetKind,
  | 'users'
  | 'admin'
  | 'audit'
  | 'history'
  | 'sensitive_logs'
  | 'delivery_state'
  | 'log_dependencies'
  | 'artifacts'
>;

/**
 * Phase 8 adds tenant-owned operational data. Rebuild, external, ephemeral and tenant-state
 * policies deliberately stay outside this SQL registry and require their dedicated adapters.
 */
export const PHASE8_SQLITE_KINDS: readonly Phase8Kind[] = [
  'users',
  'admin',
  'audit',
  'history',
  'sensitive_logs',
  'delivery_state',
  'log_dependencies',
  'artifacts',
] as const;

function moduleForKind(kind: Phase8Kind): TenantPortabilityModuleId {
  if (kind === 'users') return 'users';
  if (kind === 'admin' || kind === 'delivery_state') return 'admin';
  if (kind === 'artifacts') return 'artifacts';
  return 'logs';
}

const phase5Tables = new Set(
  PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map(({ family, table }) => `${family}:${table}`)
);

const partitionedTables = new Set(
  TENANT_DATASET_ROW_PARTITIONS.map(({ family, table }) => `${family}:${table}`)
);

function partitionedRegistration(
  family: 'core' | 'admin',
  table: string,
  suffix: string,
  kind: Phase8Kind,
  partitions: readonly string[]
): InstalledSqliteDatasetRegistration {
  return {
    family,
    table,
    dataset: {
      id: `${family}.${table}.${suffix}`,
      module: moduleForKind(kind),
      kind,
      store: 'database',
      schemaVersion: 1,
      disposition: 'include',
    },
    partitions,
  };
}

const PHASE8_PARTITIONED_REGISTRATIONS: readonly InstalledSqliteDatasetRegistration[] = [
  partitionedRegistration('core', 'core_event_outbox', 'users', 'users', [
    'account_lifecycle',
    'account_webhook',
    'plugin_hook',
    'guest_deletion_audit',
  ]),
  partitionedRegistration('core', 'dynamic_group_evaluations', 'users', 'users', [
    'user_evaluation',
  ]),
  partitionedRegistration('core', 'resource_permissions', 'users', 'users', ['user']),
  partitionedRegistration('core', 'support_operation_actions', 'admin', 'admin', ['action']),
  partitionedRegistration('admin', 'admin_audit_log', 'audit', 'audit', ['audit']),
  partitionedRegistration('admin', 'admin_audit_log', 'admin', 'admin', ['receipt']),
  partitionedRegistration('admin', 'admin_audit_log', 'history', 'history', [
    'login_attempt',
    'federation_validation',
  ]),
  partitionedRegistration('admin', 'admin_config_history', 'history', 'history', [
    'logging_destination_override',
  ]),
  partitionedRegistration('admin', 'admin_coordination_state', 'admin', 'admin', [
    'operational_notification',
  ]),
  // The identifier write ban of deleted accounts: exported with the users so a restore cannot
  // reopen identifier imports for an account the source had already deleted.
  partitionedRegistration('admin', 'admin_coordination_state', 'users', 'users', [
    'account_identifier_write',
  ]),
  partitionedRegistration('admin', 'admin_event_outbox', 'admin', 'admin', [
    'agent.token_revocation',
  ]),
  partitionedRegistration('admin', 'admin_user_attributes', 'definitions', 'admin', ['definition']),
  partitionedRegistration('admin', 'admin_user_attributes', 'assignments', 'admin', ['assignment']),
  partitionedRegistration('admin', 'agent_baseline_assignments', 'admin', 'admin', [
    'agent_consent',
  ]),
  partitionedRegistration('admin', 'identity_mapping_reviews', 'admin', 'admin', [
    'review_task',
    'review_task_group',
  ]),
  partitionedRegistration('admin', 'identity_mapping_reviews', 'history', 'history', [
    'failure_aggregate',
  ]),
  partitionedRegistration('admin', 'log_iceberg_governance', 'users', 'users', ['subject_erasure']),
  partitionedRegistration('admin', 'log_object_catalog', 'log_dependencies', 'log_dependencies', [
    'chunk',
    'manifest',
    'dlq_payload',
    'export_artifact',
    'chunk_manifest',
  ]),
  partitionedRegistration('admin', 'logging_delivery_events', 'admin', 'admin', ['dlq_item']),
  partitionedRegistration('admin', 'logging_delivery_events', 'history', 'history', [
    'delivery_event',
  ]),
  partitionedRegistration('admin', 'logging_usage_aggregates', 'admin', 'admin', [
    'usage',
    'quota_evaluation',
  ]),
  partitionedRegistration('admin', 'logging_usage_aggregates', 'history', 'history', [
    'delivery_bucket',
  ]),
];

/**
 * Complete Phase 8 SQL dataset set derived from the reviewed, exhaustive table classifier.
 * The registry digest is pinned by tests so a newly classified table still requires review.
 */
export const PHASE8_SQLITE_DATASET_REGISTRATIONS: readonly InstalledSqliteDatasetRegistration[] = [
  ...TENANT_DATASET_POLICIES.filter(
    (policy): policy is typeof policy & { kind: Phase8Kind } =>
      (PHASE8_SQLITE_KINDS as readonly TenantDatasetKind[]).includes(policy.kind) &&
      // Plugin Runner owns its database and exposes a bounded service snapshot. Management must
      // not receive the physical binding merely to implement tenant portability.
      policy.family !== 'plugin_runner' &&
      !phase5Tables.has(`${policy.family}:${policy.table}`) &&
      !partitionedTables.has(`${policy.family}:${policy.table}`)
  ).map(({ family, table, kind }) => ({
    family,
    table,
    dataset: {
      id: `${family}.${table}`,
      module: moduleForKind(kind),
      kind,
      store: 'database' as const,
      schemaVersion: 1,
      disposition: 'include' as const,
    },
  })),
  // Partitioned physical tables whose rows span independently selected categories.
  ...PHASE8_PARTITIONED_REGISTRATIONS,
].sort((left, right) => left.dataset.id.localeCompare(right.dataset.id));

export const PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS = [
  ...PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS,
  ...PHASE8_SQLITE_DATASET_REGISTRATIONS,
] as const;
