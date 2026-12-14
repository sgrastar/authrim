import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { AdminPasskeyRepository, PostgresAdapter } from '@authrim/ar-lib-core';
import { closeAdminSetup, issueAdminSetup } from './admin-setup';
import {
  DATABASE_FAMILIES,
  createMaintenanceSqlClient,
  initializeMaintenanceDatabases,
  loadMaintenanceMigrations,
  withMaintenanceLock,
  type AdminDatabaseProfile,
  type DatabaseFamily,
  type MaintenanceDatabase,
  type MaintenanceReaderRole,
  type MaintenanceSqlClient,
} from './database';

const databaseUrl = process.env.AUTHRIM_AWS_MAINTENANCE_TEST_DATABASE_URL;
const postgresIt = databaseUrl ? it : it.skip;
postgresIt(
  'initializes and resumes via TLS with a PostgreSQL 17 nonsuperuser administrator',
  { timeout: 120_000 },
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
    const administrator = `maint_admin_${suffix}`;
    const password = 'a'.repeat(43);
    const adminUrl = new URL(source);
    adminUrl.username = administrator;
    adminUrl.password = password;
    const targets = Object.fromEntries(
      DATABASE_FAMILIES.map((family) => {
        const name = `maint_${suffix}_${family}`;
        const url = new URL(source);
        url.pathname = `/${name}`;
        url.username = name;
        url.password = password;
        return [family, { name, user: name, password, connectionString: url.toString() }];
      })
    ) as Record<DatabaseFamily, MaintenanceDatabase>;
    const superuser = new Client({ connectionString: source.toString() });
    await superuser.connect();
    let administratorCreated = false;
    try {
      const version = await superuser.query<{ server_version: string }>('SHOW server_version');
      expect(version.rows[0]?.server_version.startsWith('17.')).toBe(true);
      await superuser.query(
        `CREATE ROLE "${administrator}" LOGIN PASSWORD '${password}' NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS`
      );
      administratorCreated = true;
      const migrations = Object.fromEntries(
        await Promise.all(
          DATABASE_FAMILIES.map(async (family) => [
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
      const initialize = () =>
        withMaintenanceLock(adminUrl.toString(), initializationId, async (master) => {
          const authority = await master.query<{
            rolsuper: boolean;
            rolcreatedb: boolean;
            rolcreaterole: boolean;
          }>(
            'SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname=current_user'
          );
          expect(authority.rows).toEqual([
            { rolsuper: false, rolcreatedb: true, rolcreaterole: true },
          ]);
          return initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: targets,
            migrations,
          });
        });
      const first = await initialize();
      expect(first).toHaveLength(3);
      const core = createMaintenanceSqlClient(targets.core.connectionString);
      await core.connect();
      try {
        await core.query('CREATE TABLE rehearsal_preservation_marker (id text PRIMARY KEY)');
        await core.query("INSERT INTO rehearsal_preservation_marker VALUES ('preserve-me')");
      } finally {
        await core.end();
      }
      expect(await initialize()).toEqual(first);
      const after = createMaintenanceSqlClient(targets.core.connectionString);
      await after.connect();
      try {
        expect((await after.query('SELECT id FROM rehearsal_preservation_marker')).rows).toEqual([
          { id: 'preserve-me' },
        ]);
        const objects = await after.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema='public'
            AND table_name=ANY($1::text[]) ORDER BY table_name`,
          [['identity_accounts', 'passkeys', 'oauth_clients', 'web_origin_registry']]
        );
        expect(objects.rows.map((row) => row.table_name)).toEqual([
          'identity_accounts',
          'oauth_clients',
          'passkeys',
          'web_origin_registry',
        ]);
      } finally {
        await after.end();
      }
      const crossDatabase = new URL(targets.core.connectionString);
      crossDatabase.pathname = `/${targets.pii.name}`;
      const denied = createMaintenanceSqlClient(crossDatabase.toString());
      try {
        await expect(denied.connect()).rejects.toThrow(/permission denied for database/u);
      } finally {
        await denied.end();
      }
      await withMaintenanceLock(adminUrl.toString(), initializationId, async () => {
        await expect(
          withMaintenanceLock(adminUrl.toString(), initializationId, async () => undefined)
        ).rejects.toThrow('aws_database_maintenance_busy');
      });
      await expect(
        withMaintenanceLock(adminUrl.toString(), initializationId, (master) =>
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: targets,
            migrations: { ...migrations, core: { ...migrations.core, digest: 'changed' } },
          })
        )
      ).rejects.toThrow('aws_database_initialization_invalid');
    } finally {
      // All names above were generated by this test; no other database is touched.
      for (const target of Object.values(targets)) {
        await superuser.query(`DROP DATABASE IF EXISTS "${target.name}"`);
        await superuser.query(`DROP ROLE IF EXISTS "${target.user}"`);
      }
      if (administratorCreated) await superuser.query(`DROP ROLE "${administrator}"`);
      await superuser.end();
    }
  }
);

postgresIt(
  'initializes and resumes an opted-in fourth admin database via TLS',
  { timeout: 120_000 },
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
    const administrator = `maint_admin_${suffix}`;
    const password = 'a'.repeat(43);
    const adminUrl = new URL(source);
    adminUrl.username = administrator;
    adminUrl.password = password;
    const families = [...DATABASE_FAMILIES, 'admin'] as const;
    const targets = Object.fromEntries(
      families.map((family) => {
        const name = `maint_${suffix}_${family}`;
        const url = new URL(source);
        url.pathname = `/${name}`;
        url.username = name;
        url.password = password;
        return [family, { name, user: name, password, connectionString: url.toString() }];
      })
    ) as Record<(typeof families)[number], MaintenanceDatabase>;
    const runtimeUrl = new URL(targets.admin.connectionString);
    runtimeUrl.username = `${targets.admin.name}_runtime`;
    runtimeUrl.password = 'r'.repeat(43);
    const runtimeRole = (profile: AdminDatabaseProfile) => ({
      user: `${targets.admin.name}_runtime`,
      password: 'r'.repeat(43),
      connectionString: runtimeUrl.toString(),
      profile,
    });
    const readerFamilies = ['core', 'pii'] as const;
    const readers = Object.fromEntries(
      readerFamilies.map((family) => {
        const url = new URL(targets[family].connectionString);
        url.username = `${targets[family].name}_reader`;
        url.password = (family === 'core' ? 'c' : 'p').repeat(43);
        return [
          family,
          {
            user: url.username,
            password: url.password,
            connectionString: url.toString(),
          },
        ];
      })
    ) as Record<(typeof readerFamilies)[number], MaintenanceReaderRole>;
    const superuser = new Client({ connectionString: source.toString() });
    await superuser.connect();
    let administratorCreated = false;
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
      const initialize = (profile: AdminDatabaseProfile = 'read_only') =>
        withMaintenanceLock(adminUrl.toString(), initializationId, (master) =>
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: targets,
            migrations,
            adminRuntime: runtimeRole(profile),
            adminReaders: readers,
          })
        );
      const first = await initialize();
      expect(first.map((row) => row.family)).toEqual([...families]);
      expect(first[3]).toEqual({
        family: 'admin',
        database: targets.admin.name,
        schemaSha256: migrations.admin?.digest,
      });
      expect(await initialize()).toEqual(first);
      const admin = createMaintenanceSqlClient(targets.admin.connectionString);
      await admin.connect();
      try {
        const objects = await admin.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema='public'
            AND table_name=ANY($1::text[]) ORDER BY table_name`,
          [['admin_users', 'admin_sessions', 'admin_credentials', 'identity_accounts']]
        );
        expect(objects.rows.map((row) => row.table_name)).toEqual([
          'admin_credentials',
          'admin_sessions',
          'admin_users',
        ]);
        expect(
          (await admin.query('SELECT family FROM authrim_aws_schema_initialization')).rows
        ).toEqual([{ family: 'admin' }]);
        // Seed one admin and primary passkey credential as the owner, as the data carry step would.
        await admin.query(
          `INSERT INTO admin_users (id, email, created_at, updated_at) VALUES ('u1', 'a@example.test', 1, 1)`
        );
        await admin.query(
          `INSERT INTO admin_credentials (
             id, admin_user_id, factor_role, status, credential_id, public_key, created_at, updated_at
           ) VALUES ('p1', 'u1', 'primary_passkey', 'active', 'cred-1', 'key', 1, 1)`
        );
      } finally {
        await admin.end();
      }
      const asRuntime = async (run: (client: MaintenanceSqlClient) => Promise<void>) => {
        const client = createMaintenanceSqlClient(runtimeUrl.toString());
        await client.connect();
        try {
          await run(client);
        } finally {
          await client.end();
        }
      };
      const refused = /permission denied/u;
      await asRuntime(async (runtime) => {
        expect((await runtime.query('SELECT id FROM admin_users')).rows).toEqual([{ id: 'u1' }]);
        expect(
          (await runtime.query('SELECT count(*)::int AS n FROM admin_effective_role_assignments'))
            .rows
        ).toEqual([{ n: 0 }]);
        await runtime.query(
          `INSERT INTO admin_sessions (id, tenant_id, admin_user_id, created_at, expires_at,
             last_activity_at, mfa_verified, mfa_verified_at, passkey_verified_at, passkey_credential_id)
           VALUES ('s1', 'default', 'u1', 1, 9999999999999, 1, 1, 1, 1, 'cred-1')`
        );
        await runtime.query(`UPDATE admin_sessions SET last_activity_at = 2 WHERE id = 's1'`);
        await runtime.query(
          `UPDATE admin_credentials SET counter = 5, last_used_at = 2 WHERE id = 'p1' AND counter < 5`
        );
        await expect(
          runtime.query(`UPDATE admin_credentials SET updated_at = 2 WHERE id = 'p1'`)
        ).rejects.toThrow(refused);
        await expect(
          runtime.query(`UPDATE admin_sessions SET expires_at = 1 WHERE id = 's1'`)
        ).rejects.toThrow(refused);
        await runtime.query(`DELETE FROM admin_sessions WHERE id = 's1'`);
        await expect(
          runtime.query(
            `INSERT INTO admin_users (id, email, created_at, updated_at) VALUES ('u2', 'b@example.test', 1, 1)`
          )
        ).rejects.toThrow(refused);
        await expect(
          runtime.query(`DELETE FROM admin_credentials WHERE id = 'p1'`)
        ).rejects.toThrow(refused);
        await expect(runtime.query('CREATE TABLE runtime_probe (id text)')).rejects.toThrow(
          refused
        );
        await expect(runtime.query('TRUNCATE admin_sessions')).rejects.toThrow(refused);
        await expect(
          runtime.query('SELECT * FROM authrim_aws_schema_initialization')
        ).rejects.toThrow(refused);
      });
      expect(await initialize('read_write')).toEqual(first);
      await asRuntime(async (runtime) => {
        await runtime.query(
          `INSERT INTO admin_users (id, email, created_at, updated_at) VALUES ('u2', 'b@example.test', 1, 1)`
        );
        await expect(runtime.query('CREATE TABLE runtime_probe (id text)')).rejects.toThrow(
          refused
        );
        await expect(runtime.query('TRUNCATE admin_sessions')).rejects.toThrow(refused);
      });
      // Switching back converges: the wider rights are gone again.
      expect(await initialize('read_only')).toEqual(first);
      await asRuntime(async (runtime) => {
        await expect(
          runtime.query(
            `INSERT INTO admin_users (id, email, created_at, updated_at) VALUES ('u3', 'c@example.test', 1, 1)`
          )
        ).rejects.toThrow(refused);
        await expect(runtime.query(`UPDATE admin_users SET name = 'x'`)).rejects.toThrow(refused);
      });
      // The setup profile: read_only plus exactly the setup-token enrolment writes.
      expect(await initialize('setup')).toEqual(first);
      const owner = createMaintenanceSqlClient(targets.admin.connectionString);
      await owner.connect();
      let issued: Awaited<ReturnType<typeof issueAdminSetup>>;
      try {
        issued = await issueAdminSetup(owner, { email: 'first@example.test', ttlSeconds: 600 });
      } finally {
        await owner.end();
      }
      const runtimeAdapter = new PostgresAdapter({
        connectionString: runtimeUrl.toString(),
        clientFactory: async (url: string) => {
          const client = createMaintenanceSqlClient(url);
          await client.connect();
          return {
            async query<T>(sql: string, params?: unknown[]) {
              const result = await client.query(sql, params);
              return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
            },
            end: () => client.end(),
          };
        },
      });
      try {
        // The shared route's atomic consume-and-enrol batch runs with the setup grant alone.
        const enrolled = await new AdminPasskeyRepository(
          runtimeAdapter
        ).createFirstPasskeyConsumingSetupToken(
          {
            admin_user_id: issued.adminUserId,
            credential_id: 'cred-setup',
            public_key: 'key',
            transports: ['internal'],
          },
          { id: issued.token, usedAt: Date.now(), usedIp: '198.51.100.7' }
        );
        expect(enrolled).toMatchObject({ credential_id: 'cred-setup' });
      } finally {
        await runtimeAdapter.close();
      }
      await asRuntime(async (runtime) => {
        await runtime.query(
          `UPDATE admin_setup_tokens SET status = status, used_at = used_at, used_ip = used_ip`
        );
        await runtime.query(
          `UPDATE admin_users SET passkey_setup_completed = passkey_setup_completed, updated_at = updated_at`
        );
        for (const sql of [
          `INSERT INTO admin_users (id, email, created_at, updated_at) VALUES ('u4', 'd@example.test', 1, 1)`,
          `INSERT INTO admin_role_assignments (id, admin_user_id, admin_role_id, scope_type, created_at)
             VALUES ('ra-x', 'u1', 'role_ar_super_admin', 'global', 1)`,
          `INSERT INTO admin_setup_tokens (id, admin_user_id, status, expires_at, created_at)
             VALUES ('t-x', 'u1', 'pending', 9999999999999, 1)`,
          'DELETE FROM admin_setup_tokens',
          'DELETE FROM admin_users',
          'DELETE FROM admin_role_assignments',
          "DELETE FROM admin_credentials WHERE id = 'p1'",
          'UPDATE admin_setup_tokens SET expires_at = 9999999999999',
          'UPDATE admin_setup_tokens SET admin_user_id = admin_user_id',
          "UPDATE admin_users SET email = 'x@example.test'",
          "UPDATE admin_users SET name = 'x'",
          'UPDATE admin_users SET is_active = 1',
          "UPDATE admin_credentials SET status = 'active'",
          'UPDATE admin_role_assignments SET expires_at = NULL',
        ])
          await expect(runtime.query(sql), sql).rejects.toThrow(refused);
      });
      // close-admin-setup withdraws the grant again (as the owner), without a profile re-run.
      const closer = createMaintenanceSqlClient(targets.admin.connectionString);
      await closer.connect();
      try {
        expect(await closeAdminSetup(closer, runtimeRole('read_only').user, 'setup')).toMatchObject(
          {
            status: 'admin-setup-closed',
            runtimeProfile: 'read_only',
          }
        );
      } finally {
        await closer.end();
      }
      await asRuntime(async (runtime) => {
        for (const sql of [
          "UPDATE admin_setup_tokens SET status = 'used', used_at = 1, used_ip = 'x'",
          `INSERT INTO admin_credentials (
             id, admin_user_id, factor_role, status, credential_id, public_key, created_at, updated_at
           ) VALUES ('p9', 'u1', 'primary_passkey', 'active', 'cred-9', 'key', 1, 1)`,
          'UPDATE admin_users SET passkey_setup_completed = 1, updated_at = 1',
        ])
          await expect(runtime.query(sql), sql).rejects.toThrow(refused);
        // Sign-in writes stay.
        await runtime.query(
          `UPDATE admin_credentials SET counter = counter, last_used_at = last_used_at`
        );
      });
      // A later initialize with the stack still at the setup profile does not re-grant the setup
      // writes: setup is closed on the Admin database, so it applies read_only instead.
      const applied: AdminDatabaseProfile[] = [];
      expect(
        await withMaintenanceLock(adminUrl.toString(), initializationId, (master) =>
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: targets,
            migrations,
            adminRuntime: runtimeRole('setup'),
            adminReaders: readers,
            onAdminRuntimeProfile: (profile) => applied.push(profile),
          })
        )
      ).toEqual(first);
      expect(applied).toEqual(['read_only']);
      await asRuntime(async (runtime) => {
        for (const sql of [
          "UPDATE admin_setup_tokens SET status = 'used', used_at = 1, used_ip = 'x'",
          `INSERT INTO admin_credentials (
             id, admin_user_id, factor_role, status, credential_id, public_key, created_at, updated_at
           ) VALUES ('p10', 'u1', 'primary_passkey', 'active', 'cred-10', 'key', 1, 1)`,
          'UPDATE admin_users SET passkey_setup_completed = 1, updated_at = 1',
        ])
          await expect(runtime.query(sql), sql).rejects.toThrow(refused);
        await runtime.query(
          `UPDATE admin_credentials SET counter = counter, last_used_at = last_used_at`
        );
      });
      // The admin console's Core and PII readers: SELECT on their family's manifest only.
      const readerProbe = {
        core: { table: 'identity_accounts', other: 'pii' },
        pii: { table: 'account_pii_records', other: 'core' },
      } as const;
      for (const family of readerFamilies) {
        const { table, other } = readerProbe[family];
        const owner = createMaintenanceSqlClient(targets[family].connectionString);
        await owner.connect();
        try {
          // The probes below must hit existing tables, so a denial is a permission denial.
          expect(
            (
              await owner.query<{ present: boolean }>(
                `SELECT to_regclass('public.migration_metadata') IS NOT NULL AS present`
              )
            ).rows
          ).toEqual([{ present: true }]);
        } finally {
          await owner.end();
        }
        const reader = createMaintenanceSqlClient(readers[family].connectionString);
        await reader.connect();
        try {
          expect((await reader.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([
            { n: 0 },
          ]);
          await expect(reader.query(`INSERT INTO ${table} DEFAULT VALUES`)).rejects.toThrow(
            refused
          );
          await expect(
            reader.query(`UPDATE ${table} SET tenant_id = tenant_id WHERE false`)
          ).rejects.toThrow(refused);
          await expect(reader.query(`DELETE FROM ${table} WHERE false`)).rejects.toThrow(refused);
          await expect(reader.query(`TRUNCATE ${table}`)).rejects.toThrow(refused);
          await expect(reader.query('SELECT * FROM migration_metadata')).rejects.toThrow(refused);
          await expect(
            reader.query('SELECT * FROM authrim_aws_schema_initialization')
          ).rejects.toThrow(refused);
          await expect(reader.query('CREATE TABLE reader_probe (id text)')).rejects.toThrow(
            refused
          );
          await expect(reader.query('CREATE TEMP TABLE reader_probe (id text)')).rejects.toThrow(
            refused
          );
        } finally {
          await reader.end();
        }
        for (const to of [other, 'admin'] as const) {
          const crossDatabase = new URL(readers[family].connectionString);
          crossDatabase.pathname = `/${targets[to].name}`;
          const denied = createMaintenanceSqlClient(crossDatabase.toString());
          try {
            await expect(denied.connect()).rejects.toThrow(/permission denied for database/u);
          } finally {
            await denied.end();
          }
        }
      }
      for (const [from, to] of [
        ['core', 'admin'],
        ['admin', 'core'],
      ] as const) {
        const crossDatabase = new URL(targets[from].connectionString);
        crossDatabase.pathname = `/${targets[to].name}`;
        const denied = createMaintenanceSqlClient(crossDatabase.toString());
        try {
          await expect(denied.connect()).rejects.toThrow(/permission denied for database/u);
        } finally {
          await denied.end();
        }
      }
    } finally {
      // All names above were generated by this test; no other database is touched.
      for (const target of Object.values(targets)) {
        await superuser.query(`DROP DATABASE IF EXISTS "${target.name}"`);
        await superuser.query(`DROP ROLE IF EXISTS "${target.user}"`);
      }
      await superuser.query(`DROP ROLE IF EXISTS "${targets.admin.name}_runtime"`);
      for (const reader of Object.values(readers))
        await superuser.query(`DROP ROLE IF EXISTS "${reader.user}"`);
      if (administratorCreated) await superuser.query(`DROP ROLE "${administrator}"`);
      await superuser.end();
    }
  }
);
