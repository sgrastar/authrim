// Creating a tenant and the consent statement pages of the admin console on a fresh environment
// composed with the tenants profile (`m6_tenants`, `read_write`) on real PostgreSQL Admin, Core,
// Lookup and PII databases, through the real handlers, as the real roles: the Admin runtime role at
// the `tenants` grant profile and the Core, Lookup and PII writer roles
// (`<database>_admin_writer`) at the `tenants` level, as the bootstrap grants them, with the real
// start-up grant checks. A right one of the statements needs and the Core writer lacks fails here,
// the default consent statements a new tenant is seeded with and the scheduled task included; what
// the pages do is the same as in admin-fresh-http.consent-statements.integration.test.ts. Control
// stays a SQLite stand-in. Skipped without AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import {
  consentTaskTick,
  testConsentStatementPages,
  testSeededConsentStatements,
} from '../__tests__/consent-statement-pages';
import {
  ADMIN_ORIGIN,
  enrolAndSignInFirstAdmin,
  ORIGIN_VERIFY,
  sendAdminRequest,
} from '../__tests__/service-flow-screen-pages';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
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
import { createAwsAdminDatabaseAdapter, type AwsAdminDatabaseOptions } from './admin-database';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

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
  'tenant creation and consent statement pages on PostgreSQL Admin, Core, Lookup and PII databases',
  () => {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const names = {
      admin: `authrim_admin_cs_${suffix}`,
      core: `authrim_core_cs_${suffix}`,
      lookup: `authrim_lookup_cs_${suffix}`,
      pii: `authrim_pii_cs_${suffix}`,
    } as const satisfies Record<Family, string>;
    const roles = {
      admin: `authrim_admin_cs_rt_${suffix}`,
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
                dataKeys: memoryKms().port,
              },
            }
          : {}),
        loggingCursorHmacSecret: 'C'.repeat(43),
        assertStateReady: async () => undefined,
        createDatabase: (url: string, options?: AwsAdminDatabaseOptions) =>
          url === URLS.control ? control : open(realUrl(url), options),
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
      return { admin, app };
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
    }, 120_000);

    it('creates a tenant to completion, its default consent statements included', async () => {
      const created = await sendAdminRequest(served.app, '/api/admin/tenants', {
        cookie,
        body: { id: 'acme', name: 'Acme Tenant' },
        headers: { 'idempotency-key': 'create-acme' },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(202);
      const provisioning = await sendAdminRequest(
        served.app,
        '/api/admin/tenants/acme/provisioning',
        { cookie }
      );
      expect(provisioning.body).toMatchObject({ status: 'succeeded', last_error_code: null });
    }, 120_000);

    const tick = consentTaskTick(() => served.admin.env());
    const context = () => ({ app: served.app, cookie, admin: adminOwner, core: coreOwner, tick });
    testSeededConsentStatements('acme', context);
    describe.each(['default', 'acme'])('for the tenant %s', (tenantId) => {
      testConsentStatementPages(tenantId, context);
    });
  }
);
