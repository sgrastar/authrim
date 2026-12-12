import {
  restoreMappingSnapshotMetadata,
  restoreMappingVersionRow,
} from '../mapping-snapshot-equivalence.js';
import { SqliteDatasetShapeRefusal } from './sqlite-dataset-inspector.js';
import type { SqliteDatasetInspectionPolicy } from './sqlite-dataset-inspector.js';
import type { PlannedInstalledSqliteDataset } from './installed-sqlite-datasets.js';
import type { TenantPortabilityModuleId } from './module-contract.js';
import type {
  TenantPortableDependency,
  TenantPortableRecordIdentity,
} from './reference-contract.js';
import type { PortableSqliteRow } from './sqlite-dataset-inspector.js';
import { PHASE3_SQLITE_DATASET_REGISTRATIONS } from './phase3-sqlite-modules.js';
import { portableOauthClientSecret } from './portable-client-secret.js';

export interface Phase3SqliteReferenceRule {
  fromDatasetId: string;
  localColumns: readonly string[];
  toDatasetId: string;
  toModule: TenantPortabilityModuleId;
  nullable?: boolean;
  when?: { column: string; equals: string };
  /** Logical references are validated but may be excluded when they would invert storage order. */
  restoreOrdering?: 'required' | 'validation-only';
}

const byTable = new Map(
  PHASE3_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
    `${registration.family}:${registration.table}`,
    registration.dataset,
  ])
);

function dataset(family: 'core' | 'admin', table: string) {
  const value = byTable.get(`${family}:${table}`);
  if (!value) throw new Error(`phase3_reference_dataset_missing:${family}:${table}`);
  return value;
}

function relation(
  fromFamily: 'core' | 'admin',
  fromTable: string,
  localColumns: readonly string[],
  toFamily: 'core' | 'admin',
  toTable: string,
  options: Pick<Phase3SqliteReferenceRule, 'nullable' | 'when' | 'restoreOrdering'> = {}
): Phase3SqliteReferenceRule {
  const from = dataset(fromFamily, fromTable);
  const to = dataset(toFamily, toTable);
  return {
    fromDatasetId: from.id,
    localColumns,
    toDatasetId: to.id,
    toModule: to.module,
    ...options,
  };
}

const tenantReferences = PHASE3_SQLITE_DATASET_REGISTRATIONS.filter(
  ({ family, table }) => (family === 'core' || family === 'admin') && table !== 'tenants'
).map(({ dataset: from }) => ({
  fromDatasetId: from.id,
  localColumns: ['tenant_id'],
  toDatasetId: dataset('core', 'tenants').id,
  toModule: dataset('core', 'tenants').module,
}));

/**
 * Installed scalar reference graph for Phase 3. The column order is the target primary-key order.
 * Structured JSON references remain module-specific and are not inferred from uploaded values.
 */
export const PHASE3_SQLITE_REFERENCE_RULES: readonly Phase3SqliteReferenceRule[] = [
  ...tenantReferences,
  relation('core', 'groups', ['parent_group_id'], 'core', 'groups', { nullable: true }),
  relation('core', 'group_role_assignments', ['group_id'], 'core', 'groups'),
  relation('core', 'group_role_assignments', ['role_id'], 'core', 'roles'),
  relation('core', 'consent_statement_versions', ['statement_id'], 'core', 'consent_statements'),
  relation('core', 'web_origin_registry', ['tenant_id', 'client_id'], 'core', 'oauth_clients'),
  relation('core', 'role_assignment_rules', ['role_id'], 'core', 'roles'),
  relation('core', 'resource_permissions', ['subject_id'], 'core', 'roles', {
    when: { column: 'subject_type', equals: 'role' },
  }),
  relation('core', 'resource_permissions', ['subject_id'], 'core', 'groups', {
    when: { column: 'subject_type', equals: 'group' },
  }),
  relation(
    'admin',
    'field_mapping_sets',
    ['active_version_id'],
    'admin',
    'field_mapping_versions',
    { nullable: true, restoreOrdering: 'validation-only' }
  ),
  relation(
    'admin',
    'field_mapping_versions',
    ['field_mapping_set_id'],
    'admin',
    'field_mapping_sets'
  ),
  relation(
    'admin',
    'field_mapping_versions',
    ['catalog_version_id'],
    'admin',
    'schema_catalog_versions',
    { nullable: true }
  ),
  relation('admin', 'schema_catalog_versions', ['catalog_id'], 'admin', 'schema_catalogs', {
    nullable: true,
  }),
  relation('admin', 'mapping_profiles', ['base_profile_id'], 'admin', 'mapping_profiles', {
    nullable: true,
  }),
  relation(
    'admin',
    'mapping_profiles',
    ['active_version_id'],
    'admin',
    'mapping_profile_versions',
    { nullable: true, restoreOrdering: 'validation-only' }
  ),
  relation('admin', 'mapping_profile_versions', ['profile_id'], 'admin', 'mapping_profiles', {
    nullable: true,
  }),
  relation(
    'admin',
    'mapping_profile_versions',
    ['issuance_mapping_set_id'],
    'admin',
    'field_mapping_sets',
    { nullable: true }
  ),
  relation(
    'admin',
    'mapping_profile_versions',
    ['issuance_mapping_version_id'],
    'admin',
    'field_mapping_versions',
    { nullable: true }
  ),
  relation(
    'admin',
    'mapping_profile_versions',
    ['verification_mapping_set_id'],
    'admin',
    'field_mapping_sets',
    { nullable: true }
  ),
  relation(
    'admin',
    'mapping_profile_versions',
    ['verification_mapping_version_id'],
    'admin',
    'field_mapping_versions',
    { nullable: true }
  ),
];

