import { foreignKeyGroups } from './foreign-key-groups';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inventoryBackupSchemas } from '../../../../../../scripts/tenant-backup/schema-inventory';
import { MIGRATION_STREAM_CONTRACTS } from '../../control-plane/migration-stream-contract';
import { PHASE3_SQLITE_DATASET_REGISTRATIONS } from '../phase3-sqlite-modules';
import {
  inspectPhase3SqliteReferences,
  phase3SqliteDeferredColumns,
  phase3SqliteRestoreOverrides,
  phase3SqliteRestoreDependencies,
  phase3SqliteVerificationIgnoredColumns,
  PHASE3_SQLITE_REFERENCE_RULES,
} from '../phase3-sqlite-references';
import type { PortableSqliteRow } from '../sqlite-dataset-inspector';
import { validateTenantPortableReferences } from '../reference-contract';

const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
const inventory = inventoryBackupSchemas(root);
const registrations = new Map(
  PHASE3_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
    `${registration.family}:${registration.table}`,
    registration,
  ])
);

function row(values: Record<string, string | null>): PortableSqliteRow {
  return Object.fromEntries(
    Object.entries(values).map(([column, value]) => [
      column,
      value === null ? (['null', null] as const) : (['text', value] as const),
    ])
  );
}

function streamFor(family: 'core' | 'admin') {
  const contract = MIGRATION_STREAM_CONTRACTS.find(
    (candidate) => candidate.schemaFamily === family && candidate.dialect === 'sqlite'
  );
  return inventory.inspectedStreams.find((candidate) => candidate.id === contract?.id);
}

