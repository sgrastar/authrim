// The admin host end to end inside this runtime: the real fetchAwsAdminRequest, the REAL entry
// points (ar-management aws-admin-api, ar-auth aws-admin-sign-in) and the real admin Env from
// createAwsAdminEnv, over SQLite stand-ins for the admin and Core connections, with a real admin
// session. The tenant list and tenant info read the tenant directory through `env.DB`.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  readCurrentStreamSql,
  readRenderedMigrationSql,
} from '../../../../test/helpers/migration-source.mjs';
import type { AwsDataTenantInventory } from '../data-runtime';
import type { AwsTenantRuntime } from '../http-runtime';
import { fetchAwsAdminSetup } from '@authrim/ar-auth/aws-admin-setup';
import { createAwsAdminEnv, type AwsAdminRuntime } from './admin-env';
import { fetchAwsAdminRequest } from './admin-http';
import { createAdminSetupClosedCheck } from './admin-setup-state';
import { createAwsEventRuntimePorts } from '../event-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';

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
    // Atomic, like the PostgreSQL adapter: a row count other than `expectedRowsAffected` rolls
    // the whole batch back.
    async batch(
      statements: Array<{ sql: string; params?: unknown[]; expectedRowsAffected?: number }>
    ) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const item of statements) {
          const rowsAffected = Number(db.prepare(item.sql).run(...bind(item.params)).changes);
          if (item.expectedRowsAffected !== undefined && rowsAffected !== item.expectedRowsAffected)
            throw new Error('database_batch_rows_affected_mismatch');
          results.push({ rowsAffected, success: true });
        }
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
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
for (const file of ['001_0_5_0_admin_baseline.sql', '012_admin_groups.sql']) {
  adminDb.exec(readRenderedMigrationSql(resolve(REPO_ROOT, 'migrations/admin/d1/'), file));
}
const coreDb = new DatabaseSync(':memory:');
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
  AUDIT_RUNTIME_PORTS: { append: async () => undefined },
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
  isSetupClosed: async () => true,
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

describe('the atomic test batch', () => {
  it('rolls every statement back when a row count does not match', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id TEXT PRIMARY KEY)');
    const adapter = sqliteAdapter(db);
    await expect(
      adapter.batch([
        { sql: "INSERT INTO t (id) VALUES ('a')", params: [], expectedRowsAffected: 1 },
        { sql: "UPDATE t SET id = 'b' WHERE id = 'missing'", params: [], expectedRowsAffected: 1 },
      ])
    ).rejects.toThrow('database_batch_rows_affected_mismatch');
    expect(db.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 0 });
  });
});

