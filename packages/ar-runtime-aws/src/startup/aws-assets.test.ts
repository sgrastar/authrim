import { createHash } from 'node:crypto';
import { access, readFile, stat } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { canonicalRestoreJson } from '../import/restore-evidence';
import { loadAwsSamlDeployment, type AwsAssetReader } from './aws-assets';
import {
  assertAwsDatabaseTlsUrl,
  parseAwsSamlDeploymentLocation,
  parseAwsSamlDeploymentManifest,
  parseAwsSamlDeploymentSecrets,
  type AwsSamlDeploymentManifest,
  type AwsSamlDeploymentLocation,
} from './deployment-config';
import type { LoadActivatedAwsSamlTenantInput } from './load-activated-tenant';

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const TENANT = 'tenant-a';
const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const part = new TextEncoder().encode('synthetic encrypted backup bytes');
const supplement = new TextEncoder().encode('synthetic source supplement');
const secret = {
  formatVersion: 1,
  tenantId: TENANT,
  backupPassphrase: 'synthetic-backup-passphrase',
  coreDatabaseUrl: 'postgres://user:test@core.example.test/core?sslmode=verify-full',
  piiDatabaseUrl: 'postgres://user:test@pii.example.test/pii?sslmode=verify-full',
  stateDatabaseUrl: 'postgres://user:test@state.example.test/state?sslmode=verify-full',
  flowHmacSecret: 'synthetic-flow-key-with-at-least-32-bytes',
  lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
};

function manifest(): AwsSamlDeploymentManifest {
  return {
    formatVersion: 1,
    evidence: {
      formatVersion: 1,
      restoreId: UUID_A,
      tenantId: TENANT,
      issuer: 'https://tenant-a.example.test',
      bundleId: 'a'.repeat(32),
      snapshotId: 'snapshot-a',
      inventoryDigestSha256: 'b'.repeat(64),
      boundaryUnixMs: 1000,
      activatedAtMs: 2000,
      maxSnapshotAgeMs: 3_600_000,
      backupReceiptSha256: 'c'.repeat(64),
      supplementFileSha256: sha(supplement),
      coreTargetId: UUID_A,
      piiTargetId: UUID_B,
      coreReceiptSha256: 'd'.repeat(64),
      piiReceiptSha256: 'e'.repeat(64),
      stateReceiptSha256: 'f'.repeat(64),
      configurationSha256: '1'.repeat(64),
    },
    backup: {
      receipt: {
        source: {
          tenantId: TENANT,
          issuer: 'https://tenant-a.example.test',
          productVersion: '0.4.2',
        },
        bundleId: 'a'.repeat(32),
        snapshotId: 'snapshot-a',
        inventoryDigestSha256: 'b'.repeat(64),
        parts: [{ size: part.length, sha256: sha(part) }],
      },
      selection: {
        settings: true,
        users: true,
        admin: false,
        artifacts: false,
        logs: { audit: false, other: false, sensitive: false, period: 7 },
      },
      datasets: [],
      maxSnapshotAgeMs: 3_600_000,
      parts: [
        {
          key: 'snapshots/part-0',
          versionId: 'part-version',
          size: part.length,
          sha256: sha(part),
        },
      ],
    },
    supplement: {
      key: 'snapshots/supplement',
      versionId: 'supplement-version',
      size: supplement.length,
      sha256: sha(supplement),
    },
    core: { targetId: UUID_A, bindingRefs: ['core-a'] },
    pii: { targetId: UUID_B, bindingRefs: ['pii-a'] },
    environmentName: 'aws-local-test',
    spEntityIds: ['https://sp.example.test/entity'],
    allocationScope: 'tenant_exclusive',
  };
}

function fixture(
  destinationUi?: AwsSamlDeploymentManifest['destinationUi'],
  authState?: AwsSamlDeploymentManifest['authState'],
  replicationWriter?: AwsSamlDeploymentManifest['replicationWriter'],
  adminApi?: AwsSamlDeploymentManifest['adminApi']
) {
  const manifestBytes = new TextEncoder().encode(
    canonicalRestoreJson({
      ...manifest(),
      ...(destinationUi === undefined ? {} : { destinationUi }),
      ...(authState === undefined ? {} : { authState }),
      ...(replicationWriter === undefined ? {} : { replicationWriter }),
      ...(adminApi === undefined ? {} : { adminApi }),
    })
  );
  const location: AwsSamlDeploymentLocation = {
    region: 'ap-northeast-1',
    issuerOrigin: 'https://tenant-a.example.test',
    bucket: 'authrim-test-assets',
    bucketOwner: '123456789012',
    secretArn: 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:test-abcdef',
    secretVersionId: UUID_A,
    manifestKey: 'manifest.json',
    manifestVersionId: 'manifest-version',
    manifestSha256: sha(manifestBytes),
  };
  const objects = new Map([
    [location.manifestKey, { versionId: location.manifestVersionId, bytes: manifestBytes }],
    ['snapshots/part-0', { versionId: 'part-version', bytes: part }],
    ['snapshots/supplement', { versionId: 'supplement-version', bytes: supplement }],
  ]);
  const closed: string[] = [];
  const getSecret = vi.fn(async () => ({
    arn: location.secretArn,
    versionId: location.secretVersionId,
    value: JSON.stringify(secret),
  }));
  const getObject = vi.fn(async (input: Parameters<AwsAssetReader['getObject']>[0]) => {
    expect(input.bucket).toBe(location.bucket);
    expect(input.owner).toBe(location.bucketOwner);
    const object = objects.get(input.key);
    if (!object) throw new Error('unexpected_object');
    expect(input.versionId).toBe(object.versionId);
    return {
      versionId: object.versionId,
      size: object.bytes.length,
      body: (async function* () {
        yield object.bytes.subarray(0, 4);
        yield object.bytes.subarray(4);
      })(),
      close: () => {
        closed.push(input.key);
      },
    };
  });
  return {
    location,
    objects,
    closed,
    getSecret,
    getObject,
    reader: { getSecret, getObject, close: () => undefined } satisfies AwsAssetReader,
  };
}

