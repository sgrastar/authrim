// A fresh environment composed with the clients profile (`m4_clients`, mode `read_write`): the
// client create and delete, end to end inside this runtime (the real createAwsSamlRuntime, ar-auth
// sign-in and ar-management aws-admin-api, the real fresh admin Env with its adapter-backed tenant
// alias directory) over SQLite stand-ins for the Admin, Core, PII, Control and Lookup connections
// migrated from their current streams. Each write is an intent in the Admin database, the change
// with its marker in one Core batch, and an outcome; the client's discovery alias is pending in the
// Lookup database before the Core batch and active after it (disabled on delete). A request that
// stopped part-way is settled by the reconciliation. The PostgreSQL privileges are checked in
// admin-fresh-http.clients.postgres.test.ts.
import { resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createLookupAliasIndex } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { AwsAdminApiConfig } from './admin-api-config';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { AWS_ADMIN_CLIENT_CONFIGURATION_PRESENT } from './admin-client-configuration';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');
const ADMIN = 'https://admin.example.test';
const EDGE_IP = '130.176.0.1';
const VIEWER_IP = '198.51.100.10';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const ENVIRONMENT = 'env-test';
const INTENT = 'admin-directory-intent-';
const OUTCOME = 'admin-directory-outcome-';
const MARKER = '__authrim_internal_admin_directory_write_v1__:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

interface DirectoryModule {
  reconcileAdminDirectoryIntents(input: {
    env: unknown;
    admin: DatabaseAdapter;
    core: DatabaseAdapter;
  }): Promise<{ settled: number }>;
}
const DIRECTORY_MODULE = new URL(
  '../../../ar-management/src/admin-directory-audited-mutation.ts',
  import.meta.url
).href;

