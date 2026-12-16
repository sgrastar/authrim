// The admin user update, suspend, lock and activate of a fresh environment composed for user
// writes (`m5_users`, `read_write`, spec S6 PR 3), and the admin task's audit settlement stage, on
// real PostgreSQL Admin, Core, Lookup and PII databases, as the real least-privilege roles at the
// `users` profile (never an owner): the Admin runtime role and the Core, Lookup and PII writer
// roles, with the real start-up grant checks. The task runs through its real handler with its own
// bounded connections. Checked here:
//
// - PUT /api/admin/users/:id with flags only, PII fields only, and both (the phone changed and
//   verified), each audited as one `user.updated` outcome, the lease released;
// - every AWS refusal (a custom claim field, `user_type`, an e-mail change, a tenant with an active
//   custom claim schema) before any write, and an unchanged e-mail passed through without an
//   identifier replacement;
// - a suspended user updated and still suspended; suspend → lock → activate, with
//   `reason_detail_stored: false`;
// - the settlement stage: a request whose Core unit arrives after the tick fenced its intent loses
//   (nothing applied, one outcome, recorded by the tick); a deletion whose outcome was never
//   recorded is settled from the account's own Core after its Lookup routing was retired;
// - a grant this change adds, revoked: the update fails (the test detects a missing grant);
// - every batch on these connections within the 8-statement bound that sizes the statement timeout.
//
// Control stays a SQLite stand-in. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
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
import { SqlLogIcebergRecordStore } from '@authrim/ar-lib-core/services/log-iceberg-store';
import { decryptLogIcebergRecord } from '@authrim/ar-lib-core/services/log-iceberg-record';
import {
  decodeLogIcebergRow,
  decryptProtectedLogIcebergDetail,
} from '@authrim/ar-lib-core/services/log-iceberg-row-codec';
import { createLogIcebergKeyResolver } from '@authrim/ar-lib-core/services/log-iceberg-keys';
import { awsAdminAuditLogStoreEnv, generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminDatabaseAdapter, type AwsAdminDatabaseOptions } from './admin-database';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';
import {
  createAwsAdminTaskDatabase,
  createAwsAdminTaskHandler,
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
/** The largest batch on the m5 paths (S6 PR 2b 7.3): the statement timeout is sized for it. */
const MAX_BATCH_STATEMENTS = 8;
/** A tick this far in the future finds every intent older than the 5-minute settle bound. */
const LATER_MS = 10 * 60_000;
const INTENT = 'account-lifecycle-intent:';
const OUTCOME = 'account-lifecycle-outcome:';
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
 * A fault on `side` for the next `times` matching batches (`batchOnly`) or statements: `throw`
 * fails them before they reach the database; `hold` waits at `gate` first (`arrived` resolves when
 * the first one gets there). `params` narrows the match to statements with such a parameter.
 */
interface Fault {
  side: Family;
  match: RegExp;
  params?: (value: unknown) => boolean;
  batchOnly?: boolean;
  times: number;
  hits: number;
  mode: 'throw' | { gate: Promise<void>; arrived: () => void };
}

const folded = (sql: string) => sql.replace(/\s+/gu, ' ').trim();
/** node-pg returns BIGINT as a string: every number read back goes through this. */
const int = (value: unknown) => (value === null || value === undefined ? null : Number(value));

(databaseUrl ? describe : describe.skip)(
  'user update, suspend, lock and activate, and the audit settlement stage, on PostgreSQL',
  () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const names = {
      admin: `authrim_admin_u6_${suffix}`,
      core: `authrim_core_u6_${suffix}`,
      lookup: `authrim_lookup_u6_${suffix}`,
      pii: `authrim_pii_u6_${suffix}`,
    } as const satisfies Record<Family, string>;
    const roles = {
      admin: `authrim_admin_u6_rt_${suffix}`,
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
    /** Every permission error any connection of this file met (none expected). */
    const denied: string[] = [];
    const batches = { max: 0, over: [] as string[] };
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
      url === URLS.core || url === URLS.coreReader
        ? 'core'
        : url === URLS.pii || url === URLS.piiReader
          ? 'pii'
          : url === URLS.lookup
            ? 'lookup'
            : url === URLS.admin
              ? 'admin'
              : undefined;

    async function inject(
      side: Family | undefined,
      statements: Array<{ sql: string; params?: unknown[] }>,
      batch: boolean
    ) {
      if (batch) {
        if (statements.length > batches.max) batches.max = statements.length;
        if (statements.length > MAX_BATCH_STATEMENTS)
          batches.over.push(
            `${side ?? '?'}:${statements.length}:${folded(statements[0]?.sql ?? '').slice(0, 60)}`
          );
      }
      if (!side) return;
      const fault = faults.find(
        (item) =>
          item.side === side &&
          item.hits < item.times &&
          (!item.batchOnly || batch) &&
          statements.some(
            (statement) =>
              item.match.test(folded(statement.sql)) &&
              (!item.params || (statement.params ?? []).some((value) => item.params?.(value)))
          )
      );
      if (!fault) return;
      fault.hits += 1;
      if (fault.mode === 'throw') throw new Error(`injected_${side}_fault`);
      fault.mode.arrived();
      await fault.mode.gate;
    }

    const noteDenied = (error: unknown) => {
      if (error instanceof Error && /permission denied/u.test(error.message))
        denied.push(error.message);
      throw error;
    };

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
            return async (
              statements: Array<{ sql: string; params?: unknown[] }>,
              ...rest: unknown[]
            ) => {
              await inject(side, statements, true);
              return method.call(target, statements, ...rest).catch(noteDenied);
            };
          if (key === 'query' || key === 'queryOne' || key === 'execute')
            return async (sql: string, params?: unknown[], ...rest: unknown[]) => {
              await inject(side, [{ sql, params }], false);
              return method.call(target, sql, params, ...rest).catch(noteDenied);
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
      ) => DatabaseAdapter & { close(): Promise<void> },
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

    function api(profile: 'm0_setup' | 'm5_users', adminUrl: string = URLS.admin) {
      const admin = composition(profile, connect, adminUrl);
      const { app } = createAwsSamlRuntime({
        tenants: [],
        platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
      });
      return { admin, app };
    }

    const taskLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    /**
     * One invocation of the task function through its real handler, its connections opened as the
     * task opens them; `laterMs` runs the tick's clock ahead, so intents count as old enough.
     */
    async function tick(laterMs = 0): Promise<AwsAdminTaskOutcome> {
      const handler = createAwsAdminTaskHandler({
        deploymentKind: 'fresh_environment',
        log: taskLog,
        nowMs: () => Date.now() + laterMs,
        async load() {
          const admin = composition('m5_users', (url, options) =>
            connect(url, options, createAwsAdminTaskDatabase)
          );
          await admin.assertReady();
          return { tenantId: 'default', admin, state: stores.state, close: () => admin.close() };
        },
        async tick(input) {
          const { runAwsAdminTaskTick } = await import('@authrim/ar-management/aws-admin-api');
          return (await runAwsAdminTaskTick({
            env: input.admin.env(),
            tenantId: input.tenantId,
            state: input.state,
            startedAtMs: input.startedAtMs,
            log: input.log,
            nowMs: () => Date.now() + laterMs,
          })) as unknown as Record<string, unknown>;
        },
      });
      return handler(TASK_EVENT);
    }
    const completed = (outcome: AwsAdminTaskOutcome) => {
      expect(outcome.status).toBe('completed');
      return (
        outcome as {
          result: Record<string, { units: number; failed: number; error?: string }>;
        }
      ).result;
    };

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

    const update = (userId: string, body: unknown) =>
      send(`/api/admin/users/${userId}`, { method: 'PUT', body });
    const transition = (userId: string, action: string, body: Record<string, unknown>) =>
      send(`/api/admin/users/${userId}/${action}`, { body });
    const count = async (family: Family, sql: string, values: unknown[]) =>
      Number((await owners[family].query<{ n: string }>(sql, values)).rows[0]?.n);

    async function createUser(prefix: string, extra: Record<string, unknown> = {}) {
      const email = `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
      const response = await send('/api/admin/users', {
        body: { email, name: 'PG User', ...extra },
        idempotencyKey: randomUUID(),
      });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      const userId = (response.body.user as { id: string }).id;
      expect(userId).toEqual(expect.any(String));
      return { userId, email };
    }

    /** The Core account row, numbers normalised. */
    async function account(userId: string) {
      const row = (
        await owners.core.query<Record<string, unknown>>(
          `SELECT lifecycle_state, metadata_json, email_verified, phone_number_verified,
                  pii_field_keys_json
             FROM identity_accounts WHERE user_id = $1`,
          [userId]
        )
      ).rows[0];
      if (!row) return null;
      return {
        lifecycle_state: row.lifecycle_state as string,
        metadata: JSON.parse((row.metadata_json as string | null) ?? '{}') as Record<
          string,
          unknown
        >,
        email_verified: int(row.email_verified),
        phone_number_verified: int(row.phone_number_verified),
        pii_field_keys: JSON.parse((row.pii_field_keys_json as string | null) ?? '[]') as string[],
      };
    }

    /** The PII record, the version normalised; `text` is the whole row, for value checks. */
    async function pii(userId: string) {
      const row = (
        await owners.pii.query<Record<string, unknown>>(
          'SELECT * FROM account_pii_records WHERE account_id = $1',
          [`account:${userId}`]
        )
      ).rows[0];
      return row
        ? {
            email: row.email as string | null,
            phone_number: row.phone_number as string | null,
            version: int(row.version),
            text: JSON.stringify({ ...row, version: int(row.version) }),
          }
        : null;
    }
    /** The profile values of the PII record (not its schema-managed copies or bookkeeping). */
    const profileOf = (record: Awaited<ReturnType<typeof pii>>) => {
      if (!record) return null;
      const row = JSON.parse(record.text) as Record<string, unknown>;
      return {
        email: row.email,
        phone_number: row.phone_number,
        preferred_username: row.preferred_username,
        display_name: row.display_name,
        claims_json: row.claims_json,
      };
    };
    const profileValues = async (userId: string) => profileOf(await pii(userId));
    const lookupRows = (userId: string) =>
      count('lookup', 'SELECT COUNT(*) AS n FROM lookup_identifiers WHERE account_id = $1', [
        `account:${userId}`,
      ]);

    const phoneContact = async (userId: string) =>
      (
        await owners.core.query<{ verification_state: string; lifecycle_state: string }>(
          `SELECT verification_state, lifecycle_state FROM contact_points
            WHERE id = $1`,
          [`contact:${userId}:phone`]
        )
      ).rows[0] ?? null;

    /** The lifecycle audit receipts of one account: intents and outcomes (IDs only). */
    async function lifecycleAudit(userId: string) {
      const ids = (
        await owners.admin.query<{ id: string }>(
          `SELECT id FROM admin_audit_log WHERE event_kind = 'receipt' AND (id LIKE $1 OR id LIKE $2)
            ORDER BY id`,
          [`${INTENT}${userId}:%`, `${OUTCOME}${userId}:%`]
        )
      ).rows.map((row) => row.id);
      const intents = ids.filter((id) => id.startsWith(INTENT));
      const outcomes = ids.filter((id) => id.startsWith(OUTCOME));
      return {
        intents,
        outcomes,
        pending: intents.filter((id) => !outcomes.includes(`${OUTCOME}${id.slice(INTENT.length)}`)),
      };
    }

    /**
     * The full metadata of one admin audit record, from its protected detail in the log store (the
     * AWS profile has no detail route; the list shows the inline actor fields only).
     */
    async function auditDetailMetadata(eventId: string): Promise<Record<string, unknown> | null> {
      const head = (
        await owners.admin.query<{ tenant_id: string; tenant_key: string }>(
          `SELECT tenant_id, tenant_key FROM log_iceberg_records
            WHERE record_kind = 'record' AND source_dataset = 'admin.admin_audit_log' AND event_id = $1`,
          [eventId]
        )
      ).rows[0];
      if (!head) return null;
      const adapter = createAwsAdminDatabaseAdapter(realUrl(URLS.admin));
      try {
        const scope = {
          tenantId: head.tenant_id,
          tenantKey: head.tenant_key,
          sourceDataset: 'admin.admin_audit_log',
        };
        const [record] = await new SqlLogIcebergRecordStore(adapter).readTenant({
          ...scope,
          now: Date.now(),
          eventId,
        });
        if (!record) return null;
        const resolveKeys = createLogIcebergKeyResolver(awsAdminAuditLogStoreEnv(store));
        const body = await decryptLogIcebergRecord(
          record,
          { tenantKey: scope.tenantKey, sourceDataset: scope.sourceDataset, eventId },
          async (version) => resolveKeys(version)
        );
        decodeLogIcebergRow(body, scope.tenantId, eventId);
        const detail = await decryptProtectedLogIcebergDetail({
          record,
          body,
          resolveKeys: async (version) => resolveKeys(version),
        });
        return typeof detail?.metadata_json === 'string'
          ? (JSON.parse(detail.metadata_json) as Record<string, unknown>)
          : null;
      } finally {
        await adapter.close();
      }
    }

    /** The admin audit records of one account, as the audit list shows them. */
    async function auditRecords(userId: string) {
      const list = await send('/api/admin/admin-audit-log?limit=100&include_internal=true');
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      return (
        list.body.items as Array<{
          id: string;
          action: string;
          result: string;
          resource_id: string | null;
          metadata?: Record<string, unknown> | string | null;
        }>
      ).filter((item) => item.resource_id === userId);
    }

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
      // The real start-up grant checks of all four roles at `users`.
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

    it('updates the verification flags only: Core changed, the profile values untouched, one outcome, lease released', async () => {
      const { userId } = await createUser('flags');
      const before = await pii(userId);
      const response = await update(userId, { email_verified: true });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const after = await account(userId);
      expect(after?.email_verified).toBe(1);
      expect(after?.metadata).not.toHaveProperty('profile_update_lease');
      // The profile values are as they were. (The update refreshes the schema-managed copies of
      // the built-in profile values under its lease, so the record's version moves by one.)
      expect(await profileValues(userId)).toEqual(profileOf(before));
      expect((await pii(userId))?.version).toBe((before?.version ?? 0) + 1);
      const recorded = await lifecycleAudit(userId);
      expect(recorded.intents).toHaveLength(1);
      expect(recorded.pending).toEqual([]);
      const records = await auditRecords(userId);
      expect(
        records.filter((item) => item.action === 'user.updated' && item.result === 'success')
      ).toHaveLength(1);
    }, 60_000);

    it('updates PII fields only: one compare-and-set of the PII record, the references recomputed', async () => {
      const { userId } = await createUser('pii');
      const before = await pii(userId);
      const response = await update(userId, { name: 'Changed Name', nickname: 'nick' });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const after = await pii(userId);
      // Two writes of the record: U2's one compare-and-set, then the schema-managed copies' one
      // compare-and-set at the version U2 left (under the update's lease, after its intent).
      expect(after?.version).toBe((before?.version ?? 0) + 2);
      expect(after?.text).toContain('Changed Name');
      expect(after?.text).toContain('nick');
      expect((await account(userId))?.pii_field_keys).toEqual(
        expect.arrayContaining(['name', 'nickname'])
      );
      const read = await send(`/api/admin/users/${userId}`);
      expect(read.status).toBe(200);
      expect(read.body.user ?? read.body).toMatchObject({ name: 'Changed Name', nickname: 'nick' });
      expect((await lifecycleAudit(userId)).pending).toEqual([]);
    }, 60_000);

    it('updates flags and PII together: a changed phone made verified, its contact verified', async () => {
      const { userId } = await createUser('both');
      const response = await update(userId, {
        phone_number: '+15550100',
        phone_number_verified: true,
        given_name: 'Given',
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await pii(userId))?.phone_number).toBe('+15550100');
      const after = await account(userId);
      expect(after?.phone_number_verified).toBe(1);
      expect(after?.pii_field_keys).toEqual(expect.arrayContaining(['phone_number', 'given_name']));
      expect(await phoneContact(userId)).toEqual({
        verification_state: 'verified',
        lifecycle_state: 'active',
      });
      // A later change of the value alone leaves the phone unverified.
      const changed = await update(userId, { phone_number: '+15550101' });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect((await account(userId))?.phone_number_verified).toBe(0);
      expect((await phoneContact(userId))?.verification_state).toBe('unverified');
      expect((await lifecycleAudit(userId)).pending).toEqual([]);
    }, 60_000);

    it.each([
      [{ department: 'sales' }, 'aws_admin_user_custom_fields_unsupported'],
      [{ middle_name: 'M' }, 'aws_admin_user_custom_fields_unsupported'],
      [{ name: 'A', user_type: 'end_user' }, 'aws_admin_user_type_unsupported'],
      [{ email: 'changed@example.test' }, 'aws_admin_user_email_change_unsupported'],
    ] as const)(
      'refuses %j with %s before any write',
      async (body, code) => {
        const { userId } = await createUser('refused');
        const before = { account: await account(userId), pii: await pii(userId) };
        const refused = await update(userId, body);
        expect(refused).toMatchObject({
          status: 400,
          body: { error: 'invalid_request', error_description: code },
        });
        expect({ account: await account(userId), pii: await pii(userId) }).toEqual(before);
        expect((await lifecycleAudit(userId)).intents).toEqual([]);
      },
      60_000
    );

    it('passes an unchanged e-mail through without an identifier replacement', async () => {
      const { userId, email } = await createUser('same-email');
      const identifiers = await lookupRows(userId);
      const response = await update(userId, { email: email.toUpperCase(), name: 'Same Mail' });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await pii(userId))?.email).toBe(email);
      expect((await pii(userId))?.text).toContain('Same Mail');
      // No replacement: no Lookup row reserved for a new address.
      expect(await lookupRows(userId)).toBe(identifiers);
    }, 60_000);

    it('refuses every update while the tenant has an active custom claim schema', async () => {
      const { userId } = await createUser('schema');
      const before = { account: await account(userId), pii: await pii(userId) };
      const now = Date.now();
      await owners.core.query(
        `INSERT INTO custom_claim_schemas (id, tenant_id, field_key, display_label, created_at, updated_at)
         VALUES ('schema-department', 'default', 'department', 'Department', $1, $1)`,
        [now]
      );
      try {
        for (const body of [{ name: 'Blocked' }, { email_verified: true }]) {
          const refused = await update(userId, body);
          expect(refused).toMatchObject({
            status: 400,
            body: {
              error: 'invalid_request',
              error_description: 'aws_admin_user_custom_fields_unsupported',
            },
          });
        }
        expect({ account: await account(userId), pii: await pii(userId) }).toEqual(before);
        expect((await lifecycleAudit(userId)).intents).toEqual([]);
      } finally {
        await owners.core.query("DELETE FROM custom_claim_schemas WHERE id = 'schema-department'");
      }
      expect((await update(userId, { name: 'Allowed' })).status).toBe(200);
    }, 60_000);

    it('suspends, locks and activates a user, each audited, without storing reason_detail', async () => {
      const { userId } = await createUser('lifecycle');
      const steps = [
        ['suspend', { reason_code: 'policy_violation', duration_hours: 24 }, 'suspended'],
        ['lock', { reason_code: 'brute_force' }, 'locked'],
        ['activate', { reason_code: 'admin_action' }, 'active'],
      ] as const;
      for (const [action, body, state] of steps) {
        const response = await transition(userId, action, {
          ...body,
          reason_detail: 'free text that is never stored',
        });
        expect(response.status, `${action} ${JSON.stringify(response.body)}`).toBe(200);
        expect(response.body.reason_detail_stored).toBe(false);
        expect((await account(userId))?.lifecycle_state).toBe(state);
      }
      const recorded = await lifecycleAudit(userId);
      expect(recorded.intents).toHaveLength(3);
      expect(recorded.pending).toEqual([]);
      const actions = (await auditRecords(userId)).map((item) => item.action);
      for (const action of ['user.suspended', 'user.locked', 'user.activated'])
        expect(actions).toContain(action);
    }, 60_000);

    it('updates a suspended user, which stays suspended', async () => {
      const { userId } = await createUser('suspended');
      expect(
        (await transition(userId, 'suspend', { reason_code: 'policy_violation' })).status
      ).toBe(200);
      const response = await update(userId, { name: 'While Suspended', email_verified: true });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const after = await account(userId);
      expect(after?.lifecycle_state).toBe('suspended');
      expect(after?.email_verified).toBe(1);
      expect((await pii(userId))?.text).toContain('While Suspended');
    }, 60_000);

    it('lets the settlement stage fence an update whose Core unit comes later: the request loses', async () => {
      const { userId } = await createUser('race');
      const before = await account(userId);
      let arrived!: () => void;
      const atGate = new Promise<void>((resolveArrived) => (arrived = resolveArrived));
      let open!: () => void;
      const gate = new Promise<void>((resolveGate) => (open = resolveGate));
      // The update's Core unit (its batch carries the audit marker) waits at the gate.
      const hold: Fault = {
        side: 'core',
        match: /^INSERT INTO idempotency_records .* SELECT /u,
        batchOnly: true,
        times: 1,
        hits: 0,
        mode: { gate, arrived },
      };
      faults.push(hold);
      const pending = update(userId, { email_verified: true });
      await atGate;
      // The tick, ten minutes on: the intent is old enough, and its fence is written first.
      const result = completed(await tick(LATER_MS));
      expect(result.settlement?.error, JSON.stringify(result)).toBeUndefined();
      expect(result.settlement?.units).toBeGreaterThanOrEqual(1);
      open();
      const response = await pending;
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.error).toBe('user_update_not_applied');
      const after = await account(userId);
      expect(after?.email_verified).toBe(before?.email_verified);
      expect(after?.metadata).not.toHaveProperty('profile_update_lease');
      // One intent, one outcome (the tick's, which the request's own did not replace).
      const recorded = await lifecycleAudit(userId);
      expect(recorded.intents).toHaveLength(1);
      expect(recorded.outcomes).toHaveLength(1);
      expect(
        (await auditRecords(userId)).filter(
          (item) => item.action === 'user.updated' && item.result === 'success'
        )
      ).toEqual([]);
      // The tick's outcome keeps the intent's own action (read from its log store record), with
      // the update's phases: nothing after Core was attempted.
      const settledOutcome = (await auditRecords(userId)).find(
        (item) => item.id === recorded.outcomes[0]
      );
      expect(settledOutcome, JSON.stringify(await auditRecords(userId))).toMatchObject({
        action: 'user.updated',
        result: 'failure',
      });
      // Its phases are in the record's protected detail (the list shows the inline fields only).
      expect(await auditDetailMetadata(String(recorded.outcomes[0]))).toMatchObject({
        reconciled: true,
        phases: {
          core: 'not_applied',
          pii: 'not_attempted',
          references: 'not_attempted',
          copies: 'not_attempted',
        },
      });
    }, 120_000);

    it('settles a deletion whose outcome was never recorded, from its Core after its routing was retired', async () => {
      const { userId } = await createUser('deleted');
      // Every outcome record of this account fails during the request (an Admin database that
      // stopped answering after the acceptance).
      const lost: Fault = {
        side: 'admin',
        match: /./u,
        params: (value) => typeof value === 'string' && value.startsWith(`${OUTCOME}${userId}:`),
        batchOnly: false,
        times: 1_000,
        hits: 0,
        mode: 'throw',
      };
      faults.push(lost);
      const deleted = await send(`/api/admin/users/${userId}`, { method: 'DELETE' });
      lost.times = lost.hits;
      expect(lost.hits, 'an outcome was attempted').toBeGreaterThanOrEqual(1);
      expect([200, 202, 500, 503], JSON.stringify(deleted.body)).toContain(deleted.status);
      // Finish the deletion (recovery and routing) at the real time, its removal rows made old
      // enough for recovery; the intents stay too new for the settlement stage.
      await owners.core.query(
        `UPDATE core_event_outbox SET created_at = created_at - 600
          WHERE subject_id = $1 AND outbox_kind = 'account_routing' AND status = 'prepared'`,
        [`account:${userId}`]
      );
      for (let index = 0; index < 3; index += 1) {
        const result = completed(await tick());
        expect(result.settlement?.units, JSON.stringify(result)).toBe(0);
      }
      expect((await account(userId))?.lifecycle_state).toBe('deleted');
      // Its routing is retired: no active Lookup row names it.
      expect(
        await count(
          'lookup',
          "SELECT COUNT(*) AS n FROM lookup_identifiers WHERE account_id = $1 AND lifecycle_state = 'active' AND runtime_route_status = 'active'",
          [`account:${userId}`]
        )
      ).toBe(0);
      const before = await lifecycleAudit(userId);
      expect(before.pending.length).toBeGreaterThanOrEqual(1);
      const result = completed(await tick(LATER_MS));
      expect(result.settlement?.error, JSON.stringify(result)).toBeUndefined();
      expect(result.settlement?.failed).toBe(0);
      const after = await lifecycleAudit(userId);
      expect(after.pending).toEqual([]);
      const records = (await auditRecords(userId)).filter((item) => item.action === 'user.deleted');
      expect(records.some((item) => item.result === 'success')).toBe(true);
      // A second tick finds nothing left (the cursor has wrapped).
      const again = completed(await tick(LATER_MS));
      expect(again.settlement?.failed).toBe(0);
      expect((await lifecycleAudit(userId)).pending).toEqual([]);
    }, 180_000);

    it('fails the update when the group boundary grant is revoked (the test detects a missing grant)', async () => {
      const { userId } = await createUser('grant');
      const before = await pii(userId);
      const revoke = `REVOKE UPDATE ("input_revision") ON TABLE "dynamic_group_evaluations" FROM "${roles.core}"`;
      const regrant = `GRANT UPDATE ("input_revision") ON TABLE "dynamic_group_evaluations" TO "${roles.core}"`;
      await owners.core.query(revoke);
      try {
        const response = await update(userId, { name: 'Not Written' });
        // The boundary's first batch is refused: nothing is written, the update answers 503
        // (the group-input boundary could not be opened).
        expect(response).toMatchObject({ status: 503, body: { error: 'temporarily_unavailable' } });
        expect((await pii(userId))?.version).toBe(before?.version);
        expect((await lifecycleAudit(userId)).intents).toEqual([]);
      } finally {
        await owners.core.query(regrant);
        denied.length = 0;
      }
      expect((await update(userId, { name: 'Written' })).status).toBe(200);
    }, 60_000);

    it('met no permission error and ran no batch of more than 8 statements', () => {
      expect(denied).toEqual([]);
      expect(batches.over).toEqual([]);
      expect(batches.max).toBeLessThanOrEqual(MAX_BATCH_STATEMENTS);
    });
  }
);
