import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AwsDataTenantInventory } from '../data-runtime';
import {
  AWS_ADMIN_ENV_KEYS,
  AWS_ADMIN_ENV_UNSET,
  createAwsAdminEnv,
  createAwsAdminRuntime,
  type AwsAdminDatabases,
} from './admin-env';
import { AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX } from './admin-webauthn-challenge-store';

const TENANT = 'tenant-a';
const ISSUER = 'https://tenant-a.example.test';
const config = { profile: 'm0', mode: 'read_only', origin: 'https://admin.example.test' } as const;
const CURSOR_SECRET = 'C'.repeat(43);

function fakeDb(name: string) {
  return {
    name,
    getType: () => 'postgres',
    close: vi.fn(async () => undefined),
  } as unknown as DatabaseAdapter & { name: string; close: ReturnType<typeof vi.fn> };
}

function tenantInventory(core = fakeDb('tenant-core'), pii = fakeDb('tenant-pii')) {
  return {
    tenantId: TENANT,
    allocationScope: 'tenant_exclusive',
    metadataCoreDb: core,
    accountCoreByBindingRef: { 'core-a': core, 'core-b': core },
    accountPiiByBindingRef: { 'pii-a': pii },
    lookupRows: [],
    coreAccountRouteGenerations: {},
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
  } satisfies AwsDataTenantInventory;
}

function tenantEnv(): Env {
  return Object.freeze({
    DEFAULT_TENANT_ID: TENANT,
    ISSUER_URL: ISSUER,
    ALLOWED_ORIGINS: ISSUER,
    ENVIRONMENT: 'production',
    RUNTIME_DATA_PORTS: { marker: 'tenant-data' },
    AUTH_RUNTIME_PORTS: { marker: 'auth' },
    // The tenant's durable audit writer; the admin event port records through it.
    AUDIT_RUNTIME_PORTS: { append: vi.fn(async () => undefined) },
    EVENT_RUNTIME_PORTS: { marker: 'tenant-events' },
    SETTINGS: { marker: 'settings' },
    // Never on the AWS tenant Env today; present here to prove the admin Env replaces or drops them.
    DB: { marker: 'd1' },
    DB_PII: { marker: 'd1-pii' },
    PUBLIC_JWK_JSON: '{}',
    ADMIN_WEBAUTHN_ALLOWED_ORIGINS: 'https://other.example.test',
  }) as unknown as Env;
}

const state = { putKey: vi.fn(), getKey: vi.fn(), deleteKey: vi.fn() };

function databases(): AwsAdminDatabases & Record<string, ReturnType<typeof fakeDb>> {
  return { admin: fakeDb('admin'), core: fakeDb('admin-core'), pii: fakeDb('admin-pii') };
}

function derive(overrides: Partial<Parameters<typeof createAwsAdminEnv>[0]> = {}) {
  return createAwsAdminEnv({
    tenantEnv: tenantEnv(),
    tenantId: TENANT,
    config,
    databases: databases(),
    inventory: tenantInventory(),
    state,
    loggingCursorHmacSecret: CURSOR_SECRET,
    ...overrides,
  });
}

