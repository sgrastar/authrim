// The opt-in Control database family: its own database migrated from the control-postgresql
// stream, and a runtime role that may only SELECT the tables the release rollout fence reads.
import { describe, expect, it, vi } from 'vitest';
import { readReleaseMigrationRolloutStatus } from '@authrim/ar-lib-core';
import { CONTROL_RUNTIME_PERMISSION_MANIFEST } from '../../../ar-lib-core/src/db/runtime-role-permissions';
import {
  CONTROL_ROLLOUT_READER_TABLES,
  DATABASE_FAMILIES,
  controlRuntimeGrantStatements,
  initializeMaintenanceDatabases,
  loadMaintenanceMigrations,
  type MaintenanceSqlClient,
} from './database';

const initializationId = '01234567-89ab-cdef-0123-456789abcdef';
const marker = `authrim-initialization:${initializationId}`;
const FAMILIES = [...DATABASE_FAMILIES, 'admin', 'control'] as const;
const database = (family: string) => ({
  name: `test_${family}`,
  user: `test_${family}`,
  password: 'a'.repeat(43),
  connectionString: `postgresql://test_${family}:password@db.example/${family}?sslmode=verify-full`,
});
const databases = Object.fromEntries(FAMILIES.map((family) => [family, database(family)])) as never;
const migrations = Object.fromEntries(
  FAMILIES.map((family) => [
    family,
    { files: ['001.sql'], digest: `${family}-digest`, sql: `CREATE TABLE ${family}_data(id text)` },
  ])
) as never;
const role = (user: string, password: string, family: string) => ({
  user,
  password: password.repeat(43),
  connectionString: `postgresql://${user}:password@db.example/${family}?sslmode=verify-full`,
});
const adminRuntime = { ...role('test_admin_runtime', 'b', 'admin'), profile: 'read_only' as const };
const adminReaders = {
  core: role('test_core_reader', 'c', 'core'),
  pii: role('test_pii_reader', 'd', 'pii'),
};
const controlRuntime = role('test_control_runtime', 'e', 'control');
const ROLES = ['test_admin_runtime', 'test_core_reader', 'test_pii_reader', 'test_control_runtime'];

function fakeClient(run: (sql: string) => object[] = () => []): MaintenanceSqlClient {
  return {
    connect: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    query: vi.fn(async (sql: string) => {
      const rows = run(sql);
      return { rows, rowCount: rows.length };
    }) as MaintenanceSqlClient['query'],
  };
}
function masterOf(
  options: { existing?: boolean; controlRole?: { marker: string; safe: boolean } } = {}
) {
  return fakeClient((sql) => {
    if (sql.includes('FROM pg_database'))
      return options.existing
        ? FAMILIES.map((family) => ({ name: `test_${family}`, owner: `test_${family}`, marker }))
        : [];
    if (sql.includes('FROM pg_roles'))
      return [
        ...(options.existing
          ? [...FAMILIES.map((family) => `test_${family}`), ...ROLES].map((name) => ({
              name,
              marker,
              safe: true,
            }))
          : []),
        ...(options.controlRole ? [{ name: 'test_control_runtime', ...options.controlRole }] : []),
      ];
    if (sql.includes('SELECT current_user')) return [{ name: 'bootstrap_admin' }];
    return [];
  });
}
function targetFor(family: string, initialized = false) {
  return fakeClient((sql) => {
    if (sql.includes('FROM pg_stat_ssl')) return [{ ssl: true }];
    if (sql.includes('FROM pg_class'))
      return initialized ? [{ name: 'authrim_aws_schema_initialization' }] : [];
    if (sql.includes('FROM authrim_aws_schema_initialization'))
      return [{ initialization_id: initializationId, family, digest: `${family}-digest` }];
    if (/FROM pg_(?:proc|type|namespace)/u.test(sql)) return [{ count: '0' }];
    return [];
  });
}
const pick = (clients: MaintenanceSqlClient[]) => (url: string) =>
  clients[FAMILIES.findIndex((family) => url.includes(`/${family}?`))];
const sqlOf = (client: MaintenanceSqlClient) =>
  vi.mocked(client.query).mock.calls.map(([sql]) => sql);

