import type { PlannedInstalledSqliteDataset } from './installed-sqlite-datasets.js';
import {
  inspectPhase4SqliteReferences,
  phase4SqliteRestoreDependencies,
  phase4SqliteRestoreOverrides,
  phase4SqliteRestoreTransform,
  phase4SqliteVerificationIgnoredColumns,
} from './phase4-sqlite-references.js';
import { PHASE4_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from './phase4-sqlite-modules.js';
import { PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from './phase5-sqlite-modules.js';
import type {
  TenantPortableDependency,
  TenantPortableRecordIdentity,
} from './reference-contract.js';
import type {
  PortableSqliteRow,
  SqliteDatasetInspectionPolicy,
} from './sqlite-dataset-inspector.js';
import { portableWebhookSecret } from './portable-webhook-secret.js';
import {
  isPlatformProfileId,
  type PlatformProfileKind,
} from '../../repositories/admin/platform-profile';

const previousIds = new Set(
  PHASE4_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map(({ dataset }) => dataset.id)
);
const phase5Ids = new Set(
  PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map(({ dataset }) => dataset.id)
);
const registrations = new Map(
  PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
    registration.dataset.id,
    registration,
  ])
);
const byTable = new Map(
  PHASE5_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
    `${registration.family}:${registration.table}`,
    registration.dataset,
  ])
);

interface Rule {
  from: string;
  columns: readonly string[];
  to: string;
  nullable?: boolean;
  validationOnly?: boolean;
  when?: { column: string; equals: string };
}

function id(family: 'core' | 'admin', table: string): string {
  const dataset = byTable.get(`${family}:${table}`);
  if (!dataset) throw new Error('backup_phase5_reference_registry');
  return dataset.id;
}

const RULES: readonly Rule[] = [
  { from: id('core', 'flow_versions'), columns: ['flow_id'], to: id('core', 'flows') },
  { from: id('core', 'flow_assignments'), columns: ['flow_id'], to: id('core', 'flows') },
  {
    from: id('core', 'flows'),
    columns: ['published_version_id'],
    to: id('core', 'flow_versions'),
    nullable: true,
    validationOnly: true,
  },
  {
    from: id('admin', 'mapping_profile_versions'),
    columns: ['issuance_flow_id'],
    to: id('core', 'flows'),
    nullable: true,
    when: { column: 'version_kind', equals: 'credential_version' },
  },
  {
    from: id('admin', 'mapping_profile_versions'),
    columns: ['issuance_flow_version_id'],
    to: id('core', 'flow_versions'),
    nullable: true,
    when: { column: 'version_kind', equals: 'credential_version' },
  },
  {
    from: id('admin', 'mapping_profile_versions'),
    columns: ['verification_flow_id'],
    to: id('core', 'flows'),
    nullable: true,
    when: { column: 'version_kind', equals: 'credential_version' },
  },
  {
    from: id('admin', 'mapping_profile_versions'),
    columns: ['verification_flow_version_id'],
    to: id('core', 'flow_versions'),
    nullable: true,
    when: { column: 'version_kind', equals: 'credential_version' },
  },
  {
    from: id('admin', 'secret_key_vault'),
    columns: ['tenant_id'],
    to: id('core', 'tenants'),
  },
  {
    from: id('admin', 'secret_key_vault'),
    columns: ['parent_id'],
    to: id('admin', 'secret_key_vault'),
    nullable: true,
  },
  {
    from: id('admin', 'secret_key_vault'),
    columns: ['active_version_id'],
    to: id('admin', 'secret_key_vault'),
    nullable: true,
    validationOnly: true,
  },
  {
    from: id('admin', 'secret_key_vault'),
    columns: ['resource_id'],
    to: id('admin', 'admin_destinations'),
    when: { column: 'vault_domain', equals: 'credential_secret' },
  },
] as const;