function value(row: PortableSqliteRow, column: string) {
  const result = row[column];
  if (!result) throw new Error('backup_phase3_reference_column');
  return result;
}

function textValue(
  row: PortableSqliteRow,
  column: string,
  options: { nullable?: boolean } = {}
): string | null {
  const field = value(row, column);
  if (field[0] === 'null' && options.nullable) return null;
  if (field[0] !== 'text' || field[1] === null) throw new Error('backup_phase3_structured_value');
  return field[1];
}

function requiredTextValue(row: PortableSqliteRow, column: string): string {
  const result = textValue(row, column);
  if (result === null) throw new Error('backup_phase3_structured_value');
  return result;
}

function jsonObject(row: PortableSqliteRow, column: string): Readonly<Record<string, unknown>> {
  const encoded = requiredTextValue(row, column);
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Readonly<Record<string, unknown>>;
  } catch {
    throw new Error('backup_phase3_structured_json');
  }
}

/** The groups a launcher's audience names (`visibility.group_ids`), as dependencies. */
function launcherGroupDependencies(
  visibility: unknown,
  identity: TenantPortableRecordIdentity
): TenantPortableDependency[] {
  if (visibility === undefined) return [];
  if (!visibility || typeof visibility !== 'object' || Array.isArray(visibility))
    throw new Error('backup_phase3_structured_reference');
  const groupIds = (visibility as Record<string, unknown>).group_ids;
  if (groupIds === undefined) return [];
  if (
    !Array.isArray(groupIds) ||
    groupIds.length > 500 ||
    groupIds.some((groupId) => typeof groupId !== 'string' || !groupId || groupId.length > 200)
  )
    throw new Error('backup_phase3_structured_reference');
  return [...new Set(groupIds as string[])].map((groupId) =>
    installedIdDependency(identity, 'core', 'groups', groupId)
  );
}

function optionalJsonObject(
  row: PortableSqliteRow,
  column: string
): Readonly<Record<string, unknown>> | null {
  if (textValue(row, column, { nullable: true }) === null) return null;
  return jsonObject(row, column);
}

function stringArray(
  row: PortableSqliteRow,
  column: string,
  options: { nullable?: boolean; maxItems?: number } = {}
): readonly string[] {
  const encoded = textValue(row, column, { nullable: options.nullable });
  if (encoded === null) return [];
  try {
    const parsed: unknown = JSON.parse(encoded);
    const maxItems = options.maxItems ?? 1024;
    if (
      !Array.isArray(parsed) ||
      parsed.length > maxItems ||
      parsed.some((item) => typeof item !== 'string' || item.length === 0 || item.length > 1024)
    )
      throw new Error();
    return parsed as string[];
  } catch {
    throw new Error('backup_phase3_structured_json');
  }
}

function recordId(...values: string[]): string {
  return JSON.stringify(values.map((item) => ['text', item] as const));
}

