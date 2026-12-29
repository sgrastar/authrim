// The widest serving profile over a fake `pg`: how many connections one instance holds.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  open: new Map<object, string>(),
  peak: 0,
  connected: [] as string[],
  pools: [] as Array<{ connectionString: string; max: number; idleTimeoutMillis?: number }>,
  poolListeners: 0,
  /** What ran on the state pool, with its values. */
  stateQueries: [] as Array<{ sql: string; params: unknown[] }>,
  /** Whether the state database holds the user's authentication state. */
  accountState: false,
  /** Role a statement ran as, by statement. */
  ranAs: [] as Array<{ url: string; sql: string }>,
}));

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const track = (key: object, url: string) => {
    h.open.set(key, url);
    h.peak = Math.max(h.peak, h.open.size);
  };
  class Client {
    private readonly url: string;
    constructor(config: { connectionString: string }) {
      this.url = config.connectionString;
    }
    on() {
      return this;
    }
    async connect() {
      track(this, this.url);
      h.connected.push(this.url);
      await tick();
    }
    async query(sql: string, params: unknown[] = []) {
      h.ranAs.push({ url: this.url, sql });
      await tick();
      if (sql.includes('AS account_metadata_json'))
        return {
          rows: [
            {
              user_id: 'user-1',
              account_type: 'user',
              account_lifecycle_state: 'active',
              subject_lifecycle_state: 'active',
              directory_publication_state: 'active',
              account_updated_at: 1_700_000_000_000,
              subject_updated_at: 1_700_000_000_000,
              account_metadata_json: null,
            },
          ],
          rowCount: 1,
        };
      const id = sql.startsWith('SELECT id FROM') ? params[0] : 'x';
      return { rows: [{ id }], rowCount: 1 };
    }
    async end() {
      await tick();
      h.open.delete(this);
    }
  }
  class Pool {
    private readonly url: string;
    constructor(config: { connectionString: string; max: number; idleTimeoutMillis?: number }) {
      this.url = config.connectionString;
      h.pools.push(config);
    }
    on(event: string) {
      if (event === 'error') h.poolListeners += 1;
      return this;
    }
    async query(sql: string, params: unknown[] = []) {
      h.stateQueries.push({ sql, params });
      // The one connection of the pool; it stays open between statements.
      if (!h.open.has(this)) track(this, this.url);
      await tick();
      if (sql.includes('aws-account-auth:adopt-core-lifecycle')) {
        h.accountState = true;
        return {
          rows: [
            {
              lifecycle: params[3],
              lifecycle_version_ms: params[4],
              lifecycle_operation_id: 'core-follow',
              revoked_after_ms: null,
              last_login_at_ms: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('aws-account-auth:revoke-all'))
        return { rows: h.accountState ? [{ revoked_after_ms: params[3] }] : [], rowCount: null };
      if (sql.includes('AS revoked')) return { rows: [{ revoked: '2' }], rowCount: 1 };
      const { AWS_RUNTIME_SCHEMA_REQUIRED_COLUMNS: columns } =
        await import('../import/aws-schema-bootstrap');
      return {
        rows: Object.entries(columns).flatMap(([table_name, names]) =>
          names.map((column_name) => ({ table_name, column_name }))
        ),
        rowCount: null,
      };
    }
    async end() {
      h.open.delete(this);
    }
  }
  return { ...actual, Client, Pool };
});

/** Every role adapter the loader opened, over the real implementation. */
const adapters = vi.hoisted(() => [] as Array<{ url: string; db: DatabaseAdapter }>);
vi.mock('../admin/admin-database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin/admin-database')>();
  return {
    ...actual,
    createAwsAdminDatabaseAdapter: (
      ...args: Parameters<typeof actual.createAwsAdminDatabaseAdapter>
    ) => {
      const db = actual.createAwsAdminDatabaseAdapter(...args);
      adapters.push({ url: args[0], db });
      return db;
    },
  };
});

