// A fresh environment end to end inside this runtime: the real createAwsSamlRuntime with no tenant
// and a platform admin host, the real fetchAwsAdminRequest, the REAL entry points (ar-auth setup
// and sign-in, ar-management aws-admin-api) and the real fresh admin Env and runtime, over SQLite
// stand-ins for the Admin, Core and PII connections migrated from their current streams with no
// fixture rows. A software passkey enrols through a setup token, signs in, checks the session and
// signs out.
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  RELEASE_ROLLOUT_STATUS_SCENARIOS,
  RELEASE_ROLLOUT_STATUS_SCENARIO_TABLES,
} from '@authrim/ar-lib-core/test-support/release-rollout-status';
import { fetchAwsAdminApi } from '@authrim/ar-management/aws-admin-api';
import { releaseRolloutMutationFenceMiddleware } from '../../../ar-management/src/release-rollout-mutation-fence';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');
const ADMIN = 'https://admin.example.test';
/** API Gateway sees CloudFront's edge address; the viewer's address comes in its header. */
const EDGE_IP = '130.176.0.1';
const VIEWER_IP = '198.51.100.10';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';

function migrated(family: 'admin' | 'core' | 'pii' | 'control') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  return db;
}
const adminDb = migrated('admin');
const coreDb = migrated('core');
const piiDb = migrated('pii');
const adapters = {
  'postgresql://runtime@db/admin': sqliteAdapter(adminDb),
  'postgresql://reader@db/core': sqliteAdapter(coreDb),
  'postgresql://reader@db/pii': sqliteAdapter(piiDb),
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
// The real PostgreSQL audit writer (its checks included) over a recorder of its INSERTs.
const auditRows: { tenantId: string; action: string; payload: string }[] = [];
const audit = createPostgresAuditRuntimePorts(
  {
    query: vi.fn(async (_sql: string, values: unknown[]) => {
      const [tenantId, id, , action, payload] = values as [string, string, number, string, string];
      auditRows.push({ tenantId, action, payload });
      return { rows: [{ id }], rowCount: 1 } as never;
    }),
  },
  ['default']
);
const assertStateReady = vi.fn(async () => undefined);

const admin = createAwsFreshAdminRuntime({
  config: { profile: 'm0_setup', mode: 'read_only', origin: ADMIN },
  environmentName: 'fresh-test',
  state,
  rateLimit: { check: allow },
  auth: { rateLimit: { check: allow } } as unknown as AuthRuntimePorts,
  audit,
  lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
  adminDatabaseUrl: 'postgresql://runtime@db/admin',
  adminCoreDatabaseUrl: 'postgresql://reader@db/core',
  adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
  loggingCursorHmacSecret: 'C'.repeat(43),
  assertStateReady,
  createDatabase,
});
const { app } = createAwsSamlRuntime({
  tenants: [],
  platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
});

async function send(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    cookie?: string;
    host?: string;
    tenant?: string;
    direct?: boolean;
  } = {}
) {
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = { accept: 'application/json' };
  // Through CloudFront: its origin custom header and the viewer address it adds.
  if (!init.direct) {
    headers['x-authrim-origin-verify'] = VERIFY;
    headers['cloudfront-viewer-address'] = `${VIEWER_IP}:46532`;
  }
  if (method !== 'GET') headers.origin = ADMIN;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.cookie) headers.cookie = init.cookie;
  if (init.tenant) headers['x-tenant-id'] = init.tenant;
  const response = await app.fetch(
    new Request(`${init.host ?? ADMIN}${path}`, {
      method,
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    { requestContext: { http: { sourceIp: EDGE_IP } } }
  );
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    cookie: response.headers.get('set-cookie'),
  };
}

