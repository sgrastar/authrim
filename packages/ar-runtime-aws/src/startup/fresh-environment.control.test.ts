// A fresh environment with the Control database: the asset loader hands on the Control runtime
// role (never its owner) with the same refusals as the other served roles, the Control rule
// (writes need Control) fails closed at startup by name, and the loader opens the Control role,
// probes the fence's tables for readiness and serves the real rollout read as env.CONTROL.
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { canonicalRestoreJson } from '../import/restore-evidence';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';
import { loadAwsFreshEnvironmentDeployment, type AwsAssetReader } from './aws-assets';
import type { AwsFreshEnvironmentLocation } from './deployment-config';
import {
  loadAwsFreshEnvironment,
  type LoadAwsFreshEnvironmentInput,
} from './load-fresh-environment';

const writes = vi.hoisted(() => ({ composed: false }));
vi.mock('../admin/admin-api-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin/admin-api-config')>();
  return {
    ...actual,
    // The real rule; only "does this composition write" is switched, since no profile writes yet.
    awsAdminApiComposesWrites: (config: Parameters<typeof actual.awsAdminApiComposesWrites>[0]) =>
      writes.composed || actual.awsAdminApiComposesWrites(config),
  };
});

const ADMIN = 'https://admin.example.test';
const adminApi = { profile: 'm0', mode: 'read_only', origin: ADMIN } as const;
const url = (user: string, database: string) =>
  `postgres://${user}:secret@db.example.test/${database}?sslmode=verify-full`;
