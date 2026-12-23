// A fresh environment composed with the writing profile (`m1_settings`, mode `read_write`), the
// Control database and the admin audit log store, end to end inside this runtime: the real
// createAwsSamlRuntime and fetchAwsAdminRequest, the REAL entry points (ar-auth setup and sign-in,
// ar-management aws-admin-api) and the real fresh admin Env, over SQLite stand-ins for the Admin,
// Core, PII and Control connections migrated from their current streams. The first administrator
// enrols through the setup profile (as on AWS, before writes are turned on), then signs in to the
// writing runtime, saves the environment banner and reads the save's audit record back.
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  RELEASE_ROLLOUT_STATUS_SCENARIOS,
  RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES,
} from '@authrim/ar-lib-core/test-support/release-rollout-status';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { AwsAdminApiConfig } from './admin-api-config';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';

const REPO_ROOT = resolve(__dirname, '../../../..');
const ADMIN = 'https://admin.example.test';
const EDGE_IP = '130.176.0.1';
const VIEWER_IP = '198.51.100.10';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const BANNER = '/api/admin/platform/settings/environment-banner';
// The parity scenarios' environment, so a seeded rollout is this environment's.
const ENVIRONMENT = 'env-test';

function migrated(family: 'admin' | 'core' | 'pii' | 'control') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  // The D1 streams' triggers are not part of what is checked here; the PostgreSQL streams have none.
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return db;
}
const adminDb = migrated('admin');
const coreDb = migrated('core');
const piiDb = migrated('pii');
const controlDb = migrated('control');
const adapters = {
  'postgresql://runtime@db/admin': sqliteAdapter(adminDb),
  'postgresql://reader@db/core': sqliteAdapter(coreDb),
  'postgresql://reader@db/pii': sqliteAdapter(piiDb),
  'postgresql://runtime@db/control': sqliteAdapter(controlDb),
} as const;
const createDatabase = vi.fn((url: string) => {
  const adapter = adapters[url as keyof typeof adapters];
  if (!adapter) throw new Error(`unexpected database ${url}`);
  return adapter;
});

const keys = new Map<string, string>();
const state = {
  putKey: vi.fn(async (input: { key: string; value: string }) => {
    keys.set(input.key, input.value);
  }),
  getKey: vi.fn(async (input: { key: string }) => keys.get(input.key) ?? null),
  deleteKey: vi.fn(async (input: { key: string }) => keys.delete(input.key)),
};
const allow = vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: Date.now() / 1000 + 60 }));
const audit = createPostgresAuditRuntimePorts(
  {
    query: vi.fn(
      async (_sql: string, values: unknown[]) =>
        ({ rows: [{ id: values[1] }], rowCount: 1 }) as never
    ),
  },
  ['default']
);
// Generated once, as the bootstrap's first initialise does; every runtime below shares it.
const store = generateAwsAdminAuditLogStore();
// SQLite has no privilege catalogue: the grant check of a writing composition is this explicit
// seam here (the real one runs in the PostgreSQL test and refuses any other engine).
const grantsReady = vi.fn(async (_admin: unknown, _profile: string) => undefined);

function runtime(config: Pick<AwsAdminApiConfig, 'profile' | 'mode'>, withStore = true) {
  const admin = createAwsFreshAdminRuntime({
    config: { ...config, origin: ADMIN },
    environmentName: ENVIRONMENT,
    state,
    rateLimit: { check: allow },
    auth: { rateLimit: { check: allow } } as unknown as AuthRuntimePorts,
    audit,
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    adminDatabaseUrl: 'postgresql://runtime@db/admin',
    adminCoreDatabaseUrl: 'postgresql://reader@db/core',
    adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
    controlDatabaseUrl: 'postgresql://runtime@db/control',
    loggingCursorHmacSecret: 'C'.repeat(43),
    ...(withStore ? { adminAuditLogStore: store } : {}),
    assertStateReady: async () => undefined,
    createDatabase,
    assertAdminGrantsReady: grantsReady,
  });
  const { app } = createAwsSamlRuntime({
    tenants: [],
    platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
  });
  return { admin, app };
}