describe('createAwsAdminEnv', () => {
  it('leaves the tenant Env untouched and differs from it only in the admin keys', () => {
    const tenant = tenantEnv();
    const before = { ...tenant };
    const admin = createAwsAdminEnv({
      tenantEnv: tenant,
      tenantId: TENANT,
      config,
      databases: databases(),
      inventory: tenantInventory(),
      state,
      loggingCursorHmacSecret: CURSOR_SECRET,
    }) as unknown as Record<string, unknown>;
    expect(admin).not.toBe(tenant);
    expect({ ...tenant }).toEqual(before);
    expect(tenant).not.toHaveProperty('DB_ADMIN');
    const record = tenant as unknown as Record<string, unknown>;
    const changed = [...new Set([...Object.keys(admin), ...Object.keys(record)])].filter(
      (key) => admin[key] !== record[key]
    );
    const removed = AWS_ADMIN_ENV_UNSET.filter((key) => Object.hasOwn(record, key));
    // Under m0 the setup enrolment, settings, directory and client-write keys are absent from both, so they
    // are not among the changes.
    const composed = AWS_ADMIN_ENV_KEYS.filter(
      (key) =>
        ![
          'ADMIN_API_READ_ONLY_SETUP_ENROLMENT',
          'ADMIN_DIRECTORY_AUDIT_CO_COMMIT',
          'ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS',
          'ADMIN_SETTINGS_SAVE_GUARD',
          'ADMIN_SIGN_IN_CHANGE_GUARD',
          'LOOKUP_ALIAS_DIRECTORY',
          'CLIENT_OWNED_CONFIGURATION',
        ].includes(key)
    );
    expect(changed.sort()).toEqual([...composed, ...removed].sort());
  });

  it('sets the setup enrolment opt-in under m0_setup only, still read-only', () => {
    const setup = derive({ config: { ...config, profile: 'm0_setup' } });
    expect(setup.ADMIN_API_READ_ONLY_SETUP_ENROLMENT).toBe('enabled');
    expect(setup.ADMIN_API_MODE).toBe('read_only');
    const plain = derive();
    expect(plain).not.toHaveProperty('ADMIN_API_READ_ONLY_SETUP_ENROLMENT');
    expect(plain.ADMIN_API_MODE).toBe('read_only');
  });

  it('removes a setup enrolment opt-in the tenant Env carried under m0', () => {
    const carried = Object.freeze({
      ...tenantEnv(),
      ADMIN_API_READ_ONLY_SETUP_ENROLMENT: 'enabled',
    }) as unknown as Env;
    expect(derive({ tenantEnv: carried })).not.toHaveProperty(
      'ADMIN_API_READ_ONLY_SETUP_ENROLMENT'
    );
    expect(
      derive({ tenantEnv: carried, config: { ...config, profile: 'm0_setup' } })
        .ADMIN_API_READ_ONLY_SETUP_ENROLMENT
    ).toBe('enabled');
  });

  it('never carries a human verification restriction into a composition that saves nothing', () => {
    const carried = Object.freeze({
      ...tenantEnv(),
      ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS: 'refuse_changes',
    }) as unknown as Env;
    expect(derive({ tenantEnv: carried })).not.toHaveProperty(
      'ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS'
    );
  });

  it('never carries a sign-in guard into a composition that saves nothing', () => {
    const carried = Object.freeze({
      ...tenantEnv(),
      ADMIN_SETTINGS_SAVE_GUARD: async () => null,
      ADMIN_SIGN_IN_CHANGE_GUARD: async () => null,
    }) as unknown as Env;
    expect(derive({ tenantEnv: carried })).not.toHaveProperty('ADMIN_SETTINGS_SAVE_GUARD');
    expect(derive({ tenantEnv: carried })).not.toHaveProperty('ADMIN_SIGN_IN_CHANGE_GUARD');
  });

  it('sets the admin bindings from the configuration', async () => {
    const dbs = databases();
    const env = derive({ databases: dbs });
    expect(env.DB_ADMIN).toBe(dbs.admin);
    // The tenant directory read by the tenant list and info routes: the admin Core connection.
    expect(env.DB).toBe(dbs.core);
    expect(env).not.toHaveProperty('DB_PII');
    expect(env.ADMIN_API_MODE).toBe('read_only');
    expect(env.ADMIN_UI_URL).toBe(config.origin);
    expect(env.ALLOWED_ORIGINS).toBe(config.origin);
    expect(env.LOGGING_CURSOR_HMAC_SECRET).toBe(CURSOR_SECRET);
    expect(env.ISSUER_URL).toBe(ISSUER);
    expect(env.DEFAULT_TENANT_ID).toBe(TENANT);
    expect(typeof env.CONTROL?.getReleaseMigrationRolloutStatus).toBe('function');
    await expect(env.CONTROL?.getReleaseMigrationRolloutStatus?.()).resolves.toBeTruthy();
  });

  it('leaves everything outside M0 unset', () => {
    const env = derive() as unknown as Record<string, unknown>;
    for (const key of AWS_ADMIN_ENV_UNSET) expect(env).not.toHaveProperty(key);
  });

  it('reads tenant metadata and accounts through the admin connections only', async () => {
    const dbs = databases();
    const env = derive({ databases: dbs });
    const tenant = await env.RUNTIME_DATA_PORTS?.resolveTenant(TENANT);
    expect(tenant?.coreDb).toBe(dbs.core);
    expect(env.RUNTIME_DATA_PORTS).not.toBe(tenantEnv().RUNTIME_DATA_PORTS);
  });

  it('wires the challenge store to the tenant transient store under the admin prefix', async () => {
    const putKey = vi.fn(async () => undefined);
    const env = derive({ state: { putKey, getKey: vi.fn(), deleteKey: vi.fn() } });
    await env.ADMIN_WEBAUTHN_CHALLENGE_STORE?.put('admin_auth', 'challenge-1', 'v', 300);
    const call = (putKey.mock.calls as unknown as Array<[Record<string, unknown>]>)[0][0];
    expect(call).toMatchObject({
      tenantId: TENANT,
      key: `${AWS_ADMIN_WEBAUTHN_CHALLENGE_PREFIX}admin_auth:challenge-1`,
      ttlMs: 300_000,
    });
    expect(String(call.value)).toContain('"value":"v"');
  });

  it("gives the admin side its own event port over the tenant's audit writer", async () => {
    const append = vi.fn(async () => undefined);
    const tenant = Object.freeze({
      ...(tenantEnv() as unknown as Record<string, unknown>),
      AUDIT_RUNTIME_PORTS: { append },
    }) as unknown as Env;
    const env = derive({ tenantEnv: tenant });
    expect(env.EVENT_RUNTIME_PORTS).not.toBe(tenant.EVENT_RUNTIME_PORTS);
    expect(env.AUDIT_RUNTIME_PORTS).toBe(tenant.AUDIT_RUNTIME_PORTS);
    // Admin sign-out's two-segment type is accepted, for this tenant only.
    await env.EVENT_RUNTIME_PORTS?.publish({
      tenantId: TENANT,
      type: 'user.logout',
      data: {},
    });
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, action: 'user.logout' })
    );
    await expect(
      env.EVENT_RUNTIME_PORTS?.publish({
        tenantId: 'tenant-b',
        type: 'user.logout',
        data: {},
      })
    ).rejects.toThrow('aws_event_delivery_unsupported');
    await expect(
      env.EVENT_RUNTIME_PORTS?.publish({ tenantId: TENANT, type: 'logout', data: {} })
    ).rejects.toThrow('aws_event_delivery_unsupported');
  });

  it('refuses a tenant Env without an audit writer', () => {
    const { AUDIT_RUNTIME_PORTS: _audit, ...rest } = tenantEnv() as unknown as Record<
      string,
      unknown
    >;
    expect(() => derive({ tenantEnv: rest as unknown as Env })).toThrow(
      'aws_admin_env_audit_missing'
    );
  });

  it('refuses an inventory whose routes use more than one store of a kind', () => {
    const inventory = tenantInventory();
    expect(() =>
      derive({
        inventory: {
          ...inventory,
          accountCoreByBindingRef: { 'core-a': inventory.metadataCoreDb, 'core-b': fakeDb('x') },
        },
      })
    ).toThrow('aws_admin_data_inventory_unsupported');
    expect(() =>
      derive({
        inventory: {
          ...inventory,
          accountPiiByBindingRef: { 'pii-a': fakeDb('p1'), 'pii-b': fakeDb('p2') },
        },
      })
    ).toThrow('aws_admin_data_inventory_unsupported');
    expect(() => derive({ inventory: { ...inventory, metadataCoreDb: fakeDb('other') } })).toThrow(
      'aws_admin_data_inventory_unsupported'
    );
  });

  it('refuses another tenant, the issuer origin, and a configuration outside M0 read-only', () => {
    expect(() => derive({ tenantId: 'tenant-b' })).toThrow('aws_admin_env_tenant_conflict');
    expect(() => derive({ config: { ...config, origin: ISSUER } })).toThrow(
      'aws_admin_api_origin_conflict'
    );
    expect(() =>
      derive({ config: { ...config, mode: 'read_write' as unknown as 'read_only' } })
    ).toThrow('aws_admin_api_mode_profile_mismatch');
  });
});

