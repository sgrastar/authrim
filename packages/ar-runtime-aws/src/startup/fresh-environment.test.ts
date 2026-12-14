// The fresh-environment deployment kind: its location, its manifest (accept/refuse matrix, no
// mixing with the restored-tenant manifest), the asset loader (only the restricted and reader URLs
// are handed on) and the loader (only those URLs ever reach createDatabase).
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { canonicalRestoreJson } from '../import/restore-evidence';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';
import { loadAwsFreshEnvironmentDeployment, type AwsAssetReader } from './aws-assets';
import {
  parseAwsDeploymentKind,
  parseAwsFreshEnvironmentLocation,
  parseAwsFreshEnvironmentManifest,
  parseAwsSamlDeploymentLocation,
  parseAwsSamlDeploymentManifest,
  type AwsFreshEnvironmentLocation,
} from './deployment-config';
import {
  loadAwsFreshEnvironment,
  type LoadAwsFreshEnvironmentInput,
} from './load-fresh-environment';

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const ADMIN = 'https://admin.example.test';
const adminApi = { profile: 'm0_setup', mode: 'read_only', origin: ADMIN } as const;
const freshManifest = () => ({
  kind: 'fresh_environment',
  formatVersion: 1,
  environmentName: 'aws-fresh',
  adminApi: { ...adminApi },
});
const url = (user: string, database: string) =>
  `postgres://${user}:secret@db.example.test/${database}?sslmode=verify-full`;
const secret = {
  formatVersion: 1,
  tenantId: 'default',
  backupPassphrase: 'synthetic-backup-passphrase',
  coreDatabaseUrl: url('authrim_core', 'authrim_core'),
  piiDatabaseUrl: url('authrim_pii', 'authrim_pii'),
  stateDatabaseUrl: url('authrim_state', 'authrim_state'),
  adminDatabaseUrl: url('authrim_admin_runtime', 'authrim_admin'),
  adminDatabaseOwnerUrl: url('authrim_admin', 'authrim_admin'),
  adminCoreDatabaseUrl: url('authrim_core_reader', 'authrim_core'),
  adminPiiDatabaseUrl: url('authrim_pii_reader', 'authrim_pii'),
  loggingCursorHmacSecret: 'C'.repeat(43),
  adminIngressVerifySecret: 'V'.repeat(43),
  flowHmacSecret: 'synthetic-flow-key-with-at-least-32-bytes',
  lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
};
const OWNER_URLS = [
  secret.coreDatabaseUrl,
  secret.piiDatabaseUrl,
  secret.adminDatabaseOwnerUrl,
] as const;

const environment = {
  AWS_REGION: 'ap-northeast-1',
  AUTHRIM_AWS_DEPLOYMENT_KIND: 'fresh_environment',
  AUTHRIM_AWS_RUNTIME_SECRET_ARN:
    'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:test-abcdef',
  AUTHRIM_AWS_RUNTIME_SECRET_VERSION_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  AUTHRIM_AWS_MANIFEST_BUCKET: 'authrim-test-assets',
  AUTHRIM_AWS_BUCKET_OWNER: '123456789012',
  AUTHRIM_AWS_MANIFEST_KEY: 'manifest.json',
  AUTHRIM_AWS_MANIFEST_VERSION_ID: 'manifest-version',
  AUTHRIM_AWS_MANIFEST_SHA256: 'a'.repeat(64),
};

