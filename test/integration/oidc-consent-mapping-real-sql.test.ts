import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { consentPostHandler } from '../../packages/ar-auth/src/consent';
import {
  createConsentChallengeStore,
  BOUND_SESSION,
} from '../../packages/ar-auth/src/__tests__/helpers/mut-session-consent-context';
import {
  CanonicalRuntimeUserStore,
  applyOIDCIdentityMapping,
  applyReleaseApproval,
  resolveRuntimeIdentityMappingBinding,
  type DatabaseAdapter,
  type ClientMetadata,
  type Env,
} from '@authrim/ar-lib-core';
import {
  loadInformationReleaseScreen,
  answerInformationRelease,
} from '../../packages/ar-auth/src/consent-release';
import {
  buildLoginFlowEditor,
  defaultLoginFlowSpec,
} from '../../packages/ar-lib-core/src/types/login-flow-graph';
import { buildRuntimeFromEditor } from '../../packages/ar-management/src/admin-flows';
import { ssoRequiredConsentStatementIds } from '../../packages/ar-lib-core/src/services/flow-consent-statements';
import { mapIDTokenClaims } from '../../packages/ar-lib-core/src/services/oidc-id-token-release';
import { migrate, adapterOver } from '../../packages/ar-auth/src/__tests__/helpers/real-sql';