import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { SERVING_INSTANCE_CONNECTION_BUDGET } from './connection-budget';
import {
  loadAwsFreshEnvironment,
  type LoadAwsFreshEnvironmentInput,
} from './load-fresh-environment';
import { AWS_RUNTIME_STAGE } from '../stage';
import {
  recordUserSessionRevocationEndingSessions,
  revokeUserRefreshTokenFamilies,
} from '@authrim/ar-lib-core';

const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const ADMIN = 'https://admin.example.test';
const url = (role: string) => `postgresql://${role}:p@db.internal:5432/p?sslmode=verify-full`;
const STATE = url('state');

const ADMIN_ROLES = ['admin_runtime', 'core_writer', 'pii_writer', 'control', 'lookup_writer'];
const TENANT_ROLES = [
  'core_end_user',
  'settings_reader',
  'pii_end_user',
  'core_route',
  'lookup_route',
  'mapping_reader',
  'mapping_review',
];

function input(): LoadAwsFreshEnvironmentInput {
  return {
    environmentName: 'aws-fresh',
    adminApi: {
      config: { profile: 'm6_tenants', mode: 'read_write', origin: ADMIN },
      adminDatabaseUrl: url('admin_runtime'),
      adminCoreDatabaseUrl: url('core_reader'),
      adminPiiDatabaseUrl: url('pii_reader'),
      adminCoreWriterDatabaseUrl: url('core_writer'),
      adminLookupWriterDatabaseUrl: url('lookup_writer'),
      adminPiiWriterDatabaseUrl: url('pii_writer'),
      tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
      loggingCursorHmacSecret: 'l'.repeat(43),
    },
    control: { connectionString: url('control') },
    adminAuditLogStore: generateAwsAdminAuditLogStore(),
    state: { connectionString: STATE },
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    ingress: { originVerifySecret: 'V'.repeat(43) },
    tenant: {
      manifest: {
        formatVersion: 1,
        tenantId: 'default',
        stage: AWS_RUNTIME_STAGE,
        issuerOrigin: ISSUER,
        loginUiOrigin: LOGIN,
        adminUiOrigin: ADMIN,
        tokenFamilyId: 'AbCdEfGhIjKlMnOpQrStUv',
        keyState: {
          kmsKeyArn:
            'arn:aws:kms:ap-northeast-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        },
      } as never,
      coreEndUserDatabaseUrl: url('core_end_user'),
      settingsReaderDatabaseUrl: url('settings_reader'),
      piiEndUserDatabaseUrl: url('pii_end_user'),
      coreEndUserPublicationDatabaseUrl: url('core_route'),
      lookupEndUserPublicationDatabaseUrl: url('lookup_route'),
      identityMappingReaderDatabaseUrl: url('mapping_reader'),
      identityMappingReviewWriterDatabaseUrl: url('mapping_review'),
      flowHmacSecret: 'f'.repeat(43),
      loginUiProxySecret: 'P'.repeat(43),
    },
  };
}

const grants = {
  assertAdminGrantsReady: async () => undefined,
  assertCoreWriterGrantsReady: async () => undefined,
  assertLookupWriterGrantsReady: async () => undefined,
  assertPiiWriterGrantsReady: async () => undefined,
};

beforeEach(() => {
  h.open.clear();
  h.peak = 0;
  h.accountState = false;
  for (const list of [h.connected, h.pools, h.ranAs, h.stateQueries, adapters]) list.length = 0;
  h.poolListeners = 0;
});

describe('connections of one serving instance', () => {
  it('stays within the budget with both sides in use at once, each role over its own login', async () => {
    const loaded = await loadAwsFreshEnvironment(input(), grants);
    // The publication connection is the Core writer role's second one.
    expect(adapters.map((item) => item.url).sort()).toEqual(
      [...ADMIN_ROLES, 'core_writer', ...TENANT_ROLES].map(url).sort()
    );

    for (let round = 0; round < 3; round += 1) {
      await Promise.all([
        loaded.platformAdmin.admin.assertReady(),
        // The fake database holds no tenant: only the connections this opens matter here.
        loaded.tenant?.readiness.check().catch(() => undefined),
        loaded.tenant?.phase.read().catch(() => undefined),
        loaded.transientState?.getKey({ tenantId: 'default', key: 'k' }).catch(() => undefined),
        ...adapters.map(({ url: role, db }) => db.query(`SELECT '${role}'`)),
        ...adapters.map(({ db }) => db.transaction((tx) => tx.query('SELECT 2'))),
      ]);
      expect(h.peak).toBeLessThanOrEqual(SERVING_INSTANCE_CONNECTION_BUDGET);
    }
    expect(h.peak).toBe(SERVING_INSTANCE_CONNECTION_BUDGET);
    // More connects than roles: some were closed and came back.
    expect(h.connected.length).toBeGreaterThan(adapters.length);
    const labelled = h.ranAs.filter(({ sql }) => sql.startsWith("SELECT 'postgresql:"));
    expect(labelled).toHaveLength(3 * adapters.length);
    for (const { url: role, sql } of labelled) expect(sql).toBe(`SELECT '${role}'`);

    await loaded.close();
    expect(h.open.size).toBe(0);
  });

  it('opens one state pool of one connection, with an error listener, for both sides', async () => {
    const loaded = await loadAwsFreshEnvironment(input(), grants);
    expect(h.pools).toEqual([
      {
        connectionString: STATE,
        max: 1,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 10_000,
      },
    ]);
    expect(h.poolListeners).toBe(1);
    await loaded.close();
  });
});

describe('the state the Admin API revokes a user over', () => {
  it('creates a missing sign-in state from Core, over the Core writer already open', async () => {
    const loaded = await loadAwsFreshEnvironment(input(), grants);
    const env = loaded.platformAdmin.admin.env();
    const opened = adapters.length;
    h.stateQueries.length = 0;
    h.ranAs.length = 0;
    await recordUserSessionRevocationEndingSessions(env, 'default', 'user-1', 1_800_000_000_000);
    expect(h.stateQueries.map(({ sql }) => /aws-account-auth:([a-z-]+)/u.exec(sql)?.[1])).toEqual([
      'revoke-all',
      'adopt-core-lifecycle',
      'revoke-all',
    ]);
    expect(h.stateQueries[1]?.params.slice(3)).toEqual(['active', 1_700_000_000_000, null]);
    const read = h.ranAs.filter(({ sql }) => sql.includes('FROM identity_accounts'));
    expect(read.map((item) => item.url)).toEqual([url('core_writer')]);
    expect(adapters).toHaveLength(opened);
    await loaded.close();
  });

  it("revokes the refresh families in the tenants' own store, not in the Core index", async () => {
    const loaded = await loadAwsFreshEnvironment(input(), grants);
    const env = loaded.platformAdmin.admin.env();
    expect(env.AUTH_RUNTIME_PORTS?.refreshTokens).toBeDefined();
    h.stateQueries.length = 0;
    h.ranAs.length = 0;
    await expect(
      revokeUserRefreshTokenFamilies(env, env.DB, {
        tenantId: 'default',
        userId: 'user-1',
        clientId: 'client-1',
        reason: 'user_wide_revocation',
      })
    ).resolves.toEqual({ familyCount: 2, instanceCount: 2 });
    const [update] = h.stateQueries;
    expect(update?.sql).toMatch(/UPDATE authrim_aws_\w+[\s\S]*SET revoked_at_ms/u);
    expect(update?.params.slice(0, 3)).toEqual(['default', 'user-1', 'user_wide_revocation']);
    expect(update?.params.at(-1)).toBe('client-1');
    expect(h.ranAs).toEqual([]);
    await loaded.close();
  });
});