type Served = ReturnType<typeof runtime>['app'];
async function send(
  app: Served,
  path: string,
  init: { method?: string; body?: unknown; cookie?: string; tenant?: string } = {}
) {
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-authrim-origin-verify': VERIFY,
    'cloudfront-viewer-address': `${VIEWER_IP}:46532`,
  };
  if (method !== 'GET') headers.origin = ADMIN;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.cookie) headers.cookie = init.cookie;
  if (init.tenant) headers['x-tenant-id'] = init.tenant;
  const response = await app.fetch(
    new Request(`${ADMIN}${path}`, {
      method,
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    { requestContext: { http: { sourceIp: EDGE_IP } } }
  );
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { text };
  }
  return { status: response.status, body, cookie: response.headers.get('set-cookie') };
}

const count = (sql: string) => (adminDb.prepare(sql).get() as { n: number }).n;
const auditRows = () => [
  count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record'"),
  count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='event_receipt'"),
  count("SELECT COUNT(*) AS n FROM admin_audit_log WHERE event_kind='receipt'"),
];
const documentCount = () => count('SELECT COUNT(*) AS n FROM settings_documents');
const bannerRow = () =>
  adminDb
    .prepare(
      "SELECT version_hash, document_json, projection_state FROM settings_documents WHERE scope_kind='platform' AND category_or_key='environment-banner'"
    )
    .get() as { version_hash: string; document_json: string; projection_state: string } | undefined;

