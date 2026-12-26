// A new environment's tenant runtime prepared and enabled on a real PostgreSQL 17 over TLS (gated
// like the maintenance tests): the maintenance initialise code path migrates empty Admin, Core, PII
// state and Lookup databases with the tenant runtime's five roles (nothing else is seeded), the
// tenant actions run over the owners' connections and those roles exactly as the job runs them (an
// in-memory data key port stands in for KMS), two connections racing `tenant-enable` leave one
// phase change with one audit record, and the tenant runtime then built over the five roles is
// ready, serves its JWKS without encryption keys and resolves its region shard document.
import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { getRegionShardConfig } from '@authrim/ar-lib-core/utils/region-sharding';
import {
  FAMILY_ID,
  ISSUER,
  KMS_KEY,
  LOGIN,
  memoryKms,
  oidcManifest,
  PROXY_SECRET,
} from '../__tests__/fresh-tenant-fixture';
import { dropTestDatabase } from '../__tests__/postgres-test-database';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { createAwsAdminDatabaseAdapter } from '../admin/admin-database';
import type { AwsAdminRuntime } from '../admin/admin-env';
import { createAwsSamlRuntime } from '../http-runtime';
import { assertAwsRuntimeSchemaReady } from '../import/aws-schema-bootstrap';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { createAwsFreshTenantRuntime } from '../tenant/fresh-tenant-env';
import {
  DATABASE_FAMILIES,
  createMaintenanceSqlClient,
  initializeMaintenanceDatabases,
  loadMaintenanceMigrations,
  withMaintenanceLock,
  type MaintenanceDatabase,
  type MaintenanceReaderRole,
  type MaintenanceTenantRuntimeReaders,
} from './database';
import {
  openTenantBootstrapContext,
  runTenantBootstrapAction,
  tenantBootstrapFailureCode,
  type TenantBootstrapActionInput,
} from './tenant-bootstrap';
import { PASSKEY_LOGIN_FLOW_ID } from './tenant-bootstrap-login-flow';

const databaseUrl = process.env.AUTHRIM_AWS_MAINTENANCE_TEST_DATABASE_URL;
const postgresIt = databaseUrl ? it : it.skip;
const ADMIN = 'https://admin.example.test';
const VERIFY = 'V'.repeat(43);
const HOP = { 'x-authrim-origin-verify': VERIFY, 'cloudfront-viewer-address': '198.51.100.7:4433' };
const LOOKUP_KEYS = [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }];
const FLOW_SECRET = 'synthetic-flow-key-with-at-least-32-bytes';
const BOOTSTRAP: TenantBootstrapActionInput = {
  action: 'tenant-bootstrap',
  tenantId: 'default',
  layout: { issuerOrigin: ISSUER, loginUiOrigin: LOGIN },
  tokenFamilyId: FAMILY_ID,
};
const ENABLE: TenantBootstrapActionInput = { action: 'tenant-enable', tenantId: 'default' };