function dependency(
  identity: TenantPortableRecordIdentity,
  target: { family: 'core' | 'admin'; table: string; id: string }
): TenantPortableDependency {
  const installed = dataset(target.family, target.table);
  return {
    from: identity,
    to: {
      module: installed.module,
      collection: installed.id,
      id: target.id,
      tenantId: identity.tenantId,
      meaning: 'resource',
      requirement: 'required',
    },
  };
}

function installedIdDependency(
  identity: TenantPortableRecordIdentity,
  family: 'core' | 'admin',
  table: string,
  id: string
): TenantPortableDependency {
  return dependency(identity, { family, table, id: recordId(id) });
}

function parseJsonObjectString(encoded: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Readonly<Record<string, unknown>>;
  } catch {
    throw new Error('backup_phase3_structured_json');
  }
}

function parseJsonArrayString(encoded: string, maxItems = 4096): readonly unknown[] {
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (!Array.isArray(parsed) || parsed.length > maxItems) throw new Error();
    return parsed as unknown[];
  } catch {
    throw new Error('backup_phase3_structured_json');
  }
}

function asPlainObject(
  candidate: unknown,
  errorCode = 'backup_phase3_structured_json'
): Readonly<Record<string, unknown>> {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    throw new Error(errorCode);
  return candidate as Readonly<Record<string, unknown>>;
}

function parseRefObject(candidate: unknown): Readonly<Record<string, unknown>> {
  if (typeof candidate === 'string') return parseJsonObjectString(candidate);
  return asPlainObject(candidate);
}

function profileReference(
  identity: TenantPortableRecordIdentity,
  ref: Readonly<Record<string, unknown>>
): TenantPortableDependency | null {
  const raw =
    typeof ref.profileId === 'string'
      ? ref.profileId
      : typeof ref.profile_id === 'string'
        ? ref.profile_id
        : null;
  if (!raw) return null;
  if (raw.startsWith('source-profile-')) {
    const id = raw.slice('source-profile-'.length);
    if (!id) throw new Error('backup_phase3_structured_reference');
    return dependency(identity, { family: 'admin', table: 'mapping_profiles', id: recordId(id) });
  }
  if (raw.startsWith('source_profile_'))
    return dependency(identity, {
      family: 'admin',
      table: 'mapping_profiles',
      id: recordId(raw),
    });
  if (raw.startsWith('destination-profile-')) {
    const id = raw.slice('destination-profile-'.length);
    if (!id) throw new Error('backup_phase3_structured_reference');
    return dependency(identity, {
      family: 'admin',
      table: 'mapping_profiles',
      id: recordId(id),
    });
  }
  if (raw.startsWith('destination_profile_'))
    return dependency(identity, {
      family: 'admin',
      table: 'mapping_profiles',
      id: recordId(raw),
    });
  return null;
}

function activationProfileReferences(
  identity: TenantPortableRecordIdentity,
  value: Readonly<Record<string, unknown>>
): readonly TenantPortableDependency[] {
  const references: TenantPortableDependency[] = [];
  const fields = [
    ['sourceProfileId', 'mapping_profiles'],
    ['destinationProfileId', 'mapping_profiles'],
  ] as const;
  for (const [column, table] of fields) {
    const raw = value[column];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024)
      throw new Error('backup_phase3_structured_reference');
    const normalized = raw.replace(/^source-profile-/, '').replace(/^destination-profile-/, '');
    if (!normalized) throw new Error('backup_phase3_structured_reference');
    references.push(
      dependency(identity, {
        family: 'admin',
        table,
        id: recordId(normalized),
      })
    );
  }
  return references;
}

function inspectStructuredReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): readonly TenantPortableDependency[] {
  if (datasetId === 'core.oauth_clients') {
    const tenantId = requiredTextValue(row, 'tenant_id');
    const dependencies = [
      ...new Set(
        stringArray(row, 'allowed_subject_token_clients', { nullable: true, maxItems: 1024 })
      ),
    ].map((clientId) =>
      dependency(identity, {
        family: 'core',
        table: 'oauth_clients',
        id: recordId(tenantId, clientId),
      })
    );
    const selector = optionalJsonObject(row, 'identity_mapping');
    if (!selector) return dependencies;
    const selectors = [
      [selector.fieldMappingSetId ?? selector.policySetId, 'field_mapping_sets'],
      [selector.fieldMappingVersionId ?? selector.policyVersionId, 'field_mapping_versions'],
      [selector.sourceProfileId, 'mapping_profiles'],
      [selector.destinationProfileId, 'mapping_profiles'],
    ] as const;
    for (const [raw, table] of selectors) {
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024)
        throw new Error('backup_phase3_structured_reference');
      const normalized = raw.replace(/^source-profile-/, '').replace(/^destination-profile-/, '');
      if (!normalized) throw new Error('backup_phase3_structured_reference');
      dependencies.push(installedIdDependency(identity, 'admin', table, normalized));
    }
    return dependencies;
  }

  if (datasetId === 'core.application_launchers') {
    const entryKind =
      'entry_kind' in row ? textValue(row, 'entry_kind', { nullable: true }) : 'tenant_launcher';
    if (entryKind === 'shared_state') {
      // A tenant's copy of a platform launcher is a link: what it names of the tenant is only the
      // groups it may be narrowed to. (The platform launcher itself is the environment's.)
      const copy = optionalJsonObject(row, 'copy_json');
      if (!copy) return [];
      if (copy.application_type !== 'standalone')
        throw new Error('backup_phase3_structured_reference');
      return launcherGroupDependencies(copy.visibility, identity);
    }
    const config = jsonObject(row, 'config_json');
    const id = requiredTextValue(row, 'id');
    if (config.id !== id) throw new Error('backup_phase3_structured_reference');
    const applicationType = config.application_type;
    const applicationId = config.application_id;
    if (
      !['standalone', 'oidc_client', 'saml_sp'].includes(
        typeof applicationType === 'string' ? applicationType : ''
      ) ||
      (applicationType !== 'standalone' &&
        (typeof applicationId !== 'string' || !applicationId || applicationId.length > 1024))
    )
      throw new Error('backup_phase3_structured_reference');
    const dependencies: TenantPortableDependency[] = [];
    if (applicationType === 'oidc_client') {
      const tenantId = requiredTextValue(row, 'tenant_id');
      dependencies.push(
        dependency(identity, {
          family: 'core',
          table: 'oauth_clients',
          id: recordId(tenantId, applicationId as string),
        })
      );
    }
    dependencies.push(...launcherGroupDependencies(config.visibility, identity));
    return dependencies;
  }

  if (datasetId === 'admin.schema_catalogs') {
    if (requiredTextValue(row, 'catalog_kind') === 'attribute_group') {
      stringArray(row, 'schema_json', { maxItems: 1024 });
    }
    return [];
  }

  if (datasetId === 'admin.field_mapping_sets') {
    if (!('activations_json' in row)) return [];
    const activations = parseJsonArrayString(requiredTextValue(row, 'activations_json'), 1024);
    const dependencies: TenantPortableDependency[] = [];
    for (const item of activations) {
      const activation = asPlainObject(item);
      const versionId = activation.field_mapping_version_id;
      if (typeof versionId !== 'string' || !versionId || versionId.length > 1024)
        throw new Error('backup_phase3_structured_reference');
      dependencies.push(
        installedIdDependency(identity, 'admin', 'field_mapping_versions', versionId)
      );
      if (
        activation.activation_scope_json !== undefined &&
        activation.activation_scope_json !== null
      ) {
        dependencies.push(
          ...activationProfileReferences(identity, parseRefObject(activation.activation_scope_json))
        );
      }
    }
    return dependencies;
  }

  assertMappingGraphBackupShape(datasetId, row);

  if (datasetId === 'admin.field_mapping_versions') {
    const dependencies: TenantPortableDependency[] = [];
    const collectProfileRef = (rawRef: unknown) => {
      if (rawRef === undefined || rawRef === null) return;
      const ref = profileReference(identity, parseRefObject(rawRef));
      if (ref) dependencies.push(ref);
    };
    if ('authoring_graph_json' in row) {
      const graph = jsonObject(row, 'authoring_graph_json');
      if (!Array.isArray(graph.rules) || graph.rules.length > 4096)
        throw new Error('backup_phase3_structured_json');
      for (const rawRule of graph.rules) {
        const rule = asPlainObject(rawRule);
        collectProfileRef(rule.target_ref_json);
        const edges = rule.edges ?? [];
        if (!Array.isArray(edges) || edges.length > 4096)
          throw new Error('backup_phase3_structured_json');
        for (const rawEdge of edges) {
          const edge = asPlainObject(rawEdge);
          collectProfileRef(edge.source_ref_json);
          collectProfileRef(edge.target_ref_json);
        }
        const steps = rule.steps ?? [];
        if (!Array.isArray(steps) || steps.length > 4096)
          throw new Error('backup_phase3_structured_json');
        for (const rawStep of steps) {
          const step = asPlainObject(rawStep);
          collectProfileRef(step.target_ref_json);
        }
        if (rule.validation_rules !== undefined) {
          if (!Array.isArray(rule.validation_rules) || rule.validation_rules.length > 4096)
            throw new Error('backup_phase3_structured_json');
          for (const rawValidation of rule.validation_rules) {
            collectProfileRef(asPlainObject(rawValidation).target_ref_json);
          }
        }
      }
      if (graph.validation_rules !== undefined) {
        if (!Array.isArray(graph.validation_rules) || graph.validation_rules.length > 4096)
          throw new Error('backup_phase3_structured_json');
        for (const rawValidation of graph.validation_rules) {
          collectProfileRef(asPlainObject(rawValidation).target_ref_json);
        }
      }
    }
    if ('policies_json' in row) {
      const policies = optionalJsonObject(row, 'policies_json');
      if (policies) {
        for (const [key, refField] of [
          ['release_rules', 'source_ref_json'],
          ['conflict_rules', 'target_ref_json'],
        ] as const) {
          const items = policies[key];
          if (items === undefined) continue;
          if (!Array.isArray(items) || items.length > 4096)
            throw new Error('backup_phase3_structured_json');
          for (const item of items) {
            collectProfileRef(asPlainObject(item)[refField]);
          }
        }
      }
    }
    if ('compiled_snapshots_json' in row) {
      const snapshots = parseJsonArrayString(
        requiredTextValue(row, 'compiled_snapshots_json'),
        1024
      );
      for (const rawSnapshot of snapshots) {
        const snapshot = asPlainObject(rawSnapshot);
        const catalogVersionId = snapshot.catalog_version_id;
        if (catalogVersionId === undefined || catalogVersionId === null) continue;
        if (
          typeof catalogVersionId !== 'string' ||
          !catalogVersionId ||
          catalogVersionId.length > 1024
        )
          throw new Error('backup_phase3_structured_reference');
        dependencies.push(
          installedIdDependency(identity, 'admin', 'schema_catalog_versions', catalogVersionId)
        );
      }
    }
    return dependencies;
  }

  return [];
}

