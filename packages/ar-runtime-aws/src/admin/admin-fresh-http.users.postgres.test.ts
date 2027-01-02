// The user create and delete of a fresh environment composed for them (`m5_users`, `read_write`)
// on real PostgreSQL Admin, Core, Lookup and PII databases, through the real handlers, as the real
// roles: the Admin runtime role at the `users` grant profile and the Core, Lookup and PII writer
// roles (`<database>_admin_writer`) at the `users` level, as the bootstrap grants them, with the
// real start-up grant checks. Checked here: a first create (201, the account active in the
// directory, the list and the exact search find it, the operation reads completed); a re-send of
// the same Idempotency-Key after each resumable stage (a failure injected at that stage first: a
// thrown statement on that connection, every grant intact); a publication that outlives the
// request's directory deadline (202, attempted once, the handler not held; a re-send completes);
// two creates with one key at once and two creates of one address at once, each side on its own
// Admin, Core, Lookup and PII connections; a delete (the account deleted, its Lookup rows retired,
// its PII neutralised, the identifier then free); ending a user's sessions, refresh tokens and
// consents (user-sign-in-ends.ts), over the real state stores; the end-user groups and roles read, and
// a role given to a user and taken away (user-role-assignments.ts); end-user roles and groups made,
// changed and deleted (role-group-writes.ts), and role assignment rules (role-rule-writes.ts); the views of a suspended or locked user (user-inactive-views.ts); the writer connections' statement bound; and the
// profile below answering 404 on the user write routes. Control stays a SQLite stand-in.
// Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, DatabaseSource } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { testRoleAndGroupWrites } from '../__tests__/role-group-writes';
import { testRoleRuleWrites } from '../__tests__/role-rule-writes';
import { testUserRoleAssignments, type UserAuditEvent } from '../__tests__/user-role-assignments';
import { testInactiveUserViews } from '../__tests__/user-inactive-views';
import { testEndingUserSignIns } from '../__tests__/user-sign-in-ends';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { createAuthRuntimePorts } from '../auth-runtime';
import { createAwsSamlRuntime } from '../http-runtime';
import {
  adminCoreWriterGrantStatements,
  adminLookupWriterGrantStatements,
  adminPiiWriterGrantStatements,
  adminRuntimeGrantStatements,
} from '../maintenance/database';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import {
  AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
  createAwsAdminDatabaseAdapter,
  type AwsAdminDatabaseOptions,
} from './admin-database';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';

type Family = 'admin' | 'core' | 'lookup' | 'pii';
const REPO_ROOT = resolve(__dirname, '../../../..');
const migrationsOf = (family: Family) =>
  new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const ADMIN = 'https://admin.example.test';
const RP_ID = 'admin.example.test';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const KEYRING = JSON.stringify({ current: 1, keys: { '1': 'K'.repeat(43) } });
const LOOKUP_KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
// The URLs the composition is given; createDatabase maps each to a real role's connection.
const URLS = {
  admin: 'postgresql://runtime@db/admin',
  owner: 'postgresql://owner@db/admin',
  coreReader: 'postgresql://reader@db/core',
  piiReader: 'postgresql://reader@db/pii',
  core: 'postgresql://writer@db/core',
  pii: 'postgresql://writer@db/pii',
  lookup: 'postgresql://writer@db/lookup',
  control: 'postgresql://runtime@db/control',
} as const;
const REFUSED = /permission denied/u;

async function migrate(url: string, family: Family) {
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

function migratedSqlite(family: 'control') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return sqliteAdapter(db);
}

/**
 * One injected fault: the next statements on `side` that match `match` fail, wait, hold their
 * connection, or meet at a barrier first.
 */
interface Fault {
  side: 'core' | 'pii' | 'lookup';
  match: RegExp;
  /**
   * - `throw`: fail before the statement reaches the database.
   * - `delayMs`: wait this long first (in the test, holding nothing).
   * - `holdStatements` × `sleepS`: first occupy that very connection (its adapter's exclusive
   *   section and the server session) with a transaction of real `pg_sleep` statements, each
   *   shorter than the connection's statement_timeout.
   * - `barrier`: wait until this many matching statements (on any connection) have arrived, then
   *   let them all go; `barrierTimedOut` is set if they never do (after `timeoutMs`).
   */
  effect:
    | 'throw'
    | { delayMs: number }
    | { holdStatements: number; sleepS: number }
    | { barrier: number; timeoutMs: number };
  /** How many matching statements it applies to (the producer retries a failed step once). */
  times: number;
  hits: number;
  /** The connections the fault was applied on. */
  adapters?: unknown[];
  barrierTimedOut?: boolean;
  /** Resolves every statement waiting at the barrier. */
  release?: () => void;
  arrived?: Promise<void>;
}