postgresIt(
  'prepares and enables the tenant runtime, which then serves over its reader roles',
  { timeout: 240_000 },
  async () => {
    if (!databaseUrl) throw new Error('maintenance_test_database_missing');
    const source = new URL(databaseUrl);
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) ||
      source.searchParams.get('sslmode') !== 'verify-full'
    )
      throw new Error('maintenance_test_requires_local_tls');
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const initializationId = randomUUID();
    const administrator = `tenant_boot_${suffix}`;
    const password = 'a'.repeat(43);
    const adminUrl = new URL(source);
    adminUrl.username = administrator;
    adminUrl.password = password;
    const families = [...DATABASE_FAMILIES, 'admin', 'lookup'] as const;
    const targets = Object.fromEntries(
      families.map((family) => {
        const name = `tboot_${suffix}_${family}`;
        const url = new URL(source);
        url.pathname = `/${name}`;
        url.username = name;
        url.password = password;
        return [family, { name, user: name, password, connectionString: url.toString() }];
      })
    ) as Record<(typeof families)[number], MaintenanceDatabase>;
    const runtimeUser = `${targets.admin.name}_runtime`;
    const runtimeUrl = new URL(targets.admin.connectionString);
    runtimeUrl.username = runtimeUser;
    runtimeUrl.password = 'r'.repeat(43);
    const role = (
      family: 'core' | 'pii' | 'admin' | 'lookup',
      suffixName: string,
      fill: string
    ) => {
      const url = new URL(targets[family].connectionString);
      url.username = `${targets[family].name}${suffixName}`;
      url.password = fill.repeat(43);
      return {
        user: url.username,
        password: url.password,
        connectionString: url.toString(),
      } satisfies MaintenanceReaderRole;
    };
    const readers = { core: role('core', '_reader', 'c'), pii: role('pii', '_reader', 'p') };
    const tenantReaders: MaintenanceTenantRuntimeReaders = {
      coreEndUser: role('core', '_end_user', 'e'),
      settingsReader: role('admin', '_settings_reader', 's'),
      piiEndUser: role('pii', '_end_user', 'u'),
      coreEndUserPublication: role('core', '_end_user_route', 'o'),
      lookupEndUserPublication: role('lookup', '_end_user_route', 'l'),
      identityMappingReader: role('admin', '_mapping_reader', 'm'),
      identityMappingReviewWriter: role('admin', '_mapping_review', 'v'),
    };
    // The Lookup database takes part only beside the Admin API's Core and Lookup writers.
    const adminCoreWriter = role('core', '_admin_writer', 'w');
    const adminLookupWriter = role('lookup', '_admin_writer', 'k');
    const auditStore = generateAwsAdminAuditLogStore();
    const kms = memoryKms();
    const superuser = new Client({ connectionString: source.toString() });
    await superuser.connect();
    let administratorCreated = false;
    const toClose: Array<() => Promise<unknown>> = [];
    const open = () => {
      const opened = openTenantBootstrapContext({
        tenantId: 'default',
        coreOwnerUrl: targets.core.connectionString,
        adminOwnerUrl: targets.admin.connectionString,
        piiOwnerUrl: targets.pii.connectionString,
        lookupOwnerUrl: targets.lookup.connectionString,
        readers: tenantReaders,
        runtime: {
          stateDatabaseUrl: targets.state.connectionString,
          flowHmacSecret: FLOW_SECRET,
          lookupReadKeys: LOOKUP_KEYS,
        },
        adminAuditLogStore: auditStore,
        kmsKeyArn: KMS_KEY,
        signIn: { provisionsAccounts: false, reachesExternalProviders: false },
        dataKeys: kms.port,
      });
      toClose.push(opened.close);
      return opened.context;
    };
    const failure = async (input: TenantBootstrapActionInput) => {
      try {
        await runTenantBootstrapAction(open(), input);
      } catch (error) {
        return tenantBootstrapFailureCode(error) ?? 'unnamed';
      }
      return undefined;
    };
    const asOwner = async <T>(family: 'core' | 'admin', sql: string, params: unknown[] = []) => {
      const client = createMaintenanceSqlClient(targets[family].connectionString);
      await client.connect();
      try {
        return (await client.query(sql, params)).rows as T[];
      } finally {
        await client.end();
      }
    };
    const receipts = async () =>
      Number(
        (
          await asOwner<{ n: string }>(
            'admin',
            "SELECT COUNT(*) AS n FROM admin_audit_log WHERE event_kind = 'receipt'"
          )
        )[0].n
      );
    try {
      await superuser.query(
        `CREATE ROLE "${administrator}" LOGIN PASSWORD '${password}' NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS`
      );
      administratorCreated = true;
      const migrations = Object.fromEntries(
        await Promise.all(
          families.map(async (family) => [
            family,
            await loadMaintenanceMigrations(
              family,
              family === 'state'
                ? new URL('../', import.meta.url)
                : new URL('../../../../', import.meta.url)
            ),
          ])
        )
      ) as Parameters<typeof initializeMaintenanceDatabases>[0]['migrations'];
      await withMaintenanceLock(adminUrl.toString(), initializationId, (master) =>
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: targets,
          migrations,
          adminRuntime: {
            user: runtimeUser,
            password: 'r'.repeat(43),
            connectionString: runtimeUrl.toString(),
            profile: 'setup',
          },
          adminReaders: readers,
          adminCoreWriter,
          adminLookupWriter,
          tenantRuntimeReaders: tenantReaders,
        })
      );

      // A pristine environment (migrations only): one run prepares it, the passkey-only login
      // Flow assigned in place of the baseline's.
      expect(await failure(ENABLE)).toBe('aws_tenant_bootstrap_incomplete');
      await expect(runTenantBootstrapAction(open(), BOOTSTRAP)).resolves.toMatchObject({
        phase: 'prepared',
        changed: {
          phase: true,
          signingKeys: true,
          tenantSecrets: true,
          loginClient: true,
          approvedOrigin: true,
          loginFlow: true,
          signUpFlow: true,
          regionShard: true,
        },
      });
      expect(
        await asOwner<{ flow_id: string }>(
          'core',
          `SELECT flow_id FROM flow_assignments
            WHERE tenant_id = 'default' AND target_type = 'tenant' AND flow_kind = 'login'`
        )
      ).toEqual([{ flow_id: PASSKEY_LOGIN_FLOW_ID }]);
      // Again: nothing changes.
      await expect(runTenantBootstrapAction(open(), BOOTSTRAP)).resolves.toMatchObject({
        phase: 'prepared',
        changed: {
          phase: false,
          signingKeys: false,
          tenantSecrets: false,
          settings: [],
          loginFlow: false,
          signUpFlow: false,
        },
      });

      // Two connections race the enable: one phase change, one audit record.
      const before = await receipts();
      const raced = await Promise.allSettled([
        runTenantBootstrapAction(open(), ENABLE),
        runTenantBootstrapAction(open(), ENABLE),
      ]);
      const changed = raced.filter(
        (result) =>
          result.status === 'fulfilled' && (result.value as { changed: boolean }).changed === true
      );
      expect(changed).toHaveLength(1);
      for (const result of raced)
        if (result.status === 'rejected')
          expect(tenantBootstrapFailureCode(result.reason)).toBe('aws_tenant_bootstrap_conflict');
      expect(await receipts()).toBe(before + 1);
      await expect(
        runTenantBootstrapAction(open(), { action: 'tenant-status', tenantId: 'default' })
      ).resolves.toEqual({ tenantId: 'default', phase: 'enabled', readiness: 'ready' });

      // The serving runtime over the seven roles (the production adapters and state pool).
      const coreEndUserDb = createAwsAdminDatabaseAdapter(
        tenantReaders.coreEndUser.connectionString
      );
      const settingsReaderDb = createAwsAdminDatabaseAdapter(
        tenantReaders.settingsReader.connectionString
      );
      const piiEndUserDb = createAwsAdminDatabaseAdapter(tenantReaders.piiEndUser.connectionString);
      const coreEndUserPublicationDb = createAwsAdminDatabaseAdapter(
        tenantReaders.coreEndUserPublication.connectionString
      );
      const lookupEndUserPublicationDb = createAwsAdminDatabaseAdapter(
        tenantReaders.lookupEndUserPublication.connectionString
      );
      const identityMappingReaderDb = createAwsAdminDatabaseAdapter(
        tenantReaders.identityMappingReader.connectionString
      );
      const identityMappingReviewWriterDb = createAwsAdminDatabaseAdapter(
        tenantReaders.identityMappingReviewWriter.connectionString
      );
      const stateDb = new Pool({ connectionString: targets.state.connectionString, max: 2 });
      toClose.push(
        () => identityMappingReaderDb.close(),
        () => identityMappingReviewWriterDb.close(),
        () => coreEndUserDb.close(),
        () => settingsReaderDb.close(),
        () => piiEndUserDb.close(),
        () => coreEndUserPublicationDb.close(),
        () => lookupEndUserPublicationDb.close(),
        () => stateDb.end()
      );
      const tenant = createAwsFreshTenantRuntime({
        manifest: oidcManifest({ adminUiOrigin: ADMIN }),
        environmentName: 'tenant-bootstrap-postgres-test',
        coreEndUserDb,
        settingsReaderDb,
        piiEndUserDb,
        coreEndUserPublicationDb,
        lookupEndUserPublicationDb,
        identityMappingReaderDb,
        identityMappingReviewWriterDb,
        stateStores: createAwsStateStores({ backend: 'postgresql', db: stateDb }),
        audit: createPostgresAuditRuntimePorts(stateDb, ['default']),
        assertStateReady: () => assertAwsRuntimeSchemaReady(stateDb),
        lookupReadKeys: LOOKUP_KEYS,
        dataKeys: kms.port,
        flowHmacSecret: FLOW_SECRET,
        loginUiProxySecret: PROXY_SECRET,
      });
      await expect(tenant.assertReady()).resolves.toBeUndefined();
      const admin: AwsAdminRuntime = {
        config: { profile: 'm0', mode: 'read_only', origin: ADMIN },
        assertReady: vi.fn(async () => undefined),
        rateLimit: { check: vi.fn() },
        env: vi.fn(() => ({ ADMIN_API_MODE: 'read_only' }) as never),
        isSetupClosed: vi.fn(async () => true),
        close: vi.fn(async () => undefined),
      };
      const { app } = createAwsSamlRuntime({
        tenants: [tenant],
        platformAdmin: { tenantId: 'default', admin, ingress: { originVerifySecret: VERIFY } },
        freshIngress: tenant.freshIngress,
      });
      const jwks = await app.request(`${ISSUER}/.well-known/jwks.json`, { headers: HOP });
      expect(jwks.status).toBe(200);
      const { keys } = await jwks.json<{ keys: Array<{ use?: string }> }>();
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.every((key) => key.use !== 'enc')).toBe(true);
      const resolved = await getRegionShardConfig(tenant.env, 'default', { bypassCache: true });
      expect(resolved.residency?.residencyPolicyId).toBe('builtin:residency:default');
    } finally {
      await Promise.allSettled(toClose.splice(0).map((close) => close()));
      // All names above were generated by this test; no other database is touched.
      for (const target of Object.values(targets)) {
        await dropTestDatabase(superuser, target.name, { ifExists: true });
        await superuser.query(`DROP ROLE IF EXISTS "${target.user}"`);
      }
      await superuser.query(`DROP ROLE IF EXISTS "${runtimeUser}"`);
      for (const reader of [
        readers.core,
        readers.pii,
        tenantReaders.coreEndUser,
        tenantReaders.settingsReader,
      ])
        await superuser.query(`DROP ROLE IF EXISTS "${reader.user}"`);
      if (administratorCreated) await superuser.query(`DROP ROLE "${administrator}"`);
      await superuser.end();
    }
  }
);
