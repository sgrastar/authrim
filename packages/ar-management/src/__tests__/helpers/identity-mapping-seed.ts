import type { SQLiteDatabase } from '../test-sqlite';

/**
 * Rows for one Mapping Set that is ready to be named as a default: the set, an active version,
 * an active activation, an active compiled snapshot over a one-field catalog, and one rule that
 * releases `authrim.profile.email` into `oidc.claim.email` of the Destination Profile
 * `profile-<id>` (see `seedDestinationProfile`). Written straight into the Admin schema, so a test
 * can break one part of it and see which check notices.
 */
export interface SeedMappingInput {
  /** The tenant ID that owns the set and every row under it (`platform` for the platform's). */
  owner: string;
  /** Names every row; the set's ID is `set-<id>`. */
  id: string;
  scope?: unknown;
  /** Destination Profile IDs the edges name (default: `profile-<id>`). */
  profiles?: string[];
}

export function seedMapping(db: SQLiteDatabase, input: SeedMappingInput): string {
  const { owner, id } = input;
  const catalogVersionId = `catalog-${id}`;
  const run = (sql: string, ...params: Array<string | number | null>) =>
    db.prepare(sql).run(...params);

  const activationsJson = JSON.stringify([
    {
      id: `act-${id}`,
      field_mapping_version_id: `ver-${id}`,
      activation_scope_json: JSON.stringify(input.scope ?? {}),
      lifecycle_state: 'active',
      active_from: 100,
      active_until: null,
      activated_at: 100,
      created_at: 100,
      updated_at: 100,
    },
  ]);

  const edges = (input.profiles ?? [`profile-${id}`]).map((profileId, index) => ({
    id: `edge-${id}-${index}`,
    source_ref_json: JSON.stringify({
      side: 'source',
      namespace: 'authrim.profile',
      path: 'email',
    }),
    target_ref_json: JSON.stringify({
      side: 'destination',
      profileId,
      namespace: 'oidc.claim',
      path: 'email',
    }),
    edge_kind: 'direct',
    display_order: 0,
    created_at: 1,
    updated_at: 1,
  }));

  const authoringGraphJson = JSON.stringify({
    rules: [
      {
        id: `rule-${id}`,
        rule_key: 'rule',
        rule_kind: 'direct',
        action: 'allow',
        priority: 0,
        scope_json: null,
        condition_json: null,
        metadata_json: null,
        output_edge_id: edges[0]?.id ?? null,
        output_step_id: null,
        target_ref_json: edges[0]?.target_ref_json ?? null,
        created_at: 1,
        updated_at: 1,
        edges,
        steps: [],
      },
    ],
  });

  const compiledSnapshotsJson = JSON.stringify([
    {
      id: `snap-${id}`,
      catalog_version_id: catalogVersionId,
      snapshot_hash: `snapshot-${id}`,
      compatibility_range: null,
      artifact_ref: null,
      lifecycle_state: 'active',
      compiled_at: 1,
      activated_at: 100,
      expires_at: null,
      metadata_json: null,
    },
  ]);

  run(
    `INSERT INTO field_mapping_sets (
       id, tenant_id, is_template, field_mapping_key, display_name,
       active_version_id, activations_json, lifecycle_state, created_at, updated_at
     ) VALUES (?, ?, 0, ?, ?, ?, ?, 'active', 1, 1)`,
    `set-${id}`,
    owner,
    `key-${id}`,
    `Set ${id}`,
    `ver-${id}`,
    activationsJson
  );

  run(
    `INSERT INTO field_mapping_versions (
       id, tenant_id, field_mapping_set_id, version_label, lifecycle_state, field_mapping_hash,
       authoring_graph_json, compiled_snapshots_json, active_snapshot_id, catalog_version_id,
       compiled_snapshot_hash, compiled_snapshot_state, created_at, updated_at
     ) VALUES (?, ?, ?, 'v1', 'active', 'hash', ?, ?, ?, ?, ?, 'active', 1, 1)`,
    `ver-${id}`,
    owner,
    `set-${id}`,
    authoringGraphJson,
    compiledSnapshotsJson,
    `snap-${id}`,
    catalogVersionId,
    `snapshot-${id}`
  );

  run(
    `INSERT INTO schema_catalogs (
       id, tenant_id, catalog_kind, catalog_key, display_name, lifecycle_state, created_at, updated_at
     ) VALUES (?, ?, 'field_catalog', ?, ?, 'active', 1, 1)`,
    `catalog-def-${id}`,
    owner,
    `catalog-key-${id}`,
    `Catalog ${id}`
  );

  const entriesJson = JSON.stringify([
    {
      id: `entry-${id}`,
      stable_field_id: `field.profile.email.${id}`,
      namespace: 'authrim.profile',
      path: 'email',
      target_taxonomy: 'canonical',
      value_type: 'string',
      cardinality: 'single',
      classification: 'pii',
      aliases_json: null,
      validation_json: null,
      created_at: 1,
      updated_at: 1,
    },
  ]);

  run(
    `INSERT INTO schema_catalog_versions (
       id, tenant_id, version_kind, catalog_id, version_label, bundle_hash, entries_json,
       lifecycle_state, created_at, updated_at
     ) VALUES (?, ?, 'catalog_version', ?, 'v1', ?, ?, 'active', 1, 1)`,
    catalogVersionId,
    owner,
    `catalog-def-${id}`,
    `bundle-${id}`,
    entriesJson
  );

  return `set-${id}`;
}

