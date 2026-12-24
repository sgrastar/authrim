// The client writes of a fresh environment composed for them (`m4_clients`, `read_write`) on real
// PostgreSQL Admin, Core and Lookup databases: the Admin runtime role at the `clients` grant
// profile, the Core writer role (`<core>_admin_writer`) with the client create and delete, and the
// Lookup writer role (`<lookup>_admin_writer`) with exactly the alias writes, as the bootstrap
// grants them. Checked here: both writers' rights in the real catalogue, that no trigger exists on
// a table these writes touch, the adapter-backed alias directory on PostgreSQL, the two routes end
// to end (intent, marker with the change, outcome, the alias pending then active or disabled, the
// cascade of the client's origin rows run as the table owner), a Core batch that fails (a failure
// outcome, a fence and the pending alias disabled), a request that ended after its Core commit
// (settled as a success by two concurrent reconcilers, its alias activated), two concurrent creates
// of one client ID, two concurrent deletes, and a missing client; the two sides of each concurrent
// case on independent Admin, Core and Lookup connections, with the bucket's active alias count
// checked; and the client list and detail reads. Failures are injected as one
// thrown `batch` on a connection, with every grant intact. PII and Control stay SQLite stand-ins.
// Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createLookupAliasIndex,
  createSqlLookupAliasDirectory,
  readSettingsWriteFence,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAuthRuntimePorts } from '../auth-runtime';
import { createAwsSamlRuntime } from '../http-runtime';
import {
  adminCoreWriterGrantStatements,
  adminLookupWriterGrantStatements,
  adminRuntimeGrantStatements,
} from '../maintenance/database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminDatabaseAdapter } from './admin-database';
import { AWS_ADMIN_DISCOVERY_ROUTE_PROJECTION } from './admin-env';
import {
  AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY,
  assertAwsFreshCoreWriterGrantsReady,
  assertAwsFreshLookupWriterGrantsReady,
  createAwsFreshAdminRuntime,
} from './admin-fresh-env';
import { AWS_SIGN_IN_SETTINGS_FENCE } from './admin-settings-save-guard';

const REPO_ROOT = resolve(__dirname, '../../../..');
const migrationsOf = (family: 'admin' | 'core' | 'lookup') =>
  new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const ADMIN = 'https://admin.example.test';
const RP_ID = 'admin.example.test';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const RUNTIME = 'postgresql://runtime@db/admin';
const RUNTIME_B = 'postgresql://runtime-b@db/admin';
const OWNER = 'postgresql://owner@db/admin';
const WRITER = 'postgresql://writer@db/core';
const WRITER_B = 'postgresql://writer-b@db/core';
const LOOKUP = 'postgresql://writer@db/lookup';
const LOOKUP_B = 'postgresql://writer-b@db/lookup';
const INTENT = 'admin-directory-intent-';
const OUTCOME = 'admin-directory-outcome-';
const MARKER = '__authrim_internal_admin_directory_write_v1__:';
const MODULE = new URL(
  '../../../ar-management/src/admin-directory-audited-mutation.ts',
  import.meta.url
).href;

interface DirectoryModule {
  reconcileAdminDirectoryIntents(input: {
    env: unknown;
    admin: DatabaseAdapter;
    core: DatabaseAdapter;
  }): Promise<{ settled: number }>;
}

function migratedSqlite(family: 'pii' | 'control') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return sqliteAdapter(db);
}