const replicationWriter = {
  version: 1 as const,
  endpoint: 'https://authority.example.test/replication/v1/rpc',
  credentialId: 'aws-writer',
  pairId: 'pair-a',
  tenantId: TENANT,
  deploymentId: 'aws-a',
  epoch: 2,
  generationId: UUID_A,
};

it('pins writer configuration in the manifest and resolves its key only from the pinned secret', async () => {
  const value = fixture(undefined, undefined, replicationWriter);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, replicationWriterSecret: 'a'.repeat(64) }),
  });
  const loadTenant = vi.fn(async (input: LoadActivatedAwsSamlTenantInput) => ({
    authState: { config: { backend: 'postgresql' as const } },
    runtime: {
      tenantId: TENANT,
      origin: input.evidence.issuer,
      env: {} as Env,
      assertReady: async () => undefined,
    },
    close: async () => undefined,
  }));
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  expect(JSON.parse(loaded.runtime.env.AUTHRIM_REPLICATION_WRITER ?? '')).toEqual(
    replicationWriter
  );
  expect(loaded.runtime.env.AUTHRIM_REPLICATION_WRITER_SECRET).toBe('a'.repeat(64));
  expect(loadTenant.mock.calls[0][0]).not.toHaveProperty('replicationWriterSecret');
  await loaded.close();
});

it.each([true, false])(
  'rejects a partial writer configuration before downloading backup contents',
  async (hasManifest) => {
    const value = fixture(undefined, undefined, hasManifest ? replicationWriter : undefined);
    value.getSecret.mockResolvedValue({
      arn: value.location.secretArn,
      versionId: value.location.secretVersionId,
      value: JSON.stringify({
        ...secret,
        ...(hasManifest ? {} : { replicationWriterSecret: 'a'.repeat(64) }),
      }),
    });
    const loadTenant = vi.fn();
    await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
      'aws_deployment_load_failed'
    );
    expect(loadTenant).not.toHaveBeenCalled();
    expect(value.getObject).toHaveBeenCalledTimes(1);
  }
);

it.each([
  { ...replicationWriter, tenantId: 'tenant-b' },
  { ...replicationWriter, generationId: UUID_B },
  { ...replicationWriter, secret: 'a'.repeat(64) },
])('rejects another tenant, generation or inline writer key in a manifest', (writer) => {
  expect(() =>
    parseAwsSamlDeploymentManifest(JSON.stringify({ ...manifest(), replicationWriter: writer }))
  ).toThrow('aws_deployment_config_invalid');
});

it('rejects an invalid writer key without changing legacy secret parsing', () => {
  expect(parseAwsSamlDeploymentSecrets(JSON.stringify(secret), TENANT)).toEqual(secret);
  expect(() =>
    parseAwsSamlDeploymentSecrets(
      JSON.stringify({ ...secret, replicationWriterSecret: 'short' }),
      TENANT
    )
  ).toThrow('aws_deployment_config_invalid');
});

it('accepts an optional TLS admin database URL and rejects a downgraded one', () => {
  const adminDatabaseUrl = secret.coreDatabaseUrl.replace('/core', '/admin');
  expect(
    parseAwsSamlDeploymentSecrets(JSON.stringify({ ...secret, adminDatabaseUrl }), TENANT)
  ).toEqual({ ...secret, adminDatabaseUrl });
  expect(() =>
    parseAwsSamlDeploymentSecrets(
      JSON.stringify({
        ...secret,
        adminDatabaseUrl: adminDatabaseUrl.replace('verify-full', 'require'),
      }),
      TENANT
    )
  ).toThrow('aws_deployment_config_invalid');
});

it('accepts optional TLS admin reader URLs and rejects downgraded ones', () => {
  const value = {
    ...secret,
    adminCoreDatabaseUrl: adminSecrets.adminCoreDatabaseUrl,
    adminPiiDatabaseUrl: adminSecrets.adminPiiDatabaseUrl,
  };
  expect(parseAwsSamlDeploymentSecrets(JSON.stringify(value), TENANT)).toEqual(value);
  for (const field of ['adminCoreDatabaseUrl', 'adminPiiDatabaseUrl'] as const)
    expect(() =>
      parseAwsSamlDeploymentSecrets(
        JSON.stringify({ ...value, [field]: value[field].replace('verify-full', 'require') }),
        TENANT
      )
    ).toThrow('aws_deployment_config_invalid');
});