const GRANTS = [
  'GRANT USAGE ON SCHEMA public TO "test_control_runtime"',
  'REVOKE CREATE ON SCHEMA public FROM "test_control_runtime"',
  'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_control_runtime"',
  'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "test_control_runtime"',
  'GRANT SELECT ON TABLE "control_operation_targets", "control_operations", "control_release_migration_rollouts", "control_release_migration_targets" TO "test_control_runtime"',
];

describe('the Control runtime role grants', () => {
  it('are SELECT on the fence tables only: no write, DDL, other table or migration table', () => {
    expect(controlRuntimeGrantStatements('test_control_runtime')).toEqual(GRANTS);
    for (const sql of GRANTS.filter((statement) => statement.startsWith('GRANT')))
      expect(sql).not.toMatch(
        /INSERT|UPDATE|DELETE|TRUNCATE|CREATE|REFERENCES|TRIGGER|MAINTAIN|ALL PRIVILEGES|migration_metadata|control_key_states/u
      );
    expect(() => controlRuntimeGrantStatements('Bad Role')).toThrow(
      'aws_database_initialization_invalid'
    );
  });

  it('name every table the shared rollout status read touches, and nothing else', async () => {
    // Drive every statement of the read: an operation row exists, so the follow-ups run too.
    const statements: string[] = [];
    const port = {
      async queryOne<T>(sql: string): Promise<T | null> {
        statements.push(sql);
        return (
          sql.includes('FROM control_operations')
            ? { operation_id: 'op-1', status: 'running', updated_at: 1 }
            : { count: 0 }
        ) as T;
      },
      async query<T>(sql: string): Promise<T[]> {
        statements.push(sql);
        return [];
      },
    };
    await readReleaseMigrationRolloutStatus(port, 'env-1');
    expect(statements).toHaveLength(4);
    const tables = new Set(
      statements.flatMap((sql) =>
        [...sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gu)].map((m) => m[1])
      )
    );
    expect([...tables].sort()).toEqual([...CONTROL_ROLLOUT_READER_TABLES]);
  });

  it('come from the canonical Control manifest, which excludes the migration table', () => {
    for (const table of CONTROL_ROLLOUT_READER_TABLES)
      expect(CONTROL_RUNTIME_PERMISSION_MANIFEST.tables).toContain(table);
    expect(CONTROL_RUNTIME_PERMISSION_MANIFEST.migrationTables).toEqual(['migration_metadata']);
  });

  it('name tables the control-postgresql stream creates and keeps', async () => {
    const schema = await loadMaintenanceMigrations(
      'control',
      new URL('../../../../', import.meta.url)
    );
    expect(schema.files).toEqual([
      '001_control_rollout_status.sql',
      '002_consolidate_control_backup_boundaries.sql',
      '003_consolidate_control_schema.sql',
      '004_control_dr_reassert_deletions.sql',
    ]);
    expect(schema.digest).toMatch(/^[a-f0-9]{64}$/u);
    for (const table of CONTROL_ROLLOUT_READER_TABLES)
      expect(schema.sql).toMatch(new RegExp(`CREATE TABLE ${table}\\b`, 'u'));
    expect(schema.sql).not.toMatch(/CREATE\s+(?:OR\s+REPLACE\s+)?(?:TRIGGER|FUNCTION)|plpgsql/iu);
    // No seed rows: an empty Control database is what a fresh environment starts from.
    expect(schema.sql).not.toMatch(/INSERT\s+INTO\s+control_/iu);
  });
});

