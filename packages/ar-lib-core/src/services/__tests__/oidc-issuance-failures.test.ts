import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types/env';
import type { ClientMetadata } from '../../types/oidc';
import { applyOIDCIdentityMapping } from '../oidc-identity-mapping';
import { mapIDTokenClaims, type IDTokenReleaseContext } from '../oidc-id-token-release';
import type { IdentityMappingFailureContext } from '../identity-mapping-failures';
import { issuanceFailureDatabase } from './identity-mapping-issuance-fixture';

let store: ReturnType<typeof issuanceFailureDatabase>;
let pending: Promise<unknown>[];
const context = (tenantId = 'tenant-a'): IDTokenReleaseContext => ({
  env: { DB_ADMIN: store.adapter } as unknown as Env,
  adapter: store.adapter,
  tenantId,
  clientId: 'app-a',
  clientMetadata: {
    client_id: 'app-a',
    identity_mapping: { fieldMappingSetId: 'set-a' },
  } as ClientMetadata,
  loadUserAttributes: async () => ({ email: 'client:private-value-canary' }),
  log: { warn: vi.fn(), error: vi.fn() },
  waitUntil: (work) => {
    pending.push(work);
  },
});
const claims = { sub: 'private-user-canary', email: 'private-claim-canary' };
const flush = async () => {
  await Promise.all(pending.splice(0));
};

function seedReservedSubjectMapping() {
  const activations = JSON.stringify([
    {
      id: 'act-a',
      field_mapping_version_id: 'version-a',
      activation_scope_json: '{}',
      lifecycle_state: 'active',
      active_from: 1,
      active_until: null,
      activated_at: 1,
      created_at: 1,
      updated_at: 1,
    },
  ]);
  const targetRefJson =
    '{"side":"destination","profileId":"profile-a","namespace":"oidc.claim","path":"sub"}';
  const authoringGraph = JSON.stringify({
    rules: [
      {
        id: 'rule-a',
        rule_key: 'rule',
        rule_kind: 'direct',
        action: 'allow',
        priority: 0,
        scope_json: null,
        condition_json: null,
        metadata_json: null,
        output_edge_id: 'edge-a',
        output_step_id: null,
        target_ref_json: targetRefJson,
        created_at: 1,
        updated_at: 1,
        edges: [
          {
            id: 'edge-a',
            source_ref_json: '{"side":"source","namespace":"authrim.profile","path":"email"}',
            target_ref_json: targetRefJson,
            edge_kind: 'direct',
            display_order: 0,
            created_at: 1,
            updated_at: 1,
          },
        ],
        steps: [],
      },
    ],
  });
  const snapshots = JSON.stringify([
    {
      id: 'snapshot-a',
      catalog_version_id: 'catalog-a',
      snapshot_hash: 'snapshot',
      compatibility_range: null,
      artifact_ref: null,
      lifecycle_state: 'active',
      compiled_at: 1,
      activated_at: 1,
      expires_at: null,
      metadata_json: null,
    },
  ]);
  const entries = JSON.stringify([
    {
      id: 'source-email',
      stable_field_id: 'source-email',
      namespace: 'authrim.profile',
      path: 'email',
      target_taxonomy: 'canonical',
      value_type: 'string',
      cardinality: 'single',
      classification: 'internal',
      aliases_json: null,
      validation_json: null,
      created_at: 1,
      updated_at: 1,
    },
    {
      id: 'destination-sub',
      stable_field_id: 'destination-sub',
      namespace: 'oidc.claim',
      path: 'sub',
      target_taxonomy: 'canonical',
      value_type: 'string',
      cardinality: 'single',
      classification: 'internal',
      aliases_json: null,
      validation_json: null,
      created_at: 1,
      updated_at: 1,
    },
  ]);

  store.db
    .prepare(
      `INSERT INTO field_mapping_sets(id,tenant_id,field_mapping_key,display_name,active_version_id,activations_json,lifecycle_state,created_at,updated_at)
       VALUES('set-a','tenant-a','key-a','Set A','version-a',?,'active',1,1)`
    )
    .run(activations);
  store.db
    .prepare(
      `INSERT INTO field_mapping_versions(id,tenant_id,field_mapping_set_id,version_label,lifecycle_state,field_mapping_hash,authoring_graph_json,compiled_snapshots_json,active_snapshot_id,catalog_version_id,compiled_snapshot_hash,compiled_snapshot_state,created_at,updated_at)
       VALUES('version-a','tenant-a','set-a','v1','active','hash',?,?,'snapshot-a','catalog-a','snapshot','active',1,1)`
    )
    .run(authoringGraph, snapshots);
  store.db.exec(`
    INSERT INTO schema_catalogs(id,tenant_id,catalog_kind,catalog_key,display_name,lifecycle_state,created_at,updated_at)
      VALUES('catalog-def','tenant-a','field_catalog','catalog','Catalog','active',1,1);
  `);
  store.db
    .prepare(
      `INSERT INTO schema_catalog_versions(id,tenant_id,version_kind,catalog_id,version_label,bundle_hash,entries_json,lifecycle_state,created_at,updated_at)
       VALUES('catalog-a','tenant-a','catalog_version','catalog-def','v1','bundle',?,'active',1,1)`
    )
    .run(entries);
  store.db.exec(`
    INSERT INTO mapping_profiles(id,tenant_id,profile_kind,profile_type,profile_key,display_name,owner_scope_type,lifecycle_state,active_version_id,created_at,updated_at)
      VALUES('profile-a','tenant-a','destination','oidc','profile','Profile','tenant','active','profile-version',1,1);
    INSERT INTO mapping_profile_versions(id,tenant_id,version_kind,profile_id,version_label,lifecycle_state,schema_hash,schema_json,details_json,created_at,updated_at)
      VALUES('profile-version','tenant-a','destination_version','profile-a','v1','active','schema','{"claims":[{"claimName":"sub","required":true,"surfaces":["id_token","userinfo"]}]}','{}',1,1);
  `);
}

