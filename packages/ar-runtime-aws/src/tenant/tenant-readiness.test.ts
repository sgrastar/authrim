// Readiness of a new environment's tenant runtime: each condition passes on a prepared tenant and
// fails with its own code when broken; results are cached briefly, failures never longer than 5 s;
// a warm signing-key cache does not hide a KMS that stopped answering.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  tenantRuntimeBootstrapPhaseWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import {
  freshTenantDatabases,
  freshTenantRuntime,
  LOGIN,
  TENANT,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import { createKeyStateStore } from '../keys/key-state-store';
import { createKmsProbe } from '../keys/kms-probe';
import { tenantSignInSecretRefs } from '../keys/tenant-secrets';
import {
  assertAwsFreshTenantReady,
  createAwsTenantReadiness,
  refreshTokenLifetimeSupported,
  TenantReadinessError,
  type AwsTenantReadinessInput,
} from './tenant-readiness';

let databases: FreshTenantDatabases;
let fixture: ReturnType<typeof freshTenantRuntime>;

beforeEach(async () => {
  databases = await freshTenantDatabases();
  await databases.prepare('enabled');
  fixture = freshTenantRuntime(databases);
}, 60_000);

/** The readiness input of the fixture's tenant, with `overrides`. */
function input(overrides: Partial<AwsTenantReadinessInput> = {}): AwsTenantReadinessInput {
  return {
    tenantId: TENANT,
    env: fixture.runtime.env,
    coreEndUserDb: databases.coreEndUser,
    settingsReaderDb: databases.settingsReader,
    piiEndUserDb: databases.piiEndUser,
    coreEndUserPublicationDb: databases.coreEndUserPublication,
    lookupEndUserPublicationDb: databases.lookupEndUserPublication,
    identityMappingReaderDb: databases.identityMappingReader,
    identityMappingReviewWriterDb: databases.identityMappingReviewWriter,
    loginUiOrigin: LOGIN,
    assertStateReady: fixture.assertStateReady,
    kmsProbe: createKmsProbe({
      store: createKeyStateStore(databases.coreEndUser),
      dataKeys: databases.kms.port,
    }),
    loginFlow: fixture.loginFlow,
    assertGrantsReady: fixture.assertGrantsReady,
    ...overrides,
  };
}

/** The tenant's Env with settings documents laid over the stored ones (by settings key). */
function withSettings(documents: Record<string, Record<string, unknown>>): Env {
  const env = fixture.runtime.env;
  const settings = env.SETTINGS as unknown as {
    get(key: string, type?: unknown): Promise<unknown>;
  };
  return {
    ...env,
    SETTINGS: {
      runtimeCacheTtlMs: 0,
      async get(key: string, type?: unknown) {
        const document = documents[key];
        if (document === undefined) return settings.get(key, type);
        const mode =
          typeof type === 'object' && type !== null ? (type as { type: string }).type : type;
        return mode === 'json' ? document : JSON.stringify(document);
      },
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [], list_complete: true }),
    },
  } as unknown as Env;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TenantReadinessError);
    return (error as TenantReadinessError).code;
  }
  return 'ready';
}

const METHODS = `settings:tenant:${TENANT}:authentication-methods`;

