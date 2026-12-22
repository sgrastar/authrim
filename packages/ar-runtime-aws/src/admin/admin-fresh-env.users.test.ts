// The `m5_users` composition: what it adds to the fresh admin Env, which connections it opens and
// how (the statement bound on the writer connections, the separate Core publication connection),
// the in-process account directory's Env, and the PII writer's grant check at readiness. Every
// other profile is composed and connected as before.
import { describe, expect, it, vi } from 'vitest';
import { resolveTenantLoginOrigin } from '@authrim/ar-lib-core/utils/tenant-login-origin';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS } from './admin-database';
import type { AwsAdminDatabases } from './admin-env';
import {
  AWS_FRESH_ADMIN_USERS_COMPOSITION_INVALID,
  AWS_FRESH_ADMIN_USERS_KEYS,
  AWS_FRESH_ADMIN_WRITER_LEVELS,
  createAwsFreshAccountDirectoryEnv,
  createAwsFreshAdminEnv,
  createAwsFreshAdminRuntime,
  type CreateAwsFreshAdminEnvInput,
} from './admin-fresh-env';

const ORIGIN = 'https://admin.example.test';
const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
const KEYRING = JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } });
const USERS = { profile: 'm5_users', mode: 'read_write', origin: ORIGIN } as const;
const CLIENTS = { profile: 'm4_clients', mode: 'read_write', origin: ORIGIN } as const;

function fakeDb(name: string) {
  return {
    name,
    getType: () => 'postgres',
    close: vi.fn(async () => undefined),
  } as unknown as DatabaseAdapter & { name: string; close: ReturnType<typeof vi.fn> };
}

function userDatabases(): AwsAdminDatabases {
  return {
    admin: fakeDb('admin'),
    core: fakeDb('core-writer'),
    pii: fakeDb('pii-writer'),
    control: fakeDb('control'),
    lookup: fakeDb('lookup-writer'),
    corePublication: fakeDb('core-publication'),
  };
}

const auditStore = {
  accessKeyId: 'AKIA',
  secretAccessKey: 's',
} as unknown as NonNullable<CreateAwsFreshAdminEnvInput['auditStore']>;

function envInput(
  overrides: Partial<CreateAwsFreshAdminEnvInput> = {}
): CreateAwsFreshAdminEnvInput {
  return {
    config: USERS,
    environmentName: 'aws-test',
    databases: userDatabases(),
    state: {
      putKey: async () => undefined,
      getKey: async () => null,
      deleteKey: async () => false,
    },
    auth: {} as never,
    audit: { append: async () => undefined },
    lookupReadKeys: [KEY],
    loggingCursorHmacSecret: 'c'.repeat(32),
    auditStore,
    tombstoneHmacKeyring: KEYRING,
    ...overrides,
  };
}