it('accepts an optional TLS admin owner URL beside the runtime URL', () => {
  const adminDatabaseUrl = secret.coreDatabaseUrl.replace('/core', '/admin');
  const adminDatabaseOwnerUrl = secret.piiDatabaseUrl.replace('/pii', '/admin');
  const value = { ...secret, adminDatabaseUrl, adminDatabaseOwnerUrl };
  expect(parseAwsSamlDeploymentSecrets(JSON.stringify(value), TENANT)).toEqual(value);
  expect(() =>
    parseAwsSamlDeploymentSecrets(
      JSON.stringify({
        ...value,
        adminDatabaseOwnerUrl: adminDatabaseOwnerUrl.replace('verify-full', 'require'),
      }),
      TENANT
    )
  ).toThrow('aws_deployment_config_invalid');
});

it('preserves independent UI omission through the pinned cold-start manifest', async () => {
  const destinationUi: NonNullable<AwsSamlDeploymentManifest['destinationUi']> = {
    components: { loginUi: false, adminUi: false },
    ui: {
      login: { mode: 'disabled' },
      admin: { mode: 'external', baseUrl: 'https://admin.example.test' },
    },
  };
  const value = fixture(destinationUi);
  const close = vi.fn(async () => undefined);
  const loadTenant = vi.fn(async (input: LoadActivatedAwsSamlTenantInput) => ({
    authState: { config: { backend: 'postgresql' as const } },
    runtime: {
      tenantId: TENANT,
      origin: input.evidence.issuer,
      ui: input.destinationUi,
      env: {} as Env,
      assertReady: async () => undefined,
    },
    close,
  }));
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  expect(loadTenant).toHaveBeenCalledWith(expect.objectContaining({ destinationUi }));
  expect(loaded.runtime.ui).toEqual(destinationUi);
  await loaded.close();
  expect(() =>
    parseAwsSamlDeploymentManifest(
      JSON.stringify({
        ...manifest(),
        destinationUi: { ...destinationUi, components: { loginUi: true, adminUi: false } },
      })
    )
  ).toThrow('aws_deployment_config_invalid');
});

it('pins the selected auth-state backend through cold start and refuses wrong deployment targets', async () => {
  const authState = {
    backend: 'dynamodb' as const,
    region: 'ap-northeast-1',
    tableArn: 'arn:aws:dynamodb:ap-northeast-1:123456789012:table/authrim-state',
    namespace: UUID_A,
  };
  const value = fixture(undefined, authState);
  const loadTenant = vi.fn(async (input: LoadActivatedAwsSamlTenantInput) => ({
    // This seam inspects inputs; actual backend receipts are tested through restore/cold-start integration.
    authState: { config: { backend: 'postgresql' as const } },
    runtime: {
      tenantId: TENANT,
      origin: input.evidence.issuer,
      env: {} as Env,
      assertReady: async () => undefined,
    },
    close: async () => undefined,
  }));
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  expect(loadTenant).toHaveBeenCalledWith(expect.objectContaining({ authState }));
  await loaded.close();
  for (const invalid of [
    { ...authState, namespace: UUID_B },
    { ...authState, tableArn: authState.tableArn.replace('123456789012', '999999999999') },
    {
      ...authState,
      region: 'us-east-1',
      tableArn: authState.tableArn.replace('ap-northeast-1', 'us-east-1'),
    },
  ]) {
    const mismatch = fixture(undefined, invalid);
    const rejectLoader = vi.fn();
    await expect(
      loadAwsSamlDeployment({ ...mismatch, loadTenant: rejectLoader })
    ).rejects.toThrow();
    expect(rejectLoader).not.toHaveBeenCalled();
    expect(mismatch.getSecret).not.toHaveBeenCalled();
  }
});

it('loads exact object and secret versions, verifies hashes, and removes private temporary files', async () => {
  const value = fixture();
  let loadedInput: LoadActivatedAwsSamlTenantInput | undefined;
  const close = vi.fn(async () => undefined);
  const loadTenant = vi.fn(async (input: LoadActivatedAwsSamlTenantInput) => {
    loadedInput = input;
    expect([...(await readFile(input.backup.partPaths[0]))]).toEqual([...part]);
    expect((await stat(input.supplement.path)).mode & 0o777).toBe(0o600);
    expect(input.core.connectionString).toBe(secret.coreDatabaseUrl);
    expect(input.evidence.tenantId).toBe(TENANT);
    return {
      authState: { config: { backend: 'postgresql' as const } },
      runtime: {
        tenantId: TENANT,
        origin: input.evidence.issuer,
        env: {} as Env,
        assertReady: async () => undefined,
      },
      close,
    };
  });
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  expect(loadTenant).toHaveBeenCalledOnce();
  expect(value.closed).toEqual(['manifest.json', 'snapshots/part-0', 'snapshots/supplement']);
  if (!loadedInput) throw new Error('fixture_not_loaded');
  await expect(access(loadedInput.supplement.path)).rejects.toThrow();
  await expect(access(loadedInput.backup.partPaths[0])).rejects.toThrow();
  expect(close).not.toHaveBeenCalled();
  await loaded.close();
  expect(close).toHaveBeenCalledOnce();
});