function migrated(family: 'admin' | 'core' | 'pii' | 'control' | 'lookup') {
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
const lookupDb = migrated('lookup');
// The delete relies on the schema's ON DELETE CASCADE for the client's dependent rows.
coreDb.exec('PRAGMA foreign_keys = ON');

/** PostgreSQL's row lock (the client update's) has no SQLite spelling: dropped, nothing else. */
function withoutRowLocks(adapter: DatabaseAdapter): DatabaseAdapter {
  const strip = (sql: string) => sql.replace(/\s+FOR UPDATE\s*$/u, '');
  return new Proxy(adapter, {
    get(target, key, receiver) {
      if (key === 'query' || key === 'queryOne' || key === 'execute')
        return (sql: string, ...rest: unknown[]) =>
          (target[key] as (...args: unknown[]) => unknown)(strip(sql), ...rest);
      if (key === 'batch')
        return (statements: Array<{ sql: string }>) =>
          target.batch(statements.map((item) => ({ ...item, sql: strip(item.sql) })));
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}
const adminAdapter = sqliteAdapter(adminDb);
const writerAdapter = withoutRowLocks(sqliteAdapter(coreDb));
const lookupAdapter = sqliteAdapter(lookupDb);
const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': adminAdapter,
  'postgresql://reader@db/core': sqliteAdapter(coreDb),
  'postgresql://writer@db/core': writerAdapter,
  'postgresql://reader@db/pii': sqliteAdapter(piiDb),
  'postgresql://runtime@db/control': sqliteAdapter(controlDb),
  'postgresql://writer@db/lookup': lookupAdapter,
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
// SQLite has no privilege catalogue: the three grant checks are explicit seams here.
const grantsReady = vi.fn(async (_admin: unknown, _profile: string) => undefined);
const writerReady = vi.fn(async (_core: unknown, _level: string) => undefined);
const lookupReady = vi.fn(async (_lookup: unknown, _level: string) => undefined);

function runtime(
  config: Pick<AwsAdminApiConfig, 'profile' | 'mode'>,
  options: { withStore?: boolean; withLookup?: boolean } = {}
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
    adminCoreWriterDatabaseUrl: 'postgresql://writer@db/core',
    ...(options.withLookup !== false
      ? { adminLookupWriterDatabaseUrl: 'postgresql://writer@db/lookup' }
      : {}),
    controlDatabaseUrl: 'postgresql://runtime@db/control',
    loggingCursorHmacSecret: 'C'.repeat(43),
    ...(options.withStore !== false ? { adminAuditLogStore: store } : {}),
    assertStateReady: async () => undefined,
    createDatabase,
    assertAdminGrantsReady: grantsReady,
    assertCoreWriterGrantsReady: writerReady,
    assertLookupWriterGrantsReady: lookupReady,
  });
  const { app } = createAwsSamlRuntime({
    tenants: [],
    platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
  });
  return { admin, app };
}

type Served = ReturnType<typeof runtime>['app'];
let requestCount = 0;
async function send(
  app: Served,
  path: string,
  init: { method?: string; body?: unknown; cookie?: string; idempotencyKey?: string } = {}
) {
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-authrim-origin-verify': VERIFY,
    'cloudfront-viewer-address': `${VIEWER_IP}:46532`,
    'x-tenant-id': 'default',
  };
  if (method !== 'GET') headers.origin = ADMIN;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.cookie) headers.cookie = init.cookie;
  if (method === 'POST' && path === '/api/admin/clients')
    headers['idempotency-key'] = init.idempotencyKey ?? `create-${++requestCount}-${Date.now()}`;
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
const marker = (uuid: string) =>
  coreDb.prepare('SELECT status FROM idempotency_records WHERE id = ?').get(`${MARKER}${uuid}`) as
    | { status: string }
    | undefined;
const clientRow = (clientId: string) =>
  coreDb
    .prepare('SELECT client_id, client_name FROM oauth_clients WHERE client_id = ?')
    .get(clientId) as { client_id: string; client_name: string } | undefined;
const origins = (clientId: string) =>
  (
    coreDb
      .prepare('SELECT origin FROM web_origin_registry WHERE client_id = ? ORDER BY origin')
      .all(clientId) as { origin: string }[]
  ).map((row) => row.origin);
async function aliasState(clientId: string): Promise<string | undefined> {
  const index = await createLookupAliasIndex('client_id', clientId);
  const row = lookupDb
    .prepare(
      `SELECT lifecycle_state FROM lookup_tenant_aliases
        WHERE virtual_bucket = ? AND alias_kind = ? AND alias_sha256_digest = ? AND tenant_id = 'default'`
    )
    .get(index.virtualBucket, index.aliasKind, index.digest) as
    | { lifecycle_state: string }
    | undefined;
  return row?.lifecycle_state;
}
/** The active alias count of the client alias's bucket. */
async function bucketCount(clientId: string): Promise<number> {
  const index = await createLookupAliasIndex('client_id', clientId);
  return (
    lookupDb
      .prepare(
        'SELECT estimated_active_alias_count AS n FROM lookup_bucket_counters WHERE virtual_bucket = ?'
      )
      .get(index.virtualBucket) as { n: number }
  ).n;
}
/** A create whose alias activation fails after its Core commit: it ends without an outcome. */
async function createWithoutOutcome(
  app: Served,
  cookie: string | undefined,
  name: string
): Promise<{ intentId: string; clientId: string }> {
  const intents = new Set(ids(INTENT));
  lookupDb.exec(
    "CREATE TRIGGER no_activation BEFORE UPDATE ON lookup_tenant_aliases WHEN NEW.lifecycle_state = 'active' BEGIN SELECT RAISE(ABORT,'injected_lookup_failure'); END"
  );
  try {
    const crashed = await send(app, '/api/admin/clients', { cookie, body: newClient(name) });
    expect(crashed.status).toBeGreaterThanOrEqual(500);
  } finally {
    lookupDb.exec('DROP TRIGGER IF EXISTS no_activation');
  }
  const [intentId] = ids(INTENT).filter((id) => !intents.has(id));
  const clientId = intentId.slice(-36);
  expect(clientRow(clientId)?.client_name).toBe(name);
  expect(marker(clientId)?.status).toBe('completed');
  expect(await aliasState(clientId)).toBe('pending');
  return { intentId, clientId };
}
/** The outcome a crash would have left unwritten, removed, and the intent aged past the wait. */
function forgetOutcome(outcomeId: string, intentAgeMs = 10 * 60_000) {
  const records = adminDb
    .prepare('SELECT id FROM log_iceberg_records WHERE event_id = ?')
    .all(outcomeId) as { id: string }[];
  for (const { id } of records) {
    adminDb.prepare('DELETE FROM log_iceberg_records WHERE event_id = ?').run(id);
    adminDb.prepare('DELETE FROM log_iceberg_records WHERE id = ?').run(id);
  }
  adminDb.prepare('DELETE FROM admin_audit_log WHERE id = ?').run(outcomeId);
  return ageIntent(`${INTENT}${outcomeId.slice(OUTCOME.length)}`, intentAgeMs);
}
function ageIntent(intentId: string, intentAgeMs = 10 * 60_000) {
  adminDb
    .prepare('UPDATE admin_audit_log SET created_at = created_at - ? WHERE id = ?')
    .run(intentAgeMs, intentId);
  return intentId;
}
/** The outcome of an intent as the admin audit list shows it; undefined while there is none. */
let listApp: Served | undefined;
let listCookie: string | undefined;
async function outcomeOf(
  intentId: string
): Promise<{ action: string; result: string } | undefined> {
  const id = `${OUTCOME}${intentId.slice(INTENT.length)}`;
  if (!adminDb.prepare('SELECT id FROM admin_audit_log WHERE id = ?').get(id)) return undefined;
  if (!listApp) throw new Error('list_app_missing');
  const list = await send(listApp, '/api/admin/admin-audit-log?limit=100', { cookie: listCookie });
  const item = (list.body.items as Array<Record<string, unknown>>).find((row) => row.id === id);
  if (!item) throw new Error('outcome_not_listed');
  return { action: item.action as string, result: item.result as string };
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

/** A disabled client (step-up L0 at create, L1 at delete: the fresh sign-in is the evidence). */
const newClient = (name: string) => ({
  client_name: name,
  redirect_uris: ['https://rp.example.test/callback'],
  grant_types: ['authorization_code'],
  token_endpoint_auth_method: 'client_secret_basic',
  enabled: false,
  web_origin_registry: { origins: ['https://rp.example.test', 'https://app.example.test'] },
});

describe('fresh environment with client writes: intent, marker, outcome and discovery alias', () => {
  const writing = runtime({ profile: 'm4_clients', mode: 'read_write' });
  let cookie: string | undefined;
  let created: string;

  afterAll(async () => {
    await writing.admin.close();
  });

  it('refuses to compose m4_clients without the Lookup writer role', () => {
    expect(() =>
      runtime({ profile: 'm4_clients', mode: 'read_write' }, { withLookup: false })
    ).toThrow('aws_admin_api_lookup_writer_database_url_required');
  });

  it('connects to Lookup as its writer, checks all three grant sets and composes the ports', async () => {
    grantsReady.mockClear();
    writerReady.mockClear();
    lookupReady.mockClear();
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    expect(grantsReady).toHaveBeenCalledWith(adminAdapter, 'clients');
    expect(writerReady).toHaveBeenCalledWith(writerAdapter, 'clients');
    expect(lookupReady).toHaveBeenCalledWith(lookupAdapter, 'clients');
    expect(opened).toContain('postgresql://writer@db/lookup');
    const env = writing.admin.env();
    expect(env).toMatchObject({
      ADMIN_API_MODE: 'read_write',
      ADMIN_DIRECTORY_AUDIT_CO_COMMIT: 'enabled',
    });
    expect(env.LOOKUP_ALIAS_DIRECTORY).toBeDefined();
    expect(env.CLIENT_OWNED_CONFIGURATION).toBeDefined();
    lookupReady.mockRejectedValueOnce(new Error('aws_fresh_admin_lookup_writer_grants_not_ready'));
    await expect(writing.admin.assertReady()).rejects.toThrow(
      'aws_fresh_admin_lookup_writer_grants_not_ready'
    );
    // m3_directory neither opens the Lookup database nor composes the ports.
    const directory = runtime({ profile: 'm3_directory', mode: 'read_write' });
    lookupReady.mockClear();
    writerReady.mockClear();
    await expect(directory.admin.assertReady()).resolves.toBeUndefined();
    expect(lookupReady).not.toHaveBeenCalled();
    expect(writerReady).toHaveBeenCalledWith(writerAdapter, 'directory');
    expect(directory.admin.env()).not.toHaveProperty('LOOKUP_ALIAS_DIRECTORY');
    expect(directory.admin.env()).not.toHaveProperty('CLIENT_OWNED_CONFIGURATION');
    await directory.admin.close();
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
    listApp = writing.app;
    listCookie = cookie;
  }, 60_000);

  it('creates a client, its origins and its marker in one Core batch, with an active alias', async () => {
    const response = await send(writing.app, '/api/admin/clients', {
      cookie,
      body: newClient('Created App'),
    });
    expect(response.status).toBe(201);
    created = (response.body.client as { client_id: string }).client_id;
    expect(created).toMatch(UUID);
    expect(clientRow(created)?.client_name).toBe('Created App');
    expect(origins(created)).toEqual(['https://app.example.test', 'https://rp.example.test']);
    // The client's ID is the intent's.
    const intentId = `${INTENT}client-created-${created}`;
    expect(ids(INTENT)).toContain(intentId);
    expect(await outcomeOf(intentId)).toEqual({ action: 'client.created', result: 'success' });
    expect(marker(created)?.status).toBe('completed');
    expect(await aliasState(created)).toBe('active');
  });

  it('serves the created client to the client writes that read it (an update)', async () => {
    const updated = await send(writing.app, `/api/admin/clients/${created}`, {
      method: 'PUT',
      cookie,
      body: { client_name: 'Created App 2' },
    });
    expect(updated.status).toBe(200);
    expect(clientRow(created)?.client_name).toBe('Created App 2');
  });

  it('lists the created client and serves its detail', async () => {
    const list = await send(writing.app, '/api/admin/clients?limit=100', { cookie });
    expect(list.status).toBe(200);
    const listed = (list.body.clients as Array<Record<string, unknown>>).find(
      (item) => item.client_id === created
    );
    expect(listed).toMatchObject({ client_id: created, client_name: 'Created App 2' });
    expect(listed).not.toHaveProperty('client_secret_hash');
    const detail = await send(writing.app, `/api/admin/clients/${created}`, { cookie });
    expect(detail.status).toBe(200);
    const client = detail.body.client as Record<string, unknown>;
    expect(client).toMatchObject({ client_id: created, client_name: 'Created App 2' });
    expect(client).not.toHaveProperty('client_secret_hash');
    expect(
      (client.web_origin_registry as { origins: Array<{ origin: string }> }).origins.map(
        (entry) => entry.origin
      )
    ).toEqual(['https://app.example.test', 'https://rp.example.test']);
  });

  it('deletes a client with its marker in the DELETE batch, its alias disabled and its origins cascaded', async () => {
    const before = ids(INTENT).length;
    const deleted = await send(writing.app, `/api/admin/clients/${created}`, {
      method: 'DELETE',
      cookie,
    });
    expect(deleted.status).toBe(200);
    expect(clientRow(created)).toBeUndefined();
    expect(origins(created)).toEqual([]);
    expect(await aliasState(created)).toBe('disabled');
    const intents = ids(INTENT).filter((id) => id.includes('-client-deleted-'));
    expect(intents).toHaveLength(1);
    expect(ids(INTENT)).toHaveLength(before + 1);
    expect(await outcomeOf(intents[0])).toEqual({
      action: 'client.deleted',
      result: 'success',
    });
    expect(marker(intents[0].slice(-36))?.status).toBe('completed');
    // Gone from the client list and detail too.
    const list = await send(writing.app, '/api/admin/clients?limit=100', { cookie });
    expect(list.status).toBe(200);
    expect(
      (list.body.clients as Array<{ client_id: string }>).map((item) => item.client_id)
    ).not.toContain(created);
    expect((await send(writing.app, `/api/admin/clients/${created}`, { cookie })).status).toBe(404);
  });

  it('answers 404 for a client that does not exist, before any intent', async () => {
    const before = ids(INTENT).length;
    const missing = await send(writing.app, `/api/admin/clients/${created}`, {
      method: 'DELETE',
      cookie,
    });
    expect(missing.status).toBe(404);
    expect(ids(INTENT)).toHaveLength(before);
  });

  it('refuses to delete a client whose configuration this deployment cannot delete', async () => {
    const response = await send(writing.app, '/api/admin/clients', {
      cookie,
      body: newClient('Configured App'),
    });
    const clientId = (response.body.client as { client_id: string }).client_id;
    const intents = ids(INTENT).length;
    const now = Date.now();
    adminDb
      .prepare(
        `INSERT INTO settings_documents (id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
           document_json, version_hash, created_at, updated_at)
         VALUES ('client-settings-1', 'settings_document', 'client', 'default', ?, 'oauth',
           '{}', 'v1', ?, ?)`
      )
      .run(clientId, now, now);
    try {
      const refused = await send(writing.app, `/api/admin/clients/${clientId}`, {
        method: 'DELETE',
        cookie,
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
      expect(clientRow(clientId)).toBeDefined();
      expect(JSON.stringify(refused.body)).not.toContain(AWS_ADMIN_CLIENT_CONFIGURATION_PRESENT);
      // Refused before its intent, and before anything touched the alias.
      expect(ids(INTENT)).toHaveLength(intents);
      expect(await aliasState(clientId)).toBe('active');
    } finally {
      adminDb.prepare("DELETE FROM settings_documents WHERE id = 'client-settings-1'").run();
    }
    // Retried once the configuration is gone: deleted.
    const deleted = await send(writing.app, `/api/admin/clients/${clientId}`, {
      method: 'DELETE',
      cookie,
    });
    expect(deleted.status).toBe(200);
    expect(clientRow(clientId)).toBeUndefined();
  });

  it('records a failure, fences the marker and disables the pending alias when the Core batch fails', async () => {
    const intents = new Set(ids(INTENT));
    coreDb.exec(
      "CREATE TRIGGER reject_origin BEFORE INSERT ON web_origin_registry BEGIN SELECT RAISE(ABORT,'injected_failure'); END"
    );
    let failed: Awaited<ReturnType<typeof send>>;
    try {
      failed = await send(writing.app, '/api/admin/clients', {
        cookie,
        body: newClient('Never App'),
      });
    } finally {
      coreDb.exec('DROP TRIGGER reject_origin');
    }
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const [intentId] = ids(INTENT).filter((id) => !intents.has(id));
    expect(intentId).toMatch(/^admin-directory-intent-client-created-/u);
    const clientId = intentId.slice(-36);
    // The client row rolled back with its origin rows: one batch.
    expect(clientRow(clientId)).toBeUndefined();
    expect(marker(clientId)?.status).toBe('rejected');
    expect(await outcomeOf(intentId)).toEqual({
      action: 'client.created',
      result: 'failure',
    });
    expect(await aliasState(clientId)).toBe('disabled');
  });

  it('settles a create that crashed before its Core commit: not applied, fenced, its alias disabled', async () => {
    const failures = new Set<string>();
    for (const id of ids(INTENT)) if ((await outcomeOf(id))?.result === 'failure') failures.add(id);
    const intentId = ids(INTENT).find(
      (id) =>
        id.includes('-client-created-') &&
        failures.has(id) &&
        marker(id.slice(-36))?.status === 'rejected'
    ) as string;
    const clientId = intentId.slice(-36);
    // As if the request ended right after preparing the alias: no outcome, no fence, alias pending.
    forgetOutcome(`${OUTCOME}${intentId.slice(INTENT.length)}`);
    coreDb.prepare('DELETE FROM idempotency_records WHERE id = ?').run(`${MARKER}${clientId}`);
    const index = await createLookupAliasIndex('client_id', clientId);
    lookupDb
      .prepare(
        `UPDATE lookup_tenant_aliases SET lifecycle_state = 'pending', runtime_route_status = 'pending',
           tenant_lifecycle_state = 'creating', disabled_at = NULL
         WHERE virtual_bucket = ? AND alias_kind = ? AND alias_sha256_digest = ?`
      )
      .run(index.virtualBucket, index.aliasKind, index.digest);
    const { reconcileAdminDirectoryIntents } = (await import(DIRECTORY_MODULE)) as DirectoryModule;
    const result = await reconcileAdminDirectoryIntents({
      env: writing.admin.env(),
      admin: adminAdapter,
      core: writerAdapter,
    });
    expect(result.settled).toBe(1);
    expect(await outcomeOf(intentId)).toEqual({ action: 'client.created', result: 'failure' });
    expect(marker(clientId)?.status).toBe('rejected');
    expect(await aliasState(clientId)).toBe('disabled');
  });

  it('settles a create that crashed after its Core commit: success, and its alias activated', async () => {
    const intents = new Set(ids(INTENT));
    // The alias activation fails after the Core commit: the request ends without an outcome.
    lookupDb.exec(
      "CREATE TRIGGER no_activation BEFORE UPDATE ON lookup_tenant_aliases WHEN NEW.lifecycle_state = 'active' BEGIN SELECT RAISE(ABORT,'injected_lookup_failure'); END"
    );
    let crashed: Awaited<ReturnType<typeof send>>;
    try {
      crashed = await send(writing.app, '/api/admin/clients', {
        cookie,
        body: newClient('Crashed App'),
      });
      expect(crashed.status).toBeGreaterThanOrEqual(500);
      const [intentId] = ids(INTENT).filter((id) => !intents.has(id));
      const clientId = intentId.slice(-36);
      expect(clientRow(clientId)?.client_name).toBe('Crashed App');
      expect(marker(clientId)?.status).toBe('completed');
      expect(await outcomeOf(intentId)).toBeUndefined();
      expect(await aliasState(clientId)).toBe('pending');
      ageIntent(intentId);
      // While the Lookup database still refuses, the reconciliation leaves the intent unsettled
      // (and refuses, so the next write waits for it).
      const { reconcileAdminDirectoryIntents } = (await import(
        DIRECTORY_MODULE
      )) as DirectoryModule;
      await expect(
        reconcileAdminDirectoryIntents({
          env: writing.admin.env(),
          admin: adminAdapter,
          core: writerAdapter,
        })
      ).rejects.toThrow();
      expect(await outcomeOf(intentId)).toBeUndefined();
      lookupDb.exec('DROP TRIGGER no_activation');
      const results = await Promise.all([
        reconcileAdminDirectoryIntents({
          env: writing.admin.env(),
          admin: adminAdapter,
          core: writerAdapter,
        }),
        reconcileAdminDirectoryIntents({
          env: writing.admin.env(),
          admin: adminAdapter,
          core: writerAdapter,
        }),
      ]);
      expect(results.some((result) => result.settled === 1)).toBe(true);
      expect(await outcomeOf(intentId)).toEqual({
        action: 'client.created',
        result: 'success',
      });
      expect(await aliasState(clientId)).toBe('active');
    } finally {
      lookupDb.exec('DROP TRIGGER IF EXISTS no_activation');
    }
  });

  it('settles a create left without its outcome before deleting that client, its alias ending disabled', async () => {
    const { intentId, clientId } = await createWithoutOutcome(writing.app, cookie, 'Early Delete');
    const counted = await bucketCount(clientId);
    const before = new Set(ids(INTENT));
    // Not aged: the delete settles the create intent itself, whatever its age, before its own.
    const deleted = await send(writing.app, `/api/admin/clients/${clientId}`, {
      method: 'DELETE',
      cookie,
    });
    expect(deleted.status).toBe(200);
    expect(clientRow(clientId)).toBeUndefined();
    expect(await outcomeOf(intentId)).toEqual({ action: 'client.created', result: 'success' });
    const [deleteIntent] = ids(INTENT).filter((id) => !before.has(id));
    expect(deleteIntent).toMatch(/^admin-directory-intent-client-deleted-/u);
    expect(await outcomeOf(deleteIntent)).toEqual({ action: 'client.deleted', result: 'success' });
    expect(await aliasState(clientId)).toBe('disabled');
    expect(await bucketCount(clientId)).toBe(counted);
    // A later reconciliation (the create intent aged past the wait) finds nothing to redo.
    ageIntent(intentId);
    const { reconcileAdminDirectoryIntents } = (await import(DIRECTORY_MODULE)) as DirectoryModule;
    expect(
      await reconcileAdminDirectoryIntents({
        env: writing.admin.env(),
        admin: adminAdapter,
        core: writerAdapter,
      })
    ).toEqual({ settled: 0 });
    expect(await aliasState(clientId)).toBe('disabled');
    expect(await bucketCount(clientId)).toBe(counted);
    // One outcome per intent.
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
  });

  it('ends with the alias disabled when a reconciler holding an older read of the client runs after its delete', async () => {
    const { intentId, clientId } = await createWithoutOutcome(writing.app, cookie, 'Stale Read');
    const counted = await bucketCount(clientId);
    ageIntent(intentId);
    const { reconcileAdminDirectoryIntents } = (await import(DIRECTORY_MODULE)) as DirectoryModule;
    // The first reconciler stops right after it has read the client row (present).
    let reached!: () => void;
    let release!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    const paused = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    const stale = new Proxy(writerAdapter, {
      get(target, key) {
        if (key === 'queryOne')
          return async (sql: string, ...rest: unknown[]) => {
            const result: unknown = await (
              target.queryOne as (...args: unknown[]) => Promise<unknown>
            ).call(target, sql, ...rest);
            if (!held && /FROM oauth_clients/u.test(sql)) {
              held = true;
              reached();
              await paused;
            }
            return result;
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const first = reconcileAdminDirectoryIntents({
      env: writing.admin.env(),
      admin: adminAdapter,
      core: stale,
    });
    try {
      await atRead;
      // A second reconciler settles the same intent meanwhile: the alias active, the outcome its.
      await reconcileAdminDirectoryIntents({
        env: writing.admin.env(),
        admin: adminAdapter,
        core: writerAdapter,
      });
      expect(await outcomeOf(intentId)).toEqual({ action: 'client.created', result: 'success' });
      expect(await aliasState(clientId)).toBe('active');
      // Then the client is deleted (its follow-up disables the alias).
      const deleted = await send(writing.app, `/api/admin/clients/${clientId}`, {
        method: 'DELETE',
        cookie,
      });
      expect(deleted.status).toBe(200);
      expect(await aliasState(clientId)).toBe('disabled');
    } finally {
      release();
    }
    // The first reconciler goes on from its older read: its conditional activation finds the alias
    // disabled (a no-op), and its re-read confirms the row is gone. The outcome was recorded by the
    // second; the first's identical record (same ID and, when both started in the same
    // millisecond, the same content) is either refused or accepted as the same row, so its
    // `settled` count is not asserted: one outcome per intent is.
    await first;
    expect(await outcomeOf(intentId)).toEqual({ action: 'client.created', result: 'success' });
    expect(clientRow(clientId)).toBeUndefined();
    expect(await aliasState(clientId)).toBe('disabled');
    expect(await bucketCount(clientId)).toBe(counted);
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
  });

  it('leaves the alias disabled when a reconciler with an older read stops after its alias write, before its re-read', async () => {
    const { intentId, clientId } = await createWithoutOutcome(writing.app, cookie, 'Stopped Read');
    const counted = await bucketCount(clientId);
    ageIntent(intentId);
    const { reconcileAdminDirectoryIntents } = (await import(DIRECTORY_MODULE)) as DirectoryModule;
    // Reconciler A: paused right after its first read of the client row (present); its second
    // read (the re-read after its alias write) fails, as if it stopped there.
    let reached!: () => void;
    let release!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    const paused = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const stopping = new Proxy(writerAdapter, {
      get(target, key) {
        if (key === 'queryOne')
          return async (sql: string, ...rest: unknown[]) => {
            if (/FROM oauth_clients/u.test(sql)) {
              reads += 1;
              if (reads === 2) throw new Error('reconciler_stopped');
            }
            const result: unknown = await (
              target.queryOne as (...args: unknown[]) => Promise<unknown>
            ).call(target, sql, ...rest);
            if (reads === 1 && /FROM oauth_clients/u.test(sql)) {
              reached();
              await paused;
            }
            return result;
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    // (1) A picks the create intent and reads the client row: present.
    const first = reconcileAdminDirectoryIntents({
      env: writing.admin.env(),
      admin: adminAdapter,
      core: stopping,
    });
    try {
      await atRead;
      // (2) Reconciler B activates the alias and records the success outcome.
      await reconcileAdminDirectoryIntents({
        env: writing.admin.env(),
        admin: adminAdapter,
        core: writerAdapter,
      });
      expect(await outcomeOf(intentId)).toEqual({ action: 'client.created', result: 'success' });
      expect(await aliasState(clientId)).toBe('active');
      // (3) The client is deleted: its alias disabled, its outcome recorded.
      const before = new Set(ids(INTENT));
      const deleted = await send(writing.app, `/api/admin/clients/${clientId}`, {
        method: 'DELETE',
        cookie,
      });
      expect(deleted.status).toBe(200);
      const [deleteIntent] = ids(INTENT).filter((id) => !before.has(id));
      expect(await outcomeOf(deleteIntent)).toEqual({
        action: 'client.deleted',
        result: 'success',
      });
      expect(await aliasState(clientId)).toBe('disabled');
    } finally {
      // (4) A resumes from its older read and writes the alias; (5) it stops before its re-read.
      release();
    }
    await expect(first).rejects.toThrow('reconciler_stopped');
    expect(reads).toBe(2);
    // Its write found the alias disabled: a no-op. Nothing is left to reconcile, and nothing needs it.
    expect(await aliasState(clientId)).toBe('disabled');
    expect(await bucketCount(clientId)).toBe(counted);
    expect(
      await reconcileAdminDirectoryIntents({
        env: writing.admin.env(),
        admin: adminAdapter,
        core: writerAdapter,
      })
    ).toEqual({ settled: 0 });
    expect(await aliasState(clientId)).toBe('disabled');
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
  });

  it('lets one of two concurrent creates of the same client ID through, and records the other as refused', async () => {
    const fixed = crypto.randomUUID();
    const original = crypto.randomUUID.bind(crypto);
    // Only the create handler's own new client ID is fixed; every other ID stays random.
    const spy = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      const caller = (new Error().stack ?? '')
        .split('\n')
        .slice(1)
        .find((line) => !/tinyspy|vitest|clients\.integration\.test/u.test(line));
      return caller?.includes('adminClientCreateHandler') ? fixed : original();
    });
    const intents = ids(INTENT).length;
    let responses: Array<Awaited<ReturnType<typeof send>>>;
    try {
      responses = await Promise.all([
        send(writing.app, '/api/admin/clients', { cookie, body: newClient('Twin A') }),
        send(writing.app, '/api/admin/clients', { cookie, body: newClient('Twin B') }),
      ]);
    } finally {
      spy.mockRestore();
    }
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).toBeGreaterThanOrEqual(400);
    // One client, one intent and one outcome under that ID, consistent with the client row.
    expect(
      coreDb.prepare('SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = ?').get(fixed)
    ).toEqual({ n: 1 });
    expect(ids(INTENT).filter((id) => id.endsWith(fixed))).toEqual([
      `${INTENT}client-created-${fixed}`,
    ]);
    expect(ids(INTENT)).toHaveLength(intents + 1);
    expect(await outcomeOf(`${INTENT}client-created-${fixed}`)).toEqual({
      action: 'client.created',
      result: 'success',
    });
    expect(marker(fixed)?.status).toBe('completed');
    expect(await aliasState(fixed)).toBe('active');
  });

  it('answers 404 to the losing delete of two concurrent deletes, with a failure outcome', async () => {
    const response = await send(writing.app, '/api/admin/clients', {
      cookie,
      body: newClient('Raced App'),
    });
    const clientId = (response.body.client as { client_id: string }).client_id;
    const [first, second] = await Promise.all([
      send(writing.app, `/api/admin/clients/${clientId}`, { method: 'DELETE', cookie }),
      send(writing.app, `/api/admin/clients/${clientId}`, { method: 'DELETE', cookie }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 404]);
    expect(clientRow(clientId)).toBeUndefined();
    // Every intent has its outcome (the loser's, if it got as far as an intent, is a failure).
    expect(ids(INTENT)).toHaveLength(ids(OUTCOME).length);
  });
});
