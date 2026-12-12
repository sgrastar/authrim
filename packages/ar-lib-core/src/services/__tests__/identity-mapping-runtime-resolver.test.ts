import { describe, expect, it } from 'vitest';
import {
  assertRuntimeIdentityMappingReleaseSafety,
  resolveRuntimeIdentityMappingBinding,
} from '../identity-mapping-runtime-resolver';
import type {
  DatabaseAdapter,
  ExecuteResult,
  HealthStatus,
  PreparedStatement,
  TransactionContext,
} from '../../db/adapter';

describe('resolveRuntimeIdentityMappingBinding', () => {
  it('rejects runtime release when a PII source is downgraded or loses scope protection', () => {
    const runtimeBinding = {
      catalog: {
        entries: [
          {
            id: 'field.profile.email',
            namespace: 'authrim.profile',
            path: 'email',
            valueType: 'string',
            cardinality: 'single',
            classification: 'pii',
          },
        ],
      },
      edges: [
        {
          id: 'edge_email',
          sourceRef: {
            side: 'source',
            namespace: 'authrim.profile',
            path: 'email',
            catalogEntryId: 'field.profile.email',
          },
          targetRef: { side: 'destination', namespace: 'oidc.claim', path: 'email' },
        },
      ],
    } as unknown as Parameters<typeof assertRuntimeIdentityMappingReleaseSafety>[0];

    expect(() =>
      assertRuntimeIdentityMappingReleaseSafety(
        runtimeBinding,
        [{ key: 'email', classification: 'internal', requiredScopes: ['email'] }],
        true
      )
    ).toThrow(/cannot lower sensitive classification/i);
    expect(() =>
      assertRuntimeIdentityMappingReleaseSafety(
        runtimeBinding,
        [{ key: 'email', classification: 'pii', requiredScopes: [] }],
        true
      )
    ).toThrow(/must require at least one scope/i);
  });

  it('loads only the selected snapshot format-migration equivalence', async () => {
    const row = activationRow('activation-default', { protocol: 'saml', role: 'idp' });
    const adapter = new ResolverAdapter({
      activations: [
        {
          ...row,
          snapshot_metadata_json: JSON.stringify({
            graphMigration023: {
              previousSnapshotHash: 'legacy-snapshot',
              snapshotHash: row.snapshot_hash,
            },
          }),
        },
      ],
    });
    const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
      tenantId: 'tenant_a',
      protocol: 'saml',
      role: 'idp',
      fieldMappingSetId: row.field_mapping_set_id,
      fieldMappingVersionId: row.field_mapping_version_id,
    });
    expect(binding?.equivalentMappingSnapshotHashes).toEqual(['legacy-snapshot']);
  });

  it('selects a partner-specific activation before tenant default', async () => {
    const adapter = new ResolverAdapter({
      activations: [
        activationRow('activation-default', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'saml',
          role: 'idp',
        }),
        activationRow('activation-sp', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'saml',
          role: 'idp',
          partnerEntityId: 'https://sp.example.edu/saml',
        }),
      ],
    });

    const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
      tenantId: 'tenant_a',
      protocol: 'saml',
      role: 'idp',
      partnerEntityId: 'https://sp.example.edu/saml',
    });

    expect(binding).toMatchObject({
      id: 'activation-sp',
      fieldMappingSetId: 'field_mapping_sp',
      fieldMappingVersionId: 'version_sp',
      destinationProfileId: 'destination_profile_saml',
      destinationProfileIds: ['destination_profile_saml'],
    });
    expect(binding?.edges).toEqual([
      {
        id: 'edge_email',
        ruleId: 'rule_1',
        sourceRef: {
          side: 'source',
          namespace: 'authrim.profile',
          path: 'email',
          catalogEntryId: 'field.profile.email',
        },
        targetRef: {
          side: 'destination',
          namespace: 'saml.attribute',
          path: 'urn:oid:0.9.2342.19200300.100.1.3',
          catalogEntryId: 'field.saml.mail',
        },
        edgeKind: 'direct',
      },
    ]);
  });

  it('preserves transform input edge kind for runtime release evaluation', async () => {
    const adapter = new ResolverAdapter({
      activations: [
        activationRow('activation-default', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'saml',
          role: 'idp',
        }),
      ],
      edgeKind: 'transform_input',
    });

    const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
      tenantId: 'tenant_a',
      protocol: 'saml',
      role: 'idp',
      partnerEntityId: 'https://sp.example.edu/saml',
    });

    expect(binding?.edges[0]?.edgeKind).toBe('transform_input');
  });

  it('uses the selected policy set when a provider override is configured', async () => {
    const adapter = new ResolverAdapter({
      activations: [
        activationRow('activation-default', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'saml',
          role: 'idp',
        }),
        activationRow(
          'activation-override',
          {
            kind: 'tenant',
            id: 'tenant_a',
            protocol: 'saml',
            role: 'idp',
          },
          {
            fieldMappingSetId: 'field_mapping_override',
            fieldMappingVersionId: 'version_override',
          }
        ),
      ],
    });

    const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
      tenantId: 'tenant_a',
      protocol: 'saml',
      role: 'idp',
      fieldMappingSetId: 'field_mapping_override',
      partnerEntityId: 'https://sp.example.edu/saml',
    });

    expect(binding).toMatchObject({
      id: 'activation-override',
      fieldMappingSetId: 'field_mapping_override',
      fieldMappingVersionId: 'version_override',
      catalog: {
        identity: {
          id: 'catalog_version_1',
        },
      },
    });
  });

  it('keeps issuance and verification mappings separate for a credential profile', async () => {
    const adapter = new ResolverAdapter({
      activations: [
        activationRow('activation-issuance', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'vc',
          role: 'issuer',
          credentialProfileId: 'employee-card',
          credentialConfigurationId: 'EmployeeCredential',
          direction: 'issuance',
        }),
        activationRow('activation-verification', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'vc',
          role: 'issuer',
          credentialProfileId: 'employee-card',
          credentialConfigurationId: 'EmployeeCredential',
          direction: 'verification',
        }),
      ],
    });

    const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
      tenantId: 'tenant_a',
      protocol: 'vc',
      role: 'issuer',
      credentialProfileId: 'employee-card',
      credentialConfigurationId: 'EmployeeCredential',
      direction: 'issuance',
    });

    expect(binding?.id).toBe('activation-issuance');
  });

  it('selects the activation whose graph references the requested destination profile', async () => {
    const adapter = new ResolverAdapter({
      activations: [
        activationRow('activation-first', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'introspection',
          role: 'authorization_server',
        }),
        activationRow('activation-second', {
          kind: 'tenant',
          id: 'tenant_a',
          protocol: 'introspection',
          role: 'authorization_server',
        }),
      ],
      destinationProfilesByVersion: {
        version_default: 'destination-profile-other',
        version_second: 'destination-profile-profile_rs',
      },
    });

    const binding = await resolveRuntimeIdentityMappingBinding(adapter, {
      tenantId: 'tenant_a',
      protocol: 'introspection',
      role: 'authorization_server',
      destinationProfileId: 'profile_rs',
    });

    expect(binding).toMatchObject({
      id: 'activation-second',
      fieldMappingVersionId: 'version_second',
      destinationProfileId: 'profile_rs',
    });
  });
});

