// The maintenance handler's tenant runtime actions: the strict event parser, the refusals before
// any secret access (a restored deployment, a missing prerequisite), the dispatch over the owners'
// and the tenant runtime readers' connections, and failures reported by their code only. The AWS
// SDK, the CA file, the SQL helpers and the tenant actions themselves are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class ResourceNotFoundException extends Error {}
  class GetSecretValueCommand {
    constructor(public input: Record<string, unknown>) {}
  }
  class PutSecretValueCommand {
    constructor(public input: Record<string, unknown>) {}
  }
  const send = vi.fn();
  const refs: { keyStateStore?: object; readiness?: object } = {};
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
    withLock: vi.fn(),
    inspectTargets: vi.fn(),
    initDatabases: vi.fn(),
    loadMigrations: vi.fn(),
    initializeSigningKeys: vi.fn(),
    rotateSigningKeys: vi.fn(),
    coreAdapter: vi.fn(),
    close: vi.fn(),
    openTenant: vi.fn(),
    runTenant: vi.fn(),
    refs,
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
vi.mock('./database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./database')>()),
  withMaintenanceLock: h.withLock,
  inspectMaintenanceTargets: h.inspectTargets,
  initializeMaintenanceDatabases: h.initDatabases,
  loadMaintenanceMigrations: h.loadMigrations,
}));
vi.mock('../keys/key-state-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('../keys/key-state-store')>();
  h.refs.keyStateStore = original;
  return original;
});
vi.mock('./signing-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./signing-keys')>()),
  initializeSigningKeys: h.initializeSigningKeys,
  rotateSigningKeys: h.rotateSigningKeys,
  createMaintenanceCoreAdapter: h.coreAdapter,
}));

vi.mock('../tenant/tenant-readiness', async (importOriginal) => {
  const original = await importOriginal<typeof import('../tenant/tenant-readiness')>();
  h.refs.readiness = original;
  return original;
});
vi.mock('./tenant-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tenant-bootstrap')>()),
  openTenantBootstrapContext: h.openTenant,
  runTenantBootstrapAction: h.runTenant,
}));

type Handler = typeof import('./db-bootstrap-handler');
let mod: Handler;

const INIT_ID = '01234567-89ab-cdef-0123-456789abcdef';
const HOST = 'db.example.ap-northeast-1.rds.amazonaws.com';
const OWNER = '123456789012';
const REGION = 'ap-northeast-1';
const CA = '/var/task/certs/rds-ca.pem';
const KEY_ARN = `arn:aws:kms:${REGION}:${OWNER}:key/0123abcd-0123-4abc-8def-0123456789ab`;
const secretArn = (name: string) => `arn:aws:secretsmanager:${REGION}:${OWNER}:secret:${name}`;
const SEED = {
  awsFlowRuntimeHmacSecret: 'f'.repeat(43),
  awsLookupReadKeys: [{ generation: 1, secret: 'l'.repeat(43) }],
  awsAdminIngressVerifySecret: 'v'.repeat(43),
};

function freshEnv(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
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
    AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: KEY_ARN,
    AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled',
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

/** A restored deployment's environment: the fixture pin instead of the fresh kind. */
function restoredEnv(overrides: Record<string, string | undefined> = {}) {
  return freshEnv({
    AUTHRIM_AWS_DEPLOYMENT_KIND: undefined,
    AUTHRIM_AWS_FIXTURE_KEY: 'fresh/1/fixture.json',
    AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1',
    AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64),
    AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: undefined,
    AUTHRIM_AWS_ADMIN_AUDIT_STORE: undefined,
    ...overrides,
  });
}

const state: { runtime?: string } = {};

