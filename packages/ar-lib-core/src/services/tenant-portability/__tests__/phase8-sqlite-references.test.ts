import { describe, expect, it, vi } from 'vitest';
import { TENANT_DATASET_ROW_PARTITIONS } from '../dataset-registry.js';
import type { PlannedInstalledSqliteDataset } from '../installed-sqlite-datasets.js';
import {
  PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS,
  PHASE8_SQLITE_DATASET_REGISTRATIONS,
} from '../phase8-sqlite-modules.js';
import {
  createPhase8SqliteInspectionPolicies,
  inspectPhase8SqliteReferences,
  PHASE8_INSTALLED_TENANT_SEED_DATASETS,
  phase8SqliteRestoreDependencies,
} from '../phase8-sqlite-references.js';
import { PORTABLE_TENANT_KEY } from '../portable-tenant-key.js';
import { createSqliteDatasetInspectorFactory } from '../sqlite-dataset-inspector.js';
import type { TenantBundleManifest } from '../bundle-manifest.js';

const text = (value: string) => ['text', value] as const;
const nil = ['null', null] as const;
const restoreHold = () => ({ write: vi.fn(), verify: vi.fn() });

function planned(): PlannedInstalledSqliteDataset[] {
  return PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map((registration, ordinal) => {
    const partitionRule = TENANT_DATASET_ROW_PARTITIONS.find(
      (entry) => entry.family === registration.family && entry.table === registration.table
    );
    const partitionColumn = partitionRule?.column ?? 'resource_type';
    const seedTimestampTables = ['admin_policies', 'admin_roles', 'admin_user_attributes'];
    const baseColumns = seedTimestampTables.includes(registration.table)
      ? ['id', 'tenant_id', 'created_at', 'updated_at']
      : ['id', 'tenant_id'];
    return {
      ordinal,
      firstOrdinal: 0,
      resourceId: `${registration.family}-db`,
      family: registration.family,
      table: registration.table,
      dataset: structuredClone(registration.dataset),
      ...(registration.partitions ? { partitions: [...registration.partitions] } : {}),
      capture: {
        table: registration.table,
        columns: registration.partitions ? [...baseColumns, partitionColumn] : baseColumns,
        primaryKey: ['id'],
        uniqueKeys: [],
        tenantColumn: 'tenant_id',
        ...(registration.partitions
          ? {
              rowPartition: {
                column: partitionColumn,
                values: PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.filter(
                  (candidate) =>
                    candidate.family === registration.family &&
                    candidate.table === registration.table
                ).flatMap((candidate) => candidate.partitions ?? []),
              },
            }
          : {}),
      },
    };
  });
}

const identity = {
  module: 'users' as const,
  collection: 'core.contact_points',
  id: 'contact-a',
  tenantId: 'tenant-a',
};