async function migrate(url: string, family: 'admin' | 'core' | 'lookup') {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const filename of freshInstallMigrationFiles(await readdir(migrationsOf(family)))) {
      const sql = await readFile(new URL(filename, migrationsOf(family)), 'utf8');
      await client.query(
        `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
      );
    }
  } finally {
    await client.end();
  }
}

const newClient = (name: string) => ({
  client_name: name,
  redirect_uris: ['https://rp.example.test/callback'],
  grant_types: ['authorization_code'],
  token_endpoint_auth_method: 'client_secret_basic',
  enabled: false,
  web_origin_registry: { origins: ['https://rp.example.test'] },
});

(databaseUrl ? describe : describe.skip)(
  'client writes on PostgreSQL Admin, Core and Lookup databases',
  () => {
    const suffix = randomUUID().replaceAll('-', '');
    const adminName = `authrim_admin_m4_${suffix}`;
    const coreName = `authrim_core_m4_${suffix}`;
    const lookupName = `authrim_lookup_m4_${suffix}`;
    const runtimeRole = `authrim_admin_m4_rt_${suffix}`;
    const coreWriterRole = `${coreName}_admin_writer`;
    const lookupWriterRole = `${lookupName}_admin_writer`;
    const password = randomUUID().replaceAll('-', '');
    let master: Pool;
    let adminOwner: Pool;
    let coreOwner: Pool;
    let lookupOwner: Pool;
    let statePool: Pool;
    let stores: ReturnType<typeof createAwsStateStores>;
    const created: string[] = [];
    const rolesCreated: string[] = [];
    const adapters: Record<string, DatabaseAdapter & { close(): Promise<void> }> = {};
    const store = generateAwsAdminAuditLogStore();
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
    const urlOf = (database: string, user?: string) => {
      const url = new URL(databaseUrl ?? '');
      url.pathname = `/${database}`;
      if (user) {
        url.username = user;
        url.password = password;
      }
      return url.toString();
    };

    beforeAll(async () => {
      master = new Pool({ connectionString: databaseUrl, max: 1 });
      for (const name of [adminName, coreName, lookupName]) {
        await master.query(`CREATE DATABASE "${name}"`);
        created.push(name);
      }
      await migrate(urlOf(adminName), 'admin');
      await migrate(urlOf(coreName), 'core');
      await migrate(urlOf(lookupName), 'lookup');
      adminOwner = new Pool({ connectionString: urlOf(adminName), max: 1 });
      coreOwner = new Pool({ connectionString: urlOf(coreName), max: 1 });
      lookupOwner = new Pool({ connectionString: urlOf(lookupName), max: 1 });
      await adminOwner.query('CREATE SCHEMA aws_state');
      statePool = new Pool({
        connectionString: urlOf(adminName),
        max: 2,
        options: '-c search_path=aws_state',
      });
      for (const file of ['schema.sql', 'account-auth-schema.sql'])
        await statePool.query(
          await readFile(new URL(`../storage/${file}`, import.meta.url), 'utf8')
        );
      stores = createAwsStateStores({ backend: 'postgresql', db: statePool });
      const grant = async (
        role: string,
        database: string,
        owner: Pool,
        statements: readonly string[]
      ) => {
        await master.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
        rolesCreated.push(role);
        await master.query(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
        for (const sql of statements) await owner.query(sql);
      };
      await grant(
        runtimeRole,
        adminName,
        adminOwner,
        adminRuntimeGrantStatements(runtimeRole, 'clients')
      );
      await grant(
        coreWriterRole,
        coreName,
        coreOwner,
        adminCoreWriterGrantStatements(coreWriterRole, 'clients')
      );
      await grant(
        lookupWriterRole,
        lookupName,
        lookupOwner,
        adminLookupWriterGrantStatements(lookupWriterRole, 'clients')
      );
      adapters[OWNER] = createAwsAdminDatabaseAdapter(urlOf(adminName));
      adapters[RUNTIME] = createAwsAdminDatabaseAdapter(urlOf(adminName, runtimeRole));
      adapters[RUNTIME_B] = createAwsAdminDatabaseAdapter(urlOf(adminName, runtimeRole));
      adapters[WRITER] = createAwsAdminDatabaseAdapter(urlOf(coreName, coreWriterRole));
      adapters[WRITER_B] = createAwsAdminDatabaseAdapter(urlOf(coreName, coreWriterRole));
      adapters[LOOKUP] = createAwsAdminDatabaseAdapter(urlOf(lookupName, lookupWriterRole));
      adapters[LOOKUP_B] = createAwsAdminDatabaseAdapter(urlOf(lookupName, lookupWriterRole));
      adapters['postgresql://reader@db/pii'] = migratedSqlite('pii');
      adapters['postgresql://runtime@db/control'] = migratedSqlite('control');
    }, 120_000);

    afterAll(async () => {
      // Every connection closed before the databases are dropped.
      await Promise.allSettled(Object.values(adapters).map((adapter) => adapter.close()));
      await adminOwner?.end();
      await coreOwner?.end();
      await lookupOwner?.end();
      await statePool?.end();
      if (master) {
        for (const name of created) await dropTestDatabase(master, name, { ifExists: true });
        for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
        await master.end();
      }
    });

    /** The next matching `batch` of a connection throws once, before it reaches the database. */
    const fail: Record<'core' | 'lookup', 'off' | 'next-batch'> = { core: 'off', lookup: 'off' };
    const failingBatch = {
      core: /INSERT INTO oauth_clients/u,
      lookup: /estimated_active_alias_count = estimated_active_alias_count \+ 1/u,
    };

    /**
     * A composition of the Admin API. `connections: 'b'` opens its own Admin, Core writer and
     * Lookup writer connections (RUNTIME_B, WRITER_B, LOOKUP_B), independent of the first one's.
     */
    function runtime(
      profile: 'm0_setup' | 'm4_clients',
      adminUrl: string,
      connections: 'a' | 'b' = 'a'
    ) {
      const coreWriter = connections === 'b' ? WRITER_B : WRITER;
      const lookupWriter = connections === 'b' ? LOOKUP_B : LOOKUP;
      const admin = createAwsFreshAdminRuntime({
        config: {
          profile,
          mode: profile === 'm0_setup' ? 'read_only' : 'read_write',
          origin: ADMIN,
        },
        environmentName: 'env-pg',
        state: stores.state,
        rateLimit: { check: allow },
        auth: createAuthRuntimePorts({
          state: stores.state,
          accountAuthentication: stores.accountAuthentication,
          authorizationCodes: stores.authorizationCodes,
          rateLimit: { check: allow },
          replayGuard: stores.replayGuard,
          lifecycleCore: null,
        }),
        audit,
        lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
        adminDatabaseUrl: adminUrl,
        adminCoreDatabaseUrl: 'postgresql://reader@db/core',
        adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
        adminCoreWriterDatabaseUrl: coreWriter,
        adminLookupWriterDatabaseUrl: lookupWriter,
        controlDatabaseUrl: 'postgresql://runtime@db/control',
        loggingCursorHmacSecret: 'C'.repeat(43),
        ...(profile === 'm4_clients' ? { adminAuditLogStore: store } : {}),
        assertStateReady: async () => undefined,
        // The setup composition reads Core through the reader, which this test does not create:
        // the writer's connection stands in for it there (setup reads nothing of Core).
        createDatabase: (url: string) => {
          const adapter = adapters[url === 'postgresql://reader@db/core' ? WRITER : url];
          if (!adapter) throw new Error('unexpected database');
          const side =
            adapter === adapters[WRITER] || adapter === adapters[WRITER_B]
              ? 'core'
              : adapter === adapters[LOOKUP] || adapter === adapters[LOOKUP_B]
                ? 'lookup'
                : undefined;
          return new Proxy(adapter, {
            get: (target, key) => {
              if (key === 'close') return async () => undefined;
              if (key === 'batch' && side)
                return async (statements: Array<{ sql: string }>, ...rest: unknown[]) => {
                  if (
                    fail[side] === 'next-batch' &&
                    statements.some((statement) => failingBatch[side].test(statement.sql))
                  ) {
                    fail[side] = 'off';
                    throw new Error(`injected_${side}_batch_failure`);
                  }
                  return (target.batch as (...args: unknown[]) => Promise<unknown>).call(
                    target,
                    statements,
                    ...rest
                  );
                };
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

    let cookie: string | undefined;
    let writing: ReturnType<typeof runtime>;
    /** The same composition over independent connections, for the concurrent cases. */
    let writingB: ReturnType<typeof runtime>;

    async function send(
      path: string,
      init: { method?: string; body?: unknown; anonymous?: boolean } = {},
      app = writing.app
    ) {
      const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
      const headers: Record<string, string> = {
        accept: 'application/json',
        'x-authrim-origin-verify': VERIFY,
        'cloudfront-viewer-address': '198.51.100.10:46532',
      };
      if (method !== 'GET') headers.origin = ADMIN;
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      if (cookie && !init.anonymous) headers.cookie = cookie;
      if (!init.anonymous) headers['x-tenant-id'] = 'default';
      if (method === 'POST' && path === '/api/admin/clients')
        headers['idempotency-key'] = randomUUID();
      const response = await app.fetch(
        new Request(`${ADMIN}${path}`, {
          method,
          headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        }),
        { requestContext: { http: { sourceIp: '130.176.0.1' } } }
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

    const ids = async (prefix: string) =>
      (
        await adminOwner.query<{ id: string }>(
          "SELECT id FROM admin_audit_log WHERE event_kind = 'receipt' AND id >= $1 AND id < $2 ORDER BY id",
          [prefix, `${prefix.slice(0, -1)}.`]
        )
      ).rows.map((row) => row.id);
    const markerStatus = async (uuid: string) =>
      (
        await coreOwner.query<{ status: string }>(
          'SELECT status FROM idempotency_records WHERE id = $1',
          [`${MARKER}${uuid}`]
        )
      ).rows[0]?.status;
    const clientCount = async (clientId: string) =>
      Number(
        (
          await coreOwner.query<{ n: string }>(
            'SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = $1',
            [clientId]
          )
        ).rows[0]?.n
      );
    const originCount = async (clientId: string) =>
      Number(
        (
          await coreOwner.query<{ n: string }>(
            'SELECT COUNT(*) AS n FROM web_origin_registry WHERE client_id = $1',
            [clientId]
          )
        ).rows[0]?.n
      );
    const aliasState = async (clientId: string) => {
      const index = await createLookupAliasIndex('client_id', clientId);
      return (
        await lookupOwner.query<{ lifecycle_state: string }>(
          `SELECT lifecycle_state FROM lookup_tenant_aliases
            WHERE virtual_bucket = $1 AND alias_kind = $2 AND alias_sha256_digest = $3
              AND tenant_id = 'default'`,
          [index.virtualBucket, index.aliasKind, index.digest]
        )
      ).rows[0]?.lifecycle_state;
    };
    /** The active alias count of the client alias's bucket, read as the Lookup owner. */
    const bucketCount = async (clientId: string) => {
      const index = await createLookupAliasIndex('client_id', clientId);
      return Number(
        (
          await lookupOwner.query<{ n: string | number }>(
            'SELECT estimated_active_alias_count AS n FROM lookup_bucket_counters WHERE virtual_bucket = $1',
            [index.virtualBucket]
          )
        ).rows[0]?.n
      );
    };
    /** The second side's alias directory: its own Lookup connection (LOOKUP_B). */
    const envWithLookupB = (env: Record<string, unknown>) => ({
      ...env,
      LOOKUP_ALIAS_DIRECTORY: createSqlLookupAliasDirectory({
        database: adapters[LOOKUP_B],
        routeProjection: () => AWS_ADMIN_DISCOVERY_ROUTE_PROJECTION,
      }),
    });
    async function outcomeOf(intentId: string) {
      const id = `${OUTCOME}${intentId.slice(INTENT.length)}`;
      if (!(await ids(OUTCOME)).includes(id)) return undefined;
      const list = await send('/api/admin/admin-audit-log?limit=100');
      const item = (list.body.items as Array<Record<string, unknown>>).find((row) => row.id === id);
      return item ? { action: item.action, result: item.result } : { missing: true };
    }

    it('gives the Lookup writer exactly its rights, in the real catalogue', async () => {
      await expect(
        assertAwsFreshLookupWriterGrantsReady(adapters[LOOKUP])
      ).resolves.toBeUndefined();
      await expect(
        assertAwsFreshCoreWriterGrantsReady(adapters[WRITER], 'clients')
      ).resolves.toBeUndefined();
      const asWriter = new Client({ connectionString: urlOf(lookupName, lookupWriterRole) });
      await asWriter.connect();
      const refused = /permission denied/u;
      try {
        await asWriter.query(
          "UPDATE lookup_tenant_aliases SET lifecycle_state = lifecycle_state WHERE tenant_id = 'none'"
        );
        await asWriter.query(
          'UPDATE lookup_bucket_counters SET updated_at = updated_at WHERE virtual_bucket = -1'
        );
        for (const sql of [
          "DELETE FROM lookup_tenant_aliases WHERE tenant_id = 'none'",
          "UPDATE lookup_tenant_aliases SET tenant_id = tenant_id WHERE tenant_id = 'none'",
          "UPDATE lookup_tenant_aliases SET created_at = created_at WHERE tenant_id = 'none'",
          'DELETE FROM lookup_bucket_counters WHERE virtual_bucket = -1',
          'UPDATE lookup_bucket_counters SET virtual_bucket = virtual_bucket WHERE virtual_bucket = -1',
          "DELETE FROM lookup_identifiers WHERE tenant_id = 'none'",
          'TRUNCATE lookup_tenant_aliases',
          'CREATE TABLE writer_probe (id text)',
        ])
          await expect(asWriter.query(sql), sql).rejects.toThrow(refused);
        // SELECT on exactly the two tables the alias statements read, none on the other tables.
        await asWriter.query('SELECT 1 FROM lookup_tenant_aliases LIMIT 1');
        await asWriter.query('SELECT 1 FROM lookup_bucket_counters LIMIT 1');
        for (const table of [
          'lookup_identifiers',
          'lookup_identifier_claims',
          'lookup_discovery_otp_challenges',
          'lookup_coordination_state',
          'migration_metadata',
        ])
          await expect(asWriter.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toThrow(
            refused
          );
        const readable = await asWriter.query<{ name: string }>(
          `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
              AND (has_table_privilege(current_user, c.oid, 'SELECT')
                OR has_any_column_privilege(current_user, c.oid, 'SELECT'))
            ORDER BY c.relname`
        );
        expect(readable.rows.map((row) => row.name)).toEqual([
          'lookup_bucket_counters',
          'lookup_tenant_aliases',
        ]);
      } finally {
        await asWriter.end();
      }
      // A SELECT on any other Lookup table makes the role not ready.
      await lookupOwner.query(`GRANT SELECT ON TABLE lookup_identifiers TO "${lookupWriterRole}"`);
      try {
        await expect(assertAwsFreshLookupWriterGrantsReady(adapters[LOOKUP])).rejects.toThrow(
          AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY
        );
      } finally {
        await lookupOwner.query(
          `REVOKE SELECT ON TABLE lookup_identifiers FROM "${lookupWriterRole}"`
        );
      }
      // At any other profile the role keeps no table right; the readiness check refuses it.
      for (const sql of adminLookupWriterGrantStatements(lookupWriterRole, 'directory'))
        await lookupOwner.query(sql);
      try {
        await expect(assertAwsFreshLookupWriterGrantsReady(adapters[LOOKUP])).rejects.toThrow(
          AWS_FRESH_ADMIN_LOOKUP_WRITER_GRANTS_NOT_READY
        );
      } finally {
        for (const sql of adminLookupWriterGrantStatements(lookupWriterRole, 'clients'))
          await lookupOwner.query(sql);
      }
      await expect(
        assertAwsFreshLookupWriterGrantsReady(adapters[LOOKUP])
      ).resolves.toBeUndefined();
    });

    it('finds no trigger on any table the client writes touch', async () => {
      const triggers = async (pool: Pool, tables: string[]) =>
        (
          await pool.query<{ name: string }>(
            `SELECT t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
              WHERE NOT t.tgisinternal AND c.relname = ANY($1::text[])`,
            [tables]
          )
        ).rows;
      expect(
        await triggers(coreOwner, [
          'oauth_clients',
          'web_origin_registry',
          'idempotency_records',
          'device_codes',
          'ciba_requests',
        ])
      ).toEqual([]);
      expect(
        await triggers(lookupOwner, ['lookup_tenant_aliases', 'lookup_bucket_counters'])
      ).toEqual([]);
    });

    it('runs the adapter-backed alias directory on PostgreSQL through the Lookup writer', async () => {
      const port = createSqlLookupAliasDirectory({
        database: adapters[LOOKUP],
        routeProjection: () => AWS_ADMIN_DISCOVERY_ROUTE_PROJECTION,
      });
      await port.assertWritable();
      const index = await createLookupAliasIndex('client_id', 'port-probe');
      const projection = await port.discoveryRouteProjection('default');
      const alias = {
        index,
        projectionJson: JSON.stringify(projection),
        uniqueOwner: false,
        reusable: true,
      };
      const write = (state: 'pending' | 'active' | 'disabled', now: number) =>
        port.writeAliases({
          tenantId: 'default',
          routeProjection: projection,
          now,
          aliases: [alias],
          state,
          activeRouteMigration: false,
        });
      await write('pending', 100);
      await write('active', 101);
      await write('active', 102);
      await write('disabled', 103);
      await write('disabled', 104);
      expect(await aliasState('port-probe')).toBe('disabled');
      await expect(write('active', 105)).rejects.toThrow('tenant_alias_lifecycle_terminal');
    });

    it('signs in the first administrator on the m4_clients composition, ready', async () => {
      const now = Date.now();
      await adminOwner.query(
        `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
         VALUES ($1, 'default', 'first@example.test', 'First', 1, 'active', $2, $2)`,
        [FIRST, now]
      );
      await adminOwner.query(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
         VALUES ('assignment-first', 'default', $1, 'role_ar_super_admin', 'global', NULL, $2)`,
        [FIRST, now]
      );
      await adminOwner.query(
        `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
         VALUES ($1, 'default', $2, 'pending', $3, $4, 'initial_setup')`,
        [TOKEN, FIRST, now + 600_000, now]
      );
      const setup = runtime('m0_setup', OWNER);
      const passkey = await createSoftwarePasskey(ADMIN);
      const options = await send(
        '/api/admin/setup-token/passkey/options',
        { body: { token: TOKEN, rp_id: RP_ID }, anonymous: true },
        setup.app
      );
      const registration = options.body.options as { challenge: string; user: { id: string } };
      const completed = await send(
        '/api/admin/setup-token/passkey/complete',
        {
          body: {
            token: TOKEN,
            challenge_id: options.body.challenge_id,
            passkey_response: await passkey.register(registration.challenge),
            origin: ADMIN,
          },
          anonymous: true,
        },
        setup.app
      );
      expect(completed.status).toBe(200);
      await setup.admin.close();
      writing = runtime('m4_clients', RUNTIME);
      writingB = runtime('m4_clients', RUNTIME_B, 'b');
      // The real grant checks of all three roles (no seam), on both sets of connections.
      await expect(writing.admin.assertReady()).resolves.toBeUndefined();
      await expect(writingB.admin.assertReady()).resolves.toBeUndefined();
      const signIn = await send('/api/admin/auth/passkey/options', { body: {}, anonymous: true });
      const challenge = (signIn.body.options as { challenge: string }).challenge;
      const verified = await send('/api/admin/auth/passkey/verify', {
        body: {
          challengeId: signIn.body.challengeId,
          credential: await passkey.assert(challenge, registration.user.id),
        },
        anonymous: true,
      });
      expect(verified).toMatchObject({ status: 200, body: { verified: true, userId: FIRST } });
      cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
      expect(cookie).toBeDefined();
    }, 120_000);

    it('lets the Admin role move the fence of the judged writes, one of two at a time', async () => {
      const [first, second] = await Promise.all(
        [RUNTIME, RUNTIME_B].map((url) =>
          readSettingsWriteFence(adapters[url], AWS_SIGN_IN_SETTINGS_FENCE)
        )
      );
      const write = { intentId: 'intent-1', tenantId: 'default', requestedAt: Date.now() };
      await adapters[RUNTIME].batch([...first.statementsNaming(write)]);
      await expect(adapters[RUNTIME_B].batch([...second.statements])).rejects.toThrow(
        'database_batch_rows_affected_mismatch'
      );
      expect(await second.moved()).toBe(true);
      const read = await readSettingsWriteFence(adapters[RUNTIME_B], AWS_SIGN_IN_SETTINGS_FENCE);
      expect(read.namedWrite).toEqual(write);
      // No such write exists, so the judged writes below must not find it named.
      await adapters[OWNER].execute(
        "DELETE FROM admin_coordination_state WHERE state_key LIKE 'settings_fence:%'"
      );
    }, 60_000);

    it('creates and deletes a client, each with an intent, its marker, one outcome and its alias', async () => {
      const created = await send('/api/admin/clients', { body: newClient('PG App') });
      expect(created.status).toBe(201);
      const clientId = (created.body.client as { client_id: string }).client_id;
      const createIntent = `${INTENT}client-created-${clientId}`;
      expect(await ids(INTENT)).toContain(createIntent);
      expect(await outcomeOf(createIntent)).toEqual({
        action: 'client.created',
        result: 'success',
      });
      expect(await markerStatus(clientId)).toBe('completed');
      expect(await originCount(clientId)).toBe(1);
      expect(await aliasState(clientId)).toBe('active');
      // The client list and detail serve it.
      const list = await send('/api/admin/clients?limit=100');
      expect(list.status).toBe(200);
      expect(
        (list.body.clients as Array<{ client_id: string }>).map((item) => item.client_id)
      ).toContain(clientId);
      const detail = await send(`/api/admin/clients/${clientId}`);
      expect(detail.status).toBe(200);
      expect(detail.body.client).toMatchObject({ client_id: clientId, client_name: 'PG App' });
      expect(
        (
          detail.body.client as { web_origin_registry: { origins: Array<{ origin: string }> } }
        ).web_origin_registry.origins.map((entry) => entry.origin)
      ).toEqual(['https://rp.example.test']);
      const counted = await bucketCount(clientId);
      const before = new Set(await ids(INTENT));
      const deleted = await send(`/api/admin/clients/${clientId}`, { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      expect(await clientCount(clientId)).toBe(0);
      // Cascaded by the foreign key, as the table owner: the writer holds no DELETE there beyond
      // its own replacement of origins, and none is needed.
      expect(await originCount(clientId)).toBe(0);
      expect(await aliasState(clientId)).toBe('disabled');
      expect(await bucketCount(clientId)).toBe(counted - 1);
      const [deleteIntent] = (await ids(INTENT)).filter((id) => !before.has(id));
      expect(deleteIntent).toMatch(/^admin-directory-intent-client-deleted-/u);
      expect(await outcomeOf(deleteIntent)).toEqual({
        action: 'client.deleted',
        result: 'success',
      });
      expect(await markerStatus(deleteIntent.slice(-36))).toBe('completed');
      // A missing client: 404 before any intent.
      const intents = (await ids(INTENT)).length;
      expect((await send(`/api/admin/clients/${clientId}`, { method: 'DELETE' })).status).toBe(404);
      expect(await ids(INTENT)).toHaveLength(intents);
      // Gone from the client list and detail.
      expect(
        (
          (await send('/api/admin/clients?limit=100')).body.clients as Array<{ client_id: string }>
        ).map((item) => item.client_id)
      ).not.toContain(clientId);
      expect((await send(`/api/admin/clients/${clientId}`)).status).toBe(404);
    });

    it('records a failure and a fence, and disables the pending alias, when the Core batch fails', async () => {
      const before = new Set(await ids(INTENT));
      fail.core = 'next-batch';
      try {
        const failed = await send('/api/admin/clients', { body: newClient('Never PG') });
        expect(failed.status).toBeGreaterThanOrEqual(500);
      } finally {
        expect(fail.core).toBe('off');
        fail.core = 'off';
      }
      const [intentId] = (await ids(INTENT)).filter((id) => !before.has(id));
      const clientId = intentId.slice(-36);
      expect(await clientCount(clientId)).toBe(0);
      expect(await markerStatus(clientId)).toBe('rejected');
      expect(await outcomeOf(intentId)).toEqual({
        action: 'client.created',
        result: 'failure',
      });
      expect(await aliasState(clientId)).toBe('disabled');
    });

    it('settles a create that ended after its Core commit as a success, once, its alias activated', async () => {
      const before = new Set(await ids(INTENT));
      fail.lookup = 'next-batch';
      try {
        const crashed = await send('/api/admin/clients', { body: newClient('Crashed PG') });
        expect(crashed.status).toBeGreaterThanOrEqual(500);
      } finally {
        expect(fail.lookup).toBe('off');
        fail.lookup = 'off';
      }
      const [intentId] = (await ids(INTENT)).filter((id) => !before.has(id));
      const clientId = intentId.slice(-36);
      expect(await clientCount(clientId)).toBe(1);
      expect(await markerStatus(clientId)).toBe('completed');
      expect(await outcomeOf(intentId)).toBeUndefined();
      expect(await aliasState(clientId)).toBe('pending');
      const counted = await bucketCount(clientId);
      await adminOwner.query(
        'UPDATE admin_audit_log SET created_at = created_at - 600000 WHERE id = $1',
        [intentId]
      );
      const { reconcileAdminDirectoryIntents } = (await import(MODULE)) as DirectoryModule;
      const env = writing.admin.env() as unknown as Record<string, unknown>;
      // Each reconciler on its own Admin, Core and Lookup connections.
      await Promise.all([
        reconcileAdminDirectoryIntents({ env, admin: adapters[RUNTIME], core: adapters[WRITER] }),
        reconcileAdminDirectoryIntents({
          env: envWithLookupB(env),
          admin: adapters[RUNTIME_B],
          core: adapters[WRITER_B],
        }),
      ]);
      expect(await outcomeOf(intentId)).toEqual({
        action: 'client.created',
        result: 'success',
      });
      expect(await aliasState(clientId)).toBe('active');
      // Activated by both, counted once.
      expect(await bucketCount(clientId)).toBe(counted + 1);
      expect(await ids(INTENT)).toHaveLength((await ids(OUTCOME)).length);
    });

    it('lets one of two concurrent creates of the same client ID through', async () => {
      const fixed = randomUUID();
      const original = crypto.randomUUID.bind(crypto);
      const spy = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
        const caller = (new Error().stack ?? '')
          .split('\n')
          .slice(1)
          .find((line) => !/tinyspy|vitest|clients\.postgres\.test/u.test(line));
        return caller?.includes('adminClientCreateHandler') ? fixed : original();
      });
      const counted = await bucketCount(fixed);
      let statuses: number[];
      try {
        // Each request on its own composition: its own Admin, Core and Lookup connections.
        statuses = (
          await Promise.all([
            send('/api/admin/clients', { body: newClient('Twin A') }),
            send('/api/admin/clients', { body: newClient('Twin B') }, writingB.app),
          ])
        )
          .map((response) => response.status)
          .sort();
      } finally {
        spy.mockRestore();
      }
      expect(statuses[0]).toBe(201);
      expect(statuses[1]).toBeGreaterThanOrEqual(400);
      expect(await clientCount(fixed)).toBe(1);
      expect((await ids(INTENT)).filter((id) => id.endsWith(fixed))).toEqual([
        `${INTENT}client-created-${fixed}`,
      ]);
      expect(await outcomeOf(`${INTENT}client-created-${fixed}`)).toEqual({
        action: 'client.created',
        result: 'success',
      });
      expect(await aliasState(fixed)).toBe('active');
      expect(await bucketCount(fixed)).toBe(counted + 1);
    });

    it('deletes a client once under two concurrent deletes, the other answered 404', async () => {
      const created = await send('/api/admin/clients', { body: newClient('Raced PG') });
      const clientId = (created.body.client as { client_id: string }).client_id;
      const counted = await bucketCount(clientId);
      try {
        // Each request on its own composition: its own Admin, Core and Lookup connections.
        const statuses = (
          await Promise.all([
            send(`/api/admin/clients/${clientId}`, { method: 'DELETE' }),
            send(`/api/admin/clients/${clientId}`, { method: 'DELETE' }, writingB.app),
          ])
        )
          .map((response) => response.status)
          .sort();
        expect(statuses).toEqual([200, 404]);
        expect(await clientCount(clientId)).toBe(0);
        expect(await aliasState(clientId)).toBe('disabled');
        // Disabled by both follow-ups, uncounted once.
        expect(await bucketCount(clientId)).toBe(counted - 1);
        expect(await ids(INTENT)).toHaveLength((await ids(OUTCOME)).length);
      } finally {
        await writing.admin.close();
        await writingB.admin.close();
      }
    });
  }
);