export function assertMappingGraphBackupShape(datasetId: string, row: PortableSqliteRow): void {
  if (datasetId === 'admin.field_mapping_versions') {
    if ('edge_id' in row || 'target_ref_json' in row) {
      throw new SqliteDatasetShapeRefusal(
        'backup_mapping_graph_legacy_shape: restore with the old release, run migration 023, then export again'
      );
    }
    if ('authoring_graph_json' in row) {
      const graph = jsonObject(row, 'authoring_graph_json');
      if (!Array.isArray(graph.rules)) return;
      for (const rawRule of graph.rules) {
        if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) continue;
        const rule = rawRule as Record<string, unknown>;
        if (
          !('output_edge_id' in rule) ||
          !('output_step_id' in rule) ||
          !('target_ref_json' in rule)
        )
          throw new SqliteDatasetShapeRefusal(
            'backup_mapping_graph_legacy_shape: mapping rule outputs are required; run migration 023 before export'
          );
        if (Array.isArray(rule.steps)) {
          for (const rawStep of rule.steps) {
            if (
              rawStep &&
              typeof rawStep === 'object' &&
              !Array.isArray(rawStep) &&
              'edge_id' in rawStep
            ) {
              throw new SqliteDatasetShapeRefusal(
                'backup_mapping_graph_legacy_shape: restore with the old release, run migration 023, then export again'
              );
            }
          }
        }
      }
    }
  }
}

function referenceId(row: PortableSqliteRow, rule: Phase3SqliteReferenceRule): string | null {
  const values = rule.localColumns.map((column) => value(row, column));
  const nulls = values.filter(([type]) => type === 'null').length;
  if (nulls === values.length && rule.nullable) return null;
  if (nulls > 0) throw new Error('backup_phase3_reference_null');
  return JSON.stringify(values);
}

