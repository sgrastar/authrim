// The maintenance handler's fixture-less mode (AUTHRIM_AWS_DEPLOYMENT_KIND=fresh_environment): the
// configuration switch and its refusals, the action matrix, and the contract with the serving side:
// the runtime secret the fresh `initialize` writes is fed, unchanged, to the REAL fresh-environment
// loader (loadAwsFreshEnvironmentDeployment) with its secret checks. Only the AWS SDK, the CA file,
// the SQL helpers and the admin-setup SQL are stand-ins.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTombstoneHmacKeyring } from '@authrim/ar-lib-core/services/tombstone-hmac-keyring';
import { canonicalRestoreJson } from '../import/restore-evidence';
import {
  AWS_FRESH_ENVIRONMENT_KIND,
  parseAwsSamlDeploymentSecrets,
} from '../startup/deployment-config';

const h = vi.hoisted(() => {
  class ResourceNotFoundException extends Error {
    constructor() {
      super('secret not found');
      this.name = 'ResourceNotFoundException';
    }
  }
  class GetSecretValueCommand {
    constructor(public input: Record<string, unknown>) {}
  }
  class PutSecretValueCommand {
    constructor(public input: Record<string, unknown>) {}
  }
  const send = vi.fn();
  class SecretsManagerClient {
    send(command: unknown) {
      return send(command) as Promise<unknown>;
    }
  }
  return {
    ResourceNotFoundException,
    GetSecretValueCommand,
    PutSecretValueCommand,
    SecretsManagerClient,
    send,
    readFile: vi.fn(),
    getObject: vi.fn(),
    withLock: vi.fn(),
    inspectTargets: vi.fn(),
    initDatabases: vi.fn(),
    loadMigrations: vi.fn(),
    createSql: vi.fn(),
    assertTls: vi.fn(),
    issueSetup: vi.fn(),
    closeSetup: vi.fn(),
    setupStatus: vi.fn(),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: h.readFile,
}));
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  GetSecretValueCommand: h.GetSecretValueCommand,
  PutSecretValueCommand: h.PutSecretValueCommand,
  ResourceNotFoundException: h.ResourceNotFoundException,
  SecretsManagerClient: h.SecretsManagerClient,
}));
vi.mock('../startup/aws-assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../startup/aws-assets')>()),
  createAwsSdkAssetReader: () => ({ getObject: h.getObject }),
}));
vi.mock('./database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./database')>()),
  withMaintenanceLock: h.withLock,
  inspectMaintenanceTargets: h.inspectTargets,
  initializeMaintenanceDatabases: h.initDatabases,
  loadMaintenanceMigrations: h.loadMigrations,
  createMaintenanceSqlClient: h.createSql,
  assertMaintenanceTls: h.assertTls,
}));
vi.mock('./admin-setup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./admin-setup')>()),
  issueAdminSetup: h.issueSetup,
  closeAdminSetup: h.closeSetup,
  adminSetupStatus: h.setupStatus,
}));

type Handler = typeof import('./db-bootstrap-handler');
let mod: Handler;

const INIT_ID = '01234567-89ab-cdef-0123-456789abcdef';
const HOST = 'db.example.ap-northeast-1.rds.amazonaws.com';
const OWNER = '123456789012';
const REGION = 'ap-northeast-1';
const CA = '/var/task/certs/rds-ca.pem';
const secretArn = (name: string) => `arn:aws:secretsmanager:${REGION}:${OWNER}:secret:${name}`;
const SEED = {
  awsFlowRuntimeHmacSecret: 'f'.repeat(43),
  awsLookupReadKeys: [{ generation: 1, secret: 'l'.repeat(43) }],
  awsAdminIngressVerifySecret: 'v'.repeat(43),
};

function freshEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    AWS_REGION: REGION,
    NODE_EXTRA_CA_CERTS: CA,
    AUTHRIM_AWS_DEPLOYMENT_KIND: 'fresh_environment',
    AUTHRIM_AWS_DB_HOST: HOST,
    AUTHRIM_AWS_DB_PORT: '5432',
    AUTHRIM_AWS_MASTER_SECRET_ARN: secretArn('master'),
    AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN: secretArn('config'),
    AUTHRIM_AWS_JOB_CONFIG_SECRET_VERSION_ID: INIT_ID,
    AUTHRIM_AWS_RUNTIME_SECRET_ARN: secretArn('runtime'),
    AUTHRIM_AWS_INITIALIZATION_ID: INIT_ID,
    AUTHRIM_AWS_DATABASE_PREFIX: 'authrim_dr_runtime',
    AUTHRIM_AWS_ASSETS_BUCKET: 'bucket-example',
    AUTHRIM_AWS_BUCKET_OWNER: OWNER,
    AUTHRIM_AWS_ASSET_PREFIX: 'fresh/1/',
    AUTHRIM_AWS_ADMIN_DATABASE: 'enabled',
    AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'setup',
    ...overrides,
  } as Record<string, string | undefined>;
}

const state: { seed: unknown; runtime?: string } = { seed: SEED };