describe('fresh environment: the console host alone, through the real entry points', () => {
  it('seeds nothing beyond the baselines: the platform role and the platform tenant', () => {
    expect(adminDb.prepare('SELECT COUNT(*) AS n FROM admin_users').get()).toEqual({ n: 0 });
    expect(
      adminDb.prepare("SELECT id FROM admin_roles WHERE id = 'role_ar_super_admin'").get()
    ).toEqual({ id: 'role_ar_super_admin' });
    expect(coreDb.prepare("SELECT id FROM tenants WHERE id = 'default'").get()).toEqual({
      id: 'default',
    });
  });

  it('refuses the console host reached straight through API Gateway (no origin-verify header)', async () => {
    for (const path of ['/health/ready', '/api/admin/auth/methods'])
      expect(await send(path, { direct: true })).toMatchObject({
        status: 403,
        body: { error: 'untrusted_ingress' },
      });
  });

  it('answers readiness on the console host only, and refuses every other host', async () => {
    expect(await send('/health/ready')).toMatchObject({ status: 200, body: { status: 'ready' } });
    expect(assertStateReady).toHaveBeenCalled();
    for (const host of ['https://tenant.example.test', 'https://other.example.test']) {
      expect(await send('/health/ready', { host })).toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });
      expect(await send('/api/admin/me/session', { host })).toMatchObject({ status: 404 });
    }
    // Only the restricted runtime role and the two readers are ever opened.
    expect(createDatabase.mock.calls.map(([url]) => url).sort()).toEqual(
      Object.keys(adapters).sort()
    );
  }, 30_000);

  it('enrols the first administrator through a setup token, signs in, checks and ends the session', async () => {
    // What maintenance issue-admin-setup writes (as the Admin database owner).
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

    expect(await send('/api/admin/setup-token/verify', { body: { token: TOKEN } })).toMatchObject({
      status: 200,
      body: { valid: true, user: { id: FIRST } },
    });
    const passkey = await createSoftwarePasskey(ADMIN);
    const options = await send('/api/admin/setup-token/passkey/options', {
      body: { token: TOKEN, rp_id: 'admin.example.test' },
    });
    expect(options.status).toBe(200);
    const registration = options.body.options as { challenge: string; user: { id: string } };
    const completed = await send('/api/admin/setup-token/passkey/complete', {
      body: {
        token: TOKEN,
        challenge_id: options.body.challenge_id,
        passkey_response: await passkey.register(registration.challenge),
        origin: ADMIN,
      },
    });
    expect(completed).toMatchObject({ status: 200, body: { success: true, user: { id: FIRST } } });
    // The token records the viewer's address, not CloudFront's edge address.
    expect(
      adminDb.prepare('SELECT status, used_ip FROM admin_setup_tokens WHERE id = ?').get(TOKEN)
    ).toEqual({ status: 'used', used_ip: VIEWER_IP });

    // Setup is closed once the first administrator holds an active passkey: the routes are gone.
    expect(await send('/api/admin/setup-token/verify', { body: { token: TOKEN } })).toEqual({
      status: 404,
      body: { error: 'not_found' },
      cookie: null,
    });

    const signInOptions = await send('/api/admin/auth/passkey/options', { body: {} });
    expect(signInOptions.status).toBe(200);
    const challenge = (signInOptions.body.options as { challenge: string }).challenge;
    const verified = await send('/api/admin/auth/passkey/verify', {
      body: {
        challengeId: signInOptions.body.challengeId,
        credential: await passkey.assert(challenge, registration.user.id),
      },
    });
    expect(verified).toMatchObject({ status: 200, body: { verified: true, userId: FIRST } });
    const cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
    expect(cookie).toBeDefined();
    // The Admin audit log (AdminAuditLogRepository) needs the log store, which neither the
    // restored nor the fresh admin Env configures yet: best effort, logged, never fails sign-in.

    const session = await send('/api/admin/me/session', { cookie });
    expect(session.status).toBe(200);
    expect(JSON.stringify(session.body)).toContain(FIRST);
    expect(JSON.stringify(session.body)).toContain('ar_super_admin');

    // Every other M0 GET answers, none with an unhandled error: lists are empty (no accounts),
    // single-account reads of an unknown account answer an error without internals.
    const expected: Record<string, number> = {
      '/api/admin/tenants': 200,
      '/api/admin/notices': 200,
      '/api/admin/me/onboarding': 200,
      '/api/admin/users': 200,
      '/api/admin/sessions': 200,
      '/api/admin/roles': 200,
      '/api/admin/platform/settings/environment-banner': 200,
      '/api/admin/admins': 200,
      '/api/admin/tenants/default/info': 200,
      '/api/admin/auth/methods': 200,
      '/api/admin/users/u1/profile': 404,
      '/api/admin/users/u1/activity-log': 404,
      '/api/admin/users/u1/groups': 404,
      '/api/admin/users/u1/effective-permissions': 404,
      '/api/admin/groups/g1': 404,
      // The shared handlers map "no Lookup route for this account" to a generic server error.
      '/api/admin/users/u1': 500,
      '/api/admin/users/u1/roles': 500,
    };
    const answered: Record<string, number> = {};
    for (const path of Object.keys(expected)) {
      const response = await send(path, { cookie, tenant: 'default' });
      answered[path] = response.status;
      expect(JSON.stringify(response.body)).not.toMatch(/stack|postgres|sqlite|aws_/iu);
    }
    expect(answered).toEqual(expected);
    expect(session.body.environment_banner).toBeNull();

    // A saved environment banner (what the Settings API stores in the Admin database's canonical
    // settings documents) is read by the next request, by the settings view and by the session
    // (the shared runtime reader), through the admin Env's SETTINGS binding.
    const banner = {
      'environment_banner.enabled': true,
      'environment_banner.text': 'Staging on AWS',
    };
    await new DatabaseSettingsCanonicalStore(adapters['postgresql://runtime@db/admin']).create(
      'environment-banner',
      { type: 'platform' },
      { data: banner, version: generateVersion(banner) }
    );
    const view = await send('/api/admin/platform/settings/environment-banner', { cookie });
    expect(view.status).toBe(200);
    expect(view.body.values).toMatchObject(banner);
    expect((await send('/api/admin/me/session', { cookie })).body.environment_banner).toEqual({
      text: 'Staging on AWS',
      text_localizations: {},
    });
    // Another tenant's id is refused on the platform console host.
    expect(await send('/api/admin/users', { cookie, tenant: 'tenant-a' })).toMatchObject({
      status: 404,
      body: { error: 'not_found' },
    });

    expect((await send('/api/admin/logout', { method: 'POST', body: {}, cookie })).status).toBe(
      200
    );
    expect((await send('/api/admin/me/session', { cookie })).status).toBe(401);
    // Sign-out's events pass the real audit writer's checks for the platform tenant; the
    // session event names its session by digest, and no row holds the session cookie's value.
    expect(auditRows.map((row) => [row.tenantId, row.action])).toEqual(
      expect.arrayContaining([
        ['default', 'user.logout'],
        ['default', 'session.user.destroyed'],
      ])
    );
    const destroyed = auditRows.find((row) => row.action === 'session.user.destroyed');
    const recorded = JSON.parse(destroyed?.payload ?? '{}') as Record<string, unknown>;
    expect(recorded.resource).toBe('session');
    expect(recorded.resourceId).toMatch(/^sid_[0-9a-f]{64}$/u);
    const cookieValue = cookie?.split('=')[1] ?? '';
    expect(cookieValue).not.toBe('');
    for (const row of auditRows) expect(row.payload).not.toContain(cookieValue);
  }, 60_000);
});

