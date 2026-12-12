import { describe, expect, it } from 'vitest';
import {
  isReservedPlatformTenantId,
  PLATFORM_MAPPING_TENANT_ID,
  RuntimeIdentityMappingOwnerError,
} from '../identity-mapping-owner';
import {
  resolveRuntimeIdentityMappingBinding,
  type RuntimeIdentityMappingResolutionContext,
} from '../identity-mapping-runtime-resolver';
import {
  addCatalogEntry,
  addEdge,
  openAdminDatabase,
  seedMapping,
  sqliteAdapter,
} from './identity-mapping-sqlite-fixture';

function context(
  overrides: Partial<RuntimeIdentityMappingResolutionContext> = {}
): RuntimeIdentityMappingResolutionContext {
  return {
    tenantId: 'tenant-a',
    protocol: 'oidc',
    role: 'op',
    clientId: 'client-1',
    partnerEntityId: 'client-1',
    ...overrides,
  };
}

describe('resolveRuntimeIdentityMappingBinding owner', () => {
  it('reads a platform-owned set for another tenant when the set is named', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'plat' });

    const binding = await resolveRuntimeIdentityMappingBinding(
      sqliteAdapter(db),
      context({ fieldMappingSetId: 'set-plat', ownerTenantId: PLATFORM_MAPPING_TENANT_ID })
    );

    expect(binding).toMatchObject({
      id: 'act-plat',
      tenantId: PLATFORM_MAPPING_TENANT_ID,
      fieldMappingSetId: 'set-plat',
      fieldMappingVersionId: 'ver-plat',
      mappingSnapshotHash: 'snapshot-plat',
      destinationProfileId: 'profile-plat',
    });
    expect(binding?.catalog.entries.map((entry) => entry.id)).toEqual(['field.profile.email.plat']);
    expect(binding?.edges.map((edge) => edge.id)).toEqual(['edge-plat-0']);
    expect(binding?.transforms.map((step) => step.id)).toEqual(['transform-plat']);
    expect(binding?.validationRules.map((rule) => rule.id)).toEqual(['validation-plat']);
    expect(binding?.fieldMappingSet.rules.map((rule) => rule.id)).toEqual(['rule-plat']);
  });

  it('reads every table under the owner, not under rows the calling tenant holds for the same version', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'plat' });
    // Rows of the calling tenant that reference the platform's set and catalog IDs. They are not
    // the platform set's, and must not be read for it.
    db.prepare(
      `INSERT INTO schema_catalogs (
         id, tenant_id, catalog_kind, catalog_key, display_name, lifecycle_state, created_at, updated_at
       ) VALUES ('catalog-def-decoy', 'tenant-a', 'field_catalog', 'catalog-key-plat', 'Decoy', 'active', 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO schema_catalog_versions (
         id, tenant_id, version_kind, catalog_id, version_label, bundle_hash, entries_json, lifecycle_state, created_at, updated_at
       ) VALUES ('catalog-decoy', 'tenant-a', 'catalog_version', 'catalog-def-plat', 'v1', 'bundle', '[]', 'active', 1, 1)`
    ).run();
    addCatalogEntry(db, 'tenant-a', 'catalog-decoy', 'decoy-entry', 'field.decoy');
    db.prepare(
      `INSERT INTO field_mapping_versions (
         id, tenant_id, field_mapping_set_id, version_label, lifecycle_state, field_mapping_hash,
         authoring_graph_json, compiled_snapshots_json, active_snapshot_id, catalog_version_id,
         compiled_snapshot_hash, compiled_snapshot_state, created_at, updated_at
       ) VALUES ('ver-decoy', 'tenant-a', 'set-plat', 'v1', 'active', 'hash', ?, '[]', NULL, 'catalog-decoy', 'snap', 'active', 1, 1)`
    ).run(
      JSON.stringify({
        rules: [
          {
            id: 'decoy-rule',
            rule_key: 'decoy',
            rule_kind: 'direct',
            action: 'deny',
            priority: 0,
            scope_json: null,
            condition_json: null,
            metadata_json: null,
            output_edge_id: null,
            output_step_id: 'decoy-transform',
            target_ref_json: JSON.stringify({
              side: 'destination',
              profileId: 'profile-decoy',
              namespace: 'oidc.claim',
              path: 'email',
            }),
            created_at: 1,
            updated_at: 1,
            edges: [],
            steps: [
              {
                id: 'decoy-transform',
                step_order: 0,
                operation: 'trim',
                parameters_json: '{}',
                created_at: 1,
                updated_at: 1,
                inputs: [{ position: 0, edge_id: 'decoy-edge', input_step_id: null, name: null }],
              },
            ],
            validation_rules: [
              {
                id: 'decoy-validation',
                rule_id: 'decoy-rule',
                target_ref_json: '{"side":"destination","namespace":"oidc.claim","path":"x"}',
                validation_kind: 'required',
                severity: 'error',
                parameters_json: null,
                created_at: 1,
                updated_at: 1,
              },
            ],
          },
        ],
      })
    );
    addEdge(db, 'tenant-a', 'decoy-rule', 'decoy-edge', 'profile-decoy');

    const binding = await resolveRuntimeIdentityMappingBinding(
      sqliteAdapter(db),
      context({ fieldMappingSetId: 'set-plat', ownerTenantId: PLATFORM_MAPPING_TENANT_ID })
    );

    expect(binding?.catalog.entries.map((entry) => entry.id)).toEqual(['field.profile.email.plat']);
    expect(binding?.edges.map((edge) => edge.id)).toEqual(['edge-plat-0']);
    expect(binding?.transforms.map((step) => step.id)).toEqual(['transform-plat']);
    expect(binding?.validationRules.map((rule) => rule.id)).toEqual(['validation-plat']);
    expect(binding?.fieldMappingSet.rules.map((rule) => rule.id)).toEqual(['rule-plat']);
  });

  it('finds the stored default canonical catalog of the owner for a virtual catalog version', async () => {
    const db = openAdminDatabase();
    seedMapping(db, {
      owner: PLATFORM_MAPPING_TENANT_ID,
      id: 'plat',
      catalogVersionId: 'system_default_canonical_catalog_schema_v1',
    });
    // Nothing is stored under the virtual version itself; the stored default catalog is the
    // platform's, and the calling tenant's own default catalog is not the one to use.
    db.prepare(
      `DELETE FROM schema_catalog_versions WHERE id = 'system_default_canonical_catalog_schema_v1'`
    ).run();
    db.prepare(
      `INSERT INTO schema_catalogs (id, tenant_id, catalog_kind, catalog_key, display_name, lifecycle_state, created_at, updated_at)
       VALUES ('system_default_canonical_catalog', 'platform', 'field_catalog', 'canonical', 'Canonical', 'active', 1, 1),
              ('system_default_canonical_catalog_a', 'tenant-a', 'field_catalog', 'canonical', 'Canonical', 'active', 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO schema_catalog_versions (id, tenant_id, version_kind, catalog_id, version_label, bundle_hash, entries_json, lifecycle_state, created_at, updated_at)
       VALUES ('stored-platform', 'platform', 'catalog_version', 'system_default_canonical_catalog', 'v2', 'h', '[]', 'active', 1, 1),
              ('stored-tenant', 'tenant-a', 'catalog_version', 'system_default_canonical_catalog', 'v2', 'h', '[]', 'active', 2, 2)`
    ).run();
    addCatalogEntry(db, 'platform', 'stored-platform', 'e-platform', 'field.platform');
    addCatalogEntry(db, 'tenant-a', 'stored-tenant', 'e-tenant', 'field.tenant');

    const binding = await resolveRuntimeIdentityMappingBinding(
      sqliteAdapter(db),
      context({
        fieldMappingSetId: 'set-plat',
        ownerTenantId: PLATFORM_MAPPING_TENANT_ID,
        resolveCanonicalCatalog: true,
      })
    );

    expect(binding?.catalog.entries.map((entry) => entry.id)).toEqual(['field.platform']);
  });

  it('matches the activation scope against the calling tenant, not the owner', async () => {
    const db = openAdminDatabase();
    seedMapping(db, {
      owner: PLATFORM_MAPPING_TENANT_ID,
      id: 'plat',
      scope: { kind: 'tenant', tenantId: 'tenant-b' },
    });
    const adapter = sqliteAdapter(db);

    await expect(
      resolveRuntimeIdentityMappingBinding(
        adapter,
        context({ fieldMappingSetId: 'set-plat', ownerTenantId: PLATFORM_MAPPING_TENANT_ID })
      )
    ).resolves.toBeNull();
    await expect(
      resolveRuntimeIdentityMappingBinding(
        adapter,
        context({
          tenantId: 'tenant-b',
          fieldMappingSetId: 'set-plat',
          ownerTenantId: PLATFORM_MAPPING_TENANT_ID,
        })
      )
    ).resolves.toMatchObject({ id: 'act-plat' });
  });

  it('never reads a set another tenant owns, whatever owner is given', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: 'tenant-b', id: 'other' });
    const adapter = sqliteAdapter(db);

    await expect(
      resolveRuntimeIdentityMappingBinding(
        adapter,
        context({ fieldMappingSetId: 'set-other', ownerTenantId: 'tenant-b' })
      )
    ).rejects.toBeInstanceOf(RuntimeIdentityMappingOwnerError);
    // Naming the platform does not reach tenant-b's rows either: they are not under that owner.
    await expect(
      resolveRuntimeIdentityMappingBinding(
        adapter,
        context({ fieldMappingSetId: 'set-other', ownerTenantId: PLATFORM_MAPPING_TENANT_ID })
      )
    ).resolves.toBeNull();
    // Without an owner the calling tenant's own rows are all there is.
    await expect(
      resolveRuntimeIdentityMappingBinding(adapter, context({ fieldMappingSetId: 'set-other' }))
    ).resolves.toBeNull();
  });

  it.each(['', 'Platform', ' platform', 'platform ', 'default'])(
    'refuses the owner %j',
    async (ownerTenantId) => {
      const db = openAdminDatabase();
      seedMapping(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'plat' });

      await expect(
        resolveRuntimeIdentityMappingBinding(
          sqliteAdapter(db),
          context({ fieldMappingSetId: 'set-plat', ownerTenantId })
        )
      ).rejects.toBeInstanceOf(RuntimeIdentityMappingOwnerError);
    }
  );

  it('takes the calling tenant as the owner when it names itself', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: 'tenant-a', id: 'own' });

    await expect(
      resolveRuntimeIdentityMappingBinding(
        sqliteAdapter(db),
        context({ fieldMappingSetId: 'set-own', ownerTenantId: 'tenant-a' })
      )
    ).resolves.toMatchObject({ id: 'act-own', tenantId: 'tenant-a' });
  });

  it('refuses an owner without a Mapping Set ID, so the platform is never searched', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'plat' });
    const adapter = sqliteAdapter(db);

    await expect(
      resolveRuntimeIdentityMappingBinding(
        adapter,
        context({ ownerTenantId: PLATFORM_MAPPING_TENANT_ID })
      )
    ).rejects.toBeInstanceOf(RuntimeIdentityMappingOwnerError);
    await expect(
      resolveRuntimeIdentityMappingBinding(adapter, context({ ownerTenantId: 'tenant-a' }))
    ).rejects.toBeInstanceOf(RuntimeIdentityMappingOwnerError);
  });

  it('does not offer a platform tenant-wide activation to a call that names no set', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: PLATFORM_MAPPING_TENANT_ID, id: 'plat', scope: { kind: 'tenant' } });
    seedMapping(db, { owner: 'tenant-a', id: 'own', scope: { kind: 'tenant' } });
    const adapter = sqliteAdapter(db);

    // The tenant's own activation is the only candidate, as before.
    await expect(resolveRuntimeIdentityMappingBinding(adapter, context())).resolves.toMatchObject({
      id: 'act-own',
      tenantId: 'tenant-a',
    });
    // A tenant with no activation of its own gets none, rather than the platform's.
    await expect(
      resolveRuntimeIdentityMappingBinding(adapter, context({ tenantId: 'tenant-c' }))
    ).resolves.toBeNull();
  });

  it('is unchanged for a call without an owner', async () => {
    const db = openAdminDatabase();
    seedMapping(db, { owner: 'tenant-a', id: 'own' });
    seedMapping(db, { owner: 'tenant-b', id: 'theirs' });
    const adapter = sqliteAdapter(db);

    const binding = await resolveRuntimeIdentityMappingBinding(adapter, context());

    expect(binding).toMatchObject({
      id: 'act-own',
      tenantId: 'tenant-a',
      fieldMappingSetId: 'set-own',
    });
    expect(binding?.edges.map((edge) => edge.id)).toEqual(['edge-own-0']);
    await expect(
      resolveRuntimeIdentityMappingBinding(adapter, context({ fieldMappingSetId: 'set-theirs' }))
    ).resolves.toBeNull();
  });
});

describe('isReservedPlatformTenantId', () => {
  it.each(['platform', 'Platform', 'PLATFORM', ' platform', 'platform ', '\tplatform\n'])(
    'reserves %j',
    (value) => {
      expect(isReservedPlatformTenantId(value)).toBe(true);
    }
  );

  it.each(['platform-eu', 'my-platform', 'platform2', 'default', ''])('allows %j', (value) => {
    expect(isReservedPlatformTenantId(value)).toBe(false);
  });
});