describe('deployment kind and location', () => {
  it('is a restored tenant when unset, fresh only for the exact value', () => {
    expect(parseAwsDeploymentKind({})).toBe('restored_tenant');
    expect(parseAwsDeploymentKind({ AUTHRIM_AWS_DEPLOYMENT_KIND: 'fresh_environment' })).toBe(
      'fresh_environment'
    );
    for (const value of ['', 'restored_tenant', 'Fresh_Environment', 'fresh'])
      expect(() => parseAwsDeploymentKind({ AUTHRIM_AWS_DEPLOYMENT_KIND: value })).toThrow(
        'aws_deployment_config_invalid'
      );
  });

  it('reads a fresh location without an issuer and refuses one that names an issuer', () => {
    expect(parseAwsFreshEnvironmentLocation(environment)).toEqual({
      region: 'ap-northeast-1',
      secretArn: environment.AUTHRIM_AWS_RUNTIME_SECRET_ARN,
      secretVersionId: environment.AUTHRIM_AWS_RUNTIME_SECRET_VERSION_ID,
      bucket: 'authrim-test-assets',
      bucketOwner: '123456789012',
      manifestKey: 'manifest.json',
      manifestVersionId: 'manifest-version',
      manifestSha256: 'a'.repeat(64),
    });
    expect(() =>
      parseAwsFreshEnvironmentLocation({
        ...environment,
        AUTHRIM_AWS_ISSUER_ORIGIN: 'https://tenant.example.test',
      })
    ).toThrow('aws_deployment_config_invalid');
    const { AUTHRIM_AWS_DEPLOYMENT_KIND: _kind, ...restored } = environment;
    expect(() => parseAwsFreshEnvironmentLocation(restored)).toThrow(
      'aws_deployment_config_invalid'
    );
  });

  it('refuses the fresh kind in the restored-tenant location parser', () => {
    expect(() =>
      parseAwsSamlDeploymentLocation({
        ...environment,
        AUTHRIM_AWS_ISSUER_ORIGIN: 'https://tenant.example.test',
      })
    ).toThrow('aws_deployment_config_invalid');
  });
});

describe('parseAwsFreshEnvironmentManifest', () => {
  const parse = (value: unknown) => parseAwsFreshEnvironmentManifest(JSON.stringify(value));

  it('accepts exactly the fresh shape', () => {
    expect(parse(freshManifest())).toEqual(freshManifest());
    expect(
      parse({ ...freshManifest(), adminApi: { ...adminApi, profile: 'm0' } }).adminApi
    ).toEqual({ ...adminApi, profile: 'm0' });
  });

  it.each([
    ['no adminApi', (m: Record<string, unknown>) => delete m.adminApi],
    ['no kind', (m: Record<string, unknown>) => delete m.kind],
    ['no environmentName', (m: Record<string, unknown>) => delete m.environmentName],
    ['another kind', (m: Record<string, unknown>) => (m.kind = 'restored_tenant')],
    ['another format', (m: Record<string, unknown>) => (m.formatVersion = 2)],
    ['an unknown key', (m: Record<string, unknown>) => (m.extra = true)],
    ['restored evidence', (m: Record<string, unknown>) => (m.evidence = {})],
    ['a restored backup', (m: Record<string, unknown>) => (m.backup = {})],
    ['a supplement', (m: Record<string, unknown>) => (m.supplement = {})],
    ['SAML entity ids', (m: Record<string, unknown>) => (m.spEntityIds = ['https://sp'])],
    ['a destination UI', (m: Record<string, unknown>) => (m.destinationUi = {})],
    ['a replication writer', (m: Record<string, unknown>) => (m.replicationWriter = {})],
    ['an invalid name', (m: Record<string, unknown>) => (m.environmentName = 'bad name')],
    [
      'a read_write mode',
      (m: Record<string, unknown>) => (m.adminApi = { ...adminApi, mode: 'read_write' }),
    ],
    [
      'an http origin',
      (m: Record<string, unknown>) =>
        (m.adminApi = { ...adminApi, origin: 'http://admin.example.test' }),
    ],
  ])('refuses %s', (_name, mutate) => {
    const value = freshManifest() as Record<string, unknown>;
    mutate(value);
    expect(() => parse(value)).toThrow('aws_deployment_config_invalid');
  });

  it('refuses a non-object and non-JSON document', () => {
    for (const raw of ['null', '[]', '"fresh"', '{', ''])
      expect(() => parseAwsFreshEnvironmentManifest(raw)).toThrow('aws_deployment_config_invalid');
  });

  it('never mixes with the restored-tenant manifest', () => {
    expect(() => parseAwsSamlDeploymentManifest(JSON.stringify(freshManifest()))).toThrow(
      'aws_deployment_config_invalid'
    );
  });
});

