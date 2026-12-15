// The directory writes of a fresh environment composed for them (`m3_directory`, `read_write`) on
// real PostgreSQL Admin and Core databases: the Admin runtime role with the `directory` grant
// profile and the Core writer role (`<core>_admin_writer`) with exactly its grants, as the
// bootstrap creates them. Checked here: the writer's exact rights in the real catalogue, the three
// routes end to end (intent, marker with the change, outcome), an intent that cannot be recorded
// (no Core change), a Core change that fails (a failure outcome and a fence; both failures are
// injected as one thrown `batch` on the Admin or Core adapter, with every grant intact, because a
// revoked grant would be refused by the per-request readiness check before any intent exists), a request that
// crashed after its Core commit (settled as a success by two concurrent reconcilers, once) and a
// late Core commit after the fence (refused by the marker's key). PII and Control stay SQLite
// stand-ins. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClientRepository, type DatabaseAdapter } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAuthRuntimePorts } from '../auth-runtime';
import { createAwsSamlRuntime } from '../http-runtime';
import {
  adminCoreWriterGrantStatements,
  adminRuntimeGrantStatements,
} from '../maintenance/database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminDatabaseAdapter } from './admin-database';
import {
  AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY,
  assertAwsFreshCoreWriterGrantsReady,
  createAwsFreshAdminRuntime,
} from './admin-fresh-env';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const REPO_ROOT = resolve(__dirname, '../../../..');
const migrationsOf = (family: 'admin' | 'core') =>
  new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const ADMIN = 'https://admin.example.test';
const RP_ID = 'admin.example.test';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const CLIENT = 'client-directory-pg';
const RUNTIME = 'postgresql://runtime@db/admin';
const RUNTIME_B = 'postgresql://runtime-b@db/admin';
const OWNER = 'postgresql://owner@db/admin';
const WRITER = 'postgresql://writer@db/core';
const WRITER_B = 'postgresql://writer-b@db/core';
const INTENT = 'admin-directory-intent-';
const OUTCOME = 'admin-directory-outcome-';
const MARKER = '__authrim_internal_admin_directory_write_v1__:';
const MODULE = new URL(
  '../../../ar-management/src/admin-directory-audited-mutation.ts',
  import.meta.url
).href;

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