beforeEach(async () => {
  vi.resetModules();
  for (const fn of Object.values(h)) if (vi.isMockFunction(fn)) fn.mockReset();
  state.runtime = undefined;
  h.readFile.mockImplementation(async (path: string) => {
    if (path === CA) return '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    throw new Error('ENOENT');
  });
  h.withLock.mockImplementation(
    async (_url: string, _id: string, run: (admin: unknown) => Promise<unknown>) =>
      run({ tag: 'master' })
  );
  h.inspectTargets.mockResolvedValue({ databases: [], roles: [] });
  h.initDatabases.mockResolvedValue([]);
  h.loadMigrations.mockImplementation(async (family: string) => ({ digest: family }));
  h.coreAdapter.mockImplementation(() => ({ close: h.close }));
  h.openTenant.mockImplementation(() => ({ context: { tag: 'context' }, close: h.close }));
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
        SecretString: JSON.stringify(SEED),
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

const BOOTSTRAP = {
  action: 'tenant-bootstrap',
  tenantId: 'default',
  layout: { issuerOrigin: 'https://id.example.test', loginUiOrigin: 'https://login.example.test' },
  tokenFamilyId: 'AbCdEfGhIjKlMnOpQrStUv',
};

describe('tenant runtime action events', () => {
  it('parses the three actions with exactly their keys', () => {
    expect(mod.parseMaintenanceAction(BOOTSTRAP)).toEqual({
      action: 'tenant-bootstrap',
      tenant: BOOTSTRAP,
    });
    for (const action of ['tenant-enable', 'tenant-status'])
      expect(mod.parseMaintenanceAction({ action, tenantId: 'default' })).toEqual({
        action,
        tenant: { action, tenantId: 'default' },
      });
  });

  it.each([
    ['no tenant', { action: 'tenant-status' }],
    ['another tenant', { action: 'tenant-enable', tenantId: 'other' }],
    ['an unknown key', { ...BOOTSTRAP, force: true }],
    ['no layout', { action: 'tenant-bootstrap', tenantId: 'default', tokenFamilyId: 'x' }],
  ])('refuses %s', (_label, event) => {
    expect(() => mod.parseMaintenanceAction(event)).toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });
});

describe('tenant runtime actions', () => {
  it('refuses a restored deployment by name, before any secret access', async () => {
    for (const event of [BOOTSTRAP, { action: 'tenant-enable', tenantId: 'default' }])
      await expect(run(event, restoredEnv())).rejects.toThrow(
        new RegExp(
          `^aws_database_maintenance_failed:${event.action}:aws_tenant_bootstrap_fresh_only$`,
          'u'
        )
      );
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ['the KMS key', { AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: undefined }],
    ['the admin audit log store', { AUTHRIM_AWS_ADMIN_AUDIT_STORE: undefined }],
  ])('refuses without %s, by name, before any secret access', async (_label, overrides) => {
    await expect(run(BOOTSTRAP, freshEnv(overrides))).rejects.toThrow(
      /^aws_database_maintenance_failed:tenant-bootstrap:aws_tenant_bootstrap_prerequisites_missing$/u
    );
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ['settings', true, false, false],
    ['users', true, true, true],
    ['users', false, true, false],
  ])(
    'tells a tenant action what the serving runtime can do (%s, relay %s)',
    async (profile, relay, provisionsAccounts, reachesExternalProviders) => {
      const env = freshEnv({
        AUTHRIM_AWS_CONTROL_DATABASE: 'enabled',
        AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: profile,
        ...(relay ? { AUTHRIM_AWS_EGRESS_RELAY: 'enabled' } : {}),
      });
      await run({ action: 'initialize' }, env);
      h.runTenant.mockResolvedValue({ tenantId: 'default', phase: 'enabled', readiness: 'ready' });
      await run({ action: 'tenant-status', tenantId: 'default' }, env);
      expect(h.openTenant.mock.calls[0][0]).toMatchObject({
        signIn: { provisionsAccounts, reachesExternalProviders },
      });
    }
  );

  it('runs over the owners and the tenant runtime readers, and closes them', async () => {
    await run({ action: 'initialize' });
    h.runTenant.mockResolvedValue({ tenantId: 'default', phase: 'enabled', changed: true });
    await expect(run({ action: 'tenant-enable', tenantId: 'default' })).resolves.toEqual({
      tenantId: 'default',
      phase: 'enabled',
      changed: true,
    });
    const runtime = JSON.parse(state.runtime ?? '{}') as Record<string, string>;
    const opened = h.openTenant.mock.calls[0][0] as Record<string, unknown> & {
      readers: { coreEndUser: { user: string }; settingsReader: { user: string } };
    };
    expect(opened).toMatchObject({
      tenantId: 'default',
      coreOwnerUrl: runtime.coreDatabaseOwnerUrl ?? expect.any(String),
      adminOwnerUrl: runtime.adminDatabaseOwnerUrl,
      kmsKeyArn: KEY_ARN,
    });
    expect(new URL(opened.coreOwnerUrl as string).username).toBe('authrim_dr_runtime_core');
    expect(new URL(opened.adminOwnerUrl as string).username).toBe('authrim_dr_runtime_admin');
    expect(opened.readers.coreEndUser.user).toBe('authrim_dr_runtime_core_end_user');
    expect(opened.readers.settingsReader.user).toBe('authrim_dr_runtime_admin_settings_reader');
    expect(h.runTenant).toHaveBeenCalledWith(
      { tag: 'context' },
      { action: 'tenant-enable', tenantId: 'default' }
    );
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it('reports a named failure by its code and hides any other', async () => {
    await run({ action: 'initialize' });
    const tenant = await import('./tenant-bootstrap');
    // The class the handler's module graph uses (the graph is re-imported for every test).
    const readiness = h.refs.readiness as typeof import('../tenant/tenant-readiness');
    h.runTenant.mockRejectedValue(new tenant.TenantBootstrapError('aws_tenant_layout_immutable'));
    await expect(run(BOOTSTRAP)).rejects.toThrow(
      /^aws_database_maintenance_failed:tenant-bootstrap:aws_tenant_layout_immutable$/u
    );
    h.runTenant.mockRejectedValue(
      new readiness.TenantReadinessError('aws_login_flow_profile_unsupported')
    );
    await expect(run({ action: 'tenant-enable', tenantId: 'default' })).rejects.toThrow(
      /^aws_database_maintenance_failed:tenant-enable:aws_login_flow_profile_unsupported$/u
    );
    h.runTenant.mockRejectedValue(new Error('password=secret'));
    await expect(run(BOOTSTRAP)).rejects.toThrow(
      /^aws_database_maintenance_failed:tenant-bootstrap$/u
    );
    expect(h.close).toHaveBeenCalledTimes(3);
  });
});