function assets(manifestValue: unknown = freshManifest(), secretValue: unknown = secret) {
  const manifestBytes = new TextEncoder().encode(
    typeof manifestValue === 'string' ? manifestValue : canonicalRestoreJson(manifestValue)
  );
  const location: AwsFreshEnvironmentLocation = {
    region: 'ap-northeast-1',
    bucket: 'authrim-test-assets',
    bucketOwner: '123456789012',
    secretArn: environment.AUTHRIM_AWS_RUNTIME_SECRET_ARN,
    secretVersionId: environment.AUTHRIM_AWS_RUNTIME_SECRET_VERSION_ID,
    manifestKey: 'manifest.json',
    manifestVersionId: 'manifest-version',
    manifestSha256: sha(manifestBytes),
  };
  const reader: AwsAssetReader = {
    getSecret: vi.fn(async () => ({
      arn: location.secretArn,
      versionId: location.secretVersionId,
      value: JSON.stringify(secretValue),
    })),
    getObject: vi.fn(async (input: Parameters<AwsAssetReader['getObject']>[0]) => {
      if (input.key !== location.manifestKey || input.versionId !== location.manifestVersionId)
        throw new Error('unexpected_object');
      return {
        versionId: location.manifestVersionId,
        size: manifestBytes.length,
        body: (async function* () {
          yield manifestBytes;
        })(),
        close: () => undefined,
      };
    }),
    close: () => undefined,
  };
  const loaded = { platformAdmin: { tenantId: 'default' }, close: async () => undefined };
  const loadEnvironment = vi.fn(async (_input: LoadAwsFreshEnvironmentInput) => loaded);
  return { location, reader, loadEnvironment, loaded };
}

