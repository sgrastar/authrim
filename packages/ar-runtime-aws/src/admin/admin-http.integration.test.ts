// The admin host end to end inside this runtime: the real fetchAwsAdminRequest, the REAL entry
// points (ar-management aws-admin-api, ar-auth aws-admin-sign-in) and the real admin Env from
// createAwsAdminEnv, over SQLite stand-ins for the admin and Core connections, with a real admin
// session. The tenant list and tenant info read the tenant directory through `env.DB`.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import type { AwsDataTenantInventory } from '../data-runtime';
import type { AwsTenantRuntime } from '../http-runtime';
import { createAwsAdminEnv, type AwsAdminRuntime } from './admin-env';
import { fetchAwsAdminRequest } from './admin-http';

type SQLInputValue = null | number | bigint | string | Uint8Array;
interface SQLiteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: SQLInputValue[]): { changes: number | bigint };
    get(...params: SQLInputValue[]): unknown;
    all(...params: SQLInputValue[]): unknown[];
  };
}
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => SQLiteDatabase;
};

const REPO_ROOT = resolve(__dirname, '../../../..');
const TENANT = 'tenant-a';
const ISSUER = 'https://tenant-a.example.test';
const ADMIN = 'https://admin.example.test';

/** `type`: what the adapter reports; the AWS data ports accept only PostgreSQL connections. */
function sqliteAdapter(db: SQLiteDatabase, type = 'postgres'): DatabaseAdapter {
  const bind = (params: unknown[] = []) => params.map((value) => (value ?? null) as SQLInputValue);
  const adapter = {
    async query(sql: string, params?: unknown[]) {
      return db.prepare(sql).all(...bind(params));
    },
    async queryOne(sql: string, params?: unknown[]) {
      return db.prepare(sql).get(...bind(params)) ?? null;
    },
    async execute(sql: string, params?: unknown[]) {
      const result = db.prepare(sql).run(...bind(params));
      return { rowsAffected: Number(result.changes), success: true };
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(adapter);
    },
    async batch(statements: Array<{ sql: string; params?: unknown[] }>) {
      return Promise.all(statements.map((item) => adapter.execute(item.sql, item.params)));
    },
    async isHealthy() {
      return { healthy: true, latencyMs: 1, type: 'sqlite' };
    },
    getType: () => type,
    async close() {},
  };
  return adapter as unknown as DatabaseAdapter;
}

const adminDb = new DatabaseSync(':memory:');
const coreDb = new DatabaseSync(':memory:');
for (const file of ['001_0_5_0_admin_baseline.sql', '012_admin_groups.sql']) {
  adminDb.exec(readRenderedMigrationSql(resolve(REPO_ROOT, 'migrations/admin/d1/'), file));
}
coreDb.exec(
  readRenderedMigrationSql(resolve(REPO_ROOT, 'migrations/core/d1/'), '001_0_5_0_core_baseline.sql')
);
{
  const now = Math.floor(Date.now() / 1000);
  coreDb
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, is_default, created_at, updated_at, lifecycle_state)
       VALUES (?, ?, ?, ?, 1, ?, ?, 'active')`
    )
    .run(TENANT, `code-${TENANT}`, `key-${TENANT}`, 'Tenant A', now, now);
}

/** An administrator of TENANT with a live session and one role; returns the session cookie. */
function signIn(id: string, role: string, scope: 'global' | 'tenant'): string {
  const now = Date.now();
  adminDb
    .prepare(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'active', ?, ?)`
    )
    .run(id, TENANT, `${id}@example.test`, now, now);
  adminDb
    .prepare(
      `INSERT INTO admin_sessions (id, tenant_id, admin_user_id, created_at, expires_at, mfa_verified)
       VALUES (?, ?, ?, ?, ?, 0)`
    )
    .run(`session-${id}`, TENANT, id, now, now + 3_600_000);
  adminDb
    .prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(`assignment-${id}`, TENANT, id, role, scope, scope === 'tenant' ? TENANT : null, now);
  return `authrim_admin_session=session-${id}`;
}
const PLATFORM_ADMIN = signIn('admin-platform', 'role_ar_super_admin', 'global');
const TENANT_ADMIN = signIn('admin-tenant', 'role_ar_tenant_admin', 'tenant');

const core = sqliteAdapter(coreDb);
const config = { profile: 'm0', mode: 'read_only', origin: ADMIN } as const;
const tenantEnv = {
  DEFAULT_TENANT_ID: TENANT,
  ISSUER_URL: ISSUER,
  ALLOWED_ORIGINS: ISSUER,
  ENVIRONMENT: 'production',
  SETTINGS: { get: async () => null },
  AUTH_RUNTIME_PORTS: {
    rateLimit: {
      check: async () => ({ allowed: true, remaining: 100, resetAt: Date.now() / 1000 + 60 }),
    },
  },
} as unknown as Env;
const inventory = {
  tenantId: TENANT,
  allocationScope: 'tenant_exclusive',
  metadataCoreDb: sqliteAdapter(new DatabaseSync(':memory:')),
  accountCoreByBindingRef: {},
  accountPiiByBindingRef: {},
  lookupRows: [],
  coreAccountRouteGenerations: {},
  lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
} as unknown as AwsDataTenantInventory;
inventory.accountCoreByBindingRef = { 'core-a': inventory.metadataCoreDb };
inventory.accountPiiByBindingRef = { 'pii-a': sqliteAdapter(new DatabaseSync(':memory:')) };

const adminEnv = createAwsAdminEnv({
  tenantEnv,
  tenantId: TENANT,
  config,
  databases: {
    admin: sqliteAdapter(adminDb),
    core,
    pii: sqliteAdapter(new DatabaseSync(':memory:')),
  },
  inventory,
  state: { putKey: vi.fn(), getKey: vi.fn(), deleteKey: vi.fn() },
  loggingCursorHmacSecret: 'C'.repeat(43),
});

const admin: AwsAdminRuntime = {
  config,
  assertReady: async () => undefined,
  rateLimit: { check: vi.fn() },
  env: () => adminEnv,
  close: async () => undefined,
};
const tenant = {
  tenantId: TENANT,
  origin: ISSUER,
  env: tenantEnv,
  admin,
  assertReady: async () => undefined,
} satisfies AwsTenantRuntime;

async function get(path: string, cookie: string) {
  const response = await fetchAwsAdminRequest(
    new Request(`${ADMIN}${path}`, {
      headers: { cookie, 'x-tenant-id': TENANT, accept: 'application/json' },
    }),
    tenant,
    '203.0.113.8'
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

describe('admin host through the real entry points and the admin Env', () => {
  it('lists the tenant from the tenant directory (env.DB is the admin Core adapter)', async () => {
    expect(adminEnv.DB).toBe(core);
    const { status, body } = await get('/api/admin/tenants', PLATFORM_ADMIN);
    expect({ status, body }).toMatchObject({
      status: 200,
      body: { tenants: [expect.objectContaining({ id: TENANT })] },
    });
    // The first request loads the whole Admin API; under coverage in CI that alone can pass 5 s.
  }, 30_000);

  it("reads the tenant's info from the same directory", async () => {
    for (const cookie of [PLATFORM_ADMIN, TENANT_ADMIN]) {
      const { status, body } = await get(`/api/admin/tenants/${TENANT}/info`, cookie);
      expect({ status, body }).toMatchObject({
        status: 200,
        body: { tenant_id: TENANT },
      });
    }
  });
});
