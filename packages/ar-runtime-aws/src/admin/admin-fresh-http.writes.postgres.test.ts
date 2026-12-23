// The settings save of a fresh environment composed for writes (`m1_settings`, `read_write`), on a
// real PostgreSQL Admin database reached through the restricted runtime role with the `settings`
// grant profile, as the bootstrap creates it: the save, its encrypted audit record and the receipt
// in one PostgreSQL transaction (expectedRowsAffected checked inside it), read back through the
// audit list; a write the role may not make rolls the whole batch back. A view of an empty database
// stores nothing, the first save creates the document with its record, and readiness checks the
// role holds exactly the `settings` grants (assertAwsFreshAdminGrantsReady, the real catalogue
// functions on the restricted role's own connection). Core, PII and Control stay
// SQLite stand-ins (their side of the save is read-only). The first administrator is enrolled
// through the setup profile over the owner connection. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { adminRuntimeGrantStatements } from '../maintenance/database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { AwsAdminApiConfig } from './admin-api-config';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminDatabaseAdapter } from './admin-database';
import {
  AWS_FRESH_ADMIN_GRANTS_NOT_READY,
  assertAwsFreshAdminGrantsReady,
  createAwsFreshAdminRuntime,
} from './admin-fresh-env';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const REPO_ROOT = resolve(__dirname, '../../../..');
const adminMigrations = new URL('../../../../migrations/admin/postgresql/', import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const ADMIN = 'https://admin.example.test';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const BANNER = '/api/admin/platform/settings/environment-banner';

function migratedSqlite(family: 'core' | 'pii' | 'control') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return sqliteAdapter(db);
}