function invalid(): never {
  throw new Error('backup_phase5_reference_invalid');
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

function scalarReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): TenantPortableDependency[] {
  if (
    datasetId === 'admin.mapping_profile_versions' &&
    'version_kind' in row &&
    row.version_kind?.[1] === 'credential_version'
  ) {
    const issuanceFlow = field(row, 'issuance_flow_id');
    if (issuanceFlow[0] !== 'text' || !issuanceFlow[1]) invalid();
  }
  return RULES.filter(({ from }) => from === datasetId).flatMap((rule) => {
    if (rule.when) {
      if (!(rule.when.column in row)) return [];
      const condition = field(row, rule.when.column);
      if (condition[0] !== 'text') invalid();
      if (condition[1] !== rule.when.equals) return [];
    }
    const values = rule.columns.map((column) => field(row, column));
    const nulls = values.filter(([type, value]) => type === 'null' && value === null).length;
    if (nulls === values.length && rule.nullable) return [];
    if (nulls) invalid();
    return [reference(identity, rule.to, values)];
  });
}

function parseJsonObject(row: PortableSqliteRow, column: string): Record<string, unknown> | null {
  const value = field(row, column);
  if (value[0] === 'null' && value[1] === null) return null;
  if (value[0] !== 'text' || typeof value[1] !== 'string') invalid();
  if (new TextEncoder().encode(value[1]).length > 4 * 1024 * 1024) invalid();
  try {
    const parsed: unknown = JSON.parse(value[1]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid();
    return parsed as Record<string, unknown>;
  } catch {
    return invalid();
  }
}

function collectNamedString(value: unknown, name: string, output: Set<string>, depth = 0): void {
  if (depth > 64 || output.size > 4096) invalid();
  if (Array.isArray(value)) {
    for (const item of value) collectNamedString(item, name, output, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === name) {
      if (typeof item !== 'string' || !item || item.length > 1024) invalid();
      output.add(item);
    }
    collectNamedString(item, name, output, depth + 1);
  }
}

function flowReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): TenantPortableDependency[] {
  const columns =
    datasetId === 'core.flows'
      ? ['graph_definition', 'compiled_plan', 'draft_editor_json', 'draft_runtime_base_json']
      : datasetId === 'core.flow_versions'
        ? ['runtime_snapshot_json', 'editor_snapshot_json']
        : [];
  const screenIds = new Set<string>();
  const authenticationProfileIds = new Set<string>();
  const sessionProfileIds = new Set<string>();
  for (const column of columns) {
    const value = parseJsonObject(row, column);
    if (!value) continue;
    collectNamedString(value, 'screen_ref', screenIds);
    collectNamedString(value, 'authentication_profile_ref', authenticationProfileIds);
    collectNamedString(value, 'session_profile_ref', sessionProfileIds);
  }
  // A profile of the tenant's own travels with it: a Flow's draft needs it in the bundle. Past
  // versions are not held to it (one may name a profile deleted once nothing ran it any more).
  // `default` is the tenant's settings (no row), and a platform profile (`pmp_…`, `psp_…`) is the
  // target environment's, checked there as an outside dependency, not in the bundle.
  // A Flow deleted (its row kept) is held to nothing either: a profile it named may be deleted
  // since, as the delete checks only Flows still there.
  const deletedAt = datasetId === 'core.flows' ? row.deleted_at : undefined;
  const flowDeleted = deletedAt !== undefined && deletedAt[1] !== null;
  const ownProfiles = (ids: Set<string>, kind: PlatformProfileKind, table: string) =>
    datasetId !== 'core.flows' || flowDeleted
      ? []
      : [...ids]
          .filter((profileId) => profileId !== 'default' && !isPlatformProfileId(kind, profileId))
          .map((profileId) => reference(identity, id('admin', table), [['text', profileId]]));
  return [
    ...[...screenIds].map((screenId) => reference(identity, 'core.screens', [['text', screenId]])),
    ...ownProfiles(authenticationProfileIds, 'method', 'settings_documents'),
    ...ownProfiles(sessionProfileIds, 'session', 'settings_documents'),
  ];
}