describe('loadAwsFreshEnvironmentDeployment', () => {
  it('hands on the restricted, reader and state URLs only, for the platform tenant', async () => {
    const value = assets();
    const result = await loadAwsFreshEnvironmentDeployment(
      value as unknown as Parameters<typeof loadAwsFreshEnvironmentDeployment>[0]
    );
    expect(result).toBe(value.loaded);
    const input = value.loadEnvironment.mock.calls[0][0];
    expect(input).toEqual({
      environmentName: 'aws-fresh',
      adminApi: {
        config: adminApi,
        adminDatabaseUrl: secret.adminDatabaseUrl,
        adminCoreDatabaseUrl: secret.adminCoreDatabaseUrl,
        adminPiiDatabaseUrl: secret.adminPiiDatabaseUrl,
        loggingCursorHmacSecret: secret.loggingCursorHmacSecret,
      },
      state: { connectionString: secret.stateDatabaseUrl },
      lookupReadKeys: secret.lookupReadKeys,
      ingress: { originVerifySecret: secret.adminIngressVerifySecret },
    });
    const serialized = JSON.stringify(input);
    for (const owner of OWNER_URLS) expect(serialized).not.toContain(owner);
    expect(serialized).not.toContain(secret.backupPassphrase);
    expect(serialized).not.toContain(secret.flowHmacSecret);
  });

  it.each([
    ['a restored-tenant manifest', { formatVersion: 1, environmentName: 'x' }, secret],
    ['a non-canonical manifest', JSON.stringify(freshManifest(), null, 2), secret],
    ['a secret of another tenant', freshManifest(), { ...secret, tenantId: 'tenant-a' }],
    [
      'a replication writer secret',
      freshManifest(),
      { ...secret, replicationWriterSecret: 'a'.repeat(64) },
    ],
    ['no Admin runtime URL', freshManifest(), { ...secret, adminDatabaseUrl: undefined }],
    ['no Core reader URL', freshManifest(), { ...secret, adminCoreDatabaseUrl: undefined }],
    ['no PII reader URL', freshManifest(), { ...secret, adminPiiDatabaseUrl: undefined }],
    ['no cursor secret', freshManifest(), { ...secret, loggingCursorHmacSecret: undefined }],
    ['no ingress secret', freshManifest(), { ...secret, adminIngressVerifySecret: undefined }],
    [
      'a short ingress secret',
      freshManifest(),
      { ...secret, adminIngressVerifySecret: 'V'.repeat(42) },
    ],
    [
      'a Core reader that is the owner',
      freshManifest(),
      { ...secret, adminCoreDatabaseUrl: secret.coreDatabaseUrl },
    ],
    [
      'an Admin runtime URL of the owner',
      freshManifest(),
      { ...secret, adminDatabaseUrl: secret.adminDatabaseOwnerUrl },
    ],
    [
      'an Admin runtime URL of the state owner',
      freshManifest(),
      { ...secret, adminDatabaseUrl: url('authrim_state', 'authrim_admin') },
    ],
    [
      'a reader URL on the Admin database',
      freshManifest(),
      { ...secret, adminPiiDatabaseUrl: url('authrim_pii_reader', 'authrim_admin') },
    ],
  ])('refuses %s', async (_name, manifestValue, secretValue) => {
    const value = assets(manifestValue, JSON.parse(JSON.stringify(secretValue)));
    await expect(
      loadAwsFreshEnvironmentDeployment(
        value as unknown as Parameters<typeof loadAwsFreshEnvironmentDeployment>[0]
      )
    ).rejects.toThrow('aws_deployment_load_failed');
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });

  it('refuses a manifest whose bytes are not the pinned ones', async () => {
    const value = assets();
    value.location.manifestSha256 = 'b'.repeat(64);
    await expect(
      loadAwsFreshEnvironmentDeployment(
        value as unknown as Parameters<typeof loadAwsFreshEnvironmentDeployment>[0]
      )
    ).rejects.toThrow('aws_deployment_load_failed');
    expect(value.reader.getSecret).not.toHaveBeenCalled();
  });
});

/** The AWS runtime state schema's required columns, as assertAwsRuntimeSchemaReady checks them. */
const STATE_COLUMNS: Record<string, string[]> = {
  authrim_aws_account_auth_state: ['tenant_id', 'user_id', 'lifecycle', 'revoked_after_ms'],
  authrim_aws_passkey_counters: ['tenant_id', 'user_id', 'credential_id', 'counter'],
  authrim_aws_transient_state: ['tenant_id', 'kind', 'id', 'expires_at_ms'],
  authrim_aws_rate_limit_counters: ['scope_kind', 'scope_id', 'key_hash', 'request_count'],
  authrim_aws_replay_jtis: ['tenant_id', 'key_hash', 'expires_at_ms'],
  authrim_aws_audit_events: ['tenant_id', 'id', 'payload'],
  authrim_aws_saml_persistent_nameids: ['tenant_id', 'registry_key', 'value_json'],
  authrim_aws_authorization_codes: ['tenant_id', 'code_sha256', 'expires_at_ms'],
  authrim_aws_restore_activations: ['tenant_id', 'restore_id', 'status', 'evidence_sha256'],
};