// The release rollout fence on a fresh environment with the Control database: the REAL fence
// middleware of ar-management over the fresh admin Env's CONTROL, which is the real local Control
// read port over a Control database migrated from its current stream with no rows. This runtime is
// composed read-only, so the same write is still refused, and the test names where (the writing
// composition is admin-fresh-http.writes.integration.test.ts).
describe('fresh environment with the Control database: the release rollout fence', () => {
  const controlDb = migrated('control');
  // The D1 stream's triggers are not part of the read; the PostgreSQL stream has none.
  for (const { name } of controlDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    controlDb.exec(`DROP TRIGGER "${name}"`);
  const controlAdapters = {
    ...adapters,
    'postgresql://runtime@db/control': sqliteAdapter(controlDb),
  } as const;
  const openControl = vi.fn((url: string) => {
    const adapter = controlAdapters[url as keyof typeof controlAdapters];
    if (!adapter) throw new Error(`unexpected database ${url}`);
    return adapter;
  });
  // The parity scenarios' environment, so a seeded rollout is this environment's.
  const ENVIRONMENT = 'env-test';
  const runtime = createAwsFreshAdminRuntime({
    config: { profile: 'm0', mode: 'read_only', origin: ADMIN },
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
    assertStateReady,
    createDatabase: openControl,
  });
  const BANNER = '/api/admin/platform/settings/environment-banner';
  const patch = () =>
    new Request(`${ADMIN}${BANNER}`, {
      method: 'PATCH',
      headers: { origin: ADMIN, 'content-type': 'application/json' },
      body: JSON.stringify({ ifMatch: 'v1', set: {} }),
    });
  // The fence alone, as ar-management mounts it on /api/admin/*, in front of a stand-in handler.
  const fenced = new Hono<{ Bindings: Env }>();
  fenced.use('/api/admin/*', releaseRolloutMutationFenceMiddleware());
  fenced.patch(BANNER, (c) => c.json({ reached: 'handler' }));

  it('is ready with the Control database and composes the real Control read', async () => {
    await expect(runtime.assertReady()).resolves.toBeUndefined();
    expect(openControl).toHaveBeenCalledWith('postgresql://runtime@db/control');
    const env = runtime.env() as unknown as { CONTROL: object };
    expect(Object.keys(env.CONTROL)).toEqual(['getReleaseMigrationRolloutStatus']);
  });

  it('lets a write through the fence on an empty Control database (no rollout recorded)', async () => {
    const response = await fenced.fetch(patch(), runtime.env());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reached: 'handler' });
  });

  it('is still refused: by the read-only Admin API before the fence, and by the route profile', async () => {
    // ar-management's AWS entry with the m1_settings profile over a read-only admin Env reaches
    // the worker; the read-only middleware, mounted ahead of authentication and of the fence,
    // refuses the change.
    const viaWorker = await fetchAwsAdminApi(
      patch(),
      runtime.env(),
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as never,
      'm1_settings'
    );
    expect(viaWorker.status).toBe(403);
    expect(await viaWorker.json()).toMatchObject({ error: 'ADMIN_API_READ_ONLY' });
    // Through the real HTTP runtime (route profile m0) the write is not routed at all.
    const { app: served } = createAwsSamlRuntime({
      tenants: [],
      platformAdmin: {
        tenantId: 'default',
        admin: runtime,
        ingress: { originVerifySecret: VERIFY },
      },
    });
    const viaRuntime = await served.fetch(
      new Request(`${ADMIN}${BANNER}`, {
        method: 'PATCH',
        headers: {
          origin: ADMIN,
          'content-type': 'application/json',
          'x-authrim-origin-verify': VERIFY,
          'cloudfront-viewer-address': `${VIEWER_IP}:46532`,
        },
        body: '{}',
      }),
      { requestContext: { http: { sourceIp: EDGE_IP } } }
    );
    expect(viaRuntime.status).toBe(404);
    expect(await viaRuntime.json()).toEqual({ error: 'not_found' });
  });

  it('pauses the write while this environment records a rollout in progress', async () => {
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
    const response = await fenced.fetch(patch(), runtime.env());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'ADMIN_MUTATION_PAUSED_FOR_RELEASE',
      operationId: scenario.expected.operationId,
    });
    await runtime.close();
  });
});