(databaseUrl ? describe : describe.skip)('settings writes on a PostgreSQL Admin database', () => {
  const suffix = randomUUID().replaceAll('-', '');
  const databaseName = `authrim_admin_settings_${suffix}`;
  const role = `authrim_admin_settings_rt_${suffix}`;
  const password = randomUUID().replaceAll('-', '');
  let master: Pool;
  let owner: Pool;
  let databaseCreated = false;
  let roleCreated = false;
  const adapters: Record<string, DatabaseAdapter & { close(): Promise<void> }> = {};
  const store = generateAwsAdminAuditLogStore();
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
    remaining: 9,
    resetAt: Date.now() / 1000 + 60,
  }));
  const audit = createPostgresAuditRuntimePorts(
    {
      query: vi.fn(
        async (_sql: string, values: unknown[]) =>
          ({ rows: [{ id: values[1] }], rowCount: 1 }) as never
      ),
    },
    ['default']
  );

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    const ownerUrl = url.toString();
    master = new Pool({ connectionString: databaseUrl, max: 1 });
    await master.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const migrator = new Client({ connectionString: ownerUrl });
    await migrator.connect();
    try {
      for (const filename of freshInstallMigrationFiles(await readdir(adminMigrations))) {
        const sql = await readFile(new URL(filename, adminMigrations), 'utf8');
        await migrator.query(
          `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
        );
      }
    } finally {
      await migrator.end();
    }
    await master.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
    roleCreated = true;
    await master.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${role}"`);
    owner = new Pool({ connectionString: ownerUrl, max: 1 });
    for (const sql of adminRuntimeGrantStatements(role, 'settings')) await owner.query(sql);
    const runtimeUrl = new URL(ownerUrl);
    runtimeUrl.username = role;
    runtimeUrl.password = password;
    adapters['postgresql://owner@db/admin'] = createAwsAdminDatabaseAdapter(ownerUrl);
    adapters['postgresql://runtime@db/admin'] = createAwsAdminDatabaseAdapter(
      runtimeUrl.toString()
    );
    adapters['postgresql://reader@db/core'] = migratedSqlite('core');
    adapters['postgresql://reader@db/pii'] = migratedSqlite('pii');
    adapters['postgresql://runtime@db/control'] = migratedSqlite('control');
  });

  afterAll(async () => {
    await Promise.allSettled(Object.values(adapters).map((adapter) => adapter.close()));
    await owner?.end();
    if (master) {
      if (databaseCreated) {
        await dropTestDatabase(master, databaseName, { ifExists: true });
      }
      if (roleCreated) await master.query(`DROP ROLE IF EXISTS "${role}"`);
      await master.end();
    }
  });

  function runtime(
    config: Pick<AwsAdminApiConfig, 'profile' | 'mode'>,
    adminUrl: string,
    /** Replaces the real grant check (only where a test changes the grants on purpose). */
    assertAdminGrantsReady?: () => Promise<void>
  ) {
    const admin = createAwsFreshAdminRuntime({
      config: { ...config, origin: ADMIN },
      environmentName: 'env-pg',
      state,
      rateLimit: { check: allow },
      auth: { rateLimit: { check: allow } } as unknown as AuthRuntimePorts,
      audit,
      lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
      adminDatabaseUrl: adminUrl,
      adminCoreDatabaseUrl: 'postgresql://reader@db/core',
      adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
      controlDatabaseUrl: 'postgresql://runtime@db/control',
      loggingCursorHmacSecret: 'C'.repeat(43),
      ...(config.mode === 'read_write' ? { adminAuditLogStore: store } : {}),
      assertStateReady: async () => undefined,
      ...(assertAdminGrantsReady ? { assertAdminGrantsReady } : {}),
      // The adapters outlive each runtime: closing a runtime must not close them.
      createDatabase: (url: string) => {
        const adapter = adapters[url];
        if (!adapter) throw new Error('unexpected database');
        // Forward to the one adapter (its methods and lazy pool live on the instance); only close is inert.
        return new Proxy(adapter, {
          get: (target, key) => {
            if (key === 'close') return async () => undefined;
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function'
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        });
      },
    });
    const { app } = createAwsSamlRuntime({
      tenants: [],
      platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
    });
    return { admin, app };
  }

  async function send(
    app: ReturnType<typeof runtime>['app'],
    path: string,
    init: { method?: string; body?: unknown; cookie?: string; tenant?: string } = {}
  ) {
    const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-authrim-origin-verify': VERIFY,
      'cloudfront-viewer-address': '198.51.100.10:46532',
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
      { requestContext: { http: { sourceIp: '130.176.0.1' } } }
    );
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
      cookie: response.headers.get('set-cookie'),
    };
  }

  const count = async (sql: string) => Number((await owner.query<{ n: string }>(sql)).rows[0]?.n);
  const auditRows = async () => [
    await count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record'"),
    await count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='event_receipt'"),
    await count("SELECT COUNT(*) AS n FROM admin_audit_log WHERE event_kind='receipt'"),
  ];
  const documents = async () => count('SELECT COUNT(*) AS n FROM settings_documents');
  const banner = async () =>
    (
      await owner.query<{ version_hash: string; document_json: string }>(
        "SELECT version_hash, document_json FROM settings_documents WHERE scope_kind='platform' AND category_or_key='environment-banner'"
      )
    ).rows[0];

  let cookie: string | undefined;
  let writing: ReturnType<typeof runtime>;

  it('signs in an administrator enrolled before writes were turned on', async () => {
    const now = Date.now();
    await owner.query(
      `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
       VALUES ($1, 'default', 'first@example.test', 'First', 1, 'active', $2, $2)`,
      [FIRST, now]
    );
    await owner.query(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES ('assignment-first', 'default', $1, 'role_ar_super_admin', 'global', NULL, $2)`,
      [FIRST, now]
    );
    await owner.query(
      `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
       VALUES ($1, 'default', $2, 'pending', $3, $4, 'initial_setup')`,
      [TOKEN, FIRST, now + 600_000, now]
    );
    const setup = runtime(
      { profile: 'm0_setup', mode: 'read_only' },
      'postgresql://owner@db/admin'
    );
    const passkey = await createSoftwarePasskey(ADMIN);
    const options = await send(setup.app, '/api/admin/setup-token/passkey/options', {
      body: { token: TOKEN, rp_id: 'admin.example.test' },
    });
    const registration = options.body.options as { challenge: string; user: { id: string } };
    expect(
      (
        await send(setup.app, '/api/admin/setup-token/passkey/complete', {
          body: {
            token: TOKEN,
            challenge_id: options.body.challenge_id,
            passkey_response: await passkey.register(registration.challenge),
            origin: ADMIN,
          },
        })
      ).status
    ).toBe(200);
    await setup.admin.close();
    writing = runtime(
      { profile: 'm1_settings', mode: 'read_write' },
      'postgresql://runtime@db/admin'
    );
    const signIn = await send(writing.app, '/api/admin/auth/passkey/options', { body: {} });
    const challenge = (signIn.body.options as { challenge: string }).challenge;
    const verified = await send(writing.app, '/api/admin/auth/passkey/verify', {
      body: {
        challengeId: signIn.body.challengeId,
        credential: await passkey.assert(challenge, registration.user.id),
      },
    });
    expect(verified).toMatchObject({ status: 200, body: { verified: true, userId: FIRST } });
    cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
    expect(cookie).toBeDefined();
    // The sign-in stored its own encrypted record and receipt.
    expect(await auditRows()).toEqual([1, 1, 1]);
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
    await owner.query('DELETE FROM log_iceberg_records');
    await owner.query('DELETE FROM admin_audit_log');
  }, 60_000);

  it('is ready with exactly the settings grants, checked on the role itself', async () => {
    // The sign-in above already passed the real check on every request.
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    await expect(
      assertAwsFreshAdminGrantsReady(adapters['postgresql://runtime@db/admin'])
    ).resolves.toBeUndefined();
  });

  it('is not ready when the role lacks a privilege of the settings grants', async () => {
    await owner.query(`REVOKE UPDATE (projected_at) ON TABLE settings_documents FROM "${role}"`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await owner.query(`GRANT UPDATE (projected_at) ON TABLE settings_documents TO "${role}"`);
    }
    await owner.query(`REVOKE INSERT ON TABLE admin_audit_log FROM "${role}"`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await owner.query(`GRANT INSERT ON TABLE admin_audit_log TO "${role}"`);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it.each(['log_iceberg_records', 'admin_audit_log'])(
    'is not ready when the role may DELETE from %s',
    async (table) => {
      await owner.query(`GRANT DELETE ON TABLE ${table} TO "${role}"`);
      try {
        await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
      } finally {
        await owner.query(`REVOKE DELETE ON TABLE ${table} FROM "${role}"`);
      }
      await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    }
  );

  it.each([
    ['TRUNCATE ON TABLE log_iceberg_records', 'TRUNCATE ON TABLE log_iceberg_records'],
    ['TRUNCATE ON TABLE admin_audit_log', 'TRUNCATE ON TABLE admin_audit_log'],
    ['UPDATE ON TABLE log_iceberg_records', 'UPDATE ON TABLE log_iceberg_records'],
    [
      'UPDATE (parts_json) ON TABLE log_iceberg_records',
      'UPDATE (parts_json) ON TABLE log_iceberg_records',
    ],
    [
      'UPDATE (metadata_json) ON TABLE admin_audit_log',
      'UPDATE (metadata_json) ON TABLE admin_audit_log',
    ],
  ])('is not ready when the role also holds %s', async (_name, grant) => {
    await owner.query(`GRANT ${grant} TO "${role}"`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await owner.query(`REVOKE ${grant} FROM "${role}"`);
      // Revoking a table-level UPDATE also takes the column-level grants with it: put the profile back.
      for (const sql of adminRuntimeGrantStatements(role, 'settings')) await owner.query(sql);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it('is not ready when the role is a member of another role, even with INHERIT FALSE', async () => {
    // SET ROLE reaches the other role's privileges whatever INHERIT says.
    const other = `${role}_other`;
    await master.query(`CREATE ROLE "${other}" NOLOGIN`);
    try {
      await master.query(`GRANT "${other}" TO "${role}" WITH INHERIT FALSE`);
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await master.query(`REVOKE "${other}" FROM "${role}"`).catch(() => undefined);
      await master.query(`DROP ROLE IF EXISTS "${other}"`);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it('is not ready when the role may create roles', async () => {
    await master.query(`ALTER ROLE "${role}" CREATEROLE`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await master.query(`ALTER ROLE "${role}" NOCREATEROLE`);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it.each(['settings_documents', 'admin_audit_log', 'log_iceberg_records'])(
    'is not ready when the role owns %s',
    async (table) => {
      const { rows } = await owner.query<{ owner: string }>(
        "SELECT tableowner AS owner FROM pg_tables WHERE schemaname = 'public' AND tablename = $1",
        [table]
      );
      const previous = rows[0]?.owner;
      expect(previous).toBeDefined();
      // The gated URL's user is a superuser (CI: postgres), which may hand a table to any role.
      await owner.query(`ALTER TABLE ${table} OWNER TO "${role}"`);
      try {
        await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
      } finally {
        await owner.query(`ALTER TABLE ${table} OWNER TO "${previous}"`);
        for (const sql of adminRuntimeGrantStatements(role, 'settings')) await owner.query(sql);
      }
      await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    }
  );

  it('is not ready when the role owns the schema holding the audit tables', async () => {
    const { rows } = await owner.query<{ owner: string }>(
      "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'public'"
    );
    const previous = rows[0]?.owner;
    expect(previous).toBeDefined();
    // An owner of the schema may DROP the audit tables in it, whatever their grants say.
    await owner.query(`ALTER SCHEMA public OWNER TO "${role}"`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await owner.query(`ALTER SCHEMA public OWNER TO "${previous}"`);
      // An ownership change can move or drop ACL entries: put the profile back.
      for (const sql of adminRuntimeGrantStatements(role, 'settings')) await owner.query(sql);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it('is not ready when the role owns the database', async () => {
    const { rows } = await master.query<{ owner: string }>(
      'SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1',
      [databaseName]
    );
    const previous = rows[0]?.owner;
    expect(previous).toBeDefined();
    await master.query(`ALTER DATABASE "${databaseName}" OWNER TO "${role}"`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await master.query(`ALTER DATABASE "${databaseName}" OWNER TO "${previous}"`);
      await master.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${role}"`);
      for (const sql of adminRuntimeGrantStatements(role, 'settings')) await owner.query(sql);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it('is not ready when the role may CREATE in the schema holding the audit tables', async () => {
    await owner.query(`GRANT CREATE ON SCHEMA public TO "${role}"`);
    try {
      await expect(writing.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
    } finally {
      await owner.query(`REVOKE CREATE ON SCHEMA public FROM "${role}"`);
    }
    await expect(writing.admin.assertReady()).resolves.toBeUndefined();
  });

  it('tells a first save refused by the document key from one refused by its audit row', async () => {
    const runtimeAdapter = adapters['postgresql://runtime@db/admin'];
    const scope = { type: 'tenant', id: 'default' } as const;
    const audited = (id: string) => ({
      statements: [
        {
          sql: `INSERT INTO admin_audit_log (id, tenant_id, action, result, metadata_json, created_at)
                VALUES (?, 'default', 'fixture.audit', 'success', '{}', 1)`,
          params: [id],
        },
      ],
      createsDocument: true as const,
    });
    const save = (
      store: DatabaseSettingsCanonicalStore,
      category: string,
      data: Record<string, unknown>,
      auditId: string
    ) =>
      store.compareAndSet(
        category,
        scope,
        generateVersion({}),
        { data, version: generateVersion(data) },
        undefined,
        audited(auditId)
      );
    const plain = new DatabaseSettingsCanonicalStore(runtimeAdapter);
    // The document's own key (a real 23505 on settings_documents): a creation conflict.
    await expect(save(plain, 'fixture-race-a', { first: 1 }, 'race-a1')).resolves.toBe(true);
    await expect(save(plain, 'fixture-race-a', { second: 1 }, 'race-a2')).resolves.toBe(false);
    // The audit row's key (a real 23505 on admin_audit_log), while another save creates the
    // document before this one reads it back: the audit failure is thrown, not a conflict.
    await owner.query(
      `INSERT INTO admin_audit_log (id, tenant_id, action, result, metadata_json, created_at)
       VALUES ('race-taken', 'default', 'fixture.audit', 'success', '{}', 1)`
    );
    const racing = new Proxy(runtimeAdapter, {
      get: (target, key) => {
        if (key === 'batch')
          return async (statements: PreparedStatement[], options?: unknown) => {
            try {
              return await target.batch(statements, options as never);
            } catch (error) {
              await save(plain, 'fixture-race-b', { other: 1 }, 'race-b1');
              throw error;
            }
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    await expect(
      save(new DatabaseSettingsCanonicalStore(racing), 'fixture-race-b', { mine: 1 }, 'race-taken')
    ).rejects.toMatchObject({ code: '23505', table: 'admin_audit_log' });
    const { rows } = await owner.query<{ document_json: string }>(
      "SELECT document_json FROM settings_documents WHERE category_or_key='fixture-race-b'"
    );
    expect(rows.map((row) => row.document_json)).toEqual([JSON.stringify({ other: 1 })]);
    await owner.query(
      "DELETE FROM settings_documents WHERE category_or_key IN ('fixture-race-a','fixture-race-b')"
    );
    await owner.query("DELETE FROM admin_audit_log WHERE action='fixture.audit'");
  });

  it('shows the banner of an empty database without storing anything', async () => {
    const view = await send(writing.app, BANNER, { cookie });
    expect(view.status).toBe(200);
    expect((await send(writing.app, '/api/admin/me/session', { cookie })).status).toBe(200);
    expect(await documents()).toBe(0);
    expect(await auditRows()).toEqual([0, 0, 0]);
  });

  it('creates the banner on its first save, with its record and receipt, through the settings grants', async () => {
    const view = await send(writing.app, BANNER, { cookie });
    expect(view.status).toBe(200);
    expect(await documents()).toBe(0);
    const saved = await send(writing.app, BANNER, {
      method: 'PATCH',
      cookie,
      body: { ifMatch: view.body.version, set: { 'environment_banner.text': 'Writes on AWS' } },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe((await banner())?.version_hash);
    expect(await documents()).toBe(1);
    expect(await auditRows()).toEqual([1, 1, 1]);
    const list = await send(writing.app, '/api/admin/admin-audit-log', {
      cookie,
      tenant: 'default',
    });
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([
      expect.objectContaining({ action: 'settings.settings.updated', admin_user_id: FIRST }),
    ]);
  });

  it('lists the audit records a page at a time by position, never by reading the whole store', async () => {
    for (let i = 0; i < 6; i++) {
      const current = await banner();
      const saved = await send(writing.app, BANNER, {
        method: 'PATCH',
        cookie,
        body: {
          ifMatch: current?.version_hash,
          set: { 'environment_banner.text': `Writes on AWS ${i}` },
        },
      });
      expect(saved.status).toBe(200);
    }
    expect(await auditRows()).toEqual([7, 7, 7]);
    const seen: { id: string; created_at: number }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const list = await send(
        writing.app,
        `/api/admin/admin-audit-log?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
        { cookie, tenant: 'default' }
      );
      expect(list.status).toBe(200);
      const items = list.body.items as { id: string; created_at: number }[];
      const pagination = list.body.pagination as { has_more: boolean; next_cursor: string | null };
      seen.push(...items);
      if (!pagination.has_more) break;
      expect(items).toHaveLength(3);
      cursor = pagination.next_cursor as string;
      // The cursor is a position in the store (its slot names no snapshot), not a window cursor.
      expect(JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')))).toMatchObject({
        v: 2,
        snapshotId: 'hot.0',
      });
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen.map((item) => item.id)).size).toBe(7);
    const order = [...seen].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
    expect(seen).toEqual(order);
  });

  it('rolls the save back when the role may not write the audit record', async () => {
    const before = await banner();
    // Readiness would refuse the request first; this case is about the batch, so the grant check
    // is replaced for this runtime alone.
    const unchecked = runtime(
      { profile: 'm1_settings', mode: 'read_write' },
      'postgresql://runtime@db/admin',
      async () => undefined
    );
    await owner.query(`REVOKE INSERT ON TABLE log_iceberg_records FROM "${role}"`);
    try {
      const refused = await send(unchecked.app, BANNER, {
        method: 'PATCH',
        cookie,
        body: { ifMatch: before?.version_hash, set: { 'environment_banner.text': 'Lost' } },
      });
      expect(refused.status).toBeGreaterThanOrEqual(500);
    } finally {
      await owner.query(`GRANT INSERT ON TABLE log_iceberg_records TO "${role}"`);
    }
    expect(await banner()).toEqual(before);
    expect(await auditRows()).toEqual([7, 7, 7]);
    await unchecked.admin.close();
    await writing.admin.close();
  });
});
