// The maintenance handler's signing-key actions: the strict event parser, the KMS key setting
// (fresh environments only, a key ARN of this account and Region), the refusals before any secret
// access, and the dispatch to the core database owner with a response of tenant, change,
// revisions, purposes and kids only. The AWS SDK, the CA file, the SQL helpers and the signing-key
// operations are stand-ins.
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
  const refs: { keyStateStore?: object } = {};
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

describe('signing-key action events', () => {
  it('parses the two actions with exactly their keys', () => {
    expect(
      mod.parseMaintenanceAction({ action: 'initialize-signing-keys', tenantId: 'default' })
    ).toEqual({
      action: 'initialize-signing-keys',
      signingKeys: { action: 'initialize-signing-keys', tenantId: 'default' },
    });
    expect(
      mod.parseMaintenanceAction({
        action: 'rotate-signing-keys',
        tenantId: 'default',
        mode: 'routine',
      }).signingKeys
    ).toEqual({ action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine' });
    expect(
      mod.parseMaintenanceAction({
        action: 'rotate-signing-keys',
        tenantId: 'default',
        mode: 'emergency',
        purposes: ['rsa', 'oidcEs256'],
        reason: 'suspected key exposure',
      }).signingKeys
    ).toEqual({
      action: 'rotate-signing-keys',
      tenantId: 'default',
      mode: 'emergency',
      purposes: ['rsa', 'oidcEs256'],
      reason: 'suspected key exposure',
    });
  });

  it.each([
    ['no tenant', { action: 'initialize-signing-keys' }],
    ['an unknown key', { action: 'initialize-signing-keys', tenantId: 'default', mode: 'routine' }],
    ['an invalid tenant', { action: 'initialize-signing-keys', tenantId: 'Default' }],
    ['a long tenant', { action: 'initialize-signing-keys', tenantId: 'a'.repeat(64) }],
    ['a rotation without a mode', { action: 'rotate-signing-keys', tenantId: 'default' }],
    ['a bad mode', { action: 'rotate-signing-keys', tenantId: 'default', mode: 'normal' }],
    [
      'an unknown rotation key',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine', force: true },
    ],
    [
      'an emergency without a reason',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'emergency' },
    ],
    [
      'an empty reason',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'emergency', reason: '' },
    ],
    [
      'a reason with a control character',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'emergency', reason: 'a\nb' },
    ],
    [
      'a reason with surrounding spaces',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'emergency', reason: ' x ' },
    ],
    [
      'a long reason',
      {
        action: 'rotate-signing-keys',
        tenantId: 'default',
        mode: 'emergency',
        reason: 'x'.repeat(201),
      },
    ],
    [
      'an unknown purpose',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine', purposes: ['vcEc'] },
    ],
    [
      'a repeated purpose',
      {
        action: 'rotate-signing-keys',
        tenantId: 'default',
        mode: 'routine',
        purposes: ['rsa', 'rsa'],
      },
    ],
    [
      'no purposes',
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine', purposes: [] },
    ],
  ])('refuses %s', (_label, event) => {
    expect(() => mod.parseMaintenanceAction(event)).toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });
});

describe('signing-key KMS key setting', () => {
  it('parses the key ARN of a fresh environment', () => {
    expect(mod.parseMaintenanceConfiguration(freshEnv()).signingKeyKmsKeyArn).toBe(KEY_ARN);
    expect(
      mod.parseMaintenanceConfiguration(
        freshEnv({ AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: undefined })
      )
    ).not.toHaveProperty('signingKeyKmsKeyArn');
  });

  it.each([
    ['an alias', `arn:aws:kms:${REGION}:${OWNER}:alias/authrim`],
    ['another Region', KEY_ARN.replace(REGION, 'us-east-1')],
    ['another account', KEY_ARN.replace(OWNER, '210987654321')],
    ['a bare key id', '0123abcd-0123-4abc-8def-0123456789ab'],
  ])('refuses %s', (_label, value) => {
    expect(() =>
      mod.parseMaintenanceConfiguration(freshEnv({ AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: value }))
    ).toThrow('aws_maintenance_configuration_invalid');
  });

  it('refuses the setting for a restored deployment', () => {
    expect(mod.parseMaintenanceConfiguration(restoredEnv())).not.toHaveProperty(
      'signingKeyKmsKeyArn'
    );
    expect(() =>
      mod.parseMaintenanceConfiguration(
        restoredEnv({ AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: KEY_ARN })
      )
    ).toThrow('aws_maintenance_configuration_invalid');
  });
});

