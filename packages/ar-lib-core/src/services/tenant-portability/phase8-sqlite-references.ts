import type { PlannedInstalledSqliteDataset } from './installed-sqlite-datasets.js';
import {
  createPhase5SqliteInspectionPolicies,
  inspectPhase5SqliteReferences,
  phase5SqliteRestoreDependencies,
} from './phase5-sqlite-references.js';
import { PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from './phase5-sqlite-modules.js';
import { PHASE8_SQLITE_FOREIGN_KEY_RULES } from './phase8-sqlite-foreign-keys.js';
import {
  PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS,
  PHASE8_SQLITE_DATASET_REGISTRATIONS,
} from './phase8-sqlite-modules.js';
import type {
  TenantPortableDependency,
  TenantPortableRecordIdentity,
} from './reference-contract.js';
import type {
  PortableSqliteRow,
  SqliteDatasetInspectionPolicy,
} from './sqlite-dataset-inspector.js';
import type { TenantBackupStepContext } from './operation-executor.js';
import {
  PHASE8_RESTORE_HOLD_RULES,
  phase8RestoreHoldReason,
  phase8RestoreHoldRecordId,
} from './phase8-restore-holds.js';
import {
  assertEnvironmentTenantKey,
  assertPortableTenantKeyRow,
  portableTenantKeyColumn,
  PORTABLE_TENANT_KEY,
} from './portable-tenant-key.js';

const phase5Ids = new Set(
  PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map(({ dataset }) => dataset.id)
);
const phase8Ids = new Set(PHASE8_SQLITE_DATASET_REGISTRATIONS.map(({ dataset }) => dataset.id));
const registrations = new Map(
  PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
    registration.dataset.id,
    registration,
  ])
);
const byTable = new Map(
  PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
    `${registration.family}:${registration.table}`,
    registration.dataset,
  ])
);

export const PHASE8_SENSITIVE_SQLITE_DATASETS = [
  'admin.admin_users',
  'admin.agent_execution_plans',
  'core.core_audit_events',
  'core.notification_delivery_intents',
  'core.totp_credentials',
  'pii.linked_identities',
  'pii.pii_audit_events',
  'pii.pii_identity_operations',
] as const;

const sensitiveIds = new Set<string>(PHASE8_SENSITIVE_SQLITE_DATASETS);
const installedAdminSeedTimestampDatasets = new Set([
  'admin.admin_policies',
  'admin.admin_roles',
  'admin.admin_user_attributes.definitions',
]);

/**
 * Tenant rows installed by the fresh-install baseline. A restore target pins its complete seed
 * fingerprint before the first write, so these destination rows may remain when the source did not
 * contain them. Every source row is still verified independently and conflicting identities fail.
 */
export const PHASE8_INSTALLED_TENANT_SEED_DATASETS = [
  'admin.admin_coordination_state.tenant_state',
  'admin.admin_policies',
  'admin.admin_roles',
  'admin.admin_user_attributes.definitions',
  'admin.schema_catalog_versions',
  'admin.schema_catalogs',
  'admin.settings_documents.settings',
  // Core migration 013's terms of service and privacy policy (the baseline tenant's).
  'core.consent_statement_versions',
  'core.consent_statements',
  'core.custom_claim_schemas',
  'core.flow_assignments',
  'core.flow_versions',
  'core.flows',
  'core.oidc_scopes',
  'core.screens',
  'core.tenants',
] as const;

const installedTenantSeedDatasetIds = new Set<string>(PHASE8_INSTALLED_TENANT_SEED_DATASETS);
const targetGeneratedRowDatasetIds = new Set<string>([
  'admin.admin_jobs',
  'core.oauth_clients',
  'core.web_origin_registry',
]);

const restoreGeneratedSideEffectDatasetIds = new Set<string>([
  'core.core_event_outbox.users',
  'pii.pii_event_outbox',
]);

const derivedReferenceOnlyDatasetIds = new Set<string>([]);