it('refuses changed bytes, mismatched secret versions, and overlong responses before tenant load', async () => {
  const changed = fixture();
  changed.objects.set('snapshots/part-0', {
    versionId: 'part-version',
    bytes: new Uint8Array(part.length).fill(65),
  });
  const loadTenant = vi.fn(async () => {
    throw new Error('must_not_load');
  });
  await expect(loadAwsSamlDeployment({ ...changed, loadTenant })).rejects.toThrow(
    /^aws_deployment_load_failed$/u
  );
  expect(changed.closed).toContain('snapshots/part-0');
  expect(loadTenant).not.toHaveBeenCalled();
  const version = fixture();
  version.getSecret.mockResolvedValueOnce({
    arn: version.location.secretArn,
    versionId: UUID_B,
    value: 'sensitive-value-must-not-escape',
  });
  await expect(loadAwsSamlDeployment({ ...version, loadTenant })).rejects.toThrow(
    /^aws_deployment_load_failed$/u
  );
  expect(version.getObject).toHaveBeenCalledTimes(1);
  const oversized = fixture();
  oversized.getObject.mockResolvedValueOnce({
    versionId: oversized.location.manifestVersionId,
    size: 3 * 1024 * 1024,
    body: (async function* () {
      yield part;
    })(),
    close: () => {
      oversized.closed.push('oversized');
    },
  });
  await expect(loadAwsSamlDeployment({ ...oversized, loadTenant })).rejects.toThrow(
    'aws_deployment_load_failed'
  );
  expect(oversized.closed).toEqual(['oversized']);
});

it('rejects a manifest for another deployed issuer before reading secrets or backup data', async () => {
  const value = fixture();
  value.location.issuerOrigin = 'https://tenant-b.example.test';
  const loadTenant = vi.fn(async () => {
    throw new Error('must_not_load');
  });
  await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
    /^aws_deployment_load_failed$/u
  );
  expect(value.getObject).toHaveBeenCalledTimes(1);
  expect(value.getSecret).not.toHaveBeenCalled();
  expect(loadTenant).not.toHaveBeenCalled();
});

it('rejects unversioned assets, size/hash conflicts, foreign tenant secrets, and TLS downgrades', () => {
  const version = manifest();
  version.backup.parts = [{ ...version.backup.parts[0], versionId: 'null' }];
  expect(() => parseAwsSamlDeploymentManifest(JSON.stringify(version))).toThrow(
    'aws_deployment_config_invalid'
  );
  const count = manifest();
  count.backup.parts = [{ ...count.backup.parts[0], size: 1 }];
  expect(() => parseAwsSamlDeploymentManifest(JSON.stringify(count))).toThrow(
    'aws_deployment_config_invalid'
  );
  expect(() => parseAwsSamlDeploymentSecrets(JSON.stringify(secret), 'tenant-b')).toThrow(
    'aws_deployment_config_invalid'
  );
  for (const suffix of [
    '',
    '?sslmode=disable',
    '?sslmode=require',
    '?sslmode=verify-full&sslmode=disable',
    '?sslmode=verify-full&sslrootcert=/tmp/untrusted',
  ]) {
    expect(() =>
      assertAwsDatabaseTlsUrl(`postgres://user:test@db.example.test/core${suffix}`)
    ).toThrow('aws_deployment_config_invalid');
  }
  expect(() => assertAwsDatabaseTlsUrl(secret.coreDatabaseUrl)).not.toThrow();
});

it('binds secret account and region to deployment-owned environment', () => {
  const value = fixture().location;
  const environment = {
    AWS_REGION: value.region,
    AUTHRIM_AWS_ISSUER_ORIGIN: value.issuerOrigin,
    AUTHRIM_AWS_RUNTIME_SECRET_ARN: value.secretArn,
    AUTHRIM_AWS_RUNTIME_SECRET_VERSION_ID: value.secretVersionId,
    AUTHRIM_AWS_MANIFEST_BUCKET: value.bucket,
    AUTHRIM_AWS_BUCKET_OWNER: value.bucketOwner,
    AUTHRIM_AWS_MANIFEST_KEY: value.manifestKey,
    AUTHRIM_AWS_MANIFEST_VERSION_ID: value.manifestVersionId,
    AUTHRIM_AWS_MANIFEST_SHA256: value.manifestSha256,
  };
  expect(parseAwsSamlDeploymentLocation(environment)).toEqual(value);
  expect(() => parseAwsSamlDeploymentLocation({ ...environment, AWS_REGION: 'us-east-1' })).toThrow(
    'aws_deployment_config_invalid'
  );
  expect(() =>
    parseAwsSamlDeploymentLocation({ ...environment, AUTHRIM_AWS_BUCKET_OWNER: '999999999999' })
  ).toThrow('aws_deployment_config_invalid');
  for (const issuerOrigin of [
    'http://tenant-a.example.test',
    'https://tenant-a.example.test/path',
    'https://user:pass@tenant-a.example.test',
  ]) {
    expect(() =>
      parseAwsSamlDeploymentLocation({ ...environment, AUTHRIM_AWS_ISSUER_ORIGIN: issuerOrigin })
    ).toThrow('aws_deployment_config_invalid');
  }
});