function loaderHarness(options: { seeded?: boolean; stateReady?: boolean } = {}) {
  const seeded = options.seeded ?? true;
  const opened: Array<DatabaseAdapter & { url: string; close: ReturnType<typeof vi.fn> }> = [];
  const createDatabase = vi.fn((connectionString: string) => {
    const db = {
      url: connectionString,
      getType: () => 'postgres',
      queryOne: vi.fn(async (_sql: string, params: unknown[]) =>
        seeded ? { id: params[0] } : null
      ),
      query: vi.fn(async () => []),
      close: vi.fn(async () => undefined),
    } as unknown as DatabaseAdapter & { url: string; close: ReturnType<typeof vi.fn> };
    opened.push(db);
    return db;
  });
  const end = vi.fn(async () => undefined);
  const createStateDb = vi.fn(
    (_connectionString: string) =>
      ({
        query: vi.fn(async () => ({
          rows:
            options.stateReady === false
              ? []
              : Object.entries(STATE_COLUMNS).flatMap(([table_name, columns]) =>
                  columns.map((column_name) => ({ table_name, column_name }))
                ),
          rowCount: null,
        })),
        end,
      }) as unknown as PostgresQueryClient & { end(): Promise<void> }
  );
  const input: LoadAwsFreshEnvironmentInput = {
    environmentName: 'aws-fresh',
    adminApi: {
      config: adminApi,
      adminDatabaseUrl: secret.adminDatabaseUrl,
      adminCoreDatabaseUrl: secret.adminCoreDatabaseUrl,
      adminPiiDatabaseUrl: secret.adminPiiDatabaseUrl,
      loggingCursorHmacSecret: secret.loggingCursorHmacSecret,
    },
    state: { connectionString: secret.stateDatabaseUrl },
    lookupReadKeys: secret.lookupReadKeys,
    ingress: { originVerifySecret: secret.adminIngressVerifySecret },
  };
  return { input, createDatabase, createStateDb, opened, end };
}

describe('loadAwsFreshEnvironment', () => {
  it('opens only the restricted Admin role and the two readers, and checks readiness at startup', async () => {
    const harness = loaderHarness();
    const loaded = await loadAwsFreshEnvironment(harness.input, harness);
    expect(harness.createDatabase.mock.calls.map(([value]) => value)).toEqual([
      secret.adminDatabaseUrl,
      secret.adminCoreDatabaseUrl,
      secret.adminPiiDatabaseUrl,
    ]);
    for (const owner of OWNER_URLS) expect(harness.createDatabase).not.toHaveBeenCalledWith(owner);
    expect(harness.createStateDb).toHaveBeenCalledWith(secret.stateDatabaseUrl);
    expect(loaded.platformAdmin.tenantId).toBe('default');
    expect(loaded.platformAdmin.admin.config).toEqual(adminApi);
    expect(loaded.platformAdmin.ingress).toEqual({
      originVerifySecret: secret.adminIngressVerifySecret,
    });
    const env = loaded.platformAdmin.admin.env() as unknown as Record<string, unknown>;
    expect(env.DEFAULT_TENANT_ID).toBe('default');
    expect(env.ISSUER_URL).toBeUndefined();
    expect(env.DB_ADMIN).toBe(harness.opened[0]);
    expect(env.DB).toBe(harness.opened[1]);
    expect(env.ADMIN_API_READ_ONLY_SETUP_ENROLMENT).toBe('enabled');
    // The readiness probes: the platform role, the platform tenant and the PII table.
    expect(harness.opened[0].queryOne).toHaveBeenCalledWith(
      'SELECT id FROM admin_roles WHERE id = ?',
      ['role_ar_super_admin']
    );
    expect(harness.opened[1].queryOne).toHaveBeenCalledWith('SELECT id FROM tenants WHERE id = ?', [
      'default',
    ]);
    await loaded.close();
    for (const db of harness.opened) expect(db.close).toHaveBeenCalledTimes(1);
    expect(harness.end).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the admin and Core baselines are missing', { seeded: false }],
    ['the state schema is missing', { stateReady: false }],
  ])('fails closed and closes everything when %s', async (_name, options) => {
    const harness = loaderHarness(options);
    await expect(loadAwsFreshEnvironment(harness.input, harness)).rejects.toThrow(
      'aws_fresh_environment_load_failed'
    );
    for (const db of harness.opened) expect(db.close).toHaveBeenCalledTimes(1);
    expect(harness.end).toHaveBeenCalledTimes(1);
  });
});