export const PHASE8_RESTORED_SENSITIVE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  'admin.agent_execution_plans': ['execution_result_json'],
  'core.core_audit_events': ['reason_detail_encrypted', 'encryption_key_version'],
  'core.notification_delivery_intents': [
    'payload_key_id',
    'payload_envelope_json',
    'recipient_encrypted',
    'recipient_encryption_key_version',
  ],
  'core.totp_credentials': ['secret_encrypted', 'secret_key_version'],
  'pii.linked_identities': ['access_token_encrypted', 'refresh_token_encrypted'],
  'pii.pii_audit_events': ['values_encrypted', 'encryption_key_id', 'encryption_iv'],
};

function phase8SensitiveRestoreOverrides(
  datasetId: string
): Readonly<Record<string, readonly [string, string | null]>> | undefined {
  const columns = PHASE8_RESTORED_SENSITIVE_COLUMNS[datasetId];
  if (!columns) return undefined;
  const overrides: Record<string, readonly [string, string | null]> = {};
  for (const column of columns) {
    if (datasetId === 'core.core_audit_events' && column === 'encryption_key_version')
      overrides[column] = ['integer', '0'];
    else if (datasetId === 'core.totp_credentials' && column === 'secret_key_version')
      overrides[column] = ['integer', '1'];
    else if (datasetId === 'core.totp_credentials' && column === 'secret_encrypted')
      overrides[column] = ['text', 'backup-pending'];
    else if (
      datasetId === 'pii.pii_audit_events' &&
      ['encryption_key_id', 'encryption_iv'].includes(column)
    )
      overrides[column] = ['text', 'backup-pending'];
    else overrides[column] = ['null', null];
  }
  return overrides;
}

type AdminReferenceRule =
  | { columns: readonly string[] }
  | { subjectTypeColumn: string; subjectIdColumn: string; adminType: string };

/** Operational Admin references that must point at the explicitly mapped target principal. */
export const PHASE8_ADMIN_REFERENCE_RESTORE_RULES: Readonly<Record<string, AdminReferenceRule>> = {
  'admin.admin_agent_grants': { columns: ['grantor_id', 'delegator_id'] },
  'admin.admin_coordination_state.admin': { columns: ['lease_owner'] },
  'admin.admin_group_members': { columns: ['admin_user_id'] },
  'admin.admin_invitations': { columns: ['admin_user_id'] },
  'admin.admin_role_assignments': { columns: ['admin_user_id'] },
  'admin.admin_user_attributes.assignments': { columns: ['admin_user_id'] },
  'admin.agent_baseline_assignments.admin': { columns: ['user_id'] },
  'admin.identity_mapping_reviews.admin': { columns: ['assigned_to'] },
  'admin.approval_requests': {
    subjectTypeColumn: 'requester_subject_type',
    subjectIdColumn: 'requester_subject_id',
    adminType: 'admin_user',
  },
};

/** Active plugin-owned account state must use the installation identity derived for the target. */
export const PHASE8_PLUGIN_REFERENCE_RESTORE_DATASETS = ['core.plugin_account_metadata'] as const;

const pluginReferenceIds = new Set<string>(PHASE8_PLUGIN_REFERENCE_RESTORE_DATASETS);

function invalid(): never {
  throw new Error('backup_phase8_reference_invalid');
}

function field(row: PortableSqliteRow, column: string): readonly [string, string | null] {
  return row[column] ?? invalid();
}

function reference(
  identity: TenantPortableRecordIdentity,
  collection: string,
  values: readonly (readonly [string, string | null])[]
): TenantPortableDependency {
  const target = registrations.get(collection)?.dataset;
  if (!target) invalid();
  return {
    from: identity,
    to: {
      module: target.module,
      collection,
      id: JSON.stringify(values),
      tenantId: identity.tenantId,
      meaning: 'resource',
      requirement: 'required',
    },
  };
}

function optionalAdminReference(
  identity: TenantPortableRecordIdentity,
  value: readonly [string, string | null] | undefined
): TenantPortableDependency[] {
  if (!value || (value[0] === 'null' && value[1] === null)) return [];
  if (value[0] !== 'text' || value[1] === null || !value[1]) invalid();
  return [reference(identity, 'admin.admin_users', [value])];
}

function inspectMappedAdminReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): TenantPortableDependency[] {
  const rule = PHASE8_ADMIN_REFERENCE_RESTORE_RULES[datasetId];
  if (!rule) return [];
  if ('columns' in rule)
    return rule.columns.flatMap((column) => optionalAdminReference(identity, row[column]));
  const type = field(row, rule.subjectTypeColumn);
  if (type[0] !== 'text' || type[1] === null) invalid();
  const dependencies =
    type[1] === rule.adminType ? optionalAdminReference(identity, row[rule.subjectIdColumn]) : [];
  if (datasetId === 'admin.approval_requests' && 'approvals_json' in row) {
    const approvalsField = row.approvals_json;
    if (approvalsField && !(approvalsField[0] === 'null' && approvalsField[1] === null)) {
      if (approvalsField[0] !== 'text' || approvalsField[1] === null) invalid();
      let approvals: unknown;
      try {
        approvals = JSON.parse(approvalsField[1]);
      } catch {
        invalid();
      }
      if (!Array.isArray(approvals)) invalid();
      for (const item of approvals) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) invalid();
        const entry = item as Record<string, unknown>;
        if (entry.subject_type === 'admin_user') {
          if (typeof entry.subject_id !== 'string' || !entry.subject_id) invalid();
          dependencies.push(reference(identity, 'admin.admin_users', [['text', entry.subject_id]]));
        }
      }
    }
  }
  return dependencies;
}

// A membership's group lives in metadata, often a different physical database.
const phase8RowReferences = [
  ...PHASE8_SQLITE_FOREIGN_KEY_RULES,
  { from: 'core.group_memberships', columns: ['group_id'], to: 'core.groups' },
];

/** Validate logical references and physical foreign keys before any restore target is mutated. */
export function inspectPhase8SqliteReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): readonly TenantPortableDependency[] {
  if (phase5Ids.has(datasetId)) return inspectPhase5SqliteReferences(datasetId, row, identity);
  if (!phase8Ids.has(datasetId)) invalid();
  const physical = phase8RowReferences
    .filter(({ from }) => from === datasetId)
    .flatMap(({ columns, to }) => {
      const values = columns.map((column) => field(row, column));
      // SQLite does not enforce a composite FK when any child column is NULL.
      if (values.some(([type, value]) => type === 'null' && value === null)) return [];
      if (values.some(([type, value]) => type === 'null' || value === null)) invalid();
      return [reference(identity, to, values)];
    });
  const mapped = inspectMappedAdminReferences(datasetId, row, identity);
  return [...physical, ...mapped].filter(
    (dependency, index, values) =>
      values.findIndex(
        (candidate) =>
          candidate.to.collection === dependency.to.collection &&
          candidate.to.id === dependency.to.id &&
          candidate.to.requirement === dependency.to.requirement
      ) === index
  );
}

export function phase8SqliteRestoreDependencies(datasetId: string): readonly string[] {
  if (phase5Ids.has(datasetId)) return phase5SqliteRestoreDependencies(datasetId);
  if (!phase8Ids.has(datasetId)) invalid();
  return [
    ...new Set(
      phase8RowReferences
        .filter(({ from, to }) => from === datasetId && to !== from)
        .map(({ to }) => to)
    ),
  ].sort();
}

function phase8RestoreOverrides(
  datasetId: string
): Readonly<Record<string, readonly [string, string | null]>> | undefined {
  if (datasetId === 'admin.log_iceberg_governance.users')
    return {
      state: ['text', 'pending'],
      snapshot_id: ['null', null],
      scan_cursor_json: ['null', null],
      mutation_receipt_json: ['null', null],
      mutation_history_json: ['text', '[]'],
      removed_count: ['integer', '0'],
    };
  // Machine principals and their credentials belong to the target environment. A restored
  // tenant grant may retain its mapped human administrators, but never a source machine binding.
  if (datasetId === 'admin.admin_agent_grants') return { machine_principal_id: ['null', null] };
  // A VP request is an authentication transaction and is deliberately not restored. The
  // verification evidence remains valid independently of the nullable request correlation.
  if (datasetId === 'core.subject_verifications') return { vp_request_id: ['null', null] };
  return undefined;
}

