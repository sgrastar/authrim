import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';

import { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  parseStoredAuthoringGraph,
  parseStoredJsonArray,
  type StoredCatalogEntry,
  type StoredCompiledMappingSnapshot,
  type StoredFieldMappingActivation,
} from '../mapping-graph-snapshot';

/**
 * The real Admin stream on an in-memory SQLite, with the rows a Mapping Set needs to be
 * resolved. Used to check which tenant ID each query of the resolver reads under.
 */
export function openAdminDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  for (const sql of readCurrentStreamSql(
    new URL('../../../../../migrations/admin/d1/', import.meta.url)
  )) {
    db.exec(sql);
  }
  return db;
}

export function sqliteAdapter(db: DatabaseSync): DatabaseAdapter {
  const bind = (params: unknown[] = []) => params.map((value) => value ?? null);
  return {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...bind(params)) ?? null,
  } as unknown as DatabaseAdapter;
}

export interface SeedMappingInput {
  /** The tenant ID that owns the set and every row under it. */
  owner: string;
  /** Names every row; two seeds with the same id would collide. */
  id: string;
  scope?: unknown;
  setState?: string;
  activationState?: string;
  catalogVersionId?: string;
  /** Destination Profile IDs the edges name (default: one). */
  profiles?: string[];
}

/** One set, version, activation, snapshot, catalog, rule, edge, transform and validation rule. */
export function seedMapping(db: DatabaseSync, input: SeedMappingInput): void {
  const { owner, id } = input;
  const catalogVersionId = input.catalogVersionId ?? `catalog-${id}`;
  const activationState = input.activationState ?? 'active';
  const activations: StoredFieldMappingActivation[] = [
    {
      id: `act-${id}`,
      field_mapping_version_id: `ver-${id}`,
      activation_scope_json: JSON.stringify(input.scope ?? { kind: 'tenant' }),
      lifecycle_state: activationState,
      active_from: 100,
      active_until: null,
      activated_at: 100,
      created_at: 100,
      updated_at: 100,
    },
  ];
  const snapshots: StoredCompiledMappingSnapshot[] = [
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
  ];
  const profiles = input.profiles ?? [`profile-${id}`];
  const edges = profiles.map((profileId, index) => ({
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
    display_order: index,
    created_at: 1,
    updated_at: 1,
  }));
  const firstTargetRef =
    edges[0]?.target_ref_json ??
    JSON.stringify({ side: 'destination', namespace: 'oidc.claim', path: 'email' });
  const authoringGraph = {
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
        output_edge_id: null,
        output_step_id: `transform-${id}`,
        target_ref_json: firstTargetRef,
        created_at: 1,
        updated_at: 1,
        edges,
        steps: [
          {
            id: `transform-${id}`,
            step_order: 0,
            operation: 'trim',
            parameters_json: '{}',
            created_at: 1,
            updated_at: 1,
            inputs:
              edges.length > 0
                ? [{ position: 0, edge_id: `edge-${id}-0`, input_step_id: null, name: null }]
                : [],
          },
        ],
        validation_rules: [
          {
            id: `validation-${id}`,
            rule_id: `rule-${id}`,
            target_ref_json: JSON.stringify({
              side: 'destination',
              namespace: 'oidc.claim',
              path: 'email',
            }),
            validation_kind: 'required',
            severity: 'error',
            parameters_json: null,
            created_at: 1,
            updated_at: 1,
          },
        ],
      },
    ],
  };

  const run = (sql: string, ...params: Array<string | number | null>) =>
    db.prepare(sql).run(...params);
  run(
    `INSERT INTO field_mapping_sets (
       id, tenant_id, field_mapping_key, display_name, active_version_id, activations_json,
       lifecycle_state, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
    `set-${id}`,
    owner,
    `key-${id}`,
    `Set ${id}`,
    activationState === 'active' ? `ver-${id}` : null,
    JSON.stringify(activations),
    input.setState ?? 'active'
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
    JSON.stringify(authoringGraph),
    JSON.stringify(snapshots),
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
  run(
    `INSERT INTO schema_catalog_versions (
       id, tenant_id, version_kind, catalog_id, version_label, bundle_hash, entries_json,
       lifecycle_state, created_at, updated_at
     ) VALUES (?, ?, 'catalog_version', ?, 'v1', ?, '[]', 'active', 1, 1)`,
    catalogVersionId,
    owner,
    `catalog-def-${id}`,
    `bundle-${id}`
  );
  addCatalogEntry(db, owner, catalogVersionId, `entry-${id}`, `field.profile.email.${id}`);
}

export function addCatalogEntry(
  db: DatabaseSync,
  owner: string,
  catalogVersionId: string,
  entryId: string,
  stableFieldId: string
): void {
  const row = db
    .prepare(
      `SELECT entries_json FROM schema_catalog_versions
        WHERE tenant_id = ? AND id = ? AND version_kind = 'catalog_version'`
    )
    .get(owner, catalogVersionId) as { entries_json: string } | undefined;
  const entries = parseStoredJsonArray<StoredCatalogEntry>(row?.entries_json);
  entries.push({
    id: entryId,
    stable_field_id: stableFieldId,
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
  });
  db.prepare(
    `UPDATE schema_catalog_versions
        SET entries_json = ?
      WHERE tenant_id = ? AND id = ? AND version_kind = 'catalog_version'`
  ).run(JSON.stringify(entries), owner, catalogVersionId);
}

export function addEdge(
  db: DatabaseSync,
  owner: string,
  ruleId: string,
  edgeId: string,
  profileId: string
): void {
  const versions = db
    .prepare(`SELECT id, authoring_graph_json FROM field_mapping_versions WHERE tenant_id = ?`)
    .all(owner) as Array<{ id: string; authoring_graph_json: string }>;
  const targetRefJson = JSON.stringify({
    side: 'destination',
    profileId,
    namespace: 'oidc.claim',
    path: 'email',
  });
  for (const version of versions) {
    const graph = parseStoredAuthoringGraph(version.authoring_graph_json);
    const rule = graph.rules.find((candidate) => candidate.id === ruleId);
    if (!rule) continue;
    rule.edges.push({
      id: edgeId,
      source_ref_json: JSON.stringify({
        side: 'source',
        namespace: 'authrim.profile',
        path: 'email',
      }),
      target_ref_json: targetRefJson,
      edge_kind: 'direct',
      display_order: rule.edges.length,
      created_at: 1,
      updated_at: 1,
    });
    if (rule.output_edge_id === null && rule.output_step_id === null) {
      rule.output_edge_id = edgeId;
      rule.target_ref_json = targetRefJson;
    }
    db.prepare(
      `UPDATE field_mapping_versions SET authoring_graph_json = ? WHERE tenant_id = ? AND id = ?`
    ).run(JSON.stringify(graph), owner, version.id);
    return;
  }
}

export interface SeedDestinationProfileInput {
  owner: string;
  id: string;
  destinationType?: string;
  /** The names of the fields of a SAML profile (default: none). */
  attributes?: string[];
  lifecycleState?: string;
  /** The state of its active version. */
  versionState?: string;
}

/** A Destination Profile with one active version, as `loadDestinationProfileConsentDescriptor` reads it. */
export function seedDestinationProfile(db: DatabaseSync, input: SeedDestinationProfileInput): void {
  const { owner, id } = input;
  const type = input.destinationType ?? 'oidc';
  db.prepare(
    `INSERT INTO mapping_profiles (
       id, tenant_id, profile_kind, profile_type, profile_key, display_name, owner_scope_type,
       lifecycle_state, active_version_id, created_at, updated_at
     ) VALUES (?, ?, 'destination', ?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(
    id,
    owner,
    type,
    `key-${id}`,
    `Profile ${id}`,
    owner === 'platform' ? 'platform' : 'tenant',
    input.lifecycleState ?? 'active',
    `${id}-v1`
  );
  db.prepare(
    `INSERT INTO mapping_profile_versions (
       id, tenant_id, version_kind, profile_id, version_label, lifecycle_state, schema_hash,
       schema_json, details_json, created_at, updated_at
     ) VALUES (?, ?, 'destination_version', ?, 'v1', ?, 'hash', ?, '{}', 1, 1)`
  ).run(
    `${id}-v1`,
    owner,
    id,
    input.versionState ?? 'active',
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
    })
  );
}

/**
 * The real Core stream on an in-memory SQLite (`oauth_clients`, `identity_providers`, ...), for
 * the tests that read a tenant's apps.
 */
export function openCoreDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  for (const sql of readCurrentStreamSql(
    new URL('../../../../../migrations/core/d1/', import.meta.url)
  )) {
    db.exec(sql);
  }
  return db;
}