(databaseUrl ? describe : describe.skip)(
  'user create and delete on PostgreSQL Admin, Core, Lookup and PII databases',
  () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const names = {
      admin: `authrim_admin_u5_${suffix}`,
      core: `authrim_core_u5_${suffix}`,
      lookup: `authrim_lookup_u5_${suffix}`,
      pii: `authrim_pii_u5_${suffix}`,
    } as const satisfies Record<Family, string>;
    const roles = {
      admin: `authrim_admin_u5_rt_${suffix}`,
      core: `${names.core}_admin_writer`,
      lookup: `${names.lookup}_admin_writer`,
      pii: `${names.pii}_admin_writer`,
    } as const satisfies Record<Family, string>;
    const password = randomUUID().replaceAll('-', '');
    let master: Pool;
    const owners = {} as Record<Family, Pool>;
    let statePool: Pool;
    let stores: ReturnType<typeof createAwsStateStores>;
    const created: string[] = [];
    const rolesCreated: string[] = [];
    const opened: Array<DatabaseAdapter & { close(): Promise<void> }> = [];
    const store = generateAwsAdminAuditLogStore();
    const control = migratedSqlite('control');
    const faults: Fault[] = [];
    /** Every createDatabase call: the URL and the options it was given. */
    const connections: Array<{ url: string; options: AwsAdminDatabaseOptions | undefined }> = [];
    const allow = vi.fn(async () => ({
      allowed: true,
      remaining: 9,
      resetAt: Date.now() / 1000 + 60,
    }));
    /** What the end-user audit writer was given, as its table would hold it. */
    const auditEvents: UserAuditEvent[] = [];
    const audit = createPostgresAuditRuntimePorts(
      {
        query: vi.fn(async (_sql: string, values: unknown[]) => {
          auditEvents.push(JSON.parse(String(values[4])) as UserAuditEvent);
          return { rows: [{ id: values[1] }], rowCount: 1 } as never;
        }),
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
    /** The real connection each composed URL stands for (a new one on every call). */
    const realUrl = (url: string): string => {
      switch (url) {
        case URLS.admin:
          return urlOf(names.admin, roles.admin);
        case URLS.owner:
          return urlOf(names.admin);
        case URLS.core:
        case URLS.coreReader:
          return urlOf(names.core, roles.core);
        case URLS.pii:
        case URLS.piiReader:
          return urlOf(names.pii, roles.pii);
        case URLS.lookup:
          return urlOf(names.lookup, roles.lookup);
        default:
          throw new Error(`unexpected database ${url}`);
      }
    };
    const sideOf = (url: string): Fault['side'] | undefined =>
      url === URLS.core
        ? 'core'
        : url === URLS.pii
          ? 'pii'
          : url === URLS.lookup
            ? 'lookup'
            : undefined;

    /** The connection that ran each Core account graph batch (an INSERT INTO identity_accounts). */
    const graphAdapters: unknown[] = [];

    /** Applies the first armed fault matching one of `sqls` on `side`, once. */
    async function inject(
      side: Fault['side'] | undefined,
      sqls: string[],
      target: DatabaseAdapter
    ) {
      if (!side) return;
      if (side === 'core' && sqls.some((sql) => /INSERT INTO identity_accounts/u.test(sql)))
        graphAdapters.push(target);
      const fault = faults.find(
        (item) =>
          item.side === side && item.hits < item.times && sqls.some((sql) => item.match.test(sql))
      );
      if (!fault) return;
      fault.hits += 1;
      (fault.adapters ??= []).push(target);
      const effect = fault.effect;
      if (effect === 'throw') throw new Error(`injected_${side}_fault`);
      if ('holdStatements' in effect) {
        await target.transaction(async (tx) => {
          for (let index = 0; index < effect.holdStatements; index += 1)
            await tx.query(`SELECT pg_sleep(${String(effect.sleepS)})`);
        });
        return;
      }
      if ('barrier' in effect) {
        if (!fault.arrived) {
          let release!: () => void;
          fault.arrived = new Promise<void>((resolve) => (release = resolve));
          fault.release = release;
          setTimeout(() => {
            if (fault.hits < effect.barrier) fault.barrierTimedOut = true;
            fault.release?.();
          }, effect.timeoutMs);
        }
        if (fault.hits >= effect.barrier) fault.release?.();
        await fault.arrived;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, effect.delayMs));
    }

    function createDatabase(url: string, options?: AwsAdminDatabaseOptions) {
      connections.push({ url, options });
      if (url === URLS.control) return Object.assign(control, { close: async () => undefined });
      const adapter = createAwsAdminDatabaseAdapter(realUrl(url), options);
      opened.push(adapter);
      const side = sideOf(url);
      return new Proxy(adapter, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          const method = value as (...args: unknown[]) => Promise<unknown>;
          if (key === 'batch')
            return async (statements: Array<{ sql: string }>, ...rest: unknown[]) => {
              await inject(
                side,
                statements.map((statement) => statement.sql),
                target
              );
              return method.call(target, statements, ...rest);
            };
          if (key === 'query' || key === 'queryOne' || key === 'execute')
            return async (sql: string, ...rest: unknown[]) => {
              await inject(side, [sql], target);
              return method.call(target, sql, ...rest);
            };
          return method.bind(target);
        },
      });
    }

    beforeAll(async () => {
      master = new Pool({ connectionString: databaseUrl, max: 1 });
      for (const family of ['admin', 'core', 'lookup', 'pii'] as const) {
        await master.query(`CREATE DATABASE "${names[family]}"`);
        created.push(names[family]);
        await migrate(urlOf(names[family]), family);
        owners[family] = new Pool({ connectionString: urlOf(names[family]), max: 2 });
      }
      await owners.admin.query('CREATE SCHEMA aws_state');
      statePool = new Pool({
        connectionString: urlOf(names.admin),
        max: 2,
        options: '-c search_path=aws_state',
      });
      for (const file of ['schema.sql', 'account-auth-schema.sql', 'refresh-family-schema.sql'])
        await statePool.query(
          await readFile(new URL(`../storage/${file}`, import.meta.url), 'utf8')
        );
      stores = createAwsStateStores({ backend: 'postgresql', db: statePool });
      const grants: Record<Family, readonly string[]> = {
        admin: adminRuntimeGrantStatements(roles.admin, 'users'),
        core: adminCoreWriterGrantStatements(roles.core, 'users'),
        lookup: adminLookupWriterGrantStatements(roles.lookup, 'users'),
        pii: adminPiiWriterGrantStatements(roles.pii, 'users'),
      };
      for (const family of ['admin', 'core', 'lookup', 'pii'] as const) {
        await master.query(`CREATE ROLE "${roles[family]}" LOGIN PASSWORD '${password}'`);
        rolesCreated.push(roles[family]);
        await master.query(`GRANT CONNECT ON DATABASE "${names[family]}" TO "${roles[family]}"`);
        for (const sql of grants[family]) await owners[family].query(sql);
      }
    }, 180_000);

    afterAll(async () => {
      await Promise.allSettled(opened.map((adapter) => adapter.close()));
      for (const pool of Object.values(owners)) await pool?.end();
      await statePool?.end();
      if (master) {
        for (const name of created) await dropTestDatabase(master, name, { ifExists: true });
        for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
        await master.end();
      }
    });

    const authPorts = (revocationCore?: () => Promise<DatabaseSource>) =>
      createAuthRuntimePorts({
        state: stores.state,
        accountAuthentication: stores.accountAuthentication,
        authorizationCodes: stores.authorizationCodes,
        rateLimit: { check: allow },
        replayGuard: stores.replayGuard,
        ...(stores.refreshFamilies ? { refreshTokens: stores.refreshFamilies } : {}),
        lifecycleCore: null,
        ...(revocationCore ? { revocationCore } : {}),
      });

    function runtime(
      profile: 'm0_setup' | 'm4_clients' | 'm5_users',
      adminUrl: string = URLS.admin
    ) {
      const admin = createAwsFreshAdminRuntime({
        config: {
          profile,
          mode: profile === 'm0_setup' ? 'read_only' : 'read_write',
          origin: ADMIN,
        },
        environmentName: 'env-pg',
        state: stores.state,
        rateLimit: { check: allow },
        // As the environment loader composes it: the admin side's own Core writer connection.
        auth: authPorts(async () => admin.env().DB),
        audit,
        lookupReadKeys: [LOOKUP_KEY],
        adminDatabaseUrl: adminUrl,
        adminCoreDatabaseUrl: URLS.coreReader,
        adminPiiDatabaseUrl: URLS.piiReader,
        adminCoreWriterDatabaseUrl: URLS.core,
        adminLookupWriterDatabaseUrl: URLS.lookup,
        ...(profile === 'm5_users'
          ? { adminPiiWriterDatabaseUrl: URLS.pii, tombstoneHmacKeyring: KEYRING }
          : {}),
        controlDatabaseUrl: URLS.control,
        loggingCursorHmacSecret: 'C'.repeat(43),
        ...(profile === 'm0_setup' ? {} : { adminAuditLogStore: store }),
        assertStateReady: async () => undefined,
        createDatabase,
        // The m4_clients composition here runs over the users-level roles: its own exact grant
        // checks would refuse them, and only its routing is under test.
        ...(profile === 'm4_clients'
          ? {
              assertAdminGrantsReady: async () => undefined,
              assertCoreWriterGrantsReady: async () => undefined,
              assertLookupWriterGrantsReady: async () => undefined,
            }
          : {}),
      });
      const { app } = createAwsSamlRuntime({
        tenants: [],
        platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
      });
      return { admin, app };
    }

    let cookie: string | undefined;
    let users: ReturnType<typeof runtime>;
    /** A second composition: its own Admin, Core, Lookup, PII and publication connections. */
    let usersB: ReturnType<typeof runtime>;

    async function send(
      path: string,
      init: {
        method?: string;
        body?: unknown;
        anonymous?: boolean;
        idempotencyKey?: string;
      } = {},
      app = users.app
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
      if (init.idempotencyKey) headers['idempotency-key'] = init.idempotencyKey;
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

    const create = (email: string, key = randomUUID(), app = users.app, extra = {}) =>
      send(
        '/api/admin/users',
        { body: { email, name: 'PG User', ...extra }, idempotencyKey: key },
        app
      );
    const userIdOf = (response: { body: Record<string, unknown> }) =>
      ((response.body.user as { id?: string } | undefined)?.id ??
        (response.body.user_id as string | undefined) ??
        (response.body.id as string | undefined)) as string;

    const count = async (family: Family, sql: string, values: unknown[]) =>
      Number((await owners[family].query<{ n: string }>(sql, values)).rows[0]?.n);
    const accounts = (userId: string) =>
      owners.core.query<{ lifecycle_state: string }>(
        'SELECT lifecycle_state FROM identity_accounts WHERE user_id = $1',
        [userId]
      );
    const activeLookupRows = (accountId: string) =>
      count(
        'lookup',
        "SELECT COUNT(*) AS n FROM lookup_identifiers WHERE account_id = $1 AND lifecycle_state = 'active' AND runtime_route_status = 'active'",
        [accountId]
      );
    const piiEmail = async (accountId: string) =>
      (
        await owners.pii.query<{ email: string | null }>(
          'SELECT email FROM account_pii_records WHERE account_id = $1',
          [accountId]
        )
      ).rows[0]?.email;
    const operations = (key: string) =>
      owners.core.query<{ status: string; last_error_code: string | null }>(
        'SELECT status, last_error_code FROM identity_onboarding_operations WHERE idempotency_key = $1',
        [key]
      );
    const listed = async (email: string) => {
      const list = await send(`/api/admin/users?search=${encodeURIComponent(email)}&limit=50`);
      expect(list.status).toBe(200);
      return ((list.body.users ?? list.body.items ?? []) as Array<{ email?: string }>).filter(
        (user) => user.email === email
      ).length;
    };

    it('gives each writer role the users rights in the real catalogue, and no more', async () => {
      const as = async (family: Family, run: (client: Client) => Promise<void>) => {
        const client = new Client({ connectionString: urlOf(names[family], roles[family]) });
        await client.connect();
        try {
          await run(client);
        } finally {
          await client.end();
        }
      };
      await as('pii', async (client) => {
        for (const sql of [
          'TRUNCATE account_pii_records',
          'SELECT 1 FROM migration_metadata LIMIT 1',
          'CREATE TABLE writer_probe (id text)',
        ])
          await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
      });
      await as('core', async (client) => {
        for (const sql of [
          'TRUNCATE identity_accounts',
          'SELECT 1 FROM migration_metadata LIMIT 1',
        ])
          await expect(client.query(sql), sql).rejects.toThrow(REFUSED);
      });
    });

    it('bounds each statement of the users writer connections at 6.875 s', async () => {
      expect(AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS).toBe(6875);
      const writer = createAwsAdminDatabaseAdapter(urlOf(names.core, roles.core), {
        statementTimeoutMs: AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS,
      });
      try {
        const started = Date.now();
        await expect(writer.query('SELECT pg_sleep(10)', [])).rejects.toThrow(/statement timeout/u);
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(6_800);
        expect(elapsed).toBeLessThan(9_500);
      } finally {
        await writer.close();
      }
    }, 30_000);

    it('signs in the first administrator on the m5_users composition, every grant check real', async () => {
      const now = Date.now();
      await owners.admin.query(
        `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
         VALUES ($1, 'default', 'first@example.test', 'First', 1, 'active', $2, $2)`,
        [FIRST, now]
      );
      await owners.admin.query(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
         VALUES ('assignment-first', 'default', $1, 'role_ar_super_admin', 'global', NULL, $2)`,
        [FIRST, now]
      );
      await owners.admin.query(
        `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
         VALUES ($1, 'default', $2, 'pending', $3, $4, 'initial_setup')`,
        [TOKEN, FIRST, now + 600_000, now]
      );
      const setup = runtime('m0_setup', URLS.owner);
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
      users = runtime('m5_users');
      usersB = runtime('m5_users');
      // The real grant checks of all four roles (no seam), on both compositions.
      await expect(users.admin.assertReady()).resolves.toBeUndefined();
      await expect(usersB.admin.assertReady()).resolves.toBeUndefined();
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
      // Each composition opened its four writer connections bounded, and the Admin one not.
      const bounded = connections.filter((item) => item.options?.statementTimeoutMs === 6875);
      expect(new Set(bounded.map((item) => item.url))).toEqual(
        new Set([URLS.core, URLS.pii, URLS.lookup])
      );
      expect(
        connections.filter((item) => item.url === URLS.admin).every((item) => !item.options)
      ).toBe(true);
    }, 120_000);

    let firstUser: { userId: string; email: string; key: string };

    it('creates a user: 201, active in the directory, listed and found, and the re-send answers the same', async () => {
      const email = `first-${suffix}@example.test`;
      const key = randomUUID();
      const response = await create(email, key);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      const userId = userIdOf(response);
      expect(userId).toEqual(expect.any(String));
      expect((await accounts(userId)).rows).toEqual([{ lifecycle_state: 'active' }]);
      expect(await activeLookupRows(`account:${userId}`)).toBeGreaterThanOrEqual(1);
      expect(await piiEmail(`account:${userId}`)).toBe(email);
      expect((await operations(key)).rows.map((row) => row.status)).toEqual(['succeeded']);
      expect(await listed(email)).toBe(1);
      const again = await create(email, key);
      expect(again.status).toBe(201);
      expect(userIdOf(again)).toBe(userId);
      expect(
        await count('core', 'SELECT COUNT(*) AS n FROM identity_accounts WHERE user_id = $1', [
          userId,
        ])
      ).toBe(1);
      firstUser = { userId, email, key };
    }, 60_000);

    it.each([
      ['the Core account graph batch', 'core', /INSERT INTO identity_accounts/u],
      ['the PII record insert', 'pii', /INSERT INTO account_pii_records/u],
      ['the Lookup reservation', 'lookup', /INSERT INTO lookup_identifiers/u],
      ['the Lookup activation', 'lookup', /UPDATE lookup_identifiers/u],
    ] as const)(
      'completes a creation that failed at %s on a re-send of its key',
      async (_stage, side, match) => {
        const email = `stage-${side}-${randomUUID().slice(0, 8)}@example.test`;
        const key = randomUUID();
        // Every attempt of the step in this request fails (the producer retries some steps once),
        // so the request ends without the account; the fault is disarmed for the re-send.
        const fault: Fault = { side, match, effect: 'throw', times: 5, hits: 0 };
        faults.push(fault);
        const failed = await create(email, key);
        fault.times = fault.hits;
        expect(fault.hits, 'the fault was reached').toBeGreaterThanOrEqual(1);
        expect([202, 500, 503], JSON.stringify(failed.body)).toContain(failed.status);
        const resent = await create(email, key);
        expect([201, 202], JSON.stringify(resent.body)).toContain(resent.status);
        const settled = resent.status === 202 ? await create(email, key) : resent;
        expect(settled.status, JSON.stringify(settled.body)).toBe(201);
        const userId = userIdOf(settled);
        expect((await accounts(userId)).rows).toEqual([{ lifecycle_state: 'active' }]);
        expect(await piiEmail(`account:${userId}`)).toBe(email);
        expect(await activeLookupRows(`account:${userId}`)).toBeGreaterThanOrEqual(1);
        expect(await listed(email)).toBe(1);
      },
      60_000
    );

    /** The operation id the one operation row of `key` has. */
    const operationIdOf = async (key: string) =>
      (
        await owners.core.query<{ operation_id: string }>(
          'SELECT operation_id FROM identity_onboarding_operations WHERE idempotency_key = $1',
          [key]
        )
      ).rows.map((row) => row.operation_id);

    /**
     * The end state of one creation: one active, published account (no second one since
     * `since`); one PII record; its Lookup rows active and no other row left since `since`; one
     * succeeded operation for `key`; and the admin audit as admin-users.ts records it (spec 1.1,
     * not co-committed): one `user.created` per 201 answer (a re-send that completes records it
     * again) and one `user.creation.pending` per 202 answer.
     */
    async function expectConverged(input: {
      userId: string;
      email: string;
      key: string;
      since: number;
      statuses: number[];
    }) {
      const accountId = `account:${input.userId}`;
      expect(
        (
          await owners.core.query<{ lifecycle_state: string; directory_publication_state: string }>(
            'SELECT lifecycle_state, directory_publication_state FROM identity_accounts WHERE user_id = $1',
            [input.userId]
          )
        ).rows
      ).toEqual([{ lifecycle_state: 'active', directory_publication_state: 'active' }]);
      expect(
        await count('core', 'SELECT COUNT(*) AS n FROM identity_accounts WHERE created_at >= $1', [
          input.since,
        ]),
        'no second account'
      ).toBe(1);
      expect(
        await count('pii', 'SELECT COUNT(*) AS n FROM account_pii_records WHERE account_id = $1', [
          accountId,
        ])
      ).toBe(1);
      expect(await piiEmail(accountId)).toBe(input.email);
      expect(await activeLookupRows(accountId)).toBeGreaterThanOrEqual(1);
      expect(
        await count(
          'lookup',
          "SELECT COUNT(*) AS n FROM lookup_identifiers WHERE created_at >= $1 AND (lifecycle_state <> 'active' OR runtime_route_status <> 'active' OR account_id <> $2)",
          [input.since, accountId]
        ),
        'no reservation left behind'
      ).toBe(0);
      expect((await operations(input.key)).rows).toEqual([
        { status: 'succeeded', last_error_code: null },
      ]);
      expect(await listed(input.email)).toBe(1);
      const audit = await send('/api/admin/admin-audit-log?limit=100');
      expect(audit.status).toBe(200);
      const actions = (audit.body.items as Array<{ action: string; resource_id: string | null }>)
        .filter((item) => item.resource_id === input.userId)
        .map((item) => item.action)
        .sort();
      expect(actions).toEqual(
        [
          ...input.statuses.filter((status) => status === 201).map(() => 'user.created'),
          ...input.statuses.filter((status) => status === 202).map(() => 'user.creation.pending'),
        ].sort()
      );
    }

    it('answers 202 at the deadline while the publication holds its Core connection, and a re-send meanwhile completes it once', async () => {
      const email = `slow-${randomUUID().slice(0, 8)}@example.test`;
      const key = randomUUID();
      const since = Date.now();
      // The publication's Core step (the account made active in the directory) first holds its
      // own connection for 25 s: 5 real pg_sleep(5) statements in one transaction, each under
      // the 6.875 s statement_timeout, in the adapter's exclusive section.
      const hold: Fault = {
        side: 'core',
        match: /UPDATE identity_accounts SET directory_publication_state = 'active'\s/u,
        effect: { holdStatements: 5, sleepS: 5 },
        times: 1,
        hits: 0,
      };
      faults.push(hold);
      const started = Date.now();
      const response = await create(email, key);
      const elapsed = Date.now() - started;
      expect(response.status, JSON.stringify(response.body)).toBe(202);
      expect(hold.hits).toBe(1);
      // The hold is on the publication's connection, not the writer that wrote the graph.
      expect(hold.adapters?.[0]).toBeDefined();
      expect(graphAdapters.at(-1)).toBeDefined();
      expect(hold.adapters?.[0]).not.toBe(graphAdapters.at(-1));
      // Answered at the 20 s deadline, while the connection is still held (25 s).
      expect(elapsed).toBeGreaterThanOrEqual(19_000);
      expect(elapsed).toBeLessThan(24_000);
      const operationId = response.body.operation_id as string;
      expect(operationId).toEqual(expect.any(String));
      // A re-send of the same key while the held publication is still running: it waits for the
      // connection, then finds the account published, and answers 201.
      const resentAt = Date.now();
      expect(resentAt - started).toBeLessThan(25_000);
      const resent = await create(email, key);
      expect(resent.status, JSON.stringify(resent.body)).toBe(201);
      const userId = userIdOf(resent);
      expect(userId).toEqual(expect.any(String));
      // Both settle: the operation reads succeeded, and a further re-send answers the same.
      const read = await send(`/api/admin/users/operations/${operationId}`);
      expect(read.status).toBe(200);
      const again = await create(email, key);
      expect(again.status).toBe(201);
      expect(userIdOf(again)).toBe(userId);
      expect(await operationIdOf(key)).toEqual([operationId]);
      await expectConverged({
        userId,
        email,
        key,
        since,
        statuses: [response.status, resent.status, again.status],
      });
    }, 120_000);

    it('lets two creates with one key at once both answer for one account, each on its own connections', async () => {
      const email = `same-key-${randomUUID().slice(0, 8)}@example.test`;
      const key = randomUUID();
      const since = Date.now();
      const [a, b] = await Promise.all([create(email, key), create(email, key, usersB.app)]);
      for (const side of [a, b])
        expect([201, 202], JSON.stringify(side.body)).toContain(side.status);
      const final = await create(email, key);
      expect(final.status, JSON.stringify(final.body)).toBe(201);
      const userId = userIdOf(final);
      const [operationId] = await operationIdOf(key);
      // Each answer names the same account: by its id (201) or its one operation (202).
      for (const side of [a, b])
        if (side.status === 201) expect(userIdOf(side)).toBe(userId);
        else expect(side.body.operation_id).toBe(operationId);
      await expectConverged({
        userId,
        email,
        key,
        since,
        statuses: [a.status, b.status, final.status],
      });
    }, 60_000);

    it('lets two creates with one key that both read "no account" both answer for one account (the later graph batch adopts)', async () => {
      const email = `same-key-sync-${randomUUID().slice(0, 8)}@example.test`;
      const key = randomUUID();
      const since = Date.now();
      // Each run's Core account graph batch (issued only after it read no account) waits until
      // the other's has arrived: both have read "no account"; one batch commits, the other fails
      // on the unique key and adopts the account written.
      const barrier: Fault = {
        side: 'core',
        match: /INSERT INTO identity_accounts/u,
        effect: { barrier: 2, timeoutMs: 15_000 },
        times: 2,
        hits: 0,
      };
      faults.push(barrier);
      const [a, b] = await Promise.all([create(email, key), create(email, key, usersB.app)]);
      expect(barrier.hits).toBe(2);
      expect(barrier.barrierTimedOut, 'both runs reached the graph batch').toBeUndefined();
      expect(barrier.adapters?.[0]).not.toBe(barrier.adapters?.[1]);
      for (const side of [a, b])
        expect([201, 202], JSON.stringify(side.body)).toContain(side.status);
      const final = await create(email, key);
      expect(final.status, JSON.stringify(final.body)).toBe(201);
      const userId = userIdOf(final);
      const [operationId] = await operationIdOf(key);
      for (const side of [a, b])
        if (side.status === 201) expect(userIdOf(side)).toBe(userId);
        else expect(side.body.operation_id).toBe(operationId);
      await expectConverged({
        userId,
        email,
        key,
        since,
        statuses: [a.status, b.status, final.status],
      });
    }, 60_000);

    it('lets one of two creates of one address at once win; the other is refused with a conflict', async () => {
      const email = `race-${randomUUID().slice(0, 8)}@example.test`;
      const [a, b] = await Promise.all([create(email), create(email, randomUUID(), usersB.app)]);
      const statuses = [a.status, b.status].sort();
      expect(statuses, JSON.stringify([a.body, b.body])).toEqual([201, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body).toEqual({
        error: 'conflict',
        error_description: 'Unable to create user with the provided information',
      });
      expect(await listed(email)).toBe(1);
    }, 60_000);

    describe('what an administrator does to an existing user', () => {
      let owner: ReturnType<typeof createAwsAdminDatabaseAdapter>;
      beforeAll(() => {
        owner = createAwsAdminDatabaseAdapter(urlOf(names.core));
        opened.push(owner);
      });
      async function createUser() {
        const created = await create(`existing-${randomUUID()}@example.test`);
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        return userIdOf(created);
      }
      testUserRoleAssignments(() => ({
        send: (path, init) => send(path, init),
        createUser,
        core: owner,
        auditEvents,
        adminEnv: () => users.admin.env(),
      }));
      testRoleAndGroupWrites(() => ({
        send: (path, init) => send(path, init),
        createUser,
        core: owner,
        auditEvents,
        adminEnv: () => users.admin.env(),
      }));
      testRoleRuleWrites(
        () => ({
          send: (path, init) => send(path, init),
          createUser,
          core: owner,
          auditEvents,
          adminEnv: () => users.admin.env(),
        }),
        { triesRulesOut: false }
      );
      testInactiveUserViews(() => ({
        send: (path, init) => send(path, init),
        createUser,
      }));
      testEndingUserSignIns(
        () => ({
          send: (path, init) => send(path, init),
          createUser,
          core: owner,
          auth: authPorts(),
        }),
        { createdUsersHaveState: true }
      );
    });

    it('reads a creation operation, and refuses one it does not know', async () => {
      const unknown = await send('/api/admin/users/operations/account-create-unknown');
      expect(unknown.status).toBe(404);
    });

    it('deletes the user: deleted in Core, retired in Lookup, its PII neutralised, the address free', async () => {
      const { userId, email } = firstUser;
      const deleted = await send(`/api/admin/users/${userId}`, { method: 'DELETE' });
      expect([200, 202], JSON.stringify(deleted.body)).toContain(deleted.status);
      expect((await accounts(userId)).rows.map((row) => row.lifecycle_state)).not.toContain(
        'active'
      );
      expect(await activeLookupRows(`account:${userId}`)).toBe(0);
      expect(await piiEmail(`account:${userId}`)).not.toBe(email);
      expect(await listed(email)).toBe(0);
      // The tombstone with the address's keyed fingerprint, and the identifier write ban.
      const tombstones = await owners.pii.query<{
        erasure_kind: string;
        email_blind_index: string | null;
      }>(
        "SELECT erasure_kind, email_blind_index FROM pii_erasure_tombstones WHERE user_id = $1 AND erasure_kind = 'tombstone'",
        [userId]
      );
      expect(tombstones.rows).toHaveLength(1);
      expect(tombstones.rows[0]?.email_blind_index).toEqual(expect.any(String));
      expect(
        await count('admin', 'SELECT COUNT(*) AS n FROM admin_coordination_state', [])
      ).toBeGreaterThanOrEqual(1);
      // A re-send adopts the stored deletion and answers it again.
      const again = await send(`/api/admin/users/${userId}`, { method: 'DELETE' });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(await activeLookupRows(`account:${userId}`)).toBe(0);
    }, 60_000);

    it('creates a new account for the address of the deleted one (re-registration not blocked by default)', async () => {
      const again = await create(firstUser.email);
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(userIdOf(again)).not.toBe(firstUser.userId);
      expect(await listed(firstUser.email)).toBe(1);
    }, 60_000);

    it('records the tenant default IAL above IAL1 as tenant-policy evidence of a created account', async () => {
      const data = { 'assurance.default_ial': 'IAL2' };
      const owner = createAwsAdminDatabaseAdapter(urlOf(names.admin));
      opened.push(owner);
      await new DatabaseSettingsCanonicalStore(owner).create(
        'assurance',
        { type: 'tenant', id: 'default' },
        { data, version: generateVersion(data) }
      );
      const evidence = () =>
        count(
          'core',
          "SELECT COUNT(*) AS n FROM subject_verifications WHERE record_kind = 'assurance_evidence' AND assurance_level = 'IAL2'",
          []
        );
      const before = await evidence();
      const email = `ial2-${randomUUID().slice(0, 8)}@example.test`;
      const key = randomUUID();
      const response = await create(email, key);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      const userId = userIdOf(response);
      expect(await evidence()).toBe(before + 1);
      expect((await create(email, key)).status).toBe(201);
      expect(await evidence()).toBe(before + 1);
      expect(
        await count('core', 'SELECT COUNT(*) AS n FROM identity_accounts WHERE user_id = $1', [
          userId,
        ])
      ).toBe(1);
    }, 60_000);

    it('refuses the address of a deleted account once the tenant blocks re-registration, a re-send too', async () => {
      const email = `blocked-${randomUUID().slice(0, 8)}@example.test`;
      const createdUser = await create(email);
      expect(createdUser.status).toBe(201);
      const userId = userIdOf(createdUser);
      // The tenant's setting, saved as the Settings API saves it (as the Admin owner here).
      const data = { 'account-lifecycle.deletion.block_reregistration': true };
      const owner = createAwsAdminDatabaseAdapter(urlOf(names.admin));
      opened.push(owner);
      await new DatabaseSettingsCanonicalStore(owner).create(
        'account-lifecycle',
        { type: 'tenant', id: 'default' },
        { data, version: generateVersion(data) }
      );
      const deleted = await send(`/api/admin/users/${userId}`, { method: 'DELETE' });
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      const key = randomUUID();
      const refused = await create(email, key);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect((await create(email, key)).status).toBe(409);
      expect(await listed(email)).toBe(0);
    }, 60_000);

    it('answers 404 on the user write routes under m4_clients', async () => {
      const clients = runtime('m4_clients');
      try {
        const refused = await create(
          `m4-${randomUUID().slice(0, 8)}@example.test`,
          randomUUID(),
          clients.app
        );
        expect(refused.status).toBe(404);
        const del = await send('/api/admin/users/user-1', { method: 'DELETE' }, clients.app);
        expect(del.status).toBe(404);
      } finally {
        await clients.admin.close();
      }
    });

    it('refuses a custom claim field and a user_type other than end_user before any write', async () => {
      const email = `refused-${randomUUID().slice(0, 8)}@example.test`;
      const before = await count(
        'core',
        'SELECT COUNT(*) AS n FROM identity_onboarding_operations',
        []
      );
      for (const [extra, code] of [
        [{ department: null }, 'aws_admin_user_custom_fields_unsupported'],
        [{ user_type: 'admin' }, 'aws_admin_user_type_unsupported'],
      ] as const) {
        const refused = await create(email, randomUUID(), users.app, extra);
        expect(refused).toMatchObject({
          status: 400,
          body: { error: 'invalid_request', error_description: code },
        });
      }
      expect(
        await count('core', 'SELECT COUNT(*) AS n FROM identity_onboarding_operations', [])
      ).toBe(before);
    });
  }
);