export function seedDestinationProfile(
  db: SQLiteDatabase,
  input: { owner: string; id: string; destinationType?: string; attributes?: string[] }
): void {
  const type = input.destinationType ?? 'oidc';
  db.prepare(
    `INSERT INTO mapping_profiles (
       id, tenant_id, profile_kind, profile_type, profile_key, display_name,
       owner_scope_type, lifecycle_state, active_version_id, created_at, updated_at
     ) VALUES (?, ?, 'destination', ?, ?, ?, ?, 'active', ?, 1, 1)`
  ).run(
    input.id,
    input.owner,
    type,
    `key-${input.id}`,
    `Profile ${input.id}`,
    input.owner === 'platform' ? 'platform' : 'tenant',
    `${input.id}-v1`
  );
  db.prepare(
    `INSERT INTO mapping_profile_versions (
       id, tenant_id, version_kind, profile_id, version_label, lifecycle_state,
       schema_hash, schema_json, details_json, created_at, updated_at
     ) VALUES (?, ?, 'destination_version', ?, 'v1', 'active', 'hash', ?, ?, 1, 1)`
  ).run(
    `${input.id}-v1`,
    input.owner,
    input.id,
    JSON.stringify({
      destinationType: type,
      ...(input.attributes ? { attributes: input.attributes.map((name) => ({ name })) } : {}),
      claims: [
        {
          claimName: 'email',
          surfaces: ['id_token', 'userinfo'],
          requiredScopes: ['email'],
          classification: 'pii',
        },
      ],
    }),
    JSON.stringify({
      validation_summary: {},
      warning_summary: {},
      release_impact: {},
    })
  );
}

/**
 * Another version of a set seeded with `seedMapping`: published, with a compiled snapshot (in the
 * state given) over the same catalog and one rule that releases into the given profiles. It has no
 * activation.
 */
export function seedMappingVersion(
  db: SQLiteDatabase,
  input: {
    owner: string;
    /** The `id` the set was seeded with. */
    setSeed: string;
    /** Names the new version's rows. */
    id: string;
    profiles?: string[];
    snapshotState?: string;
  }
): { versionId: string; snapshotId: string } {
  const { owner, setSeed, id } = input;
  const snapshotState = input.snapshotState ?? 'draft';
  const edges = (input.profiles ?? [`profile-${setSeed}`]).map((profileId, index) => ({
    id: `edge-${id}-${index}`,
    source_ref_json: JSON.stringify({
      side: 'source',
      namespace: 'authrim.profile',
      path: 'email',
    }),
    target_ref_json: JSON.stringify({
      side: 'destination',
      profileId,
      namespace: 'oidc.claim',
      path: 'email',
    }),
    edge_kind: 'direct',
    display_order: 0,
    created_at: 1,
    updated_at: 1,
  }));

  const authoringGraphJson = JSON.stringify({
    rules: [
      {
        id: `rule-${id}`,
        rule_key: 'rule',
        rule_kind: 'direct',
        action: 'allow',
        priority: 0,
        scope_json: null,
        condition_json: null,
        metadata_json: null,
        output_edge_id: edges[0]?.id ?? null,
        output_step_id: null,
        target_ref_json: edges[0]?.target_ref_json ?? null,
        created_at: 1,
        updated_at: 1,
        edges,
        steps: [],
      },
    ],
  });

  const compiledSnapshotsJson = JSON.stringify([
    {
      id: `snap-${id}`,
      catalog_version_id: `catalog-${setSeed}`,
      snapshot_hash: `snapshot-${id}`,
      compatibility_range: null,
      artifact_ref: null,
      lifecycle_state: snapshotState,
      compiled_at: 2,
      activated_at: snapshotState === 'active' ? 2 : null,
      expires_at: null,
      metadata_json: null,
    },
  ]);

  db.prepare(
    `INSERT INTO field_mapping_versions (
       id, tenant_id, field_mapping_set_id, version_label, lifecycle_state, field_mapping_hash,
       authoring_graph_json, compiled_snapshots_json, active_snapshot_id, catalog_version_id,
       compiled_snapshot_hash, compiled_snapshot_state, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(
    `ver-${id}`,
    owner,
    `set-${setSeed}`,
    `label-${id}`,
    `hash-${id}`,
    authoringGraphJson,
    compiledSnapshotsJson,
    snapshotState === 'active' ? `snap-${id}` : null,
    `catalog-${setSeed}`,
    `snapshot-${id}`,
    snapshotState
  );

  return { versionId: `ver-${id}`, snapshotId: `snap-${id}` };
}