interface ResolverAdapterInput {
  activations: Record<string, unknown>[];
  edgeKind?: string;
  destinationProfilesByVersion?: Record<string, string>;
}

class ResolverAdapter implements DatabaseAdapter {
  constructor(private readonly input: ResolverAdapterInput) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (sql.includes('FROM field_mapping_sets')) {
      let paramIndex = 1;
      const fieldMappingSetId = sql.includes('AND s.id = ?') ? params[paramIndex++] : undefined;
      const fieldMappingVersionId = sql.includes('AND v.id = ?') ? params[paramIndex++] : undefined;
      const catalogEntries = [
        {
          id: 'entry_profile_email',
          stable_field_id: 'field.profile.email',
          namespace: 'authrim.profile',
          path: 'email',
          target_taxonomy: 'canonical',
          value_type: 'string',
          cardinality: 'single',
          classification: 'pii',
          aliases_json: null,
          validation_json: '{}',
          created_at: 1,
          updated_at: 1,
        },
        {
          id: 'entry_saml_mail',
          stable_field_id: 'field.saml.mail',
          namespace: 'saml.attribute',
          path: 'urn:oid:0.9.2342.19200300.100.1.3',
          target_taxonomy: 'destination',
          value_type: 'string',
          cardinality: 'single',
          classification: 'pii',
          aliases_json: null,
          validation_json: JSON.stringify({ required: true }),
          created_at: 1,
          updated_at: 1,
        },
      ];
      return this.input.activations
        .filter(
          (row) =>
            (!fieldMappingSetId || row.field_mapping_set_id === fieldMappingSetId) &&
            (!fieldMappingVersionId || row.field_mapping_version_id === fieldMappingVersionId)
        )
        .map((row) => {
          const versionId = String(row.field_mapping_version_id);
          const destinationProfileId =
            this.input.destinationProfilesByVersion?.[versionId] ??
            'destination-profile-destination_profile_saml';
          const authoringGraph = {
            rules: [
              {
                id: 'rule_1',
                rule_key: 'rule_1',
                rule_kind: 'direct',
                action: 'allow',
                priority: 0,
                scope_json: JSON.stringify({ kind: 'tenant', id: 'tenant_a' }),
                condition_json: null,
                metadata_json: '{}',
                output_edge_id: 'edge_email',
                output_step_id: null,
                target_ref_json: JSON.stringify({
                  side: 'destination',
                  namespace: 'saml.attribute',
                  path: 'urn:oid:0.9.2342.19200300.100.1.3',
                }),
                created_at: 1,
                updated_at: 1,
                edges: [
                  {
                    id: 'edge_email',
                    source_ref_json: JSON.stringify({
                      side: 'source',
                      namespace: 'authrim.profile',
                      path: 'email',
                      catalogEntryId: 'field.profile.email',
                    }),
                    target_ref_json: JSON.stringify({
                      side: 'destination',
                      profileId: destinationProfileId,
                      namespace: 'saml.attribute',
                      path: 'urn:oid:0.9.2342.19200300.100.1.3',
                      catalogEntryId: 'field.saml.mail',
                    }),
                    edge_kind: this.input.edgeKind ?? 'direct',
                    display_order: 0,
                    created_at: 1,
                    updated_at: 1,
                  },
                ],
                steps: [],
              },
            ],
          };
          return {
            tenant_id: row.tenant_id,
            field_mapping_set_id: row.field_mapping_set_id,
            activations_json: JSON.stringify([
              {
                id: row.activation_id,
                field_mapping_version_id: row.field_mapping_version_id,
                activation_scope_json: row.activation_scope_json,
                lifecycle_state: 'active',
                active_from: 1,
                active_until: null,
                activated_at: 1,
                created_at: 1,
                updated_at: 1,
              },
            ]),
            field_mapping_version_id: row.field_mapping_version_id,
            version_label: row.version_label,
            field_mapping_hash: row.field_mapping_hash,
            field_mapping_compatibility_range: row.field_mapping_compatibility_range,
            authoring_graph_json: JSON.stringify(authoringGraph),
            compiled_snapshots_json: JSON.stringify([
              {
                id: 'snap_1',
                catalog_version_id: row.catalog_version_id,
                snapshot_hash: row.snapshot_hash,
                compatibility_range: row.field_mapping_compatibility_range,
                artifact_ref: null,
                lifecycle_state: 'active',
                compiled_at: 1,
                activated_at: 1,
                expires_at: null,
                metadata_json:
                  typeof row.snapshot_metadata_json === 'string'
                    ? row.snapshot_metadata_json
                    : null,
              },
            ]),
            active_snapshot_id: 'snap_1',
            catalog_version_id: row.catalog_version_id,
            compiled_snapshot_hash: row.snapshot_hash,
            compiled_snapshot_state: 'active',
            catalog_version_label: row.catalog_version_label,
            catalog_bundle_hash: row.catalog_bundle_hash,
            catalog_compatibility_range: row.catalog_compatibility_range,
            catalog_entries_json: JSON.stringify(catalogEntries),
          } as T;
        });
    }
    return [] as T[];
  }

  async queryOne<T>(): Promise<T | null> {
    return null;
  }

  async execute(): Promise<ExecuteResult> {
    return { rowsAffected: 0, success: true };
  }

  async transaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async batch(_statements: PreparedStatement[]): Promise<ExecuteResult[]> {
    return [];
  }

  async isHealthy(): Promise<HealthStatus> {
    return { healthy: true, latencyMs: 0, type: 'test' };
  }

  getType(): string {
    return 'test';
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

function activationRow(
  id: string,
  scope: Record<string, unknown>,
  options: { fieldMappingSetId?: string; fieldMappingVersionId?: string } = {}
) {
  const fieldMappingSetId =
    options.fieldMappingSetId ??
    (id === 'activation-sp'
      ? 'field_mapping_sp'
      : id === 'activation-second'
        ? 'field_mapping_second'
        : 'field_mapping_default');
  const fieldMappingVersionId =
    options.fieldMappingVersionId ??
    (id === 'activation-sp'
      ? 'version_sp'
      : id === 'activation-second'
        ? 'version_second'
        : 'version_default');
  return {
    activation_id: id,
    tenant_id: 'tenant_a',
    field_mapping_set_id: fieldMappingSetId,
    field_mapping_version_id: fieldMappingVersionId,
    activation_scope_json: JSON.stringify(scope),
    version_label: 'active',
    field_mapping_hash: `${fieldMappingVersionId}_hash`,
    field_mapping_compatibility_range: '^0.3.0',
    catalog_version_id: 'catalog_version_1',
    snapshot_hash: `${fieldMappingVersionId}_snapshot_hash`,
    catalog_version_label: '2026-06-06',
    catalog_bundle_hash: 'catalog_hash',
    catalog_compatibility_range: '^0.3.0',
  };
}
