// The admin console's settings and profile saves, and its attribute mapping reads, previews and
// saves, on
// a fresh environment composed with the tenants
// profile (`m6_tenants`, `read_write`) on real PostgreSQL Admin, Core, Lookup and PII databases,
// through the real handlers, as the real roles: the Admin runtime role at the `tenants` grant
// profile and the Core, Lookup and PII writer roles (`<database>_admin_writer`) at the `tenants`
// level, as the bootstrap grants them, with the real start-up grant checks. A right one of the
// saves needs and the Admin runtime role lacks fails here; what is saved is the same as in
// admin-fresh-http.settings-profiles.integration.test.ts and
// admin-fresh-http.identity-mapping.integration.test.ts. Control stays a SQLite stand-in.
// Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
  NamedProfileRepository,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import { testIdentityMappingPages } from '../__tests__/identity-mapping-pages';
import { testIdentityMappingWrites } from '../__tests__/identity-mapping-writes';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import {
  ADMIN_ORIGIN,
  enrolAndSignInFirstAdmin,
  ORIGIN_VERIFY,
  sendAdminRequest,
} from '../__tests__/service-flow-screen-pages';
import { fencedCommits, testSettingsAndProfilePages } from '../__tests__/settings-profile-pages';
import { testSignInChanges } from '../__tests__/sign-in-change-pages';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAuthRuntimePorts } from '../auth-runtime';
import { createAwsSamlRuntime } from '../http-runtime';
import {
  adminCoreWriterGrantStatements,
  adminLookupWriterGrantStatements,
  adminPiiWriterGrantStatements,
  adminRuntimeGrantStatements,
} from '../maintenance/database';
import { createAwsKeyRuntimePorts } from '../keys/key-runtime-ports';
import { createKeyStateStore } from '../keys/key-state-store';
import { initializeSigningKeys } from '../keys/signing-key-seed';
import { initializeTenantSecrets } from '../keys/tenant-secrets';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import {
  passkeyLoginFlowDefinition,
  PASSKEY_LOGIN_FLOW_ID,
} from '../tenant/passkey-login-flow-definition';
import { writeTenantLoginClient, writeTenantRuntimeSettings } from '../tenant/tenant-seed-writes';
import { awsAdminAuditLogStoreEnv, generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsAdminDatabaseAdapter, type AwsAdminDatabaseOptions } from './admin-database';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';
import { moveAwsSignInSettingsFence } from './admin-settings-save-guard';

const FAMILIES = ['admin', 'core', 'lookup', 'pii'] as const;
type Family = (typeof FAMILIES)[number];
const REPO_ROOT = resolve(__dirname, '../../../..');
const migrationsOf = (family: Family) =>
  new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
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

function controlStandIn() {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1/')))
    db.exec(sql);
  return sqliteAdapter(db);
}