it('pins environment writer child restore independently from the aggregate generation and deployment name', () => {
  const writer = {
    version: 2 as const,
    endpoint: replicationWriter.endpoint,
    credentialId: replicationWriter.credentialId,
    pairId: replicationWriter.pairId,
    environmentId: 'logical-source-environment',
    deploymentId: replicationWriter.deploymentId,
    epoch: 2,
    generationId: 'aggregate-generation',
    tenantId: replicationWriter.tenantId,
    restoreId: replicationWriter.generationId,
  };
  const value = { ...manifest(), replicationWriter: writer };
  expect(parseAwsSamlDeploymentManifest(JSON.stringify(value)).replicationWriter).toEqual(writer);
  expect(() =>
    parseAwsSamlDeploymentManifest(
      JSON.stringify({ ...value, replicationWriter: { ...writer, restoreId: 'orphan' } })
    )
  ).toThrow();
  const { tenantId: _tenant, restoreId: _restore, ...broad } = writer;
  expect(() =>
    parseAwsSamlDeploymentManifest(JSON.stringify({ ...value, replicationWriter: broad }))
  ).toThrow();
});

const adminApi = {
  profile: 'm0' as const,
  mode: 'read_only' as const,
  origin: 'https://admin.example.test',
};
const adminSecrets = {
  adminDatabaseUrl: 'postgres://user:test@admin.example.test/admin?sslmode=verify-full',
  adminCoreDatabaseUrl: 'postgres://core_reader:test@core.example.test/core?sslmode=verify-full',
  adminPiiDatabaseUrl: 'postgres://pii_reader:test@pii.example.test/pii?sslmode=verify-full',
  loggingCursorHmacSecret: 'A'.repeat(43),
};

function adminLoader() {
  return vi.fn(async (input: LoadActivatedAwsSamlTenantInput) => ({
    authState: { config: { backend: 'postgresql' as const } },
    runtime: {
      tenantId: TENANT,
      origin: input.evidence.issuer,
      env: {} as Env,
      assertReady: async () => undefined,
    },
    close: async () => undefined,
  }));
}

it('keeps the tenant load input unchanged when the manifest has no adminApi', async () => {
  const value = fixture();
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets }),
  });
  const loadTenant = adminLoader();
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  expect(loadTenant.mock.calls[0][0]).not.toHaveProperty('adminApi');
  await loaded.close();
});

it('passes adminApi with its secrets to the tenant load, and nothing else of them', async () => {
  const value = fixture(undefined, undefined, undefined, adminApi);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets }),
  });
  const loadTenant = adminLoader();
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  const passed = loadTenant.mock.calls[0][0];
  expect(passed.adminApi).toEqual({ config: adminApi, ...adminSecrets });
  // The admin side gets the reader URLs; the tenant keeps its own (owner) connections.
  expect(Object.values(passed.adminApi ?? {})).not.toContain(secret.coreDatabaseUrl);
  expect(Object.values(passed.adminApi ?? {})).not.toContain(secret.piiDatabaseUrl);
  expect(passed.core.connectionString).toBe(secret.coreDatabaseUrl);
  expect(passed.pii.connectionString).toBe(secret.piiDatabaseUrl);
  await loaded.close();
});

it('accepts the adminApi the setup tooling derives from its Admin API switch', async () => {
  const setup = (await import(
    new URL('../../scripts/setup-admin-api.mjs', import.meta.url).href
  )) as { executionAdminApi: (config: object, issuerOrigin: string) => unknown };
  const fromSetup = setup.executionAdminApi(
    {
      mode: 'existing-issuer',
      components: { loginUi: false, adminUi: false },
      ui: { login: { mode: 'disabled' }, admin: { mode: 'external', baseUrl: adminApi.origin } },
      adminDatabase: { profile: 'read_only' },
      adminApi: { enabled: true },
    },
    'https://tenant-a.example.test'
  ) as AwsSamlDeploymentManifest['adminApi'];
  expect(fromSetup).toEqual(adminApi);
  expect(
    parseAwsSamlDeploymentManifest(JSON.stringify({ ...manifest(), adminApi: fromSetup })).adminApi
  ).toEqual(adminApi);
  const value = fixture(undefined, undefined, undefined, fromSetup);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets }),
  });
  const loadTenant = adminLoader();
  const loaded = await loadAwsSamlDeployment({ ...value, loadTenant });
  expect(loadTenant.mock.calls[0][0].adminApi?.config).toEqual(adminApi);
  await loaded.close();
});

it('loads with the full tenant readiness unless the serving entry asks otherwise', async () => {
  for (const startupReadiness of [undefined, 'full'] as const) {
    const value = fixture(undefined, undefined, undefined, adminApi);
    value.getSecret.mockResolvedValue({
      arn: value.location.secretArn,
      versionId: value.location.secretVersionId,
      value: JSON.stringify({ ...secret, ...adminSecrets }),
    });
    const loadTenant = adminLoader();
    const loaded = await loadAwsSamlDeployment({ ...value, loadTenant, startupReadiness });
    // No options: the loader's default is the full readiness.
    expect(loadTenant.mock.calls[0]).toHaveLength(1);
    await loaded.close();
  }
  const value = fixture(undefined, undefined, undefined, adminApi);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets }),
  });
  const loadTenant = adminLoader();
  const loaded = await loadAwsSamlDeployment({
    ...value,
    loadTenant,
    startupReadiness: 'serving',
  });
  const [tenantInput, ...rest] = loadTenant.mock.calls[0] as unknown[];
  expect(tenantInput).toHaveProperty('adminApi');
  expect(rest).toEqual([{}, { startupReadiness: 'serving' }]);
  await loaded.close();
});