const base = {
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
const withControl = {
  ...base,
  controlDatabaseUrl: url('authrim_control_runtime', 'authrim_control'),
  controlDatabaseOwnerUrl: url('authrim_control', 'authrim_control'),
};

function assets(
  secretValue: unknown,
  api: { profile: string; mode: string; origin: string } = adminApi
) {
  const manifestBytes = new TextEncoder().encode(
    canonicalRestoreJson({
      kind: 'fresh_environment',
      formatVersion: 1,
      environmentName: 'aws-fresh',
      adminApi: api,
    })
  );
  const location: AwsFreshEnvironmentLocation = {
    region: 'ap-northeast-1',
    bucket: 'authrim-test-assets',
    bucketOwner: '123456789012',
    secretArn: 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:test-abcdef',
    secretVersionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    manifestKey: 'manifest.json',
    manifestVersionId: 'manifest-version',
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
  };
  const reader: AwsAssetReader = {
    getSecret: vi.fn(async () => ({
      arn: location.secretArn,
      versionId: location.secretVersionId,
      value: JSON.stringify(secretValue),
    })),
    getObject: vi.fn(async () => ({
      versionId: location.manifestVersionId,
      size: manifestBytes.length,
      body: (async function* () {
        yield manifestBytes;
      })(),
      close: () => undefined,
    })),
    close: () => undefined,
  };
  const loaded = { platformAdmin: { tenantId: 'default' }, close: async () => undefined };
  const loadEnvironment = vi.fn(async (_input: LoadAwsFreshEnvironmentInput) => loaded);
  const load = () =>
    loadAwsFreshEnvironmentDeployment({
      location,
      reader,
      loadEnvironment: loadEnvironment as never,
    });
  return { load, loadEnvironment };
}

beforeEach(() => {
  writes.composed = false;
});

describe('loadAwsFreshEnvironmentDeployment with the Control database', () => {
  it('hands on the Control runtime role, never its owner', async () => {
    const value = assets(withControl);
    await value.load();
    const input = value.loadEnvironment.mock.calls[0][0];
    expect(input.control).toEqual({ connectionString: withControl.controlDatabaseUrl });
    expect(JSON.stringify(input)).not.toContain(withControl.controlDatabaseOwnerUrl);
  });

  it('hands on nothing for Control without it (the m0 composition runs as before)', async () => {
    const value = assets(base);
    await value.load();
    expect(value.loadEnvironment.mock.calls[0][0]).not.toHaveProperty('control');
  });

  it.each([
    ['the runtime role without its owner', { ...withControl, controlDatabaseOwnerUrl: undefined }],
    ['the owner without the runtime role', { ...withControl, controlDatabaseUrl: undefined }],
    [
      'a runtime role that is the owner',
      { ...withControl, controlDatabaseUrl: withControl.controlDatabaseOwnerUrl },
    ],
    [
      'a runtime role that is the Admin runtime role',
      { ...withControl, controlDatabaseUrl: url('authrim_admin_runtime', 'authrim_control') },
    ],
    [
      'a runtime role on the Admin database',
      { ...withControl, controlDatabaseUrl: url('authrim_control_runtime', 'authrim_admin') },
    ],
    [
      'an Admin runtime role that is the Control owner',
      { ...withControl, adminDatabaseUrl: url('authrim_control', 'authrim_admin') },
    ],
    [
      'a plaintext Control URL',
      {
        ...withControl,
        controlDatabaseUrl: 'postgres://authrim_control_runtime:s@db.example.test/authrim_control',
      },
    ],
  ])('refuses %s', async (_name, secretValue) => {
    const value = assets(JSON.parse(JSON.stringify(secretValue)));
    await expect(value.load()).rejects.toThrow('aws_deployment_load_failed');
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });

  it('refuses a writing composition without the Control database by name, before loading', async () => {
    writes.composed = true;
    const value = assets(base);
    await expect(value.load()).rejects.toThrow(/^aws_admin_api_control_database_required$/u);
    expect(value.loadEnvironment).not.toHaveBeenCalled();
    // With it, the same composition still needs the admin audit log store, by name.
    const controlOnly = assets(withControl);
    await expect(controlOnly.load()).rejects.toThrow(/^aws_admin_api_audit_store_required$/u);
    expect(controlOnly.loadEnvironment).not.toHaveBeenCalled();
    // With both, it loads and hands the store to the environment.
    const adminAuditLogStore = generateAwsAdminAuditLogStore();
    const both = assets({ ...withControl, adminAuditLogStore });
    await both.load();
    expect(both.loadEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({ adminAuditLogStore })
    );
  });
});

describe('loadAwsFreshEnvironmentDeployment with the Core writer role', () => {
  const directory = { profile: 'm3_directory', mode: 'read_write', origin: ADMIN } as const;
  const administration = { profile: 'm2_admin', mode: 'read_write', origin: ADMIN } as const;
  const writer = url('authrim_core_admin_writer', 'authrim_core');
  const writing = () => ({ ...withControl, adminAuditLogStore: generateAwsAdminAuditLogStore() });

  it('hands the writer on under m3_directory, and refuses m3_directory without it by name', async () => {
    const value = assets({ ...writing(), adminCoreWriterDatabaseUrl: writer }, directory);
    await value.load();
    const input = value.loadEnvironment.mock.calls[0][0];
    expect(input.adminApi.adminCoreWriterDatabaseUrl).toBe(writer);
    expect(input.adminApi.adminCoreDatabaseUrl).toBe(base.adminCoreDatabaseUrl);
    const missing = assets(writing(), directory);
    await expect(missing.load()).rejects.toThrow(
      /^aws_admin_api_core_writer_database_url_required$/u
    );
    expect(missing.loadEnvironment).not.toHaveBeenCalled();
  });

  it('never hands the writer on under any other profile', async () => {
    const value = assets({ ...writing(), adminCoreWriterDatabaseUrl: writer }, administration);
    await value.load();
    expect(value.loadEnvironment.mock.calls[0][0].adminApi).not.toHaveProperty(
      'adminCoreWriterDatabaseUrl'
    );
  });

  it.each([
    ['a writer without the audit store', { ...withControl, adminCoreWriterDatabaseUrl: writer }],
    ['the Core owner as writer', { adminCoreWriterDatabaseUrl: base.coreDatabaseUrl }],
    ['the Core reader as writer', { adminCoreWriterDatabaseUrl: base.adminCoreDatabaseUrl }],
    [
      'the Admin runtime role as writer',
      { adminCoreWriterDatabaseUrl: url('authrim_admin_runtime', 'authrim_core') },
    ],
    [
      'a writer on another database',
      { adminCoreWriterDatabaseUrl: url('authrim_core_admin_writer', 'authrim_pii') },
    ],
    [
      'a plaintext writer URL',
      {
        adminCoreWriterDatabaseUrl:
          'postgres://authrim_core_admin_writer:s@db.example.test/authrim_core',
      },
    ],
  ])('refuses %s', async (_name, change) => {
    const secretValue = 'controlDatabaseUrl' in change ? change : { ...writing(), ...change };
    // A writer without the store is refused even where nothing would use it (read-only m0).
    const value = assets(
      JSON.parse(JSON.stringify(secretValue)),
      'controlDatabaseUrl' in change ? adminApi : directory
    );
    await expect(value.load()).rejects.toThrow('aws_deployment_load_failed');
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });
});

describe('loadAwsFreshEnvironmentDeployment with the Lookup writer role', () => {
  const clients = { profile: 'm4_clients', mode: 'read_write', origin: ADMIN } as const;
  const directory = { profile: 'm3_directory', mode: 'read_write', origin: ADMIN } as const;
  const coreWriter = url('authrim_core_admin_writer', 'authrim_core');
  const owner = url('authrim_lookup', 'authrim_lookup');
  const writer = url('authrim_lookup_admin_writer', 'authrim_lookup');
  const writing = () => ({
    ...withControl,
    adminAuditLogStore: generateAwsAdminAuditLogStore(),
    adminCoreWriterDatabaseUrl: coreWriter,
  });

  it('hands the writer on under m4_clients, and refuses m4_clients without it by name', async () => {
    const value = assets(
      { ...writing(), lookupDatabaseOwnerUrl: owner, adminLookupWriterDatabaseUrl: writer },
      clients
    );
    await value.load();
    const input = value.loadEnvironment.mock.calls[0][0];
    expect(input.adminApi.adminLookupWriterDatabaseUrl).toBe(writer);
    expect(input.adminApi.adminCoreWriterDatabaseUrl).toBe(coreWriter);
    const missing = assets(writing(), clients);
    await expect(missing.load()).rejects.toThrow(
      /^aws_admin_api_lookup_writer_database_url_required$/u
    );
    expect(missing.loadEnvironment).not.toHaveBeenCalled();
  });

  it('never hands the writer on under any other profile', async () => {
    const value = assets(
      { ...writing(), lookupDatabaseOwnerUrl: owner, adminLookupWriterDatabaseUrl: writer },
      directory
    );
    await value.load();
    expect(value.loadEnvironment.mock.calls[0][0].adminApi).not.toHaveProperty(
      'adminLookupWriterDatabaseUrl'
    );
  });

  it.each([
    ['a writer without its owner', { adminLookupWriterDatabaseUrl: writer }],
    ['an owner without its writer', { lookupDatabaseOwnerUrl: owner }],
    [
      'the Lookup owner as writer',
      { lookupDatabaseOwnerUrl: owner, adminLookupWriterDatabaseUrl: owner },
    ],
    [
      'the Core writer as Lookup writer',
      { lookupDatabaseOwnerUrl: owner, adminLookupWriterDatabaseUrl: coreWriter },
    ],
    [
      'a writer on another database',
      {
        lookupDatabaseOwnerUrl: owner,
        adminLookupWriterDatabaseUrl: url('authrim_lookup_admin_writer', 'authrim_core'),
      },
    ],
  ])('refuses %s', async (_name, change) => {
    const value = assets(JSON.parse(JSON.stringify({ ...writing(), ...change })), clients);
    await expect(value.load()).rejects.toThrow('aws_deployment_load_failed');
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });
});

describe('loadAwsFreshEnvironmentDeployment with the PII writer role', () => {
  const clients = { profile: 'm4_clients', mode: 'read_write', origin: ADMIN } as const;
  const coreWriter = url('authrim_core_admin_writer', 'authrim_core');
  const lookupOwner = url('authrim_lookup', 'authrim_lookup');
  const lookupWriter = url('authrim_lookup_admin_writer', 'authrim_lookup');
  const writer = url('authrim_pii_admin_writer', 'authrim_pii');
  const keyring = JSON.stringify({ current: 1, keys: { '1': 'K'.repeat(43) } });
  const writing = () => ({
    ...withControl,
    adminAuditLogStore: generateAwsAdminAuditLogStore(),
    adminCoreWriterDatabaseUrl: coreWriter,
    lookupDatabaseOwnerUrl: lookupOwner,
    adminLookupWriterDatabaseUrl: lookupWriter,
  });

  it('accepts a secret that has them, and hands neither on to a profile that does not write PII', async () => {
    const value = assets(
      { ...writing(), adminPiiWriterDatabaseUrl: writer, tombstoneHmacKeyring: keyring },
      clients
    );
    await value.load();
    const input = value.loadEnvironment.mock.calls[0][0];
    expect(input.adminApi).not.toHaveProperty('adminPiiWriterDatabaseUrl');
    expect(input.adminApi).not.toHaveProperty('tombstoneHmacKeyring');
    expect(input.adminApi.adminPiiDatabaseUrl).toBe(base.adminPiiDatabaseUrl);
  });

  // Each case changes one complete secret (undefined drops a field).
  it.each([
    ['a writer without the keyring', { tombstoneHmacKeyring: undefined }],
    ['a keyring without the writer', { adminPiiWriterDatabaseUrl: undefined }],
    [
      'a writer without the Lookup writer',
      { lookupDatabaseOwnerUrl: undefined, adminLookupWriterDatabaseUrl: undefined },
    ],
    ['the PII owner as writer', { adminPiiWriterDatabaseUrl: base.piiDatabaseUrl }],
    ['the PII reader as writer', { adminPiiWriterDatabaseUrl: base.adminPiiDatabaseUrl }],
    [
      'the Core writer as PII writer',
      { adminPiiWriterDatabaseUrl: url('authrim_core_admin_writer', 'authrim_pii') },
    ],
    [
      'the Lookup writer as PII writer',
      { adminPiiWriterDatabaseUrl: url('authrim_lookup_admin_writer', 'authrim_pii') },
    ],
    [
      'the Admin runtime role as PII writer',
      { adminPiiWriterDatabaseUrl: url('authrim_admin_runtime', 'authrim_pii') },
    ],
    [
      'a writer on another database',
      { adminPiiWriterDatabaseUrl: url('authrim_pii_admin_writer', 'authrim_core') },
    ],
    ['a malformed keyring', { tombstoneHmacKeyring: '{"current":1}' }],
  ])('refuses %s', async (_name, change) => {
    const secretValue = {
      ...writing(),
      adminPiiWriterDatabaseUrl: writer,
      tombstoneHmacKeyring: keyring,
      ...change,
    };
    const value = assets(JSON.parse(JSON.stringify(secretValue)), clients);
    await expect(value.load()).rejects.toThrow('aws_deployment_load_failed');
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });

  const users = { profile: 'm5_users', mode: 'read_write', origin: ADMIN } as const;

  it('hands the writer and the keyring on to m5_users', async () => {
    const value = assets(
      { ...writing(), adminPiiWriterDatabaseUrl: writer, tombstoneHmacKeyring: keyring },
      users
    );
    await value.load();
    const input = value.loadEnvironment.mock.calls[0][0];
    expect(input.adminApi.adminPiiWriterDatabaseUrl).toBe(writer);
    expect(input.adminApi.tombstoneHmacKeyring).toBe(keyring);
    expect(input.lookupReadKeys).toHaveLength(1);
  });

  it('refuses m5_users without the PII writer, by name', async () => {
    const value = assets(writing(), users);
    await expect(value.load()).rejects.toThrow('aws_admin_api_pii_writer_database_url_required');
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });

  // The secret holds at most two keys (current and previous); two is the case to refuse.
  it('refuses m5_users with two Lookup keys at start-up, by name', async () => {
    const lookupReadKeys = Array.from({ length: 2 }, (_unused, index) => ({
      generation: index + 1,
      secret: `synthetic-lookup-key-${index}-with-at-least-32-bytes`,
    }));
    const value = assets(
      {
        ...writing(),
        lookupReadKeys,
        adminPiiWriterDatabaseUrl: writer,
        tombstoneHmacKeyring: keyring,
      },
      users
    );
    await expect(value.load()).rejects.toThrow(
      'aws_admin_api_users_lookup_key_rotation_unsupported'
    );
    expect(value.loadEnvironment).not.toHaveBeenCalled();
  });

  it('keeps accepting two Lookup keys under a profile that writes no account', async () => {
    const value = assets(
      {
        ...writing(),
        lookupReadKeys: [
          { generation: 1, secret: 'synthetic-lookup-key-0-with-at-least-32-bytes' },
          { generation: 2, secret: 'synthetic-lookup-key-1-with-at-least-32-bytes' },
        ],
      },
      clients
    );
    await value.load();
    expect(value.loadEnvironment).toHaveBeenCalledOnce();
  });
});

function loaderHarness(controlFails = false) {
  const opened: Array<
    DatabaseAdapter & {
      url: string;
      close: ReturnType<typeof vi.fn>;
      query: ReturnType<typeof vi.fn>;
    }
  > = [];
  const createDatabase = vi.fn((connectionString: string) => {
    const db = {
      url: connectionString,
      getType: () => 'postgres',
      queryOne: vi.fn(async (_sql: string, params: unknown[]) =>
        connectionString === withControl.controlDatabaseUrl ? null : { id: params[0] }
      ),
      query: vi.fn(async () => {
        if (controlFails && connectionString === withControl.controlDatabaseUrl)
          throw new Error('permission denied');
        return [];
      }),
      close: vi.fn(async () => undefined),
    } as unknown as (typeof opened)[number];
    opened.push(db);
    return db;
  });
  const createStateDb = vi.fn(
    () =>
      ({
        query: vi.fn(async () => ({
          rows: Object.entries({
            authrim_aws_account_auth_state: [
              'tenant_id',
              'user_id',
              'lifecycle',
              'revoked_after_ms',
            ],
            authrim_aws_passkey_counters: ['tenant_id', 'user_id', 'credential_id', 'counter'],
            authrim_aws_transient_state: ['tenant_id', 'kind', 'id', 'expires_at_ms'],
            authrim_aws_rate_limit_counters: [
              'scope_kind',
              'scope_id',
              'key_hash',
              'request_count',
            ],
            authrim_aws_replay_jtis: ['tenant_id', 'key_hash', 'expires_at_ms'],
            authrim_aws_audit_events: ['tenant_id', 'id', 'payload'],
            authrim_aws_saml_persistent_nameids: ['tenant_id', 'registry_key', 'value_json'],
            authrim_aws_authorization_codes: ['tenant_id', 'code_sha256', 'expires_at_ms'],
            authrim_aws_restore_activations: [
              'tenant_id',
              'restore_id',
              'status',
              'evidence_sha256',
            ],
          }).flatMap(([table_name, columns]) =>
            columns.map((column_name) => ({ table_name, column_name }))
          ),
          rowCount: null,
        })),
        end: vi.fn(async () => undefined),
      }) as unknown as PostgresQueryClient & { end(): Promise<void> }
  );
  const input: LoadAwsFreshEnvironmentInput = {
    environmentName: 'aws-fresh',
    adminApi: {
      config: adminApi,
      adminDatabaseUrl: base.adminDatabaseUrl,
      adminCoreDatabaseUrl: base.adminCoreDatabaseUrl,
      adminPiiDatabaseUrl: base.adminPiiDatabaseUrl,
      loggingCursorHmacSecret: base.loggingCursorHmacSecret,
    },
    state: { connectionString: base.stateDatabaseUrl },
    lookupReadKeys: base.lookupReadKeys,
    ingress: { originVerifySecret: base.adminIngressVerifySecret },
    control: { connectionString: withControl.controlDatabaseUrl },
  };
  return { input, createDatabase, createStateDb, opened };
}

const FENCE_TABLES = [
  'control_operation_targets',
  'control_operations',
  'control_release_migration_rollouts',
  'control_release_migration_targets',
];

describe('loadAwsFreshEnvironment with the Control database', () => {
  it('opens the Control runtime role, probes the fence tables and serves the real read', async () => {
    const harness = loaderHarness();
    const loaded = await loadAwsFreshEnvironment(harness.input, harness);
    expect(harness.createDatabase.mock.calls.map(([value]) => value)).toEqual([
      base.adminDatabaseUrl,
      base.adminCoreDatabaseUrl,
      base.adminPiiDatabaseUrl,
      withControl.controlDatabaseUrl,
    ]);
    expect(harness.createDatabase).not.toHaveBeenCalledWith(withControl.controlDatabaseOwnerUrl);
    const control = harness.opened[3];
    expect(control.query.mock.calls).toEqual(
      FENCE_TABLES.map((table) => [`SELECT 1 AS present FROM ${table} LIMIT 1`, []])
    );
    const env = loaded.platformAdmin.admin.env() as unknown as {
      CONTROL: Record<string, unknown> & {
        getReleaseMigrationRolloutStatus(): Promise<Record<string, unknown>>;
      };
    };
    // Reads only: the fence's method and nothing else (shared code needing another refuses).
    expect(Object.keys(env.CONTROL)).toEqual(['getReleaseMigrationRolloutStatus']);
    await expect(env.CONTROL.getReleaseMigrationRolloutStatus()).resolves.toMatchObject({
      operationId: null,
      phase: 'idle',
      adminMutationMode: 'available',
    });
    // Read from the Control connection, for this environment's name.
    expect(control.queryOne).toHaveBeenCalledWith(
      expect.stringContaining('FROM control_operations operation'),
      ['aws-fresh']
    );
    await loaded.close();
    expect(control.close).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the Control database is not as initialise left it', async () => {
    const harness = loaderHarness(true);
    await expect(loadAwsFreshEnvironment(harness.input, harness)).rejects.toThrow(
      'aws_fresh_environment_load_failed'
    );
    for (const db of harness.opened) expect(db.close).toHaveBeenCalledTimes(1);
  });
});