async function migrate(url: string, family: 'admin' | 'core') {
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

(databaseUrl ? describe : describe.skip)(
  'directory writes on PostgreSQL Admin and Core databases',
  () => {
    const suffix = randomUUID().replaceAll('-', '');
    const adminName = `authrim_admin_m3_${suffix}`;
    const coreName = `authrim_core_m3_${suffix}`;
    const runtimeRole = `authrim_admin_m3_rt_${suffix}`;
    const writerRole = `${coreName}_admin_writer`;
    const password = randomUUID().replaceAll('-', '');
    let master: Pool;
    let adminOwner: Pool;
    let coreOwner: Pool;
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
      for (const name of [adminName, coreName]) {
        await master.query(`CREATE DATABASE "${name}"`);
        created.push(name);
      }
      await migrate(urlOf(adminName), 'admin');
      await migrate(urlOf(coreName), 'core');
      adminOwner = new Pool({ connectionString: urlOf(adminName), max: 1 });
      coreOwner = new Pool({ connectionString: urlOf(coreName), max: 1 });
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
      await master.query(`CREATE ROLE "${runtimeRole}" LOGIN PASSWORD '${password}'`);
      rolesCreated.push(runtimeRole);
      await master.query(`GRANT CONNECT ON DATABASE "${adminName}" TO "${runtimeRole}"`);
      for (const sql of adminRuntimeGrantStatements(runtimeRole, 'directory'))
        await adminOwner.query(sql);
      await master.query(`CREATE ROLE "${writerRole}" LOGIN PASSWORD '${password}'`);
      rolesCreated.push(writerRole);
      await master.query(`GRANT CONNECT ON DATABASE "${coreName}" TO "${writerRole}"`);
      for (const sql of adminCoreWriterGrantStatements(writerRole, 'directory'))
        await coreOwner.query(sql);
      adapters[OWNER] = createAwsAdminDatabaseAdapter(urlOf(adminName));
      adapters[RUNTIME] = createAwsAdminDatabaseAdapter(urlOf(adminName, runtimeRole));
      adapters[RUNTIME_B] = createAwsAdminDatabaseAdapter(urlOf(adminName, runtimeRole));
      adapters[WRITER] = createAwsAdminDatabaseAdapter(urlOf(coreName, writerRole));
      adapters[WRITER_B] = createAwsAdminDatabaseAdapter(urlOf(coreName, writerRole));
      adapters['postgresql://reader@db/pii'] = migratedSqlite('pii');
      adapters['postgresql://runtime@db/control'] = migratedSqlite('control');
    }, 120_000);

    afterAll(async () => {
      await Promise.allSettled(Object.values(adapters).map((adapter) => adapter.close()));
      await adminOwner?.end();
      await coreOwner?.end();
      await statePool?.end();
      if (master) {
        for (const name of created) await dropTestDatabase(master, name, { ifExists: true });
        for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
        await master.end();
      }
    });

    function runtime(profile: 'm0_setup' | 'm3_directory', adminUrl: string) {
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
        adminCoreWriterDatabaseUrl: WRITER,
        controlDatabaseUrl: 'postgresql://runtime@db/control',
        loggingCursorHmacSecret: 'C'.repeat(43),
        ...(profile === 'm3_directory' ? { adminAuditLogStore: store } : {}),
        assertStateReady: async () => undefined,
        // The setup composition reads Core through the reader, which this test does not create:
        // the writer's connection stands in for it there (setup reads nothing of Core).
        createDatabase: (url: string) => {
          const adapter = adapters[url === 'postgresql://reader@db/core' ? WRITER : url];
          if (!adapter) throw new Error('unexpected database');
          const side =
            adapter === adapters[RUNTIME]
              ? 'admin'
              : adapter === adapters[WRITER]
                ? 'core'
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

    /**
     * Makes the next matching `batch` of the Admin or Core connection throw once (before it reaches
     * the database, so nothing of it is written); every other call passes through unchanged. The
     * Admin match is a batch writing the audit log (the intent's, the first one of a write: the
     * reconciliation before it writes none while no intent is stale); the Core match is the
     * change's own batch (it updates `tenants`). Readiness checks and the settling after a failure
     * use `query`/`execute`, never `batch`.
     */
    const fail: { admin: 'off' | 'next-batch'; core: 'off' | 'next-batch' } = {
      admin: 'off',
      core: 'off',
    };
    const failingBatch = {
      admin: /admin_audit_log|log_iceberg_records/u,
      core: /UPDATE tenants/u,
    };

    let cookie: string | undefined;
    let writing: ReturnType<typeof runtime>;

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

    const ids = async (prefix: string) =>
      (
        await adminOwner.query<{ id: string }>(
          "SELECT id FROM admin_audit_log WHERE event_kind = 'receipt' AND id >= $1 AND id < $2 ORDER BY id",
          [prefix, `${prefix.slice(0, -1)}.`]
        )
      ).rows.map((row) => row.id);
    const markers = async () =>
      (
        await coreOwner.query<{ id: string; status: string }>(
          "SELECT id, status FROM idempotency_records WHERE scope = 'custom' AND id >= $1 AND id < $2 ORDER BY id",
          [MARKER, `${MARKER.slice(0, -1)};`]
        )
      ).rows;
    const tenant = async () =>
      (
        await coreOwner.query<{ name: string; description: string | null }>(
          "SELECT name, description FROM tenants WHERE id = 'default'"
        )
      ).rows[0];
    const newestIntent = async (code: string) =>
      (
        await adminOwner.query<{ id: string }>(
          "SELECT id FROM admin_audit_log WHERE event_kind = 'receipt' AND id >= $1 AND id < $2 ORDER BY created_at DESC, id DESC LIMIT 1",
          [`${INTENT}${code}-`, `${INTENT}${code}.`]
        )
      ).rows[0]?.id ?? '';
    /** As a request that ended between its Core commit and its outcome would leave it. */
    async function forgetOutcome(intentId: string) {
      const outcomeId = `${OUTCOME}${intentId.slice(INTENT.length)}`;
      const records = await adminOwner.query<{ id: string }>(
        'SELECT id FROM log_iceberg_records WHERE event_id = $1',
        [outcomeId]
      );
      for (const { id } of records.rows) {
        await adminOwner.query('DELETE FROM log_iceberg_records WHERE event_id = $1', [id]);
        await adminOwner.query('DELETE FROM log_iceberg_records WHERE id = $1', [id]);
      }
      await adminOwner.query('DELETE FROM admin_audit_log WHERE id = $1', [outcomeId]);
      await adminOwner.query(
        'UPDATE admin_audit_log SET created_at = created_at - 600000 WHERE id = $1',
        [intentId]
      );
      return outcomeId;
    }

    it('gives the Core writer exactly its rights, in the real catalogue', async () => {
      await expect(assertAwsFreshCoreWriterGrantsReady(adapters[WRITER])).resolves.toBeUndefined();
      const asWriter = new Client({ connectionString: urlOf(coreName, writerRole) });
      await asWriter.connect();
      const refused = /permission denied/u;
      try {
        await asWriter.query(
          "UPDATE tenants SET name = name, description = description WHERE id = 'default'"
        );
        await asWriter.query(
          "UPDATE oauth_clients SET client_name = client_name WHERE client_id = 'none'"
        );
        await asWriter.query(
          "UPDATE idempotency_records SET expires_at = expires_at WHERE id = 'none'"
        );
        await asWriter.query("DELETE FROM web_origin_registry WHERE tenant_id = 'none'");
        for (const sql of [
          "INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at) VALUES ('t', 't', 't', 't', 1, 1)",
          "DELETE FROM tenants WHERE id = 'none'",
          "UPDATE tenants SET settings_json = settings_json WHERE id = 'none'",
          "UPDATE tenants SET lifecycle_state = lifecycle_state WHERE id = 'none'",
          "DELETE FROM oauth_clients WHERE client_id = 'none'",
          "UPDATE oauth_clients SET tenant_id = tenant_id WHERE client_id = 'none'",
          "UPDATE oauth_clients SET client_id = client_id WHERE client_id = 'none'",
          "UPDATE oauth_clients SET created_at = created_at WHERE client_id = 'none'",
          "UPDATE idempotency_records SET tenant_id = tenant_id WHERE id = 'none'",
          "UPDATE web_origin_registry SET tenant_id = tenant_id WHERE tenant_id = 'none'",
          "UPDATE passkeys SET counter = counter WHERE id = 'none'",
          "DELETE FROM passkeys WHERE id = 'none'",
          'TRUNCATE idempotency_records',
          'CREATE TABLE writer_probe (id text)',
        ])
          await expect(asWriter.query(sql), sql).rejects.toThrow(refused);
      } finally {
        await asWriter.end();
      }
      // At any other profile the role keeps no table right; the readiness check refuses it.
      for (const sql of adminCoreWriterGrantStatements(writerRole, 'administration'))
        await coreOwner.query(sql);
      try {
        await expect(assertAwsFreshCoreWriterGrantsReady(adapters[WRITER])).rejects.toThrow(
          AWS_FRESH_ADMIN_CORE_WRITER_GRANTS_NOT_READY
        );
      } finally {
        for (const sql of adminCoreWriterGrantStatements(writerRole, 'directory'))
          await coreOwner.query(sql);
      }
      await expect(assertAwsFreshCoreWriterGrantsReady(adapters[WRITER])).resolves.toBeUndefined();
    });

    it('signs in the first administrator on the m3_directory composition, ready', async () => {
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
      writing = runtime('m3_directory', RUNTIME);
      // The real grant checks of both roles (no seam).
      await expect(writing.admin.assertReady()).resolves.toBeUndefined();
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
      // The owner's connection is closed again at once: one left open would be terminated by the
      // forced drop of the database at the end, as an unhandled error.
      const seeding = createAwsAdminDatabaseAdapter(urlOf(coreName));
      try {
        await new ClientRepository(seeding, 'default').create({
          client_id: CLIENT,
          client_secret: 'initial-secret-value-0123456789',
          client_name: 'Directory App',
          redirect_uris: ['https://rp.example.test/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'client_secret_basic',
        } as never);
      } finally {
        await seeding.close();
      }
      // Disabled: the secret rotation is then L1, which this fresh sign-in satisfies.
      await coreOwner.query('UPDATE oauth_clients SET enabled = 0 WHERE client_id = $1', [CLIENT]);
    }, 120_000);

    it('performs the three writes, each with an intent, its marker and one outcome', async () => {
      expect(
        (await send('/api/admin/tenants/default', { method: 'PATCH', body: { name: 'Renamed' } }))
          .status
      ).toBe(200);
      expect((await tenant())?.name).toBe('Renamed');
      expect(
        (
          await send(`/api/admin/clients/${CLIENT}`, {
            method: 'PUT',
            body: { client_name: 'Directory App 2' },
          })
        ).status
      ).toBe(200);
      const rotated = await send(`/api/admin/clients/${CLIENT}/regenerate-secret`, { body: {} });
      expect(rotated.status).toBe(200);
      expect(typeof rotated.body.client_secret).toBe('string');
      const intents = await ids(INTENT);
      expect(intents).toHaveLength(3);
      expect((await ids(OUTCOME)).map((id) => id.slice(OUTCOME.length)).sort()).toEqual(
        intents.map((id) => id.slice(INTENT.length)).sort()
      );
      expect((await markers()).map((row) => row.status)).toEqual([
        'completed',
        'completed',
        'completed',
      ]);
    });

    it('changes nothing in Core when the intent cannot be recorded', async () => {
      const before = await markers();
      const intents = (await ids(INTENT)).length;
      fail.admin = 'next-batch';
      try {
        const refused = await send('/api/admin/tenants/default', {
          method: 'PATCH',
          body: { name: 'Not recorded' },
        });
        expect(refused.status).toBeGreaterThanOrEqual(500);
      } finally {
        // Consumed by the intent's batch; a request that never reached it must not leak the switch.
        expect(fail.admin).toBe('off');
        fail.admin = 'off';
      }
      expect((await tenant())?.name).toBe('Renamed');
      expect(await ids(INTENT)).toHaveLength(intents);
      expect(await markers()).toEqual(before);
    });

    it('records a failure outcome and a fence when the Core change fails', async () => {
      const before = await markers();
      fail.core = 'next-batch';
      try {
        const failed = await send('/api/admin/tenants/default', {
          method: 'PATCH',
          body: { name: 'Never' },
        });
        expect(failed.status).toBeGreaterThanOrEqual(500);
      } finally {
        expect(fail.core).toBe('off');
        fail.core = 'off';
      }
      expect((await tenant())?.name).toBe('Renamed');
      const now = await markers();
      expect(now).toHaveLength(before.length + 1);
      expect(now.filter((row) => row.status === 'rejected')).toHaveLength(1);
      expect(await ids(INTENT)).toHaveLength((await ids(OUTCOME)).length);
      const list = await send('/api/admin/admin-audit-log');
      const items = list.body.items as Array<Record<string, unknown>>;
      expect(
        items.filter((item) => item.action === 'tenant.updated' && item.result === 'failure')
      ).toHaveLength(1);
    });

    it('settles a request that crashed after its Core commit as a success, once, under two reconcilers', async () => {
      expect(
        (
          await send('/api/admin/tenants/default', {
            method: 'PATCH',
            body: { description: 'Crashed after commit' },
          })
        ).status
      ).toBe(200);
      const intentId = await newestIntent('tenant-updated');
      const outcomeId = await forgetOutcome(intentId);
      const { reconcileAdminDirectoryIntents } = (await import(MODULE)) as DirectoryModule;
      const env = writing.admin.env();
      await Promise.all([
        reconcileAdminDirectoryIntents({ env, admin: adapters[RUNTIME], core: adapters[WRITER] }),
        reconcileAdminDirectoryIntents({
          env,
          admin: adapters[RUNTIME_B],
          core: adapters[WRITER_B],
        }),
      ]);
      expect(await ids(OUTCOME)).toContain(outcomeId);
      expect(await ids(INTENT)).toHaveLength((await ids(OUTCOME)).length);
      const list = await send('/api/admin/admin-audit-log');
      const items = list.body.items as Array<Record<string, unknown>>;
      expect(items.find((item) => item.id === outcomeId)).toMatchObject({
        action: 'tenant.updated',
        result: 'success',
      });
    });

    it('refuses a late Core commit once its intent was fenced', async () => {
      const { settleAdminDirectoryIntent } = (await import(MODULE)) as DirectoryModule;
      const uuid = randomUUID();
      expect(
        await settleAdminDirectoryIntent(adapters[WRITER], { tenantId: 'default', uuid })
      ).toEqual({ applied: false });
      const now = Math.floor(Date.now() / 1000);
      await expect(
        adapters[WRITER].batch([
          {
            sql: "UPDATE tenants SET description = ?, updated_at = ? WHERE id = 'default'",
            params: ['Late', now],
          },
          {
            sql: `INSERT INTO idempotency_records (id, tenant_id, scope, actor_id, method, path, resource_id,
              idempotency_key, body_hash, status, response_status, response_body, created_at, updated_at, expires_at)
              SELECT CAST(? AS TEXT), 'default', 'custom', 'admin', 'INTERNAL_ADMIN_DIRECTORY_WRITE',
                'internal/admin-directory-write', 'default', CAST(? AS TEXT), 'h', 'completed', 200, '{}',
                CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT)
              FROM tenants WHERE id = 'default' AND updated_at = ?`,
            params: [`${MARKER}${uuid}`, `admin-directory-write:${uuid}`, now, now, now, now],
          },
        ])
      ).rejects.toThrow();
      expect((await tenant())?.description).toBe('Crashed after commit');
      await writing.admin.close();
    });
  }
);