describe('signing-key actions', () => {
  const initializeEvent = { action: 'initialize-signing-keys', tenantId: 'default' };

  it('refuses without the KMS key, by name, before any secret access', async () => {
    for (const event of [
      initializeEvent,
      { action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine' },
    ]) {
      await expect(
        run(event, freshEnv({ AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: undefined }))
      ).rejects.toThrow(
        new RegExp(
          `^aws_database_maintenance_failed:${event.action}:aws_signing_keys_kms_key_not_configured$`,
          'u'
        )
      );
    }
    expect(h.send).not.toHaveBeenCalled();
  });

  it('refuses a restored deployment before any secret access', async () => {
    await expect(run(initializeEvent, restoredEnv())).rejects.toThrow(
      /^aws_database_maintenance_failed:validate$/u
    );
    expect(h.send).not.toHaveBeenCalled();
  });

  it('initializes on the core database owner and returns kids and revisions only', async () => {
    await run({ action: 'initialize' });
    h.initializeSigningKeys.mockResolvedValue({
      tenantId: 'default',
      changed: true,
      previousRevision: null,
      revision: 1,
      created: [{ purpose: 'rsa', kid: 'key-1' }],
    });
    await expect(run(initializeEvent)).resolves.toEqual({
      tenantId: 'default',
      changed: true,
      previousRevision: null,
      revision: 1,
      created: [{ purpose: 'rsa', kid: 'key-1' }],
    });
    const runtime = JSON.parse(state.runtime ?? '{}') as { coreDatabaseUrl: string };
    expect(h.coreAdapter).toHaveBeenCalledWith(runtime.coreDatabaseUrl);
    expect(new URL(runtime.coreDatabaseUrl).username).toBe('authrim_dr_runtime_core');
    const call = h.initializeSigningKeys.mock.calls[0][0] as Record<string, unknown>;
    expect(call.tenantId).toBe('default');
    expect(call.adapter).toEqual({ close: h.close });
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it('rotates with the parsed mode, purposes and reason', async () => {
    await run({ action: 'initialize' });
    h.rotateSigningKeys.mockResolvedValue({
      tenantId: 'default',
      changed: true,
      mode: 'emergency',
      previousRevision: 1,
      revision: 2,
      rotated: [{ purpose: 'rsa', newKid: 'key-2', previousKid: 'key-1' }],
      tombstoned: [],
    });
    await expect(
      run({
        action: 'rotate-signing-keys',
        tenantId: 'default',
        mode: 'emergency',
        purposes: ['rsa'],
        reason: 'incident 42',
      })
    ).resolves.toEqual({
      tenantId: 'default',
      changed: true,
      previousRevision: 1,
      revision: 2,
      rotated: [{ purpose: 'rsa', newKid: 'key-2', previousKid: 'key-1' }],
      tombstoned: [],
    });
    expect(h.rotateSigningKeys.mock.calls[0][0]).toMatchObject({
      tenantId: 'default',
      mode: 'emergency',
      purposes: ['rsa'],
      reason: 'incident 42',
    });
  });

  it('reports a lost race by name and hides any other failure', async () => {
    await run({ action: 'initialize' });
    // The class the handler's module graph uses (the graph is re-imported for every test).
    const store = h.refs.keyStateStore as typeof import('../keys/key-state-store');
    h.rotateSigningKeys.mockRejectedValue(new store.KeyStateConflictError());
    const event = { action: 'rotate-signing-keys', tenantId: 'default', mode: 'routine' };
    await expect(run(event)).rejects.toThrow(
      /^aws_database_maintenance_failed:rotate-signing-keys:aws_signing_keys_conflict$/u
    );
    h.rotateSigningKeys.mockRejectedValue(new Error('password=secret'));
    await expect(run(event)).rejects.toThrow(
      /^aws_database_maintenance_failed:rotate-signing-keys$/u
    );
    expect(h.close).toHaveBeenCalledTimes(2);
  });
});
