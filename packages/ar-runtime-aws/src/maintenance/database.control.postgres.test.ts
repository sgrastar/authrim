// Gated (AUTHRIM_AWS_MAINTENANCE_TEST_DATABASE_URL, a local PostgreSQL 17 over verify-full TLS):
// initialise with the Control family, then prove its runtime role may SELECT exactly the release
// rollout fence's tables, write nothing and read nothing else, and that the real local Control read
// port over it answers "no rollout" on the freshly migrated database.
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import { createLocalControlReadPort } from '../control/local-control-port';
import {
  CONTROL_ROLLOUT_READER_TABLES,
  DATABASE_FAMILIES,
  createMaintenanceSqlClient,
  initializeMaintenanceDatabases,
  loadMaintenanceMigrations,
  withMaintenanceLock,
  type MaintenanceDatabase,
  type MaintenanceSqlClient,
} from './database';

const databaseUrl = process.env.AUTHRIM_AWS_MAINTENANCE_TEST_DATABASE_URL;
const postgresIt = databaseUrl ? it : it.skip;

postgresIt(
  'gives the Control runtime role SELECT on the fence tables only, and reads no rollout',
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
    const families = [...DATABASE_FAMILIES, 'control'] as const;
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
    const runtimeUrl = new URL(targets.control.connectionString);
    runtimeUrl.username = `${targets.control.name}_runtime`;
    runtimeUrl.password = 'r'.repeat(43);
    const controlRuntime = {
      user: runtimeUrl.username,
      password: runtimeUrl.password,
      connectionString: runtimeUrl.toString(),
    };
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
      const initialize = () =>
        withMaintenanceLock(adminUrl.toString(), initializationId, (master) =>
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: targets,
            migrations,
            controlRuntime,
          })
        );
      const first = await initialize();
      expect(first.map((row) => row.family)).toEqual([...families]);
      // A re-run converges to the same rights without migrating again.
      expect(await initialize()).toEqual(first);

      // Every other relation the owner sees: the rest of the Control schema, migration_metadata and
      // the initialisation receipt. The probes must hit existing tables.
      const owner = createMaintenanceSqlClient(targets.control.connectionString);
      await owner.connect();
      let others: string[];
      try {
        const tables = await owner.query<{ name: string }>(
          `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m') ORDER BY c.relname`
        );
        const names = tables.rows.map((row) => row.name);
        for (const table of CONTROL_ROLLOUT_READER_TABLES) expect(names).toContain(table);
        expect(names).toContain('migration_metadata');
        expect(names).toContain('authrim_aws_schema_initialization');
        others = names.filter(
          (name) => !(CONTROL_ROLLOUT_READER_TABLES as readonly string[]).includes(name)
        );
        expect(others.length).toBeGreaterThan(10);
        // No seed rows: "no rollout recorded" is the database's honest state.
        for (const table of CONTROL_ROLLOUT_READER_TABLES)
          expect((await owner.query(`SELECT 1 FROM ${table} LIMIT 1`)).rows).toEqual([]);
      } finally {
        await owner.end();
      }

      const refused = /permission denied/u;
      const runtime: MaintenanceSqlClient = createMaintenanceSqlClient(runtimeUrl.toString());
      await runtime.connect();
      try {
        for (const table of CONTROL_ROLLOUT_READER_TABLES) {
          expect((await runtime.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([
            { n: 0 },
          ]);
          for (const sql of [
            `INSERT INTO ${table} DEFAULT VALUES`,
            `UPDATE ${table} SET operation_id = operation_id WHERE false`,
            `DELETE FROM ${table} WHERE false`,
            `TRUNCATE ${table}`,
          ])
            await expect(runtime.query(sql), sql).rejects.toThrow(refused);
        }
        for (const table of others)
          await expect(runtime.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toThrow(
            refused
          );
        await expect(runtime.query('CREATE TABLE runtime_probe (id text)')).rejects.toThrow(
          refused
        );
        await expect(runtime.query('CREATE TEMP TABLE runtime_probe (id text)')).rejects.toThrow(
          refused
        );
      } finally {
        await runtime.end();
      }
      // CONNECT on its own database only.
      for (const to of ['core', 'state'] as const) {
        const crossDatabase = new URL(runtimeUrl);
        crossDatabase.pathname = `/${targets[to].name}`;
        const denied = createMaintenanceSqlClient(crossDatabase.toString());
        try {
          await expect(denied.connect()).rejects.toThrow(/permission denied for database/u);
        } finally {
          await denied.end();
        }
      }

      // The serving read, as the fresh admin Env composes it, through the runtime role.
      const adapter = new PostgresAdapter({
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
        await expect(
          createLocalControlReadPort({
            database: adapter,
            environmentId: 'aws-fresh',
          }).getReleaseMigrationRolloutStatus()
        ).resolves.toEqual({
          operationId: null,
          sourceVersion: null,
          targetVersion: null,
          phase: 'idle',
          completedTargets: 0,
          totalTargets: 0,
          adminMutationMode: 'available',
          lastErrorCode: null,
          updatedAt: null,
          blockedTargetCount: 0,
          blockedTargets: [],
        });
      } finally {
        await adapter.close();
      }
    } finally {
      // All names above were generated by this test; no other database is touched.
      for (const target of Object.values(targets)) {
        await superuser.query(`DROP DATABASE IF EXISTS "${target.name}"`);
        await superuser.query(`DROP ROLE IF EXISTS "${target.user}"`);
      }
      await superuser.query(`DROP ROLE IF EXISTS "${controlRuntime.user}"`);
      if (administratorCreated) await superuser.query(`DROP ROLE "${administrator}"`);
      await superuser.end();
    }
  }
);