/**
 * Build the complete Phase 8 SQL policy from the sealed installed plan. Earlier settings policies
 * are delegated unchanged, while every added dataset is checked against the pinned registry.
 */
export function createPhase8SqliteInspectionPolicies(
  planned: readonly PlannedInstalledSqliteDataset[],
  input: {
    tenantKey: string;
    validateAdminEnvelope(datasetId: string, row: PortableSqliteRow): Promise<void>;
    validatePhase8Envelope(datasetId: string, row: PortableSqliteRow): Promise<void>;
    resolveAdminReference?(
      context: TenantBackupStepContext,
      sourceAdminId: string
    ): Promise<string>;
    resolvePluginReference?(
      context: TenantBackupStepContext,
      sourceInstallationId: string,
      pluginId: string
    ): Promise<string>;
    restoreHold?: {
      write(
        context: TenantBackupStepContext,
        input: {
          datasetId: string;
          recordId: string;
          reason: string;
          rowJson: string;
        }
      ): Promise<void>;
      verify(
        context: TenantBackupStepContext,
        input: {
          datasetId: string;
          recordId: string;
          reason: string;
          rowJson: string;
        }
      ): Promise<void>;
    };
  }
): SqliteDatasetInspectionPolicy[] {
  assertEnvironmentTenantKey(input.tenantKey);
  if (
    planned.length !== registrations.size ||
    new Set(planned.map(({ dataset }) => dataset.id)).size !== planned.length
  )
    throw new Error('backup_phase8_plan_incomplete');

  const phase5Planned = planned.filter(({ dataset }) => phase5Ids.has(dataset.id));
  const previousPolicies = new Map(
    createPhase5SqliteInspectionPolicies(phase5Planned, {
      ...input,
      tenantKey: PORTABLE_TENANT_KEY,
    }).map((policy) => [policy.dataset.id, policy])
  );

  const preserveInstalledSeedTimestamps = (
    entry: PlannedInstalledSqliteDataset,
    policy: SqliteDatasetInspectionPolicy
  ): SqliteDatasetInspectionPolicy => {
    if (
      !installedAdminSeedTimestampDatasets.has(entry.dataset.id) ||
      !entry.capture.columns.includes('created_at') ||
      !entry.capture.columns.includes('updated_at')
    )
      return policy;
    if (policy.restoreTransform) invalid();
    return {
      ...policy,
      verificationIgnoredColumns: [
        ...new Set([...(policy.verificationIgnoredColumns ?? []), 'created_at', 'updated_at']),
      ],
      ...(policy.restoreReplacesInstalledSeedRows === true
        ? {
            restorePreservedSeedColumns: [
              ...new Set([
                ...(policy.restorePreservedSeedColumns ?? []),
                'created_at',
                'updated_at',
              ]),
            ],
          }
        : {}),
      restoreTransform: {
        id: `phase8-seed-timestamps-v1:${entry.dataset.id}`,
        async transform(
          _context: TenantBackupStepContext,
          rowJson: string,
          _mode: 'write' | 'defer' | 'verify'
        ) {
          return rowJson;
        },
      },
    };
  };

  const preserveTargetRuntimeRegistryState = (
    entry: PlannedInstalledSqliteDataset,
    policy: SqliteDatasetInspectionPolicy
  ): SqliteDatasetInspectionPolicy => {
    if (entry.dataset.id !== 'admin.admin_coordination_state.tenant_state') return policy;
    const targetOwnedColumns = [
      'epoch_or_version',
      'correlation_id',
      'value_json',
      'lease_owner',
      'updated_at',
    ].filter((column) => entry.capture.columns.includes(column));
    if (policy.restoreReplacesInstalledSeedRows !== true || !targetOwnedColumns.length)
      return policy;
    return {
      ...policy,
      verificationIgnoredColumns: [
        ...new Set([...(policy.verificationIgnoredColumns ?? []), ...targetOwnedColumns]),
      ],
      restorePreservedSeedColumns: [
        ...new Set([...(policy.restorePreservedSeedColumns ?? []), ...targetOwnedColumns]),
      ],
    };
  };

  const withTargetTenantKey = (
    entry: PlannedInstalledSqliteDataset,
    policy: SqliteDatasetInspectionPolicy
  ): SqliteDatasetInspectionPolicy => {
    const isTenantKeyOwned = (schema: PlannedInstalledSqliteDataset['capture']): boolean =>
      'parent' in schema
        ? isTenantKeyOwned(schema.parent.schema)
        : schema.tenantIdentity === 'tenantKey';
    const tenantKeyOwned = isTenantKeyOwned(entry.capture);
    const column = portableTenantKeyColumn(entry.capture);
    if (!column)
      return tenantKeyOwned
        ? { ...policy, tenantKey: PORTABLE_TENANT_KEY, restoreTenantKey: input.tenantKey }
        : policy;
    const directTenantKey =
      !('parent' in entry.capture) && entry.capture.tenantIdentity === 'tenantKey';
    const required = directTenantKey || entry.dataset.id === 'core.tenants';
    const target = ['text', input.tenantKey] as const;
    const primaryKey = entry.capture.primaryKey.includes(column);
    if (policy.restoreDisposition === 'reference_only') {
      const inspectRow = policy.inspectRow;
      return {
        ...policy,
        ...(tenantKeyOwned ? { tenantKey: PORTABLE_TENANT_KEY } : {}),
        inspectRow: async (row, identity) => {
          assertPortableTenantKeyRow(entry.capture, row, required);
          return inspectRow(row, identity);
        },
      };
    }
    const existing = primaryKey
      ? policy.restoreIdentityOverrides?.[column]
      : policy.restoreOverrides?.[column];
    if (existing && JSON.stringify(existing) !== JSON.stringify(target)) invalid();
    const inspectRow = policy.inspectRow;
    const keepProvisioning = entry.dataset.id === 'core.tenants';
    const preserveIsolationPolicy =
      keepProvisioning && entry.capture.columns.includes('isolation_policy');
    return {
      ...policy,
      ...(tenantKeyOwned
        ? { tenantKey: PORTABLE_TENANT_KEY, restoreTenantKey: input.tenantKey }
        : {}),
      ...(primaryKey
        ? {
            restoreIdentityOverrides: {
              ...policy.restoreIdentityOverrides,
              [column]: target,
            },
          }
        : {
            restoreOverrides: {
              ...policy.restoreOverrides,
              [column]: target,
            },
          }),
      ...(keepProvisioning
        ? {
            restoreOverrides: {
              ...policy.restoreOverrides,
              ...(!primaryKey ? { [column]: target } : {}),
              lifecycle_state: ['text', 'provisioning'] as const,
            },
            verificationIgnoredColumns: [
              ...new Set([
                ...(policy.verificationIgnoredColumns ?? []),
                'lifecycle_state',
                ...(preserveIsolationPolicy ? ['isolation_policy'] : []),
              ]),
            ],
            ...(preserveIsolationPolicy
              ? {
                  restorePreservedSeedColumns: [
                    ...new Set([...(policy.restorePreservedSeedColumns ?? []), 'isolation_policy']),
                  ],
                }
              : {}),
          }
        : {}),
      inspectRow: async (row, identity) => {
        assertPortableTenantKeyRow(entry.capture, row, required);
        return inspectRow(row, identity);
      },
    };
  };

  return planned.map((entry) => {
    const previous = previousPolicies.get(entry.dataset.id);
    if (previous) {
      const installedSeed = installedTenantSeedDatasetIds.has(entry.dataset.id);
      const seedAware = {
        ...previous,
        ...(installedSeed || targetGeneratedRowDatasetIds.has(entry.dataset.id)
          ? { restoreAllowsAdditionalRows: true }
          : {}),
        ...(installedSeed ? { restoreReplacesInstalledSeedRows: true } : {}),
        ...(restoreGeneratedSideEffectDatasetIds.has(entry.dataset.id)
          ? { restoreReconcilesGeneratedRows: true }
          : {}),
      };
      return withTargetTenantKey(
        entry,
        preserveTargetRuntimeRegistryState(entry, preserveInstalledSeedTimestamps(entry, seedAware))
      );
    }
    const registration = registrations.get(entry.dataset.id);
    if (
      !registration ||
      !phase8Ids.has(entry.dataset.id) ||
      registration.family !== entry.family ||
      registration.table !== entry.table ||
      JSON.stringify(registration.dataset) !== JSON.stringify(entry.dataset) ||
      JSON.stringify(registration.partitions ?? []) !== JSON.stringify(entry.partitions ?? [])
    )
      throw new Error('backup_phase8_plan_mismatch');

    const parentDataset =
      'parent' in entry.capture
        ? byTable.get(`${entry.family}:${entry.capture.parent.schema.table}`)
        : undefined;
    if ('parent' in entry.capture && !parentDataset) invalid();
    const restoreAfter = [
      ...new Set([
        ...phase8SqliteRestoreDependencies(entry.dataset.id),
        ...(parentDataset && parentDataset.id !== entry.dataset.id ? [parentDataset.id] : []),
      ]),
    ].sort();
    const sensitiveOverrides = phase8SensitiveRestoreOverrides(entry.dataset.id);
    const restoreOverrides = phase8RestoreOverrides(entry.dataset.id) ?? sensitiveOverrides;
    const adminReferenceRule = PHASE8_ADMIN_REFERENCE_RESTORE_RULES[entry.dataset.id];
    const resolveAdminReference = input.resolveAdminReference?.bind(input);
    if (adminReferenceRule && !resolveAdminReference)
      throw new Error('backup_phase8_admin_mapping_missing');

    const adminRestoreTransform = adminReferenceRule
      ? {
          id: `phase8-restore-v1:${entry.dataset.id}`,
          // One frozen-mapping lookup per mapped column.
          statementsPerRow: 'columns' in adminReferenceRule ? adminReferenceRule.columns.length : 1,
          async transform(
            context: TenantBackupStepContext,
            rowJson: string,
            _mode: 'write' | 'defer' | 'verify'
          ): Promise<string> {
            let transformed = rowJson;
            const parsed = JSON.parse(transformed) as Record<
              string,
              readonly [string, string | null]
            >;
            const map = async (column: string) => {
              const value = parsed[column];
              if (!value || (value[0] === 'null' && value[1] === null)) return;
              if (value[0] !== 'text' || value[1] === null || !value[1]) invalid();
              if (!resolveAdminReference) invalid();
              parsed[column] = ['text', await resolveAdminReference(context, value[1])] as const;
            };
            if ('columns' in adminReferenceRule)
              for (const column of adminReferenceRule.columns) await map(column);
            else {
              const type = parsed[adminReferenceRule.subjectTypeColumn];
              if (type?.[0] !== 'text' || type[1] === null) invalid();
              if (type[1] === adminReferenceRule.adminType)
                await map(adminReferenceRule.subjectIdColumn);
            }
            transformed = JSON.stringify(parsed);
            return transformed;
          },
        }
      : undefined;
    const pluginReferenceRule = pluginReferenceIds.has(entry.dataset.id);
    const resolvePluginReference = input.resolvePluginReference?.bind(input);
    if (pluginReferenceRule && !resolvePluginReference)
      throw new Error('backup_phase8_plugin_mapping_missing');
    const pluginRestoreTransform = pluginReferenceRule
      ? {
          id: `phase8-plugin-restore-v1:${entry.dataset.id}`,
          async transform(
            context: TenantBackupStepContext,
            rowJson: string,
            _mode: 'write' | 'defer' | 'verify'
          ): Promise<string> {
            const parsed = JSON.parse(rowJson) as Record<string, readonly [string, string | null]>;
            const installation = parsed.plugin_installation_id;
            const plugin = parsed.plugin_id;
            if (
              installation?.[0] !== 'text' ||
              installation[1] === null ||
              !installation[1] ||
              plugin?.[0] !== 'text' ||
              plugin[1] === null ||
              !plugin[1] ||
              !resolvePluginReference
            )
              invalid();
            parsed.plugin_installation_id = [
              'text',
              await resolvePluginReference(context, installation[1], plugin[1]),
            ];
            return JSON.stringify(parsed);
          },
        }
      : undefined;
    if (adminRestoreTransform && pluginRestoreTransform) invalid();
    const restoreTransform = adminRestoreTransform ?? pluginRestoreTransform;
    const verificationIgnoredColumns = [...new Set([...Object.keys(restoreOverrides ?? {})])];
    const holdRule = PHASE8_RESTORE_HOLD_RULES[entry.dataset.id];
    if (holdRule && !input.restoreHold) throw new Error('backup_phase8_restore_hold_missing');
    const holdInput = (rowJson: string) => {
      const reason = phase8RestoreHoldReason(entry.dataset.id, rowJson);
      if (!reason) throw new Error('backup_phase8_restore_hold_invalid');
      return {
        datasetId: entry.dataset.id,
        recordId: phase8RestoreHoldRecordId(entry.capture, rowJson),
        reason,
        rowJson,
      };
    };
    const restoreHold = holdRule
      ? {
          id: `phase8-hold-v1:${entry.dataset.id}`,
          async shouldHold(_context: TenantBackupStepContext, rowJson: string) {
            return phase8RestoreHoldReason(entry.dataset.id, rowJson) !== null;
          },
          async write(context: TenantBackupStepContext, rowJson: string) {
            if (!input.restoreHold) invalid();
            await input.restoreHold.write(context, holdInput(rowJson));
          },
          async verify(context: TenantBackupStepContext, rowJson: string) {
            if (!input.restoreHold) invalid();
            await input.restoreHold.verify(context, holdInput(rowJson));
          },
        }
      : undefined;

    return withTargetTenantKey(
      entry,
      preserveInstalledSeedTimestamps(entry, {
        dataset: structuredClone(entry.dataset),
        schema: structuredClone(entry.capture),
        ...(restoreAfter.length ? { restoreAfter } : {}),
        ...(restoreOverrides ? { restoreOverrides } : {}),
        ...(verificationIgnoredColumns.length ? { verificationIgnoredColumns } : {}),
        ...(entry.dataset.id === 'admin.admin_users' ||
        derivedReferenceOnlyDatasetIds.has(entry.dataset.id)
          ? { restoreDisposition: 'reference_only' as const }
          : {}),
        ...(adminReferenceRule ||
        installedTenantSeedDatasetIds.has(entry.dataset.id) ||
        targetGeneratedRowDatasetIds.has(entry.dataset.id)
          ? { restoreAllowsAdditionalRows: true }
          : {}),
        ...(installedTenantSeedDatasetIds.has(entry.dataset.id)
          ? { restoreReplacesInstalledSeedRows: true }
          : {}),
        ...(restoreTransform ? { restoreTransform } : {}),
        ...(restoreHold ? { restoreHold } : {}),
        ...(restoreGeneratedSideEffectDatasetIds.has(entry.dataset.id)
          ? { restoreReconcilesGeneratedRows: true }
          : {}),
        ...(entry.capture.tenantIdentity === 'tenantKey' ? { tenantKey: PORTABLE_TENANT_KEY } : {}),
        ...(parentDataset
          ? { parentDataset: { id: parentDataset.id, module: parentDataset.module } }
          : {}),
        ...(entry.partitions ? { partitions: [...entry.partitions] } : {}),
        inspectRow: async (row, identity) => {
          if (sensitiveIds.has(entry.dataset.id))
            await input.validatePhase8Envelope(entry.dataset.id, row);
          return inspectPhase8SqliteReferences(entry.dataset.id, row, identity);
        },
      })
    );
  });
}
