// The admin side's check of a settings save against what the tenant runtime of the deployment can
// serve: over the canonical settings documents and the Core tenants, on SQLite stand-ins.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdminSettingsSaveCandidate,
  AdminSignInRowChange,
  FencedOutsideWrite,
} from '@authrim/ar-lib-core';
import { isAwsAdminApiRoute } from '@authrim/ar-management/aws-admin-api';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import {
  freshTenantDatabases,
  freshTenantRuntime,
  ISSUER,
  LOGIN,
  READY_SETTINGS,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import {
  addResourceServerMapping,
  allowMappedEmail,
  loadMappingSeeds,
} from '../__tests__/resource-server-mapping';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';
import { createKmsProbe } from '../keys/kms-probe';
import { IDENTITY_MAPPING_READER_SELECT_COLUMNS } from '../tenant/identity-mapping-grant-columns';
import {
  assertAwsFreshTenantReady,
  assertAwsTenantLoginFlowReady,
} from '../tenant/tenant-readiness';
import {
  AWS_SIGN_IN_SETTINGS_CATEGORIES,
  createAwsAdminSettingsSaveGuard,
  createAwsAdminSignInGuards,
  moveAwsSignInSettingsFence,
} from './admin-settings-save-guard';
import {
  AWS_SIGN_IN_CORE_TABLES,
  AWS_SIGN_IN_MAPPING_TABLES,
  SIGN_IN_COLUMNS,
  databaseAfterChanges,
  signInChecksOf,
} from './admin-sign-in-rows';

type Json = Record<string, unknown>;
const METHODS = 'authentication-methods';
const READY = READY_SETTINGS[METHODS];
const UNAVAILABLE = 'aws_admin_settings_guard_unavailable';

let databases: FreshTenantDatabases;
let admin: DatabaseAdapter;
let core: DatabaseAdapter;

beforeEach(async () => {
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  databases = await freshTenantDatabases();
  admin = databases.settingsReader;
  core = databases.coreEndUser;
}, 60_000);

const tenantScope = (id: string) => ({ type: 'tenant', id }) as const;
const platformScope = { type: 'platform' } as const;

async function store(category: string, tenantId: string, data: Json) {
  await new DatabaseSettingsCanonicalStore(admin).replace(category, tenantScope(tenantId), {
    data,
    version: generateVersion(data),
  });
}

function addTenant(id: string, state = 'active') {
  databases.coreDb
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, is_default, lifecycle_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, 1, 1)`
    )
    .run(id, id, `t_${id}`, id, state);
}

function compose(overrides: Partial<Parameters<typeof createAwsAdminSettingsSaveGuard>[0]> = {}) {
  return createAwsAdminSettingsSaveGuard({
    admin,
    core,
    dataPorts: freshTenantRuntime(databases).runtime.env.RUNTIME_DATA_PORTS,
    issuerOrigin: ISSUER,
    loginUiOrigin: LOGIN,
    provisionsAccounts: true,
    ...overrides,
  });
}

/** The code a save is refused with, or null. */
function guard(
  overrides: Partial<Parameters<typeof createAwsAdminSettingsSaveGuard>[0]> = {}
): (...candidates: AdminSettingsSaveCandidate[]) => Promise<string | null> {
  const ask = compose(overrides);
  return async (...candidates) => {
    const answer = await ask(candidates);
    return answer && 'refusal' in answer ? answer.refusal : null;
  };
}

const forTenant = (id: string, category: string, document: Json): AdminSettingsSaveCandidate => ({
  category,
  scope: tenantScope(id),
  document: async () => document,
});
const forPlatform = (category: string, document: Json): AdminSettingsSaveCandidate => ({
  category,
  scope: platformScope,
  document: async () => document,
});

/** Fails every query `matches` names, as an unreachable database does. */
function failing(database: DatabaseAdapter, matches: (sql: string, params: unknown[]) => boolean) {
  return new Proxy(database, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      if (key !== 'query' && key !== 'queryOne') return value.bind(target) as unknown;
      return (sql: string, params: unknown[] = []) =>
        matches(sql, params)
          ? Promise.reject(new Error('connection refused'))
          : (value.call(target, sql, params) as unknown);
    },
  });
}

describe("a tenant's save", () => {
  beforeEach(() => store(METHODS, 'default', READY));

  it.each([
    [
      METHODS,
      { 'authentication-methods.passkey.login_enabled': false },
      'aws_passkey_method_disabled',
    ],
    [
      METHODS,
      { 'authentication-methods.totp.login_enabled': true },
      'aws_login_methods_unsupported',
    ],
    [
      METHODS,
      { 'authentication-methods.human_verification.login_enabled': true },
      'aws_human_verification_unsupported',
    ],
    [
      METHODS,
      { 'authentication-methods.totp.signup_enabled': true },
      'aws_login_methods_unsupported',
    ],
    [
      METHODS,
      { 'authentication-methods.human_verification.signup_enabled': true },
      'aws_human_verification_unsupported',
    ],
    ['feature-flags', { 'feature.flow_runtime.enabled': false }, 'aws_login_flow_feature_disabled'],
    ['login-ui', { 'login-ui.lite_mode': 'always' }, 'aws_login_ui_lite_mode_unsupported'],
    [
      'oauth',
      { 'oauth.refresh_token_absolute_expiry_enabled': false },
      'aws_refresh_token_lifetime_unsupported',
    ],
    ['security', { 'security.par_required': true }, 'aws_par_required_policy_unsupported'],
    ['security', { 'security.fapi_enabled': true }, 'aws_par_required_policy_unsupported'],
    ['tenant', { 'tenant.ui_login_path': '/sign-in' }, 'aws_login_ui_profile_unsupported'],
  ])('is refused with the code of the check it would fail: %s %j', async (category, set, code) => {
    const document = category === METHODS ? { ...READY, ...set } : set;
    expect(await guard()(forTenant('default', category, document))).toBe(code);
  });

  it('goes through when the sign-in still works, whatever else it changes', async () => {
    const ask = guard();
    expect(
      await ask(forTenant('default', 'security', { 'security.pkce_required': true }))
    ).toBeNull();
    expect(await ask(forTenant('default', METHODS, READY))).toBeNull();
  });

  it('allows email codes and registration only where the deployment creates accounts', async () => {
    const email = forTenant('default', METHODS, {
      ...READY,
      'authentication-methods.email_otp.login_enabled': true,
    });
    const register = forTenant('default', 'oauth', { 'oauth.prompt_create_enabled': true });
    expect(await guard()(email)).toBeNull();
    expect(await guard()(register)).toBeNull();
    const without = guard({ provisionsAccounts: false });
    expect(await without(email)).toBe('aws_login_methods_unsupported');
    expect(await without(register)).toBe('aws_registration_unsupported');
  });

  it('allows external providers only where the deployment reaches them', async () => {
    const providers = forTenant('default', METHODS, {
      ...READY,
      'authentication-methods.external_provider_usage': '["google"]',
    });
    expect(await guard()(providers)).toBe('aws_external_providers_unsupported');
    expect(await guard({ reachesExternalProviders: true })(providers)).toBeNull();
  });

  it('judges documents saved together as they would be together', async () => {
    const ask = guard();
    const session = forTenant('default', 'session', { 'session.default_ttl': 43_200_000 });
    expect(await ask(session, forTenant('default', 'oauth', {}))).toBeNull();
    expect(
      await ask(session, forTenant('default', 'security', { 'security.par_required': true }))
    ).toBe('aws_par_required_policy_unsupported');
  });

  it('never stands in the way of a tenant that already fails', async () => {
    await store('security', 'default', { 'security.par_required': true });
    const ask = guard();
    // Another failure, the same one, and the repair.
    expect(
      await ask(forTenant('default', 'login-ui', { 'login-ui.lite_mode': 'always' }))
    ).toBeNull();
    expect(
      await ask(forTenant('default', 'security', { 'security.par_required': true, other: 1 }))
    ).toBeNull();
    expect(await ask(forTenant('default', 'security', {}))).toBeNull();
    // A tenant with no sign-in methods saved yet has never been served.
    addTenant('fresh');
    expect(await ask(forTenant('fresh', 'security', { 'security.par_required': true }))).toBeNull();
  });

  it('judges the UI base URL against the origin the tenant is served at', async () => {
    addTenant('acme');
    await store(METHODS, 'acme', READY);
    const base = (id: string, value: string) =>
      forTenant(id, 'tenant', { 'tenant.ui_base_url': value });
    expect(await guard()(base('acme', ISSUER.replace('https://', 'https://acme.')))).toBeNull();
    expect(await guard()(base('default', LOGIN))).toBeNull();
    // Allowed as a UI, but not where the login UI is.
    expect(await guard()(base('default', ISSUER))).toBe('aws_login_ui_profile_unsupported');
    // Not a UI the tenant may have: the runtime ignores it, so the sign-in goes on.
    expect(await guard()(base('default', 'https://elsewhere.example.net'))).toBeNull();
  });

  it('refuses when the settings cannot be read, and not when only the stored one is invalid', async () => {
    const change = forTenant('default', 'security', { 'security.pkce_required': true });
    for (const category of ['login-ui', 'feature-flags', METHODS])
      expect(
        await guard({ admin: failing(admin, (_sql, params) => params.includes(category)) })(change),
        category
      ).toBe(UNAVAILABLE);
    await store('security', 'default', { 'security.pkce_required': false });
    databases.adminDb.exec(
      "UPDATE settings_documents SET document_json = '{\"changed\":1}' WHERE category_or_key = 'security'"
    );
    expect(await guard()(change)).toBeNull();
    expect(
      await guard()(forTenant('default', 'login-ui', { 'login-ui.brand_name': 'Example' }))
    ).toBeNull();
  });

  it('asks nothing about a category no check reads, or a client', async () => {
    const silent = failing(admin, () => true);
    const ask = guard({ admin: silent, core: failing(core, () => true) });
    expect(await ask(forTenant('default', 'session', { 'session.default_ttl': 1 }))).toBeNull();
    expect(await ask(forPlatform('machine-access', {}))).toBeNull();
    expect(
      await ask({
        category: 'security',
        scope: { type: 'client', tenantId: 'default', id: 'app-1' },
        document: async () => ({ 'security.par_required': true }),
      })
    ).toBeNull();
  });
});

describe('a platform save', () => {
  const parRequired = forPlatform('security', { 'security.par_required': true });

  it('is refused for any tenant served, on a later page too', async () => {
    // Every tenant but one holds its own value over the platform's.
    const keeps = { 'security.par_required': false, 'security.fapi_enabled': false };
    await store(METHODS, 'default', READY);
    await store('security', 'default', keeps);
    for (let index = 0; index < 120; index += 1) addTenant(`t${String(index).padStart(3, '0')}`);
    addTenant('zeta');
    await store(METHODS, 'zeta', READY);
    await store('security', 'zeta', keeps);
    expect(await guard()(parRequired)).toBeNull();
    await store('security', 'zeta', {});
    expect(await guard()(parRequired)).toBe('aws_par_required_policy_unsupported');
    // Not served: nothing to stop.
    databases.coreDb.exec("UPDATE tenants SET lifecycle_state = 'suspended' WHERE id = 'zeta'");
    expect(await guard()(parRequired)).toBeNull();
  }, 60_000);

  it.each([
    ['active', true],
    ['provisioning', true],
    ['suspended', false],
    ['frozen', false],
    ['migration_read_only', false],
    ['restore_pending', false],
    ['restore_validating', false],
    ['deleting', false],
    ['deleted', false],
  ])('is judged for a tenant that is %s: %s', async (state, judged) => {
    await store(METHODS, 'default', READY);
    await store('security', 'default', { 'security.par_required': false });
    addTenant('acme', state);
    await store(METHODS, 'acme', READY);
    expect(await guard()(parRequired)).toBe(judged ? 'aws_par_required_policy_unsupported' : null);
  });

  it('goes through while a tenant being created has no settings, or no sign-in methods, yet', async () => {
    await store(METHODS, 'default', READY);
    await store('security', 'default', { 'security.par_required': false });
    addTenant('acme', 'provisioning');
    const mapping = forPlatform('identity-mapping', {});
    for (const save of [parRequired, mapping]) expect(await guard()(save)).toBeNull();
    // As the first of its settings are written, before what the sign-in needs.
    await store('tenant', 'acme', {});
    await store('login-ui', 'acme', { 'login-ui.brand_name': 'acme' });
    await store(METHODS, 'acme', {});
    for (const save of [parRequired, mapping]) expect(await guard()(save)).toBeNull();
    await store(METHODS, 'acme', READY);
    expect(await guard()(parRequired)).toBe('aws_par_required_policy_unsupported');
    expect(await guard()(mapping)).toBeNull();
  });

  it("is refused for the tenant 'default', and allowed while that already fails", async () => {
    await store(METHODS, 'default', READY);
    expect(await guard()(parRequired)).toBe('aws_par_required_policy_unsupported');
    await store('login-ui', 'default', { 'login-ui.lite_mode': 'always' });
    expect(await guard()(parRequired)).toBeNull();
  });

  it("is refused when locking the Default methods would set the tenant's own aside", async () => {
    await store(METHODS, 'default', READY);
    const lock = forPlatform('profiles', { 'profiles.method.default_locked': true });
    const totp = forPlatform(METHODS, { 'authentication-methods.totp.login_enabled': true });
    // The tenant's own value goes before the platform's until the Default is locked.
    expect(await guard()(totp)).toBeNull();
    expect(await guard()(lock)).toBeNull();
    expect(await guard()(lock, totp)).toBe('aws_login_methods_unsupported');
  });

  it('is refused when the tenants cannot all be read', async () => {
    const keeps = { 'security.par_required': false };
    await store(METHODS, 'default', READY);
    await store('security', 'default', keeps);
    for (let index = 0; index < 100; index += 1) addTenant(`t${String(index).padStart(3, '0')}`);
    const laterPage = failing(
      core,
      (sql, params) => sql.includes('FROM tenants') && params[0] !== ''
    );
    expect(await guard()(parRequired)).toBeNull();
    expect(await guard({ core: laterPage })(parRequired)).toBe(UNAVAILABLE);
  }, 60_000);
});

describe('the fence of a judged save', () => {
  const lock = forPlatform('profiles', { 'profiles.method.default_locked': true });
  const totp = forPlatform(METHODS, { 'authentication-methods.totp.login_enabled': true });
  const fences = () =>
    databases.adminDb
      .prepare(
        "SELECT scope_id, state_key, epoch_or_version FROM admin_coordination_state WHERE state_key LIKE 'settings_fence:%'"
      )
      .all();

  beforeEach(() => store(METHODS, 'default', READY));

  it('is one for tenant and platform saves, so only one of two overlapping saves commits', async () => {
    const ask = compose();
    const answers = [
      await ask([lock]),
      await ask([totp]),
      await ask([forTenant('default', 'security', { 'security.pkce_required': true })]),
    ];
    const statements = answers.map((answer) => {
      if (!answer || !('commitWith' in answer)) throw new Error('expected a fence');
      return [...answer.commitWith.statements];
    });
    expect(statements[0]).toMatchObject([{ expectedRowsAffected: 1 }]);
    expect(statements[1]).toEqual(statements[0]);
    expect(statements[2]).toEqual(statements[0]);
    const row = { scope_id: '__platform__', state_key: 'settings_fence:sign_in_settings' };
    expect(fences()).toEqual([{ ...row, epoch_or_version: 0 }]);
    await admin.batch(statements[0]);
    await expect(admin.batch(statements[1])).rejects.toThrow();
    expect(fences()).toEqual([{ ...row, epoch_or_version: 1 }]);
  });

  it('is moved by the creation of a tenant, so a save judged without it does not commit', async () => {
    await moveAwsSignInSettingsFence(admin);
    expect(fences()).toMatchObject([{ epoch_or_version: 1 }]);
    const answer = await compose()([lock]);
    if (!answer || !('commitWith' in answer)) throw new Error('expected a fence');
    await moveAwsSignInSettingsFence(admin);
    await expect(admin.batch([...answer.commitWith.statements])).rejects.toThrow();
    expect(fences()).toMatchObject([
      { state_key: 'settings_fence:sign_in_settings', epoch_or_version: 2 },
    ]);
  });

  it('is read before the documents the judgement rests on', async () => {
    const reads: string[] = [];
    const recorded = failing(admin, (sql) => {
      reads.push(sql.includes('admin_coordination_state') ? 'fence' : 'settings');
      return false;
    });
    await compose({ admin: recorded })([
      {
        ...lock,
        document: async () => {
          reads.push('candidate');
          return {};
        },
      },
    ]);
    expect(reads.lastIndexOf('fence')).toBeLessThan(reads.indexOf('candidate'));
    expect(reads.indexOf('candidate')).toBeLessThan(reads.indexOf('settings'));
  });

  it('is not touched by a dry run, or by a save that is not judged', async () => {
    const ask = compose();
    const par = forPlatform('security', { 'security.par_required': true });
    expect(await ask([lock], { dryRun: true })).toBeNull();
    expect(await ask([par], { dryRun: true })).toEqual({
      refusal: 'aws_par_required_policy_unsupported',
    });
    expect(await ask([forPlatform('environment-banner', {})])).toBeNull();
    expect(await ask([forTenant('default', 'session', {})])).toBeNull();
    expect(fences()).toEqual([]);
  });

  it('refuses when it cannot be read, and passes on why a save cannot be decided', async () => {
    const unreadable = failing(admin, (sql) => sql.includes('admin_coordination_state'));
    expect(await compose({ admin: unreadable })([lock])).toEqual({ refusal: UNAVAILABLE });
    const stale = { ...lock, document: () => Promise.reject(new Error('stale')) };
    await expect(compose()([stale])).rejects.toThrow('stale');
  });
});

describe('a save that changes what the identity mapping check reads', () => {
  const MAPPING = 'aws_tenant_identity_mapping_dependency_unavailable';
  const extended = { 'tokens.introspection_extended_claims': true };
  const tokens = (id = 'default') => forTenant(id, 'tokens', extended);

  function addClient(clientId: string, tenantId = 'default') {
    databases.coreDb
      .prepare(
        `INSERT INTO oauth_clients (client_id, tenant_id, client_name, redirect_uris, grant_types,
           response_types, application_type, allowed_channels, created_at, updated_at)
         VALUES (?, ?, ?, '[]', '["authorization_code"]', '["code"]', 'web', '["browser"]', 1, 1)`
      )
      .run(clientId, tenantId, clientId);
  }
  const own = { id: 'own', clientId: 'rs-1', tenantId: 'default' };

  beforeEach(async () => {
    await store(METHODS, 'default', READY);
    addClient('rs-1');
    await addResourceServerMapping(admin, own);
  });

  it('is refused where the claims of an app could not be released', async () => {
    expect(await guard()(tokens())).toBeNull();
    await allowMappedEmail(admin, own, false);
    expect(await guard()(tokens())).toBe(MAPPING);
    expect(await guard()(forTenant('default', 'tokens', {}))).toBeNull();
  });

  it('never stands in the way of a tenant that already fails', async () => {
    await allowMappedEmail(admin, own, false);
    await store('tokens', 'default', extended);
    const ask = guard();
    expect(await ask(tokens())).toBeNull();
    expect(await ask(forTenant('default', 'tokens', {}))).toBeNull();
    // Nor when another check would fail next.
    expect(
      await ask(forTenant('default', 'security', { 'security.par_required': true }))
    ).toBeNull();
  });

  it('is judged for every tenant served when it is the platform’s', async () => {
    addTenant('acme');
    await store(METHODS, 'acme', READY);
    // The default mapping of every app that chooses none: one that does not exist.
    const key = 'identity_mapping.oidc_default_set_id';
    const save = forPlatform('identity-mapping', { [key]: 'set-missing' });
    await store('identity-mapping', 'default', { [key]: 'none' });
    expect(await guard()(save)).toBe(MAPPING);
    // The tenant's own value goes before the platform's.
    await store('identity-mapping', 'acme', { [key]: 'none' });
    expect(await guard()(save)).toBeNull();
    // Extended claims are each tenant's own setting: the platform's document cannot turn them on.
    await allowMappedEmail(admin, own, false);
    expect(await guard()(forPlatform('tokens', extended))).toBeNull();
  });

  it('is refused when what the check reads cannot be read', async () => {
    const change = forTenant('default', 'tokens', extended);
    for (const overrides of [
      { core: failing(core, (sql) => sql.includes('FROM oauth_clients')) },
      { admin: failing(admin, (sql) => sql.includes('mapping_profiles')) },
      { admin: failing(admin, (_sql, params) => params.includes('identity-mapping')) },
    ])
      expect(await guard(overrides)(change)).toBe(UNAVAILABLE);
  });

  it('asks nothing of the apps for a save that changes none of it', async () => {
    const silent = failing(core, (sql) => sql.includes('FROM oauth_clients'));
    expect(
      await guard({ core: silent })(
        forTenant('default', 'security', { 'security.pkce_required': true })
      )
    ).toBeNull();
  });

  it('looks an imported salt up in the key state of the tenant', async () => {
    const seeds = await loadMappingSeeds();
    seeds.seedMapping(databases.adminDb, { owner: 'default', id: 'salted' });
    seeds.seedDestinationProfile(databases.adminDb, { owner: 'default', id: 'profile-salted' });
    const change = forTenant('default', 'identity-mapping', {
      'identity_mapping.oidc_default_set_id': 'set-salted',
    });
    expect(await guard()(change)).toBeNull();
    // The mapping makes an identifier with a salt brought from another identity provider.
    const version = databases.adminDb.prepare(
      "SELECT authoring_graph_json FROM field_mapping_versions WHERE id = 'ver-salted'"
    );
    const { authoring_graph_json: stored } = version.get() as { authoring_graph_json: string };
    const graph = JSON.parse(stored) as { rules: Array<{ steps: Json[] }> };
    Object.assign(graph.rules[0].steps[0], {
      operation: 'persistent_identifier',
      parameters_json:
        '{"input":"account","format":"plain","algorithm":"authrim_sha256","salt":"imported"}',
      inputs: [],
    });
    databases.adminDb
      .prepare("UPDATE field_mapping_versions SET authoring_graph_json = ? WHERE id = 'ver-salted'")
      .run(JSON.stringify(graph));
    // Without the deployment's data keys the key state cannot be opened, so nothing can be told.
    expect(await guard()(change)).toBe(UNAVAILABLE);
    await databases.sealKeys();
    const keys = () =>
      createAwsKeyRuntimePorts({
        store: createKeyStateStore(databases.coreEndUser),
        dataKeys: databases.kms.port,
        cacheTtlMs: 0,
      });
    expect(await guard({ keys: keys() })(change)).toBe(MAPPING);
    databases.kms.state.failure = new Error('kms unreachable');
    expect(await guard({ keys: keys() })(change)).toBe(UNAVAILABLE);
  });
});

/** What `default` signs in with besides its settings. */
async function prepareSignIn() {
  await databases.prepare();
  databases.publishPasskeyOnlyLoginFlow();
  databases.coreDb.exec(
    `INSERT INTO oauth_clients (client_id, tenant_id, client_name, redirect_uris, grant_types,
       response_types, application_type, allowed_channels, created_at, updated_at)
     VALUES ('login-ui', 'default', 'Login UI', '[]', '["authorization_code"]', '["code"]',
       'web', '["direct","browser"]', 1, 1);
     INSERT INTO web_origin_registry (id, tenant_id, client_id, origin, handoff_allowed,
       is_active, created_at, updated_at)
     VALUES ('origin-1', 'default', 'login-ui', '${LOGIN}', 1, 1, 1, 1)`
  );
}

describe('a change of the rows a tenant signs in with', () => {
  beforeEach(prepareSignIn);

  const tenant_id = 'default';
  const loginUi = { tenant_id, client_id: 'login-ui' };
  const assignment = { tenant_id, target_type: 'tenant', target_id: null, flow_kind: 'login' };
  const without: AdminSignInRowChange = {
    table: 'flow_assignments',
    where: assignment,
    delete: true,
  };
  const decided = vi.fn(async (_write: FencedOutsideWrite) => true);
  const ask = (
    changes: AdminSignInRowChange[],
    overrides: Partial<Parameters<typeof createAwsAdminSignInGuards>[0]> = {}
  ) =>
    createAwsAdminSignInGuards({
      admin,
      core,
      dataPorts: freshTenantRuntime(databases).runtime.env.RUNTIME_DATA_PORTS,
      issuerOrigin: ISSUER,
      loginUiOrigin: LOGIN,
      provisionsAccounts: true,
      ...overrides,
    }).change({ tenantId: tenant_id, changes, writeDecided: decided });
  const goesThrough = { commitWith: expect.anything() as unknown };

  it.each<[string, AdminSignInRowChange]>([
    ['aws_login_flow_assignment_missing', without],
    [
      'aws_login_flow_assignment_missing',
      { table: 'flows', where: { tenant_id }, set: { status: 'disabled' } },
    ],
    [
      'aws_login_flow_assignment_missing',
      { table: 'flows', where: { tenant_id }, set: { deleted_at: 1 } },
    ],
    [
      'aws_login_flow_version_missing',
      { table: 'flows', where: { tenant_id }, set: { published_version_id: 'no-such-version' } },
    ],
    [
      'aws_login_flow_profile_unsupported',
      { table: 'screens', where: { tenant_id }, set: { is_active: 0 } },
    ],
    [
      'aws_login_flow_profile_unsupported',
      { table: 'screens', where: { tenant_id }, delete: true },
    ],
    ['aws_login_client_unavailable', { table: 'oauth_clients', where: loginUi, delete: true }],
    [
      'aws_login_client_unavailable',
      { table: 'oauth_clients', where: loginUi, set: { client_secret_hash: 'hash' } },
    ],
    [
      'aws_login_client_channel_unavailable',
      { table: 'oauth_clients', where: loginUi, set: { allowed_channels: null } },
    ],
    [
      'aws_login_origin_unavailable',
      { table: 'web_origin_registry', where: loginUi, delete: true },
    ],
  ])('is refused with the code of the check it would fail: %s', async (refusal, change) => {
    expect(await ask([change])).toEqual({ refusal });
    // Judged by the rows alone: none was touched, and a tenant that already fails is let be.
    expect(
      await ask([{ table: 'flows', where: { tenant_id }, set: { status: 'published' } }])
    ).toEqual(goesThrough);
    databases.coreDb.exec("UPDATE web_origin_registry SET is_active = 0 WHERE id = 'origin-1'");
    expect(await ask([change])).toEqual(goesThrough);
  });

  it('is judged with every change made, in their order', async () => {
    const { flow_id } = databases.coreDb
      .prepare("SELECT flow_id FROM flow_assignments WHERE tenant_id = 'default' AND enabled = 1")
      .get() as { flow_id: string };
    const row = { ...assignment, flow_id, enabled: 1 };
    const again: AdminSignInRowChange = { table: 'flow_assignments', insert: row };
    expect(await ask([without, again])).toEqual(goesThrough);
    expect(await ask([again, without])).toEqual({ refusal: 'aws_login_flow_assignment_missing' });
    expect(
      await ask([without, { table: 'flow_assignments', insert: { ...row, enabled: 0 } }])
    ).toEqual({ refusal: 'aws_login_flow_assignment_missing' });
  });

  it('takes no part where no check reads what it writes', async () => {
    const silent = failing(admin, () => true);
    const other = { tenant_id, client_id: 'another-app' };
    const harmless: AdminSignInRowChange[] = [
      {
        table: 'flow_assignments',
        where: { ...assignment, target_type: 'oidc_client' },
        delete: true,
      },
      { table: 'flows', insert: { tenant_id, id: 'draft', status: 'draft' } },
      { table: 'flows', where: { tenant_id, id: 'flow' }, set: { display_name: 'Renamed' } },
      { table: 'oauth_clients', where: other, set: { enabled: 0, client_secret_hash: 'hash' } },
      { table: 'web_origin_registry', where: other, delete: true },
      {
        table: 'screens',
        where: { tenant_id, screen_key: 'spare' },
        set: { is_active: 0, fields_json: '[]' },
      },
      { table: 'screens', insert: { tenant_id, id: 'new', screen_key: 'spare', is_active: 1 } },
    ];
    for (const change of harmless)
      expect(await ask([change], { admin: silent, core: silent })).toBeNull();
  });

  it('commits with the fence, not judged, where it can only bring a sign-in back', async () => {
    // Nothing but the fence is read: neither a setting nor a Core row.
    const fenceOnly = {
      admin: failing(admin, (sql) => !sql.includes('admin_coordination_state')),
      core: failing(core, () => true),
    };
    const other = { tenant_id, client_id: 'another-app' };
    const login = { tenant_id, id: 'screen', screen_key: 'login' };
    const repairs: AdminSignInRowChange[] = [
      { table: 'oauth_clients', where: other, delete: true },
      { table: 'oauth_clients', insert: { ...other, identity_mapping: null } },
      { table: 'screens', where: login, set: { fields_json: '[]' } },
      { table: 'screens', insert: { ...login, is_active: 1 } },
      { table: 'screens', insert: { ...login, screen_key: 'login_template', is_active: 1 } },
      { table: 'flows', insert: { tenant_id, id: 'own', status: 'published' } },
    ];
    decided.mockClear();
    for (const change of repairs) expect(await ask([change], fenceOnly)).toEqual(goesThrough);
    const answer = await ask(repairs.slice(0, 1), fenceOnly);
    if (!answer || !('commitWith' in answer)) throw new Error('takes no part');
    const write = { intentId: 'intent-2', tenantId: tenant_id, requestedAt: 5 };
    await admin.batch([...answer.commitWith.statementsNaming(write)]);
    decided.mockResolvedValueOnce(false);
    expect(await ask(repairs.slice(0, 1), fenceOnly)).toEqual({ conflict: true });
  });

  it('is refused when it cannot be judged', async () => {
    const refusal = 'aws_admin_change_guard_unavailable';
    for (const overrides of [
      { admin: failing(admin, () => true) },
      { admin: failing(admin, (sql) => sql.includes('settings_documents')) },
      { core: failing(core, (sql) => sql.includes('flow_assignments')) },
      { core: failing(core, (sql) => sql.includes('web_origin_registry')) },
    ])
      expect(await ask([without], overrides)).toEqual({ refusal });
    // A row that does not say all a check reads is no answer either.
    const partial = { ...assignment, flow_id: 'flow' };
    expect(await ask([{ table: 'flow_assignments', insert: partial }])).toEqual({ refusal });
  });

  it('waits for the change the fence names, as a settings save does', async () => {
    const answer = await ask([
      without,
      { table: 'flow_assignments', insert: { ...assignment, flow_id: 'x', enabled: 0 } },
    ]);
    expect(answer).toEqual({ refusal: 'aws_login_flow_assignment_missing' });
    const passing = await ask([
      { table: 'flows', where: { tenant_id }, set: { deleted_at: null } },
    ]);
    if (!passing || !('commitWith' in passing)) throw new Error('not judged');
    const write = { intentId: 'intent-1', tenantId: tenant_id, requestedAt: 5 };
    await admin.batch([...passing.commitWith.statementsNaming(write)]);

    decided.mockClear().mockResolvedValue(false);
    expect(await ask([without])).toEqual({ conflict: true });
    expect(decided).toHaveBeenCalledWith(write, core);
    const save = forTenant('default', 'security', { 'security.pkce_required': true });
    expect(await compose()([save], { writeDecided: decided })).toEqual({ conflict: true });
    // A dry run commits nothing, so it waits for nothing.
    expect(await compose()([save], { writeDecided: decided, dryRun: true })).toBeNull();
    decided.mockResolvedValue(true);
    expect(await ask([without])).toEqual({ refusal: 'aws_login_flow_assignment_missing' });
  });
});

describe('a change of the mapping a tenant signs in with', () => {
  const MAPPING = 'aws_tenant_identity_mapping_dependency_unavailable';
  const DEFAULT_SET = 'identity_mapping.oidc_default_set_id';
  const goesThrough = { commitWith: expect.anything() as unknown };
  const ask = (
    tenantId: string,
    changes: AdminSignInRowChange[],
    overrides: Partial<Parameters<typeof createAwsAdminSignInGuards>[0]> = {}
  ) =>
    createAwsAdminSignInGuards({
      admin,
      core,
      dataPorts: freshTenantRuntime(databases).runtime.env.RUNTIME_DATA_PORTS,
      issuerOrigin: ISSUER,
      loginUiOrigin: LOGIN,
      provisionsAccounts: true,
      ...overrides,
    }).change({ tenantId, changes, writeDecided: async () => true });
  /** The set of `owner` out of use, as switching it off leaves it. */
  const off = (owner: string, id: string): AdminSignInRowChange => ({
    table: 'field_mapping_sets',
    where: { tenant_id: owner, id: `set-${id}` },
    set: { activations_json: '[]' },
  });
  const version = (owner: string, id: string, set: Record<string, string | null>) =>
    ({
      table: 'field_mapping_versions',
      where: { tenant_id: owner, id: `ver-${id}` },
      set,
    }) satisfies AdminSignInRowChange;

  async function addMapping(owner: string, id: string) {
    const seeds = await loadMappingSeeds();
    seeds.seedMapping(databases.adminDb, { owner, id, ...(owner === 'platform' && { scope: {} }) });
    seeds.seedDestinationProfile(databases.adminDb, { owner, id: `profile-${id}` });
  }

  beforeEach(async () => {
    await prepareSignIn();
    await addMapping('default', 'chosen');
    await addMapping('default', 'spare');
    await store('identity-mapping', 'default', { [DEFAULT_SET]: 'set-chosen' });
  });

  it('is refused where the sign-in reads it, and goes through where it does not', async () => {
    const changes: AdminSignInRowChange[] = [
      off('default', 'chosen'),
      { table: 'field_mapping_sets', where: { tenant_id: 'default' }, delete: true },
      version('default', 'chosen', {
        compiled_snapshots_json: '[]',
        compiled_snapshot_state: 'retired',
      }),
      version('default', 'chosen', { authoring_graph_json: '{}' }),
      {
        table: 'field_mapping_versions',
        where: { tenant_id: 'default', field_mapping_set_id: 'set-chosen' },
        delete: true,
      },
    ];
    for (const change of changes)
      expect(await ask('default', [change]), JSON.stringify(change)).toEqual({ refusal: MAPPING });
    expect(await ask('default', [off('default', 'spare')])).toEqual(goesThrough);
    // Laid over only: the stored rows are what they were.
    expect(await ask('default', [version('default', 'chosen', { version_label: 'v2' })])).toEqual(
      goesThrough
    );
    // A tenant that cannot sign in may be changed in any way.
    databases.coreDb.exec("UPDATE web_origin_registry SET is_active = 0 WHERE id = 'origin-1'");
    for (const change of changes) expect(await ask('default', [change])).toEqual(goesThrough);
  });

  it('is judged for every tenant served when the platform owns it', async () => {
    addTenant('acme');
    await addMapping('platform', 'shared');
    await store('identity-mapping', 'default', { [DEFAULT_SET]: 'set-shared' });
    expect(await ask('platform', [off('platform', 'shared')])).toEqual({ refusal: MAPPING });
    await store('identity-mapping', 'default', { [DEFAULT_SET]: 'none' });
    expect(await ask('platform', [off('platform', 'shared')])).toEqual(goesThrough);
    // Which tenants there are is asked for the platform's alone.
    const unlisted = failing(core, (sql) => sql.includes('FROM tenants'));
    expect(await ask('platform', [off('platform', 'shared')], { core: unlisted })).toEqual({
      refusal: 'aws_admin_change_guard_unavailable',
    });
    expect(await ask('default', [off('default', 'spare')], { core: unlisted })).toEqual(
      goesThrough
    );
  });

  it('is refused when it cannot be judged, and asks nothing where no check reads it', async () => {
    const refusal = 'aws_admin_change_guard_unavailable';
    for (const table of ['field_mapping_sets', 'field_mapping_versions', 'mapping_profiles'])
      expect(
        await ask('default', [off('default', 'spare')], {
          admin: failing(admin, (sql) => sql.includes(table)),
        }),
        table
      ).toEqual({ refusal });
    const silent = failing(admin, () => true);
    const renamed: AdminSignInRowChange = {
      table: 'field_mapping_sets',
      where: { tenant_id: 'default', id: 'set-chosen' },
      set: { display_name: 'Renamed' },
    };
    expect(await ask('default', [renamed], { admin: silent, core: silent })).toBeNull();
  });

  it('names every column the mapping reader has of the tables it changes, and served routes', () => {
    expect(Object.keys(AWS_SIGN_IN_MAPPING_TABLES).sort()).toEqual(
      Object.keys(IDENTITY_MAPPING_READER_SELECT_COLUMNS).sort()
    );
    for (const table of ['field_mapping_sets', 'field_mapping_versions'] as const) {
      expect(Object.keys(SIGN_IN_COLUMNS[table]).sort()).toEqual([
        ...IDENTITY_MAPPING_READER_SELECT_COLUMNS[table],
      ]);
      for (const column of Object.keys(SIGN_IN_COLUMNS[table]))
        expect(
          signInChecksOf({ table, where: { tenant_id: 'default' }, set: { [column]: null } }),
          `${table}.${column}`
        ).toEqual({ takesPart: true, loginFlow: false, mapping: true });
    }
    const served = (route: string) => {
      const [method = '', path = ''] = route.split(' ');
      return isAwsAdminApiRoute(method, path.replace(':id', 'some-id'), 'm6_tenants');
    };
    for (const [table, routes] of Object.entries(AWS_SIGN_IN_MAPPING_TABLES))
      for (const route of routes) expect(served(route), `${table} ${route}`).toBe(true);
    // These would change the others without asking.
    for (const route of [
      'POST /api/admin/identity-mapping/history/:id/restore',
      'PUT /api/admin/identity-mapping/destination-profiles/:id',
      'DELETE /api/admin/identity-mapping/destination-profiles/:id',
      'POST /api/admin/identity-mapping/catalogs',
    ])
      expect(served(route), route).toBe(false);
  });
});

describe('the documents judged', () => {
  /** Records the settings documents read over a connection, whoever reads them. */
  const recordingReads = (database: DatabaseAdapter, read: Set<string>) =>
    failing(database, (sql, params) => {
      if (sql.includes('settings_documents'))
        read.add(params.filter((param) => typeof param === 'string').join(' '));
      return false;
    });
  const named = (scope: string, categories: readonly string[]) =>
    categories.map((category) => `${scope}:${category}`);
  const judgedDocuments = [
    ...named('platform', AWS_SIGN_IN_SETTINGS_CATEGORIES.platform),
    ...named('tenant:default', AWS_SIGN_IN_SETTINGS_CATEGORIES.tenant),
  ].sort();

  it('are every document the whole readiness check of a tenant reads', async () => {
    await prepareSignIn();
    // On, so that the branch only it opens is read too.
    await databases.saveSettings('tokens', { 'tokens.introspection_extended_claims': true });
    await addResourceServerMapping(admin, {
      id: 'login',
      clientId: 'login-ui',
      tenantId: 'default',
    });

    const keys = new Set<string>();
    const rows = new Set<string>();
    const statements: string[] = [];
    const screensRead: unknown[] = [];
    // With no `login` screen, its own or the system's, the tenant is drawn with the template.
    databases.coreDb.exec(
      "DELETE FROM screens WHERE screen_key = 'login_template'; UPDATE screens SET screen_key = 'login_template', is_system = 1 WHERE screen_key = 'login'"
    );
    const recordingTables = (database: DatabaseAdapter) =>
      failing(database, (sql, params) => {
        statements.push(sql);
        if (sql.includes('FROM screens')) screensRead.push(...params.slice(1));
        return false;
      });
    const watched = {
      coreEndUserDb: recordingTables(recordingReads(databases.coreEndUser, rows)),
      settingsReaderDb: recordingReads(databases.settingsReader, rows),
      piiEndUserDb: recordingReads(databases.piiEndUser, rows),
      coreEndUserPublicationDb: recordingReads(databases.coreEndUserPublication, rows),
      lookupEndUserPublicationDb: recordingReads(databases.lookupEndUserPublication, rows),
      identityMappingReaderDb: recordingReads(databases.identityMappingReader, rows),
      identityMappingReviewWriterDb: recordingReads(databases.identityMappingReviewWriter, rows),
    };
    const { runtime, assertGrantsReady, assertStateReady } = freshTenantRuntime(databases, watched);
    const settings = runtime.env.SETTINGS as unknown as {
      get(key: string): Promise<string | null>;
    };
    await assertAwsFreshTenantReady({
      ...watched,
      tenantId: 'default',
      env: {
        ...runtime.env,
        SETTINGS: {
          runtimeCacheTtlMs: 0,
          get: (key: string) => {
            keys.add(key.replace(/^settings:/u, ''));
            return settings.get(key);
          },
        },
      } as never,
      loginUiOrigin: LOGIN,
      // The privileges (which SQLite does not have) and the state schema: no settings there.
      assertGrantsReady,
      assertStateReady,
      kmsProbe: createKmsProbe({
        store: createKeyStateStore(databases.coreEndUser),
        dataKeys: databases.kms.port,
      }),
    });
    expect([...keys].sort()).toEqual(judgedDocuments);
    // Nothing reads a settings document past the settings store.
    expect(rows.size).toBe(keys.size);

    // And the Core tables it reads are the ones whose writers are listed.
    const read = new Set(
      statements.flatMap((sql) =>
        [...sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gu)].map(([, table]) => table)
      )
    );
    expect([...read].sort()).toEqual([...Object.keys(AWS_SIGN_IN_CORE_TABLES)].sort());
    // Every screen it looks for is one whose writes take part.
    expect([...new Set(screensRead)].sort()).toEqual(['login', 'login_template']);
  });

  it('are read by no more columns than a write is told to take part by', async () => {
    await prepareSignIn();
    const { flow_id } = databases.coreDb
      .prepare("SELECT flow_id FROM flow_assignments WHERE tenant_id = 'default' AND enabled = 1")
      .get() as { flow_id: string };
    // What identifies the rows a sign-in of `default` reads.
    const where = {
      flow_assignments: { tenant_id: 'default', target_type: 'tenant', flow_kind: 'login' },
      flows: { tenant_id: 'default', id: flow_id },
      flow_versions: { tenant_id: 'default', flow_id },
      screens: { tenant_id: 'default', screen_key: 'login' },
      oauth_clients: { tenant_id: 'default', client_id: 'login-ui' },
      web_origin_registry: { tenant_id: 'default', client_id: 'login-ui' },
    };
    const tables = Object.keys(where) as Array<keyof typeof where>;
    expect(tables.sort()).toEqual(
      Object.entries(AWS_SIGN_IN_CORE_TABLES)
        .filter(([, routes]) => routes.length > 0)
        .map(([table]) => table)
        .sort()
    );
    // A reader with those columns alone answers the checks: another column is an error there.
    const narrow = databaseAfterChanges(
      core,
      tables.map((table) => ({ table, where: where[table], set: {} }))
    );
    await expect(
      assertAwsTenantLoginFlowReady({
        coreDb: narrow,
        tenantId: 'default',
        loginUiOrigin: LOGIN,
      })
    ).resolves.toBeUndefined();
    await expect(
      narrow.query('SELECT client_id, identity_mapping FROM oauth_clients', [])
    ).resolves.toHaveLength(1);
    await expect(narrow.query('SELECT client_name FROM oauth_clients', [])).rejects.toThrow();
    for (const table of tables)
      for (const column of Object.keys(SIGN_IN_COLUMNS[table]))
        expect(
          signInChecksOf({ table, where: where[table], set: { [column]: null } }).takesPart,
          `${table}.${column}`
        ).toBe(true);
  });

  it('are changed in the Core database only by routes that are served and take part', () => {
    const served = (route: string) => {
      const [method = '', path = ''] = route.split(' ');
      return isAwsAdminApiRoute(method, path.replace(':id', 'some-id'), 'm6_tenants');
    };
    for (const route of Object.values(AWS_SIGN_IN_CORE_TABLES).flat())
      expect(served(route), route).toBe(true);
    // Nothing changes the webhooks, and these would change the others without asking.
    for (const route of [
      'POST /api/admin/webhooks',
      'PUT /api/admin/webhooks/:id',
      'PATCH /api/admin/webhooks/:id',
      'DELETE /api/admin/webhooks/:id',
      'DELETE /api/admin/flows/:id',
      'DELETE /api/admin/flow-assignments/:id',
      'POST /api/admin/flows/import',
      'POST /api/admin/clients/bulk',
      'DELETE /api/admin/clients/bulk',
    ])
      expect(served(route), route).toBe(false);
  });

  it('are the ones the guard itself reads to judge a save', async () => {
    await store(METHODS, 'default', READY);
    const rows = new Set<string>();
    // Refused, so the stored settings are read as well.
    expect(
      await guard({ admin: recordingReads(admin, rows) })(
        forTenant('default', 'tokens', {}),
        forTenant('default', 'security', { 'security.par_required': true })
      )
    ).toBe('aws_par_required_policy_unsupported');
    expect(rows.size).toBe(judgedDocuments.length);
  });
});