describe('the m5_users admin Env', () => {
  it('adds the account stores, the one Lookup key, no event targets and the keyring', async () => {
    const input = envInput();
    const env = createAwsFreshAdminEnv(input) as unknown as Record<string, unknown>;
    for (const key of AWS_FRESH_ADMIN_USERS_KEYS) expect(env[key]).toBeDefined();
    expect(env.TOMBSTONE_HMAC_KEYRING).toBe(KEYRING);
    const stores = env.ACCOUNT_STORES as {
      byBindingRef(ref: string): unknown;
      lookupForBucket(bucket: number): Promise<unknown>;
    };
    expect(stores.byBindingRef('PLATFORM_TDB_DEFAULT')).toBe(input.databases.core);
    expect(stores.byBindingRef('PLATFORM_TDB_PII_DEFAULT')).toBe(input.databases.pii);
    await expect(stores.lookupForBucket(7)).resolves.toBe(input.databases.lookup);
    await expect(
      (env.ACCOUNT_EVENT_TARGETS as { resolve(): Promise<unknown[]> }).resolve()
    ).resolves.toEqual([]);
    const keys = await (
      env.LOOKUP_HMAC_KEYS as { load(input: { nowMs: number }): Promise<{ state: unknown }> }
    ).load({ nowMs: Date.now() });
    expect(keys.state).toMatchObject({ environmentId: 'aws-test', generation: 1 });
    // Control allocates account routes besides the rollout read.
    const control = env.CONTROL as Record<string, unknown>;
    for (const method of [
      'getReleaseMigrationRolloutStatus',
      'allocateAccountRoute',
      'tryAllocateAccountRoute',
      'commitAccountRoute',
      'releaseAccountRoute',
      'listAccountDirectorySourceShards',
    ])
      expect(typeof control[method]).toBe('function');
    // The Core reach of the handler is the writer connection, not the publication one.
    expect(env.DB).toBe(input.databases.core);
  });

  it.each([
    ['no publication connection', { corePublication: undefined }, {}],
    ['no Lookup connection', { lookup: undefined }, {}],
    ['no Control connection', { control: undefined }, {}],
    ['no keyring', {}, { tombstoneHmacKeyring: undefined }],
    ['an empty keyring', {}, { tombstoneHmacKeyring: '' }],
  ])('refuses to compose with %s', (_label, databases, overrides) => {
    const input = envInput({
      databases: { ...userDatabases(), ...databases },
      ...overrides,
    });
    expect(() => createAwsFreshAdminEnv(input)).toThrow(AWS_FRESH_ADMIN_USERS_COMPOSITION_INVALID);
  });

  it('names the login UI origin as UI_URL and the issuer origin on TENANT_INFO_ISSUER only', () => {
    const LOGIN = 'https://login.example.test';
    const ISSUER = 'https://id.example.test';
    const env = createAwsFreshAdminEnv(
      envInput({ issuerOrigin: ISSUER, loginUiOrigin: LOGIN })
    ) as unknown as Record<string, unknown>;
    expect(env.UI_URL).toBe(LOGIN);
    expect(env.LOGIN_UI_ENABLED).toBe('true');
    expect(env.LOGIN_UI_EXECUTION_HOST_MODE).toBe('dedicated');
    const infoIssuer = env.TENANT_INFO_ISSUER as { issuerOriginOf(id: string): string | undefined };
    expect(infoIssuer.issuerOriginOf('default')).toBe(ISSUER);
    expect(infoIssuer.issuerOriginOf('other')).toBeUndefined();
    // The administrator WebAuthn origins stay the console's.
    expect(env).not.toHaveProperty('ISSUER_URL');
    expect(env).not.toHaveProperty('BASE_DOMAIN');
    const without = createAwsFreshAdminEnv(envInput());
    expect(without).not.toHaveProperty('UI_URL');
    expect(without.LOGIN_UI_ENABLED).toBe('false');
    expect(without).not.toHaveProperty('LOGIN_UI_EXECUTION_HOST_MODE');
    expect(without).not.toHaveProperty('TENANT_INFO_ISSUER');
    for (const badOrigin of [
      'http://login.example.test',
      'https://login.example.test/',
      'https://login.example.test/enroll',
      'https://user@login.example.test',
      'login.example.test',
      '',
    ]) {
      expect(
        () => createAwsFreshAdminEnv(envInput({ loginUiOrigin: badOrigin })),
        badOrigin
      ).toThrow('aws_fresh_admin_env_invalid');
      expect(
        () => createAwsFreshAdminEnv(envInput({ issuerOrigin: badOrigin })),
        badOrigin
      ).toThrow('aws_fresh_admin_env_invalid');
    }
  });

  it("resolves the tenant's login origin to the login UI origin, as the tenant Env does", async () => {
    // The login UI on its own host, and on the issuer's host (the manifest then names the
    // issuer origin as the login UI origin).
    for (const origin of ['https://login.example.test', 'https://issuer.example.test']) {
      const env = createAwsFreshAdminEnv(envInput({ loginUiOrigin: origin }));
      await expect(resolveTenantLoginOrigin(env, 'default')).resolves.toBe(origin);
    }
    // Without a login UI origin there is no login page to send a link to.
    await expect(
      resolveTenantLoginOrigin(createAwsFreshAdminEnv(envInput()), 'default')
    ).rejects.toThrow('tenant_login_origin_unavailable');
  });

  it('refuses a second Lookup key at composition too', () => {
    expect(() =>
      createAwsFreshAdminEnv(envInput({ lookupReadKeys: [KEY, { ...KEY, generation: 2 }] }))
    ).toThrow('aws_admin_api_users_lookup_key_rotation_unsupported');
  });

  it('gives no other profile the users keys, the publication connection or the keyring', () => {
    const { corePublication: _publication, ...databases } = userDatabases();
    const env = createAwsFreshAdminEnv(
      envInput({ config: CLIENTS, databases, tombstoneHmacKeyring: undefined })
    ) as unknown as Record<string, unknown>;
    for (const key of AWS_FRESH_ADMIN_USERS_KEYS) expect(env).not.toHaveProperty(key);
    expect(typeof (env.CONTROL as Record<string, unknown>).allocateAccountRoute).toBe('undefined');
    for (const extra of [
      { databases: userDatabases() },
      { databases, tombstoneHmacKeyring: KEYRING },
    ])
      expect(() => createAwsFreshAdminEnv(envInput({ config: CLIENTS, ...extra }))).toThrow(
        AWS_FRESH_ADMIN_USERS_COMPOSITION_INVALID
      );
  });

  it('runs the account directory over the publication connection only', () => {
    const input = envInput();
    const env = createAwsFreshAdminEnv(input);
    const directoryEnv = createAwsFreshAccountDirectoryEnv(input, env) as unknown as Record<
      string,
      unknown
    >;
    expect(directoryEnv.DB).toBe(input.databases.corePublication);
    const stores = directoryEnv.ACCOUNT_STORES as { byBindingRef(ref: string): unknown };
    expect(stores.byBindingRef('PLATFORM_TDB_DEFAULT')).toBe(input.databases.corePublication);
    expect(stores.byBindingRef('PLATFORM_TDB_PII_DEFAULT')).toBe(input.databases.pii);
    expect(directoryEnv.RUNTIME_DATA_PORTS).not.toBe(
      (env as unknown as Record<string, unknown>).RUNTIME_DATA_PORTS
    );
    expect(directoryEnv.TOMBSTONE_HMAC_KEYRING).toBe(KEYRING);
    // The admin Env itself is not changed.
    expect((env as unknown as Record<string, unknown>).DB).toBe(input.databases.core);
  });

  it('needs the users writer level', () => {
    expect(AWS_FRESH_ADMIN_WRITER_LEVELS).toEqual({
      m3_directory: 'directory',
      m4_clients: 'clients',
      m5_users: 'users',
      m6_tenants: 'tenants',
    });
  });
});