describe('fresh environment with OIDC ingress: X-Tenant-Id forwarding and tenant info URLs', () => {
  const ISSUER = 'https://id.example.test';
  const LOGIN = 'https://login.example.test';

  it('forwards X-Tenant-Id: default on admin routes, rejects other tenants, and returns issuer-prefixed tenant info', async () => {
    const oidcAdminDb = migrated('admin');
    const oidcAdapters = {
      ...adapters,
      'postgresql://runtime@db/oidc-admin': sqliteAdapter(oidcAdminDb),
    } as const;
    const oidcAdmin = createAwsFreshAdminRuntime({
      config: { profile: 'm0_setup', mode: 'read_only', origin: ADMIN },
      environmentName: 'fresh-oidc-test',
      state,
      rateLimit: { check: allow },
      auth: { rateLimit: { check: allow } } as unknown as AuthRuntimePorts,
      audit,
      lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
      adminDatabaseUrl: 'postgresql://runtime@db/oidc-admin',
      adminCoreDatabaseUrl: 'postgresql://reader@db/core',
      adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
      loggingCursorHmacSecret: 'C'.repeat(43),
      issuerOrigin: ISSUER,
      loginUiOrigin: LOGIN,
      assertStateReady,
      createDatabase: (url: string) => {
        const adapter = oidcAdapters[url as keyof typeof oidcAdapters];
        if (!adapter) throw new Error(`unexpected database ${url}`);
        return adapter;
      },
    });
    const freshTenant = {
      tenantId: 'default',
      origin: ISSUER,
      fresh: true as const,
      env: {
        DEFAULT_TENANT_ID: 'default',
        ISSUER_URL: ISSUER,
        AUTH_RUNTIME_PORTS: {} as never,
        RUNTIME_DATA_PORTS: {} as never,
        AUDIT_RUNTIME_PORTS: {} as never,
        EVENT_RUNTIME_PORTS: {} as never,
        KEY_RUNTIME_PORTS: {} as never,
        OIDC_PROTOCOL_SURFACE: {} as never,
      } as unknown as Env,
      assertReady: async () => undefined,
    };
    const { app: oidcApp } = createAwsSamlRuntime({
      tenants: [freshTenant],
      platformAdmin: {
        tenantId: 'default',
        admin: oidcAdmin,
        ingress: { originVerifySecret: VERIFY },
      },
      freshIngress: {
        layout: {
          issuerOrigin: ISSUER,
          loginUiOrigin: LOGIN,
          adminUiOrigin: ADMIN,
        },
        loginUiProxySecret: 'P'.repeat(43),
      },
    });

    const callOidcAdmin = async (
      path: string,
      init: { method?: string; body?: unknown; cookie?: string; tenant?: string } = {}
    ) => {
      const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
      const headers: Record<string, string> = {
        accept: 'application/json',
        'x-authrim-origin-verify': VERIFY,
        'cloudfront-viewer-address': `${VIEWER_IP}:46532`,
      };
      if (method !== 'GET') headers.origin = ADMIN;
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      if (init.cookie) headers.cookie = init.cookie;
      if (init.tenant !== undefined) headers['x-tenant-id'] = init.tenant;
      const res = await oidcApp.fetch(
        new Request(`${ADMIN}${path}`, {
          method,
          headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        })
      );
      const text = await res.text();
      return {
        status: res.status,
        body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
        cookie: res.headers.get('set-cookie'),
      };
    };

    const now = Date.now();
    const oidcToken = 'setup-token-oidc-0123456789abcdefghijklmnopqr';
    oidcAdminDb
      .prepare(
        `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
         VALUES ('oidc-admin', 'default', 'admin@example.test', 'Admin', 1, 'active', ?, ?)`
      )
      .run(now, now);
    oidcAdminDb
      .prepare(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
         VALUES ('ra-oidc-admin', 'default', 'oidc-admin', 'role_ar_super_admin', 'global', NULL, ?)`
      )
      .run(now);
    oidcAdminDb
      .prepare(
        `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
         VALUES (?, 'default', 'oidc-admin', 'pending', ?, ?, 'initial_setup')`
      )
      .run(oidcToken, now + 600_000, now);

    // Enrol and sign in through the real WebAuthn endpoints: TENANT_INFO_ISSUER does not widen
    // WebAuthn origins to ISSUER, while ADMIN succeeds.
    const issuerPasskey = await createSoftwarePasskey(ISSUER);
    const badOpts = await callOidcAdmin('/api/admin/setup-token/passkey/options', {
      body: { token: oidcToken, rp_id: 'admin.example.test' },
    });
    expect(badOpts.status).toBe(200);
    const badReg = badOpts.body.options as { challenge: string; user: { id: string } };
    const rejectedIssuerOrigin = await callOidcAdmin('/api/admin/setup-token/passkey/complete', {
      body: {
        token: oidcToken,
        challenge_id: String(badOpts.body.challenge_id),
        passkey_response: await issuerPasskey.register(badReg.challenge),
        origin: ISSUER,
      },
    });
    expect(rejectedIssuerOrigin.status).toBe(400);

    const passkey = await createSoftwarePasskey(ADMIN);
    const opts = await callOidcAdmin('/api/admin/setup-token/passkey/options', {
      body: { token: oidcToken, rp_id: 'admin.example.test' },
    });
    expect(opts.status).toBe(200);
    const reg = opts.body.options as { challenge: string; user: { id: string } };
    const enrolled = await callOidcAdmin('/api/admin/setup-token/passkey/complete', {
      body: {
        token: oidcToken,
        challenge_id: String(opts.body.challenge_id),
        passkey_response: await passkey.register(reg.challenge),
        origin: ADMIN,
      },
    });
    expect(enrolled.status).toBe(200);

    const signInOpts = await callOidcAdmin('/api/admin/auth/passkey/options', { body: {} });
    expect(signInOpts.status).toBe(200);
    const signInChallenge = (signInOpts.body.options as { challenge: string }).challenge;
    const signedIn = await callOidcAdmin('/api/admin/auth/passkey/verify', {
      body: {
        challengeId: String(signInOpts.body.challengeId),
        credential: await passkey.assert(signInChallenge, reg.user.id),
      },
    });
    expect(signedIn.status).toBe(200);
    const cookie = /authrim_admin_session=[^;]+/u.exec(signedIn.cookie ?? '')?.[0];
    expect(cookie).toBeDefined();

    const ask = (path: string, tenant?: string) => callOidcAdmin(path, { cookie, tenant });

    // Previously failed with 400 "X-Tenant-Id header is required" when fetchFreshEnvironment stripped x-tenant-id.
    expect((await ask('/api/admin/notices', 'default')).status).toBe(200);
    expect(await ask('/api/admin/me/onboarding', 'default')).toMatchObject({
      status: 200,
      body: { completed: [] },
    });
    // Missing X-Tenant-Id on a tenant-scoped route still returns 400 from ar-management.
    expect(await ask('/api/admin/me/onboarding')).toMatchObject({
      status: 400,
      body: { error: 'invalid_request', error_description: 'X-Tenant-Id header is required' },
    });
    // Wrong X-Tenant-Id is rejected with 404 by the AWS admin boundary before ar-management runs.
    expect(await ask('/api/admin/me/onboarding', 'other')).toMatchObject({
      status: 404,
      body: { error: 'not_found' },
    });

    // Tenant info displays the issuer host and the endpoints it serves while ISSUER_URL stays unset.
    expect((oidcAdmin.env() as unknown as Record<string, unknown>).ISSUER_URL).toBeUndefined();
    const info = await ask('/api/admin/tenants/default/info');
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({
      tenant_id: 'default',
      issuer: ISSUER,
      api_url: ISSUER,
      login_ui_url: `${LOGIN}/login`,
      login_ui_base_url: LOGIN,
      admin_ui_url: ADMIN,
      components: {
        login_ui: true,
        admin_ui: true,
      },
      well_known: {
        openid_configuration: `${ISSUER}/.well-known/openid-configuration`,
        jwks: `${ISSUER}/.well-known/jwks.json`,
      },
      oidc: {
        authorization: `${ISSUER}/authorize`,
        token: `${ISSUER}/token`,
      },
    });
    // Not served by the issuer host: SCIM, and the Admin API that only the console's host answers.
    expect(info.body).toHaveProperty('scim', {});
    expect(info.body).toHaveProperty('admin_api', {});

    await oidcAdmin.close();
  });
});
