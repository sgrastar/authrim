// The fresh-environment deployment kind: its location, its manifest (accept/refuse matrix, no
// mixing with the restored-tenant manifest), the asset loader (only the restricted and reader URLs
// are handed on) and the loader (only those URLs ever reach createDatabase).
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { AWS_RUNTIME_SCHEMA_REQUIRED_COLUMNS } from '../import/aws-schema-bootstrap';
import { canonicalRestoreJson } from '../import/restore-evidence';
import { ADMIN_DATABASE_PROFILES } from '../maintenance/database';
import { servingRouteProfile, servingSignInCapabilities } from '../maintenance/serving-sign-in';
import { AWS_RUNTIME_STAGE, AWS_RUNTIME_STAGES } from '../stage';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';
import { loadAwsFreshEnvironmentDeployment, type AwsAssetReader } from './aws-assets';
import {
  parseAwsDeploymentKind,
  parseAwsEgressRelayFunctionArn,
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
const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const FAMILY_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const KMS_KEY = 'arn:aws:kms:ap-northeast-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const oidcBlock = (overrides: Record<string, unknown> = {}) => ({
  formatVersion: 1,
  tenantId: 'default',
  issuerOrigin: ISSUER,
  loginUiOrigin: LOGIN,
  adminUiOrigin: ADMIN,
  tokenFamilyId: FAMILY_ID,
  keyState: { kmsKeyArn: KMS_KEY },
  stage: AWS_RUNTIME_STAGE,
  ...overrides,
});
const oidcFreshManifest = (overrides: Record<string, unknown> = {}) => ({
  ...freshManifest(),
  oidc: oidcBlock(overrides),
});
/** The Lookup database (with the audit store it comes with) the publication roles connect to. */
const lookupSecrets = {
  adminAuditLogStore: generateAwsAdminAuditLogStore(),
  lookupDatabaseOwnerUrl: url('authrim_lookup', 'authrim_lookup'),
  adminLookupWriterDatabaseUrl: url('authrim_lookup_admin_writer', 'authrim_lookup'),
};
const tenantSecrets = {
  ...lookupSecrets,
  tenantCoreEndUserDatabaseUrl: url('authrim_core_end_user', 'authrim_core'),
  adminSettingsReaderDatabaseUrl: url('authrim_admin_settings_reader', 'authrim_admin'),
  tenantPiiEndUserDatabaseUrl: url('authrim_pii_end_user', 'authrim_pii'),
  tenantCoreEndUserPublicationDatabaseUrl: url('authrim_core_end_user_route', 'authrim_core'),
  tenantLookupEndUserPublicationDatabaseUrl: url('authrim_lookup_end_user_route', 'authrim_lookup'),
  adminIdentityMappingReaderDatabaseUrl: url('authrim_admin_mapping_reader', 'authrim_admin'),
  adminIdentityMappingReviewWriterDatabaseUrl: url('authrim_admin_mapping_review', 'authrim_admin'),
  loginUiProxySecret: 'P'.repeat(43),
  loginUiOriginVerifySecret: 'L'.repeat(43),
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

  it('takes the egress relay of the same account and Region only', () => {
    const location = parseAwsFreshEnvironmentLocation(environment);
    const parse = (AUTHRIM_AWS_EGRESS_RELAY_FUNCTION_ARN?: string) =>
      parseAwsEgressRelayFunctionArn({ AUTHRIM_AWS_EGRESS_RELAY_FUNCTION_ARN }, location);
    const arn = 'arn:aws:lambda:ap-northeast-1:123456789012:function:one-relay';
    expect(parse()).toBeUndefined();
    expect(parse(arn)).toBe(arn);
    for (const value of [
      '',
      'one-relay',
      `${arn}:$LATEST`,
      arn.replace('ap-northeast-1', 'us-east-1'),
      arn.replace('123456789012', '210987654321'),
    ])
      expect(() => parse(value)).toThrow('aws_deployment_config_invalid');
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

  describe('the oidc block', () => {
    it('is optional, and accepted exactly as written', () => {
      expect(parse(freshManifest()).oidc).toBeUndefined();
      expect(parse(oidcFreshManifest())).toEqual(oidcFreshManifest());
      expect(parse(oidcFreshManifest({ loginUiOrigin: ISSUER })).oidc?.loginUiOrigin).toBe(ISSUER);
      expect(parse(oidcFreshManifest({ loginUiOrigin: ADMIN })).oidc?.loginUiOrigin).toBe(ADMIN);
    });

    it.each([
      ['no formatVersion', (o: Record<string, unknown>) => delete o.formatVersion],
      ['another formatVersion', (o: Record<string, unknown>) => (o.formatVersion = 2)],
      ['another tenant', (o: Record<string, unknown>) => (o.tenantId = 'tenant-a')],
      ['no issuer', (o: Record<string, unknown>) => delete o.issuerOrigin],
      [
        'an http issuer',
        (o: Record<string, unknown>) => (o.issuerOrigin = 'http://id.example.test'),
      ],
      ['an issuer with a path', (o: Record<string, unknown>) => (o.issuerOrigin = `${ISSUER}/x`)],
      ['an issuer with a slash', (o: Record<string, unknown>) => (o.issuerOrigin = `${ISSUER}/`)],
      [
        'an issuer with credentials',
        (o: Record<string, unknown>) => (o.issuerOrigin = 'https://u:p@id.example.test'),
      ],
      [
        'a non-canonical issuer',
        (o: Record<string, unknown>) => (o.issuerOrigin = 'https://ID.example.test'),
      ],
      ['no login origin', (o: Record<string, unknown>) => delete o.loginUiOrigin],
      [
        'a login origin with a query',
        (o: Record<string, unknown>) => (o.loginUiOrigin = 'https://login.example.test?x=1'),
      ],
      ['no admin origin', (o: Record<string, unknown>) => delete o.adminUiOrigin],
      [
        'an admin origin other than the console',
        (o: Record<string, unknown>) => (o.adminUiOrigin = 'https://other.example.test'),
      ],
      ['no keyState', (o: Record<string, unknown>) => delete o.keyState],
      [
        'an unknown keyState key',
        (o: Record<string, unknown>) => (o.keyState = { kmsKeyArn: KMS_KEY, extra: 1 }),
      ],
      [
        'a key alias',
        (o: Record<string, unknown>) => (o.keyState = { kmsKeyArn: 'alias/authrim' }),
      ],
      [
        'a key ARN of another service',
        (o: Record<string, unknown>) =>
          (o.keyState = { kmsKeyArn: KMS_KEY.replace(':kms:', ':s3:') }),
      ],
      ['no stage', (o: Record<string, unknown>) => delete o.stage],
      ['an unknown stage', (o: Record<string, unknown>) => (o.stage = 'Z')],
      ['an unknown key', (o: Record<string, unknown>) => (o.extra = true)],
      ['an array', (o: Record<string, unknown>) => (o.keyState = [])],
    ])('refuses %s', (_name, mutate) => {
      const value = oidcFreshManifest();
      mutate(value.oidc);
      expect(() => parse(value)).toThrow('aws_deployment_config_invalid');
    });

    it('refuses a token family that is not configured, by its own code', () => {
      for (const tokenFamilyId of ['unset', 'short', `${FAMILY_ID},${FAMILY_ID}`, '', 7])
        expect(() => parse(oidcFreshManifest({ tokenFamilyId }))).toThrow(
          /^token_family_id_invalid$/u
        );
    });

    it('refuses a stage other than the one this build serves, by its own code', () => {
      for (const stage of AWS_RUNTIME_STAGES.filter((value) => value !== AWS_RUNTIME_STAGE))
        expect(() => parse(oidcFreshManifest({ stage }))).toThrow(/^aws_runtime_stage_mismatch$/u);
    });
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

  describe('the tenant runtime readers', () => {
    const readers = {
      ...lookupSecrets,
      tenantCoreEndUserDatabaseUrl: url('authrim_core_end_user', 'authrim_core'),
      adminSettingsReaderDatabaseUrl: url('authrim_admin_settings_reader', 'authrim_admin'),
      tenantPiiEndUserDatabaseUrl: url('authrim_pii_end_user', 'authrim_pii'),
      tenantCoreEndUserPublicationDatabaseUrl: url('authrim_core_end_user_route', 'authrim_core'),
      tenantLookupEndUserPublicationDatabaseUrl: url(
        'authrim_lookup_end_user_route',
        'authrim_lookup'
      ),
      adminIdentityMappingReaderDatabaseUrl: url('authrim_admin_mapping_reader', 'authrim_admin'),
      adminIdentityMappingReviewWriterDatabaseUrl: url(
        'authrim_admin_mapping_review',
        'authrim_admin'
      ),
    };
    const load = (secretValue: unknown) => {
      const value = assets(freshManifest(), secretValue);
      return {
        value,
        result: loadAwsFreshEnvironmentDeployment(
          value as unknown as Parameters<typeof loadAwsFreshEnvironmentDeployment>[0]
        ),
      };
    };

    it('are optional, and when stored are checked but not handed on yet', async () => {
      const without = load({ ...secret, ...lookupSecrets });
      await without.result;
      const { value, result } = load({ ...secret, ...readers });
      await result;
      expect(value.loadEnvironment.mock.calls[0][0]).toEqual(
        without.value.loadEnvironment.mock.calls[0][0]
      );
      const serialized = JSON.stringify(value.loadEnvironment.mock.calls[0][0]);
      for (const [key, stored] of Object.entries(readers))
        if (
          key.startsWith('tenant') ||
          key.startsWith('adminSettings') ||
          key.startsWith('adminIdentityMapping')
        )
          expect(serialized).not.toContain(stored);
    });

    it.each([
      [
        'only the end-user role',
        { ...lookupSecrets, tenantCoreEndUserDatabaseUrl: readers.tenantCoreEndUserDatabaseUrl },
      ],
      [
        'the seven without the Lookup database',
        {
          ...readers,
          lookupDatabaseOwnerUrl: undefined,
          adminLookupWriterDatabaseUrl: undefined,
        },
      ],
      [
        'the three readers without the publication roles',
        {
          ...readers,
          tenantCoreEndUserPublicationDatabaseUrl: undefined,
          tenantLookupEndUserPublicationDatabaseUrl: undefined,
        },
      ],
      [
        'a Core publication role that is the Core end-user role',
        {
          ...readers,
          tenantCoreEndUserPublicationDatabaseUrl: readers.tenantCoreEndUserDatabaseUrl,
        },
      ],
      [
        'a Core publication role on the Lookup database',
        {
          ...readers,
          tenantCoreEndUserPublicationDatabaseUrl: url(
            'authrim_core_end_user_route',
            'authrim_lookup'
          ),
        },
      ],
      [
        'a Lookup publication role that is the Lookup writer',
        {
          ...readers,
          tenantLookupEndUserPublicationDatabaseUrl: lookupSecrets.adminLookupWriterDatabaseUrl,
        },
      ],
      [
        'a Lookup publication role that is the Lookup owner',
        {
          ...readers,
          tenantLookupEndUserPublicationDatabaseUrl: lookupSecrets.lookupDatabaseOwnerUrl,
        },
      ],
      [
        'a Lookup publication role on the Core database',
        {
          ...readers,
          tenantLookupEndUserPublicationDatabaseUrl: url(
            'authrim_lookup_end_user_route',
            'authrim_core'
          ),
        },
      ],
      [
        'only the settings reader',
        { adminSettingsReaderDatabaseUrl: readers.adminSettingsReaderDatabaseUrl },
      ],
      [
        'only the PII end-user role',
        { tenantPiiEndUserDatabaseUrl: readers.tenantPiiEndUserDatabaseUrl },
      ],
      [
        'the Core and Admin readers without the PII end-user role',
        {
          tenantCoreEndUserDatabaseUrl: readers.tenantCoreEndUserDatabaseUrl,
          adminSettingsReaderDatabaseUrl: readers.adminSettingsReaderDatabaseUrl,
        },
      ],
      [
        'a PII end-user role that is the PII owner',
        { ...readers, tenantPiiEndUserDatabaseUrl: secret.piiDatabaseUrl },
      ],
      [
        'a PII end-user role that is the PII reader',
        { ...readers, tenantPiiEndUserDatabaseUrl: secret.adminPiiDatabaseUrl },
      ],
      [
        'a PII end-user role on the Core database',
        { ...readers, tenantPiiEndUserDatabaseUrl: url('authrim_pii_end_user', 'authrim_core') },
      ],
      [
        'one user for the PII end-user role and the Core end-user role',
        {
          ...readers,
          tenantCoreEndUserDatabaseUrl: url('authrim_shared', 'authrim_core'),
          tenantPiiEndUserDatabaseUrl: url('authrim_shared', 'authrim_pii'),
        },
      ],
      [
        'a PII end-user URL without TLS verification',
        {
          ...readers,
          tenantPiiEndUserDatabaseUrl:
            'postgres://authrim_pii_end_user:secret@db.example.test/authrim_pii',
        },
      ],
      [
        'an end-user role that is the Core owner',
        { ...readers, tenantCoreEndUserDatabaseUrl: secret.coreDatabaseUrl },
      ],
      [
        'a settings reader that is the Admin owner',
        { ...readers, adminSettingsReaderDatabaseUrl: secret.adminDatabaseOwnerUrl },
      ],
      [
        'an end-user role that is the Core reader',
        { ...readers, tenantCoreEndUserDatabaseUrl: secret.adminCoreDatabaseUrl },
      ],
      [
        'a settings reader that is the Admin runtime role',
        { ...readers, adminSettingsReaderDatabaseUrl: secret.adminDatabaseUrl },
      ],
      [
        'the five without the identity mapping roles',
        {
          ...readers,
          adminIdentityMappingReaderDatabaseUrl: undefined,
          adminIdentityMappingReviewWriterDatabaseUrl: undefined,
        },
      ],
      [
        'a mapping reader that is the settings reader',
        {
          ...readers,
          adminIdentityMappingReaderDatabaseUrl: readers.adminSettingsReaderDatabaseUrl,
        },
      ],
      [
        'one user for the two identity mapping roles',
        {
          ...readers,
          adminIdentityMappingReviewWriterDatabaseUrl:
            readers.adminIdentityMappingReaderDatabaseUrl,
        },
      ],
      [
        'a mapping review writer on the Core database',
        {
          ...readers,
          adminIdentityMappingReviewWriterDatabaseUrl: url(
            'authrim_admin_mapping_review',
            'authrim_core'
          ),
        },
      ],
      [
        'a mapping reader that is the Admin runtime role',
        { ...readers, adminIdentityMappingReaderDatabaseUrl: secret.adminDatabaseUrl },
      ],
      [
        'one user for both',
        {
          tenantCoreEndUserDatabaseUrl: url('authrim_tenant_reader', 'authrim_core'),
          adminSettingsReaderDatabaseUrl: url('authrim_tenant_reader', 'authrim_admin'),
        },
      ],
      [
        'an end-user role on the Admin database',
        { ...readers, tenantCoreEndUserDatabaseUrl: url('authrim_core_end_user', 'authrim_admin') },
      ],
      [
        'a settings reader on the Core database',
        {
          ...readers,
          adminSettingsReaderDatabaseUrl: url('authrim_admin_settings_reader', 'authrim_core'),
        },
      ],
      [
        'a URL without TLS verification',
        {
          ...readers,
          tenantCoreEndUserDatabaseUrl:
            'postgres://authrim_core_end_user:secret@db.example.test/authrim_core',
        },
      ],
    ])('refuses %s', async (_name, extra) => {
      const { value, result } = load(JSON.parse(JSON.stringify({ ...secret, ...extra })));
      await expect(result).rejects.toThrow('aws_deployment_load_failed');
      expect(value.loadEnvironment).not.toHaveBeenCalled();
    });
  });

  describe('the tenant runtime', () => {
    const load = (manifestValue: unknown, secretValue: unknown) => {
      const value = assets(manifestValue, JSON.parse(JSON.stringify(secretValue)));
      return {
        value,
        result: loadAwsFreshEnvironmentDeployment(
          value as unknown as Parameters<typeof loadAwsFreshEnvironmentDeployment>[0]
        ),
      };
    };

    it('hands on the oidc block with the seven roles, the flow key and the login UI secret', async () => {
      const { value, result } = load(oidcFreshManifest(), { ...secret, ...tenantSecrets });
      await result;
      const input = value.loadEnvironment.mock.calls[0][0];
      expect(input.tenant).toEqual({
        manifest: oidcBlock(),
        coreEndUserDatabaseUrl: tenantSecrets.tenantCoreEndUserDatabaseUrl,
        settingsReaderDatabaseUrl: tenantSecrets.adminSettingsReaderDatabaseUrl,
        piiEndUserDatabaseUrl: tenantSecrets.tenantPiiEndUserDatabaseUrl,
        coreEndUserPublicationDatabaseUrl: tenantSecrets.tenantCoreEndUserPublicationDatabaseUrl,
        lookupEndUserPublicationDatabaseUrl:
          tenantSecrets.tenantLookupEndUserPublicationDatabaseUrl,
        identityMappingReaderDatabaseUrl: tenantSecrets.adminIdentityMappingReaderDatabaseUrl,
        identityMappingReviewWriterDatabaseUrl:
          tenantSecrets.adminIdentityMappingReviewWriterDatabaseUrl,
        flowHmacSecret: secret.flowHmacSecret,
        loginUiProxySecret: tenantSecrets.loginUiProxySecret,
      });
      const serialized = JSON.stringify(input);
      for (const owner of OWNER_URLS) expect(serialized).not.toContain(owner);
      expect(serialized).not.toContain(tenantSecrets.loginUiOriginVerifySecret);
      expect(serialized).not.toContain(secret.backupPassphrase);
    });

    it('hands on no tenant without the oidc block, whatever the secret holds', async () => {
      const { value, result } = load(freshManifest(), { ...secret, ...tenantSecrets });
      await result;
      const input = value.loadEnvironment.mock.calls[0][0];
      expect(input.tenant).toBeUndefined();
      expect(JSON.stringify(input)).not.toContain(tenantSecrets.loginUiProxySecret);
    });

    it.each([
      ['no end-user role', { tenantCoreEndUserDatabaseUrl: undefined }],
      ['no settings reader', { adminSettingsReaderDatabaseUrl: undefined }],
      ['no PII end-user role', { tenantPiiEndUserDatabaseUrl: undefined }],
      ['no Core publication role', { tenantCoreEndUserPublicationDatabaseUrl: undefined }],
      ['no Lookup publication role', { tenantLookupEndUserPublicationDatabaseUrl: undefined }],
      ['no mapping reader', { adminIdentityMappingReaderDatabaseUrl: undefined }],
      ['no mapping review writer', { adminIdentityMappingReviewWriterDatabaseUrl: undefined }],
      ['no login UI secret', { loginUiProxySecret: undefined }],
      ['no login UI origin secret', { loginUiOriginVerifySecret: undefined }],
    ])('refuses the oidc block with %s', async (_name, change) => {
      const { value, result } = load(oidcFreshManifest(), {
        ...secret,
        ...tenantSecrets,
        ...change,
      });
      await expect(result).rejects.toThrow('aws_deployment_load_failed');
      expect(value.loadEnvironment).not.toHaveBeenCalled();
    });

    it.each([
      ['only the login UI secret', { loginUiProxySecret: tenantSecrets.loginUiProxySecret }],
      [
        'only the login UI origin secret',
        { loginUiOriginVerifySecret: tenantSecrets.loginUiOriginVerifySecret },
      ],
      ['a short login UI secret', { ...tenantSecrets, loginUiProxySecret: 'P'.repeat(42) }],
      [
        'a login UI secret with other characters',
        { ...tenantSecrets, loginUiProxySecret: `${'P'.repeat(42)}+` },
      ],
      [
        'the console ingress secret as the login UI origin secret',
        { ...tenantSecrets, loginUiOriginVerifySecret: secret.adminIngressVerifySecret },
      ],
      [
        'the console ingress secret as the login UI secret',
        { ...tenantSecrets, loginUiProxySecret: secret.adminIngressVerifySecret },
      ],
      [
        'one value for both login UI secrets',
        { ...tenantSecrets, loginUiOriginVerifySecret: tenantSecrets.loginUiProxySecret },
      ],
      [
        'an end-user role that is the Core owner',
        { ...tenantSecrets, tenantCoreEndUserDatabaseUrl: secret.coreDatabaseUrl },
      ],
      [
        'a settings reader that is the Admin owner',
        { ...tenantSecrets, adminSettingsReaderDatabaseUrl: secret.adminDatabaseOwnerUrl },
      ],
      [
        'a PII end-user role that is the PII owner',
        { ...tenantSecrets, tenantPiiEndUserDatabaseUrl: secret.piiDatabaseUrl },
      ],
    ])('refuses %s', async (_name, extra) => {
      for (const manifestValue of [freshManifest(), oidcFreshManifest()]) {
        const { value, result } = load(manifestValue, { ...secret, ...extra });
        await expect(result).rejects.toThrow('aws_deployment_load_failed');
        expect(value.loadEnvironment).not.toHaveBeenCalled();
      }
    });

    it('passes the named manifest codes on', async () => {
      const family = load(oidcFreshManifest({ tokenFamilyId: 'unset' }), {
        ...secret,
        ...tenantSecrets,
      });
      await expect(family.result).rejects.toThrow(/^token_family_id_invalid$/u);
      const other = AWS_RUNTIME_STAGES.find((value) => value !== AWS_RUNTIME_STAGE);
      const stage = load(oidcFreshManifest({ stage: other }), { ...secret, ...tenantSecrets });
      await expect(stage.result).rejects.toThrow(/^aws_runtime_stage_mismatch$/u);
    });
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
const STATE_COLUMNS = AWS_RUNTIME_SCHEMA_REQUIRED_COLUMNS;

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
    expect(env.TENANT_INFO_ISSUER).toBeUndefined();
    // No `oidc` block, no login UI: issuing an enrolment link then answers 503.
    expect(env.UI_URL).toBeUndefined();
    expect(env.LOGIN_UI_ENABLED).toBe('false');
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

  describe('with the tenant runtime', () => {
    function tenantHarness(options: { seeded?: boolean } = {}) {
      const harness = loaderHarness(options);
      const tenantDbs: Array<DatabaseAdapter & { url: string; close: ReturnType<typeof vi.fn> }> =
        [];
      const createTenantDatabase = vi.fn((connectionString: string) => {
        const db = {
          url: connectionString,
          getType: () => 'postgres',
          queryOne: vi.fn(async () => null),
          query: vi.fn(async () => []),
          close: vi.fn(async () => undefined),
        } as unknown as DatabaseAdapter & { url: string; close: ReturnType<typeof vi.fn> };
        tenantDbs.push(db);
        return db;
      });
      const kms = { send: vi.fn(async () => ({})) };
      const createKmsClient = vi.fn(() => kms);
      const input: LoadAwsFreshEnvironmentInput = {
        ...harness.input,
        tenant: {
          manifest: oidcBlock() as never,
          coreEndUserDatabaseUrl: tenantSecrets.tenantCoreEndUserDatabaseUrl,
          settingsReaderDatabaseUrl: tenantSecrets.adminSettingsReaderDatabaseUrl,
          piiEndUserDatabaseUrl: tenantSecrets.tenantPiiEndUserDatabaseUrl,
          coreEndUserPublicationDatabaseUrl: tenantSecrets.tenantCoreEndUserPublicationDatabaseUrl,
          lookupEndUserPublicationDatabaseUrl:
            tenantSecrets.tenantLookupEndUserPublicationDatabaseUrl,
          identityMappingReaderDatabaseUrl: tenantSecrets.adminIdentityMappingReaderDatabaseUrl,
          identityMappingReviewWriterDatabaseUrl:
            tenantSecrets.adminIdentityMappingReviewWriterDatabaseUrl,
          flowHmacSecret: secret.flowHmacSecret,
          loginUiProxySecret: tenantSecrets.loginUiProxySecret,
        },
      };
      return {
        ...harness,
        input,
        tenantDbs,
        kms,
        dependencies: {
          createDatabase: harness.createDatabase,
          createStateDb: harness.createStateDb,
          createTenantDatabase,
          createKmsClient,
        },
      };
    }

    it('opens the seven tenant roles beside the one state pool, and never waits for the tenant', async () => {
      const harness = tenantHarness();
      const loaded = await loadAwsFreshEnvironment(harness.input, harness.dependencies);
      // The console's Env names the login UI's origin (the origin an enrolment link is for) and
      // the display-only issuer origin, while keeping ISSUER_URL unset.
      const adminEnv = loaded.platformAdmin.admin.env() as unknown as Record<string, unknown>;
      expect(adminEnv.UI_URL).toBe(LOGIN);
      expect(adminEnv.LOGIN_UI_ENABLED).toBe('true');
      expect(adminEnv.ISSUER_URL).toBeUndefined();
      expect(
        (
          adminEnv.TENANT_INFO_ISSUER as { issuerOriginOf(id: string): string | undefined }
        ).issuerOriginOf('default')
      ).toBe(ISSUER);
      expect(harness.dependencies.createTenantDatabase.mock.calls.map(([value]) => value)).toEqual([
        tenantSecrets.tenantCoreEndUserDatabaseUrl,
        tenantSecrets.adminSettingsReaderDatabaseUrl,
        tenantSecrets.tenantPiiEndUserDatabaseUrl,
        tenantSecrets.tenantCoreEndUserPublicationDatabaseUrl,
        tenantSecrets.tenantLookupEndUserPublicationDatabaseUrl,
        tenantSecrets.adminIdentityMappingReaderDatabaseUrl,
        tenantSecrets.adminIdentityMappingReviewWriterDatabaseUrl,
      ]);
      expect(harness.createStateDb.mock.calls).toEqual([[secret.stateDatabaseUrl]]);
      for (const owner of OWNER_URLS) {
        expect(harness.createDatabase).not.toHaveBeenCalledWith(owner);
        expect(harness.dependencies.createTenantDatabase).not.toHaveBeenCalledWith(owner);
      }
      // Nothing of the tenant is read at startup: no query, no KMS call.
      for (const db of harness.tenantDbs) {
        expect(db.query).not.toHaveBeenCalled();
        expect(db.queryOne).not.toHaveBeenCalled();
      }
      expect(harness.kms.send).not.toHaveBeenCalled();
      expect(loaded.tenant?.tenantId).toBe('default');
      expect(loaded.tenant?.fresh).toBe(true);
      expect(loaded.freshIngress).toBe(loaded.tenant?.freshIngress);
      expect(loaded.freshIngress?.layout).toEqual({
        issuerOrigin: ISSUER,
        loginUiOrigin: LOGIN,
        adminUiOrigin: ADMIN,
      });
      await loaded.close();
      for (const db of [...harness.opened, ...harness.tenantDbs])
        expect(db.close).toHaveBeenCalledTimes(1);
      expect(harness.end).toHaveBeenCalledTimes(1);
    });

    it('builds no tenant for the admin task, nor when the console is not ready', async () => {
      const task = tenantHarness();
      const loaded = await loadAwsFreshEnvironment(task.input, {
        ...task.dependencies,
        withoutTenant: true,
      });
      expect(loaded.tenant).toBeUndefined();
      expect(loaded.freshIngress).toBeUndefined();
      // The console still knows the login UI's and issuer's origins, from the manifest's `oidc` block.
      const taskAdminEnv = loaded.platformAdmin.admin.env() as unknown as Record<string, unknown>;
      expect(taskAdminEnv.UI_URL).toBe(LOGIN);
      expect(
        (
          taskAdminEnv.TENANT_INFO_ISSUER as { issuerOriginOf(id: string): string | undefined }
        ).issuerOriginOf('default')
      ).toBe(ISSUER);
      expect(task.dependencies.createTenantDatabase).not.toHaveBeenCalled();
      expect(task.dependencies.createKmsClient).not.toHaveBeenCalled();
      await loaded.close();

      // Even under the default multi-tenant finalize profile (m6_tenants), the scheduled admin task
      // (withoutTenant: true) composes admin.env() cleanly without opening KMS or tenant pools.
      const tenantsTask = tenantHarness();
      const m6Input = {
        ...tenantsTask.input,
        adminApi: {
          ...tenantsTask.input.adminApi,
          config: { profile: 'm6_tenants' as const, mode: 'read_write' as const, origin: ADMIN },
          adminCoreWriterDatabaseUrl:
            'postgresql://p_core_admin_writer:p@db.internal:5432/p_core?sslmode=verify-full',
          adminLookupWriterDatabaseUrl:
            'postgresql://p_lookup_admin_writer:p@db.internal:5432/p_lookup?sslmode=verify-full',
          adminPiiWriterDatabaseUrl:
            'postgresql://p_pii_admin_writer:p@db.internal:5432/p_pii?sslmode=verify-full',
          tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
        },
        control: {
          connectionString:
            'postgresql://p_control_runtime:p@db.internal:5432/p_control?sslmode=verify-full',
        },
        adminAuditLogStore: lookupSecrets.adminAuditLogStore,
      };
      const loadedM6Task = await loadAwsFreshEnvironment(m6Input, {
        ...tenantsTask.dependencies,
        withoutTenant: true,
        assertAdminGrantsReady: async () => undefined,
        assertCoreWriterGrantsReady: async () => undefined,
        assertLookupWriterGrantsReady: async () => undefined,
        assertPiiWriterGrantsReady: async () => undefined,
      });
      expect(loadedM6Task.tenant).toBeUndefined();
      expect(() => loadedM6Task.platformAdmin.admin.env()).not.toThrow();
      expect(tenantsTask.dependencies.createTenantDatabase).not.toHaveBeenCalled();
      expect(tenantsTask.dependencies.createKmsClient).not.toHaveBeenCalled();
      await loadedM6Task.close();

      const broken = tenantHarness({ seeded: false });
      await expect(loadAwsFreshEnvironment(broken.input, broken.dependencies)).rejects.toThrow(
        'aws_fresh_environment_load_failed'
      );
      expect(broken.dependencies.createTenantDatabase).not.toHaveBeenCalled();
    });

    it('has the sign-in ports the maintenance job takes it to have, for every profile', async () => {
      const setup = (await import(
        new URL('../../scripts/setup-admin-api.mjs', import.meta.url).href
      )) as { normalizeSetupAdminApi: (config: object) => { profile: string } };
      const adminUrl = (family: string) =>
        `postgresql://p_${family}_admin_writer:p@db.internal:5432/p_${family}?sslmode=verify-full`;
      const served: Record<string, unknown> = {};
      for (const adminDatabaseProfile of ADMIN_DATABASE_PROFILES) {
        const profile = servingRouteProfile(adminDatabaseProfile);
        // Setup pairs no Admin API with it, so there is nothing to compare.
        if (profile === undefined) continue;
        const writes = !['read_only', 'setup'].includes(adminDatabaseProfile);
        // The pair setup would deploy.
        expect(
          setup.normalizeSetupAdminApi({
            mode: 'new-environment',
            components: { loginUi: false, adminUi: false },
            ui: { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl: ADMIN } },
            adminDatabase: { profile: adminDatabaseProfile },
            controlDatabase: {},
            adminAudit: {},
            adminApi: {
              enabled: true,
              ...(writes ? { writes: adminDatabaseProfile } : {}),
              ...(adminDatabaseProfile === 'setup' ? { setupEnrolment: 'open' } : {}),
            },
          }).profile
        ).toBe(profile);
        for (const egressRelay of [undefined, true] as const) {
          const harness = tenantHarness();
          const loaded = await loadAwsFreshEnvironment(
            {
              ...harness.input,
              adminApi: {
                ...harness.input.adminApi,
                config: { profile, mode: writes ? 'read_write' : 'read_only', origin: ADMIN },
                adminCoreWriterDatabaseUrl: adminUrl('core'),
                adminLookupWriterDatabaseUrl: adminUrl('lookup'),
                adminPiiWriterDatabaseUrl: adminUrl('pii'),
                tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
              },
              control: {
                connectionString:
                  'postgresql://p_control_runtime:p@db.internal:5432/p_control?sslmode=verify-full',
              },
              adminAuditLogStore: lookupSecrets.adminAuditLogStore,
            },
            {
              ...harness.dependencies,
              ...(egressRelay ? { externalIdpRelay: { invoke: vi.fn() } } : {}),
              assertAdminGrantsReady: async () => undefined,
              assertCoreWriterGrantsReady: async () => undefined,
              assertLookupWriterGrantsReady: async () => undefined,
              assertPiiWriterGrantsReady: async () => undefined,
            }
          );
          const env = loaded.tenant?.env;
          // As the tenant's readiness reads them (tenant/tenant-readiness.ts).
          const ports = {
            provisionsAccounts: Boolean(env?.ACCOUNT_PROVISIONER),
            reachesExternalProviders: Boolean(env?.EXTERNAL_IDP),
          };
          expect(
            servingSignInCapabilities({
              adminDatabaseProfile,
              ...(egressRelay ? { egressRelay } : {}),
            }),
            `${profile} ${String(egressRelay)}`
          ).toEqual(ports);
          if (ports.reachesExternalProviders) served[profile] = ports;
          await loaded.close();
        }
      }
      expect(Object.keys(served)).toEqual(['m5_users', 'm6_tenants']);
    });

    it('parses opt-in email manifest blocks and wires SES, OTP HMAC, provisioner, and self-service overlay at m5_users', async () => {
      const parsedDisabled = parseAwsFreshEnvironmentManifest(
        JSON.stringify({
          ...oidcFreshManifest(),
          email: { formatVersion: 1, provider: 'disabled' },
        })
      );
      expect(parsedDisabled.email).toEqual({ formatVersion: 1, provider: 'disabled' });

      const parsedSes = parseAwsFreshEnvironmentManifest(
        JSON.stringify({
          ...oidcFreshManifest(),
          email: {
            formatVersion: 1,
            provider: 'ses',
            fromAddress: 'noreply@example.test',
            fromName: 'Authrim Sign-In',
            configurationSetName: 'authrim_tx',
          },
        })
      );
      expect(parsedSes.email).toEqual({
        formatVersion: 1,
        provider: 'ses',
        fromAddress: 'noreply@example.test',
        fromName: 'Authrim Sign-In',
        configurationSetName: 'authrim_tx',
      });
      expect(() =>
        parseAwsFreshEnvironmentManifest(
          JSON.stringify({
            ...oidcFreshManifest(),
            email: { formatVersion: 1, provider: 'ses', fromAddress: 'invalid' },
          })
        )
      ).toThrow('aws_deployment_config_invalid');

      const harness = tenantHarness();
      const sentCommands: unknown[] = [];
      const sesClient = {
        async send(cmd: unknown) {
          sentCommands.push(cmd);
          return { MessageId: 'ses-test-msg-1' };
        },
      };
      const loaded = await loadAwsFreshEnvironment(
        {
          ...harness.input,
          otpHmacSecret: 'O'.repeat(43),
          email: {
            formatVersion: 1,
            provider: 'ses',
            fromAddress: 'noreply@example.test',
            fromName: 'Authrim Sign-In',
          },
          adminApi: {
            ...harness.input.adminApi,
            config: { profile: 'm5_users', mode: 'read_write', origin: ADMIN },
            adminCoreWriterDatabaseUrl:
              'postgresql://p_core_admin_writer:p@db.internal:5432/p_core?sslmode=verify-full',
            adminLookupWriterDatabaseUrl:
              'postgresql://p_lookup_admin_writer:p@db.internal:5432/p_lookup?sslmode=verify-full',
            adminPiiWriterDatabaseUrl:
              'postgresql://p_pii_admin_writer:p@db.internal:5432/p_pii?sslmode=verify-full',
            tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
          },
          control: {
            connectionString:
              'postgresql://p_control_runtime:p@db.internal:5432/p_control?sslmode=verify-full',
          },
          adminAuditLogStore: lookupSecrets.adminAuditLogStore,
        },
        {
          ...harness.dependencies,
          createSesClient: () => sesClient,
          assertAdminGrantsReady: async () => undefined,
          assertCoreWriterGrantsReady: async () => undefined,
          assertLookupWriterGrantsReady: async () => undefined,
          assertPiiWriterGrantsReady: async () => undefined,
        }
      );
      const tenantEnv = loaded.tenant?.env as unknown as Record<string, unknown>;
      expect(tenantEnv.OTP_HMAC_SECRET).toBe('O'.repeat(43));
      expect(tenantEnv.EMAIL_FROM).toBe('noreply@example.test');
      expect(tenantEnv.EMAIL_FROM_NAME).toBe('Authrim Sign-In');
      expect(tenantEnv.ACCOUNT_PROVISIONER).toBeDefined();
      expect(tenantEnv.AWS_ACCOUNT_SELF_SERVICE_OVERLAY).toBeDefined();
      const deliveryPort = tenantEnv.NOTIFICATION_DELIVERY_PORT as {
        isAvailable(owner: { owner: 'tenant'; tenantId: string }): Promise<boolean>;
      };
      expect(await deliveryPort.isAvailable({ owner: 'tenant', tenantId: 'default' })).toBe(true);
      await loaded.close();
    });
  });
});
