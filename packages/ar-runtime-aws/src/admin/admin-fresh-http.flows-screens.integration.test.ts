// The admin console's service flow and screen pages on a fresh environment composed with the
// tenants profile (`m6_tenants`, mode `read_write`), end to end inside this runtime over SQLite
// stand-ins for its five databases: once for the platform tenant and once for a tenant created
// through the API. The PostgreSQL privileges are checked in
// admin-fresh-http.flows-screens.postgres.test.ts.
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildLoginFlowEditor, defaultLoginFlowSpec } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import {
  ADMIN_ORIGIN,
  enrolAndSignInFirstAdmin,
  ORIGIN_VERIFY,
  sendAdminRequest,
  testServiceFlowAndScreenPages,
} from '../__tests__/service-flow-screen-pages';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');

function migrated(family: 'admin' | 'core' | 'pii' | 'control' | 'lookup') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  if (family === 'core') db.exec('PRAGMA foreign_keys = ON');
  return sqliteAdapter(db);
}

const admin = migrated('admin');
const core = migrated('core');
const pii = migrated('pii');
const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': admin,
  'postgresql://reader@db/core': core,
  'postgresql://writer@db/core': core,
  'postgresql://reader@db/pii': pii,
  'postgresql://writer@db/pii': pii,
  'postgresql://runtime@db/control': migrated('control'),
  'postgresql://writer@db/lookup': migrated('lookup'),
};
const keys = new Map<string, string>();
const state = {
  putKey: vi.fn(async (input: { key: string; value: string }) => {
    keys.set(input.key, input.value);
  }),
  getKey: vi.fn(async (input: { key: string }) => keys.get(input.key) ?? null),
  deleteKey: vi.fn(async (input: { key: string }) => keys.delete(input.key)),
};
const allow = vi.fn(async () => ({
  allowed: true,
  remaining: 99,
  resetAt: Date.now() / 1000 + 60,
}));
const audit = createPostgresAuditRuntimePorts(
  {
    query: vi.fn(
      async (_sql: string, values: unknown[]) =>
        ({ rows: [{ id: values[1] }], rowCount: 1 }) as never
    ),
  },
  '*'
);
const store = generateAwsAdminAuditLogStore();

function runtime(profile: 'm0_setup' | 'm6_tenants') {
  const tenants = profile === 'm6_tenants';
  const served = createAwsFreshAdminRuntime({
    config: { profile, mode: tenants ? 'read_write' : 'read_only', origin: ADMIN_ORIGIN },
    environmentName: 'env-flows-screens-test',
    state,
    rateLimit: { check: allow },
    auth: { rateLimit: { check: allow } } as unknown as AuthRuntimePorts,
    audit,
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    adminDatabaseUrl: 'postgresql://runtime@db/admin',
    adminCoreDatabaseUrl: 'postgresql://reader@db/core',
    adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
    ...(tenants
      ? {
          adminCoreWriterDatabaseUrl: 'postgresql://writer@db/core',
          adminLookupWriterDatabaseUrl: 'postgresql://writer@db/lookup',
          adminPiiWriterDatabaseUrl: 'postgresql://writer@db/pii',
          controlDatabaseUrl: 'postgresql://runtime@db/control',
          adminAuditLogStore: store,
          tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
          issuerOrigin: 'https://id.example.test',
          loginUiOrigin: 'https://login.id.example.test',
          tenantProvisioning: {
            tokenFamilyId: 'TokenFamilyIdFixture00',
            dataKeys: memoryKms().port,
          },
        }
      : {}),
    loggingCursorHmacSecret: 'C'.repeat(43),
    assertStateReady: async () => undefined,
    createDatabase: (url: string) => {
      const adapter = adapters[url];
      if (!adapter) throw new Error(`unexpected database ${url}`);
      return adapter;
    },
    // SQLite has no privilege catalogue.
    assertAdminGrantsReady: async () => undefined,
    assertCoreWriterGrantsReady: async () => undefined,
    assertLookupWriterGrantsReady: async () => undefined,
    assertPiiWriterGrantsReady: async () => undefined,
  });
  const { app } = createAwsSamlRuntime({
    tenants: [],
    platformAdmin: {
      tenantId: 'default',
      multiTenant: tenants,
      admin: served,
      ingress: { originVerifySecret: ORIGIN_VERIFY },
    },
  });
  return { admin: served, app };
}

describe('service flow and screen pages of a fresh environment at m6_tenants', () => {
  const served = runtime('m6_tenants');
  let cookie = '';

  beforeAll(async () => {
    const setup = runtime('m0_setup');
    cookie = await enrolAndSignInFirstAdmin({ admin, setup: setup.app, target: served.app });
    await setup.admin.close();
    const created = await sendAdminRequest(served.app, '/api/admin/tenants', {
      cookie,
      body: { id: 'acme', name: 'Acme Tenant' },
      headers: { 'idempotency-key': 'create-acme' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
  }, 60_000);
  afterAll(() => served.admin.close());

  const context = () => ({ app: served.app, cookie, admin, core });
  describe.each(['default', 'acme'])('for the tenant %s', (tenantId) => {
    testServiceFlowAndScreenPages(tenantId, context);
  });

  it('changes nothing in Core when the intent cannot be recorded', async () => {
    const send = (path: string, init: { method?: string; body?: unknown }) =>
      sendAdminRequest(served.app, path, { ...init, cookie });
    const created = await send('/api/admin/flows', {
      body: {
        kind: 'login',
        display_name: 'Recorded first',
        editor: buildLoginFlowEditor(defaultLoginFlowSpec()),
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const flowId = (created.body.flow as { id: string }).id;
    const stored = () =>
      core.queryOne<{ display_name: string }>('SELECT display_name FROM flows WHERE id = ?', [
        flowId,
      ]);
    const markers = () => core.query("SELECT id FROM idempotency_records WHERE scope = 'custom'");
    const intents = () =>
      admin.query(
        `SELECT id FROM admin_audit_log
          WHERE event_kind = 'receipt' AND id LIKE 'admin-directory-intent-%'`
      );
    const before = { markers: (await markers()).length, intents: (await intents()).length };

    await admin.execute(
      "CREATE TRIGGER skip_record BEFORE INSERT ON log_iceberg_records WHEN NEW.record_kind='record' BEGIN SELECT RAISE(IGNORE); END"
    );
    try {
      const refused = await send(`/api/admin/flows/${flowId}`, {
        method: 'PATCH',
        body: { display_name: 'Not recorded' },
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
    } finally {
      await admin.execute('DROP TRIGGER skip_record');
    }

    expect((await stored())?.display_name).toBe('Recorded first');
    expect(await markers()).toHaveLength(before.markers);
    expect(await intents()).toHaveLength(before.intents);
  }, 60_000);
});