describe('m0_setup through the real entry points and the shared read-only gate', () => {
  // The complete current Admin stream (admin_credentials comes after the baseline).
  const setupDb = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/admin/d1/'))) {
    setupDb.exec(sql);
  }
  const setupAdmin = sqliteAdapter(setupDb);
  const FIRST = 'first-admin';
  const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
  {
    const now = Date.now();
    setupDb
      .prepare(
        `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
         VALUES (?, 'default', 'first@example.test', 'First', 1, 'active', ?, ?)`
      )
      .run(FIRST, now, now);
    setupDb
      .prepare(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
         VALUES ('assignment-first', 'default', ?, 'role_ar_super_admin', 'global', NULL, ?)`
      )
      .run(FIRST, now);
    setupDb
      .prepare(
        `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
         VALUES (?, 'default', ?, 'pending', ?, ?, 'initial_setup')`
      )
      .run(TOKEN, FIRST, now + 3_600_000, now);
  }
  const keys = new Map<string, string>();
  const state = {
    putKey: vi.fn(async (input: { key: string; value: string }) => {
      keys.set(input.key, input.value);
    }),
    getKey: vi.fn(async (input: { key: string }) => keys.get(input.key) ?? null),
    deleteKey: vi.fn(async (input: { key: string }) => keys.delete(input.key)),
  };
  function setupEnv(profile: 'm0' | 'm0_setup') {
    return createAwsAdminEnv({
      tenantEnv,
      tenantId: TENANT,
      config: { ...config, profile },
      databases: { admin: setupAdmin, core, pii: sqliteAdapter(new DatabaseSync(':memory:')) },
      inventory,
      state,
      loggingCursorHmacSecret: 'C'.repeat(43),
    });
  }
  function setupTenant(profile: 'm0' | 'm0_setup') {
    const env = setupEnv(profile);
    const runtime: AwsAdminRuntime = {
      config: { ...config, profile },
      assertReady: async () => undefined,
      rateLimit: {
        check: vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: Date.now() / 1000 })),
      },
      env: () => env,
      isSetupClosed: createAdminSetupClosedCheck(setupAdmin),
      close: async () => undefined,
    };
    return {
      tenantId: TENANT,
      origin: ISSUER,
      env: tenantEnv,
      admin: runtime,
      assertReady: async () => undefined,
    } satisfies AwsTenantRuntime;
  }
  const open = setupTenant('m0_setup');
  async function post(path: string, body: unknown, target = open) {
    const response = await fetchAwsAdminRequest(
      new Request(`${ADMIN}${path}`, {
        method: 'POST',
        headers: { origin: ADMIN, 'content-type': 'application/json', 'x-tenant-id': TENANT },
        body: JSON.stringify(body),
      }),
      target,
      '203.0.113.8'
    );
    return { status: response.status, body: await response.json<Record<string, unknown>>() };
  }

  it('verifies a pending token through the read-only Admin API', async () => {
    const { status, body } = await post('/api/admin/setup-token/verify', { token: TOKEN });
    expect({ status, body }).toEqual({
      status: 200,
      body: { valid: true, user: { id: FIRST, email: 'first@example.test', name: 'First' } },
    });
  }, 30_000);

  it('starts a passkey registration and stores the challenge in the admin challenge store', async () => {
    const { status, body } = await post('/api/admin/setup-token/passkey/options', {
      token: TOKEN,
      rp_id: 'admin.example.test',
    });
    expect(status).toBe(200);
    expect(typeof body.challenge_id).toBe('string');
    expect([...keys.keys()]).toEqual([
      `aws-admin-webauthn-challenge:admin_setup:${String(body.challenge_id)}`,
    ]);
  });

  it('reaches the completion handler (not the read-only refusal)', async () => {
    const { status, body } = await post('/api/admin/setup-token/passkey/complete', {
      token: TOKEN,
      challenge_id: 'unknown-challenge',
      passkey_response: { id: 'x', rawId: 'x', response: {}, type: 'public-key' },
      origin: ADMIN,
    });
    expect({ status, error: body.error }).toEqual({ status: 400, error: 'invalid_request' });
    expect(
      setupDb.prepare('SELECT status FROM admin_setup_tokens WHERE id = ?').get(TOKEN)
    ).toEqual({ status: 'pending' });
  });

  it('does not issue tokens: generate is not routed', async () => {
    expect((await post('/api/admin/setup-token/generate', { recovery_key: 'x' })).status).toBe(404);
  });

  it('serves none of it under m0, and the shared gate refuses it without the opt-in', async () => {
    expect(
      (await post('/api/admin/setup-token/verify', { token: TOKEN }, setupTenant('m0'))).status
    ).toBe(404);
    const refused = await fetchAwsAdminSetup(
      new Request(`${ADMIN}/api/admin/setup-token/verify`, {
        method: 'POST',
        headers: {
          origin: ADMIN,
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.8',
        },
        body: JSON.stringify({ token: TOKEN }),
      }),
      setupEnv('m0'),
      {
        waitUntil: () => undefined,
        passThroughOnException: () => undefined,
        props: {},
      } as unknown as ExecutionContext
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'ADMIN_API_READ_ONLY' });
  });

  it('answers 404 once the first administrator has an active passkey', async () => {
    const now = Date.now();
    setupDb
      .prepare(
        `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status, credential_id, public_key, counter, created_at, updated_at)
         VALUES ('cred-first', 'default', ?, 'primary_passkey', 'active', 'cred-id', 'pk', 0, ?, ?)`
      )
      .run(FIRST, now, now);
    expect(await post('/api/admin/setup-token/verify', { token: TOKEN })).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
    // Cached: removing the passkey again does not reopen setup on this instance.
    setupDb.prepare("DELETE FROM admin_credentials WHERE id = 'cred-first'").run();
    expect((await post('/api/admin/setup-token/verify', { token: TOKEN })).status).toBe(404);
  });
});

describe('restored admin sign-out through the real ar-management entry and audit writer', () => {
  // The tenant Env as bootstrap.ts builds it: the real PostgreSQL audit writer (its checks
  // included) over a recorder of its INSERTs, and the tenant's own event port over it, whose
  // type pattern (three or more segments) refuses admin sign-out's `user.logout`.
  const auditRows: { tenantId: string; action: string; payload: string }[] = [];
  const audit = createPostgresAuditRuntimePorts(
    {
      query: vi.fn(async (_sql: string, values: unknown[]) => {
        const [tenantId, id, , action, payload] = values as [
          string,
          string,
          number,
          string,
          string,
        ];
        auditRows.push({ tenantId, action, payload });
        return { rows: [{ id }], rowCount: 1 } as never;
      }),
    },
    [TENANT]
  );
  const auditedTenantEnv = {
    ...(tenantEnv as unknown as Record<string, unknown>),
    AUDIT_RUNTIME_PORTS: audit,
    EVENT_RUNTIME_PORTS: createAwsEventRuntimePorts({ tenantId: TENANT, audit }),
  } as unknown as Env;
  const env = createAwsAdminEnv({
    tenantEnv: auditedTenantEnv,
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
  const runtime: AwsAdminRuntime = {
    config,
    assertReady: async () => undefined,
    rateLimit: {
      check: vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: Date.now() / 1000 })),
    },
    env: () => env,
    isSetupClosed: async () => true,
    close: async () => undefined,
  };
  const audited = {
    tenantId: TENANT,
    origin: ISSUER,
    env: auditedTenantEnv,
    admin: runtime,
    assertReady: async () => undefined,
  } satisfies AwsTenantRuntime;

  it('answers 200 and records the two-segment user.logout for the tenant', async () => {
    const cookie = signIn('admin-logout', 'role_ar_super_admin', 'global');
    const response = await fetchAwsAdminRequest(
      new Request(`${ADMIN}/api/admin/logout`, {
        method: 'POST',
        headers: {
          cookie,
          origin: ADMIN,
          'content-type': 'application/json',
          'x-tenant-id': TENANT,
          accept: 'application/json',
        },
        body: '{}',
      }),
      audited,
      '203.0.113.8'
    );
    expect(response.status).toBe(200);
    expect(auditRows.map((row) => [row.tenantId, row.action])).toEqual(
      expect.arrayContaining([
        [TENANT, 'user.logout'],
        [TENANT, 'session.user.destroyed'],
      ])
    );
    const cookieValue = cookie.split('=')[1];
    for (const row of auditRows) expect(row.payload).not.toContain(cookieValue);
    // The tenant's own event port still refuses a two-segment type: only the admin Env differs.
    await expect(
      auditedTenantEnv.EVENT_RUNTIME_PORTS?.publish({
        tenantId: TENANT,
        type: 'user.logout',
        data: {},
      })
    ).rejects.toThrow('aws_event_delivery_unsupported');
  }, 30_000);
});