/** Enrolment through the setup profile and its software passkey (as the m0_setup test does). */
async function enrolFirstAdministrator() {
  const now = Date.now();
  adminDb
    .prepare(
      `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
       VALUES (?, 'default', 'first@example.test', 'First', 1, 'active', ?, ?)`
    )
    .run(FIRST, now, now);
  adminDb
    .prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES ('assignment-first', 'default', ?, 'role_ar_super_admin', 'global', NULL, ?)`
    )
    .run(FIRST, now);
  adminDb
    .prepare(
      `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
       VALUES (?, 'default', ?, 'pending', ?, ?, 'initial_setup')`
    )
    .run(TOKEN, FIRST, now + 600_000, now);
  const { app, admin } = runtime({ profile: 'm0_setup', mode: 'read_only' }, false);
  const passkey = await createSoftwarePasskey(ADMIN);
  const options = await send(app, '/api/admin/setup-token/passkey/options', {
    body: { token: TOKEN, rp_id: 'admin.example.test' },
  });
  const registration = options.body.options as { challenge: string; user: { id: string } };
  const completed = await send(app, '/api/admin/setup-token/passkey/complete', {
    body: {
      token: TOKEN,
      challenge_id: options.body.challenge_id,
      passkey_response: await passkey.register(registration.challenge),
      origin: ADMIN,
    },
  });
  expect(completed.status).toBe(200);
  await admin.close();
  return { passkey, userHandle: registration.user.id };
}

describe('fresh environment with settings writes: the environment banner and its audit record', () => {
  const writing = runtime({ profile: 'm1_settings', mode: 'read_write' });
  let cookie: string | undefined;

  it('refuses a writing composition without the admin audit log store', () => {
    const { admin } = runtime({ profile: 'm1_settings', mode: 'read_write' }, false);
    expect(() => admin.env()).toThrow('aws_admin_api_audit_store_required');
  });

  it('checks the Admin role holds the settings grants, and is not ready when it does not', async () => {
    grantsReady.mockClear();
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    expect(grantsReady).toHaveBeenCalledWith(adapters['postgresql://runtime@db/admin'], 'settings');
    grantsReady.mockRejectedValueOnce(new Error('aws_fresh_admin_grants_not_ready'));
    await expect(writing.admin.assertReady()).rejects.toThrow('aws_fresh_admin_grants_not_ready');
    // A read-only composition keeps its readiness as before: no grant check.
    grantsReady.mockClear();
    const reading = runtime({ profile: 'm0', mode: 'read_only' }, false);
    await expect(reading.admin.assertReady()).resolves.toBeUndefined();
    expect(grantsReady).not.toHaveBeenCalled();
    await reading.admin.close();
  });

  it('composes the hot-only log store and the co-commit switch, and nothing else of the store', async () => {
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    const env = writing.admin.env() as unknown as Record<string, unknown>;
    expect(env).toMatchObject({
      ADMIN_API_MODE: 'read_write',
      ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled',
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
      AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: store.storageGeneration,
    });
    expect(env.LOG_ARCHIVE_WRITER).toBeUndefined();
    expect(env.TENANT_BACKUP_WRAPPING_KEY).toBeUndefined();
  });

  it('signs in the administrator enrolled before writes were turned on', async () => {
    const { passkey, userHandle } = await enrolFirstAdministrator();
    const signInOptions = await send(writing.app, '/api/admin/auth/passkey/options', { body: {} });
    const challenge = (signInOptions.body.options as { challenge: string }).challenge;
    const verified = await send(writing.app, '/api/admin/auth/passkey/verify', {
      body: {
        challengeId: signInOptions.body.challengeId,
        credential: await passkey.assert(challenge, userHandle),
      },
    });
    expect(verified).toMatchObject({ status: 200, body: { verified: true, userId: FIRST } });
    cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
    expect(cookie).toBeDefined();
    // The sign-in stored its own encrypted record and receipt.
    expect(auditRows()).toEqual([1, 1, 1]);
    const audited = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    expect(audited.body.items).toEqual([
      expect.objectContaining({
        action: 'admin.login',
        resource_type: 'admin_session',
        admin_user_id: FIRST,
        result: 'success',
      }),
    ]);
    // Back to an empty log store for the counts below.
    adminDb.exec('DELETE FROM log_iceberg_records');
    adminDb.exec('DELETE FROM admin_audit_log');
  }, 60_000);

  it('shows the banner of an empty database without storing anything', async () => {
    const view = await send(writing.app, BANNER, { cookie });
    expect(view.status).toBe(200);
    // The version of the empty document, the one a first view used to store.
    expect(view.body.version).toBe(generateVersion({}));
    // Nor does any other view of the profile (each reads settings through SETTINGS or the manager).
    for (const path of [
      '/api/admin/me/session',
      '/api/admin/tenants',
      '/api/admin/notices',
      '/api/admin/users',
      '/api/admin/sessions',
      '/api/admin/roles',
      '/api/admin/admins',
      '/api/admin/tenants/default/info',
      '/api/admin/admin-audit-log',
    ])
      expect((await send(writing.app, path, { cookie, tenant: 'default' })).status).toBeLessThan(
        500
      );
    expect(documentCount()).toBe(0);
    expect(auditRows()).toEqual([0, 0, 0]);
  });

  it('leaves no document when the first save would leave its record unwritten', async () => {
    const view = await send(writing.app, BANNER, { cookie });
    adminDb.exec(
      "CREATE TRIGGER skip_record BEFORE INSERT ON log_iceberg_records WHEN NEW.record_kind='record' BEGIN SELECT RAISE(IGNORE); END"
    );
    try {
      const refused = await send(writing.app, BANNER, {
        method: 'PATCH',
        cookie,
        body: { ifMatch: view.body.version, set: { 'environment_banner.text': 'Lost' } },
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
    } finally {
      adminDb.exec('DROP TRIGGER skip_record');
    }
    expect(documentCount()).toBe(0);
    expect(auditRows()).toEqual([0, 0, 0]);
  });

  it('lets exactly one of two concurrent first saves create the document, with one record', async () => {
    const view = await send(writing.app, BANNER, { cookie });
    const save = (text: string) =>
      send(writing.app, BANNER, {
        method: 'PATCH',
        cookie,
        body: { ifMatch: view.body.version, set: { 'environment_banner.text': text } },
      });
    const results = await Promise.all([save('First'), save('Second')]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.body).toMatchObject({
      error: 'conflict',
    });
    expect(documentCount()).toBe(1);
    const winner = results.find((result) => result.status === 200);
    expect(bannerRow()?.version_hash).toBe(winner?.body.version);
    // The winner's record, and the loser's failure record (settings.patch.failure), each with its
    // receipt: an admin audit row is committed with its receipt in the Admin database.
    expect(auditRows()).toEqual([2, 2, 2]);
    const listed = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    expect(
      (listed.body.items as Array<{ action: string; result: string }>)
        .map((item) => [item.action, item.result])
        .sort()
    ).toEqual([
      ['settings.patch.failure', 'failure'],
      ['settings.settings.updated', 'success'],
    ]);
    // Back to an empty database for the save below.
    adminDb.exec('DELETE FROM settings_documents');
    adminDb.exec('DELETE FROM log_iceberg_records');
    adminDb.exec('DELETE FROM admin_audit_log');
  });

  it('saves the banner with exactly one encrypted record and its receipt, in one batch', async () => {
    const view = await send(writing.app, BANNER, { cookie });
    expect(view.status).toBe(200);
    expect(documentCount()).toBe(0);
    const before = bannerRow();
    expect(auditRows()).toEqual([0, 0, 0]);
    const saved = await send(writing.app, BANNER, {
      method: 'PATCH',
      cookie,
      body: {
        ifMatch: view.body.version,
        set: {
          'environment_banner.enabled': true,
          'environment_banner.text': 'Writes on AWS',
        },
      },
    });
    expect(saved).toMatchObject({
      status: 200,
      body: { applied: ['environment_banner.enabled', 'environment_banner.text'] },
    });
    const after = bannerRow();
    expect(after?.version_hash).not.toBe(before?.version_hash);
    expect(saved.body.version).toBe(after?.version_hash);
    // The projection step acknowledged the stored document (the SETTINGS reader's put) and marked
    // it applied.
    expect(after?.projection_state).toBe('applied');
    expect(JSON.parse(after?.document_json ?? '{}')).toMatchObject({
      'environment_banner.text': 'Writes on AWS',
    });
    expect(auditRows()).toEqual([1, 1, 1]);
    expect(documentCount()).toBe(1);
  });

  it('shows the saved banner to another instance at once', async () => {
    const other = runtime({ profile: 'm1_settings', mode: 'read_write' });
    const view = await send(other.app, BANNER, { cookie });
    expect(view.body.values).toMatchObject({ 'environment_banner.text': 'Writes on AWS' });
    expect(
      (await send(other.app, '/api/admin/me/session', { cookie })).body.environment_banner
    ).toEqual({
      text: 'Writes on AWS',
      text_localizations: {},
    });
  });

  it('reads the save back through the admin audit list, decrypted from the Admin database', async () => {
    const list = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    expect(list.status).toBe(200);
    const items = list.body.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      action: 'settings.settings.updated',
      resource_type: 'settings',
      resource_id: 'platform:platform:environment-banner',
      admin_user_id: FIRST,
      result: 'success',
      ip_address: VIEWER_IP,
    });
    // Its detail stays out of the profile (it writes its own record best effort).
    expect(
      await send(writing.app, `/api/admin/admin-audit-log/${String(items[0]?.id)}`, { cookie })
    ).toMatchObject({
      status: 404,
      body: { error: 'not_found' },
    });
  });

  it('saves nothing and answers 5xx when the audit record would not be written', async () => {
    const before = bannerRow();
    // Stands in for a restore hold or guard that leaves the record unwritten (0 rows).
    adminDb.exec(
      "CREATE TRIGGER skip_record BEFORE INSERT ON log_iceberg_records WHEN NEW.record_kind='record' BEGIN SELECT RAISE(IGNORE); END"
    );
    try {
      const refused = await send(writing.app, BANNER, {
        method: 'PATCH',
        cookie,
        body: { ifMatch: before?.version_hash, set: { 'environment_banner.text': 'Lost' } },
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
    } finally {
      adminDb.exec('DROP TRIGGER skip_record');
    }
    expect(bannerRow()).toEqual(before);
    expect(auditRows()).toEqual([1, 1, 1]);
  });

  it('refuses every other write route before any handler', async () => {
    for (const [method, path] of [
      ['PUT', BANNER],
      ['DELETE', BANNER],
      ['PATCH', '/api/admin/platform/settings/security'],
      ['PATCH', '/api/admin/tenants/default/settings/oauth'],
      ['POST', '/api/admin/users'],
      ['PATCH', '/api/admin/admins/first-admin'],
      ['POST', '/api/admin/admins'],
      ['POST', '/api/admin/setup-token/verify'],
    ] as const)
      expect(await send(writing.app, path, { method, cookie, body: {} })).toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });
  });

  it('reaches no write handler of the Admin API but signing out and the banner save', async () => {
    // Every write route the real ar-management app registers, through the outer HTTP allowlist
    // and the AWS entry: a request either is refused with the allowlist's 404 or reached a handler.
    const fill = (path: string) =>
      path
        .replace(/:([A-Za-z0-9_]+)(\{[^}]*\})?\??/gu, (_all, name: string) =>
          name === 'category' ? 'environment-banner' : `${name}-1`
        )
        .replace(/\*/gu, 'any');
    // Loaded by a computed specifier so that this package's type check does not compile the whole
    // ar-management source under its own compiler settings; the routes are only data here.
    const managementSource = new URL('../../../ar-management/src/index.ts', import.meta.url).href;
    const { app: managementApp } = (await import(managementSource)) as {
      app: { routes: Array<{ method: string; path: string }> };
    };
    const managementRoutes = managementApp.routes;
    const writes = [
      ...new Set(
        managementRoutes
          .filter((route) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method))
          .map((route) => `${route.method} ${fill(route.path)}`)
      ),
    ].sort();
    expect(writes.length).toBeGreaterThan(300);
    const reached: string[] = [];
    for (const entry of writes) {
      const [method, path] = entry.split(' ') as [string, string];
      const response = await send(writing.app, path, { method, body: {} });
      if (!(response.status === 404 && response.body.error === 'not_found')) reached.push(entry);
    }
    expect(reached).toEqual([
      'PATCH /api/admin/platform/settings/environment-banner',
      'POST /api/admin/logout',
    ]);
  }, 120_000);

  it('pauses the save while this environment records a rollout in progress', async () => {
    const before = bannerRow();
    const scenario = RELEASE_ROLLOUT_STATUS_SCENARIOS.find(
      (entry) =>
        entry.environmentId === ENVIRONMENT && entry.expected.adminMutationMode === 'read_only'
    );
    if (!scenario) throw new Error('scenario_missing');
    for (const table of RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES)
      for (const row of scenario.rows[table]) {
        const columns = Object.keys(row);
        controlDb
          .prepare(
            `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
          )
          .run(...columns.map((column) => row[column]));
      }
    const paused = await send(writing.app, BANNER, {
      method: 'PATCH',
      cookie,
      body: { ifMatch: before?.version_hash, set: { 'environment_banner.text': 'Paused' } },
    });
    expect(paused).toMatchObject({
      status: 409,
      body: { error: 'ADMIN_MUTATION_PAUSED_FOR_RELEASE' },
    });
    expect(bannerRow()).toEqual(before);
    expect(auditRows()).toEqual([1, 1, 1]);
    await writing.admin.close();
  });
});