describe('issuance failure counters on the real Admin boundary', () => {
  beforeEach(() => {
    store = issuanceFailureDatabase();
    pending = [];
  });
  afterEach(async () => {
    await flush();
    store.db.close();
    vi.restoreAllMocks();
  });

  it('records one original resolution code with only tenant/client/set coordinates', async () => {
    const result = await mapIDTokenClaims(context(), claims, ['openid']);
    expect(result).toMatchObject({ ok: false, failure: { error: 'invalid_client', status: 400 } });
    await flush();
    expect(store.rows()).toHaveLength(1);
    expect(store.rows()[0]).toMatchObject({
      tenant_id: 'tenant-a',
      client_id: 'app-a',
      code: 'set_missing',
      tier: 'client',
      set_id: 'set-a',
      count: 1,
    });
    expect(JSON.stringify(store.rows())).not.toMatch(
      /private-user-canary|private-claim-canary|private-value-canary|sourceAttributes|claims|selector|stack/
    );
  });

  it('retains a bound selection for a later runtime failure without enabling trace', async () => {
    seedReservedSubjectMapping();
    const result = await mapIDTokenClaims(context(), { sub: claims.sub }, ['openid']);
    expect(result).toMatchObject({ ok: false, failure: { status: 400 } });
    await flush();
    expect(store.rows()[0]).toMatchObject({
      code: 'policy.identity_mapping_reserved_subject',
      tier: 'client',
      set_id: 'set-a',
      count: 1,
    });
    expect(JSON.stringify(store.rows())).not.toContain('private-');
  });

  it('preserves selection failure codes without saving invalid selector values', async () => {
    const ctx = context();
    ctx.clientMetadata.identity_mapping = {
      mode: 'none',
      fieldMappingSetId: 'private-invalid-selector',
    };
    await mapIDTokenClaims(ctx, claims);
    await flush();
    expect(store.rows()[0]).toMatchObject({
      code: 'client_selector_invalid',
      tier: 'client',
      set_id: null,
      count: 1,
    });
    expect(JSON.stringify(store.rows())).not.toContain('private-invalid-selector');
  });

  it('keeps an Admin lookup outage a 500 and records the original fixed code', async () => {
    const query = store.adapter.queryOne.bind(store.adapter);
    store.adapter.queryOne = async (sql, params, options) => {
      if (sql.includes('FROM field_mapping_sets')) throw new Error('private-database-error-canary');
      return query(sql, params, options);
    };
    const result = await mapIDTokenClaims(context(), claims);
    expect(result).toMatchObject({ ok: false, failure: { status: 500, error: 'server_error' } });
    await flush();
    expect(store.rows()[0]).toMatchObject({
      code: 'admin_database_unavailable',
      tier: 'client',
      set_id: 'set-a',
    });
    expect(JSON.stringify(store.rows())).not.toContain('private-database-error-canary');
  });

  it('preserves the exact protocol failure when the counter write fails', async () => {
    const first = await mapIDTokenClaims(context(), claims);
    await flush();
    store.db.exec(
      "CREATE TRIGGER reject_counter BEFORE INSERT ON identity_mapping_reviews BEGIN SELECT RAISE(ABORT,'injected'); END"
    );
    expect(await mapIDTokenClaims(context(), claims)).toEqual(first);
    await flush();
    expect(store.rows()[0].count).toBe(1);
  });

  it.each(['missing', 'throwing'] as const)(
    'performs no counter IO with a %s waitUntil',
    async (mode) => {
      const ctx = context();
      const writes = vi.spyOn(store.adapter, 'execute');
      ctx.waitUntil =
        mode === 'missing'
          ? undefined
          : (work) => {
              pending.push(work);
              throw new Error('unavailable lifetime');
            };
      expect(await mapIDTokenClaims(ctx, claims)).toMatchObject({
        ok: false,
        failure: { status: 400 },
      });
      await flush();
      expect(writes).not.toHaveBeenCalled();
      expect(store.rows()).toHaveLength(0);
    }
  );

  it('keeps each tenant separate and never records successful mapping or explanation calls', async () => {
    await mapIDTokenClaims(context('tenant-a'), claims);
    await mapIDTokenClaims(context('tenant-b'), claims);
    await flush();
    expect(store.rows().map((row) => row.tenant_id)).toEqual(['tenant-a', 'tenant-b']);
    const ctx = context();
    ctx.clientMetadata.identity_mapping = { mode: 'none' };
    expect(await mapIDTokenClaims(ctx, claims)).toMatchObject({ ok: true });
    const failure: IdentityMappingFailureContext = {};
    await expect(
      applyOIDCIdentityMapping({
        subjectType: 'public',
        adapter: store.adapter,
        env: ctx.env,
        tenantId: 'tenant-a',
        clientId: 'app-a',
        selector: { fieldMappingSetId: 'set-a' },
        claims,
        trace: {},
        failureContext: failure,
      })
    ).rejects.toBeDefined();
    expect(failure).toEqual({ code: 'set_missing', tier: 'client', setId: 'set-a' });
    await flush();
    expect(store.rows()).toHaveLength(2);
    expect(store.rows().every((row) => row.count === 1)).toBe(true);
  });
});
