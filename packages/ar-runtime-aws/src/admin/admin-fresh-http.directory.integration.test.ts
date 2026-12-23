// A fresh environment composed with the directory profile (`m3_directory`, mode `read_write`): the
// tenant update, the client update and the client secret rotation, end to end inside this runtime
// (the real createAwsSamlRuntime, ar-auth sign-in and ar-management aws-admin-api, the real fresh
// admin Env) over SQLite stand-ins for the Admin, Core, PII and Control connections migrated from
// their current streams. Each write is recorded as an intent in the Admin database, a marker
// committed with the Core change, and an outcome; a crash between the Core commit and the outcome
// is settled by the reconciliation from the marker. The PostgreSQL privileges are checked in
// admin-fresh-http.directory.postgres.test.ts.
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClientRepository } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { AwsAdminApiConfig } from './admin-api-config';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');
const ADMIN = 'https://admin.example.test';
const EDGE_IP = '130.176.0.1';
const VIEWER_IP = '198.51.100.10';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const CLIENT = 'client-directory-1';
const ENVIRONMENT = 'env-test';
const INTENT = 'admin-directory-intent-';
const OUTCOME = 'admin-directory-outcome-';
const MARKER = '__authrim_internal_admin_directory_write_v1__:';

/** What these tests use of ar-management's admin-directory-audited-mutation.ts, loaded by URL. */
interface DirectoryModule {
  reconcileAdminDirectoryIntents(input: {
    env: unknown;
    admin: DatabaseAdapter;
    core: DatabaseAdapter;
  }): Promise<{ settled: number }>;
  settleAdminDirectoryIntent(
    core: DatabaseAdapter,
    input: { tenantId: string; uuid: string }
  ): Promise<{ applied: boolean }>;
}
const DIRECTORY_MODULE = new URL(
  '../../../ar-management/src/admin-directory-audited-mutation.ts',
  import.meta.url
).href;

function migrated(family: 'admin' | 'core' | 'pii' | 'control') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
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

/** Set to `next-batch` to make the first client read after the next Core batch find no row. */
const readBack: { lost: 'off' | 'next-batch' | 'armed' } = { lost: 'off' };