const without = (field: keyof typeof adminSecrets) => {
  const { [field]: _omitted, ...rest } = adminSecrets;
  return rest;
};
it.each([
  ['the admin database URL', without('adminDatabaseUrl')],
  ['the cursor secret', without('loggingCursorHmacSecret')],
  ['the Core reader URL', without('adminCoreDatabaseUrl')],
  ['the PII reader URL', without('adminPiiDatabaseUrl')],
  [
    'a reader URL other than the owner (the Core owner as Core reader)',
    { ...adminSecrets, adminCoreDatabaseUrl: secret.coreDatabaseUrl },
  ],
  ['any admin secret', {}],
])('refuses adminApi without %s before downloading backup contents', async (_name, extra) => {
  const value = fixture(undefined, undefined, undefined, adminApi);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...extra }),
  });
  const loadTenant = vi.fn();
  await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
    'aws_deployment_load_failed'
  );
  expect(loadTenant).not.toHaveBeenCalled();
  expect(value.getObject).toHaveBeenCalledTimes(1);
});

it('refuses an admin console on the tenant issuer origin', async () => {
  const value = fixture(undefined, undefined, undefined, {
    ...adminApi,
    origin: 'https://tenant-a.example.test',
  });
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets }),
  });
  const loadTenant = vi.fn();
  await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
    'aws_deployment_load_failed'
  );
  expect(loadTenant).not.toHaveBeenCalled();
});

it('parses adminApi in the manifest and rejects invalid ones', () => {
  expect(
    parseAwsSamlDeploymentManifest(JSON.stringify({ ...manifest(), adminApi })).adminApi
  ).toEqual(adminApi);
  expect(parseAwsSamlDeploymentManifest(JSON.stringify(manifest()))).not.toHaveProperty('adminApi');
  for (const invalid of [
    { ...adminApi, mode: 'read_write' },
    { ...adminApi, profile: 'm1' },
    { ...adminApi, origin: 'http://admin.example.test' },
    { ...adminApi, origin: 'https://admin.example.test/console' },
    { ...adminApi, extra: true },
    null,
  ])
    expect(() =>
      parseAwsSamlDeploymentManifest(JSON.stringify({ ...manifest(), adminApi: invalid }))
    ).toThrow('aws_deployment_config_invalid');
});

it('accepts an optional base64url cursor secret and rejects a short or malformed one', () => {
  const value = { ...secret, loggingCursorHmacSecret: adminSecrets.loggingCursorHmacSecret };
  expect(parseAwsSamlDeploymentSecrets(JSON.stringify(value), TENANT)).toEqual(value);
  for (const bad of ['A'.repeat(31), `${'A'.repeat(40)}+/=`, 42])
    expect(() =>
      parseAwsSamlDeploymentSecrets(
        JSON.stringify({ ...secret, loggingCursorHmacSecret: bad }),
        TENANT
      )
    ).toThrow('aws_deployment_config_invalid');
});

it.each([['controlDatabaseUrl'], ['controlDatabaseOwnerUrl']])(
  'refuses %s on a restored tenant (the Control database is for fresh environments only)',
  async (field) => {
    const value = fixture(undefined, undefined, undefined, adminApi);
    value.getSecret.mockResolvedValue({
      arn: value.location.secretArn,
      versionId: value.location.secretVersionId,
      value: JSON.stringify({
        ...secret,
        ...adminSecrets,
        [field]: 'postgres://c:p@db.example.test/c?sslmode=verify-full',
      }),
    });
    const loadTenant = adminLoader();
    await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
      'aws_deployment_load_failed'
    );
    expect(loadTenant).not.toHaveBeenCalled();
  }
);

it('accepts the Control URLs in the shared secret parser only over verified TLS', () => {
  const control = {
    controlDatabaseUrl: 'postgres://c_runtime:p@db.example.test/c?sslmode=verify-full',
    controlDatabaseOwnerUrl: 'postgres://c:p@db.example.test/c?sslmode=verify-full',
  };
  expect(parseAwsSamlDeploymentSecrets(JSON.stringify({ ...secret, ...control }), TENANT)).toEqual({
    ...secret,
    ...control,
  });
  for (const field of Object.keys(control))
    expect(() =>
      parseAwsSamlDeploymentSecrets(
        JSON.stringify({ ...secret, [field]: 'postgres://c:p@db.example.test/c' }),
        TENANT
      )
    ).toThrow('aws_deployment_config_invalid');
});