describe('Phase 3 installed SQL reference graph', () => {
  it('covers every declared foreign key between registered Phase 3 datasets', () => {
    for (const family of ['core', 'admin'] as const) {
      const stream = streamFor(family);
      if (!stream) throw new Error(`missing_stream:${family}`);
      for (const table of stream.tables) {
        const from = registrations.get(`${family}:${table.name}`);
        if (!from) continue;
        for (const foreignKeys of foreignKeyGroups(table.foreignKeys)) {
          const target = registrations.get(`${family}:${foreignKeys[0].parentTable}`);
          if (!target) continue;
          const parent = stream.tables.find(
            (candidate) => candidate.name === foreignKeys[0].parentTable
          );
          // Tenant ownership is validated separately. A redundant tenant column on an id-keyed
          // parent does not become part of that dataset's record identity.
          const tenantIsIdentity = parent?.columns.some(
            (column) => column.name === 'tenant_id' && column.primaryKeyPosition > 0
          );
          const localColumns = [...foreignKeys]
            .sort((left, right) => left.position - right.position)
            .filter(
              (key) =>
                key.parentColumn !== 'tenant_id' || tenantIsIdentity || foreignKeys.length === 1
            )
            .map((foreignKey) => foreignKey.column);
          expect(
            PHASE3_SQLITE_REFERENCE_RULES.some(
              (rule) =>
                rule.fromDatasetId === from.dataset.id &&
                rule.toDatasetId === target.dataset.id &&
                JSON.stringify(rule.localColumns) === JSON.stringify(localColumns)
            ),
            `${family}:${table.name}(${localColumns.join(',')}) -> ${foreignKeys[0].parentTable}`
          ).toBe(true);
        }
      }
    }
  });

  it('requires the tenant definition for every other Phase 3 SQL record', () => {
    const tenantDataset = registrations.get('core:tenants')?.dataset;
    if (!tenantDataset) throw new Error('missing_tenant_dataset');
    for (const registration of PHASE3_SQLITE_DATASET_REGISTRATIONS) {
      if (registration.table === 'tenants') continue;
      expect(
        PHASE3_SQLITE_REFERENCE_RULES.some(
          (rule) =>
            rule.fromDatasetId === registration.dataset.id &&
            rule.toDatasetId === tenantDataset.id &&
            JSON.stringify(rule.localColumns) === JSON.stringify(['tenant_id'])
        ),
        registration.dataset.id
      ).toBe(true);
    }
  });

  it('resolves settings permission subjects without introducing user dependencies', () => {
    const identity = {
      module: 'authorization',
      collection: 'core.resource_permissions.settings',
      id: 'permission',
      tenantId: 'tenant-a',
    };
    const role = inspectPhase3SqliteReferences(
      identity.collection,
      row({ tenant_id: 'tenant-a', subject_type: 'role', subject_id: 'role-a' }),
      identity
    );
    expect(role.map(({ to }) => [to.collection, to.id])).toEqual([
      ['core.tenants', '[["text","tenant-a"]]'],
      ['core.roles', '[["text","role-a"]]'],
    ]);

    const user = inspectPhase3SqliteReferences(
      identity.collection,
      row({ tenant_id: 'tenant-a', subject_type: 'user', subject_id: 'user-a' }),
      identity
    );
    expect(user.map(({ to }) => to.collection)).toEqual(['core.tenants']);
  });

  it('skips a nullable empty reference and rejects a missing required identity part', () => {
    const identity = {
      module: 'authorization',
      collection: 'core.groups',
      id: 'group',
      tenantId: 'tenant-a',
    };
    expect(
      inspectPhase3SqliteReferences(
        identity.collection,
        row({ tenant_id: 'tenant-a', parent_group_id: null }),
        identity
      ).map(({ to }) => to.collection)
    ).toEqual(['core.tenants']);
    expect(() =>
      inspectPhase3SqliteReferences(
        'core.web_origin_registry',
        row({ tenant_id: 'tenant-a', client_id: null }),
        { ...identity, collection: 'core.web_origin_registry' }
      )
    ).toThrow('backup_phase3_reference_null');
  });

  it('validates graph inputs and refuses legacy step columns', () => {
    const identity = {
      module: 'mapping' as const,
      collection: 'admin.field_mapping_versions',
      id: 'version',
      tenantId: 'tenant-a',
    };
    const dependencies = inspectPhase3SqliteReferences(
      identity.collection,
      row({
        tenant_id: 'tenant-a',
        field_mapping_set_id: 'set-a',
        catalog_version_id: 'catalog-v1',
        authoring_graph_json: JSON.stringify({
          rules: [
            {
              id: 'rule-a',
              output_edge_id: null,
              output_step_id: 'step',
              target_ref_json: '{"side":"canonical","namespace":"authrim.profile","path":"name"}',
              edges: [
                {
                  id: 'edge',
                  source_ref_json: '{"side":"source","namespace":"authrim.profile","path":"name"}',
                  target_ref_json:
                    '{"side":"canonical","namespace":"authrim.profile","path":"name"}',
                },
              ],
              steps: [
                {
                  id: 'step',
                  step_order: 0,
                  operation: 'trim',
                  parameters_json: '{}',
                  inputs: [{ position: 0, edge_id: 'edge', input_step_id: null, name: null }],
                },
              ],
            },
          ],
        }),
        policies_json: '{"release_rules":[],"conflict_rules":[]}',
        compiled_snapshots_json: '[{"id":"snap-1","catalog_version_id":"catalog-v1"}]',
      }),
      identity
    );
    expect(dependencies.map(({ to }) => to.collection)).toContain('admin.field_mapping_sets');
    expect(dependencies.map(({ to }) => to.collection)).toContain('admin.schema_catalog_versions');
    expect(() =>
      inspectPhase3SqliteReferences(
        'admin.field_mapping_versions',
        row({
          tenant_id: 'tenant-a',
          field_mapping_set_id: 'set-a',
          catalog_version_id: null,
          authoring_graph_json: JSON.stringify({
            rules: [
              {
                id: 'rule-a',
                output_edge_id: null,
                output_step_id: 'step',
                target_ref_json: '{}',
                steps: [{ id: 'step', edge_id: 'legacy-edge' }],
              },
            ],
          }),
          policies_json: '{"release_rules":[],"conflict_rules":[]}',
          compiled_snapshots_json: '[]',
        }),
        identity
      )
    ).toThrow('backup_mapping_graph_legacy_shape');
  });

  it('accepts only the bundle-only form of an OAuth client environment secret', () => {
    const identity = {
      module: 'applications' as const,
      collection: 'core.oauth_clients',
      id: 'client',
      tenantId: 'tenant-a',
    };
    const portable = JSON.stringify({
      version: 1,
      kind: 'oauth_logout_webhook_secret',
      value: 'fixture-secret',
    });
    expect(
      inspectPhase3SqliteReferences(
        identity.collection,
        row({
          tenant_id: 'tenant-a',
          client_id: 'client-a',
          allowed_subject_token_clients: null,
          identity_mapping: null,
          logout_webhook_secret_encrypted: portable,
        }),
        identity
      ).map(({ to }) => to.collection)
    ).toEqual(['core.tenants']);
    expect(() =>
      inspectPhase3SqliteReferences(
        identity.collection,
        row({
          tenant_id: 'tenant-a',
          client_id: 'client-a',
          allowed_subject_token_clients: null,
          identity_mapping: null,
          logout_webhook_secret_encrypted: 'enc:v1:gcm:source-ciphertext',
        }),
        identity
      )
    ).toThrow('backup_portable_client_secret_invalid');
  });

  it('requires every OAuth subject-token client named inside JSON', () => {
    const identity = {
      module: 'applications' as const,
      collection: 'core.oauth_clients',
      id: 'client',
      tenantId: 'tenant-a',
    };
    const references = inspectPhase3SqliteReferences(
      identity.collection,
      row({
        tenant_id: 'tenant-a',
        client_id: 'client-a',
        allowed_subject_token_clients: '["client-b","client-b","client-c"]',
        identity_mapping: null,
        logout_webhook_secret_encrypted: null,
      }),
      identity
    );
    expect(
      references.filter(({ to }) => to.collection === 'core.oauth_clients').map(({ to }) => to.id)
    ).toEqual([
      '[["text","tenant-a"],["text","client-b"]]',
      '[["text","tenant-a"],["text","client-c"]]',
    ]);
    expect(() =>
      inspectPhase3SqliteReferences(
        identity.collection,
        row({
          tenant_id: 'tenant-a',
          client_id: 'client-a',
          allowed_subject_token_clients: '{"client":"client-b"}',
          identity_mapping: null,
          logout_webhook_secret_encrypted: null,
        }),
        identity
      )
    ).toThrow('backup_phase3_structured_json');
  });

  it('requires mapping records selected by an OAuth client', () => {
    const identity = {
      module: 'applications' as const,
      collection: 'core.oauth_clients',
      id: 'client',
      tenantId: 'tenant-a',
    };
    const references = inspectPhase3SqliteReferences(
      identity.collection,
      row({
        tenant_id: 'tenant-a',
        client_id: 'client-a',
        allowed_subject_token_clients: null,
        identity_mapping: JSON.stringify({
          fieldMappingSetId: 'set-a',
          fieldMappingVersionId: 'version-a',
          sourceProfileId: 'source-profile-source_profile_a',
          destinationProfileId: 'destination_profile_a',
        }),
        logout_webhook_secret_encrypted: null,
      }),
      identity
    );
    expect(references.map(({ to }) => [to.collection, to.id])).toEqual([
      ['admin.field_mapping_sets', '[["text","set-a"]]'],
      ['admin.field_mapping_versions', '[["text","version-a"]]'],
      ['admin.mapping_profiles', '[["text","source_profile_a"]]'],
      ['admin.mapping_profiles', '[["text","destination_profile_a"]]'],
      ['core.tenants', '[["text","tenant-a"]]'],
    ]);
  });

  it('requires no mapping record of an OAuth client that opts out of identity mapping', () => {
    const identity = {
      module: 'applications' as const,
      collection: 'core.oauth_clients',
      id: 'client',
      tenantId: 'tenant-a',
    };
    const references = inspectPhase3SqliteReferences(
      identity.collection,
      row({
        tenant_id: 'tenant-a',
        client_id: 'client-a',
        allowed_subject_token_clients: null,
        identity_mapping: JSON.stringify({ mode: 'none' }),
        logout_webhook_secret_encrypted: null,
      }),
      identity
    );
    expect(references.map(({ to }) => [to.collection, to.id])).toEqual([
      ['core.tenants', '[["text","tenant-a"]]'],
    ]);
  });

  it('requires OIDC clients and groups referenced by application launchers', () => {
    const identity = {
      module: 'applications' as const,
      collection: 'core.application_launchers',
      id: 'launcher',
      tenantId: 'tenant-a',
    };
    const references = inspectPhase3SqliteReferences(
      identity.collection,
      row({
        tenant_id: 'tenant-a',
        id: 'launcher-a',
        config_json: JSON.stringify({
          id: 'launcher-a',
          application_type: 'oidc_client',
          application_id: 'client-a',
          visibility: { group_ids: ['group-a', 'group-a'] },
        }),
      }),
      identity
    );
    expect(references.map(({ to }) => [to.collection, to.id])).toEqual([
      ['core.oauth_clients', '[["text","tenant-a"],["text","client-a"]]'],
      ['core.groups', '[["text","group-a"]]'],
      ['core.tenants', '[["text","tenant-a"]]'],
    ]);
    expect(() =>
      inspectPhase3SqliteReferences(
        identity.collection,
        row({
          tenant_id: 'tenant-a',
          id: 'launcher-a',
          config_json: JSON.stringify({
            id: 'launcher-b',
            application_type: 'standalone',
          }),
        }),
        identity
      )
    ).toThrow('backup_phase3_structured_reference');
  });

  it('requires the groups a tenant’s copy of a shared launcher is narrowed to', () => {
    const identity = {
      module: 'applications' as const,
      collection: 'core.application_launchers',
      id: 'state',
      tenantId: 'tenant-a',
    };
    const state = (copy: unknown) =>
      row({
        tenant_id: 'tenant-a',
        id: 'plc_00000000-0000-4000-8000-000000000001',
        entry_kind: 'shared_state',
        config_json: '{}',
        hidden: '0',
        sort_order: null,
        copy_json: copy === null ? null : JSON.stringify(copy),
        copy_from_version: copy === null ? null : '1',
        created_at: '1',
        updated_at: '1',
      });
    const references = inspectPhase3SqliteReferences(
      identity.collection,
      state({ application_type: 'standalone', visibility: { group_ids: ['group-a'] } }),
      identity
    );
    expect(references.map(({ to }) => [to.collection, to.id])).toEqual([
      ['core.groups', '[["text","group-a"]]'],
      ['core.tenants', '[["text","tenant-a"]]'],
    ]);
    const plain = inspectPhase3SqliteReferences(identity.collection, state(null), identity);
    expect(plain.map(({ to }) => to.collection)).toEqual(['core.tenants']);
    expect(() =>
      inspectPhase3SqliteReferences(
        identity.collection,
        state({ application_type: 'oidc_client', application_id: 'client-a' }),
        identity
      )
    ).toThrow('backup_phase3_structured_reference');
  });

  it('blocks import when a structured reference is absent from the decoded bundles', () => {
    const source = {
      tenantId: 'tenant-a',
      issuer: 'https://tenant.example.test',
      productVersion: '0.4.2',
    };
    const launcher = {
      module: 'applications' as const,
      collection: 'core.application_launchers',
      id: '[["text","tenant-a"],["text","launcher-a"]]',
      tenantId: source.tenantId,
    };
    const references = inspectPhase3SqliteReferences(
      launcher.collection,
      row({
        tenant_id: source.tenantId,
        id: 'launcher-a',
        config_json: JSON.stringify({
          id: 'launcher-a',
          application_type: 'oidc_client',
          application_id: 'missing-client',
        }),
      }),
      launcher
    );
    const validation = validateTenantPortableReferences(
      [{ bundleId: 'bundle-a', source, records: [launcher], references }],
      source,
      new Set(['applications', 'tenant-runtime'])
    );
    expect(validation.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'missing_required_reference',
          record: expect.objectContaining({ collection: 'core.oauth_clients' }),
        }),
        expect.objectContaining({
          code: 'missing_required_reference',
          record: expect.objectContaining({ collection: 'core.tenants' }),
        }),
      ])
    );
  });

  it('requires profiles named by structured mapping references', () => {
    const identity = {
      module: 'mapping' as const,
      collection: 'admin.field_mapping_versions',
      id: 'version-a',
      tenantId: 'tenant-a',
    };
    const references = inspectPhase3SqliteReferences(
      identity.collection,
      row({
        tenant_id: 'tenant-a',
        field_mapping_set_id: 'set-a',
        catalog_version_id: null,
        authoring_graph_json: JSON.stringify({
          rules: [
            {
              id: 'rule-a',
              output_edge_id: 'edge-a',
              output_step_id: null,
              target_ref_json: '{}',
              edges: [
                {
                  id: 'edge-a',
                  source_ref_json: '{"profileId":"source-profile-source_profile_workforce"}',
                  target_ref_json: '{"profileId":"destination_profile_oidc"}',
                },
              ],
            },
          ],
        }),
        policies_json: '{"release_rules":[],"conflict_rules":[]}',
        compiled_snapshots_json: '[]',
      }),
      identity
    );
    expect(references.map(({ to }) => [to.collection, to.id])).toEqual([
      ['admin.mapping_profiles', '[["text","source_profile_workforce"]]'],
      ['admin.mapping_profiles', '[["text","destination_profile_oidc"]]'],
      ['core.tenants', '[["text","tenant-a"]]'],
      ['admin.field_mapping_sets', '[["text","set-a"]]'],
    ]);
    expect(() =>
      inspectPhase3SqliteReferences(
        identity.collection,
        row({
          tenant_id: 'tenant-a',
          field_mapping_set_id: 'set-a',
          catalog_version_id: null,
          authoring_graph_json: JSON.stringify({
            rules: [
              {
                id: 'rule-a',
                output_edge_id: 'edge-a',
                output_step_id: null,
                target_ref_json: '{}',
                edges: [{ id: 'edge-a', source_ref_json: '[]', target_ref_json: '{}' }],
              },
            ],
          }),
          policies_json: '{"release_rules":[],"conflict_rules":[]}',
          compiled_snapshots_json: '[]',
        }),
        identity
      )
    ).toThrow('backup_phase3_structured_json');
  });

  it('validates logical-key JSON without inventing record IDs', () => {
    const groupIdentity = {
      module: 'mapping' as const,
      collection: 'admin.schema_catalogs',
      id: 'group',
      tenantId: 'tenant-a',
    };
    expect(
      inspectPhase3SqliteReferences(
        groupIdentity.collection,
        row({
          tenant_id: 'tenant-a',
          catalog_kind: 'attribute_group',
          schema_json: '["email","department"]',
        }),
        groupIdentity
      ).map(({ to }) => to.collection)
    ).toEqual(['core.tenants']);
    expect(() =>
      inspectPhase3SqliteReferences(
        groupIdentity.collection,
        row({
          tenant_id: 'tenant-a',
          catalog_kind: 'attribute_group',
          schema_json: '{"field":"email"}',
        }),
        groupIdentity
      )
    ).toThrow('backup_phase3_structured_json');
  });

  it('contains no duplicate installed rules', () => {
    const identities = PHASE3_SQLITE_REFERENCE_RULES.map((rule) =>
      JSON.stringify([
        rule.fromDatasetId,
        rule.localColumns,
        rule.toDatasetId,
        rule.nullable ?? false,
        rule.when ?? null,
      ])
    );
    expect(new Set(identities).size).toBe(identities.length);
  });

  it('orders storage parents before children without creating profile activation cycles', () => {
    expect(phase3SqliteRestoreDependencies('core.consent_statement_versions')).toEqual([
      'core.consent_statements',
      'core.tenants',
    ]);
    expect(phase3SqliteRestoreDependencies('admin.mapping_profile_versions')).toContain(
      'admin.mapping_profiles'
    );
    expect(phase3SqliteRestoreDependencies('admin.mapping_profiles')).not.toContain(
      'admin.mapping_profile_versions'
    );
    expect(phase3SqliteRestoreDependencies('core.roles')).toEqual(['core.tenants']);
    // Roles do not inherit: nothing of a role waits for another role.
    expect(phase3SqliteDeferredColumns('core.roles')).toEqual([]);
    expect(phase3SqliteDeferredColumns('core.groups')).toEqual(['parent_group_id']);
    expect(phase3SqliteDeferredColumns('admin.mapping_profiles')).toEqual(['base_profile_id']);
    expect(phase3SqliteDeferredColumns('admin.field_mapping_sets')).toEqual([]);
    expect(phase3SqliteRestoreOverrides('admin.settings_documents.settings')).toEqual({
      projection_state: ['text', 'pending'],
      projected_at: ['null', null],
    });
    expect(phase3SqliteRestoreOverrides('core.oauth_clients')).toEqual({
      logout_webhook_secret_encrypted: ['null', null],
    });
    expect(phase3SqliteVerificationIgnoredColumns('core.oauth_clients')).toEqual([
      'logout_webhook_secret_encrypted',
    ]);
    expect(phase3SqliteVerificationIgnoredColumns('core.tenants')).toEqual([]);
    expect(phase3SqliteRestoreOverrides('core.tenants')).toBeUndefined();
    expect(() => phase3SqliteRestoreDependencies('unknown')).toThrow(
      'backup_phase3_reference_dataset'
    );
  });

  it('keeps the installed cross-dataset restore graph complete and acyclic', () => {
    const remaining = new Map(
      PHASE3_SQLITE_DATASET_REGISTRATIONS.map(({ dataset }) => [
        dataset.id,
        new Set(phase3SqliteRestoreDependencies(dataset.id)),
      ])
    );
    const restored = new Set<string>();
    while (remaining.size) {
      const ready = [...remaining].filter(([, dependencies]) =>
        [...dependencies].every((dependency) => restored.has(dependency))
      );
      expect(ready.length).toBeGreaterThan(0);
      for (const [datasetId] of ready) {
        remaining.delete(datasetId);
        restored.add(datasetId);
      }
    }
    expect(restored.size).toBe(PHASE3_SQLITE_DATASET_REGISTRATIONS.length);
  });

  it('uses installed source columns and target primary-key arity for every rule', () => {
    const byDataset = new Map(
      PHASE3_SQLITE_DATASET_REGISTRATIONS.map((registration) => [
        registration.dataset.id,
        registration,
      ])
    );
    for (const rule of PHASE3_SQLITE_REFERENCE_RULES) {
      const from = byDataset.get(rule.fromDatasetId);
      const target = byDataset.get(rule.toDatasetId);
      if (!from || !target || !['core', 'admin'].includes(from.family))
        throw new Error('missing_reference_registration');
      const sourceTable = streamFor(from.family as 'core' | 'admin')?.tables.find(
        ({ name }) => name === from.table
      );
      const targetTable = streamFor(target.family as 'core' | 'admin')?.tables.find(
        ({ name }) => name === target.table
      );
      expect(sourceTable, rule.fromDatasetId).toBeDefined();
      expect(targetTable, rule.toDatasetId).toBeDefined();
      expect(
        rule.localColumns.every((column) =>
          sourceTable?.columns.some(({ name }) => name === column)
        )
      ).toBe(true);
      if (rule.when) {
        expect(sourceTable?.columns.some(({ name }) => name === rule.when?.column)).toBe(true);
      }
      expect(
        targetTable?.columns.filter(({ primaryKeyPosition }) => primaryKeyPosition > 0).length
      ).toBe(rule.localColumns.length);
      if (rule.fromDatasetId === rule.toDatasetId) {
        expect(rule.nullable).toBe(true);
        expect(
          rule.localColumns.every(
            (column) => !sourceTable?.columns.find(({ name }) => name === column)?.notNull
          )
        ).toBe(true);
      }
      if (rule.restoreOrdering === 'validation-only') {
        const matchingForeignKey = foreignKeyGroups(sourceTable?.foreignKeys ?? []).some(
          (foreignKeys) =>
            foreignKeys[0]?.parentTable === targetTable?.name &&
            JSON.stringify(
              [...foreignKeys]
                .sort((left, right) => left.position - right.position)
                .map(({ column }) => column)
            ) === JSON.stringify(rule.localColumns)
        );
        expect(matchingForeignKey).toBe(false);
      }
    }
  });
});