describe('Phase 8 SQL references', () => {
  it('builds an exact cumulative plan and preserves the physical restore graph', () => {
    const policies = createPhase8SqliteInspectionPolicies(planned(), {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => `target-${source}`),
      resolvePluginReference: vi.fn(async (_context, _source, plugin) => `target-${plugin}`),
      restoreHold: restoreHold(),
    });
    expect(policies).toHaveLength(PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.length);
    expect(phase8SqliteRestoreDependencies('core.group_memberships')).toContain('core.groups');
    expect(
      inspectPhase8SqliteReferences(
        'core.group_memberships',
        { group_id: text('staff') },
        { ...identity, collection: 'core.group_memberships' }
      )
    ).toMatchObject([{ to: { collection: 'core.groups' } }]);
    expect(
      policies.find(({ dataset }) => dataset.id === 'core.contact_points')?.restoreAfter
    ).toEqual(['core.identity_accounts', 'core.identity_subjects']);
    expect(
      policies.find(({ dataset }) => dataset.id === 'core.subject_verifications')?.restoreOverrides
    ).toEqual({ vp_request_id: nil });
    expect(
      policies.find(({ dataset }) => dataset.id === 'admin.admin_users')?.restoreDisposition
    ).toBe('reference_only');
    for (const datasetId of [
      'admin.admin_policies',
      'admin.admin_roles',
      'admin.admin_user_attributes.definitions',
    ]) {
      const policy = policies.find(({ dataset }) => dataset.id === datasetId);
      expect(policy?.verificationIgnoredColumns, datasetId).toEqual(['created_at', 'updated_at']);
      expect(policy?.restoreTransform?.id, datasetId).toBe(
        `phase8-seed-timestamps-v1:${datasetId}`
      );
    }
    expect(
      policies.find(({ dataset }) => dataset.id === 'admin.admin_role_assignments')
        ?.restoreTransform?.id
    ).toBe('phase8-restore-v1:admin.admin_role_assignments');
    for (const datasetId of PHASE8_INSTALLED_TENANT_SEED_DATASETS) {
      expect(
        policies.find(({ dataset }) => dataset.id === datasetId)?.restoreAllowsAdditionalRows,
        datasetId
      ).toBe(true);
      expect(
        policies.find(({ dataset }) => dataset.id === datasetId)?.restoreReplacesInstalledSeedRows,
        datasetId
      ).toBe(true);
    }
    for (const datasetId of ['core.oauth_clients', 'core.web_origin_registry']) {
      expect(
        policies.find(({ dataset }) => dataset.id === datasetId)?.restoreAllowsAdditionalRows,
        datasetId
      ).toBe(true);
    }
    expect(
      policies.find(({ dataset }) => dataset.id === 'core.webhook_configs')
        ?.restoreAllowsAdditionalRows
    ).toBeUndefined();
    expect(
      policies.find(({ dataset }) => dataset.id === 'core.totp_credentials')?.restoreOverrides
    ).toMatchObject({
      secret_encrypted: ['text', 'backup-pending'],
      secret_key_version: ['integer', '1'],
    });
  });

  it('pins the target tenant key for datasets owned through a parent table', () => {
    const plan = planned();
    const parentEntry = plan.find(({ dataset }) => dataset.id === 'admin.agent_execution_plans')!;
    parentEntry.capture = {
      table: 'agent_execution_plans',
      columns: ['id', 'version', 'tenant_key'],
      primaryKey: ['id', 'version'],
      uniqueKeys: [],
      tenantColumn: 'tenant_key',
      tenantIdentity: 'tenantKey',
    };
    const childEntry = plan.find(
      ({ dataset }) => dataset.id === 'admin.agent_bulk_tenant_executions'
    )!;
    childEntry.capture = {
      table: 'agent_bulk_tenant_executions',
      columns: ['id', 'bulk_plan_id', 'bulk_plan_version'],
      primaryKey: ['id'],
      uniqueKeys: [],
      parent: {
        childColumns: ['bulk_plan_id', 'bulk_plan_version'],
        schema: structuredClone(parentEntry.capture),
      },
    };
    const policy = createPhase8SqliteInspectionPolicies(plan, {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => `target-${source}`),
      resolvePluginReference: vi.fn(async (_context, _source, plugin) => `target-${plugin}`),
      restoreHold: restoreHold(),
    }).find(({ dataset }) => dataset.id === 'admin.agent_bulk_tenant_executions');
    expect(policy).toMatchObject({
      tenantKey: PORTABLE_TENANT_KEY,
      restoreTenantKey: 'tenant-key-a',
    });
  });

  it('pins the installed seed timestamp exception as a valid restore transform', async () => {
    const policy = createPhase8SqliteInspectionPolicies(planned(), {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => `target-${source}`),
      resolvePluginReference: vi.fn(async (_context, _source, plugin) => `target-${plugin}`),
      restoreHold: restoreHold(),
    }).find(({ dataset }) => dataset.id === 'admin.admin_policies')!;
    const manifest: TenantBundleManifest = {
      formatVersion: 1,
      bundleId: 'a'.repeat(32),
      source: { tenantId: 'default', issuer: 'https://issuer.example', productVersion: '0.4.2' },
      selection: {
        settings: true,
        users: true,
        admin: true,
        artifacts: true,
        logs: { audit: true, other: true, sensitive: true, period: 'all' },
      },
      snapshotId: 'snapshot-a',
      boundaryUnixMs: 100,
      inventoryDigestSha256: 'b'.repeat(64),
      datasets: [policy.dataset],
    };
    const inspector = await createSqliteDatasetInspectorFactory(policy)(policy.dataset, manifest);
    await inspector.dispose();
  });

  it('preserves destination runtime registry generations and signed routing metadata', () => {
    const plan = planned();
    const runtimeRegistry = plan.find(
      ({ dataset }) => dataset.id === 'admin.admin_coordination_state.tenant_state'
    )!;
    runtimeRegistry.capture = {
      table: 'admin_coordination_state',
      columns: [
        'scope_id',
        'namespace',
        'state_key',
        'epoch_or_version',
        'correlation_id',
        'value_json',
        'lease_owner',
        'updated_at',
      ],
      primaryKey: ['scope_id', 'namespace', 'state_key'],
      uniqueKeys: [],
      tenantColumn: 'scope_id',
      rowPartition: {
        column: 'namespace',
        values: ['runtime_cache_generation', 'operational_notification'],
      },
    };
    const policy = createPhase8SqliteInspectionPolicies(plan, {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => `target-${source}`),
      resolvePluginReference: vi.fn(async (_context, _source, plugin) => `target-${plugin}`),
      restoreHold: restoreHold(),
    }).find(({ dataset }) => dataset.id === 'admin.admin_coordination_state.tenant_state');
    expect(policy).toMatchObject({
      restoreReplacesInstalledSeedRows: true,
      restorePreservedSeedColumns: [
        'epoch_or_version',
        'correlation_id',
        'value_json',
        'lease_owner',
        'updated_at',
      ],
      verificationIgnoredColumns: [
        'epoch_or_version',
        'correlation_id',
        'value_json',
        'lease_owner',
        'updated_at',
      ],
    });
  });

  it('rekeys tenant metadata and tenant-key primary keys only after portable inspection', () => {
    const plan = planned();
    const tenant = plan.find(({ dataset }) => dataset.id === 'core.tenants')!;
    tenant.capture = {
      table: 'tenants',
      columns: ['id', 'tenant_key'],
      primaryKey: ['id'],
      uniqueKeys: [['tenant_key']],
      tenantColumn: 'id',
    };
    const index = plan.find(({ dataset }) => dataset.id === 'admin.log_chunk_record_index')!;
    index.capture = {
      table: 'log_chunk_record_index',
      columns: ['tenant_key', 'log_type', 'plane', 'record_id'],
      primaryKey: ['tenant_key', 'log_type', 'plane', 'record_id'],
      uniqueKeys: [],
      tenantColumn: 'tenant_key',
      tenantIdentity: 'tenantKey',
    };
    const policies = createPhase8SqliteInspectionPolicies(plan, {
      tenantKey: 'target-key',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => source),
      resolvePluginReference: vi.fn(async (_context, source) => source),
      restoreHold: restoreHold(),
    });
    expect(policies.find(({ dataset }) => dataset.id === 'core.tenants')).toMatchObject({
      restoreOverrides: { tenant_key: text('target-key') },
    });
    expect(
      policies.find(({ dataset }) => dataset.id === 'admin.log_chunk_record_index')
    ).toMatchObject({
      tenantKey: PORTABLE_TENANT_KEY,
      restoreTenantKey: 'target-key',
      restoreIdentityOverrides: { tenant_key: text('target-key') },
    });
  });

  it('rejects incomplete, duplicate, or altered installed plans', () => {
    const valid = planned();
    const input = {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => source),
      resolvePluginReference: vi.fn(async (_context, source) => source),
      restoreHold: restoreHold(),
    };
    expect(() => createPhase8SqliteInspectionPolicies(valid.slice(1), input)).toThrow(
      'backup_phase8_plan_incomplete'
    );
    expect(() =>
      createPhase8SqliteInspectionPolicies([...valid.slice(0, -1), valid[0]], input)
    ).toThrow('backup_phase8_plan_incomplete');
    const altered = structuredClone(valid);
    altered[altered.length - 1].table = 'changed';
    expect(() => createPhase8SqliteInspectionPolicies(altered, input)).toThrow(
      'backup_phase8_plan_mismatch'
    );
  });

  it('preserves historical choices without requiring a current Mapping Set or client', () => {
    const datasetId = 'admin.admin_config_history.settings';
    expect(
      inspectPhase8SqliteReferences(
        datasetId,
        {
          id: text('history-a'),
          tenant_id: text('tenant-a'),
          resource_type: text('identity_mapping_level'),
          tier_or_scope: text('client'),
          client_id: text('deleted-client'),
          actor_id: text('deleted-admin'),
          before_json: text(JSON.stringify({ setId: 'deleted-set' })),
          after_json: text(JSON.stringify({ setId: 'different-deleted-set' })),
          status: text('committed'),
        },
        { ...identity, module: 'integrations', collection: datasetId }
      )
    ).toEqual([]);
    expect(phase8SqliteRestoreDependencies(datasetId)).toEqual([]);
  });

  it('emits required references for simple and composite physical foreign keys', () => {
    expect(
      inspectPhase8SqliteReferences(
        'core.contact_points',
        { account_id: text('account-a'), subject_id: text('subject-a') },
        identity
      ).map(({ to }) => [to.collection, to.id])
    ).toEqual([
      ['core.identity_accounts', JSON.stringify([text('account-a')])],
      ['core.identity_subjects', JSON.stringify([text('subject-a')])],
    ]);
    expect(
      inspectPhase8SqliteReferences(
        'admin.agent_bulk_tenant_executions',
        {
          bulk_plan_id: text('plan-a'),
          bulk_plan_version: ['integer', '2'],
        },
        { ...identity, collection: 'admin.agent_bulk_tenant_executions' }
      )[0]?.to.id
    ).toBe(JSON.stringify([text('plan-a'), ['integer', '2']]));
  });

  it('maps operational Admin principals while preserving typed non-Admin subjects', async () => {
    const resolveAdminReference = vi.fn(async (_context, source: string) => `target-${source}`);
    const policies = createPhase8SqliteInspectionPolicies(planned(), {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference,
      resolvePluginReference: vi.fn(async (_context, source) => source),
      restoreHold: restoreHold(),
    });
    const assignment = policies.find(
      ({ dataset }) => dataset.id === 'admin.admin_role_assignments'
    );
    const transformed = await assignment?.restoreTransform?.transform(
      {} as never,
      JSON.stringify({
        id: text('assignment-a'),
        tenant_id: text('tenant-a'),
        admin_user_id: text('source-a'),
      }),
      'write'
    );
    expect(JSON.parse(transformed ?? '{}').admin_user_id).toEqual(text('target-source-a'));
    expect(resolveAdminReference).toHaveBeenCalledWith(expect.anything(), 'source-a');
    // One frozen-mapping lookup per mapped column sizes the restore batches.
    expect(assignment?.restoreTransform?.statementsPerRow).toBe(1);
    const statements = (id: string) =>
      policies.find(({ dataset }) => dataset.id === id)?.restoreTransform?.statementsPerRow;
    expect(statements('admin.admin_agent_grants')).toBe(2);
    expect(statements('admin.approval_requests')).toBe(1);

    expect(
      inspectPhase8SqliteReferences(
        'admin.admin_role_assignments',
        { admin_user_id: text('source-a'), admin_role_id: text('role-a') },
        { ...identity, module: 'admin-auth', collection: 'admin.admin_role_assignments' }
      ).filter(({ to }) => to.collection === 'admin.admin_users')
    ).toHaveLength(1);

    expect(
      inspectPhase8SqliteReferences(
        'admin.approval_requests',
        {
          detail_object_catalog_id: nil,
          requester_subject_type: text('end_user'),
          requester_subject_id: text('user-a'),
          approvals_json: text(
            JSON.stringify([{ id: 'ap-1', subject_type: 'end_user', subject_id: 'user-b' }])
          ),
        },
        { ...identity, module: 'admin', collection: 'admin.approval_requests' }
      ).filter(({ to }) => to.collection === 'admin.admin_users')
    ).toEqual([]);
  });

  it('maps active plugin account state to the target environment installation identity', async () => {
    const resolvePluginReference = vi.fn(
      async (_context, _source: string, plugin: string) => `target-${plugin}`
    );
    const policies = createPhase8SqliteInspectionPolicies(planned(), {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope: vi.fn(),
      resolveAdminReference: vi.fn(async (_context, source) => source),
      resolvePluginReference,
      restoreHold: restoreHold(),
    });
    for (const datasetId of ['core.plugin_account_metadata']) {
      const policy = policies.find(({ dataset }) => dataset.id === datasetId);
      const transformed = await policy?.restoreTransform?.transform(
        {} as never,
        JSON.stringify({
          tenant_id: text('tenant-a'),
          plugin_installation_id: text('source-installation'),
          plugin_id: text('example-plugin'),
        }),
        'write'
      );
      expect(JSON.parse(transformed ?? '{}').plugin_installation_id).toEqual(
        text('target-example-plugin')
      );
    }
    expect(resolvePluginReference).toHaveBeenCalledTimes(1);
  });

  it('matches SQLite nullable-FK semantics and rejects malformed typed fields', () => {
    expect(
      inspectPhase8SqliteReferences(
        'core.identity_accounts',
        { primary_subject_id: nil },
        { ...identity, collection: 'core.identity_accounts' }
      )
    ).toEqual([]);
    expect(() =>
      inspectPhase8SqliteReferences(
        'core.contact_points',
        { account_id: text('account-a') },
        identity
      )
    ).toThrow('backup_phase8_reference_invalid');
  });

  it('validates every sensitive Phase 8 transport row with the installed port', async () => {
    const validatePhase8Envelope = vi.fn();
    const policy = createPhase8SqliteInspectionPolicies(planned(), {
      tenantKey: 'tenant-key-a',
      validateAdminEnvelope: vi.fn(),
      validatePhase8Envelope,
      resolveAdminReference: vi.fn(async (_context, source) => source),
      resolvePluginReference: vi.fn(async (_context, source) => source),
      restoreHold: restoreHold(),
    }).find(({ dataset }) => dataset.id === 'pii.pii_identity_operations');
    expect(policy).toBeDefined();
    await policy!.inspectRow({}, { ...identity, collection: 'pii.pii_identity_operations' });
    expect(validatePhase8Envelope).toHaveBeenCalledWith('pii.pii_identity_operations', {});
  });

  it('pins every generated dependency target to the cumulative installed registry', () => {
    const ids = new Set(
      PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.map(({ dataset }) => dataset.id)
    );
    for (const { dataset } of PHASE8_SQLITE_DATASET_REGISTRATIONS) {
      for (const dependency of phase8SqliteRestoreDependencies(dataset.id)) {
        expect(ids.has(dependency), `${dataset.id} -> ${dependency}`).toBe(true);
      }
    }
  });
});