describe('the PII writer and the tombstone keyring', () => {
  const lookup = {
    lookupDatabaseOwnerUrl: 'postgres://l:p@db.example.test/l?sslmode=verify-full',
    adminLookupWriterDatabaseUrl:
      'postgres://l_admin_writer:p@db.example.test/l?sslmode=verify-full',
  };
  const pair = {
    adminPiiWriterDatabaseUrl:
      'postgres://pii_admin_writer:p@db.example.test/pii?sslmode=verify-full',
    tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { '1': 'K'.repeat(43) } }),
  };

  it('are accepted by the shared secret parser together, beside the Lookup writer only', () => {
    const value = { ...secret, ...lookup, ...pair };
    expect(parseAwsSamlDeploymentSecrets(JSON.stringify(value), TENANT)).toEqual(value);
    for (const bad of [
      { ...secret, ...lookup, adminPiiWriterDatabaseUrl: pair.adminPiiWriterDatabaseUrl },
      { ...secret, ...lookup, tombstoneHmacKeyring: pair.tombstoneHmacKeyring },
      { ...secret, ...pair },
      {
        ...value,
        adminPiiWriterDatabaseUrl: 'postgres://pii_admin_writer:p@db.example.test/pii',
      },
      {
        ...value,
        tombstoneHmacKeyring: JSON.stringify({ current: 2, keys: { '1': 'K'.repeat(43) } }),
      },
      { ...value, tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { '1': 'short' } }) },
      { ...value, tombstoneHmacKeyring: 'not json' },
      { ...value, tombstoneHmacKeyring: 42 },
    ])
      expect(() => parseAwsSamlDeploymentSecrets(JSON.stringify(bad), TENANT)).toThrow(
        'aws_deployment_config_invalid'
      );
  });

  it('are refused on a restored tenant (user writes are for fresh environments only)', async () => {
    const value = fixture(undefined, undefined, undefined, adminApi);
    value.getSecret.mockResolvedValue({
      arn: value.location.secretArn,
      versionId: value.location.secretVersionId,
      value: JSON.stringify({ ...secret, ...adminSecrets, ...lookup, ...pair }),
    });
    const loadTenant = adminLoader();
    await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
      'aws_deployment_load_failed'
    );
    expect(loadTenant).not.toHaveBeenCalled();
  });
});

it('accepts the admin audit log store in the shared secret parser only as the log store accepts it', () => {
  const adminAuditLogStore = generateAwsAdminAuditLogStore();
  expect(
    parseAwsSamlDeploymentSecrets(JSON.stringify({ ...secret, adminAuditLogStore }), TENANT)
  ).toEqual({ ...secret, adminAuditLogStore });
  for (const bad of [
    { ...adminAuditLogStore, keyVersion: '2' },
    { ...adminAuditLogStore, extra: 'x' },
    'store',
  ])
    expect(() =>
      parseAwsSamlDeploymentSecrets(JSON.stringify({ ...secret, adminAuditLogStore: bad }), TENANT)
    ).toThrow(/^aws_(?:deployment_config|admin_audit_log_store)_invalid$/u);
});

it.each([
  ['the admin audit log store', { adminAuditLogStore: generateAwsAdminAuditLogStore() }, adminApi],
  [
    'a writing Admin API',
    {},
    { profile: 'm1_settings', mode: 'read_write', origin: adminApi.origin },
  ],
])('refuses %s on a restored tenant (fresh environments only)', async (_name, extra, api) => {
  const value = fixture(undefined, undefined, undefined, api as typeof adminApi);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets, ...extra }),
  });
  const loadTenant = adminLoader();
  await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
    'aws_deployment_load_failed'
  );
  expect(loadTenant).not.toHaveBeenCalled();
});

it('refuses an ingress verify secret on a restored tenant (it has no CloudFront admin ingress)', async () => {
  const value = fixture(undefined, undefined, undefined, adminApi);
  value.getSecret.mockResolvedValue({
    arn: value.location.secretArn,
    versionId: value.location.secretVersionId,
    value: JSON.stringify({ ...secret, ...adminSecrets, adminIngressVerifySecret: 'V'.repeat(43) }),
  });
  const loadTenant = adminLoader();
  await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
    'aws_deployment_load_failed'
  );
  expect(loadTenant).not.toHaveBeenCalled();
});

