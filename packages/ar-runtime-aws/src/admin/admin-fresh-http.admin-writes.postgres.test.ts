// The administrator-management writes of a fresh environment composed for them (`m2_admin`,
// `read_write`), on a real PostgreSQL Admin database reached through the restricted runtime role
// with the `administration` grant profile, as the bootstrap creates it. Every write goes through
// the AWS admin ingress and ar-management's handlers; each success is checked three ways (the
// handler's answer, the rows read through the owner connection, exactly one new admin audit record
// with its action) and each refusal leaves the rows and the audit store as they were. The step-up
// chain (re-authentication, a WebAuthn second factor, receipts) runs with software passkeys. Core,
// PII and Control stay SQLite stand-ins. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey, type SoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAuthRuntimePorts } from '../auth-runtime';
import { createAwsSamlRuntime } from '../http-runtime';
import { adminRuntimeGrantStatements } from '../maintenance/database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { AwsAdminApiConfig } from './admin-api-config';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminDatabaseAdapter } from './admin-database';
import {
  AWS_FRESH_ADMIN_GRANTS_NOT_READY,
  assertAwsFreshAdminGrantsReady,
  createAwsFreshAdminRuntime,
} from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');
const adminMigrations = new URL('../../../../migrations/admin/postgresql/', import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const ADMIN = 'https://admin.example.test';
const RP_ID = 'admin.example.test';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const SECOND = 'second-admin';
const THIRD = 'third-admin';
/** The viewer address the ingress hands on: what the IP allowlist judges the caller by. */
const CALLER_IP = '198.51.100.10';
const CALLER_RANGE = '198.51.100.0/24';
const OTHER_RANGE = '203.0.113.0/24';
const RUNTIME = 'postgresql://runtime@db/admin';
const SETTINGS_ONLY = 'postgresql://settings@db/admin';
const OWNER = 'postgresql://owner@db/admin';
/** Two more runtime-role adapters, each with a pool of its own: the two sides of a race. */
const RACE_A = 'postgresql://race-a@db/admin';
const RACE_B = 'postgresql://race-b@db/admin';
const RACES = new Set([RACE_A, RACE_B]);
const ROUNDS = 10;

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

type Reply = { status: number; body: Record<string, unknown>; cookie: string | null };

(databaseUrl ? describe : describe.skip)(
  'administrator writes on a PostgreSQL Admin database',
  () => {
    const suffix = randomUUID().replaceAll('-', '');
    const databaseName = `authrim_admin_m2_${suffix}`;
    const role = `authrim_admin_m2_rt_${suffix}`;
    const settingsRole = `authrim_admin_m2_st_${suffix}`;
    const password = randomUUID().replaceAll('-', '');
    let master: Pool;
    let owner: Pool;
    let databaseCreated = false;
    const rolesCreated: string[] = [];
    const adapters: Record<string, DatabaseAdapter & { close(): Promise<void> }> = {};
    const store = generateAwsAdminAuditLogStore();
    // The real PostgreSQL state stores (challenges, receipts, sessions' transient state), in their own
    // schema of the test database, composed into the auth ports as startup composes them.
    let statePool: Pool;
    let stores: ReturnType<typeof createAwsStateStores>;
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
    /**
     * Runs once, right before the next transaction the runtime role's adapter opens: a change made
     * here through the owner lands between a handler's pre-checks and its guarded write, as a
     * concurrent request's would.
     */
    let beforeNextTransaction: (() => Promise<void>) | undefined;
    /**
     * While set, a transaction on a race adapter first waits here: both requests of a race have
     * passed every pre-check before either opens its transaction, so the database decides.
     */
    let raceGate: (() => Promise<void>) | undefined;
    /** Holds the transactions until `parties` have arrived (or a time-out, which the test fails). */
    function gate(parties: number) {
      let arrived = 0;
      let open!: () => void;
      const opened = new Promise<void>((done) => (open = done));
      const state = { timedOut: false };
      const timer = setTimeout(() => {
        state.timedOut = true;
        open();
      }, 10_000);
      raceGate = async () => {
        arrived += 1;
        if (arrived === parties) {
          clearTimeout(timer);
          open();
        }
        await opened;
      };
      return {
        state,
        close: () => {
          clearTimeout(timer);
          raceGate = undefined;
        },
      };
    }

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
      owner = new Pool({ connectionString: ownerUrl, max: 1 });
      await owner.query('CREATE SCHEMA aws_state');
      statePool = new Pool({
        connectionString: ownerUrl,
        max: 2,
        options: '-c search_path=aws_state',
      });
      for (const file of ['schema.sql', 'account-auth-schema.sql'])
        await statePool.query(
          await readFile(new URL(`../storage/${file}`, import.meta.url), 'utf8')
        );
      stores = createAwsStateStores({ backend: 'postgresql', db: statePool });
      for (const [name, profile] of [
        [role, 'administration'],
        [settingsRole, 'settings'],
      ] as const) {
        await master.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}'`);
        rolesCreated.push(name);
        await master.query(`GRANT CONNECT ON DATABASE "${databaseName}" TO "${name}"`);
        for (const sql of adminRuntimeGrantStatements(name, profile)) await owner.query(sql);
      }
      const as = (name: string) => {
        const runtimeUrl = new URL(ownerUrl);
        runtimeUrl.username = name;
        runtimeUrl.password = password;
        return runtimeUrl.toString();
      };
      adapters[OWNER] = createAwsAdminDatabaseAdapter(ownerUrl);
      adapters[RUNTIME] = createAwsAdminDatabaseAdapter(as(role));
      adapters[SETTINGS_ONLY] = createAwsAdminDatabaseAdapter(as(settingsRole));
      adapters[RACE_A] = createAwsAdminDatabaseAdapter(as(role));
      adapters[RACE_B] = createAwsAdminDatabaseAdapter(as(role));
      adapters['postgresql://reader@db/core'] = migratedSqlite('core');
      adapters['postgresql://reader@db/pii'] = migratedSqlite('pii');
      adapters['postgresql://runtime@db/control'] = migratedSqlite('control');
    });

    afterAll(async () => {
      await Promise.allSettled(Object.values(adapters).map((adapter) => adapter.close()));
      await owner?.end();
      await statePool?.end();
      if (master) {
        if (databaseCreated) {
          for (let attempt = 0; attempt < 50; attempt += 1) {
            const { rows } = await master.query<{ n: string }>(
              'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1',
              [databaseName]
            );
            if (Number(rows[0]?.n ?? 0) === 0) break;
            await new Promise((done) => setTimeout(done, 100));
          }
          await master.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        }
        for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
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
        state: stores.state,
        rateLimit: { check: allow },
        auth: createAuthRuntimePorts({
          state: stores.state,
          accountAuthentication: stores.accountAuthentication,
          authorizationCodes: stores.authorizationCodes,
          rateLimit: { check: allow },
          replayGuard: stores.replayGuard,
        }),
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
          return new Proxy(adapter, {
            get: (target, key) => {
              if (key === 'close') return async () => undefined;
              if (key === 'transaction' && url === RUNTIME)
                return async (fn: never) => {
                  const hook = beforeNextTransaction;
                  beforeNextTransaction = undefined;
                  if (hook) await hook();
                  return target.transaction(fn);
                };
              if (key === 'transaction' && RACES.has(url))
                return async (fn: never) => {
                  if (raceGate) await raceGate();
                  return target.transaction(fn);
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

    type App = ReturnType<typeof runtime>['app'];
    type SendInit = {
      method?: string;
      body?: unknown;
      tenant?: string;
      receipt?: string;
      /** Sends without the signed-in session. */
      anonymous?: boolean;
      /** Another administrator's session in place of the first's. */
      cookie?: string;
    };

    let cookie: string | undefined;
    let writing: ReturnType<typeof runtime>;

    async function send(path: string, init: SendInit = {}, app: App = writing.app): Promise<Reply> {
      const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
      const headers: Record<string, string> = {
        accept: 'application/json',
        'x-authrim-origin-verify': VERIFY,
        'cloudfront-viewer-address': `${CALLER_IP}:46532`,
      };
      if (method !== 'GET') headers.origin = ADMIN;
      if (init.body !== undefined) headers['content-type'] = 'application/json';
      const session = init.cookie ?? cookie;
      if (session && !init.anonymous) headers.cookie = session;
      // The Admin API acts on a named tenant: the console always sends one.
      if (!init.anonymous) headers['x-tenant-id'] = init.tenant ?? 'default';
      if (init.receipt) headers['authrim-step-up-receipt'] = init.receipt;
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

    const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      (await owner.query<T>(sql, params)).rows;
    const count = async (sql: string, params: unknown[] = []) =>
      Number((await rows<{ n: string }>(sql, params))[0]?.n);
    /** Audit records, their encrypted rows and their receipts: always moving together. */
    const auditCounts = async () => [
      await count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record'"),
      await count(
        "SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='event_receipt'"
      ),
      await count("SELECT COUNT(*) AS n FROM admin_audit_log WHERE event_kind='receipt'"),
    ];

    /** Runs `act`, then checks exactly `actions` were recorded (newest first may tie in order). */
    async function audited<T>(actions: string[], act: () => Promise<T>): Promise<T> {
      const before = await auditCounts();
      const result = await act();
      expect(await auditCounts()).toEqual(before.map((n) => n + actions.length));
      const list = await send(`/api/admin/admin-audit-log?limit=${actions.length}`, {
        tenant: 'default',
      });
      expect(list.status).toBe(200);
      const items = list.body.items as { action: string; admin_user_id: string }[];
      expect(items.map((item) => item.action).sort()).toEqual([...actions].sort());
      for (const item of items) expect(item.admin_user_id).toBe(FIRST);
      return result;
    }

    /** Runs `act`, then checks no audit record was added. */
    async function unaudited<T>(act: () => Promise<T>): Promise<T> {
      const before = await auditCounts();
      const result = await act();
      expect(await auditCounts()).toEqual(before);
      return result;
    }

    /**
     * An L2 operation: refused for want of a receipt (nothing written), a receipt issued against
     * the `step_up_id` the refusal names (its own audit record), then the operation with it.
     */
    async function withReceipt(path: string, init: SendInit): Promise<Reply> {
      const refused = await unaudited(() => send(path, init));
      expect(refused).toMatchObject({ status: 403, body: { error: 'step_up_required' } });
      const issued = await send('/api/admin/me/step-up/receipts', {
        body: { step_up_id: refused.body.step_up_id },
      });
      expect(issued.status).toBe(200);
      expect(typeof issued.body.step_up_receipt).toBe('string');
      return send(path, { ...init, receipt: issued.body.step_up_receipt as string });
    }

    async function receiptFor(path: string, init: SendInit): Promise<string> {
      const refused = await unaudited(() => send(path, init));
      expect(refused).toMatchObject({ status: 403, body: { error: 'step_up_required' } });
      const issued = await audited(['admin.step_up.receipt_issued'], () =>
        send('/api/admin/me/step-up/receipts', { body: { step_up_id: refused.body.step_up_id } })
      );
      expect(issued.status).toBe(200);
      return issued.body.step_up_receipt as string;
    }

    let passkey: SoftwarePasskey;
    let userHandle: string;

    async function insertAdmin(id: string, email: string) {
      const now = Date.now();
      await owner.query(
        `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
       VALUES ($1, 'default', $2, $3, 1, 'active', $4, $4)`,
        [id, email, id, now]
      );
    }

    const userRow = async (id: string) =>
      (
        await rows<{
          name: string;
          status: string;
          is_active: string;
          failed_login_count: string | null;
          locked_until: string | null;
        }>(
          'SELECT name, status, is_active, failed_login_count, locked_until FROM admin_users WHERE id = $1',
          [id]
        )
      )[0];
    const assignments = async (adminUserId: string) =>
      rows<{ id: string; admin_role_id: string; scope_type: string }>(
        'SELECT id, admin_role_id, scope_type FROM admin_role_assignments WHERE admin_user_id = $1 ORDER BY id',
        [adminUserId]
      );

    it('signs in the first administrator on the m2_admin composition', async () => {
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
      const setup = runtime({ profile: 'm0_setup', mode: 'read_only' }, OWNER);
      passkey = await createSoftwarePasskey(ADMIN);
      const options = await send(
        '/api/admin/setup-token/passkey/options',
        { body: { token: TOKEN, rp_id: RP_ID }, anonymous: true },
        setup.app
      );
      const registration = options.body.options as { challenge: string; user: { id: string } };
      userHandle = registration.user.id;
      expect(
        (
          await send(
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
          )
        ).status
      ).toBe(200);
      await setup.admin.close();
      writing = runtime({ profile: 'm2_admin', mode: 'read_write' }, RUNTIME);
      const signIn = await send('/api/admin/auth/passkey/options', { body: {}, anonymous: true });
      const challenge = (signIn.body.options as { challenge: string }).challenge;
      const verified = await send('/api/admin/auth/passkey/verify', {
        body: {
          challengeId: signIn.body.challengeId,
          credential: await passkey.assert(challenge, userHandle),
        },
        anonymous: true,
      });
      expect(verified).toMatchObject({ status: 200, body: { verified: true, userId: FIRST } });
      cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
      expect(cookie).toBeDefined();
      expect(await auditCounts()).toEqual([0, 0, 0]);
    }, 60_000);

    it('is ready with exactly the administration grants, and not over the settings grants', async () => {
      await expect(writing.admin.assertReady()).resolves.toBeUndefined();
      await expect(
        assertAwsFreshAdminGrantsReady(adapters[RUNTIME], 'administration')
      ).resolves.toBeUndefined();
      await expect(
        assertAwsFreshAdminGrantsReady(adapters[SETTINGS_ONLY], 'settings')
      ).resolves.toBeUndefined();
      const short = runtime({ profile: 'm2_admin', mode: 'read_write' }, SETTINGS_ONLY);
      try {
        await expect(short.admin.assertReady()).rejects.toThrow(AWS_FRESH_ADMIN_GRANTS_NOT_READY);
      } finally {
        await short.admin.close();
      }
    });

    it('manages the IP allowlist, refusing a change that would lock the caller out', async () => {
      const entries = async () =>
        rows<{ id: string; ip_range: string; description: string | null; enabled: string }>(
          'SELECT id, ip_range, description, enabled FROM admin_ip_allowlist ORDER BY ip_range'
        );
      // The first limit, leaving the caller outside it: refused, nothing written.
      const lockout = await unaudited(() =>
        send('/api/admin/ip-allowlist', { body: { ip_range: OTHER_RANGE } })
      );
      expect(lockout).toMatchObject({
        status: 409,
        body: { error: 'would_lock_out', current_ip: CALLER_IP },
      });
      expect(await entries()).toEqual([]);

      const own = await audited(['ip_allowlist.create'], () =>
        send('/api/admin/ip-allowlist', { body: { ip_range: CALLER_RANGE, description: 'office' } })
      );
      expect(own).toMatchObject({ status: 201, body: { ip_range: CALLER_RANGE } });
      const other = await audited(['ip_allowlist.create'], () =>
        send('/api/admin/ip-allowlist', { body: { ip_range: OTHER_RANGE } })
      );
      expect(other.status).toBe(201);
      const otherId = other.body.id as string;
      const ownId = own.body.id as string;
      expect(await entries()).toEqual([
        { id: ownId, ip_range: CALLER_RANGE, description: 'office', enabled: '1' },
        { id: otherId, ip_range: OTHER_RANGE, description: null, enabled: '1' },
      ]);

      const patched = await audited(['ip_allowlist.update'], () =>
        send(`/api/admin/ip-allowlist/${otherId}`, {
          method: 'PATCH',
          body: { description: 'vpn' },
        })
      );
      expect(patched).toMatchObject({ status: 200, body: { description: 'vpn' } });
      expect((await entries())[1]?.description).toBe('vpn');

      const disabled = await audited(['ip_allowlist.disable'], () =>
        send(`/api/admin/ip-allowlist/${otherId}/disable`, { body: {} })
      );
      expect(disabled).toMatchObject({ status: 200, body: { success: true } });
      expect((await entries())[1]?.enabled).toBe('0');
      const enabled = await audited(['ip_allowlist.enable'], () =>
        send(`/api/admin/ip-allowlist/${otherId}/enable`, { body: {} })
      );
      expect(enabled).toMatchObject({ status: 200, body: { success: true } });
      expect((await entries())[1]?.enabled).toBe('1');

      // Disabling the caller's own range while the other stays on: refused, nothing written.
      const before = await entries();
      const refused = await unaudited(() =>
        send(`/api/admin/ip-allowlist/${ownId}/disable`, { body: {} })
      );
      expect(refused).toMatchObject({ status: 409, body: { error: 'would_lock_out' } });
      expect(await entries()).toEqual(before);

      for (const id of [otherId, ownId]) {
        const deleted = await audited(['ip_allowlist.delete'], () =>
          send(`/api/admin/ip-allowlist/${id}`, { method: 'DELETE' })
        );
        expect(deleted).toMatchObject({ status: 200, body: { success: true } });
      }
      expect(await entries()).toEqual([]);
    }, 60_000);

    let parentRoleId: string;
    let childRoleId: string;

    it('creates, edits and deletes custom roles, comparing a NULL and a set parent', async () => {
      const roleRow = async (id: string) =>
        (
          await rows<{
            display_name: string | null;
            description: string | null;
            permissions_json: string;
            hierarchy_level: string;
            inherits_from: string | null;
          }>(
            'SELECT display_name, description, permissions_json, hierarchy_level, inherits_from FROM admin_roles WHERE id = $1',
            [id]
          )
        )[0];
      const parent = await audited(['admin_role.create'], () =>
        send('/api/admin/admin-roles', {
          body: {
            name: 'custom_auditor',
            display_name: 'Auditor',
            permissions: ['admin:audit:read', 'admin:users:read'],
            hierarchy_level: 10,
          },
        })
      );
      expect(parent).toMatchObject({ status: 201, body: { name: 'custom_auditor' } });
      parentRoleId = parent.body.id as string;
      const child = await audited(['admin_role.create'], () =>
        send('/api/admin/admin-roles', {
          body: {
            name: 'custom_child',
            permissions: ['admin:users:read'],
            hierarchy_level: 5,
            inherits_from: parentRoleId,
          },
        })
      );
      expect(child.status).toBe(201);
      childRoleId = child.body.id as string;
      expect(await roleRow(childRoleId)).toMatchObject({ inherits_from: parentRoleId });
      // The role list is read through the ingress on m2_admin, the new roles with the system ones.
      const listed = await unaudited(() => send('/api/admin/admin-roles'));
      expect(listed.status).toBe(200);
      const listedIds = (listed.body.items as { id: string }[]).map((item) => item.id);
      expect(listedIds).toEqual(
        expect.arrayContaining([parentRoleId, childRoleId, 'role_ar_super_admin'])
      );
      expect(listed.body.total).toBe(listedIds.length);

      // Text only: no condition on what the role grants.
      const renamed = await audited(['admin_role.update'], () =>
        send(`/api/admin/admin-roles/${parentRoleId}`, {
          method: 'PATCH',
          body: { display_name: 'Auditor 2', description: 'reads the audit log' },
        })
      );
      expect(renamed.status).toBe(200);
      expect(await roleRow(parentRoleId)).toMatchObject({
        display_name: 'Auditor 2',
        description: 'reads the audit log',
      });

      // Fewer permissions and a lower level (no step-up), held to the row as read: from a NULL parent.
      const narrowed = await audited(['admin_role.update'], () =>
        send(`/api/admin/admin-roles/${parentRoleId}`, {
          method: 'PATCH',
          body: { permissions: ['admin:audit:read'], hierarchy_level: 8 },
        })
      );
      expect(narrowed.status).toBe(200);
      expect(await roleRow(parentRoleId)).toMatchObject({
        permissions_json: JSON.stringify(['admin:audit:read']),
        hierarchy_level: '8',
        inherits_from: null,
      });
      // And from a set parent (the `inherits_from = ?` side of the comparison).
      const narrowedChild = await audited(['admin_role.update'], () =>
        send(`/api/admin/admin-roles/${childRoleId}`, {
          method: 'PATCH',
          body: { permissions: [], hierarchy_level: 4 },
        })
      );
      expect(narrowedChild.status).toBe(200);
      expect(await roleRow(childRoleId)).toMatchObject({
        permissions_json: '[]',
        hierarchy_level: '4',
        inherits_from: parentRoleId,
      });
    }, 60_000);

    it('manages a second administrator: edit, suspend, activate, unlock, deactivate', async () => {
      await insertAdmin(SECOND, 'second@example.test');
      await insertAdmin(THIRD, 'third@example.test');
      const named = await audited(['admin_user.update'], () =>
        send(`/api/admin/admins/${SECOND}`, { method: 'PATCH', body: { name: 'Second' } })
      );
      expect(named).toMatchObject({ status: 200, body: { name: 'Second' } });
      expect((await userRow(SECOND))?.name).toBe('Second');

      const suspended = await audited(['admin_user.suspend'], () =>
        send(`/api/admin/admins/${SECOND}/suspend`, { body: {} })
      );
      expect(suspended).toMatchObject({ status: 200, body: { success: true } });
      expect((await userRow(SECOND))?.status).toBe('suspended');
      const activated = await audited(['admin_user.activate'], () =>
        send(`/api/admin/admins/${SECOND}/activate`, { body: {} })
      );
      expect(activated).toMatchObject({ status: 200, body: { success: true } });
      expect((await userRow(SECOND))?.status).toBe('active');

      await owner.query(
        "UPDATE admin_users SET status = 'locked', failed_login_count = 5, locked_until = $2 WHERE id = $1",
        [SECOND, Date.now() + 3_600_000]
      );
      const unlocked = await audited(['admin_user.unlock'], () =>
        send(`/api/admin/admins/${SECOND}/unlock`, { body: {} })
      );
      expect(unlocked).toMatchObject({ status: 200, body: { success: true } });
      expect(await userRow(SECOND)).toMatchObject({
        status: 'active',
        failed_login_count: '0',
        locked_until: null,
      });
      // Unlocking an account that is not locked answers the same, but matches no row: no record.
      const unchanged = await userRow(SECOND);
      const again = await unaudited(() => send(`/api/admin/admins/${SECOND}/unlock`, { body: {} }));
      expect(again).toEqual({ ...unlocked, cookie: again.cookie });
      expect(await userRow(SECOND)).toEqual(unchanged);

      const deleted = await audited(['admin_user.delete'], () =>
        send(`/api/admin/admins/${THIRD}`, { method: 'DELETE' })
      );
      expect(deleted).toMatchObject({ status: 200, body: { success: true } });
      expect((await userRow(THIRD))?.is_active).toBe('0');
    }, 60_000);

    it('keeps the last platform administrator, by the pre-checks and by the guarded writes', async () => {
      const first = await userRow(FIRST);
      const firstAssignments = await assignments(FIRST);
      // Oneself: suspend and deactivate are refused before anything else.
      expect(
        await unaudited(() => send(`/api/admin/admins/${FIRST}/suspend`, { body: {} }))
      ).toMatchObject({ status: 403 });
      expect(
        await unaudited(() => send(`/api/admin/admins/${FIRST}`, { method: 'DELETE' }))
      ).toMatchObject({ status: 403 });
      // Suspending oneself through the edit route meets the last-platform-admin check.
      expect(
        await unaudited(() =>
          send(`/api/admin/admins/${FIRST}`, { method: 'PATCH', body: { status: 'suspended' } })
        )
      ).toMatchObject({ status: 409, body: { error: 'last_platform_admin' } });
      // The last super admin's assignment cannot be removed, by its ID or by the role.
      expect(
        await unaudited(() =>
          send(`/api/admin/admins/${FIRST}/role-assignments/assignment-first`, { method: 'DELETE' })
        )
      ).toMatchObject({ status: 409, body: { error: 'last_platform_admin' } });
      expect(
        await unaudited(() =>
          send(`/api/admin/admins/${FIRST}/roles/role_ar_super_admin`, { method: 'DELETE' })
        )
      ).toMatchObject({ status: 409, body: { error: 'last_platform_admin' } });
      expect(await userRow(FIRST)).toEqual(first);
      expect(await assignments(FIRST)).toEqual(firstAssignments);

      // A second super admin passes the pre-checks; the guard in the write decides on what the
      // database holds when it runs. The first administrator is taken out of service right before
      // the transaction (as a concurrent request would), so the write must refuse.
      await owner.query(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES ('assignment-second-super', 'default', $1, 'role_ar_super_admin', 'global', NULL, $2)`,
        [SECOND, Date.now()]
      );
      const outOfService = async () => {
        await owner.query("UPDATE admin_users SET status = 'suspended' WHERE id = $1", [FIRST]);
      };
      const backInService = () =>
        owner.query("UPDATE admin_users SET status = 'active' WHERE id = $1", [FIRST]);
      const second = await userRow(SECOND);
      for (const [path, init] of [
        [`/api/admin/admins/${SECOND}/suspend`, { body: {} }],
        [`/api/admin/admins/${SECOND}`, { method: 'DELETE' }],
        [`/api/admin/admins/${SECOND}`, { method: 'PATCH', body: { status: 'suspended' } }],
      ] as const) {
        beforeNextTransaction = outOfService;
        try {
          const refused = await unaudited(() => send(path, init));
          expect(beforeNextTransaction).toBeUndefined();
          expect(refused).toMatchObject({ status: 409, body: { error: 'last_platform_admin' } });
        } finally {
          beforeNextTransaction = undefined;
          await backInService();
        }
        expect(await userRow(SECOND)).toEqual(second);
      }

      // With both in service the same guarded write goes through (the guard's SQL, clock included,
      // on PostgreSQL), and back.
      expect(
        await audited(['admin_user.suspend'], () =>
          send(`/api/admin/admins/${SECOND}/suspend`, { body: {} })
        )
      ).toMatchObject({ status: 200 });
      expect((await userRow(SECOND))?.status).toBe('suspended');
      expect(
        await audited(['admin_user.activate'], () =>
          send(`/api/admin/admins/${SECOND}/activate`, { body: {} })
        )
      ).toMatchObject({ status: 200 });
    }, 120_000);

    let groupId: string;

    it('creates groups; a duplicate key is a 409 that leaves the connection usable', async () => {
      const groups = async () =>
        rows<{ id: string; group_key: string; display_name: string; revision: string }>(
          'SELECT id, group_key, display_name, revision FROM admin_groups ORDER BY group_key'
        );
      const created = await audited(['admin.group.created'], () =>
        send('/api/admin/admin-groups', { body: { group_key: 'ops', display_name: 'Ops' } })
      );
      expect(created).toMatchObject({ status: 201, body: { group_key: 'ops' } });
      groupId = created.body.id as string;
      // The group is read through the ingress on m2_admin.
      const read = await unaudited(() => send(`/api/admin/admin-groups/${groupId}`));
      expect(read).toMatchObject({
        status: 200,
        body: { id: groupId, group_key: 'ops', members: [], grants: [] },
      });
      const duplicate = await unaudited(() =>
        send('/api/admin/admin-groups', { body: { group_key: 'ops', display_name: 'Ops again' } })
      );
      expect(duplicate.status).toBe(409);
      expect(await groups()).toEqual([
        { id: groupId, group_key: 'ops', display_name: 'Ops', revision: '1' },
      ]);
      // The next statement on the same runtime (and pool) still works.
      const next = await audited(['admin.group.created'], () =>
        send('/api/admin/admin-groups', { body: { group_key: 'support', display_name: 'Support' } })
      );
      expect(next.status).toBe(201);
      expect((await groups()).map((group) => group.group_key)).toEqual(['ops', 'support']);

      const patched = await audited(['admin.group.updated'], () =>
        send(`/api/admin/admin-groups/${groupId}`, {
          method: 'PATCH',
          body: { display_name: 'Operations', description: 'on call' },
        })
      );
      expect(patched).toMatchObject({ status: 200, body: { display_name: 'Operations' } });
      expect(
        await rows('SELECT display_name, description FROM admin_groups WHERE id = $1', [groupId])
      ).toEqual([{ display_name: 'Operations', description: 'on call' }]);
    }, 60_000);

    let secondFactor: SoftwarePasskey;
    let secondFactorHandle: string;

    it('re-authenticates, enrols and verifies a WebAuthn second factor', async () => {
      // Without a receipt a role grant is refused and nothing is written.
      const before = await assignments(SECOND);
      const refused = await unaudited(() =>
        send(`/api/admin/admins/${SECOND}/roles`, { body: { role_id: 'role_ar_viewer' } })
      );
      expect(refused).toMatchObject({
        status: 403,
        body: { error: 'step_up_required', required_level: 'L2' },
      });
      expect(typeof refused.body.step_up_id).toBe('string');
      expect(await assignments(SECOND)).toEqual(before);

      const reauthOptions = await send('/api/admin/me/reauth/passkey/options', {
        body: { rp_id: RP_ID },
      });
      expect(reauthOptions.status).toBe(200);
      const reauthed = await audited(['admin.reauthenticated'], async () =>
        send('/api/admin/me/reauth/passkey/verify', {
          body: {
            challenge_id: reauthOptions.body.challenge_id,
            credential: await passkey.assert(
              (reauthOptions.body.options as { challenge: string }).challenge,
              userHandle
            ),
          },
        })
      );
      expect(reauthed).toMatchObject({ status: 200, body: { verified: true } });
      expect(
        (
          await rows<{ n: string }>(
            'SELECT COUNT(*) AS n FROM admin_sessions WHERE passkey_verified_at IS NOT NULL'
          )
        )[0]?.n
      ).toBe('1');

      secondFactor = await createSoftwarePasskey(ADMIN);
      const enrolOptions = await send('/api/admin/me/second-factors/webauthn/options', {
        body: { rp_id: RP_ID, label: 'desk key' },
      });
      expect(enrolOptions).toMatchObject({ status: 200, body: { mode: 'first' } });
      const registration = enrolOptions.body.options as { challenge: string; user: { id: string } };
      secondFactorHandle = registration.user.id;
      const enrolled = await audited(['admin.second_factor.added'], async () =>
        send('/api/admin/me/second-factors/webauthn/verify', {
          body: {
            challenge_id: enrolOptions.body.challenge_id,
            credential: await secondFactor.register(registration.challenge),
          },
        })
      );
      expect(enrolled.status).toBe(201);
      expect(
        await rows(
          "SELECT factor_role, status, device_name FROM admin_credentials WHERE factor_role = 'second_factor_webauthn'"
        )
      ).toEqual([
        { factor_role: 'second_factor_webauthn', status: 'active', device_name: 'desk key' },
      ]);

      const verifyOptions = await send('/api/admin/me/reauth/second-factor/options', {
        body: { rp_id: RP_ID },
      });
      expect(verifyOptions.status).toBe(200);
      const verified = await audited(['admin.second_factor.verified'], async () =>
        send('/api/admin/me/reauth/second-factor/verify', {
          body: {
            challenge_id: verifyOptions.body.challenge_id,
            credential: await secondFactor.assert(
              (verifyOptions.body.options as { challenge: string }).challenge,
              secondFactorHandle
            ),
          },
        })
      );
      expect(verified).toMatchObject({ status: 200, body: { verified: true } });
      expect(
        (
          await rows<{ n: string }>(
            'SELECT COUNT(*) AS n FROM admin_sessions WHERE second_factor_verified_at IS NOT NULL AND second_factor_id IS NOT NULL'
          )
        )[0]?.n
      ).toBe('1');
    }, 60_000);

    it('grants and revokes roles with a receipt each', async () => {
      const granted = await audited(
        ['admin.step_up.receipt_issued', 'admin_user.role_assign'],
        () =>
          withReceipt(`/api/admin/admins/${SECOND}/roles`, { body: { role_id: 'role_ar_viewer' } })
      );
      expect(granted).toMatchObject({ status: 201, body: { admin_role_id: 'role_ar_viewer' } });
      const viewer = (await assignments(SECOND)).find(
        (row) => row.admin_role_id === 'role_ar_viewer'
      );
      expect(viewer).toBeDefined();
      expect(viewer?.id).toBe(granted.body.id);

      const removed = await audited(
        ['admin.step_up.receipt_issued', 'admin_user.role_assignment_remove'],
        () =>
          withReceipt(`/api/admin/admins/${SECOND}/role-assignments/${viewer?.id}`, {
            method: 'DELETE',
          })
      );
      expect(removed).toMatchObject({ status: 200, body: { success: true } });
      expect(
        (await assignments(SECOND)).some((row) => row.admin_role_id === 'role_ar_viewer')
      ).toBe(false);

      // The second super admin's assignment: refused by the guarded write when the first
      // administrator leaves service right before it (the receipt is spent; nothing written) ...
      const path = `/api/admin/admins/${SECOND}/role-assignments/assignment-second-super`;
      const receipt = await receiptFor(path, { method: 'DELETE' });
      const held = await assignments(SECOND);
      beforeNextTransaction = async () => {
        await owner.query("UPDATE admin_users SET status = 'suspended' WHERE id = $1", [FIRST]);
      };
      try {
        const refused = await unaudited(() => send(path, { method: 'DELETE', receipt }));
        expect(beforeNextTransaction).toBeUndefined();
        expect(refused).toMatchObject({ status: 409, body: { error: 'last_platform_admin' } });
      } finally {
        beforeNextTransaction = undefined;
        await owner.query("UPDATE admin_users SET status = 'active' WHERE id = $1", [FIRST]);
      }
      expect(await assignments(SECOND)).toEqual(held);
      // ... and removed while both are in service; after it the first is the last again.
      const gone = await audited(
        ['admin.step_up.receipt_issued', 'admin_user.role_assignment_remove'],
        () => withReceipt(path, { method: 'DELETE' })
      );
      expect(gone).toMatchObject({ status: 200 });
      expect(await assignments(SECOND)).toEqual([]);
      expect(
        await unaudited(() =>
          send(`/api/admin/admins/${FIRST}/role-assignments/assignment-first`, { method: 'DELETE' })
        )
      ).toMatchObject({ status: 409, body: { error: 'last_platform_admin' } });
    }, 120_000);

    it('adds a member and a role grant to a group, changes and removes them, then the group', async () => {
      const members = async () =>
        rows<{ admin_user_id: string }>(
          'SELECT admin_user_id FROM admin_group_members WHERE admin_group_id = $1',
          [groupId]
        );
      const grants = async () =>
        rows<{ id: string; admin_role_id: string; expires_at: string | null }>(
          'SELECT id, admin_role_id, expires_at FROM admin_group_role_grants WHERE admin_group_id = $1',
          [groupId]
        );
      const added = await audited(
        ['admin.step_up.receipt_issued', 'admin.group.member.added'],
        () => withReceipt(`/api/admin/admin-groups/${groupId}/members/${SECOND}`, { method: 'PUT' })
      );
      expect(added).toMatchObject({ status: 201, body: { added: true } });
      expect(await members()).toEqual([{ admin_user_id: SECOND }]);

      const grant = await audited(
        ['admin.step_up.receipt_issued', 'admin.group.role.granted'],
        () =>
          withReceipt(`/api/admin/admin-groups/${groupId}/role-grants`, {
            body: { role_id: 'role_ar_viewer' },
          })
      );
      expect(grant).toMatchObject({ status: 201, body: { admin_role_id: 'role_ar_viewer' } });
      const grantId = grant.body.id as string;
      expect(await grants()).toEqual([
        { id: grantId, admin_role_id: 'role_ar_viewer', expires_at: null },
      ]);

      const ends = Date.now() + 86_400_000;
      const shortened = await audited(
        ['admin.step_up.receipt_issued', 'admin.group.role.expiry_changed'],
        () =>
          withReceipt(`/api/admin/admin-groups/${groupId}/role-grants/${grantId}`, {
            method: 'PATCH',
            body: { expires_at: ends },
          })
      );
      expect(shortened.status).toBe(200);
      expect(await grants()).toEqual([
        { id: grantId, admin_role_id: 'role_ar_viewer', expires_at: String(ends) },
      ]);

      const revoked = await audited(
        ['admin.step_up.receipt_issued', 'admin.group.role.revoked'],
        () =>
          withReceipt(`/api/admin/admin-groups/${groupId}/role-grants/${grantId}`, {
            method: 'DELETE',
          })
      );
      expect(revoked).toMatchObject({ status: 200, body: { success: true } });
      expect(await grants()).toEqual([]);

      const left = await audited(
        ['admin.step_up.receipt_issued', 'admin.group.member.removed'],
        () =>
          withReceipt(`/api/admin/admin-groups/${groupId}/members/${SECOND}`, { method: 'DELETE' })
      );
      expect(left).toMatchObject({ status: 200, body: { success: true } });
      expect(await members()).toEqual([]);

      const deleted = await audited(['admin.step_up.receipt_issued', 'admin.group.deleted'], () =>
        withReceipt(`/api/admin/admin-groups/${groupId}`, { method: 'DELETE' })
      );
      expect(deleted).toMatchObject({ status: 200, body: { success: true } });
      expect(await rows('SELECT id FROM admin_groups WHERE id = $1', [groupId])).toEqual([]);
      // The group changes that gave or took a role left console notices (not audited).
      expect(
        await count("SELECT COUNT(*) AS n FROM admin_notices WHERE category = 'admin_group'")
      ).toBeGreaterThanOrEqual(3);
    }, 120_000);

    it('deletes the custom roles once nothing holds them', async () => {
      for (const id of [childRoleId, parentRoleId]) {
        const deleted = await audited(['admin_role.delete'], () =>
          send(`/api/admin/admin-roles/${id}`, { method: 'DELETE' })
        );
        expect(deleted).toMatchObject({ status: 200, body: { success: true } });
        expect(await rows('SELECT id FROM admin_roles WHERE id = $1', [id])).toEqual([]);
      }
    });

    it("manages the caller's own passkeys, refusing to delete the last", async () => {
      const passkeys = async () =>
        rows<{ id: string; device_name: string | null }>(
          "SELECT id, device_name FROM admin_credentials WHERE admin_user_id = $1 AND factor_role = 'primary_passkey' ORDER BY created_at, id",
          [FIRST]
        );
      const [original] = await passkeys();
      expect(original).toBeDefined();
      const another = await createSoftwarePasskey(ADMIN);
      // One passkey exists, so adding another needs the fresh passkey (L1) of the re-authentication.
      const options = await send('/api/admin/me/passkeys/options', {
        body: { rp_id: RP_ID, device_name: 'laptop' },
      });
      expect(options.status).toBe(200);
      const added = await audited(['passkey.created'], async () =>
        send('/api/admin/me/passkeys/complete', {
          body: {
            challenge_id: options.body.challenge_id,
            passkey_response: await another.register(
              (options.body.options as { challenge: string }).challenge
            ),
            origin: ADMIN,
          },
        })
      );
      expect(added).toMatchObject({ status: 201, body: { success: true } });
      const addedId = (added.body.passkey as { id: string }).id;
      expect(await passkeys()).toEqual([original, { id: addedId, device_name: 'laptop' }]);

      const renamed = await audited(['passkey.updated'], () =>
        send(`/api/admin/me/passkeys/${addedId}`, {
          method: 'PATCH',
          body: { device_name: 'work laptop' },
        })
      );
      expect(renamed).toMatchObject({ status: 200, body: { success: true } });
      expect((await passkeys())[1]).toEqual({ id: addedId, device_name: 'work laptop' });

      const deleted = await audited(['passkey.deleted'], () =>
        send(`/api/admin/me/passkeys/${addedId}`, { method: 'DELETE' })
      );
      expect(deleted).toMatchObject({ status: 200, body: { success: true } });
      expect(await passkeys()).toEqual([original]);

      const last = await unaudited(() =>
        send(`/api/admin/me/passkeys/${original?.id}`, { method: 'DELETE' })
      );
      expect(last).toMatchObject({ status: 400, body: { error: 'last_passkey' } });
      expect(await passkeys()).toEqual([original]);
    }, 60_000);

    it('keeps onboarding marks and dismisses notices unaudited; resolving one is audited', async () => {
      const marks = async () =>
        rows('SELECT item_id FROM admin_onboarding_progress WHERE admin_user_id = $1', [FIRST]);
      const set = await unaudited(() =>
        send('/api/admin/me/onboarding/connect-app', { method: 'PUT' })
      );
      expect(set.status).toBe(200);
      expect(await marks()).toEqual([{ item_id: 'connect-app' }]);
      const cleared = await unaudited(() =>
        send('/api/admin/me/onboarding/connect-app', { method: 'DELETE' })
      );
      expect(cleared.status).toBe(200);
      expect(await marks()).toEqual([]);

      const now = Date.now();
      for (const [id, severity] of [
        ['notice-info', 'info'],
        ['notice-caution', 'caution'],
      ] as const)
        await owner.query(
          `INSERT INTO admin_notices (id, scope_type, tenant_id, severity, source, category, title, created_at)
         VALUES ($1, 'tenant', 'default', $2, 'announcement', 'test', $3, $4)`,
          [id, severity, `A ${severity} notice`, now]
        );
      const dismissed = await unaudited(() =>
        send('/api/admin/notices/notice-info/dismiss', { body: {} })
      );
      expect(dismissed).toMatchObject({ status: 200, body: { dismissed: true } });
      expect(
        await rows(
          'SELECT channel, status, admin_user_id FROM admin_notice_deliveries WHERE notice_id = $1',
          ['notice-info']
        )
      ).toEqual([{ channel: 'in_app_dismissal', status: 'dismissed', admin_user_id: FIRST }]);

      const resolved = await audited(['admin.notice.resolved'], () =>
        send('/api/admin/notices/notice-caution/resolve', { body: {} })
      );
      expect(resolved).toMatchObject({ status: 200, body: { notice: { id: 'notice-caution' } } });
      expect(
        await rows(
          'SELECT resolved_by FROM admin_notices WHERE id = $1 AND resolved_at IS NOT NULL',
          ['notice-caution']
        )
      ).toEqual([{ resolved_by: FIRST }]);
      // Again: already resolved, nothing written.
      expect(
        await unaudited(() => send('/api/admin/notices/notice-caution/resolve', { body: {} }))
      ).toMatchObject({ status: 409, body: { error: 'notice_resolved' } });
    });

    // Races: each side runs on a runtime of its own over a runtime-role adapter with its own pool
    // (independent PostgreSQL connections). The gate lets both requests pass their pre-checks
    // before either opens its transaction, so what the database does decides the outcome.
    let sideA: ReturnType<typeof runtime>;
    let sideB: ReturnType<typeof runtime>;
    let secondCookie: string;

    /** The latest audit record, read back through the first administrator's session. */
    async function latestAudit() {
      const list = await send('/api/admin/admin-audit-log?limit=1');
      expect(list.status).toBe(200);
      return (list.body.items as { action: string; admin_user_id: string }[])[0];
    }

    async function race(first: () => Promise<Reply>, second: () => Promise<Reply>) {
      const held = gate(2);
      try {
        const replies = await Promise.all([first(), second()]);
        expect(held.state.timedOut).toBe(false);
        return replies;
      } finally {
        held.close();
      }
    }

    it('gives a second super admin a session of its own', async () => {
      sideA = runtime({ profile: 'm2_admin', mode: 'read_write' }, RACE_A);
      sideB = runtime({ profile: 'm2_admin', mode: 'read_write' }, RACE_B);
      // The setup token enrols only the first administrator, so the second's session is seeded
      // through the owner: a copy of the first's session row (as the sign-in writes it) for the
      // second administrator, without its re-authentication marks. Suspend and passkey deletion
      // need no step-up.
      const sessionId = `race-session-${randomUUID()}`;
      await owner.query(
        `INSERT INTO admin_sessions (id, tenant_id, admin_user_id, ip_address, user_agent, created_at, expires_at, last_activity_at, mfa_verified)
         SELECT $1, tenant_id, $2, ip_address, user_agent, $3, expires_at, $3, mfa_verified
           FROM admin_sessions WHERE admin_user_id = $4 ORDER BY created_at LIMIT 1`,
        [sessionId, SECOND, Date.now(), FIRST]
      );
      secondCookie = `authrim_admin_session=${sessionId}`;
      await owner.query(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES ('assignment-second-super', 'default', $1, 'role_ar_super_admin', 'global', NULL, $2)`,
        [SECOND, Date.now()]
      );
    }, 60_000);

    it('two super admins suspending each other at once: one wins, one super admin stays', async () => {
      const activeSuperAdmins = () =>
        count(
          `SELECT COUNT(*) AS n FROM admin_users u
             JOIN admin_role_assignments a ON a.admin_user_id = u.id
            WHERE a.admin_role_id = 'role_ar_super_admin' AND u.status = 'active' AND u.is_active = 1`
        );
      for (let round = 0; round < ROUNDS; round += 1) {
        await owner.query("UPDATE admin_users SET status = 'active' WHERE id = ANY($1::text[])", [
          [FIRST, SECOND],
        ]);
        expect(await activeSuperAdmins()).toBe(2);
        const before = await auditCounts();
        const [byFirst, bySecond] = await race(
          () => send(`/api/admin/admins/${SECOND}/suspend`, { body: {} }, sideA.app),
          () =>
            send(
              `/api/admin/admins/${FIRST}/suspend`,
              { body: {}, cookie: secondCookie },
              sideB.app
            )
        );
        const statuses = [byFirst.status, bySecond.status];
        expect(statuses.slice().sort()).toEqual([200, 409]);
        const loser = byFirst.status === 409 ? byFirst : bySecond;
        expect(loser.body.error).toBe('last_platform_admin');
        const winner = byFirst.status === 200 ? FIRST : SECOND;
        expect(await auditCounts()).toEqual(before.map((n) => n + 1));
        expect(await activeSuperAdmins()).toBe(1);
        expect((await userRow(winner === FIRST ? SECOND : FIRST))?.status).toBe('suspended');
        expect((await userRow(winner))?.status).toBe('active');
        // Back in service to read the record through the first's session.
        await owner.query("UPDATE admin_users SET status = 'active' WHERE id = $1", [FIRST]);
        expect(await latestAudit()).toMatchObject({
          action: 'admin_user.suspend',
          admin_user_id: winner,
        });
      }
      await owner.query("UPDATE admin_users SET status = 'active' WHERE id = ANY($1::text[])", [
        [FIRST, SECOND],
      ]);
    }, 120_000);

    it('two role grants to one group from the same revision at once', async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const created = await audited(['admin.group.created'], () =>
          send('/api/admin/admin-groups', {
            body: { group_key: `race-${round}`, display_name: `Race ${round}` },
          })
        );
        expect(created.status).toBe(201);
        const id = created.body.id as string;
        const path = `/api/admin/admin-groups/${id}/role-grants`;
        const viewer = { body: { role_id: 'role_ar_viewer' } };
        const support = { body: { role_id: 'role_ar_support' } };
        const viewerReceipt = await receiptFor(path, viewer);
        const supportReceipt = await receiptFor(path, support);
        const revision = async () =>
          count('SELECT revision AS n FROM admin_groups WHERE id = $1', [id]);
        const grants = () =>
          count('SELECT COUNT(*) AS n FROM admin_group_role_grants WHERE admin_group_id = $1', [
            id,
          ]);
        const revisionBefore = await revision();
        const before = await auditCounts();
        const replies = await race(
          () => send(path, { ...viewer, receipt: viewerReceipt }, sideA.app),
          () => send(path, { ...support, receipt: supportReceipt }, sideB.app)
        );
        const committed = replies.filter((reply) => reply.status === 201).length;
        for (const reply of replies)
          if (reply.status !== 201)
            expect(reply).toMatchObject({ status: 409, body: { error: 'admin_group_changed' } });
        expect(await grants()).toBe(committed);
        expect((await revision()) - revisionBefore).toBe(committed);
        expect(await auditCounts()).toEqual(before.map((n) => n + committed));
        // Serialised by the lock: the second reads the first's revision and is refused.
        expect(committed).toBe(1);
      }
    }, 180_000);

    it("two deletes of the same administrator's two passkeys at once: one passkey stays", async () => {
      const passkeys = () =>
        rows<{ id: string }>(
          "SELECT id FROM admin_credentials WHERE admin_user_id = $1 AND factor_role = 'primary_passkey' AND status = 'active' ORDER BY id",
          [SECOND]
        );
      for (let round = 0; round < ROUNDS; round += 1) {
        // Exactly two passkeys for the second administrator (seeded through the owner).
        await owner.query(
          "DELETE FROM admin_credentials WHERE admin_user_id = $1 AND factor_role = 'primary_passkey'",
          [SECOND]
        );
        const ids = [`race-passkey-${round}-a`, `race-passkey-${round}-b`];
        const now = Date.now();
        for (const id of ids)
          await owner.query(
            `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status, credential_id, public_key, counter, device_name, created_at, updated_at)
           VALUES ($1, 'default', $2, 'primary_passkey', 'active', $3, 'pk', 0, $1, $4, $4)`,
            [id, SECOND, `cred-${id}`, now]
          );
        const before = await auditCounts();
        const replies = await race(
          () =>
            send(
              `/api/admin/me/passkeys/${ids[0]}`,
              { method: 'DELETE', cookie: secondCookie },
              sideA.app
            ),
          () =>
            send(
              `/api/admin/me/passkeys/${ids[1]}`,
              { method: 'DELETE', cookie: secondCookie },
              sideB.app
            )
        );
        expect(replies.map((reply) => reply.status).sort()).toEqual([200, 400]);
        const refused = replies.find((reply) => reply.status === 400);
        expect(refused?.body.error).toBe('last_passkey');
        const left = await passkeys();
        expect(left).toHaveLength(1);
        expect(left[0]?.id).toBe(ids[replies[0]?.status === 200 ? 1 : 0]);
        expect(await auditCounts()).toEqual(before.map((n) => n + 1));
      }
      await owner.query("DELETE FROM admin_role_assignments WHERE id = 'assignment-second-super'");
      await sideA.admin.close();
      await sideB.admin.close();
    }, 120_000);

    it('rolls a change back when the role may not write its audit record', async () => {
      // The receipt is issued (and audited) before the grant goes, so the refused write below is the
      // role grant itself.
      const assignPath = `/api/admin/admins/${SECOND}/roles`;
      const assignInit = { body: { role_id: 'role_ar_viewer' } };
      const receipt = await receiptFor(assignPath, assignInit);
      // Readiness would refuse the request first; this case is about the transaction, so the grant
      // check is replaced for this runtime alone.
      const unchecked = runtime(
        { profile: 'm2_admin', mode: 'read_write' },
        RUNTIME,
        async () => undefined
      );
      const before = await auditCounts();
      await owner.query(`REVOKE INSERT ON TABLE admin_audit_log FROM "${role}"`);
      try {
        const allowlisted = await send(
          '/api/admin/ip-allowlist',
          { body: { ip_range: CALLER_RANGE } },
          unchecked.app
        );
        expect(allowlisted.status).toBeGreaterThanOrEqual(500);
        const assigned = await send(assignPath, { ...assignInit, receipt }, unchecked.app);
        expect(assigned.status).toBeGreaterThanOrEqual(500);
      } finally {
        await owner.query(`GRANT INSERT ON TABLE admin_audit_log TO "${role}"`);
      }
      expect(await count('SELECT COUNT(*) AS n FROM admin_ip_allowlist')).toBe(0);
      expect(await assignments(SECOND)).toEqual([]);
      expect(await auditCounts()).toEqual(before);
      await unchecked.admin.close();
      await expect(writing.admin.assertReady()).resolves.toBeUndefined();
    }, 60_000);

    it('is refused by PostgreSQL for what the administration grants leave out', async () => {
      const runtimeAdapter = adapters[RUNTIME];
      const refused = { code: '42501' };
      await expect(runtimeAdapter.execute('DELETE FROM admin_audit_log', [])).rejects.toMatchObject(
        refused
      );
      await expect(
        runtimeAdapter.execute("UPDATE log_iceberg_records SET parts_json = '[]'", [])
      ).rejects.toMatchObject(refused);
      await expect(
        runtimeAdapter.execute(
          `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
         VALUES ('intruder', 'default', 'intruder@example.test', 1, 1)`,
          []
        )
      ).rejects.toMatchObject(refused);
      await expect(
        runtimeAdapter.execute('DELETE FROM admin_users WHERE id = ?', [THIRD])
      ).rejects.toMatchObject(refused);
      expect(
        await count("SELECT COUNT(*) AS n FROM admin_users WHERE id IN ('intruder', $1)", [THIRD])
      ).toBe(1);
      await writing.admin.close();
    });
  }
);