describe('tenant readiness', () => {
  it('passes on a prepared tenant, through the injected Flow check with the login client', async () => {
    await expect(assertAwsFreshTenantReady(input())).resolves.toBeUndefined();
    expect(fixture.loginFlow).toHaveBeenCalledWith({
      coreDb: databases.coreEndUser,
      tenantId: TENANT,
      loginUiOrigin: LOGIN,
      clientId: 'login-ui',
    });
    expect(fixture.assertGrantsReady).toHaveBeenCalledWith({
      coreEndUser: databases.coreEndUser,
      settingsReader: databases.settingsReader,
      piiEndUser: databases.piiEndUser,
      coreEndUserPublication: databases.coreEndUserPublication,
      lookupEndUserPublication: databases.lookupEndUserPublication,
      identityMappingReader: databases.identityMappingReader,
      identityMappingReviewWriter: databases.identityMappingReviewWriter,
    });
  });

  it.each([
    'aws_end_user_grants_identity_mapping_reader_invalid',
    'aws_end_user_grants_identity_mapping_review_writer_invalid',
  ])('names an identity mapping role whose grants are invalid: %s', async (code) => {
    const grants = vi.fn(async () => {
      throw new Error(code);
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ assertGrantsReady: grants })))).toBe(
      code
    );
  });

  it('requires every port sign-in runs through', async () => {
    const env = fixture.runtime.env as unknown as Record<string, unknown>;
    const auth = env.AUTH_RUNTIME_PORTS as Record<string, unknown>;
    for (const broken of [
      { ...env, IDENTITY_MAPPING_READ_PORTS: undefined },
      { ...env, IDENTITY_MAPPING_REVIEW_WRITE_PORTS: undefined },
      { ...env, NAMED_PROFILE_READ_PORTS: undefined },
      { ...env, AUTH_RUNTIME_PORTS: { ...auth, tokenRevocation: undefined } },
      { ...env, AUTH_RUNTIME_PORTS: { ...auth, sessionClients: undefined } },
      { ...env, AUTH_RUNTIME_PORTS: { ...auth, refreshTokens: undefined } },
      { ...env, AUTH_RUNTIME_PORTS: { ...auth, authorizationCodes: undefined } },
    ])
      expect(
        await codeOf(assertAwsFreshTenantReady(input({ env: broken as unknown as Env })))
      ).toBe('aws_tenant_runtime_ports_unavailable');
  });

  it('refuses to build a tenant runtime over state stores without the PostgreSQL stores', () => {
    const stores = fixture.stateStores as unknown as Record<string, unknown>;
    for (const missing of ['tokenRevocation', 'sessionClients', 'refreshFamilies'])
      expect(() =>
        freshTenantRuntime(databases, {
          stateStores: { ...stores, [missing]: undefined } as never,
        })
      ).toThrow('aws_fresh_tenant_auth_stores_unavailable');
  });

  it('requires every sign-in secret of the tenant key state', async () => {
    const env = fixture.runtime.env;
    const keys = env.KEY_RUNTIME_PORTS;
    if (!keys) throw new Error('key_ports_missing');
    for (const secretRef of tenantSignInSecretRefs(TENANT)) {
      const missing = {
        ...env,
        KEY_RUNTIME_PORTS: {
          ...keys,
          getSecret: (request: { tenantId: string; secretRef: string }) =>
            request.secretRef === secretRef ? Promise.resolve(null) : keys.getSecret(request),
        },
      } as unknown as Env;
      expect(await codeOf(assertAwsFreshTenantReady(input({ env: missing }))), secretRef).toBe(
        'aws_tenant_sign_in_secret_unavailable'
      );
    }
  });

  it('requires a mapping an app selects to resolve', async () => {
    // An app naming a Mapping Set that does not exist.
    const core = databases.coreEndUser;
    const withApp = new Proxy(core, {
      get(target, key, receiver) {
        if (key === 'query')
          return (sql: string, params?: unknown[]) =>
            sql.includes('FROM oauth_clients WHERE tenant_id = ? ORDER BY client_id')
              ? Promise.resolve([
                  { client_id: 'app-1', identity_mapping: '{"fieldMappingSetId":"set-missing"}' },
                ])
              : target.query(sql, params);
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ coreEndUserDb: withApp })))).toBe(
      'aws_tenant_identity_mapping_dependency_unavailable'
    );
  });

  it.each([
    'aws_end_user_grants_core_publication_invalid',
    'aws_end_user_grants_lookup_publication_invalid',
  ])('names a passkey route publication role whose grants are invalid: %s', async (code) => {
    const grants = vi.fn(async () => {
      throw new Error(code);
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ assertGrantsReady: grants })))).toBe(
      code
    );
  });

  it('names the PII end-user role when its grants are invalid', async () => {
    const grants = vi.fn(async () => {
      throw new Error('aws_end_user_grants_pii_invalid');
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ assertGrantsReady: grants })))).toBe(
      'aws_end_user_grants_pii_invalid'
    );
  });

  it('checks the tenant runtime roles (the real check refuses a role it cannot verify)', async () => {
    const grants = vi.fn(async () => {
      throw new Error('aws_settings_reader_grants_invalid');
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ assertGrantsReady: grants })))).toBe(
      'aws_settings_reader_grants_invalid'
    );
    // The default check runs PostgreSQL catalogue queries, which this stand-in cannot answer.
    expect(await codeOf(assertAwsFreshTenantReady(input({ assertGrantsReady: undefined })))).toBe(
      'aws_end_user_grants_invalid'
    );
  });

  it('checks the state schema', async () => {
    for (const code of ['aws_runtime_schema_incomplete', 'aws_runtime_schema_legacy_function']) {
      const state = vi.fn(async () => {
        throw new Error(code);
      });
      expect(await codeOf(assertAwsFreshTenantReady(input({ assertStateReady: state })))).toBe(
        code
      );
    }
    const other = vi.fn(async () => {
      throw new Error('connection refused');
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ assertStateReady: other })))).toBe(
      'aws_runtime_schema_incomplete'
    );
  });

  it('requires a well formed protocol surface', async () => {
    for (const surface of [undefined, { version: 1, unmounted: [] }, { version: 2 }]) {
      const env = { ...fixture.runtime.env, OIDC_PROTOCOL_SURFACE: surface } as unknown as Env;
      expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
        'oidc_protocol_surface_invalid'
      );
    }
  });

  it('requires a configured token family', async () => {
    for (const family of [undefined, 'unset', 'short']) {
      const env = { ...fixture.runtime.env, AUTHRIM_TOKEN_FAMILY_ID: family } as unknown as Env;
      expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
        'token_family_id_invalid'
      );
    }
  });

  it('requires the origins and token family id the phase row recorded at bootstrap', async () => {
    const issuer = { ...fixture.runtime.env, ISSUER_URL: 'https://other.example.test' };
    const family = { ...fixture.runtime.env, AUTHRIM_TOKEN_FAMILY_ID: 'ZyXwVuTsRqPoNmLkJiHgFe' };
    for (const overrides of [
      { env: issuer },
      { loginUiOrigin: 'https://other-login.example.test' },
      { env: family as unknown as Env },
    ])
      expect(await codeOf(assertAwsFreshTenantReady(input(overrides)))).toBe(
        'aws_tenant_deployment_mismatch'
      );
    // A row with no recorded deployment was not prepared by maintenance: never served.
    const current = await readTenantRuntimeBootstrapPhase(databases.settingsReader, TENANT);
    await commitTenantRuntimeBootstrapWrites(databases.settingsReader, {
      writes: [
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: TENANT,
          phase: 'enabled',
          value: { formatVersion: 1, surfaceStage: 'A', preparedAt: 1, enabledAt: 2 },
          now: 3,
          expectedVersion: current?.version ?? null,
        }),
      ],
    });
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe('aws_tenant_deployment_mismatch');
  });

  it('names a phase row it cannot read', async () => {
    const reader = databases.settingsReader;
    const failing = new Proxy(reader, {
      get(target, key, receiver) {
        if (key === 'queryOne') return () => Promise.reject(new Error('unreachable'));
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ settingsReaderDb: failing })))).toBe(
      'tenant_phase_unavailable'
    );
  });

  it('requires single-tenant mode (no base domain)', async () => {
    const env = { ...fixture.runtime.env, BASE_DOMAIN: 'example.test' } as unknown as Env;
    expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
      'aws_login_ui_single_tenant_required'
    );
  });

  it('requires signing keys and a KMS that still opens them', async () => {
    databases.coreDb.exec('DELETE FROM core_coordination_state');
    const empty = freshTenantRuntime(databases);
    expect(await codeOf(assertAwsFreshTenantReady(input({ env: empty.runtime.env })))).toBe(
      'signing_keys_unavailable'
    );
    await databases.sealKeys();
    databases.kms.state.failure = new Error('kms_unreachable');
    const fresh = freshTenantRuntime(databases);
    expect(await codeOf(assertAwsFreshTenantReady(input({ env: fresh.runtime.env })))).toBe(
      'signing_keys_unavailable'
    );
  });

  it('answers 503 when KMS stops answering while the key cache is still warm', async () => {
    let now = 1_900_000_000_000;
    const timed = freshTenantRuntime(databases, { now: () => now });
    await expect(timed.runtime.readiness.check()).resolves.toBeUndefined();
    // The key ports serve the opened state from memory; no KMS call on a warm read.
    const keys = timed.runtime.env.KEY_RUNTIME_PORTS;
    expect((await keys?.getPublicKeys({ tenantId: TENANT, set: 'oidc' }))?.keys.length).toBe(
      (await keys?.getPublicKeys({ tenantId: TENANT, set: 'oidc' }))?.keys.length
    );
    databases.kms.state.failure = new Error('kms_unreachable');
    const unwraps = databases.kms.port.unwrapDataKey.mock.calls.length;
    expect(
      (await keys?.getPublicKeys({ tenantId: TENANT, set: 'oidc' }))?.keys.length
    ).toBeGreaterThan(0);
    expect(databases.kms.port.unwrapDataKey.mock.calls.length).toBe(unwraps);
    // Past the readiness and probe caches, the probe asks KMS again and fails.
    now += 31_000;
    expect(await codeOf(timed.runtime.readiness.check())).toBe('signing_keys_unavailable');
    // The serving path never asks KMS for a new data key.
    expect(databases.kms.port.generateDataKey).not.toHaveBeenCalled();
  });

  it('requires a region shard configuration with a residency policy', async () => {
    databases.adminDb.exec(
      "DELETE FROM admin_coordination_state WHERE namespace = 'tenant_runtime_bootstrap' AND state_key LIKE 'config_kv:%'"
    );
    expect(
      await codeOf(
        assertAwsFreshTenantReady(input({ env: freshTenantRuntime(databases).runtime.env }))
      )
    ).toBe('aws_region_shard_unavailable');
    await databases.saveRegionShard({ version: 2, currentGeneration: 1 });
    expect(
      await codeOf(
        assertAwsFreshTenantReady(input({ env: freshTenantRuntime(databases).runtime.env }))
      )
    ).toBe('aws_region_shard_unavailable');
  });

  it.each([
    [
      'passkey off for sign-in',
      { 'authentication-methods.passkey.login_enabled': false },
      'aws_passkey_method_disabled',
    ],
    [
      'another sign-in method',
      { 'authentication-methods.email_otp.login_enabled': true },
      'aws_login_methods_unsupported',
    ],
    [
      'a method for signing up only',
      { 'authentication-methods.totp.signup_enabled': true },
      'aws_login_methods_unsupported',
    ],
    [
      'an external provider',
      { 'authentication-methods.external_provider_usage': '["google"]' },
      'aws_external_providers_unsupported',
    ],
    [
      'human verification',
      { 'authentication-methods.human_verification.login_enabled': true },
      'aws_human_verification_unsupported',
    ],
  ])('refuses %s', async (_name, change, code) => {
    await databases.saveSettings('authentication-methods', change);
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe(code);
  });

  it('accepts an external provider where the runtime reaches providers', async () => {
    await databases.saveSettings('authentication-methods', {
      'authentication-methods.external_provider_usage': '["google"]',
    });
    const env = { ...input().env, EXTERNAL_IDP: { fetch: async () => new Response() } };
    expect(await codeOf(assertAwsFreshTenantReady(input({ env: env as never })))).not.toMatch(
      /external_providers|login_methods/u
    );
  });

  it('refuses a tenant without its authentication methods document', async () => {
    const env = withSettings({});
    const settings = env.SETTINGS as unknown as { get: (key: string) => Promise<unknown> };
    const original = settings.get.bind(settings);
    settings.get = (key: string) => (key === METHODS ? Promise.resolve(null) : original(key));
    expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
      'aws_passkey_settings_missing'
    );
  });

  it('requires the Login Flow switched on', async () => {
    const env = withSettings({
      [`settings:tenant:${TENANT}:feature-flags`]: { 'feature.enable_login_runtime_flow': false },
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
      'aws_login_flow_feature_disabled'
    );
  });

  it('refuses the lite login UI', async () => {
    await databases.saveSettings('login-ui', { 'login-ui.lite_mode': 'always' });
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe(
      'aws_login_ui_lite_mode_unsupported'
    );
  });

  const DAY = 86_400;
  // (A tenant setting cannot hold a refresh token past 365 days; the environment's can, below.)
  it.each([
    [
      'a family every rotation renews with no absolute end',
      { 'oauth.refresh_token_absolute_expiry_enabled': false },
    ],
    [
      'a family every rotation renews until past 400 days',
      { 'oauth.refresh_token_absolute_expiry': 730 * DAY },
    ],
  ])('refuses %s', async (_name, change) => {
    await databases.saveSettings('oauth', change);
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe(
      'aws_refresh_token_lifetime_unsupported'
    );
  });

  it.each([
    [
      'no absolute end when rotation is off (a token keeps its expiry)',
      {
        'oauth.refresh_token_absolute_expiry_enabled': false,
        'oauth.refresh_token_rotation': false,
      },
    ],
    [
      'a long absolute end without the sliding window (the family ends with its token)',
      {
        'oauth.refresh_token_absolute_expiry': 730 * DAY,
        'oauth.refresh_token_sliding_window_enabled': false,
      },
    ],
    ['a refresh token of 365 days', { 'oauth.refresh_token_expiry': 365 * DAY }],
  ])('accepts %s', async (_name, change) => {
    await databases.saveSettings('oauth', change);
    await expect(assertAwsFreshTenantReady(input())).resolves.toBeUndefined();
  });

  it('accepts a refresh lifetime of 400 days the environment sets', async () => {
    const exactly = {
      ...fixture.runtime.env,
      REFRESH_TOKEN_EXPIRY: String(400 * DAY),
    };
    await expect(assertAwsFreshTenantReady(input({ env: exactly }))).resolves.toBeUndefined();
  });

  it('refuses a refresh lifetime the environment sets past 400 days', async () => {
    const env = {
      ...fixture.runtime.env,
      REFRESH_TOKEN_EXPIRY: String(400 * DAY + 1),
    };
    expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
      'aws_refresh_token_lifetime_unsupported'
    );
  });

  it('reads the lifetime as the token endpoint does, and refuses one it cannot read', () => {
    const base = {
      'oauth.refresh_token_expiry': 90 * DAY,
      'oauth.refresh_token_absolute_expiry': 365 * DAY,
    };
    expect(refreshTokenLifetimeSupported(base)).toBe(true);
    for (const ttl of [0, -1, 1.5, Number.NaN, undefined, 'unlimited'])
      expect(
        refreshTokenLifetimeSupported({ ...base, 'oauth.refresh_token_expiry': ttl }),
        String(ttl)
      ).toBe(false);
    // An absolute end that is not positive is no end (the token endpoint ignores it).
    for (const absolute of [0, -1, Number.NaN])
      expect(
        refreshTokenLifetimeSupported({
          ...base,
          'oauth.refresh_token_absolute_expiry': absolute,
        }),
        String(absolute)
      ).toBe(false);
  });

  it('refuses registration through prompt=create', async () => {
    await databases.saveSettings('oauth', { 'oauth.prompt_create_enabled': true });
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe('aws_registration_unsupported');
  });

  it.each([
    ['FAPI', { 'security.fapi_enabled': true }],
    ['PAR required', { 'security.par_required': true }],
  ])('refuses %s', async (_name, change) => {
    await databases.saveSettings('security', change);
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe(
      'aws_par_required_policy_unsupported'
    );
  });

  it('requires the login UI at the login origin, on its own paths', async () => {
    await databases.saveSettings('tenant', { 'tenant.ui_login_path': '/sign-in' });
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe(
      'aws_login_ui_profile_unsupported'
    );
    const env = { ...fixture.runtime.env, UI_URL: 'https://other.example.test' } as unknown as Env;
    expect(await codeOf(assertAwsFreshTenantReady(input({ env })))).toBe(
      'aws_login_ui_profile_unsupported'
    );
  });

  it('requires the login Flow, client and origin check to pass', async () => {
    const loginFlow = vi.fn(async () => {
      throw new Error('aws_login_client_unavailable');
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ loginFlow })))).toBe(
      'aws_login_client_unavailable'
    );
    const origin = vi.fn(async () => {
      throw new Error('aws_login_origin_unavailable');
    });
    expect(await codeOf(assertAwsFreshTenantReady(input({ loginFlow: origin })))).toBe(
      'aws_login_origin_unavailable'
    );
  });

  it('checks the tenant-default login Flow, client and origin by default', async () => {
    const byDefault = () => codeOf(assertAwsFreshTenantReady(input({ loginFlow: undefined })));
    // The baseline's tenant-default login Flow offers more than a passkey.
    expect(await byDefault()).toBe('aws_login_flow_profile_unsupported');
    databases.publishPasskeyOnlyLoginFlow();
    expect(await byDefault()).toBe('aws_login_client_unavailable');
    databases.coreDb.exec(
      `INSERT INTO oauth_clients (client_id, tenant_id, client_name, redirect_uris, grant_types,
         response_types, application_type, allowed_channels, created_at, updated_at)
       VALUES ('login-ui', 'default', 'Login UI', '[]', '["authorization_code"]', '["code"]',
         'web', '["direct","browser"]', 1, 1)`
    );
    expect(await byDefault()).toBe('aws_login_origin_unavailable');
    databases.coreDb
      .prepare(
        `INSERT INTO web_origin_registry (id, tenant_id, client_id, origin, handoff_allowed, is_active, created_at, updated_at)
         VALUES ('origin-1', 'default', 'login-ui', ?, 1, 1, 1, 1)`
      )
      .run(LOGIN);
    expect(await byDefault()).toBe('ready');
  });

  it('refuses an active webhook', async () => {
    databases.coreDb.exec(
      `INSERT INTO webhook_configs (id, tenant_id, name, url, events, retry_policy, active, created_at, updated_at)
       VALUES ('wh1', 'default', 'hook', 'https://hook.example.test', '[]', '{}', 1, 'now', 'now')`
    );
    expect(await codeOf(assertAwsFreshTenantReady(input()))).toBe('aws_event_webhooks_unsupported');
  });

  it('names a failure by its code only', async () => {
    const leaking = vi.fn(async () => {
      throw new Error('connect postgres://user:secret@db.example.test failed');
    });
    const code = await codeOf(assertAwsFreshTenantReady(input({ assertStateReady: leaking })));
    expect(code).toBe('aws_runtime_schema_incomplete');
  });
});