describe('optional control database family', () => {
  const run = async (
    options: { existing?: boolean; runtime?: Partial<typeof controlRuntime> | null } = {}
  ) => {
    const master = masterOf({ existing: options.existing });
    const clients = FAMILIES.map((family) => targetFor(family, options.existing));
    const receipt = await initializeMaintenanceDatabases({
      master,
      initializationId,
      databases,
      migrations,
      adminRuntime,
      adminReaders,
      controlRuntime: { ...controlRuntime, ...options.runtime },
      clientFactory: pick(clients),
    });
    return { receipt, master: sqlOf(master), control: sqlOf(clients[4]), clients };
  };

  it('creates its own database, migrates it, then creates the runtime role with SELECT only', async () => {
    const { receipt, master, control } = await run();
    expect(receipt.at(-1)).toEqual({
      family: 'control',
      database: 'test_control',
      schemaSha256: 'control-digest',
    });
    expect(master).toContain(
      `CREATE DATABASE "test_control" OWNER "test_control" TEMPLATE template0 ENCODING 'UTF8'`
    );
    expect(master).toContain('REVOKE ALL ON DATABASE "test_control" FROM PUBLIC');
    const create = master.indexOf(
      `CREATE ROLE "test_control_runtime" LOGIN PASSWORD '${'e'.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
    );
    expect(create).toBeGreaterThan(
      master.indexOf('REVOKE ALL ON DATABASE "test_control" FROM PUBLIC')
    );
    expect(master.slice(create - 1, create + 6)).toEqual([
      'BEGIN',
      master[create],
      `COMMENT ON ROLE "test_control_runtime" IS '${marker}'`,
      'COMMIT',
      'SET ROLE "test_control"',
      'GRANT CONNECT ON DATABASE "test_control" TO "test_control_runtime"',
      'RESET ROLE',
    ]);
    // CONNECT on its own database only, and no role membership either way.
    expect(
      master.filter((sql) => sql.includes('"test_control_runtime"') && sql.startsWith('GRANT'))
    ).toEqual(['GRANT CONNECT ON DATABASE "test_control" TO "test_control_runtime"']);
    expect(control.indexOf('CREATE TABLE control_data(id text)')).toBeLessThan(
      control.lastIndexOf('BEGIN')
    );
    expect(control.slice(control.lastIndexOf('BEGIN') + 1)).toEqual([...GRANTS, 'COMMIT']);
  });

  it('re-applies the same rights on a re-run without creating or migrating anything', async () => {
    const { master, control } = await run({ existing: true });
    expect(master.some((sql) => sql.startsWith('CREATE'))).toBe(false);
    expect(control.some((sql) => sql.startsWith('CREATE'))).toBe(false);
    expect(control.slice(control.lastIndexOf('BEGIN') + 1)).toEqual([...GRANTS, 'COMMIT']);
  });

  it.each([
    ['a role not named <database>_runtime', { user: 'test_control_reader' }],
    ['a role equal to its owner', { user: 'test_control' }],
    ['a short password', { password: 'e'.repeat(42) }],
  ])('refuses %s before any query', async (_label, runtime) => {
    const master = masterOf();
    await expect(
      initializeMaintenanceDatabases({
        master,
        initializationId,
        databases,
        migrations,
        adminRuntime,
        adminReaders,
        controlRuntime: { ...controlRuntime, ...runtime },
      })
    ).rejects.toThrow('aws_database_initialization_invalid');
    expect(master.query).not.toHaveBeenCalled();
  });

  it('refuses the database without its runtime role, and the role without its database', async () => {
    const { control: _control, ...withoutControl } = databases as Record<string, unknown>;
    const { control: _schema, ...withoutSchema } = migrations as Record<string, unknown>;
    for (const input of [
      { databases, migrations },
      { databases: withoutControl, migrations: withoutSchema, controlRuntime },
      { databases, migrations: withoutSchema, controlRuntime },
    ]) {
      const master = masterOf();
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          adminRuntime,
          adminReaders,
          ...(input as Pick<
            Parameters<typeof initializeMaintenanceDatabases>[0],
            'databases' | 'migrations'
          >),
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(master.query).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['a foreign role', { marker: 'somebody-else', safe: true }],
    ['an unsafe role', { marker, safe: false }],
  ])(
    'refuses a runtime role name already used by %s before any change',
    async (_l, controlRole) => {
      const master = masterOf({ controlRole });
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases,
          migrations,
          adminRuntime,
          adminReaders,
          controlRuntime,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(
        vi.mocked(master.query).mock.calls.some(([sql]) => /CREATE|REVOKE|GRANT/u.test(sql))
      ).toBe(false);
    }
  );

  it('fits the role name within 63 characters for the longest stack prefix', () => {
    // deploy/saml-idp-db-bootstrap.yaml: DatabasePrefix ^authrim_dr_[a-z0-9_]{1,30}$.
    const prefix = `authrim_dr_${'a'.repeat(30)}`;
    expect(`${prefix}_control_runtime`.length).toBeLessThanOrEqual(63);
  });
});