function assignmentTarget(
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): TenantPortableDependency[] {
  const type = field(row, 'target_type');
  const target = field(row, 'target_id');
  if (type[0] !== 'text' || type[1] === null) invalid();
  if (type[1] === 'tenant') {
    if (target[0] !== 'null' || target[1] !== null) invalid();
    return [];
  }
  if (target[0] !== 'text' || !target[1]) invalid();
  if (type[1] === 'oidc_client')
    return [reference(identity, 'core.oauth_clients', [['text', identity.tenantId], target])];
  if (type[1] === 'saml_sp')
    return [reference(identity, 'core.external_identity_providers', [target])];
  if (type[1] === 'credential_profile')
    return [reference(identity, 'admin.mapping_profiles', [target])];
  return invalid();
}

export function inspectPhase5SqliteReferences(
  datasetId: string,
  row: PortableSqliteRow,
  identity: TenantPortableRecordIdentity
): readonly TenantPortableDependency[] {
  if (previousIds.has(datasetId))
    return [
      ...inspectPhase4SqliteReferences(datasetId, row, identity),
      ...scalarReferences(datasetId, row, identity),
    ];
  if (!phase5Ids.has(datasetId)) invalid();
  return [
    ...scalarReferences(datasetId, row, identity),
    ...flowReferences(datasetId, row, identity),
    ...(datasetId === 'core.flow_assignments' ? assignmentTarget(row, identity) : []),
  ];
}

export function phase5SqliteRestoreDependencies(datasetId: string): readonly string[] {
  if (previousIds.has(datasetId))
    return [
      ...new Set([
        ...phase4SqliteRestoreDependencies(datasetId),
        ...RULES.filter(
          (rule) => rule.from === datasetId && rule.to !== datasetId && !rule.validationOnly
        ).map(({ to }) => to),
      ]),
    ].sort();
  if (!phase5Ids.has(datasetId)) invalid();
  return [
    ...new Set(
      RULES.filter(
        (rule) => rule.from === datasetId && rule.to !== datasetId && !rule.validationOnly
      ).map(({ to }) => to)
    ),
  ].sort();
}

export const PHASE5_SENSITIVE_SQLITE_DATASETS = [
  'admin.secret_key_vault',
  'core.webhook_configs',
] as const;

export function phase5SqliteRestoreOverrides(
  datasetId: string
): Readonly<Record<string, readonly [string, string | null]>> | undefined {
  if (previousIds.has(datasetId)) return phase4SqliteRestoreOverrides(datasetId);
  if (!phase5Ids.has(datasetId)) invalid();
  if (datasetId === 'core.webhook_configs') return { secret_encrypted: ['null', null] };
  if (datasetId === 'admin.secret_key_vault') return { envelope_json: ['text', '{}'] };
  return undefined;
}

export function phase5SqliteRestoreTransform(
  datasetId: string
): SqliteDatasetInspectionPolicy['restoreTransform'] {
  if (previousIds.has(datasetId)) return phase4SqliteRestoreTransform(datasetId);
  if (!phase5Ids.has(datasetId)) invalid();
  return undefined;
}

export function phase5SqliteVerificationIgnoredColumns(datasetId: string): readonly string[] {
  if (previousIds.has(datasetId)) return phase4SqliteVerificationIgnoredColumns(datasetId);
  if (!phase5Ids.has(datasetId)) invalid();
  if (datasetId === 'core.webhook_configs') return ['secret_encrypted'];
  if (datasetId === 'admin.secret_key_vault') return ['envelope_json'];
  return [];
}