/** PostgreSQL's row lock has no SQLite spelling: dropped here, everything else unchanged. */
function withoutRowLocks(adapter: DatabaseAdapter): DatabaseAdapter {
  const strip = (sql: string) => sql.replace(/\s+FOR UPDATE\s*$/u, '');
  return new Proxy(adapter, {
    get(target, key, receiver) {
      if (key === 'query' || key === 'queryOne' || key === 'execute')
        return (sql: string, ...rest: unknown[]) => {
          // A read-back that finds nothing, once, right after a batch committed (see readBack).
          if (key === 'queryOne' && readBack.lost === 'armed' && /FROM oauth_clients/u.test(sql)) {
            readBack.lost = 'off';
            return Promise.resolve(null);
          }
          return (target[key] as (...args: unknown[]) => unknown)(strip(sql), ...rest);
        };
      if (key === 'batch')
        return async (statements: Array<{ sql: string }>) => {
          const results = await target.batch(
            statements.map((item) => ({ ...item, sql: strip(item.sql) }))
          );
          if (readBack.lost === 'next-batch') readBack.lost = 'armed';
          return results;
        };
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}
const adminAdapter = sqliteAdapter(adminDb);
const writerAdapter = withoutRowLocks(sqliteAdapter(coreDb));
const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': adminAdapter,
  'postgresql://reader@db/core': sqliteAdapter(coreDb),
  'postgresql://writer@db/core': writerAdapter,
  'postgresql://reader@db/pii': sqliteAdapter(piiDb),
  'postgresql://runtime@db/control': sqliteAdapter(controlDb),
};
const opened: string[] = [];
const createDatabase = vi.fn((url: string) => {
  const adapter = adapters[url];
  if (!adapter) throw new Error(`unexpected database ${url}`);
  opened.push(url);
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
const store = generateAwsAdminAuditLogStore();
// SQLite has no privilege catalogue: both grant checks are explicit seams here.
const grantsReady = vi.fn(async (_admin: unknown, _profile: string) => undefined);
const writerReady = vi.fn(async (_core: unknown, _level: string) => undefined);

function runtime(
  config: Pick<AwsAdminApiConfig, 'profile' | 'mode'>,
  options: { withStore?: boolean; withWriter?: boolean } = {}
) {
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
    ...(options.withWriter !== false
      ? { adminCoreWriterDatabaseUrl: 'postgresql://writer@db/core' }
      : {}),
    controlDatabaseUrl: 'postgresql://runtime@db/control',
    loggingCursorHmacSecret: 'C'.repeat(43),
    ...(options.withStore !== false ? { adminAuditLogStore: store } : {}),
    assertStateReady: async () => undefined,
    createDatabase,
    assertAdminGrantsReady: grantsReady,
    assertCoreWriterGrantsReady: writerReady,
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

const ids = (prefix: string) =>
  (
    adminDb
      .prepare(
        "SELECT id FROM admin_audit_log WHERE event_kind = 'receipt' AND id >= ? AND id < ? ORDER BY id"
      )
      .all(prefix, `${prefix.slice(0, -1)}.`) as { id: string }[]
  ).map((row) => row.id);
const markers = () =>
  coreDb
    .prepare(
      "SELECT id, status, expires_at FROM idempotency_records WHERE scope = 'custom' AND id >= ? AND id < ? ORDER BY id"
    )
    .all(MARKER, `${MARKER.slice(0, -1)};`) as { id: string; status: string; expires_at: number }[];
const tenantName = () =>
  (coreDb.prepare("SELECT name FROM tenants WHERE id = 'default'").get() as { name: string }).name;
/** What a request that crashed after its Core commit leaves: the intent without its outcome. */
function forgetOutcome(outcomeId: string, intentAgeMs = 10 * 60_000) {
  const records = adminDb
    .prepare('SELECT id FROM log_iceberg_records WHERE event_id = ?')
    .all(outcomeId) as { id: string }[];
  // The record and the staging receipt row that names it.
  for (const { id } of records) {
    adminDb.prepare('DELETE FROM log_iceberg_records WHERE event_id = ?').run(id);
    adminDb.prepare('DELETE FROM log_iceberg_records WHERE id = ?').run(id);
  }
  adminDb.prepare('DELETE FROM admin_audit_log WHERE id = ?').run(outcomeId);
  const intentId = `${INTENT}${outcomeId.slice(OUTCOME.length)}`;
  adminDb
    .prepare('UPDATE admin_audit_log SET created_at = created_at - ? WHERE id = ?')
    .run(intentAgeMs, intentId);
  return intentId;
}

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
  const { app, admin } = runtime({ profile: 'm0_setup', mode: 'read_only' }, { withStore: false });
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

describe('fresh environment with directory writes: intent, marker and outcome', () => {
  const writing = runtime({ profile: 'm3_directory', mode: 'read_write' });
  let cookie: string | undefined;

  it('refuses to compose m3_directory without the Core writer role', () => {
    expect(() =>
      runtime({ profile: 'm3_directory', mode: 'read_write' }, { withWriter: false })
    ).toThrow('aws_admin_api_core_writer_database_url_required');
  });

  it('connects to Core as the writer, checks its grants and composes the switch', async () => {
    grantsReady.mockClear();
    writerReady.mockClear();
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    expect(grantsReady).toHaveBeenCalledWith(adminAdapter, 'directory');
    // The directory writes only (no client create or delete).
    expect(writerReady).toHaveBeenCalledWith(writerAdapter, 'directory');
    expect(opened).toContain('postgresql://writer@db/core');
    expect(opened).not.toContain('postgresql://reader@db/core');
    expect(writing.admin.env()).toMatchObject({
      ADMIN_API_MODE: 'read_write',
      ADMIN_DIRECTORY_AUDIT_CO_COMMIT: 'enabled',
      ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled',
    });
    writerReady.mockRejectedValueOnce(new Error('aws_fresh_admin_core_writer_grants_not_ready'));
    await expect(writing.admin.assertReady()).rejects.toThrow(
      'aws_fresh_admin_core_writer_grants_not_ready'
    );
    // m2_admin neither composes the switch nor checks a writer.
    const administration = runtime({ profile: 'm2_admin', mode: 'read_write' });
    writerReady.mockClear();
    await expect(administration.admin.assertReady()).resolves.toBeUndefined();
    expect(writerReady).not.toHaveBeenCalled();
    expect(administration.admin.env()).not.toHaveProperty('ADMIN_DIRECTORY_AUDIT_CO_COMMIT');
    await administration.admin.close();
  });

  it('signs in the administrator', async () => {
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
    await new ClientRepository(sqliteAdapter(coreDb, 'sqlite'), 'default').create({
      client_id: CLIENT,
      client_secret: 'initial-secret-value-0123456789',
      client_name: 'Directory App',
      redirect_uris: ['https://rp.example.test/callback'],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
    } as never);
    // Disabled: its secret rotation is then L1 (a fresh passkey) without the trust activation's L2.
    coreDb.prepare('UPDATE oauth_clients SET enabled = 0 WHERE client_id = ?').run(CLIENT);
  }, 60_000);

  it('updates the tenant with an intent, a marker and a success outcome', async () => {
    const updated = await send(writing.app, '/api/admin/tenants/default', {
      method: 'PATCH',
      cookie,
      tenant: 'default',
      body: { name: 'Renamed' },
    });
    expect(updated.status).toBe(200);
    expect(tenantName()).toBe('Renamed');
    const intents = ids(INTENT);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatch(/^admin-directory-intent-tenant-updated-/u);
    expect(ids(OUTCOME)).toEqual([`${OUTCOME}${intents[0]?.slice(INTENT.length)}`]);
    const [marker] = markers();
    expect(marker?.status).toBe('completed');
    // Acknowledged by the outcome: it expires like any other completed record.
    expect(marker?.expires_at).toBeLessThan(Number.MAX_SAFE_INTEGER);
    const list = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    const items = list.body.items as Array<Record<string, unknown>>;
    expect(items.map((item) => [item.action, item.result]).sort()).toEqual([
      ['admin.login', 'success'],
      ['tenant.updated', 'success'],
      ['tenant.updated.requested', 'success'],
    ]);
  });

  it('updates the client in one batch with its marker', async () => {
    const before = markers().length;
    const updated = await send(writing.app, `/api/admin/clients/${CLIENT}`, {
      method: 'PUT',
      cookie,
      tenant: 'default',
      body: { client_name: 'Directory App 2' },
    });
    expect(updated.status).toBe(200);
    const client = coreDb
      .prepare('SELECT client_name FROM oauth_clients WHERE client_id = ?')
      .get(CLIENT) as { client_name: string };
    expect(client.client_name).toBe('Directory App 2');
    expect(markers()).toHaveLength(before + 1);
    expect(ids(INTENT).filter((id) => id.includes('-client-updated-'))).toHaveLength(1);
    expect(ids(OUTCOME).filter((id) => id.includes('-client-updated-'))).toHaveLength(1);
  });

  it('rotates the client secret with its marker, and answers the new secret', async () => {
    const before = coreDb
      .prepare('SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?')
      .get(CLIENT) as { client_secret_hash: string };
    // L1 for a disabled client: the fresh sign-in above is the evidence, no receipt needed.
    const rotated = await send(writing.app, `/api/admin/clients/${CLIENT}/regenerate-secret`, {
      method: 'POST',
      cookie,
      tenant: 'default',
      body: {},
    });
    expect(rotated.status).toBe(200);
    expect(typeof rotated.body.client_secret).toBe('string');
    const after = coreDb
      .prepare('SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?')
      .get(CLIENT) as { client_secret_hash: string };
    expect(after.client_secret_hash).not.toBe(before.client_secret_hash);
    expect(ids(OUTCOME).filter((id) => id.includes('-client-secret-regenerated-'))).toHaveLength(1);
  });

  it('records a success when the change committed but its read-back found nothing', async () => {
    const before = markers();
    readBack.lost = 'next-batch';
    try {
      await send(writing.app, `/api/admin/clients/${CLIENT}`, {
        method: 'PUT',
        cookie,
        tenant: 'default',
        body: { client_name: 'Directory App 3' },
      });
    } finally {
      readBack.lost = 'off';
    }
    const client = coreDb
      .prepare('SELECT client_name FROM oauth_clients WHERE client_id = ?')
      .get(CLIENT) as { client_name: string };
    expect(client.client_name).toBe('Directory App 3');
    // The change's own marker decided, not the read-back: no fence, and one success outcome.
    const now = markers();
    expect(now).toHaveLength(before.length + 1);
    expect(now.filter((row) => row.status === 'rejected')).toHaveLength(
      before.filter((row) => row.status === 'rejected').length
    );
    const list = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    const items = list.body.items as Array<Record<string, unknown>>;
    const updates = items.filter((item) => item.action === 'client.updated');
    expect(updates).toHaveLength(2);
    expect(updates.every((item) => item.result === 'success')).toBe(true);
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
  });

  it('refuses to revoke refresh tokens on the audited path, before any write', async () => {
    const intents = ids(INTENT).length;
    const outcomes = ids(OUTCOME).length;
    const before = markers().length;
    const hash = (
      coreDb
        .prepare('SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?')
        .get(CLIENT) as { client_secret_hash: string }
    ).client_secret_hash;
    const refused = await send(writing.app, `/api/admin/clients/${CLIENT}/regenerate-secret`, {
      method: 'POST',
      cookie,
      tenant: 'default',
      body: { revoke_existing_tokens: true },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error_code).toBe('AR130003');
    expect(ids(INTENT)).toHaveLength(intents);
    expect(ids(OUTCOME)).toHaveLength(outcomes);
    expect(markers()).toHaveLength(before);
    const after = coreDb
      .prepare('SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?')
      .get(CLIENT) as { client_secret_hash: string };
    expect(after.client_secret_hash).toBe(hash);
  });

  it('changes nothing in Core when the intent cannot be recorded', async () => {
    const intents = ids(INTENT).length;
    const before = markers().length;
    adminDb.exec(
      "CREATE TRIGGER skip_record BEFORE INSERT ON log_iceberg_records WHEN NEW.record_kind='record' BEGIN SELECT RAISE(IGNORE); END"
    );
    try {
      const refused = await send(writing.app, '/api/admin/tenants/default', {
        method: 'PATCH',
        cookie,
        tenant: 'default',
        body: { name: 'Not recorded' },
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
    } finally {
      adminDb.exec('DROP TRIGGER skip_record');
    }
    expect(tenantName()).toBe('Renamed');
    expect(ids(INTENT)).toHaveLength(intents);
    expect(markers()).toHaveLength(before);
  });

  it('records a failure outcome when the Core change fails', async () => {
    const before = markers().length;
    coreDb.exec(
      "CREATE TRIGGER reject_tenant BEFORE UPDATE ON tenants BEGIN SELECT RAISE(ABORT,'injected_failure'); END"
    );
    try {
      const failed = await send(writing.app, '/api/admin/tenants/default', {
        method: 'PATCH',
        cookie,
        tenant: 'default',
        body: { name: 'Never' },
      });
      expect(failed.status).toBeGreaterThanOrEqual(500);
    } finally {
      coreDb.exec('DROP TRIGGER reject_tenant');
    }
    expect(tenantName()).toBe('Renamed');
    // The settling fence holds the marker's ID: a late commit of that change would now fail.
    const now = markers();
    expect(now).toHaveLength(before + 1);
    expect(now.filter((row) => row.status === 'rejected')).toHaveLength(1);
    const list = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    const items = list.body.items as Array<Record<string, unknown>>;
    expect(
      items.filter((item) => item.action === 'tenant.updated' && item.result === 'failure')
    ).toHaveLength(1);
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
  });

  it('settles a request that crashed after its Core commit as a success, once, under two reconcilers', async () => {
    const updated = await send(writing.app, '/api/admin/tenants/default', {
      method: 'PATCH',
      cookie,
      tenant: 'default',
      body: { description: 'Crashed after commit' },
    });
    expect(updated.status).toBe(200);
    // This request's outcome (its intent is the newest tenant one), forgotten as by a crash.
    const intentId = forgetOutcome(
      `${OUTCOME}${newestIntent('tenant-updated').slice(INTENT.length)}`
    );
    expect(ids(OUTCOME)).not.toContain(`${OUTCOME}${intentId.slice(INTENT.length)}`);
    const { reconcileAdminDirectoryIntents } = (await import(DIRECTORY_MODULE)) as DirectoryModule;
    const env = writing.admin.env();
    const results = await Promise.all([
      reconcileAdminDirectoryIntents({ env, admin: adminAdapter, core: writerAdapter }),
      reconcileAdminDirectoryIntents({ env, admin: adminAdapter, core: writerAdapter }),
    ]);
    // One outcome either way: the second reconciler's write under the same ID is the same record
    // (an idempotent replay) or a different one that its batch refuses (then skipped).
    expect(results.some((result) => result.settled === 1)).toBe(true);
    expect(ids(OUTCOME)).toContain(`${OUTCOME}${intentId.slice(INTENT.length)}`);
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
    const list = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    const items = list.body.items as Array<Record<string, unknown>>;
    const settled = items.find((item) => item.id === `${OUTCOME}${intentId.slice(INTENT.length)}`);
    expect(settled).toMatchObject({ action: 'tenant.updated', result: 'success' });
  });

  it('settles a request that crashed before its Core commit as not applied, and fences it', async () => {
    const failedOutcome = ids(OUTCOME).find((id) => {
      const row = coreDb
        .prepare('SELECT status FROM idempotency_records WHERE id = ?')
        .get(`${MARKER}${id.slice(-36)}`) as { status: string } | undefined;
      return row?.status === 'rejected';
    });
    if (!failedOutcome) throw new Error('failed_outcome_missing');
    // As if the request ended right after its intent: no outcome, and no fence either.
    const intentId = forgetOutcome(failedOutcome);
    coreDb
      .prepare('DELETE FROM idempotency_records WHERE id = ?')
      .run(`${MARKER}${failedOutcome.slice(-36)}`);
    const { reconcileAdminDirectoryIntents } = (await import(DIRECTORY_MODULE)) as DirectoryModule;
    const result = await reconcileAdminDirectoryIntents({
      env: writing.admin.env(),
      admin: adminAdapter,
      core: writerAdapter,
    });
    expect(result.settled).toBe(1);
    expect(ids(OUTCOME)).toContain(`${OUTCOME}${intentId.slice(INTENT.length)}`);
    const fence = coreDb
      .prepare('SELECT status FROM idempotency_records WHERE id = ?')
      .get(`${MARKER}${failedOutcome.slice(-36)}`) as { status: string };
    expect(fence.status).toBe('rejected');
    // A recent intent is left alone (its request may still be running).
    expect(
      (
        await reconcileAdminDirectoryIntents({
          env: writing.admin.env(),
          admin: adminAdapter,
          core: writerAdapter,
        })
      ).settled
    ).toBe(0);
    await writing.admin.close();
  });
});

/** The newest intent of an action code. */
function newestIntent(code: string): string {
  const row = adminDb
    .prepare(
      "SELECT id FROM admin_audit_log WHERE event_kind = 'receipt' AND id >= ? AND id < ? ORDER BY created_at DESC, id DESC LIMIT 1"
    )
    .get(`${INTENT}${code}-`, `${INTENT}${code}.`) as { id: string } | undefined;
  if (!row) throw new Error('intent_missing');
  return row.id;
}