describe('cached readiness', () => {
  it('keeps a success and a failure for a short while, a failure never past 5 s', async () => {
    let now = 0;
    const loginFlow = vi.fn(async () => undefined);
    const readiness = createAwsTenantReadiness({ ...input({ loginFlow }), now: () => now });
    await readiness.check();
    await readiness.check();
    expect(loginFlow).toHaveBeenCalledTimes(1);
    now += 5_000;
    loginFlow.mockRejectedValue(new Error('aws_login_client_unavailable'));
    await expect(readiness.check()).rejects.toThrow('aws_login_client_unavailable');
    now += 4_999;
    await expect(readiness.check()).rejects.toThrow('aws_login_client_unavailable');
    expect(loginFlow).toHaveBeenCalledTimes(2);
    now += 1;
    loginFlow.mockResolvedValue(undefined);
    await expect(readiness.check()).resolves.toBeUndefined();
    expect(() => createAwsTenantReadiness({ ...input(), failureTtlMs: 5_001 })).toThrow(
      'tenant_readiness_cache_ttl_invalid'
    );
  });

  it('shares one run between concurrent checks', async () => {
    const loginFlow = vi.fn(async () => undefined);
    const readiness = createAwsTenantReadiness(input({ loginFlow }));
    await Promise.all([readiness.check(), readiness.check(), readiness.check()]);
    expect(loginFlow).toHaveBeenCalledTimes(1);
  });
});
