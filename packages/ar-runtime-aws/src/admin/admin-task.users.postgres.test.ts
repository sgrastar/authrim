// The admin task's tick (spec S6 PR 2b 7.3) on real PostgreSQL Admin, Core, Lookup and PII
// databases, as the real least-privilege roles at the `users` profile (never an owner): the Admin
// runtime role and the Core, Lookup and PII writer roles, with the tick's own connections, each
// bounded by the 6.875 s statement timeout, and its cursors in the state database. Users are
// created and deleted through the real HTTP handlers (`m5_users`), with a failure injected at a
// stage so a request leaves work behind; the tick, through the task handler, finishes it:
//
// - creations stopped after their publication was armed (each publication stage), the routing
//   row then `succeeded` and the `account.created` lifecycle event `succeeded` with no plugin
//   target and no plugin hook row;
// - deletions stopped at each write statement of the deletion (the acceptance committed),
//   recovered from the state-DB cursor, a lost cursor included, and their removal rows removed;
// - an account deletion's removal row three hours old is removed, a creation row as old blocked;
// - the webhook snapshot prune of an expired e-mail value;
// - two overlapping ticks on one publication row.
//
// Every batch on these connections, HTTP and tick, is checked against the 8-statement bound that
// sizes the statement timeout (7.3). Control stays a SQLite stand-in.
// Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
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
import {
  createAwsAdminTaskDatabase,
  createAwsAdminTaskHandler,
  createAwsAdminTaskStateDb,
  type AwsAdminTaskOutcome,
} from './admin-task';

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
const TASK_EVENT = { authrimTask: 'admin-recovery', version: 1 };
/** The largest batch on the m5 paths (7.3): the statement timeout is sized for it. */
const MAX_BATCH_STATEMENTS = 8;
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
 * A failure injected on `side` for the next `times` matching statements (or batches): `throw`
 * (default) fails them; `hang` never answers (a killed function); `sleep` adds a 7.2 s statement to
 * a matching batch on the database itself.
 */
interface Fault {
  side: Family;
  match: RegExp | string;
  times: number;
  hits: number;
  mode?: 'throw' | 'hang' | 'sleep';
}

const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE|WITH)\b/iu.test(sql);
/** One statement's text, whitespace folded: the key of a write in the recorded deletion. */
const folded = (sql: string) => sql.replace(/\s+/gu, ' ').trim();