export function inspectPhase3SqliteReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): readonly TenantPortableDependency[] {
  if (datasetId === 'core.oauth_clients') portableOauthClientSecret(row);
  const dependencies: TenantPortableDependency[] = [
    ...inspectStructuredReferences(datasetId, row, identity),
  ];
  for (const rule of PHASE3_SQLITE_REFERENCE_RULES) {
    if (rule.fromDatasetId !== datasetId) continue;
    if (rule.when) {
      const condition = value(row, rule.when.column);
      if (condition[0] !== 'text') throw new Error('backup_phase3_reference_condition');
      if (condition[1] !== rule.when.equals) continue;
    }
    const id = referenceId(row, rule);
    if (id === null) continue;
    dependencies.push({
      from: identity,
      to: {
        module: rule.toModule,
        collection: rule.toDatasetId,
        id,
        tenantId: identity.tenantId,
        meaning: 'resource',
        requirement: 'required',
      },
    });
  }
  return dependencies;
}

/** Restore prerequisites derived only from the installed reference graph. */
export function phase3SqliteRestoreDependencies(datasetId: string): readonly string[] {
  if (!PHASE3_SQLITE_DATASET_REGISTRATIONS.some(({ dataset }) => dataset.id === datasetId))
    throw new Error('backup_phase3_reference_dataset');
  return [
    ...new Set(
      PHASE3_SQLITE_REFERENCE_RULES.filter(
        (rule) =>
          rule.fromDatasetId === datasetId &&
          rule.toDatasetId !== datasetId &&
          rule.restoreOrdering !== 'validation-only'
      ).map((rule) => rule.toDatasetId)
    ),
  ].sort();
}

/** Nullable self references are linked only after every row in that table has been inserted. */
export function phase3SqliteDeferredColumns(datasetId: string): readonly string[] {
  if (!PHASE3_SQLITE_DATASET_REGISTRATIONS.some(({ dataset }) => dataset.id === datasetId))
    throw new Error('backup_phase3_reference_dataset');
  const rules = PHASE3_SQLITE_REFERENCE_RULES.filter(
    (rule) => rule.fromDatasetId === datasetId && rule.toDatasetId === datasetId
  );
  if (rules.some((rule) => !rule.nullable))
    throw new Error('backup_phase3_reference_deferred_required');
  return [...new Set(rules.flatMap((rule) => rule.localColumns))].sort();
}

/** Target-local projection state must never be copied from the source environment. */
export function phase3SqliteRestoreOverrides(
  datasetId: string
): Readonly<Record<string, readonly [string, string | null]>> | undefined {
  if (!PHASE3_SQLITE_DATASET_REGISTRATIONS.some(({ dataset }) => dataset.id === datasetId))
    throw new Error('backup_phase3_reference_dataset');
  return datasetId === 'admin.settings_documents.settings'
    ? {
        projection_state: ['text', 'pending'],
        projected_at: ['null', null],
      }
    : datasetId === 'core.oauth_clients'
      ? { logout_webhook_secret_encrypted: ['null', null] }
      : undefined;
}

/** Environment-encrypted values are restored and verified through the installed secret sidecar. */
export function phase3SqliteVerificationIgnoredColumns(datasetId: string): readonly string[] {
  if (!PHASE3_SQLITE_DATASET_REGISTRATIONS.some(({ dataset }) => dataset.id === datasetId))
    throw new Error('backup_phase3_reference_dataset');
  return datasetId === 'core.oauth_clients' ? ['logout_webhook_secret_encrypted'] : [];
}