/** Build the complete settings policy and bind tenant-key rows to their opaque source identity. */
export function createPhase5SqliteInspectionPolicies(
  planned: readonly PlannedInstalledSqliteDataset[],
  input: {
    tenantKey: string;
    validateAdminEnvelope(datasetId: string, row: PortableSqliteRow): Promise<void>;
  }
): SqliteDatasetInspectionPolicy[] {
  if (!input.tenantKey || input.tenantKey.length > 256) invalid();
  if (
    planned.length !== registrations.size ||
    new Set(planned.map(({ dataset }) => dataset.id)).size !== planned.length
  )
    throw new Error('backup_phase5_plan_incomplete');
  const isTenantKeyOwned = (schema: PlannedInstalledSqliteDataset['capture']): boolean =>
    'parent' in schema
      ? isTenantKeyOwned(schema.parent.schema)
      : schema.tenantIdentity === 'tenantKey';
  return planned.map((entry) => {
    const registration = registrations.get(entry.dataset.id);
    if (
      !registration ||
      registration.family !== entry.family ||
      registration.table !== entry.table ||
      JSON.stringify(registration.dataset) !== JSON.stringify(entry.dataset) ||
      JSON.stringify(registration.partitions ?? []) !== JSON.stringify(entry.partitions ?? [])
    )
      throw new Error('backup_phase5_plan_mismatch');
    const restoreAfter = phase5SqliteRestoreDependencies(entry.dataset.id);
    const deferredColumns = entry.dataset.id === 'core.flows' ? ['published_version_id'] : [];
    const restoreOverrides = phase5SqliteRestoreOverrides(entry.dataset.id);
    const verificationIgnoredColumns = phase5SqliteVerificationIgnoredColumns(entry.dataset.id);
    const restoreTransform = phase5SqliteRestoreTransform(entry.dataset.id);
    const parentDataset =
      'parent' in entry.capture
        ? byTable.get(`${entry.family}:${entry.capture.parent.schema.table}`)
        : undefined;
    if ('parent' in entry.capture && !parentDataset) invalid();
    return {
      dataset: structuredClone(entry.dataset),
      schema: structuredClone(entry.capture),
      ...(entry.dataset.id === 'core.screens'
        ? {
            identityAliases: {
              id: 'screen-key-v1',
              aliases: (row: PortableSqliteRow, identity: TenantPortableRecordIdentity) => {
                const screenKey = field(row, 'screen_key');
                if (screenKey[0] !== 'text' || !screenKey[1]) invalid();
                return [{ ...identity, id: JSON.stringify([screenKey]) }];
              },
            },
          }
        : {}),
      ...(restoreAfter.length ? { restoreAfter } : {}),
      ...(deferredColumns.length ? { deferredColumns } : {}),
      ...(restoreOverrides ? { restoreOverrides } : {}),
      ...(verificationIgnoredColumns.length ? { verificationIgnoredColumns } : {}),
      ...(restoreTransform ? { restoreTransform } : {}),
      ...(isTenantKeyOwned(entry.capture) ? { tenantKey: input.tenantKey } : {}),
      ...(parentDataset
        ? { parentDataset: { id: parentDataset.id, module: parentDataset.module } }
        : {}),
      ...(entry.partitions ? { partitions: [...entry.partitions] } : {}),
      inspectRow: async (row, identity) => {
        if (entry.dataset.id === 'core.webhook_configs') portableWebhookSecret(row);
        if (entry.dataset.id === 'admin.secret_key_vault') {
          const domain = field(row, 'vault_domain');
          if (
            domain[0] !== 'text' ||
            ![
              'key_registry',
              'key_version',
              'credential_secret',
              'logging_key',
              'agent_secret',
            ].includes(domain[1] ?? '')
          )
            invalid();
          const requiresEnvelope =
            domain[1] === 'logging_key' ||
            (domain[1] === 'credential_secret' &&
              row.backend_type?.[1] === 'd1_encrypted_table' &&
              row.status?.[1] !== 'deleted');
          if (requiresEnvelope) {
            await input.validateAdminEnvelope(entry.dataset.id, row);
          } else {
            const envelope = field(row, 'envelope_json');
            if (envelope[0] !== 'null' || envelope[1] !== null) invalid();
          }
        }
        return inspectPhase5SqliteReferences(entry.dataset.id, row, identity);
      },
    };
  });
}