/** The runtime secret's keys of the tenant runtime's seven roles (generated with the Lookup database). */
const TENANT_ROLE_KEYS = [
  'tenantCoreEndUserDatabaseUrl',
  'adminSettingsReaderDatabaseUrl',
  'tenantPiiEndUserDatabaseUrl',
  'tenantCoreEndUserPublicationDatabaseUrl',
  'tenantLookupEndUserPublicationDatabaseUrl',
  'adminIdentityMappingReaderDatabaseUrl',
  'adminIdentityMappingReviewWriterDatabaseUrl',
] as const;
const TENANT_ROLE_NAMES = [
  'authrim_dr_runtime_core_end_user',
  'authrim_dr_runtime_admin_settings_reader',
  'authrim_dr_runtime_pii_end_user',
  'authrim_dr_runtime_core_end_user_route',
  'authrim_dr_runtime_lookup_end_user_route',
  'authrim_dr_runtime_admin_mapping_reader',
  'authrim_dr_runtime_admin_mapping_review',
];
/** A stored secret without the tenant runtime's roles (as one written before they existed). */
function withoutTenantRoles(secret: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(secret).filter(([key]) => !(TENANT_ROLE_KEYS as readonly string[]).includes(key))
  );
}
/** The tenant runtime's roles come with the Lookup database, which comes with the audit store. */
const WITH_LOOKUP = { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled' };

beforeEach(async () => {
  vi.resetModules();
  for (const fn of Object.values(h)) if (vi.isMockFunction(fn)) fn.mockReset();
  state.seed = SEED;
  state.runtime = undefined;
  h.readFile.mockImplementation(async (path: string) => {
    if (path === CA) return '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    throw new Error('ENOENT');
  });
  h.getObject.mockRejectedValue(new Error('no asset is read in a fresh environment'));
  h.withLock.mockImplementation(
    async (_url: string, _id: string, run: (admin: unknown) => Promise<unknown>) =>
      run({ tag: 'master' })
  );
  h.inspectTargets.mockResolvedValue({ databases: [], roles: [] });
  h.initDatabases.mockResolvedValue([]);
  h.loadMigrations.mockImplementation(async (family: string) => ({ digest: family }));
  h.createSql.mockReturnValue({ connect: vi.fn(), end: vi.fn(), query: vi.fn() });
  h.assertTls.mockResolvedValue(undefined);
  h.issueSetup.mockResolvedValue({ status: 'admin-setup-issued', token: 'T'.repeat(43) });
  h.closeSetup.mockResolvedValue({ status: 'admin-setup-closed' });
  h.setupStatus.mockResolvedValue({
    status: 'admin-setup-status',
    enrolled: false,
    pendingToken: false,
    pendingExpiresAt: null,
  });
  h.send.mockImplementation(async (command: { input: Record<string, string> }) => {
    const input = command.input;
    if (command instanceof h.PutSecretValueCommand) {
      state.runtime = input.SecretString;
      return { ARN: input.SecretId, VersionId: input.ClientRequestToken };
    }
    if (input.SecretId === secretArn('master'))
      return {
        ARN: input.SecretId,
        SecretString: JSON.stringify({ username: 'master', password: 'm'.repeat(24) }),
      };
    if (input.SecretId === secretArn('config'))
      return {
        ARN: input.SecretId,
        VersionId: input.VersionId,
        SecretString: JSON.stringify(state.seed),
      };
    if (input.SecretId === secretArn('runtime')) {
      if (!input.VersionId)
        return {
          ARN: input.SecretId,
          VersionId: 'current',
          SecretString: '{"formatVersion":1,"uninitialized":true}',
        };
      if (state.runtime === undefined) throw new h.ResourceNotFoundException();
      return { ARN: input.SecretId, VersionId: input.VersionId, SecretString: state.runtime };
    }
    throw new Error('unexpected secret');
  });
  mod = await import('./db-bootstrap-handler');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function run(event: unknown, env = freshEnv()) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return mod.handler(event);
}

describe('fresh environment configuration', () => {
  it('uses the serving side’s kind value', () => {
    expect(mod.MAINTENANCE_FRESH_ENVIRONMENT_KIND).toBe(AWS_FRESH_ENVIRONMENT_KIND);
  });

  it('parses the switch with no fixture and the Admin database family', () => {
    const config = mod.parseMaintenanceConfiguration(freshEnv());
    expect(config).toMatchObject({
      freshEnvironment: true,
      adminDatabase: true,
      adminDatabaseProfile: 'setup',
    });
    for (const key of ['fixtureKey', 'fixtureVersionId', 'fixtureSha256', 'browserSpSecretArn'])
      expect(config).not.toHaveProperty(key);
  });

  it.each([
    ['a fixture key', { AUTHRIM_AWS_FIXTURE_KEY: 'fresh/1/fixture.json' }],
    ['a fixture version', { AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1' }],
    ['a fixture hash', { AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64) }],
    ['an empty fixture key', { AUTHRIM_AWS_FIXTURE_KEY: '' }],
    ['a browser SP secret', { AUTHRIM_AWS_BROWSER_SP_SECRET_ARN: secretArn('sp') }],
    ['no Admin database', { AUTHRIM_AWS_ADMIN_DATABASE: undefined }],
    ['an empty Admin database switch', { AUTHRIM_AWS_ADMIN_DATABASE: '' }],
    ['an unknown kind', { AUTHRIM_AWS_DEPLOYMENT_KIND: 'restored_tenant' }],
    ['an empty kind', { AUTHRIM_AWS_DEPLOYMENT_KIND: '' }],
  ])('refuses %s', (_label, overrides) => {
    const env = freshEnv(overrides);
    for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete env[key];
    expect(() => mod.parseMaintenanceConfiguration(env)).toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });

  it('keeps the restored kind requiring its fixture', () => {
    const env = freshEnv({ AUTHRIM_AWS_DEPLOYMENT_KIND: undefined });
    delete env.AUTHRIM_AWS_DEPLOYMENT_KIND;
    expect(() => mod.parseMaintenanceConfiguration(env)).toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });
});

describe('fresh environment actions', () => {
  it.each([
    { action: 'restore' },
    { action: 'inspect-restore' },
    { action: 'verify', evidence: {} },
    { action: 'authenticate', evidence: {} },
    { action: 'prepare-browser-sp', evidence: {} },
  ])('refuses $action with a named error before any secret access', async (event) => {
    await expect(run(event)).rejects.toThrow(
      /^aws_database_maintenance_failed:fresh_environment_action_refused$/u
    );
    expect(h.send).not.toHaveBeenCalled();
    expect(h.readFile).not.toHaveBeenCalled();
  });

  it('initializes the four families for the platform tenant without reading any asset', async () => {
    const result = await run({ action: 'initialize' });
    expect(result).toMatchObject({ status: 'initialized', initializationId: INIT_ID });
    expect(h.getObject).not.toHaveBeenCalled();
    expect(h.inspectTargets).toHaveBeenCalledWith({ tag: 'master' }, [
      'authrim_dr_runtime_core',
      'authrim_dr_runtime_pii',
      'authrim_dr_runtime_state',
      'authrim_dr_runtime_admin',
      'authrim_dr_runtime_admin_runtime',
      'authrim_dr_runtime_core_reader',
      'authrim_dr_runtime_pii_reader',
    ]);
    const initialized = h.initDatabases.mock.calls[0][0] as {
      adminRuntime?: { profile: string };
      adminReaders?: Record<string, unknown>;
    };
    expect(initialized.adminRuntime?.profile).toBe('setup');
    expect(Object.keys(initialized.adminReaders ?? {}).sort()).toEqual(['core', 'pii']);
    const stored = JSON.parse(state.runtime ?? '{}') as Record<string, unknown>;
    expect(stored.tenantId).toBe('default');
    expect(stored.flowHmacSecret).toBe(SEED.awsFlowRuntimeHmacSecret);
    expect(stored.lookupReadKeys).toEqual(SEED.awsLookupReadKeys);
    // Copied from the operator's input secret: the console stack gets the same value.
    expect(stored.adminIngressVerifySecret).toBe(SEED.awsAdminIngressVerifySecret);
    // Generated, never taken from the input secret.
    expect(stored.backupPassphrase).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(stored).not.toHaveProperty('replicationWriterSecret');
    // No Lookup database without the audit store, so none of the tenant runtime's roles either.
    for (const key of TENANT_ROLE_KEYS) expect(stored).not.toHaveProperty(key);
    expect(initialized).not.toHaveProperty('tenantRuntimeReaders');
    expect(state.runtime).toBe(canonicalRestoreJson(stored));
    // A resumed initialize reads the stored version back for the same tenant.
    await expect(run({ action: 'initialize' })).resolves.toMatchObject({ status: 'initialized' });
  });

  it.each([
    ['a restored input secret (with a backup passphrase)', { ...SEED, backupPassphrase: 'x' }],
    ['a missing Lookup key list', { awsFlowRuntimeHmacSecret: SEED.awsFlowRuntimeHmacSecret }],
    [
      'a missing ingress verify secret',
      {
        awsFlowRuntimeHmacSecret: SEED.awsFlowRuntimeHmacSecret,
        awsLookupReadKeys: SEED.awsLookupReadKeys,
      },
    ],
    ['a short ingress verify secret', { ...SEED, awsAdminIngressVerifySecret: 'v'.repeat(42) }],
    ['a non-object', ['x']],
  ])('refuses %s as the input secret and writes nothing', async (_label, seed) => {
    state.seed = seed;
    await expect(run({ action: 'initialize' })).rejects.toThrow(
      /^aws_database_maintenance_failed:read_runtime_secret$/u
    );
    expect(state.runtime).toBeUndefined();
  });

  const LOGIN_UI_SEED = {
    ...SEED,
    awsLoginUiProxySecret: 'p'.repeat(43),
    awsLoginUiOriginVerifySecret: 'o'.repeat(43),
  };

  it('stores the login UI secrets of a five-key input secret under the runtime names, once', async () => {
    state.seed = LOGIN_UI_SEED;
    await run({ action: 'initialize' });
    const first = state.runtime ?? '';
    const stored = JSON.parse(first) as Record<string, unknown>;
    expect(stored.loginUiProxySecret).toBe(LOGIN_UI_SEED.awsLoginUiProxySecret);
    expect(stored.loginUiOriginVerifySecret).toBe(LOGIN_UI_SEED.awsLoginUiOriginVerifySecret);
    expect(stored.adminIngressVerifySecret).toBe(SEED.awsAdminIngressVerifySecret);
    expect(stored).not.toHaveProperty('awsLoginUiProxySecret');
    expect(stored).not.toHaveProperty('awsLoginUiOriginVerifySecret');
    // The runtime parser accepts what was stored.
    expect(() => parseAwsSamlDeploymentSecrets(first, 'default')).not.toThrow();
    // A later initialise, even with other input values, never rotates them.
    state.seed = {
      ...LOGIN_UI_SEED,
      awsLoginUiProxySecret: 'q'.repeat(43),
      awsLoginUiOriginVerifySecret: 'r'.repeat(43),
    };
    const result = await run({ action: 'initialize' });
    expect(result).toMatchObject({ status: 'initialized' });
    expect(state.runtime).toBe(first);
    const response = JSON.stringify(result);
    for (const value of [LOGIN_UI_SEED.awsLoginUiProxySecret, 'loginUi'])
      expect(response).not.toContain(value);
  });

  it('keeps a three-key input secret working, with no login UI secrets stored', async () => {
    await run({ action: 'initialize' });
    const stored = JSON.parse(state.runtime ?? '{}') as Record<string, unknown>;
    expect(stored).not.toHaveProperty('loginUiProxySecret');
    expect(stored).not.toHaveProperty('loginUiOriginVerifySecret');
  });

  it.each([
    [
      'only the proxy secret',
      { ...SEED, awsLoginUiProxySecret: LOGIN_UI_SEED.awsLoginUiProxySecret },
    ],
    [
      'only the origin-verify secret',
      { ...SEED, awsLoginUiOriginVerifySecret: LOGIN_UI_SEED.awsLoginUiOriginVerifySecret },
    ],
    ['a short proxy secret', { ...LOGIN_UI_SEED, awsLoginUiProxySecret: 'p'.repeat(42) }],
    [
      'an origin-verify secret with another alphabet',
      { ...LOGIN_UI_SEED, awsLoginUiOriginVerifySecret: `${'o'.repeat(42)}+` },
    ],
    ['a long proxy secret', { ...LOGIN_UI_SEED, awsLoginUiProxySecret: 'p'.repeat(129) }],
    ['a non-string proxy secret', { ...LOGIN_UI_SEED, awsLoginUiProxySecret: 42 }],
    [
      'the proxy secret equal to the console ingress secret',
      { ...LOGIN_UI_SEED, awsLoginUiProxySecret: SEED.awsAdminIngressVerifySecret },
    ],
    [
      'the origin-verify secret equal to the console ingress secret',
      { ...LOGIN_UI_SEED, awsLoginUiOriginVerifySecret: SEED.awsAdminIngressVerifySecret },
    ],
    [
      'the two login UI secrets equal',
      {
        ...LOGIN_UI_SEED,
        awsLoginUiOriginVerifySecret: LOGIN_UI_SEED.awsLoginUiProxySecret,
      },
    ],
    ['an unknown sixth key', { ...LOGIN_UI_SEED, awsLoginUiExtra: 'x'.repeat(43) }],
  ])('refuses %s in the input secret and writes nothing', async (_label, seed) => {
    state.seed = seed;
    await expect(run({ action: 'initialize' })).rejects.toThrow(
      /^aws_database_maintenance_failed:read_runtime_secret$/u
    );
    expect(state.runtime).toBeUndefined();
  });

  it('generates the tenant runtime roles once and hands them to every initialise', async () => {
    await run({ action: 'initialize' }, freshEnv(WITH_LOOKUP));
    expect(h.inspectTargets.mock.calls[0][1]).toEqual([
      'authrim_dr_runtime_core',
      'authrim_dr_runtime_pii',
      'authrim_dr_runtime_state',
      'authrim_dr_runtime_admin',
      'authrim_dr_runtime_lookup',
      'authrim_dr_runtime_admin_runtime',
      'authrim_dr_runtime_core_reader',
      'authrim_dr_runtime_pii_reader',
      'authrim_dr_runtime_core_admin_writer',
      'authrim_dr_runtime_lookup_admin_writer',
      'authrim_dr_runtime_pii_admin_writer',
      ...TENANT_ROLE_NAMES,
    ]);
    const first = state.runtime ?? '';
    const stored = JSON.parse(first) as Record<string, string>;
    const endUser = new URL(stored.tenantCoreEndUserDatabaseUrl);
    const settings = new URL(stored.adminSettingsReaderDatabaseUrl);
    const piiEndUser = new URL(stored.tenantPiiEndUserDatabaseUrl);
    const corePublication = new URL(stored.tenantCoreEndUserPublicationDatabaseUrl);
    const lookupPublication = new URL(stored.tenantLookupEndUserPublicationDatabaseUrl);
    const mappingReader = new URL(stored.adminIdentityMappingReaderDatabaseUrl);
    const mappingReview = new URL(stored.adminIdentityMappingReviewWriterDatabaseUrl);
    expect(decodeURIComponent(mappingReader.username)).toBe(
      'authrim_dr_runtime_admin_mapping_reader'
    );
    expect(mappingReader.pathname).toBe('/authrim_dr_runtime_admin');
    expect(decodeURIComponent(mappingReview.username)).toBe(
      'authrim_dr_runtime_admin_mapping_review'
    );
    expect(mappingReview.pathname).toBe('/authrim_dr_runtime_admin');
    expect(decodeURIComponent(corePublication.username)).toBe(
      'authrim_dr_runtime_core_end_user_route'
    );
    expect(corePublication.pathname).toBe('/authrim_dr_runtime_core');
    expect(decodeURIComponent(lookupPublication.username)).toBe(
      'authrim_dr_runtime_lookup_end_user_route'
    );
    expect(lookupPublication.pathname).toBe('/authrim_dr_runtime_lookup');
    expect(decodeURIComponent(piiEndUser.username)).toBe('authrim_dr_runtime_pii_end_user');
    expect(piiEndUser.pathname).toBe('/authrim_dr_runtime_pii');
    expect(decodeURIComponent(endUser.username)).toBe('authrim_dr_runtime_core_end_user');
    expect(endUser.pathname).toBe('/authrim_dr_runtime_core');
    expect(decodeURIComponent(settings.username)).toBe('authrim_dr_runtime_admin_settings_reader');
    expect(settings.pathname).toBe('/authrim_dr_runtime_admin');
    const all = [
      endUser,
      settings,
      piiEndUser,
      corePublication,
      lookupPublication,
      mappingReader,
      mappingReview,
    ];
    for (const reader of all) {
      expect(reader.searchParams.get('sslmode')).toBe('verify-full');
      expect(decodeURIComponent(reader.password)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    }
    expect(new Set(all.map((reader) => reader.password)).size).toBe(7);
    const passed = h.initDatabases.mock.calls[0][0] as {
      tenantRuntimeReaders?: {
        coreEndUser: { user: string; connectionString: string };
        settingsReader: { user: string; connectionString: string };
        piiEndUser: { user: string; connectionString: string };
        coreEndUserPublication: { user: string; connectionString: string };
        lookupEndUserPublication: { user: string; connectionString: string };
        identityMappingReader: { user: string; connectionString: string };
        identityMappingReviewWriter: { user: string; connectionString: string };
      };
    };
    expect(passed.tenantRuntimeReaders?.coreEndUser).toMatchObject({
      user: 'authrim_dr_runtime_core_end_user',
      connectionString: stored.tenantCoreEndUserDatabaseUrl,
    });
    expect(passed.tenantRuntimeReaders?.settingsReader).toMatchObject({
      user: 'authrim_dr_runtime_admin_settings_reader',
      connectionString: stored.adminSettingsReaderDatabaseUrl,
    });
    expect(passed.tenantRuntimeReaders?.piiEndUser).toMatchObject({
      user: 'authrim_dr_runtime_pii_end_user',
      connectionString: stored.tenantPiiEndUserDatabaseUrl,
    });
    expect(passed.tenantRuntimeReaders?.coreEndUserPublication).toMatchObject({
      user: 'authrim_dr_runtime_core_end_user_route',
      connectionString: stored.tenantCoreEndUserPublicationDatabaseUrl,
    });
    expect(passed.tenantRuntimeReaders?.lookupEndUserPublication).toMatchObject({
      user: 'authrim_dr_runtime_lookup_end_user_route',
      connectionString: stored.tenantLookupEndUserPublicationDatabaseUrl,
    });
    expect(passed.tenantRuntimeReaders?.identityMappingReader).toMatchObject({
      user: 'authrim_dr_runtime_admin_mapping_reader',
      connectionString: stored.adminIdentityMappingReaderDatabaseUrl,
    });
    expect(passed.tenantRuntimeReaders?.identityMappingReviewWriter).toMatchObject({
      user: 'authrim_dr_runtime_admin_mapping_review',
      connectionString: stored.adminIdentityMappingReviewWriterDatabaseUrl,
    });
    // The response names no role, password or URL.
    const result = await run({ action: 'initialize' }, freshEnv(WITH_LOOKUP));
    const response = JSON.stringify(result);
    for (const name of [
      'end_user',
      'settings_reader',
      'mapping_re',
      mappingReader.password,
      mappingReview.password,
      endUser.password,
      settings.password,
      piiEndUser.password,
      corePublication.password,
      lookupPublication.password,
    ])
      expect(response).not.toContain(name);
    expect(
      (h.initDatabases.mock.calls[1][0] as typeof passed).tenantRuntimeReaders?.coreEndUser.user
    ).toBe('authrim_dr_runtime_core_end_user');
    // Never regenerated.
    expect(state.runtime).toBe(first);
  });

  it('keeps a secret stored before the tenant runtime roles existed, and refuses a partial set', async () => {
    await run({ action: 'initialize' }, freshEnv(WITH_LOOKUP));
    const stored = JSON.parse(state.runtime ?? '{}') as Record<string, unknown>;
    const {
      tenantCoreEndUserDatabaseUrl: endUser,
      adminSettingsReaderDatabaseUrl: settings,
      tenantPiiEndUserDatabaseUrl: piiEndUser,
      tenantCoreEndUserPublicationDatabaseUrl: corePublication,
      tenantLookupEndUserPublicationDatabaseUrl: lookupPublication,
      adminIdentityMappingReaderDatabaseUrl: mappingReader,
      adminIdentityMappingReviewWriterDatabaseUrl: mappingReview,
      ...earlier
    } = stored;
    state.runtime = canonicalRestoreJson(earlier);
    h.initDatabases.mockClear();
    await expect(run({ action: 'initialize' }, freshEnv(WITH_LOOKUP))).resolves.toMatchObject({
      status: 'initialized',
    });
    expect(
      (h.initDatabases.mock.calls[0][0] as Record<string, unknown>).tenantRuntimeReaders
    ).toBeUndefined();
    const otherUser = new URL(String(endUser));
    otherUser.username = 'authrim_dr_runtime_core_reader';
    const { tenantPiiEndUserDatabaseUrl: _omitted, ...withoutPii } = stored;
    const otherPiiUser = new URL(String(piiEndUser));
    otherPiiUser.username = 'authrim_dr_runtime_pii_reader';
    const { tenantLookupEndUserPublicationDatabaseUrl: _lookup, ...withoutLookupRole } = stored;
    const otherLookupUser = new URL(String(lookupPublication));
    otherLookupUser.username = 'authrim_dr_runtime_lookup_admin_writer';
    // The five without the Lookup database they need.
    const {
      lookupDatabaseOwnerUrl: _owner,
      adminLookupWriterDatabaseUrl: _writer,
      adminPiiWriterDatabaseUrl: _piiWriter,
      tombstoneHmacKeyring: _keyring,
      ...withoutLookup
    } = stored;
    const { adminIdentityMappingReviewWriterDatabaseUrl: _review, ...withoutReviewWriter } = stored;
    const otherMappingUser = new URL(String(mappingReader));
    otherMappingUser.username = 'authrim_dr_runtime_admin_settings_reader';
    for (const secret of [
      { ...earlier, adminIdentityMappingReaderDatabaseUrl: mappingReader },
      { ...earlier, adminIdentityMappingReviewWriterDatabaseUrl: mappingReview },
      withoutReviewWriter,
      { ...stored, adminIdentityMappingReaderDatabaseUrl: otherMappingUser.toString() },
      { ...earlier, tenantCoreEndUserDatabaseUrl: endUser },
      { ...earlier, adminSettingsReaderDatabaseUrl: settings },
      { ...earlier, tenantPiiEndUserDatabaseUrl: piiEndUser },
      { ...earlier, tenantCoreEndUserPublicationDatabaseUrl: corePublication },
      withoutPii,
      withoutLookupRole,
      { ...stored, tenantCoreEndUserDatabaseUrl: otherUser.toString() },
      { ...stored, tenantPiiEndUserDatabaseUrl: otherPiiUser.toString() },
      { ...stored, tenantLookupEndUserPublicationDatabaseUrl: otherLookupUser.toString() },
      withoutLookup,
    ]) {
      state.runtime = canonicalRestoreJson(secret);
      h.initDatabases.mockClear();
      await expect(run({ action: 'initialize' }, freshEnv(WITH_LOOKUP))).rejects.toThrow(
        /^aws_database_maintenance_failed:/u
      );
      expect(h.initDatabases).not.toHaveBeenCalled();
    }
  });

  it('issues and closes the first administrator’s setup on the Admin database', async () => {
    await run({ action: 'initialize' });
    await expect(
      run({ action: 'issue-admin-setup', email: 'first@example.test' })
    ).resolves.toMatchObject({ status: 'admin-setup-issued' });
    await expect(run({ action: 'close-admin-setup' })).resolves.toMatchObject({
      status: 'admin-setup-closed',
    });
    // The configured profile travels with the role: closing re-grants what the plan asks for.
    expect(h.closeSetup).toHaveBeenCalledWith(
      expect.anything(),
      'authrim_dr_runtime_admin_runtime',
      'setup'
    );
    // Issuing needs the `setup` profile, in a fresh environment too.
    await expect(
      run(
        { action: 'issue-admin-setup', email: 'first@example.test' },
        freshEnv({ AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: undefined })
      )
    ).rejects.toThrow(/aws_admin_setup_profile_not_setup/u);
  });
});

describe('admin-setup-status', () => {
  it('reads the setup state as the Admin database owner, under any Admin profile', async () => {
    await run({ action: 'initialize' });
    for (const profile of ['setup', undefined]) {
      await expect(
        run(
          { action: 'admin-setup-status' },
          freshEnv({ AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: profile })
        )
      ).resolves.toStrictEqual({
        status: 'admin-setup-status',
        enrolled: false,
        pendingToken: false,
        pendingExpiresAt: null,
      });
    }
    expect(h.setupStatus).toHaveBeenCalledTimes(2);
    // Under the maintenance lock, on the owner connection (the admin family's owner URL).
    expect(h.withLock).toHaveBeenCalled();
    const urls = h.createSql.mock.calls.map((call) => String(call[0]));
    expect(urls.at(-1)).toContain('authrim_dr_runtime_admin');
    expect(h.issueSetup).not.toHaveBeenCalled();
    expect(h.closeSetup).not.toHaveBeenCalled();
  });

  it('takes no other key and needs the Admin database family', async () => {
    await expect(run({ action: 'admin-setup-status', email: 'x@example.test' })).rejects.toThrow(
      /^aws_database_maintenance_failed:validate$/u
    );
    const restored = freshEnv({
      AUTHRIM_AWS_DEPLOYMENT_KIND: undefined,
      AUTHRIM_AWS_ADMIN_DATABASE: undefined,
      AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: undefined,
      AUTHRIM_AWS_FIXTURE_KEY: 'fresh/1/fixture.json',
      AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1',
      AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64),
    });
    await expect(run({ action: 'admin-setup-status' }, restored)).rejects.toThrow(
      /^aws_database_maintenance_failed:validate$/u
    );
    expect(h.setupStatus).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('passes a named refusal on and nothing else', async () => {
    await run({ action: 'initialize' });
    h.setupStatus.mockRejectedValueOnce(new Error('connection to secret-host failed'));
    await expect(run({ action: 'admin-setup-status' })).rejects.toThrow(
      /^aws_database_maintenance_failed:admin-setup-status$/u
    );
  });
});

describe('contract: the fresh bootstrap’s secret passes the fresh serving loader', () => {
  it('loads with the restricted runtime role, the two readers and the state database', async () => {
    await run({ action: 'initialize' });
    const secret = state.runtime ?? '';
    const stored = JSON.parse(secret) as Record<string, string>;
    const { loadAwsFreshEnvironmentDeployment } =
      await vi.importActual<typeof import('../startup/aws-assets')>('../startup/aws-assets');
    const manifest = canonicalRestoreJson({
      kind: 'fresh_environment',
      formatVersion: 1,
      environmentName: 'fresh-test',
      adminApi: { profile: 'm0_setup', mode: 'read_only', origin: 'https://admin.example.test' },
    });
    const bytes = new TextEncoder().encode(manifest);
    const loadEnvironment = vi.fn(async () => ({
      platformAdmin: {} as never,
      close: async () => undefined,
    }));
    await loadAwsFreshEnvironmentDeployment({
      location: {
        region: REGION,
        secretArn: secretArn('runtime'),
        secretVersionId: INIT_ID,
        bucket: 'bucket-example',
        bucketOwner: OWNER,
        manifestKey: 'fresh/1/manifest.json',
        manifestVersionId: 'manifest-version',
        manifestSha256: createHash('sha256').update(bytes).digest('hex'),
      },
      reader: {
        getSecret: async ({ arn, versionId }) => ({ arn, versionId, value: secret }),
        getObject: async ({ versionId }) => ({
          versionId,
          size: bytes.length,
          body: (async function* () {
            yield bytes;
          })(),
          close: () => undefined,
        }),
        close: () => undefined,
      },
      loadEnvironment,
    });
    expect(loadEnvironment).toHaveBeenCalledWith({
      environmentName: 'fresh-test',
      adminApi: {
        config: { profile: 'm0_setup', mode: 'read_only', origin: 'https://admin.example.test' },
        adminDatabaseUrl: stored.adminDatabaseUrl,
        adminCoreDatabaseUrl: stored.adminCoreDatabaseUrl,
        adminPiiDatabaseUrl: stored.adminPiiDatabaseUrl,
        loggingCursorHmacSecret: stored.loggingCursorHmacSecret,
      },
      state: { connectionString: stored.stateDatabaseUrl },
      lookupReadKeys: SEED.awsLookupReadKeys,
      ingress: { originVerifySecret: SEED.awsAdminIngressVerifySecret },
    });
  });
});

describe('fresh environment with the egress relay', () => {
  const RELAY = { AUTHRIM_AWS_EGRESS_RELAY: 'enabled' };

  it('parses the switch, and refuses another value or a restored kind', () => {
    expect(mod.parseMaintenanceConfiguration(freshEnv(RELAY))).toMatchObject({ egressRelay: true });
    expect(mod.parseMaintenanceConfiguration(freshEnv())).not.toHaveProperty('egressRelay');
    const restored = freshEnv({
      ...RELAY,
      AUTHRIM_AWS_FIXTURE_KEY: 'fresh/1/fixture.json',
      AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1',
      AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64),
    });
    delete restored.AUTHRIM_AWS_DEPLOYMENT_KIND;
    for (const env of [restored, freshEnv({ AUTHRIM_AWS_EGRESS_RELAY: 'yes' })])
      expect(() => mod.parseMaintenanceConfiguration(env)).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });
});

describe('fresh environment with the Control database', () => {
  const CONTROL = { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled' };

  it('parses the opt-in, and refuses another value or a restored kind', () => {
    expect(mod.parseMaintenanceConfiguration(freshEnv(CONTROL))).toMatchObject({
      freshEnvironment: true,
      controlDatabase: true,
    });
    expect(mod.parseMaintenanceConfiguration(freshEnv())).not.toHaveProperty('controlDatabase');
    expect(() =>
      mod.parseMaintenanceConfiguration(freshEnv({ AUTHRIM_AWS_CONTROL_DATABASE: 'yes' }))
    ).toThrow('aws_maintenance_configuration_invalid');
    const restored = freshEnv({
      ...CONTROL,
      AUTHRIM_AWS_FIXTURE_KEY: 'fresh/1/fixture.json',
      AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1',
      AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64),
    });
    delete restored.AUTHRIM_AWS_DEPLOYMENT_KIND;
    expect(() => mod.parseMaintenanceConfiguration(restored)).toThrow(
      'aws_maintenance_configuration_invalid'
    );
    // The same restored configuration without the opt-in still parses.
    delete restored.AUTHRIM_AWS_CONTROL_DATABASE;
    expect(mod.parseMaintenanceConfiguration(restored)).toMatchObject({
      fixtureKey: 'fresh/1/fixture.json',
    });
  });

  it('initializes the Control family with its runtime role and stores both URLs', async () => {
    await run({ action: 'initialize' }, freshEnv(CONTROL));
    expect(h.inspectTargets.mock.calls[0][1]).toEqual([
      'authrim_dr_runtime_core',
      'authrim_dr_runtime_pii',
      'authrim_dr_runtime_state',
      'authrim_dr_runtime_admin',
      'authrim_dr_runtime_control',
      'authrim_dr_runtime_admin_runtime',
      'authrim_dr_runtime_core_reader',
      'authrim_dr_runtime_pii_reader',
      'authrim_dr_runtime_control_runtime',
    ]);
    expect(h.loadMigrations.mock.calls.map(([family]) => family as string)).toEqual([
      'core',
      'pii',
      'state',
      'admin',
      'control',
    ]);
    const stored = JSON.parse(state.runtime ?? '{}') as Record<string, string>;
    const user = (value: string) => decodeURIComponent(new URL(value).username);
    const path = (value: string) => new URL(value).pathname;
    expect(user(stored.controlDatabaseUrl)).toBe('authrim_dr_runtime_control_runtime');
    expect(user(stored.controlDatabaseOwnerUrl)).toBe('authrim_dr_runtime_control');
    expect(path(stored.controlDatabaseUrl)).toBe('/authrim_dr_runtime_control');
    expect(path(stored.controlDatabaseOwnerUrl)).toBe('/authrim_dr_runtime_control');
    expect(new URL(stored.controlDatabaseUrl).password).not.toBe(
      new URL(stored.controlDatabaseOwnerUrl).password
    );
    const initialized = h.initDatabases.mock.calls[0][0] as {
      databases: Record<string, { connectionString: string; name: string }>;
      controlRuntime?: { user: string; connectionString: string };
    };
    // Migrated as the owner; the runtime role gets the grants.
    expect(initialized.databases.control).toMatchObject({
      name: 'authrim_dr_runtime_control',
      connectionString: stored.controlDatabaseOwnerUrl,
    });
    expect(initialized.controlRuntime).toMatchObject({
      user: 'authrim_dr_runtime_control_runtime',
      connectionString: stored.controlDatabaseUrl,
    });
    // A resumed initialize with the same opt-in reads the stored version back.
    await expect(run({ action: 'initialize' }, freshEnv(CONTROL))).resolves.toMatchObject({
      status: 'initialized',
    });
  });

  it('refuses an opt-in that disagrees with the stored secret, either way', async () => {
    await run({ action: 'initialize' });
    await expect(run({ action: 'initialize' }, freshEnv(CONTROL))).rejects.toThrow(
      /^aws_database_maintenance_failed:/u
    );
    state.runtime = undefined;
    h.initDatabases.mockClear();
    await run({ action: 'initialize' }, freshEnv(CONTROL));
    h.initDatabases.mockClear();
    // Empty is off (the stubbed environment keeps the earlier value otherwise).
    await expect(
      run({ action: 'initialize' }, freshEnv({ AUTHRIM_AWS_CONTROL_DATABASE: '' }))
    ).rejects.toThrow(/^aws_database_maintenance_failed:/u);
    expect(h.initDatabases).not.toHaveBeenCalled();
  });

  it('refuses a stored Control runtime URL that names another user', async () => {
    await run({ action: 'initialize' }, freshEnv(CONTROL));
    const stored = JSON.parse(state.runtime ?? '{}') as Record<string, string>;
    const changed = new URL(stored.controlDatabaseUrl);
    changed.username = 'authrim_dr_runtime_control';
    state.runtime = canonicalRestoreJson({ ...stored, controlDatabaseUrl: changed.toString() });
    h.initDatabases.mockClear();
    await expect(run({ action: 'initialize' }, freshEnv(CONTROL))).rejects.toThrow(
      /^aws_database_maintenance_failed:/u
    );
    expect(h.initDatabases).not.toHaveBeenCalled();
  });

  it('contract: the stored secret passes the fresh loader, which hands on the runtime role only', async () => {
    await run({ action: 'initialize' }, freshEnv(CONTROL));
    const secret = state.runtime ?? '';
    const stored = JSON.parse(secret) as Record<string, string>;
    const { loadAwsFreshEnvironmentDeployment } =
      await vi.importActual<typeof import('../startup/aws-assets')>('../startup/aws-assets');
    const manifest = canonicalRestoreJson({
      kind: 'fresh_environment',
      formatVersion: 1,
      environmentName: 'fresh-test',
      adminApi: { profile: 'm0', mode: 'read_only', origin: 'https://admin.example.test' },
    });
    const bytes = new TextEncoder().encode(manifest);
    const loadEnvironment = vi.fn(async () => ({
      platformAdmin: {} as never,
      close: async () => undefined,
    }));
    await loadAwsFreshEnvironmentDeployment({
      location: {
        region: REGION,
        secretArn: secretArn('runtime'),
        secretVersionId: INIT_ID,
        bucket: 'bucket-example',
        bucketOwner: OWNER,
        manifestKey: 'fresh/1/manifest.json',
        manifestVersionId: 'manifest-version',
        manifestSha256: createHash('sha256').update(bytes).digest('hex'),
      },
      reader: {
        getSecret: async ({ arn, versionId }) => ({ arn, versionId, value: secret }),
        getObject: async ({ versionId }) => ({
          versionId,
          size: bytes.length,
          body: (async function* () {
            yield bytes;
          })(),
          close: () => undefined,
        }),
        close: () => undefined,
      },
      loadEnvironment,
    });
    const input = (loadEnvironment.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(input.control).toEqual({ connectionString: stored.controlDatabaseUrl });
    expect(JSON.stringify(input)).not.toContain(stored.controlDatabaseOwnerUrl);
  });
});

describe('fresh environment with the admin audit log store and settings writes', () => {
  const AUDIT = { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled' };
  const SETTINGS = {
    ...AUDIT,
    AUTHRIM_AWS_CONTROL_DATABASE: 'enabled',
    AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'settings',
  };

  it('parses the opt-in and the settings profile, and refuses every other combination', () => {
    expect(mod.parseMaintenanceConfiguration(freshEnv(SETTINGS))).toMatchObject({
      adminAuditStore: true,
      controlDatabase: true,
      adminDatabaseProfile: 'settings',
    });
    expect(mod.parseMaintenanceConfiguration(freshEnv())).not.toHaveProperty('adminAuditStore');
    for (const overrides of [
      { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'yes' },
      // The store's records live in the Admin database.
      { ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE: '', AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: '' },
      // The settings grants without the store, or without the Control database.
      { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled', AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'settings' },
      { ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'settings' },
    ])
      expect(() => mod.parseMaintenanceConfiguration(freshEnv(overrides))).toThrow(
        'aws_maintenance_configuration_invalid'
      );
    const restored = freshEnv({
      ...AUDIT,
      AUTHRIM_AWS_FIXTURE_KEY: 'fresh/1/fixture.json',
      AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1',
      AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64),
    });
    delete restored.AUTHRIM_AWS_DEPLOYMENT_KIND;
    expect(() => mod.parseMaintenanceConfiguration(restored)).toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });

  it('parses the administration profile under the same rules as settings', () => {
    const ADMINISTRATION = { ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'administration' };
    expect(mod.parseMaintenanceConfiguration(freshEnv(ADMINISTRATION))).toMatchObject({
      adminAuditStore: true,
      controlDatabase: true,
      adminDatabaseProfile: 'administration',
    });
    for (const overrides of [
      // Without the store, or without the Control database.
      {
        AUTHRIM_AWS_CONTROL_DATABASE: 'enabled',
        AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'administration',
      },
      { ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'administration' },
      // A near spelling is not a profile.
      { ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'admin' },
    ])
      expect(() => mod.parseMaintenanceConfiguration(freshEnv(overrides))).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });

  it('generates the store once, on the first initialise, and grants the settings profile', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const first = state.runtime ?? '';
    const stored = JSON.parse(first) as { adminAuditLogStore: Record<string, string> };
    expect(Object.keys(stored.adminAuditLogStore).sort()).toEqual([
      'activatedAt',
      'contentHmacKey',
      'keyVersion',
      'rootKey',
      'rootKeyring',
      'storageGeneration',
    ]);
    const initialized = h.initDatabases.mock.calls[0][0] as {
      adminRuntime?: { profile: string };
    };
    expect(initialized.adminRuntime?.profile).toBe('settings');
    // A resumed initialise reads the stored version back and never regenerates the keys.
    await expect(run({ action: 'initialize' }, freshEnv(SETTINGS))).resolves.toMatchObject({
      status: 'initialized',
    });
    expect(state.runtime).toBe(first);
  });

  it('refuses an opt-in that disagrees with the stored secret, either way', async () => {
    await run(
      { action: 'initialize' },
      freshEnv({ AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'read_only' })
    );
    // Turning the store on later is refused: its keys would not be in the pinned secret.
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({ ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'read_only' })
      )
    ).rejects.toThrow(/^aws_database_maintenance_failed:/u);
    state.runtime = undefined;
    await run(
      { action: 'initialize' },
      freshEnv({ ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'read_only' })
    );
    h.initDatabases.mockClear();
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({
          AUTHRIM_AWS_ADMIN_AUDIT_STORE: '',
          AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'read_only',
        })
      )
    ).rejects.toThrow(/^aws_database_maintenance_failed:/u);
    expect(h.initDatabases).not.toHaveBeenCalled();
  });

  it('parses the directory profile under the same rules as settings', () => {
    const DIRECTORY = { ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'directory' };
    expect(mod.parseMaintenanceConfiguration(freshEnv(DIRECTORY))).toMatchObject({
      adminAuditStore: true,
      controlDatabase: true,
      adminDatabaseProfile: 'directory',
    });
    for (const overrides of [
      { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled', AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'directory' },
      { ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'directory' },
    ])
      expect(() => mod.parseMaintenanceConfiguration(freshEnv(overrides))).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });

  it('generates the Core writer role with the store, and hands it to every initialise', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const stored = JSON.parse(state.runtime ?? '{}') as {
      adminCoreWriterDatabaseUrl: string;
      adminCoreDatabaseUrl: string;
    };
    const url = new URL(stored.adminCoreWriterDatabaseUrl);
    expect(decodeURIComponent(url.username)).toMatch(/_core_admin_writer$/u);
    expect(url.pathname).toBe(new URL(stored.adminCoreDatabaseUrl).pathname);
    expect(url.password).not.toBe(new URL(stored.adminCoreDatabaseUrl).password);
    const settings = h.initDatabases.mock.calls[0][0] as {
      adminCoreWriter?: { user: string; connectionString: string };
      adminRuntime?: { profile: string };
    };
    expect(settings.adminCoreWriter?.connectionString).toBe(stored.adminCoreWriterDatabaseUrl);
    expect(settings.adminRuntime?.profile).toBe('settings');
    // The directory profile on the same stored secret.
    await run(
      { action: 'initialize' },
      freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'directory' })
    );
    const directory = h.initDatabases.mock.calls[1][0] as {
      adminCoreWriter?: { user: string };
      adminRuntime?: { profile: string };
    };
    expect(directory.adminRuntime?.profile).toBe('directory');
    expect(directory.adminCoreWriter?.user).toBe(settings.adminCoreWriter?.user);
  });

  it('refuses the directory profile on a secret stored before the writer existed', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    // A secret that old has no Lookup database either (generated after the Core writer), nor the
    // PII writer and tombstone keyring (generated after the Lookup writer).
    const {
      adminCoreWriterDatabaseUrl: _dropped,
      lookupDatabaseOwnerUrl: _owner,
      adminLookupWriterDatabaseUrl: _writer,
      adminPiiWriterDatabaseUrl: _piiWriter,
      tombstoneHmacKeyring: _keyring,
      ...earlier
    } = withoutTenantRoles(JSON.parse(state.runtime ?? '{}') as Record<string, unknown>);
    state.runtime = canonicalRestoreJson(earlier);
    h.initDatabases.mockClear();
    // Still fine at the profiles that do not need it.
    await expect(run({ action: 'initialize' }, freshEnv(SETTINGS))).resolves.toMatchObject({
      status: 'initialized',
    });
    expect(
      (h.initDatabases.mock.calls[0][0] as Record<string, unknown>).adminCoreWriter
    ).toBeUndefined();
    h.initDatabases.mockClear();
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'directory' })
      )
    ).rejects.toThrow(/^aws_database_maintenance_failed:/u);
    expect(h.initDatabases).not.toHaveBeenCalled();
  });

  it('parses the clients profile under the same rules as settings', () => {
    const CLIENTS = { ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'clients' };
    expect(mod.parseMaintenanceConfiguration(freshEnv(CLIENTS))).toMatchObject({
      adminAuditStore: true,
      controlDatabase: true,
      adminDatabaseProfile: 'clients',
    });
    for (const overrides of [
      { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled', AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'clients' },
      { ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'clients' },
    ])
      expect(() => mod.parseMaintenanceConfiguration(freshEnv(overrides))).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });

  it('generates the Lookup database and its writer with the store, and hands them to every initialise', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const stored = JSON.parse(state.runtime ?? '{}') as {
      lookupDatabaseOwnerUrl: string;
      adminLookupWriterDatabaseUrl: string;
    };
    const owner = new URL(stored.lookupDatabaseOwnerUrl);
    const writer = new URL(stored.adminLookupWriterDatabaseUrl);
    expect(owner.pathname).toMatch(/_lookup$/u);
    expect(decodeURIComponent(owner.username)).toBe(owner.pathname.slice(1));
    expect(decodeURIComponent(writer.username)).toBe(`${owner.pathname.slice(1)}_admin_writer`);
    expect(writer.pathname).toBe(owner.pathname);
    expect(writer.password).not.toBe(owner.password);
    const settings = h.initDatabases.mock.calls[0][0] as {
      databases: Record<string, { name: string }>;
      migrations: Record<string, unknown>;
      adminLookupWriter?: { user: string; connectionString: string };
    };
    expect(settings.databases.lookup?.name).toBe(owner.pathname.slice(1));
    expect(settings.migrations.lookup).toBeDefined();
    expect(settings.adminLookupWriter?.connectionString).toBe(stored.adminLookupWriterDatabaseUrl);
    await run(
      { action: 'initialize' },
      freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'clients' })
    );
    const clients = h.initDatabases.mock.calls[1][0] as {
      adminRuntime?: { profile: string };
      adminLookupWriter?: { user: string };
      adminCoreWriter?: { user: string };
    };
    expect(clients.adminRuntime?.profile).toBe('clients');
    expect(clients.adminLookupWriter?.user).toBe(settings.adminLookupWriter?.user);
    expect(clients.adminCoreWriter).toBeDefined();
  });

  it('keeps a secret stored before the Lookup database without it, and refuses the clients profile there', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    // Nor the PII writer and tombstone keyring, generated after the Lookup writer, nor the tenant
    // runtime's roles, generated with the Lookup database.
    const {
      lookupDatabaseOwnerUrl: _owner,
      adminLookupWriterDatabaseUrl: _writer,
      adminPiiWriterDatabaseUrl: _piiWriter,
      tombstoneHmacKeyring: _keyring,
      ...earlier
    } = withoutTenantRoles(JSON.parse(state.runtime ?? '{}') as Record<string, unknown>);
    state.runtime = canonicalRestoreJson(earlier);
    h.initDatabases.mockClear();
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'directory' })
      )
    ).resolves.toMatchObject({ status: 'initialized' });
    const directory = h.initDatabases.mock.calls[0][0] as {
      databases: Record<string, unknown>;
      adminLookupWriter?: unknown;
    };
    expect(directory.databases.lookup).toBeUndefined();
    expect(directory.adminLookupWriter).toBeUndefined();
    h.initDatabases.mockClear();
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'clients' })
      )
    ).rejects.toThrow(/^aws_database_maintenance_failed:/u);
    expect(h.initDatabases).not.toHaveBeenCalled();
    // One of the pair alone is refused.
    const { lookupDatabaseOwnerUrl: _only, ...half } = JSON.parse(
      canonicalRestoreJson({
        ...earlier,
        lookupDatabaseOwnerUrl: String(earlier.adminCoreDatabaseUrl),
      })
    ) as Record<string, unknown>;
    state.runtime = canonicalRestoreJson({
      ...half,
      adminLookupWriterDatabaseUrl: String(earlier.adminCoreWriterDatabaseUrl),
    });
    await expect(run({ action: 'initialize' }, freshEnv(SETTINGS))).rejects.toThrow(
      /^aws_database_maintenance_failed:/u
    );
  });

  it('parses the users profile under the same rules as settings', () => {
    const USERS = { ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'users' };
    expect(mod.parseMaintenanceConfiguration(freshEnv(USERS))).toMatchObject({
      adminAuditStore: true,
      controlDatabase: true,
      adminDatabaseProfile: 'users',
    });
    for (const overrides of [
      { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled', AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'users' },
      { ...AUDIT, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'users' },
    ])
      expect(() => mod.parseMaintenanceConfiguration(freshEnv(overrides))).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });

  it('generates the PII writer and the tombstone keyring with the Lookup writer, and hands the writer to every initialise', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const first = state.runtime ?? '';
    const stored = JSON.parse(first) as {
      piiDatabaseUrl: string;
      adminPiiDatabaseUrl: string;
      adminPiiWriterDatabaseUrl: string;
      tombstoneHmacKeyring: string;
    };
    const owner = new URL(stored.piiDatabaseUrl);
    const writer = new URL(stored.adminPiiWriterDatabaseUrl);
    expect(decodeURIComponent(writer.username)).toBe(`${owner.pathname.slice(1)}_admin_writer`);
    expect(writer.pathname).toBe(owner.pathname);
    expect(writer.searchParams.get('sslmode')).toBe('verify-full');
    for (const other of [owner, new URL(stored.adminPiiDatabaseUrl)])
      expect(writer.password).not.toBe(other.password);
    // One generation of 256 random bits, in the TOMBSTONE_HMAC_KEYRING shape.
    const keyring = JSON.parse(stored.tombstoneHmacKeyring) as {
      current: number;
      keys: Record<string, string>;
    };
    expect(keyring.current).toBe(1);
    expect(Object.keys(keyring.keys)).toEqual(['1']);
    expect(keyring.keys['1']).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(parseTombstoneHmacKeyring(stored.tombstoneHmacKeyring).writeKey.generation).toBe(1);
    const settings = h.initDatabases.mock.calls[0][0] as {
      adminPiiWriter?: { user: string; connectionString: string };
    };
    expect(settings.adminPiiWriter?.connectionString).toBe(stored.adminPiiWriterDatabaseUrl);
    await run(
      { action: 'initialize' },
      freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'users' })
    );
    const users = h.initDatabases.mock.calls[1][0] as {
      adminRuntime?: { profile: string };
      adminPiiWriter?: { user: string };
      adminLookupWriter?: unknown;
      adminCoreWriter?: unknown;
    };
    expect(users.adminRuntime?.profile).toBe('users');
    expect(users.adminPiiWriter?.user).toBe(settings.adminPiiWriter?.user);
    expect(users.adminLookupWriter).toBeDefined();
    expect(users.adminCoreWriter).toBeDefined();
    // Never regenerated.
    expect(state.runtime).toBe(first);
  });

  it('refuses the users profile on a secret stored before the PII writer existed, by name and before any grant', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const {
      adminPiiWriterDatabaseUrl: _piiWriter,
      tombstoneHmacKeyring: _keyring,
      ...earlier
    } = JSON.parse(state.runtime ?? '{}') as Record<string, unknown>;
    state.runtime = canonicalRestoreJson(earlier);
    h.initDatabases.mockClear();
    // Still fine at the clients profile.
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'clients' })
      )
    ).resolves.toMatchObject({ status: 'initialized' });
    expect(
      (h.initDatabases.mock.calls[0][0] as Record<string, unknown>).adminPiiWriter
    ).toBeUndefined();
    h.initDatabases.mockClear();
    await expect(
      run(
        { action: 'initialize' },
        freshEnv({ ...SETTINGS, AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: 'users' })
      )
    ).rejects.toThrow(
      /^aws_database_maintenance_failed:[a-z_]+:aws_db_bootstrap_users_requires_new_environment$/u
    );
    expect(h.initDatabases).not.toHaveBeenCalled();
  });

  it('refuses a stored PII writer without the keyring, without the Lookup writer, or naming another user', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const stored = JSON.parse(state.runtime ?? '{}') as Record<string, unknown>;
    const { tombstoneHmacKeyring: _keyring, ...noKeyring } = stored;
    const { adminPiiWriterDatabaseUrl: _writer, ...noWriter } = stored;
    const {
      lookupDatabaseOwnerUrl: _owner,
      adminLookupWriterDatabaseUrl: _lookupWriter,
      ...noLookup
    } = stored;
    const otherUser = new URL(String(stored.adminPiiWriterDatabaseUrl));
    otherUser.username = `${otherUser.pathname.slice(1)}_reader`;
    for (const secret of [
      noKeyring,
      noWriter,
      noLookup,
      { ...stored, adminPiiWriterDatabaseUrl: otherUser.toString() },
    ]) {
      state.runtime = canonicalRestoreJson(secret);
      h.initDatabases.mockClear();
      await expect(run({ action: 'initialize' }, freshEnv(SETTINGS))).rejects.toThrow(
        /^aws_database_maintenance_failed:/u
      );
      expect(h.initDatabases).not.toHaveBeenCalled();
    }
  });

  it('refuses a stored store the log store would not accept', async () => {
    await run({ action: 'initialize' }, freshEnv(SETTINGS));
    const stored = JSON.parse(state.runtime ?? '{}') as {
      adminAuditLogStore: Record<string, string>;
    };
    state.runtime = canonicalRestoreJson({
      ...stored,
      adminAuditLogStore: { ...stored.adminAuditLogStore, keyVersion: '2' },
    });
    h.initDatabases.mockClear();
    await expect(run({ action: 'initialize' }, freshEnv(SETTINGS))).rejects.toThrow(
      /^aws_database_maintenance_failed:/u
    );
    expect(h.initDatabases).not.toHaveBeenCalled();
  });
});