describe('the tenant runtime readers in the deployment secret', () => {
  const fresh = {
    ...secret,
    ...adminSecrets,
    adminDatabaseOwnerUrl: 'postgres://admin:test@admin.example.test/admin?sslmode=verify-full',
    adminIngressVerifySecret: 'V'.repeat(43),
  };
  // The Lookup database the two publication roles connect to.
  const lookup = {
    lookupDatabaseOwnerUrl: 'postgres://lookup:test@lookup.example.test/lookup?sslmode=verify-full',
    adminLookupWriterDatabaseUrl:
      'postgres://lookup_admin_writer:test@lookup.example.test/lookup?sslmode=verify-full',
  };
  const readers = {
    tenantCoreEndUserPublicationDatabaseUrl:
      'postgres://core_end_user_route:test@core.example.test/core?sslmode=verify-full',
    tenantLookupEndUserPublicationDatabaseUrl:
      'postgres://lookup_end_user_route:test@lookup.example.test/lookup?sslmode=verify-full',
    tenantCoreEndUserDatabaseUrl:
      'postgres://core_end_user:test@core.example.test/core?sslmode=verify-full',
    adminSettingsReaderDatabaseUrl:
      'postgres://admin_settings_reader:test@admin.example.test/admin?sslmode=verify-full',
    tenantPiiEndUserDatabaseUrl:
      'postgres://pii_end_user:test@pii.example.test/pii?sslmode=verify-full',
    adminIdentityMappingReaderDatabaseUrl:
      'postgres://admin_mapping_reader:test@admin.example.test/admin?sslmode=verify-full',
    adminIdentityMappingReviewWriterDatabaseUrl:
      'postgres://admin_mapping_review:test@admin.example.test/admin?sslmode=verify-full',
  };

  it('are optional, and accepted by the shared parser together in a fresh secret only', () => {
    expect(parseAwsSamlDeploymentSecrets(JSON.stringify(fresh), TENANT)).toEqual(fresh);
    const value = { ...fresh, ...lookup, ...readers };
    expect(parseAwsSamlDeploymentSecrets(JSON.stringify(value), TENANT)).toEqual(value);
    const {
      adminIngressVerifySecret: _ingress,
      adminDatabaseOwnerUrl: _owner,
      ...restoredShape
    } = value;
    for (const bad of [
      { ...fresh, tenantCoreEndUserDatabaseUrl: readers.tenantCoreEndUserDatabaseUrl },
      { ...fresh, adminSettingsReaderDatabaseUrl: readers.adminSettingsReaderDatabaseUrl },
      { ...fresh, tenantPiiEndUserDatabaseUrl: readers.tenantPiiEndUserDatabaseUrl },
      {
        ...fresh,
        tenantCoreEndUserDatabaseUrl: readers.tenantCoreEndUserDatabaseUrl,
        adminSettingsReaderDatabaseUrl: readers.adminSettingsReaderDatabaseUrl,
      },
      // The three readers without the two publication roles, and either one missing.
      {
        ...fresh,
        ...lookup,
        tenantCoreEndUserDatabaseUrl: readers.tenantCoreEndUserDatabaseUrl,
        adminSettingsReaderDatabaseUrl: readers.adminSettingsReaderDatabaseUrl,
        tenantPiiEndUserDatabaseUrl: readers.tenantPiiEndUserDatabaseUrl,
      },
      { ...value, tenantCoreEndUserPublicationDatabaseUrl: undefined },
      { ...value, tenantLookupEndUserPublicationDatabaseUrl: undefined },
      // The five without either identity mapping role.
      { ...value, adminIdentityMappingReaderDatabaseUrl: undefined },
      { ...value, adminIdentityMappingReviewWriterDatabaseUrl: undefined },
      // Only beside the Admin database and the console ingress secret of a fresh environment,
      // and the Lookup database.
      restoredShape,
      { ...secret, ...readers },
      { ...fresh, ...readers },
      // TLS verification is required of both.
      {
        ...value,
        tenantCoreEndUserDatabaseUrl: 'postgres://core_end_user:test@core.example.test/core',
      },
      {
        ...value,
        adminSettingsReaderDatabaseUrl:
          'postgres://admin_settings_reader:test@admin.example.test/admin?sslmode=require',
      },
      {
        ...value,
        tenantPiiEndUserDatabaseUrl: 'postgres://pii_end_user:test@pii.example.test/pii',
      },
      {
        ...value,
        tenantLookupEndUserPublicationDatabaseUrl:
          'postgres://lookup_end_user_route:test@lookup.example.test/lookup',
      },
      {
        ...value,
        adminIdentityMappingReviewWriterDatabaseUrl:
          'postgres://admin_mapping_review:test@admin.example.test/admin',
      },
      { ...value, adminSettingsReaderDatabaseUrl: 42 },
      { ...value, adminIdentityMappingReaderDatabaseUrl: 42 },
    ])
      expect(() => parseAwsSamlDeploymentSecrets(JSON.stringify(bad), TENANT)).toThrow(
        'aws_deployment_config_invalid'
      );
  });

  it('are refused on a restored tenant', async () => {
    for (const extra of [readers, { ...readers, adminIngressVerifySecret: 'V'.repeat(43) }]) {
      const value = fixture(undefined, undefined, undefined, adminApi);
      value.getSecret.mockResolvedValue({
        arn: value.location.secretArn,
        versionId: value.location.secretVersionId,
        value: JSON.stringify({
          ...secret,
          ...adminSecrets,
          adminDatabaseOwnerUrl: fresh.adminDatabaseOwnerUrl,
          ...extra,
        }),
      });
      const loadTenant = adminLoader();
      await expect(loadAwsSamlDeployment({ ...value, loadTenant })).rejects.toThrow(
        'aws_deployment_load_failed'
      );
      expect(loadTenant).not.toHaveBeenCalled();
    }
  });
});

describe('the end-user credential claims-digest keyring (contract only)', () => {
  const digestKeyring = JSON.stringify({ current: 1, keys: { '1': 'K'.repeat(43) } });

  it('is accepted by the shared secret parser when it is a valid keyring, and refused otherwise', () => {
    const value = { ...secret, vcClaimsDigestHmacKeyring: digestKeyring };
    expect(parseAwsSamlDeploymentSecrets(JSON.stringify(value), TENANT)).toEqual(value);
    for (const bad of [
      JSON.stringify({ current: 2, keys: { '1': 'K'.repeat(43) } }),
      JSON.stringify({ current: 1, keys: { '1': 'short' } }),
      'not json',
      42,
    ])
      expect(() =>
        parseAwsSamlDeploymentSecrets(
          JSON.stringify({ ...secret, vcClaimsDigestHmacKeyring: bad }),
          TENANT
        )
      ).toThrow('aws_deployment_config_invalid');
  });

  it('is never passed on to the runtime: the AWS runtime has no code that reads it', async () => {
    const source = await readFile(new URL('../bootstrap.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('vcClaimsDigestHmacKeyring');
    expect(source).not.toContain('VC_CLAIMS_DIGEST_HMAC_KEYRING');
  });
});