describe('createAwsAdminRuntime', () => {
  function runtime() {
    const created: Array<ReturnType<typeof fakeDb>> = [];
    const createDatabase = vi.fn((url: string) => {
      const db = fakeDb(url);
      created.push(db);
      return db;
    });
    const admin = createAwsAdminRuntime({
      tenantEnv: tenantEnv(),
      tenantId: TENANT,
      config,
      inventory: tenantInventory(),
      state,
      assertReady: async () => {},
      rateLimit: { check: vi.fn() },
      adminDatabaseUrl: 'admin-url',
      adminCoreDatabaseUrl: 'core-reader-url',
      adminPiiDatabaseUrl: 'pii-reader-url',
      loggingCursorHmacSecret: CURSOR_SECRET,
      createDatabase,
    });
    return { admin, created, createDatabase };
  }

  it('opens nothing until the admin Env is first used, then builds it once', () => {
    const { admin, createDatabase } = runtime();
    expect(createDatabase).not.toHaveBeenCalled();
    const first = admin.env();
    expect(admin.env()).toBe(first);
    expect(createDatabase.mock.calls.map(([url]) => url)).toEqual([
      'admin-url',
      'core-reader-url',
      'pii-reader-url',
    ]);
    expect(admin.config).toEqual(config);
  });

  it('closes the three admin connections once, and serves no Env afterwards', async () => {
    const { admin, created } = runtime();
    admin.env();
    await admin.close();
    await admin.close();
    expect(created).toHaveLength(3);
    for (const db of created) expect(db.close).toHaveBeenCalledTimes(1);
    expect(() => admin.env()).toThrow('aws_admin_runtime_closed');
  });

  it('reads setup closure through the Admin database and caches only "closed"', async () => {
    const { admin, created } = runtime();
    const answers: unknown[] = [null, null, { closed: 1 }];
    const queryOne = vi.fn(async () => answers.shift() ?? null);
    admin.env();
    Object.assign(created[0], { queryOne });
    expect(await admin.isSetupClosed()).toBe(false);
    expect(await admin.isSetupClosed()).toBe(false);
    expect(await admin.isSetupClosed()).toBe(true);
    expect(await admin.isSetupClosed()).toBe(true);
    expect(queryOne).toHaveBeenCalledTimes(3);
    const [sql, params] = queryOne.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("ra.admin_role_id = 'role_ar_super_admin'");
    expect(sql).toContain('ra.expires_at > ?');
    expect(params).toHaveLength(1);
    expect(typeof params[0]).toBe('number');
    // The reader connections are never asked.
    expect(created[1]).not.toHaveProperty('queryOne');
  });

  it('rejects a closure read the Admin database fails, and serves none after close', async () => {
    const { admin, created } = runtime();
    admin.env();
    Object.assign(created[0], {
      queryOne: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    await expect(admin.isSetupClosed()).rejects.toThrow('boom');
    await admin.close();
    await expect(admin.isSetupClosed()).rejects.toThrow('aws_admin_runtime_closed');
  });

  it('closes nothing when the admin Env was never used', async () => {
    const { admin, createDatabase } = runtime();
    await admin.close();
    expect(createDatabase).not.toHaveBeenCalled();
  });

  it('refuses a configuration outside M0 read-only at composition', () => {
    expect(() =>
      createAwsAdminRuntime({
        tenantEnv: tenantEnv(),
        tenantId: TENANT,
        config: { ...config, mode: 'read_write' },
        inventory: tenantInventory(),
        state,
        assertReady: async () => {},
        rateLimit: { check: vi.fn() },
        adminDatabaseUrl: 'a',
        adminCoreDatabaseUrl: 'c',
        adminPiiDatabaseUrl: 'p',
        loggingCursorHmacSecret: CURSOR_SECRET,
      })
    ).toThrow('aws_admin_api_mode_profile_mismatch');
  });
});