describe('the m5_users connections', () => {
  function runtime(config: typeof USERS | typeof CLIENTS) {
    const opened: Array<{ url: string; options: unknown[]; db: ReturnType<typeof fakeDb> }> = [];
    const createDatabase = vi.fn((url: string, ...options: unknown[]) => {
      const db = fakeDb(url);
      opened.push({ url, options, db });
      return db;
    });
    const seams = {
      assertAdminGrantsReady: vi.fn(async () => undefined),
      assertCoreWriterGrantsReady: vi.fn(async () => undefined),
      assertLookupWriterGrantsReady: vi.fn(async () => undefined),
      assertPiiWriterGrantsReady: vi.fn(async () => undefined),
    };
    const admin = createAwsFreshAdminRuntime({
      config,
      environmentName: 'aws-test',
      state: {
        putKey: async () => undefined,
        getKey: async () => null,
        deleteKey: async () => false,
      },
      rateLimit: {} as never,
      auth: {} as never,
      audit: { append: async () => undefined },
      lookupReadKeys: [KEY],
      adminDatabaseUrl: 'admin-url',
      adminCoreDatabaseUrl: 'core-reader-url',
      adminPiiDatabaseUrl: 'pii-reader-url',
      adminCoreWriterDatabaseUrl: 'core-writer-url',
      adminLookupWriterDatabaseUrl: 'lookup-writer-url',
      ...(config.profile === 'm5_users'
        ? { adminPiiWriterDatabaseUrl: 'pii-writer-url', tombstoneHmacKeyring: KEYRING }
        : {}),
      controlDatabaseUrl: 'control-url',
      loggingCursorHmacSecret: 'c'.repeat(32),
      adminAuditLogStore: auditStore,
      assertStateReady: async () => undefined,
      createDatabase,
      ...seams,
    });
    return { admin, opened, seams };
  }

  it('bounds each statement of the four writer connections, and opens the publication one', () => {
    const { admin, opened } = runtime(USERS);
    const env = admin.env() as unknown as Record<string, unknown>;
    const bounded = [{ statementTimeoutMs: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS }];
    expect(AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS).toBe(6875);
    expect(opened.map(({ url, options }) => [url, options])).toEqual([
      ['admin-url', []],
      ['core-writer-url', bounded],
      ['pii-writer-url', bounded],
      ['core-writer-url', bounded],
      ['control-url', []],
      ['lookup-writer-url', bounded],
    ]);
    const [, core, , publication] = opened;
    expect(env.DB).toBe(core?.db);
    const directoryEnv = admin.accountDirectoryEnv?.() as unknown as Record<string, unknown>;
    expect(directoryEnv.DB).toBe(publication?.db);
    expect(publication?.db).not.toBe(core?.db);
  });

  it('closes the publication connection with the others', async () => {
    const { admin, opened } = runtime(USERS);
    admin.env();
    await admin.close();
    for (const { db } of opened) expect(db.close).toHaveBeenCalledOnce();
    expect(() => admin.accountDirectoryEnv?.()).toThrow('aws_admin_runtime_closed');
  });

  it('opens every connection of another profile as before, with no directory Env', () => {
    const { admin, opened } = runtime(CLIENTS);
    admin.env();
    expect(opened.map(({ url, options }) => [url, options])).toEqual([
      ['admin-url', []],
      ['core-writer-url', []],
      ['pii-reader-url', []],
      ['control-url', []],
      ['lookup-writer-url', []],
    ]);
    expect(admin.accountDirectoryEnv?.()).toBeUndefined();
  });

  it('checks the PII writer grants at readiness, at the users level for the others', async () => {
    const { admin, opened, seams } = runtime(USERS);
    // The fresh databases check reads seed rows: answer them.
    admin.env();
    for (const { db } of opened)
      Object.assign(db, {
        queryOne: vi.fn(async (sql: string) =>
          sql.includes('admin_roles') ? { id: 'ar_platform_super_admin' } : { id: 'default' }
        ),
        query: vi.fn(async () => []),
      });
    await admin.assertReady().catch(() => undefined);
    expect(seams.assertPiiWriterGrantsReady).toHaveBeenCalledWith(opened[2]?.db);
    expect(seams.assertCoreWriterGrantsReady).toHaveBeenCalledWith(opened[1]?.db, 'users');
    expect(seams.assertLookupWriterGrantsReady).toHaveBeenCalledWith(opened[5]?.db, 'users');
    expect(seams.assertAdminGrantsReady).toHaveBeenCalledWith(opened[0]?.db, 'users');
  });

  it('does not check PII writer grants under another profile', async () => {
    const { admin, seams } = runtime(CLIENTS);
    await admin.assertReady().catch(() => undefined);
    expect(seams.assertPiiWriterGrantsReady).not.toHaveBeenCalled();
  });
});