(databaseUrl ? describe : describe.skip)(
  'settings and profile saves on PostgreSQL Admin, Core, Lookup and PII databases',
  () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const names = {
      admin: `authrim_admin_sp_${suffix}`,
      core: `authrim_core_sp_${suffix}`,
      lookup: `authrim_lookup_sp_${suffix}`,
      pii: `authrim_pii_sp_${suffix}`,
    } as const satisfies Record<Family, string>;
    const roles = {
      admin: `authrim_admin_sp_rt_${suffix}`,
      core: `${names.core}_admin_writer`,
      lookup: `${names.lookup}_admin_writer`,
      pii: `${names.pii}_admin_writer`,
    } as const satisfies Record<Family, string>;
    const password = randomUUID().replaceAll('-', '');
    let master: Pool;
    let statePool: Pool;
    let stores: ReturnType<typeof createAwsStateStores>;
    const created: string[] = [];
    const rolesCreated: string[] = [];
    const opened: Array<DatabaseAdapter & { close(): Promise<void> }> = [];
    const store = generateAwsAdminAuditLogStore();
    const control = controlStandIn();
    const kms = memoryKms();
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
      '*'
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
    /** The real connection each composed URL stands for. */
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
    function open(url: string, options?: AwsAdminDatabaseOptions) {
      const adapter = createAwsAdminDatabaseAdapter(url, options);
      opened.push(adapter);
      return adapter;
    }

    function runtime(profile: 'm0_setup' | 'm6_tenants') {
      const tenants = profile === 'm6_tenants';
      const commits = fencedCommits();
      const admin = createAwsFreshAdminRuntime({
        config: { profile, mode: tenants ? 'read_write' : 'read_only', origin: ADMIN_ORIGIN },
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
        adminDatabaseUrl: tenants ? URLS.admin : URLS.owner,
        adminCoreDatabaseUrl: URLS.coreReader,
        adminPiiDatabaseUrl: URLS.piiReader,
        ...(tenants
          ? {
              adminCoreWriterDatabaseUrl: URLS.core,
              adminLookupWriterDatabaseUrl: URLS.lookup,
              adminPiiWriterDatabaseUrl: URLS.pii,
              controlDatabaseUrl: URLS.control,
              adminAuditLogStore: store,
              tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { '1': 'K'.repeat(43) } }),
              issuerOrigin: 'https://id.example.test',
              loginUiOrigin: 'https://login.id.example.test',
              tenantProvisioning: {
                tokenFamilyId: 'TokenFamilyIdFixture00',
                dataKeys: kms.port,
              },
            }
          : {}),
        loggingCursorHmacSecret: 'C'.repeat(43),
        assertStateReady: async () => undefined,
        createDatabase: (url: string, options?: AwsAdminDatabaseOptions) => {
          if (url === URLS.control) return control;
          const adapter = open(realUrl(url), options);
          return url === URLS.admin ? commits.watch(adapter) : adapter;
        },
      });
      const { app } = createAwsSamlRuntime({
        tenants: [],
        platformAdmin: {
          tenantId: 'default',
          multiTenant: tenants,
          admin,
          ingress: { originVerifySecret: ORIGIN_VERIFY },
        },
      });
      return { admin, app, commits };
    }

    let served: ReturnType<typeof runtime>;
    let cookie = '';
    let adminOwner: DatabaseAdapter;
    let coreOwner: DatabaseAdapter;

    beforeAll(async () => {
      master = new Pool({ connectionString: databaseUrl, max: 1 });
      const grants: Record<Family, readonly string[]> = {
        admin: adminRuntimeGrantStatements(roles.admin, 'tenants'),
        core: adminCoreWriterGrantStatements(roles.core, 'tenants'),
        lookup: adminLookupWriterGrantStatements(roles.lookup, 'tenants'),
        pii: adminPiiWriterGrantStatements(roles.pii, 'tenants'),
      };
      for (const family of FAMILIES) {
        await master.query(`CREATE DATABASE "${names[family]}"`);
        created.push(names[family]);
        await migrate(urlOf(names[family]), family);
        await master.query(`CREATE ROLE "${roles[family]}" LOGIN PASSWORD '${password}'`);
        rolesCreated.push(roles[family]);
        await master.query(`GRANT CONNECT ON DATABASE "${names[family]}" TO "${roles[family]}"`);
        const owner = new Client({ connectionString: urlOf(names[family]) });
        await owner.connect();
        try {
          if (family === 'admin') await owner.query('CREATE SCHEMA aws_state');
          for (const sql of grants[family]) await owner.query(sql);
        } finally {
          await owner.end();
        }
      }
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
      adminOwner = open(urlOf(names.admin));
      coreOwner = open(urlOf(names.core));
    }, 180_000);

    afterAll(async () => {
      await Promise.allSettled(opened.map((adapter) => adapter.close()));
      await statePool?.end();
      if (master) {
        for (const name of created) await dropTestDatabase(master, name, { ifExists: true });
        for (const name of rolesCreated) await master.query(`DROP ROLE IF EXISTS "${name}"`);
        await master.end();
      }
    });

    it('signs in the first administrator at m6_tenants, every grant check real', async () => {
      const setup = runtime('m0_setup');
      served = runtime('m6_tenants');
      await expect(served.admin.assertReady()).resolves.toBeUndefined();
      cookie = await enrolAndSignInFirstAdmin({
        admin: adminOwner,
        setup: setup.app,
        target: served.app,
      });
      await setup.admin.close();
      // As maintenance prepares the platform tenant.
      await writeTenantRuntimeSettings({
        tenantId: 'default',
        adminOwner,
        coreOwner,
        adminAuditLogEnv: { ...awsAdminAuditLogStoreEnv(store), DB: coreOwner },
        now: () => Date.now(),
      });
    }, 120_000);

    /**
     * What creating a tenant leaves of what a save is judged by, in its order, with the fence moved
     * as the Admin runtime role over a connection of its own.
     */
    async function createTenant(id: string) {
      const runtimeRole = open(realUrl(URLS.admin));
      const now = Math.floor(Date.now() / 1000);
      await coreOwner.execute(
        `INSERT INTO tenants
           (id, tenant_code, tenant_key, name, is_default, lifecycle_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 'provisioning', ?, ?)`,
        [id, id, `t_${id}`, id, now, now]
      );
      await moveAwsSignInSettingsFence(runtimeRole);
      await writeTenantRuntimeSettings({
        tenantId: id,
        adminOwner,
        coreOwner,
        adminAuditLogEnv: { ...awsAdminAuditLogStoreEnv(store), DB: coreOwner },
        now: () => Date.now(),
      });
      await moveAwsSignInSettingsFence(runtimeRole);
      await coreOwner.execute("UPDATE tenants SET lifecycle_state = 'active' WHERE id = ?", [id]);
    }

    /** The login flow, the login client and its origin of a tenant `createTenant` made. */
    async function completeTenant(id: string) {
      const { editor, runtime } = passkeyLoginFlowDefinition();
      const flowId = `${PASSKEY_LOGIN_FLOW_ID}-${id}`;
      const json = [JSON.stringify(editor), JSON.stringify(runtime)] as const;
      const now = Math.floor(Date.now() / 1000);
      await coreOwner.batch([
        {
          sql: `INSERT INTO flows (
                  id, tenant_id, profile_id, name, graph_definition, compiled_plan, version,
                  is_active, is_builtin, created_at, updated_at, slug, display_name, kind, status,
                  draft_editor_json, draft_runtime_base_json, published_version_id
                ) VALUES (?, ?, 'human-basic', 'Passkey Login', ?, ?, '1.0.0', 1, 0, ?, ?,
                  'passkey-login', 'Passkey Login', 'login', 'published', ?, ?, ?)`,
          params: [flowId, id, ...json, now, now, ...json, `${flowId}-v1`],
        },
        {
          sql: `INSERT INTO flow_versions (
                  id, tenant_id, flow_id, version_number, schema_version, editor_snapshot_json,
                  runtime_snapshot_json, validation_result_json, published_by, published_at,
                  created_at
                ) VALUES (?, ?, ?, 1, ?, ?, ?, '{}', 'system', ?, ?)`,
          params: [
            `${flowId}-v1`,
            id,
            flowId,
            FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
            ...json,
            now,
            now,
          ],
        },
        {
          sql: `INSERT INTO flow_assignments (
                  id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled, created_at,
                  updated_at
                ) VALUES (?, ?, 'tenant', NULL, 'login', ?, 1, ?, ?)`,
          params: [`assignment-${id}`, id, flowId, now, now],
        },
      ]);
      await writeTenantLoginClient(
        {
          tenantId: id,
          adminOwner,
          coreOwner,
          adminAuditLogEnv: { ...awsAdminAuditLogStoreEnv(store), DB: coreOwner },
          now: () => Date.now(),
        },
        `https://${id}.id.example.test`
      );
    }

    testSettingsAndProfilePages('default', () => ({
      app: served.app,
      cookie,
      admin: adminOwner,
      core: coreOwner,
      commits: served.commits,
      createTenant,
    }));

    describe('changes of what a tenant signs in with', () => {
      testSignInChanges(() => ({
        app: served.app,
        cookie,
        admin: adminOwner,
        core: coreOwner,
        commits: served.commits,
        createTenant,
        completeTenant,
      }));
    });

    describe('attribute mappings', () => {
      // As maintenance prepares the platform tenant's keys, and its creation another's.
      async function prepareKeys(tenantId: string) {
        const owner = { adapter: coreOwner, dataKeys: kms.port, tenantId };
        await initializeSigningKeys({ ...owner, now: Date.now() });
        await initializeTenantSecrets({ ...owner, now: Date.now() });
      }
      const tenantKeys = () =>
        createAwsKeyRuntimePorts({
          store: createKeyStateStore(coreOwner),
          dataKeys: kms.port,
          cacheTtlMs: 0,
        });
      beforeAll(() => prepareKeys('default'), 60_000);
      testIdentityMappingPages('default', () => ({
        app: served.app,
        cookie,
        admin: adminOwner,
        core: coreOwner,
        keys: tenantKeys(),
      }));
      describe('saves', () => {
        testIdentityMappingWrites(() => ({
          app: served.app,
          cookie,
          admin: adminOwner,
          core: coreOwner,
          commits: served.commits,
          createTenant,
          completeTenant: async (id) => {
            await completeTenant(id);
            await prepareKeys(id);
          },
          keys: tenantKeys(),
          second: () => {
            const { app, commits, admin } = runtime('m6_tenants');
            return { app, commits, close: () => admin.close() };
          },
        }));
      });

      it('does not delete a set whose save, still open, it waited for', async () => {
        const tenantId = 'maps';
        const path = '/api/admin/identity-mapping/sets';
        const send = (
          app: typeof served.app,
          target: string,
          init: { method?: string; body?: Record<string, unknown> } = {}
        ) =>
          sendAdminRequest(app, target, {
            cookie,
            tenantId,
            ...init,
            ...(init.method ? { headers: { 'idempotency-key': randomUUID() } } : {}),
          });
        const { content } = (await send(served.app, `${path}/set-hashed-maps`)).body;
        const body = { display_name: 'Waited for', enabled: false, content };
        const created = await send(served.app, path, {
          method: 'POST',
          body: { ...body, field_mapping_key: `waited-${randomUUID()}` },
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const setId = created.body.id as string;

        const second = runtime('m6_tenants');
        // Has written the save's receipt ID and not committed: the save's batch, which writes its
        // record last, waits for it with the set's row already changed.
        const blocker = new Client({ connectionString: urlOf(names.admin) });
        await blocker.connect();
        const waiting = async (count: number) => {
          for (let attempt = 0; attempt < 200; attempt += 1) {
            const row = await adminOwner.queryOne<{ n: number | string }>(
              `SELECT COUNT(*) AS n FROM pg_stat_activity
                WHERE datname = ? AND wait_event_type = 'Lock'`,
              [names.admin]
            );
            if (Number(row?.n) >= count) return;
            await new Promise((resolveWait) => setTimeout(resolveWait, 25));
          }
          throw new Error('not_waiting');
        };
        try {
          await blocker.query('BEGIN');
          served.commits.before(
            async (statements) => {
              const receipt = statements.find(({ sql }) =>
                sql.startsWith('INSERT INTO admin_audit_log')
              );
              await blocker.query(
                `INSERT INTO admin_audit_log
                   (id, tenant_id, event_kind, action, result, receipt_hmac, created_at)
                 VALUES ($1, $2, 'receipt', 'audit.receipt', 'recorded', $3, 1)`,
                [receipt?.params?.[0], tenantId, '0'.repeat(64)]
              );
            },
            (statements) =>
              statements.some(({ sql }) => sql.startsWith('INSERT INTO admin_audit_log'))
          );
          const saving = send(served.app, `${path}/${setId}`, { method: 'PUT', body });
          await waiting(1);
          // It reads the set as it was, with the version of the open save already stored.
          const deleting = send(second.app, `${path}/${setId}`, { method: 'DELETE' });
          await waiting(2);
          await blocker.query('ROLLBACK');
          const [saved, deleted] = await Promise.all([saving, deleting]);
          expect(saved.status, JSON.stringify(saved.body)).toBe(200);
          expect(deleted.status, JSON.stringify(deleted.body)).toBe(409);
          const kept = await send(served.app, `${path}/${setId}`);
          expect(kept.body.content_version).toBe(saved.body.content_version);
        } finally {
          await blocker.end();
          await second.admin.close();
        }
      }, 60_000);
    });

    it('lets one of two creates at 49 profiles commit, over two connections', async () => {
      const second = runtime('m6_tenants');
      const repo = new NamedProfileRepository(adminOwner, 'session_profile');
      const seeded: string[] = [];
      try {
        for (let index = (await repo.list('default')).length; index < 49; index += 1) {
          const made = await repo.create(
            'default',
            { name: `Seeded ${randomUUID()}`, values: {} },
            null
          );
          if (made.status !== 'created') throw new Error('profile_not_seeded');
          seeded.push(made.profile.id);
        }
        // Each has read the fence and is about to commit before either does.
        let release: () => void = () => undefined;
        const both = new Promise<void>((resolveBoth) => (release = resolveBoth));
        let waiting = 0;
        const meet = async () => {
          waiting += 1;
          if (waiting === 2) release();
          await both;
        };
        const answers = await Promise.all(
          [served, second].map((target, index) => {
            target.commits.before(meet);
            return sendAdminRequest(target.app, '/api/admin/session-profiles', {
              cookie,
              tenantId: 'default',
              body: { name: `Raced ${index}`, values: {} },
            });
          })
        );
        for (const { status, body } of answers)
          if (status === 201) seeded.push((body.profile as { id: string }).id);
        expect(waiting).toBe(2);
        expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
        expect(answers.find(({ status }) => status === 409)?.body).toEqual({
          error: 'profile_limit_reached',
        });
        expect(await repo.list('default')).toHaveLength(50);
        const rows = await adminOwner.queryOne<{ n: number }>(
          `SELECT COUNT(*) AS n FROM settings_documents
            WHERE doc_kind = 'session_profile' AND tenant_id = 'default' AND base_profile_id IS NULL`
        );
        expect(Number(rows?.n)).toBe(50);
      } finally {
        for (const id of seeded) await repo.delete('default', id);
        await second.admin.close();
      }
    }, 120_000);
  }
);
