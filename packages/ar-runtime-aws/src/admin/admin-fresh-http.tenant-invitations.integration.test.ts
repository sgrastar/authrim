// The invitations of a tenant on a fresh environment composed with the tenants profile
// (`m6_tenants`, mode `read_write`), end to end inside this runtime over SQLite stand-ins for its
// five databases: created, listed and cancelled through the API, for the platform tenant and for a
// tenant created through the API. Who may write which column is checked on PostgreSQL only.
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import {
  type AdminRequest,
  ADMIN_ORIGIN,
  enrolAndSignInFirstAdmin,
  ORIGIN_VERIFY,
  sendAdminRequest,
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
const lookup = migrated('lookup');
const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': admin,
  'postgresql://reader@db/core': core,
  'postgresql://writer@db/core': core,
  'postgresql://reader@db/pii': pii,
  'postgresql://writer@db/pii': pii,
  'postgresql://runtime@db/control': migrated('control'),
  'postgresql://writer@db/lookup': lookup,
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
    environmentName: 'env-tenant-invitations-test',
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

describe('tenant invitations of a fresh environment at m6_tenants', () => {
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

  const invitations = () => core.query<{ id: string }>('SELECT id FROM tenant_invitations');
  /** The intents recorded for the tenant's invitations, each checked to have its outcome. */
  const recordedChanges = async (tenantId: string) => {
    const ids = (
      await admin.query<{ id: string }>(
        `SELECT id FROM admin_audit_log
          WHERE event_kind = 'receipt' AND tenant_id = ? AND id LIKE 'admin-directory-%'`,
        [tenantId]
      )
    ).map((row) => row.id);
    const intent = /^admin-directory-intent-(tenant-invitation-(?:create|cancel))-(.+)$/u;
    return ids
      .map((id) => intent.exec(id))
      .filter((match) => match !== null)
      .map(([, code, uuid]) => {
        expect(ids).toContain(`admin-directory-outcome-${code}-${uuid}`);
        return code;
      })
      .sort();
  };

  it.each([
    ['default', 'https://login.id.example.test'],
    ['acme', 'https://acme.id.example.test'],
  ])('creates, lists and cancels one of the tenant %s', async (tenantId, origin) => {
    const path = `/api/admin/tenants/${tenantId}/invitations`;
    const call = (suffix: string, init: AdminRequest = {}) =>
      sendAdminRequest(served.app, `${path}${suffix}`, { cookie, tenantId, ...init });

    // No mail provider is configured: the invitation stands, and its link is in the answer.
    const created = await call('', {
      body: { invited_email: 'new@example.test', max_uses: 2 },
      headers: { 'idempotency-key': `invite-${tenantId}` },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id, token } = created.body as { id: string; token: string };
    expect(created.body).toMatchObject({
      email_sent: false,
      invite_url: `${origin}/discover?invite_token=${token}`,
    });

    const listed = await call('');
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      total: 1,
      items: [{ id, invited_email: 'new@example.test', max_uses: 2, use_count: 0 }],
    });
    expect(JSON.stringify(listed.body)).not.toContain(token);

    const cancelled = await call(`/${id}`, { method: 'DELETE' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(await invitations()).toEqual([]);
    expect((await call(`/${id}`, { method: 'DELETE' })).status).toBe(404);

    expect(await recordedChanges(tenantId)).toEqual([
      'tenant-invitation-cancel',
      'tenant-invitation-create',
    ]);
  });

  it('writes no invitation when the Admin database refuses the record of it', async () => {
    const batch = admin.batch.bind(admin);
    admin.batch = async () => {
      throw new Error('admin_database_unavailable');
    };
    try {
      const refused = await sendAdminRequest(served.app, '/api/admin/tenants/default/invitations', {
        cookie,
        body: {},
        headers: { 'idempotency-key': 'invite-refused' },
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
    } finally {
      admin.batch = batch;
    }
    expect(await invitations()).toEqual([]);
  });
});