const world = vi.hoisted(() => ({ metadata: undefined as DatabaseAdapter | undefined }));
// Only the registry boundary is substituted; mapping, claims, contexts and all SQL are real.
vi.mock(
  '../../packages/ar-lib-core/src/services/custom-claims/runtime-sources',
  async (original) => ({
    ...(await original<
      typeof import('../../packages/ar-lib-core/src/services/custom-claims/runtime-sources')
    >()),
    resolveCustomClaimRuntimeSourcesFromEnv: async () => ({ schemaDb: world.metadata }),
  })
);
const tenant = 'tenant-test';
const databases: Array<{ close(): void }> = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
function database(kind: string) {
  const db = migrate(kind);
  databases.push(db as unknown as { close(): void });
  return adapterOver(db);
}
async function seed(adapter: DatabaseAdapter, table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  await adapter.execute(
    `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
    Object.values(row)
  );
}

async function setup(ask: boolean) {
  const admin = database('admin'),
    metadata = database('core'),
    account = database('core'),
    pii = database('pii');
  world.metadata = metadata;
  for (const key of ['given_name', 'family_name', 'email'])
    await seed(metadata, 'custom_claim_schemas', {
      id: `schema-${key}`,
      tenant_id: tenant,
      field_key: key,
      active_field_key: key,
      display_label: key,
      field_type: 'string',
      is_pii: 1,
      created_at: 1,
      updated_at: 1,
    });
  const common = { tenant_id: tenant, created_at: 1, updated_at: 1 };
  const claims = [
    { claimName: 'sub', required: true, classification: 'internal' },
    { claimName: 'email', required: true, classification: 'pii', requiredScopes: ['email'] },
    { claimName: 'name', required: false, classification: 'pii', requiredScopes: ['profile'] },
  ].map((field) => ({
    ...field,
    valueType: 'string',
    valueMultiplicity: 'single',
    surfaces: ['id_token', 'userinfo'],
  }));
  await seed(admin, 'mapping_profiles', {
    ...common,
    id: 'profile',
    profile_kind: 'destination',
    profile_type: 'oidc',
    profile_key: 'oidc',
    display_name: 'OIDC',
    owner_scope_type: 'tenant',
    lifecycle_state: 'active',
    active_version_id: 'profile-v1',
  });
  await seed(admin, 'mapping_profile_versions', {
    ...common,
    id: 'profile-v1',
    version_kind: 'destination_version',
    profile_id: 'profile',
    version_label: 'v1',
    lifecycle_state: 'active',
    schema_hash: 'profile-hash',
    schema_json: JSON.stringify({ claims }),
    details_json: '{}',
  });
  const target = (path: string) => ({
    side: 'destination',
    namespace: 'oidc.claim',
    path,
    profileId: 'profile',
  });
  const rules = (['sub', 'email', 'name'] as const).map((key) => {
    const sources =
      key === 'email' ? ['email'] : key === 'name' ? ['given_name', 'family_name'] : [];
    const targetRefJson = JSON.stringify(target(key));
    const edges = sources.map((source, i) => ({
      id: `edge-${key}-${i}`,
      source_ref_json: JSON.stringify({
        side: 'source',
        namespace: 'authrim.canonical',
        path: source,
      }),
      target_ref_json: targetRefJson,
      edge_kind: 'direct',
      display_order: i,
      created_at: 1,
      updated_at: 1,
    }));
    const steps =
      key === 'email'
        ? []
        : [
            {
              id: `step-${key}`,
              step_order: 0,
              operation: key === 'sub' ? 'persistent_identifier' : 'concat',
              parameters_json: JSON.stringify(
                key === 'sub'
                  ? {
                      algorithm: 'authrim_sha256',
                      audience: 'auto',
                      format: 'plain',
                      input: 'account',
                      stored: 'off',
                    }
                  : { delimiter: ' ' }
              ),
              inputs: sources.map((_, i) => ({
                position: i,
                edge_id: `edge-${key}-${i}`,
              })),
              created_at: 1,
              updated_at: 1,
            },
          ];
    return {
      id: `rule-${key}`,
      rule_key: key,
      rule_kind: 'direct',
      action: 'allow',
      priority: 0,
      scope_json: null,
      condition_json: null,
      metadata_json: null,
      target_ref_json: targetRefJson,
      output_edge_id: key === 'email' ? 'edge-email-0' : null,
      output_step_id: key === 'email' ? null : `step-${key}`,
      edges,
      steps,
      created_at: 1,
      updated_at: 1,
    };
  });
  await seed(admin, 'field_mapping_sets', {
    ...common,
    id: 'mapping',
    field_mapping_key: 'mapping',
    display_name: 'Mapping',
    active_version_id: 'mapping-v1',
    activations_json: JSON.stringify([
      {
        id: 'activation',
        field_mapping_set_id: 'mapping',
        field_mapping_version_id: 'mapping-v1',
        activation_scope_json: JSON.stringify({ protocol: 'oidc', role: 'op' }),
        lifecycle_state: 'active',
        activated_at: 1,
        created_at: 1,
        updated_at: 1,
      },
    ]),
    lifecycle_state: 'active',
  });
  await seed(admin, 'field_mapping_versions', {
    ...common,
    id: 'mapping-v1',
    field_mapping_set_id: 'mapping',
    version_label: 'v1',
    lifecycle_state: 'active',
    field_mapping_hash: 'mapping-hash',
    authoring_graph_json: JSON.stringify({ rules }),
    compiled_snapshots_json: JSON.stringify([
      {
        id: 'snapshot',
        catalog_version_id: 'system_default_canonical_catalog_schema_v1',
        snapshot_hash: 'snapshot-hash',
        compatibility_range: null,
        artifact_ref: null,
        lifecycle_state: 'active',
        compiled_at: 1,
        activated_at: 1,
        expires_at: null,
        metadata_json: null,
      },
    ]),
    active_snapshot_id: 'snapshot',
    catalog_version_id: 'system_default_canonical_catalog_schema_v1',
    compiled_snapshot_hash: 'snapshot-hash',
    compiled_snapshot_state: 'active',
  });
  await resolveRuntimeIdentityMappingBinding(admin, {
    tenantId: tenant,
    protocol: 'oidc',
    role: 'op',
    fieldMappingSetId: 'mapping',
    resolveCanonicalCatalog: true,
  });
  const release = {
    enabled: ask,
    ask: 'once' as const,
    show_values: true,
    purpose_statement_id: null,
  };
  await seed(metadata, 'oauth_clients', {
    tenant_id: tenant,
    client_id: 'client',
    client_name: 'App',
    redirect_uris: '["https://app.example/callback"]',
    response_types: '["code"]',
    grant_types: '["authorization_code"]',
    token_endpoint_auth_method: 'none',
    identity_mapping: '{"fieldMappingSetId":"mapping"}',
    information_release_consent: JSON.stringify(release),
    created_at: 1,
    updated_at: 1,
  });
  await new CanonicalRuntimeUserStore({
    coreAdapter: account,
    piiAdapter: pii,
    tenantId: tenant,
  }).syncUser({
    userId: 'user',
    email: 'jane@example.com',
    name: 'Jane Doe',
    active: true,
    emailVerified: true,
    userType: 'end_user',
    piiFields: { email: true, name: true, given_name: true, family_name: true },
    sensitiveValues: {
      email: 'jane@example.com',
      name: 'Jane Doe',
      given_name: 'Jane',
      family_name: 'Doe',
    },
    sourceRef: 'passkey-registration',
  });
  await account.execute(
    "UPDATE identity_accounts SET directory_publication_state = 'active' WHERE tenant_id = ? AND user_id = ?",
    [tenant, 'user']
  );
  const kv = { get: async () => null, put: async () => undefined, delete: async () => undefined };
  const env = {
    DB_ADMIN: admin,
    SETTINGS: kv,
    AUTHRIM_CONFIG: kv,
    KV: kv,
    KEY_MANAGER: {
      idFromName: (name: string) => name,
      get: () => ({
        getOrCreateSecretRpc: async () => ({ active: { value: 'fixture-identifier-salt' } }),
      }),
    },
  } as unknown as Env;
  const clientMetadata: ClientMetadata = {
    enabled: true,
    created_at: 1,
    updated_at: 1,
    client_id: 'client',
    subject_type: 'public',
    redirect_uris: ['https://app.example/callback'],
    identity_mapping: { fieldMappingSetId: 'mapping' },
    information_release_consent: release,
  };
  const challenges = createConsentChallengeStore({
    id: 'consent-first',
    type: 'consent',
    userId: 'user',
    expiresAt: Date.now() + 60_000,
    metadata: {
      client_id: 'client',
      scope: 'openid profile email',
      response_type: 'code',
      redirect_uri: 'https://app.example/callback',
      state: 'rp-state',
    },
  });
  Object.assign(env, {
    ISSUER_URL: 'https://issuer.example',
    CHALLENGE_STORE: challenges,
    SESSION_STORE: {
      idFromName: (name: string) => name,
      get: () => ({
        getSessionRpc: async () => ({ userId: 'user', expiresAt: Date.now() + 60_000 }),
      }),
    },
  });
  const app = new Hono<{ Bindings: Env }>();
  app.use('/auth/consent', async (c, next) => {
    const set = c as unknown as { set(key: string, value: unknown): void };
    set.set('tenantId', tenant);
    set.set('tenantMetadataContext', { tenantId: tenant, coreDb: metadata });
    set.set('accountDataContext', {
      tenantId: tenant,
      accountId: 'account:user',
      coreDb: account,
      piiDb: pii,
      piiCacheMode: 'disabled',
    });
    await next();
  });
  app.post('/auth/consent', consentPostHandler);
  app.onError((error, c) => c.json({ error: error.name }, 500));
  app.get('/check', async (c) => {
    const set = c as unknown as { set(key: string, value: unknown): void };
    set.set('tenantId', tenant);
    set.set('tenantMetadataContext', { tenantId: tenant, coreDb: metadata });
    set.set('accountDataContext', {
      tenantId: tenant,
      coreDb: account,
      piiDb: pii,
      piiCacheMode: 'disabled',
    });
    const context = {
      c,
      tenantId: tenant,
      userId: 'user',
      clientId: 'client',
      metadata: { scope: 'openid profile email', response_type: 'code' },
    };
    const screen = await loadInformationReleaseScreen({
      ...context,
      language: 'en',
      defaultLanguage: 'en',
      consentGeneration: 0,
    });
    const answer = await answerInformationRelease({
      ...context,
      effectiveScopes: ['openid', 'profile', 'email'],
      selected: ['name'],
      presentationKey: screen?.presentation_key,
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) throw new Error('Consent changed');
    const attributes = {
      email: 'jane@example.com',
      given_name: 'Jane',
      family_name: 'Doe',
      display_name: 'Jane Doe',
      unused_attribute: 'must not enter mapping validation',
    };
    const userInfoOptional = new Set<string>();
    const userinfo = await applyOIDCIdentityMapping({
      env,
      adapter: account,
      tenantId: tenant,
      clientId: 'client',
      subjectType: 'public',
      selector: clientMetadata.identity_mapping,
      destinationSurface: 'userinfo',
      releaseOptionalOut: userInfoOptional,
      grantedScopes: ['openid', 'profile', 'email'],
      claims: { sub: 'user', email: attributes.email },
      sourceAttributes: attributes,
    });
    const token = await mapIDTokenClaims(
      {
        env,
        adapter: account,
        tenantId: tenant,
        clientId: 'client',
        clientMetadata,
        loadUserAttributes: async () => attributes,
        log: { warn: vi.fn(), error: vi.fn() },
      },
      { sub: 'user' },
      ['openid', 'profile', 'email']
    );
    expect(token.ok).toBe(true);
    if (!token.ok) throw new Error(token.failure.description);
    const released = applyReleaseApproval(token.claims, token.optional, answer.approval);
    expect(released.ok).toBe(true);
    const releasedUserInfo = applyReleaseApproval(
      userinfo.claims,
      userInfoOptional,
      answer.approval
    );
    expect(releasedUserInfo.ok).toBe(true);
    return c.json({
      screen,
      userinfo: releasedUserInfo.ok ? releasedUserInfo.claims : {},
      token: released.ok ? released.claims : {},
    });
  });
  return { app, env, admin, metadata, account, challenges };
}

describe.each([false, true])(
  'Console mapping release with flow consent node=%s',
  (withConsentNode) => {
    it.each([false, true])(
      'releases the registered account with information consent enabled=%s',
      async (ask) => {
        const spec = defaultLoginFlowSpec();
        if (withConsentNode)
          spec.consents = [{ statements: [{ statement_id: 'terms', required: true }] }];
        const editor = buildLoginFlowEditor(spec);
        const runtime = buildRuntimeFromEditor('rp-login', 'login', editor);
        expect(await ssoRequiredConsentStatementIds(runtime, editor)).toEqual(
          withConsentNode ? ['terms'] : []
        );
        const { app, env, admin } = await setup(ask);
        expect(
          await admin.query('SELECT id FROM schema_catalog_versions WHERE tenant_id = ?', [tenant])
        ).toEqual([]);
        const response = await app.request('/check', {}, env);
        expect(response.status).toBe(200);
        const body = await response.json<{
          screen?: { items: Array<{ name: string; value?: unknown }> };
          userinfo: Record<string, unknown>;
          token: Record<string, unknown>;
        }>();
        expect(body.userinfo).toMatchObject({ email: 'jane@example.com' });
        if (ask) expect(body.userinfo.name).toBe('Jane Doe');
        else expect(body.userinfo).not.toHaveProperty('name');
        expect(body.userinfo.sub).toEqual(body.token.sub);
        expect(body.userinfo.sub).not.toBe('user');
        if (ask)
          expect(body.screen?.items).toEqual(
            expect.arrayContaining([expect.objectContaining({ name: 'name', value: 'Jane Doe' })])
          );
        else expect(body.screen).toBeUndefined();
      }
    );
  }
);

it('omits a claim whose canonical source field is no longer active', async () => {
  const { app, env, metadata } = await setup(false);
  await metadata.execute(
    'UPDATE custom_claim_schemas SET is_active = 0 WHERE tenant_id = ? AND field_key = ?',
    [tenant, 'given_name']
  );
  const response = await app.request('/check', {}, env);
  expect(response.status).toBe(200);
  const body = await response.json<{
    userinfo: Record<string, unknown>;
    token: Record<string, unknown>;
  }>();
  expect(body.userinfo).not.toHaveProperty('name');
  expect(body.token).not.toHaveProperty('name');
  expect(body.userinfo.email).toBe('jane@example.com');
});

it('keeps stored catalog aliases without adding a conflicting destination entry', async () => {
  const { app, env, admin } = await setup(true);
  const common = { tenant_id: tenant, created_at: 1, updated_at: 1 };
  await seed(admin, 'schema_catalogs', {
    ...common,
    id: 'catalog',
    catalog_kind: 'field_catalog',
    catalog_key: 'catalog',
    display_name: 'Catalog',
    lifecycle_state: 'active',
  });
  await seed(admin, 'schema_catalog_versions', {
    ...common,
    id: 'system_default_canonical_catalog_schema_v1',
    version_kind: 'catalog_version',
    catalog_id: 'catalog',
    version_label: 'v1',
    bundle_hash: 'catalog-hash',
    entries_json: JSON.stringify([
      {
        id: 'email-alias',
        stable_field_id: 'legacy-email',
        namespace: 'legacy.profile',
        path: 'mail',
        aliases_json: '[{"namespace":"oidc.claim","path":"email"}]',
        target_taxonomy: 'canonical',
        value_type: 'string',
        cardinality: 'single',
        classification: 'pii',
        validation_json: null,
        created_at: 1,
        updated_at: 1,
      },
    ]),
    lifecycle_state: 'active',
  });
  const response = await app.request('/check', {}, env);
  expect(response.status).toBe(200);
  const body = await response.json<{ userinfo: Record<string, unknown> }>();
  expect(body.userinfo.email).toBe('jane@example.com');
});

describe('first hosted consent approval with canonical account SQL', () => {
  it('persists consent and history, returns the RP continuation, and rejects replay', async () => {
    const { app, env, account, challenges } = await setup(false);
    account.raw.exec('PRAGMA foreign_keys = ON');
    const submit = () =>
      app.request(
        '/auth/consent',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: `authrim_session=${encodeURIComponent(BOUND_SESSION)}`,
          },
          body: JSON.stringify({
            challenge_id: 'consent-first',
            approved: true,
            consent_item_versions: {},
          }),
        },
        env
      );
    const response = await submit();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { redirect_url: string };
    const next = new URL(body.redirect_url);
    expect(next.pathname).toBe('/authorize');
    const confirmationId = next.searchParams.get('_consent_confirmation_challenge');
    expect(confirmationId).toBeTruthy();
    const confirmation = challenges._challenges.get(confirmationId!);
    expect(confirmation?.metadata).toEqual(
      expect.objectContaining({
        purpose: 'authorize_consent_confirmation',
        authorization_request: expect.objectContaining({
          redirect_uri: 'https://app.example/callback',
          state: 'rp-state',
          client_id: 'client',
        }),
      })
    );
    expect(
      await account.queryOne(
        "SELECT event_type AS action FROM core_audit_events WHERE event_category = 'consent'"
      )
    ).toEqual({
      action: 'granted',
    });
    expect(
      await account.queryOne(
        "SELECT scope FROM protocol_release_consents WHERE protocol = 'oauth2'"
      )
    ).toEqual({
      scope: 'openid profile email',
    });
    expect((await submit()).status).toBe(400);
  });
  it('allows retry after an atomic consent/history write fails without extending the deadline', async () => {
    const { app, env, account, challenges } = await setup(false);
    account.raw.exec('PRAGMA foreign_keys = ON');
    const original = account.batch.bind(account);
    let fail = true;
    account.batch = async (statements) => {
      if (
        fail &&
        statements.some((statement) => statement.sql.includes('INSERT INTO core_audit_events'))
      ) {
        fail = false;
        throw new Error('temporary database failure');
      }
      return original(statements);
    };
    const deadline = challenges._challenges.get('consent-first')!.expiresAt;
    const submit = () =>
      app.request(
        '/auth/consent',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: `authrim_session=${encodeURIComponent(BOUND_SESSION)}`,
          },
          body: JSON.stringify({
            challenge_id: 'consent-first',
            approved: true,
            consent_item_versions: {},
          }),
        },
        env
      );
    expect((await submit()).status).toBe(500);
    expect(challenges._stub.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'consent-first',
        notAfterMs: deadline,
      })
    );
    expect((await submit()).status).toBe(200);
    expect(
      (await account.query("SELECT id FROM core_audit_events WHERE event_category = 'consent'"))
        .length
    ).toBe(1);
  });
});