async function restoreFieldMappingVersionRow(
  context: { operation: { id: string } },
  rowJson: string
): Promise<string> {
  const versioned = await restoreMappingVersionRow(context, rowJson);
  const row = JSON.parse(versioned) as Record<string, readonly [string, string | null]>;
  if ('compiled_snapshots_json' in row) {
    const field = row.compiled_snapshots_json;
    if (!field || field[0] !== 'text' || field[1] === null)
      throw new Error('backup_mapping_snapshot_metadata_invalid');
    const parsed: unknown = JSON.parse(field[1]);
    if (!Array.isArray(parsed)) throw new Error('backup_mapping_snapshot_metadata_invalid');
    const snapshots = parsed.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new Error('backup_mapping_snapshot_metadata_invalid');
      const snapshot = { ...(entry as Record<string, unknown>) };
      if (snapshot.metadata_json !== undefined && snapshot.metadata_json !== null) {
        if (typeof snapshot.metadata_json !== 'string')
          throw new Error('backup_mapping_snapshot_metadata_invalid');
      }
      snapshot.metadata_json = restoreMappingSnapshotMetadata(
        (snapshot.metadata_json as string | null | undefined) ?? null
      );
      return snapshot;
    });
    if (
      !snapshots.some((snapshot) => snapshot.lifecycle_state === 'active') &&
      row.compiled_snapshot_state?.[0] === 'text' &&
      row.compiled_snapshot_state[1] === 'active' &&
      row.compiled_snapshot_hash?.[0] === 'text' &&
      row.compiled_snapshot_hash[1]
    ) {
      snapshots.push({
        id: row.active_snapshot_id?.[1] ?? `snap_${row.id?.[1] ?? 'restored'}`,
        catalog_version_id: row.catalog_version_id?.[1] ?? null,
        snapshot_hash: row.compiled_snapshot_hash[1],
        compatibility_range: row.compatibility_range?.[1] ?? null,
        artifact_ref: null,
        lifecycle_state: 'active',
        compiled_at: 0,
        activated_at: null,
        expires_at: null,
        metadata_json: restoreMappingSnapshotMetadata(null),
      });
    }
    row.compiled_snapshots_json = ['text', JSON.stringify(snapshots)];
  }
  return JSON.stringify(row);
}

/** Installed rewrite of a source row before it is written and verified. */
export function phase3SqliteRestoreTransform(
  datasetId: string
): SqliteDatasetInspectionPolicy['restoreTransform'] {
  if (!PHASE3_SQLITE_DATASET_REGISTRATIONS.some(({ dataset }) => dataset.id === datasetId))
    throw new Error('backup_phase3_reference_dataset');
  return datasetId === 'admin.field_mapping_versions'
    ? {
        id: 'mapping-version-local-authority-v2',
        transform: restoreFieldMappingVersionRow,
      }
    : undefined;
}

/** Build import inspectors only from the sealed SQL plan and the installed Phase 3 registry. */
export function createPhase3SqliteInspectionPolicies(
  planned: readonly PlannedInstalledSqliteDataset[]
): SqliteDatasetInspectionPolicy[] {
  const registrations = new Map(
    PHASE3_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
      registration.dataset.id,
      registration,
    ])
  );
  if (
    planned.length !== registrations.size ||
    new Set(planned.map(({ dataset }) => dataset.id)).size !== planned.length
  )
    throw new Error('backup_phase3_plan_incomplete');
  return planned.map((entry) => {
    const registration = registrations.get(entry.dataset.id);
    if (
      !registration ||
      registration.family !== entry.family ||
      registration.table !== entry.table ||
      JSON.stringify(registration.dataset) !== JSON.stringify(entry.dataset) ||
      JSON.stringify(registration.partitions ?? []) !== JSON.stringify(entry.partitions ?? [])
    )
      throw new Error('backup_phase3_plan_mismatch');
    const restoreAfter = phase3SqliteRestoreDependencies(entry.dataset.id);
    const deferredColumns = phase3SqliteDeferredColumns(entry.dataset.id);
    const restoreOverrides = phase3SqliteRestoreOverrides(entry.dataset.id);
    const verificationIgnoredColumns = phase3SqliteVerificationIgnoredColumns(entry.dataset.id);
    const restoreTransform = phase3SqliteRestoreTransform(entry.dataset.id);
    return {
      dataset: structuredClone(entry.dataset),
      schema: structuredClone(entry.capture),
      ...(restoreAfter.length ? { restoreAfter } : {}),
      ...(deferredColumns.length ? { deferredColumns } : {}),
      ...(restoreOverrides ? { restoreOverrides } : {}),
      ...(verificationIgnoredColumns.length ? { verificationIgnoredColumns } : {}),
      ...(restoreTransform ? { restoreTransform } : {}),
      ...(entry.partitions ? { partitions: [...entry.partitions] } : {}),
      ...(entry.dataset.id === 'admin.field_mapping_versions'
        ? {
            rowShape: {
              id: 'mapping-graph-023',
              assert: (row: PortableSqliteRow) =>
                assertMappingGraphBackupShape(entry.dataset.id, row),
            },
          }
        : {}),
      inspectRow: async (row, identity) =>
        inspectPhase3SqliteReferences(entry.dataset.id, row, identity),
    };
  });
}