(databaseUrl ? describe : describe.skip)(
  'the admin task tick on PostgreSQL Admin, Core, Lookup and PII databases',
  () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const names = {
      admin: `authrim_admin_t5_${suffix}`,
      core: `authrim_core_t5_${suffix}`,
      lookup: `authrim_lookup_t5_${suffix}`,
      pii: `authrim_pii_t5_${suffix}`,
    } as const satisfies Record<Family, string>;
    const roles = {
      admin: `authrim_admin_t5_rt_${suffix}`,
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
    /** The largest batch seen on any connection of this file, and where. */
    const batches = { max: 0, over: [] as string[] };
    /** While set, every write statement (and batch) is recorded here, folded. */
    let recording: string[] | undefined;
    /** Every connection the task opened, with its options. */
    const taskConnections: Array<{ url: string; options: AwsAdminDatabaseOptions | undefined }> =
      [];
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
    const sideOf = (url: string): Family | undefined =>
      url === URLS.core
        ? 'core'
        : url === URLS.pii
          ? 'pii'
          : url === URLS.lookup
            ? 'lookup'
            : url === URLS.admin
              ? 'admin'
              : undefined;

    function inject(
      side: Family | undefined,
      sqls: string[],
      batch: boolean
    ): 'hang' | 'sleep' | undefined {
      if (batch) {
        if (sqls.length > batches.max) batches.max = sqls.length;
        if (sqls.length > MAX_BATCH_STATEMENTS)
          batches.over.push(`${side ?? '?'}:${sqls.length}:${folded(sqls[0] ?? '').slice(0, 60)}`);
      }
      if (!side) return undefined;
      if (recording && sqls.some(isWrite)) recording.push(`${side}\u0000${folded(sqls[0] ?? '')}`);
      const fault = faults.find(
        (item) =>
          item.side === side &&
          item.hits < item.times &&
          sqls.some((sql) =>
            typeof item.match === 'string'
              ? folded(sql) === item.match
              : item.match.test(folded(sql))
          )
      );
      if (!fault) return undefined;
      fault.hits += 1;
      const mode = fault.mode ?? 'throw';
      if (mode === 'throw') throw new Error(`injected_${side}_fault`);
      return mode;
    }
    const never = () => new Promise<never>(() => undefined);

    /** One connection; every batch checked against the bound, faults applied. */
    function connect(
      url: string,
      options: AwsAdminDatabaseOptions | undefined,
      open: (real: string) => ReturnType<typeof createAwsAdminDatabaseAdapter> = (real) =>
        createAwsAdminDatabaseAdapter(real, options)
    ) {
      if (url === URLS.control) return Object.assign(control, { close: async () => undefined });
      const adapter = open(realUrl(url));
      opened.push(adapter);
      const side = sideOf(url);
      return new Proxy(adapter, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          const method = value as (...args: unknown[]) => Promise<unknown>;
          if (key === 'batch')
            return async (statements: Array<{ sql: string }>, ...rest: unknown[]) => {
              const mode = inject(
                side,
                statements.map((statement) => statement.sql),
                true
              );
              if (mode === 'hang') return never();
              return method.call(
                target,
                mode === 'sleep'
                  ? [...statements, { sql: 'SELECT pg_sleep(7.2)', params: [] }]
                  : statements,
                ...rest
              );
            };
          if (key === 'query' || key === 'queryOne' || key === 'execute')
            return async (sql: string, ...rest: unknown[]) => {
              if (inject(side, [sql], false) === 'hang') return never();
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
      for (const file of ['schema.sql', 'account-auth-schema.sql'])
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

    function composition(
      profile: 'm0_setup' | 'm5_users',
      createDatabase: (
        url: string,
        options?: AwsAdminDatabaseOptions
      ) => DatabaseAdapter & {
        close(): Promise<void>;
      },
      adminUrl: string = URLS.admin
    ) {
      return createAwsFreshAdminRuntime({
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
      });
    }

    /** The HTTP side: the API function's composition. */
    function api(profile: 'm0_setup' | 'm5_users', adminUrl: string = URLS.admin) {
      const admin = composition(profile, connect, adminUrl);
      const { app } = createAwsSamlRuntime({
        tenants: [],
        platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
      });
      return { admin, app };
    }

    /**
     * One invocation of the task function: a new composition for the tick, every connection
     * opened as the task opens it (createAwsAdminTaskDatabase: bounded per statement), and
     * closed after it, through the real handler and the real tick.
     */
    const taskLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    async function tick(): Promise<AwsAdminTaskOutcome> {
      const handler = createAwsAdminTaskHandler({
        deploymentKind: 'fresh_environment',
        log: taskLog,
        async load() {
          // Every connection through the task function's own factory (lambda.ts), which bounds
          // each one whatever options the composition asks for.
          const admin = composition('m5_users', (url, options) => {
            taskConnections.push({ url, options });
            return connect(url, options, createAwsAdminTaskDatabase);
          });
          await admin.assertReady();
          return { tenantId: 'default', admin, state: stores.state, close: () => admin.close() };
        },
      });
      return handler(TASK_EVENT);
    }

    let cookie: string | undefined;
    let users: ReturnType<typeof api>;

    async function send(
      path: string,
      init: { method?: string; body?: unknown; anonymous?: boolean; idempotencyKey?: string } = {},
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

    const create = (email: string, key = randomUUID()) =>
      send('/api/admin/users', { body: { email, name: 'PG User' }, idempotencyKey: key });
    const remove = (userId: string) => send(`/api/admin/users/${userId}`, { method: 'DELETE' });
    const userIdOf = (response: { body: Record<string, unknown> }) =>
      ((response.body.user as { id?: string } | undefined)?.id ??
        (response.body.user_id as string | undefined)) as string;
    const count = async (family: Family, sql: string, values: unknown[]) =>
      Number((await owners[family].query<{ n: string }>(sql, values)).rows[0]?.n);
    const accountState = async (userId: string) =>
      (
        await owners.core.query<{ lifecycle_state: string; directory_publication_state: string }>(
          'SELECT lifecycle_state, directory_publication_state FROM identity_accounts WHERE user_id = $1',
          [userId]
        )
      ).rows[0];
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
    const routingRows = async (accountId: string, eventType: string) =>
      (
        await owners.core.query<{ id: string; status: string; last_error_code: string | null }>(
          `SELECT id, status, last_error_code FROM core_event_outbox
            WHERE outbox_kind = 'account_routing' AND subject_id = $1 AND event_type = $2
            ORDER BY id`,
          [accountId, eventType]
        )
      ).rows;
    const listed = async (email: string) => {
      const list = await send(`/api/admin/users?search=${encodeURIComponent(email)}&limit=50`);
      expect(list.status).toBe(200);
      return ((list.body.users ?? list.body.items ?? []) as Array<{ email?: string }>).filter(
        (user) => user.email === email
      ).length;
    };
    /** Makes the prepared removal rows of a deletion old enough for recovery (5 min). */
    const ageDeletion = (accountId: string) =>
      owners.core.query(
        `UPDATE core_event_outbox SET created_at = created_at - 600
          WHERE subject_id = $1 AND outbox_kind = 'account_routing' AND event_type = 'account_deleted'
            AND status = 'prepared'`,
        [accountId]
      );
    const preparedRemovals = (accountId: string) =>
      count(
        'core',
        `SELECT COUNT(*) AS n FROM core_event_outbox
          WHERE subject_id = $1 AND outbox_kind = 'account_routing' AND event_type = 'account_deleted'
            AND status = 'prepared'`,
        [accountId]
      );
    const completed = (outcome: AwsAdminTaskOutcome) => {
      expect(outcome.status).toBe('completed');
      return (outcome as { result: Record<string, { units: number; error?: string }> }).result;
    };
    /** Ticks until nothing is left to do (the lifecycle events of a publication come one pass later). */
    async function settle(times = 2) {
      for (let index = 0; index < times; index += 1) {
        const result = completed(await tick());
        for (const stage of ['prune', 'recovery', 'credential-publication', 'routing']) {
          expect(result, stage).toHaveProperty([stage]);
          expect(result[stage]?.error, `${stage} ${JSON.stringify(result)}`).toBeUndefined();
        }
      }
    }

    /** A deleted account's end state: deleted in Core, retired in Lookup, its PII neutralised. */
    async function expectDeleted(userId: string, email: string) {
      expect((await accountState(userId))?.lifecycle_state).toBe('deleted');
      expect(await activeLookupRows(`account:${userId}`)).toBe(0);
      expect(await piiEmail(`account:${userId}`)).not.toBe(email);
      for (const row of await routingRows(`account:${userId}`, 'account_deleted'))
        expect(row.status, row.id).toBe('succeeded');
      expect(await listed(email)).toBe(0);
    }

    it('signs in the first administrator', async () => {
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
      const setup = api('m0_setup', URLS.owner);
      const passkey = await createSoftwarePasskey(ADMIN);
      const options = await send(
        '/api/admin/setup-token/passkey/options',
        { body: { token: TOKEN, rp_id: RP_ID }, anonymous: true },
        setup.app
      );
      const registration = options.body.options as { challenge: string; user: { id: string } };
      const done = await send(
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
      expect(done.status).toBe(200);
      await setup.admin.close();
      users = api('m5_users');
      await expect(users.admin.assertReady()).resolves.toBeUndefined();
      const signIn = await send('/api/admin/auth/passkey/options', { body: {}, anonymous: true });
      const challenge = (signIn.body.options as { challenge: string }).challenge;
      const verified = await send('/api/admin/auth/passkey/verify', {
        body: {
          challengeId: signIn.body.challengeId,
          credential: await passkey.assert(challenge, registration.user.id),
        },
        anonymous: true,
      });
      expect(verified).toMatchObject({ status: 200, body: { verified: true } });
      cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
      expect(cookie).toBeDefined();
    }, 120_000);

    it('opens every connection of a tick with the statement bound, the state database too, and reads the real grants', async () => {
      taskConnections.length = 0;
      const outcome = await tick();
      expect(completed(outcome)).toMatchObject({ unfinished_repeats: 0 });
      // Admin, Core, PII, the publication Core, Lookup (and the Control stand-in).
      expect(new Set(taskConnections.map((item) => item.url))).toEqual(
        new Set([URLS.admin, URLS.core, URLS.pii, URLS.lookup, URLS.control])
      );
      // The task factory bounds the Admin connection as well, which the API composition does not
      // ask for (the composition's own options are ignored).
      expect(taskConnections.find((item) => item.url === URLS.admin)?.options).toBeUndefined();
      expect(AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS).toBe(6875);
      const state = createAwsAdminTaskStateDb(urlOf(names.admin));
      try {
        const shown = await state.query<{ statement_timeout: string }>(
          'SHOW statement_timeout',
          []
        );
        expect(shown.rows[0]?.statement_timeout).toBe('6875ms');
      } finally {
        await state.end();
      }
      // The tick's Admin connection: bounded as well (spec 7.3, task function).
      const adminTask = createAwsAdminTaskDatabase(urlOf(names.admin, roles.admin));
      try {
        await expect(adminTask.query('SELECT pg_sleep(8)', [])).rejects.toThrow(
          /statement timeout/u
        );
      } finally {
        await adminTask.close();
      }
    }, 60_000);

    it.each([
      ['the Lookup publication insert', 'lookup', /INSERT INTO lookup_identifiers/u],
      ['the Lookup activation', 'lookup', /UPDATE lookup_identifiers/u],
      [
        'the Core account activation',
        'core',
        /UPDATE identity_accounts SET directory_publication_state = 'active'\s/u,
      ],
    ] as const)(
      'publishes a creation whose request stopped at %s, and completes its lifecycle event with no plugin target',
      async (_stage, side, match) => {
        const email = `pub-${side}-${randomUUID().slice(0, 8)}@example.test`;
        const fault: Fault = { side, match, times: 50, hits: 0 };
        faults.push(fault);
        const response = await create(email);
        fault.times = fault.hits;
        expect(fault.hits, 'the fault was reached').toBeGreaterThanOrEqual(1);
        expect(response.status, JSON.stringify(response.body)).toBe(202);
        const operation = await owners.core.query<{ user_id: string; status: string }>(
          'SELECT user_id, status FROM identity_onboarding_operations WHERE operation_id = $1',
          [response.body.operation_id]
        );
        const userId = operation.rows[0]?.user_id;
        const accountId = `account:${userId}`;
        expect((await routingRows(accountId, 'account_created')).map((row) => row.status)).toEqual([
          'pending',
        ]);
        await settle();
        expect(await accountState(userId)).toEqual({
          lifecycle_state: 'active',
          directory_publication_state: 'active',
        });
        expect((await routingRows(accountId, 'account_created')).map((row) => row.status)).toEqual([
          'succeeded',
        ]);
        expect(await activeLookupRows(accountId)).toBeGreaterThanOrEqual(1);
        expect(await piiEmail(accountId)).toBe(email);
        expect(await listed(email)).toBe(1);
        const events = await owners.core.query<{ status: string; metadata_json: string | null }>(
          `SELECT status, metadata_json FROM core_event_outbox
            WHERE outbox_kind = 'account_lifecycle' AND subject_id = $1`,
          [accountId]
        );
        expect(events.rows).toEqual([
          { status: 'succeeded', metadata_json: JSON.stringify({ plugin_targets: [] }) },
        ]);
        expect(
          await count(
            'core',
            "SELECT COUNT(*) AS n FROM core_event_outbox WHERE outbox_kind = 'plugin_hook'",
            []
          )
        ).toBe(0);
        // The creation read: succeeded.
        const read = await send(
          `/api/admin/users/operations/${String(response.body.operation_id)}`
        );
        expect(read.status).toBe(200);
      },
      90_000
    );

    /** The write statements of one deletion, recorded from a fault-free delete. */
    let deletionWrites: string[] = [];

    it('records the write statements of a deletion (fault-free), which the tick then has nothing to do for', async () => {
      const email = `record-${randomUUID().slice(0, 8)}@example.test`;
      const createdUser = await create(email);
      expect(createdUser.status).toBe(201);
      const userId = userIdOf(createdUser);
      recording = [];
      const deleted = await remove(userId);
      const recorded = recording;
      recording = undefined;
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      await expectDeleted(userId, email);
      deletionWrites = [...new Set(recorded)];
      expect(deletionWrites.length).toBeGreaterThanOrEqual(10);
      await settle(1);
    }, 60_000);

    it('recovers a deletion stopped at each of its write statements, from the state-database cursor', async () => {
      const stopped: string[] = [];
      for (const write of deletionWrites) {
        const [side, sql] = write.split('\u0000') as [Family, string];
        const email = `del-${randomUUID().slice(0, 8)}@example.test`;
        const createdUser = await create(email);
        expect(createdUser.status).toBe(201);
        const userId = userIdOf(createdUser);
        const accountId = `account:${userId}`;
        const fault: Fault = { side, match: sql, times: 50, hits: 0 };
        faults.push(fault);
        const response = await remove(userId);
        fault.times = fault.hits;
        if (fault.hits === 0 || (await preparedRemovals(accountId)) === 0) {
          // Stopped before the acceptance committed (nothing to recover: the account is as it
          // was), or the statement did not run for this account; a delete re-send finishes it.
          if ((await accountState(userId))?.lifecycle_state === 'active') {
            expect(await activeLookupRows(accountId)).toBeGreaterThanOrEqual(1);
          }
          const again = await remove(userId);
          expect([200, 202], JSON.stringify(again.body)).toContain(again.status);
          await settle(1);
          continue;
        }
        stopped.push(sql.slice(0, 50));
        expect([202, 500, 503], `${sql} ${JSON.stringify(response.body)}`).toContain(
          response.status
        );
        await ageDeletion(accountId);
        await settle();
        try {
          await expectDeleted(userId, email);
        } catch (error) {
          throw new Error(`not recovered after a stop at: ${sql}\n${String(error)}`);
        }
      }
      // The acceptance committed before most of the deletion's writes.
      expect(stopped.length).toBeGreaterThanOrEqual(5);
    }, 900_000);

    it('recovers a deletion when the cursor was lost (the pass restarts)', async () => {
      const email = `lost-${randomUUID().slice(0, 8)}@example.test`;
      const createdUser = await create(email);
      const userId = userIdOf(createdUser);
      const fault: Fault = {
        side: 'core',
        match: /UPDATE core_event_outbox SET status = 'pending'/u,
        times: 50,
        hits: 0,
      };
      faults.push(fault);
      await remove(userId);
      fault.times = fault.hits;
      expect(fault.hits).toBeGreaterThanOrEqual(1);
      expect(await preparedRemovals(`account:${userId}`)).toBeGreaterThanOrEqual(1);
      await ageDeletion(`account:${userId}`);
      // A cursor past this account's row, then lost: deleted from the state database.
      await statePool.query(
        "DELETE FROM authrim_aws_transient_state WHERE tenant_id = 'default' AND id LIKE 'admin-task:%'"
      );
      await settle();
      await expectDeleted(userId, email);
      // The tick saved its cursors again (30-day entries in the state database).
      const saved = await statePool.query<{ id: string; ttl: string }>(
        `SELECT id, expires_at_ms - created_at_ms AS ttl FROM authrim_aws_transient_state
          WHERE tenant_id = 'default' AND kind = 'kv' AND id LIKE 'admin-task:%' ORDER BY id`
      );
      expect(saved.rows.map((row) => row.id)).toEqual(
        expect.arrayContaining([
          'admin-task:account_deletion_recovery_cursor',
          'admin-task:account_webhook_snapshot_prune:default:PLATFORM_TDB_PII_DEFAULT',
          'admin-task:admin_task_unit',
        ])
      );
      for (const row of saved.rows) expect(Number(row.ttl)).toBe(30 * 24 * 60 * 60 * 1000);
    }, 120_000);

    it('removes an account deletion accepted three hours ago, and blocks a creation row as old', async () => {
      // A deletion whose removal failed in the request (its row left pending), accepted 3 h ago.
      const email = `old-del-${randomUUID().slice(0, 8)}@example.test`;
      const createdUser = await create(email);
      const userId = userIdOf(createdUser);
      const accountId = `account:${userId}`;
      // The removal batch (it starts with the bucket counter update).
      const removal: Fault = {
        side: 'lookup',
        match:
          /^UPDATE lookup_bucket_counters SET estimated_active_identifier_count = CASE WHEN estimated_active_identifier_count > 0 THEN estimated_active_identifier_count - 1/u,
        times: 50,
        hits: 0,
      };
      faults.push(removal);
      const deleted = await remove(userId);
      removal.times = removal.hits;
      expect(removal.hits, 'the removal was attempted').toBeGreaterThanOrEqual(1);
      // The deletion itself is done; its routing removal is left for the scheduler.
      expect([200, 202], JSON.stringify(deleted.body)).toContain(deleted.status);
      expect(await activeLookupRows(accountId)).toBeGreaterThanOrEqual(1);
      await owners.core.query(
        `UPDATE core_event_outbox SET created_at = created_at - 10800, next_attempt_at = NULL,
                status = CASE WHEN status = 'retry' THEN 'pending' ELSE status END
          WHERE subject_id = $1 AND outbox_kind = 'account_routing' AND event_type = 'account_deleted'`,
        [accountId]
      );
      // A creation whose publication failed in the request, 3 h ago.
      const late = `old-pub-${randomUUID().slice(0, 8)}@example.test`;
      const publication: Fault = {
        side: 'lookup',
        match: /INSERT INTO lookup_identifiers/u,
        times: 50,
        hits: 0,
      };
      faults.push(publication);
      const pending = await create(late);
      publication.times = publication.hits;
      expect(pending.status).toBe(202);
      const lateUser = (
        await owners.core.query<{ user_id: string }>(
          'SELECT user_id FROM identity_onboarding_operations WHERE operation_id = $1',
          [pending.body.operation_id]
        )
      ).rows[0]?.user_id;
      await owners.core.query(
        `UPDATE core_event_outbox SET created_at = created_at - 10800
          WHERE subject_id = $1 AND outbox_kind = 'account_routing' AND event_type = 'account_created'`,
        [`account:${lateUser}`]
      );
      await settle(1);
      await expectDeleted(userId, email);
      expect(await routingRows(`account:${lateUser}`, 'account_created')).toEqual([
        expect.objectContaining({
          status: 'blocked',
          last_error_code: 'directory_routing_retry_budget_exhausted',
        }),
      ]);
      expect(
        (
          await owners.core.query<{ status: string }>(
            'SELECT status FROM identity_onboarding_operations WHERE operation_id = $1',
            [pending.body.operation_id]
          )
        ).rows[0]?.status
      ).toBe('blocked');
    }, 120_000);

    it('nulls an expired webhook e-mail snapshot', async () => {
      const email = `snap-${randomUUID().slice(0, 8)}@example.test`;
      const createdUser = await create(email);
      const accountId = `account:${userIdOf(createdUser)}`;
      const expired = JSON.stringify({
        evt_1: {
          account_id: accountId,
          event_type: 'account.updated',
          registration_state: 'registered',
          email_before_json: '"before@example.test"',
          email_after_json: '"after@example.test"',
          created_at: 1,
          expires_at: 2,
        },
      });
      await owners.pii.query(
        'UPDATE account_pii_records SET webhook_snapshot_json = $1 WHERE account_id = $2',
        [expired, accountId]
      );
      // The prune's pass may start past this account (its cursor): a lost cursor starts over.
      await statePool.query(
        "DELETE FROM authrim_aws_transient_state WHERE id = 'admin-task:account_webhook_snapshot_prune:default:PLATFORM_TDB_PII_DEFAULT'"
      );
      await settle(1);
      const row = await owners.pii.query<{ webhook_snapshot_json: string }>(
        'SELECT webhook_snapshot_json FROM account_pii_records WHERE account_id = $1',
        [accountId]
      );
      const snapshot = JSON.parse(row.rows[0]?.webhook_snapshot_json ?? '{}') as Record<
        string,
        { email_before_json: unknown; email_after_json: unknown }
      >;
      expect(snapshot.evt_1).toMatchObject({ email_before_json: null, email_after_json: null });
    }, 60_000);

    /** Unfinished-unit reports before the overlapping ticks (which may see each other's record). */
    let unfinishedBeforeOverlap = -1;
    const unfinishedReports = () =>
      taskLog.error.mock.calls.filter((call) => call[0] === 'admin_task_unit_unfinished').length;

    it('lets two overlapping ticks share one publication row: published once, both complete', async () => {
      unfinishedBeforeOverlap = unfinishedReports();
      const email = `overlap-${randomUUID().slice(0, 8)}@example.test`;
      const fault: Fault = {
        side: 'lookup',
        match: /INSERT INTO lookup_identifiers/u,
        times: 50,
        hits: 0,
      };
      faults.push(fault);
      const response = await create(email);
      fault.times = fault.hits;
      expect(response.status).toBe(202);
      const [a, b] = await Promise.all([tick(), tick()]);
      for (const outcome of [a, b]) {
        const result = completed(outcome);
        expect(result.routing?.error).toBeUndefined();
      }
      await settle(1);
      const userId = (
        await owners.core.query<{ user_id: string }>(
          'SELECT user_id FROM identity_onboarding_operations WHERE operation_id = $1',
          [response.body.operation_id]
        )
      ).rows[0]?.user_id;
      const accountId = `account:${userId}`;
      expect((await routingRows(accountId, 'account_created')).map((row) => row.status)).toEqual([
        'succeeded',
      ]);
      expect(await accountState(userId)).toEqual({
        lifecycle_state: 'active',
        directory_publication_state: 'active',
      });
      expect(
        await count(
          'lookup',
          'SELECT COUNT(*) AS n FROM lookup_identifiers WHERE account_id = $1',
          [accountId]
        )
      ).toBe(await activeLookupRows(accountId));
      expect(await listed(email)).toBe(1);
    }, 90_000);

    it('completes a publication row whose tick was killed mid-row, on the next tick after its 120 s lease (7.3a (f))', async () => {
      const email = `killed-${randomUUID().slice(0, 8)}@example.test`;
      const request: Fault = {
        side: 'lookup',
        match: /INSERT INTO lookup_identifiers/u,
        times: 50,
        hits: 0,
      };
      faults.push(request);
      const response = await create(email);
      request.times = request.hits;
      expect(response.status).toBe(202);
      const userId = (
        await owners.core.query<{ user_id: string }>(
          'SELECT user_id FROM identity_onboarding_operations WHERE operation_id = $1',
          [response.body.operation_id]
        )
      ).rows[0]?.user_id;
      const accountId = `account:${userId}`;
      // The tick stops answering inside the row's publication (the function is killed there).
      const kill: Fault = {
        side: 'lookup',
        match: /INSERT INTO lookup_identifiers/u,
        times: 1,
        hits: 0,
        mode: 'hang',
      };
      faults.push(kill);
      void tick();
      await vi.waitFor(() => expect(kill.hits).toBe(1), { timeout: 30_000, interval: 50 });
      const [leased] = await routingRows(accountId, 'account_created');
      expect(leased?.status).toBe('leased');
      // Within the lease, the next tick leaves the row alone, and reports the killed tick's
      // routing unit that never finished (7.3a (h) on the real tick).
      expect(completed(await tick()).unfinished_repeats).toBe(1);
      expect((await routingRows(accountId, 'account_created'))[0]?.status).toBe('leased');
      // 120 s later (the lease moved back instead of waiting), the next tick completes it.
      await owners.core.query(
        `UPDATE core_event_outbox SET lease_expires_at = lease_expires_at - 121
          WHERE subject_id = $1 AND outbox_kind = 'account_routing' AND status = 'leased'`,
        [accountId]
      );
      expect(completed(await tick()).unfinished_repeats).toBe(0);
      await settle(1);
      expect((await routingRows(accountId, 'account_created')).map((row) => row.status)).toEqual([
        'succeeded',
      ]);
      expect(await accountState(userId)).toEqual({
        lifecycle_state: 'active',
        directory_publication_state: 'active',
      });
      expect(await listed(email)).toBe(1);
    }, 120_000);

    it('aborts the whole PII erasure batch when one statement takes 7.2 s, and completes the deletion on the next tick (7.3a (i))', async () => {
      const email = `slow-${randomUUID().slice(0, 8)}@example.test`;
      const createdUser = await create(email);
      const userId = userIdOf(createdUser);
      const accountId = `account:${userId}`;
      // The request stops after its acceptance, before the PII erasure.
      const request: Fault = {
        side: 'pii',
        match: /INSERT INTO pii_erasure_tombstones/u,
        times: 50,
        hits: 0,
      };
      faults.push(request);
      await remove(userId);
      request.times = request.hits;
      expect(request.hits).toBeGreaterThanOrEqual(1);
      await ageDeletion(accountId);
      const tombstones = () =>
        count('pii', 'SELECT COUNT(*) AS n FROM pii_erasure_tombstones WHERE user_id = $1', [
          userId,
        ]);
      expect(await tombstones()).toBe(0);
      // The tick's erasure batch with one 7.2 s statement on the database: the statement bound
      // aborts it whole.
      const slow: Fault = {
        side: 'pii',
        match: /INSERT INTO pii_erasure_tombstones/u,
        times: 1,
        hits: 0,
        mode: 'sleep',
      };
      faults.push(slow);
      const first = completed(await tick());
      expect(slow.hits).toBe(1);
      expect(first.recovery?.error).toBeUndefined();
      expect(await tombstones()).toBe(0);
      expect(await piiEmail(accountId)).toBe(email);
      expect((await accountState(userId))?.lifecycle_state).not.toBe('deleted');
      // The next tick completes it.
      await settle();
      await expectDeleted(userId, email);
      expect(await tombstones()).toBeGreaterThanOrEqual(1);
    }, 120_000);

    it('ran no batch of more than 8 statements on these paths (the statement bound relies on it)', () => {
      expect(batches.over).toEqual([]);
      expect(batches.max).toBeGreaterThanOrEqual(2);
      expect(batches.max).toBeLessThanOrEqual(MAX_BATCH_STATEMENTS);
      // No tick reported a unit it could not finish, before the overlapping pair (two ticks at
      // once see each other's unit record: production runs one at a time, reserved concurrency 1).
      expect(unfinishedBeforeOverlap).toBe(0);
    });

    it('commits a batch of 8 statements of 6.575 s each, and aborts one with a 7.2 s statement whole (7.3 test (i))', async () => {
      const writer = createAwsAdminTaskDatabase(urlOf(names.admin));
      opened.push(writer);
      await owners.admin.query('CREATE TABLE IF NOT EXISTS batch_probe (id text PRIMARY KEY)');
      await writer.batch([
        { sql: "INSERT INTO batch_probe (id) VALUES ('committed')", params: [] },
        ...Array.from({ length: 7 }, () => ({ sql: 'SELECT pg_sleep(6.575)', params: [] })),
      ]);
      await expect(
        writer.batch([
          { sql: "INSERT INTO batch_probe (id) VALUES ('aborted')", params: [] },
          { sql: 'SELECT pg_sleep(7.2)', params: [] },
        ])
      ).rejects.toThrow(/statement timeout/u);
      expect(
        (await owners.admin.query<{ id: string }>('SELECT id FROM batch_probe ORDER BY id')).rows
      ).toEqual([{ id: 'committed' }]);
    }, 120_000);
  }
);
