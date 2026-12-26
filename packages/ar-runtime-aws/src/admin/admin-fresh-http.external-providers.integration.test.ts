// Provider administration on a fresh environment composed with the tenants profile (`m6_tenants`),
// through the Admin API over SQLite stand-ins for its databases.
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import {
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

const invoke = vi.fn(async () => ({
  status: 404,
  headers: {},
  bodyBase64: '',
}));

function runtime(profile: 'm0_setup' | 'm6_tenants', relay = true) {
  const tenants = profile === 'm6_tenants';
  const served = createAwsFreshAdminRuntime({
    config: { profile, mode: tenants ? 'read_write' : 'read_only', origin: ADMIN_ORIGIN },
    environmentName: 'env-external-providers-test',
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
          ...(relay ? { externalIdpRelay: { invoke } } : {}),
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

const PROVIDERS = '/api/admin/external-providers';
const PROVIDER = {
  name: 'Example IdP',
  slug: 'example',
  provider_type: 'oidc',
  issuer: 'https://idp.example.test',
  client_id: 'client-1',
  client_secret: 'provider-secret-value',
  authorization_endpoint: 'https://idp.example.test/authorize',
  token_endpoint: 'https://idp.example.test/token',
  jwks_uri: 'https://idp.example.test/jwks',
  scopes: 'openid email profile',
};
const rows = () =>
  core.query<{ id: string; name: string; client_secret_encrypted: string }>(
    'SELECT id, name, client_secret_encrypted FROM external_identity_providers'
  );
/** The actions of the audit markers in the Core database, in the order they were committed. */
const markers = async () =>
  (
    await core.query<{ response_body: string }>(
      "SELECT response_body FROM idempotency_records WHERE response_body LIKE '%external_provider.%' ORDER BY created_at, id"
    )
  ).map((row) => /external_provider\.\w+/u.exec(row.response_body)?.[0]);

describe('external providers of a fresh environment at m6_tenants', () => {
  const served = runtime('m6_tenants');
  const withoutRelay = runtime('m6_tenants', false);
  let cookie = '';
  const send = (path: string, init: { method?: string; body?: Record<string, unknown> } = {}) =>
    sendAdminRequest(served.app, path, { cookie, tenantId: 'acme', ...init });

  beforeAll(async () => {
    const setup = runtime('m0_setup');
    cookie = await enrolAndSignInFirstAdmin({ admin, setup: setup.app, target: served.app });
    await setup.admin.close();
    // Its key state is made with it; the platform tenant's is the maintenance job's.
    const created = await sendAdminRequest(served.app, '/api/admin/tenants', {
      cookie,
      body: { id: 'acme', name: 'Acme Tenant' },
      headers: { 'idempotency-key': 'create-acme' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    // A provider is changed after a second passkey check, which is another test's subject.
    const data = { 'security.admin_step_up_enforced': false };
    await new DatabaseSettingsCanonicalStore(admin).create(
      'security',
      { type: 'platform' },
      { data, version: generateVersion(data) }
    );
  }, 60_000);
  afterAll(async () => {
    await served.admin.close();
    await withoutRelay.admin.close();
  });

  it('answers that the bridge is not there without a relay', async () => {
    const answer = await sendAdminRequest(withoutRelay.app, PROVIDERS, {
      cookie,
      tenantId: 'acme',
      body: PROVIDER,
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(503);
    expect(answer.body.error).toBe('service_unavailable');
    expect(await rows()).toEqual([]);
  });

  it('leaves no provider when its audit marker cannot be written', async () => {
    await core.execute(
      "CREATE TRIGGER refuse_marker BEFORE INSERT ON idempotency_records BEGIN SELECT RAISE(ABORT, 'marker refused'); END"
    );
    try {
      const answer = await send(PROVIDERS, { body: PROVIDER });
      expect(answer.status, JSON.stringify(answer.body)).toBe(500);
      expect(await rows()).toEqual([]);
    } finally {
      await core.execute('DROP TRIGGER refuse_marker');
    }
  });

  it('creates, changes and deletes a provider, each with its marker', async () => {
    const created = await send(PROVIDERS, { body: PROVIDER });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const [row] = await rows();
    expect(row.name).toBe('Example IdP');
    expect(row.client_secret_encrypted).not.toContain(PROVIDER.client_secret);
    expect(JSON.stringify(created.body)).not.toContain(PROVIDER.client_secret);
    expect(await markers()).toEqual(['external_provider.create']);

    const listed = await send(PROVIDERS);
    expect(JSON.stringify(listed.body)).toContain(row.id);

    const changed = await send(`${PROVIDERS}/${row.id}`, {
      method: 'PUT',
      body: { name: 'Renamed' },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect((await rows())[0]).toMatchObject({
      name: 'Renamed',
      client_secret_encrypted: row.client_secret_encrypted,
    });
    expect(await markers()).toContain('external_provider.update');

    const deleted = await send(`${PROVIDERS}/${row.id}`, { method: 'DELETE' });
    expect(deleted.status, JSON.stringify(deleted.body)).toBeLessThan(300);
    expect(await rows()).toEqual([]);
    expect([...(await markers())].sort()).toEqual([
      'external_provider.create',
      'external_provider.delete',
      'external_provider.update',
    ]);
  });

  it('does not look an issuer up', async () => {
    const answer = await send(`${PROVIDERS}/discover-oidc`, { body: { issuer: PROVIDER.issuer } });
    expect(answer.status).toBe(404);
    expect(invoke).not.toHaveBeenCalled();
  });
});
