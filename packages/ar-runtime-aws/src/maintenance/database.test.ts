import { describe, expect, it, vi } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CORE_RUNTIME_PERMISSION_MANIFEST,
  PII_RUNTIME_PERMISSION_MANIFEST,
} from '../../../ar-lib-core/src/db/runtime-role-permissions';
import {
  ADMIN_RUNTIME_TABLES,
  ADMIN_RUNTIME_VIEWS,
  adminReaderGrantStatements,
  adminCoreWriterGrantStatements,
  adminLookupWriterGrantStatements,
  adminPiiWriterGrantStatements,
  adminRuntimeGrantStatements,
  adminSettingsReaderGrantStatements,
  adminIdentityMappingReaderGrantStatements,
  adminIdentityMappingReviewWriterGrantStatements,
  assertMaintenanceTls,
  DATABASE_FAMILIES,
  initializeMaintenanceDatabases,
  loadMaintenanceMigrations,
  maintenanceDatabaseUrl,
  tenantCoreEndUserGrantStatements,
  tenantCorePublicationGrantStatements,
  tenantLookupPublicationGrantStatements,
  tenantPiiEndUserGrantStatements,
  withMaintenanceLock,
  type MaintenanceSqlClient,
  ADMIN_READER_FAMILIES,
} from './database';
import {
  handler,
  parseMaintenanceAction,
  parseMaintenanceConfiguration,
} from './db-bootstrap-handler';

const initializationId = '01234567-89ab-cdef-0123-456789abcdef';
const marker = `authrim-initialization:${initializationId}`;
const dbs = Object.fromEntries(
  DATABASE_FAMILIES.map((family) => [
    family,
    {
      name: `test_${family}`,
      user: `test_${family}`,
      password: 'a'.repeat(43),
      connectionString: `postgresql://test_${family}:password@db.example/${family}?sslmode=verify-full`,
    },
  ])
) as Parameters<typeof initializeMaintenanceDatabases>[0]['databases'];
const migrations = Object.fromEntries(
  DATABASE_FAMILIES.map((family) => [
    family,
    {
      files: ['001.sql'],
      digest: `${family}-digest`,
      sql: `CREATE TABLE ${family}_data(id text)`,
    },
  ])
) as Parameters<typeof initializeMaintenanceDatabases>[0]['migrations'];
function fakeClient(
  run: (sql: string, values?: unknown[]) => object[] = () => []
): MaintenanceSqlClient {
  return {
    connect: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      const rows = run(sql, values);
      return { rows, rowCount: rows.length };
    }) as MaintenanceSqlClient['query'],
  };
}
function masterWith(options: { existing?: boolean; foreign?: boolean } = {}) {
  return fakeClient((sql) => {
    if (sql.includes('FROM pg_database'))
      return options.existing
        ? DATABASE_FAMILIES.map((family) => ({
            name: `test_${family}`,
            owner: `test_${family}`,
            marker,
          }))
        : [];
    if (sql.includes('FROM pg_roles'))
      return options.existing || options.foreign
        ? DATABASE_FAMILIES.map((family) => ({
            name: `test_${family}`,
            marker: options.foreign ? 'somebody-else' : marker,
            safe: true,
          }))
        : [];
    if (sql.includes('SELECT current_user')) return [{ name: 'bootstrap_admin' }];
    return [];
  });
}
function targetFor(
  family: string,
  options: {
    initialized?: boolean;
    nonempty?: boolean;
    staleDigest?: boolean;
    setupClosed?: boolean;
  } = {}
) {
  return fakeClient((sql) => {
    if (sql.includes('FROM pg_stat_ssl')) return [{ ssl: true }];
    if (sql.includes('FROM admin_role_assignments'))
      return options.setupClosed ? [{ closed: 1 }] : [];
    if (sql.includes('FROM pg_class'))
      return options.initialized
        ? [{ name: 'authrim_aws_schema_initialization' }]
        : options.nonempty
          ? [{ name: 'customer_data' }]
          : [];
    if (sql.includes('FROM authrim_aws_schema_initialization'))
      return [
        {
          initialization_id: initializationId,
          family,
          digest: options.staleDigest ? 'changed' : `${family}-digest`,
        },
      ];
    if (
      sql.includes('FROM pg_proc') ||
      sql.includes('FROM pg_type') ||
      sql.includes('FROM pg_namespace')
    )
      return [{ count: '0' }];
    return [];
  });
}

describe('AWS maintenance database boundary', () => {
  it('uses TLS verification with escaped credentials and rejects alternate database hosts', () => {
    const result = maintenanceDatabaseUrl({
      host: 'db.example.ap-northeast-1.rds.amazonaws.com',
      port: 5432,
      username: 'bootstrap_admin',
      password: 'a/secret:@value-1234',
      database: 'postgres',
    });
    const parsed = new URL(result);
    expect(decodeURIComponent(parsed.password)).toBe('a/secret:@value-1234');
    expect(parsed.search).toBe('?sslmode=verify-full');
    expect(() =>
      maintenanceDatabaseUrl({
        host: 'localhost',
        port: 5432,
        username: 'u',
        password: 'a'.repeat(32),
        database: 'postgres',
      })
    ).toThrow('aws_database_initialization_invalid');
  });
  it('rejects a plaintext connection and releases a connection when the lock is busy', async () => {
    await expect(assertMaintenanceTls(fakeClient(() => [{ ssl: false }]))).rejects.toThrow(
      'aws_database_tls_required'
    );
    const client = fakeClient((sql) =>
      sql.includes('pg_stat_ssl') ? [{ ssl: true }] : [{ acquired: false }]
    );
    const run = vi.fn();
    await expect(withMaintenanceLock('test', initializationId, run, () => client)).rejects.toThrow(
      'aws_database_maintenance_busy'
    );
    expect(run).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalledOnce();
  });
  it('refuses an existing unrelated role before any DDL', async () => {
    const master = masterWith({ foreign: true });
    await expect(
      initializeMaintenanceDatabases({ master, initializationId, databases: dbs, migrations })
    ).rejects.toThrow('aws_database_initialization_invalid');
    expect(
      vi.mocked(master.query).mock.calls.some(([sql]) => /CREATE|ALTER|REVOKE|GRANT/.test(sql))
    ).toBe(false);
  });
  it('creates three separate owners and schemas with no public database access', async () => {
    const master = masterWith();
    const clients = DATABASE_FAMILIES.map((family) => targetFor(family));
    const receipt = await initializeMaintenanceDatabases({
      master,
      initializationId,
      databases: dbs,
      migrations,
      clientFactory: (url) =>
        clients[DATABASE_FAMILIES.findIndex((family) => url.includes(`/${family}?`))],
    });
    expect(receipt).toEqual(
      DATABASE_FAMILIES.map((family) => ({
        family,
        database: `test_${family}`,
        schemaSha256: `${family}-digest`,
      }))
    );
    const queries = vi.mocked(master.query).mock.calls.map(([sql]) => sql);
    for (const family of DATABASE_FAMILIES) {
      expect(queries).toContain(
        `GRANT "test_${family}" TO "bootstrap_admin" WITH SET TRUE, INHERIT FALSE`
      );
      expect(queries).toContain(`SET ROLE "test_${family}"`);
      expect(queries).toContain(`REVOKE ALL ON DATABASE "test_${family}" FROM PUBLIC`);
    }
    expect(queries.filter((sql) => sql.startsWith('RESET ROLE'))).toHaveLength(3);
    expect(queries.some((sql) => sql.startsWith('DROP'))).toBe(false);
    for (const client of clients) {
      expect(client.end).toHaveBeenCalledOnce();
    }
  });
  it('resumes only a matching initialization receipt and never reruns migrations', async () => {
    const master = masterWith({ existing: true });
    const clients = DATABASE_FAMILIES.map((family) => targetFor(family, { initialized: true }));
    await initializeMaintenanceDatabases({
      master,
      initializationId,
      databases: dbs,
      migrations,
      clientFactory: (url) =>
        clients[DATABASE_FAMILIES.findIndex((family) => url.includes(`/${family}?`))],
    });
    expect(vi.mocked(master.query).mock.calls.some(([sql]) => sql.startsWith('CREATE'))).toBe(
      false
    );
    for (const client of clients) {
      expect(vi.mocked(client.query).mock.calls.some(([sql]) => sql.startsWith('CREATE'))).toBe(
        false
      );
    }
  });
  it.each([{ nonempty: true }, { initialized: true, staleDigest: true }])(
    'rejects nonempty or changed schema and rolls back (%j)',
    async (options) => {
      const target = targetFor('core', options);
      await expect(
        initializeMaintenanceDatabases({
          master: masterWith({ existing: true }),
          initializationId,
          databases: dbs,
          migrations,
          clientFactory: () => target,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(vi.mocked(target.query).mock.calls.map(([sql]) => sql)).not.toContain('BEGIN');
      expect(vi.mocked(target.query).mock.calls.some(([sql]) => sql.startsWith('CREATE'))).toBe(
        false
      );
      expect(target.end).toHaveBeenCalledOnce();
    }
  );
  it('rolls back failed DDL without hiding the failure inside the initialization engine', async () => {
    const target = targetFor('core');
    const query = target.query;
    target.query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.startsWith('CREATE TABLE core_data')) throw new Error('synthetic SQL failure');
      return query(sql, values);
    }) as MaintenanceSqlClient['query'];
    await expect(
      initializeMaintenanceDatabases({
        master: masterWith(),
        initializationId,
        databases: dbs,
        migrations,
        clientFactory: () => target,
      })
    ).rejects.toThrow('synthetic SQL failure');
    expect(vi.mocked(target.query).mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
    expect(target.end).toHaveBeenCalledOnce();
  });
});

const environment = {
  AWS_REGION: 'ap-northeast-1',
  NODE_EXTRA_CA_CERTS: '/var/task/certs/rds-ca.pem',
  AUTHRIM_AWS_DB_HOST: 'db.example.ap-northeast-1.rds.amazonaws.com',
  AUTHRIM_AWS_DB_PORT: '5432',
  AUTHRIM_AWS_MASTER_SECRET_ARN: 'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:master',
  AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN:
    'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:config',
  AUTHRIM_AWS_JOB_CONFIG_SECRET_VERSION_ID: initializationId,
  AUTHRIM_AWS_RUNTIME_SECRET_ARN:
    'arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:runtime',
  AUTHRIM_AWS_INITIALIZATION_ID: initializationId,
  AUTHRIM_AWS_DATABASE_PREFIX: 'authrim_dr_rehearsal',
  AUTHRIM_AWS_ASSETS_BUCKET: 'bucket-example',
  AUTHRIM_AWS_BUCKET_OWNER: '123456789012',
  AUTHRIM_AWS_ASSET_PREFIX: 'rehearsal/1/',
  AUTHRIM_AWS_FIXTURE_KEY: 'rehearsal/1/fixture.json',
  AUTHRIM_AWS_FIXTURE_VERSION_ID: 'version-1',
  AUTHRIM_AWS_FIXTURE_SHA256: 'a'.repeat(64),
};
describe('manual maintenance entry', () => {
  it('pins account, secret versions, asset prefix, database destination and CA configuration', () => {
    expect(parseMaintenanceConfiguration(environment).databasePrefix).toBe('authrim_dr_rehearsal');
    for (const changed of [
      { AUTHRIM_AWS_DB_HOST: 'other.example.test' },
      {
        AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN:
          'arn:aws:secretsmanager:ap-northeast-1:999999999999:secret:other',
      },
      { AUTHRIM_AWS_FIXTURE_KEY: 'different/fixture.json' },
      { AUTHRIM_AWS_FIXTURE_VERSION_ID: 'null' },
      { NODE_EXTRA_CA_CERTS: '' },
    ])
      expect(() => parseMaintenanceConfiguration({ ...environment, ...changed })).toThrow(
        'aws_maintenance_configuration_invalid'
      );
  });
  it('rejects arbitrary SQL and altered destinations in invocation payloads', () => {
    expect(parseMaintenanceAction({ action: 'initialize' })).toEqual({ action: 'initialize' });
    expect(parseMaintenanceAction({ action: 'inspect-audit-session-ids' })).toEqual({
      action: 'inspect-audit-session-ids',
    });
    expect(parseMaintenanceAction({ action: 'repair-audit-session-ids' })).toEqual({
      action: 'repair-audit-session-ids',
    });
    expect(() =>
      parseMaintenanceAction({ action: 'repair-audit-session-ids', sql: 'SELECT 1' })
    ).toThrow();
    expect(() =>
      parseMaintenanceAction({ action: 'initialize', database: 'production' })
    ).toThrow();
    expect(() =>
      parseMaintenanceAction({ action: 'query', sql: 'DROP DATABASE production' })
    ).toThrow();
    expect(() => parseMaintenanceAction({ action: 'verify' })).toThrow();
    expect(() => parseMaintenanceAction({ action: 'authenticate' })).toThrow();
    expect(() => parseMaintenanceAction({ action: 'prepare-browser-sp' })).toThrow();
    expect(() =>
      parseMaintenanceConfiguration({
        ...environment,
        AUTHRIM_AWS_BROWSER_SP_SECRET_ARN: environment.AUTHRIM_AWS_MASTER_SECRET_ARN,
      })
    ).toThrow();
    expect(() =>
      parseMaintenanceAction({ action: 'authenticate', evidence: {}, credential: 'injected' })
    ).toThrow();
    expect(parseMaintenanceAction({ action: 'authenticate', evidence: {} })).toEqual({
      action: 'authenticate',
      evidence: {},
    });
  });
  it('never exposes malformed input or an underlying secret in public errors', async () => {
    await expect(handler({ action: 'secret-value-should-not-appear' })).rejects.toThrow(
      /^aws_database_maintenance_failed:validate$/u
    );
  });
});

describe('optional admin database family', () => {
  const FOUR = [...DATABASE_FAMILIES, 'admin'] as const;
  const adminDb = {
    name: 'test_admin',
    user: 'test_admin',
    password: 'a'.repeat(43),
    connectionString: 'postgresql://test_admin:password@db.example/admin?sslmode=verify-full',
  };
  const adminMigration = {
    files: ['001_admin_identity.sql'],
    digest: 'admin-digest',
    sql: 'CREATE TABLE admin_users(id text)',
  };
  const withAdmin = { ...dbs, admin: adminDb };
  const migrationsWithAdmin = { ...migrations, admin: adminMigration };
  const adminRuntime = {
    user: 'test_admin_runtime',
    password: 'b'.repeat(43),
    connectionString:
      'postgresql://test_admin_runtime:password@db.example/admin?sslmode=verify-full',
    profile: 'read_only' as const,
  };
  const adminReaders = {
    core: {
      user: 'test_core_reader',
      password: 'c'.repeat(43),
      connectionString:
        'postgresql://test_core_reader:password@db.example/core?sslmode=verify-full',
    },
    pii: {
      user: 'test_pii_reader',
      password: 'd'.repeat(43),
      connectionString: 'postgresql://test_pii_reader:password@db.example/pii?sslmode=verify-full',
    },
  };
  const READERS = ['test_core_reader', 'test_pii_reader'];
  function masterOf(
    options: {
      existing?: boolean;
      runtimeRole?: { marker: string; safe: boolean } | null;
      runtimeDatabase?: boolean;
      readerRole?: { name: string; marker: string; safe: boolean };
      readerDatabase?: string;
    } = {}
  ) {
    const runtimeRole =
      options.runtimeRole !== undefined
        ? options.runtimeRole
        : options.existing
          ? { marker, safe: true }
          : null;
    return fakeClient((sql) => {
      if (sql.includes('FROM pg_database'))
        return [
          ...(options.existing
            ? FOUR.map((family) => ({ name: `test_${family}`, owner: `test_${family}`, marker }))
            : []),
          ...(options.runtimeDatabase
            ? [{ name: 'test_admin_runtime', owner: 'test_admin_runtime', marker: null }]
            : []),
          ...(options.readerDatabase
            ? [{ name: options.readerDatabase, owner: options.readerDatabase, marker: null }]
            : []),
        ];
      if (sql.includes('FROM pg_roles'))
        return [
          ...(options.existing
            ? FOUR.map((family) => ({ name: `test_${family}`, marker, safe: true }))
            : []),
          ...(runtimeRole ? [{ name: 'test_admin_runtime', ...runtimeRole }] : []),
          ...(options.existing && !options.readerRole
            ? READERS.map((name) => ({ name, marker, safe: true }))
            : []),
          ...(options.readerRole ? [options.readerRole] : []),
        ];
      if (sql.includes('SELECT current_user')) return [{ name: 'bootstrap_admin' }];
      return [];
    });
  }
  const pick = (clients: MaintenanceSqlClient[]) => (url: string) =>
    clients[FOUR.findIndex((family) => url.includes(`/${family}?`))];

  it('loads the lookup schema from the lookup-postgresql stream, its time placeholder rendered', async () => {
    const schema = await loadMaintenanceMigrations(
      'lookup',
      new URL('../../../../', import.meta.url)
    );
    expect(schema.files).toEqual([
      '001_lookup_directory.sql',
      '002_consolidate_lookup_schema.sql',
      '003_lookup_identifier_retired_at.sql',
    ]);
    expect(schema.sql).toContain('lookup_tenant_aliases');
    expect(schema.sql).toContain('lookup_bucket_counters');
    expect(schema.sql).not.toContain('__AUTHRIM_NOW_EPOCH_SECONDS__');
    expect(schema.sql).not.toMatch(/CREATE (?:OR REPLACE )?(?:TRIGGER|FUNCTION)/iu);
  });

  it('loads the admin schema from the admin-postgresql stream through the shared path', async () => {
    const schema = await loadMaintenanceMigrations(
      'admin',
      new URL('../../../../', import.meta.url)
    );
    expect(schema.files).toEqual([
      '001_admin_identity.sql',
      '002_consolidate_snapshot_boundaries.sql',
      '003_consolidate_tenant_backup_control_plane.sql',
      '004_consolidate_mapping_federation_vault.sql',
      '005_consolidate_admin_schema.sql',
      '006_log_iceberg_outbox_neighbours_index.sql',
      '007_admin_coordination_identifier_write_ban.sql',
      '008_admin_coordination_tenant_runtime_bootstrap.sql',
      '009_drop_admin_abac_rebac_policies.sql',
    ]);
    expect(schema.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(schema.sql).toContain('CREATE TABLE admin_users');
    expect(schema.sql).not.toMatch(/CREATE\s+(?:OR\s+REPLACE\s+)?(?:TRIGGER|FUNCTION)|plpgsql/iu);
  });
  it('creates and initializes a fourth database with the admin migration digest', async () => {
    const schema = await loadMaintenanceMigrations(
      'admin',
      new URL('../../../../', import.meta.url)
    );
    const master = masterOf();
    const clients = FOUR.map((family) => targetFor(family));
    const receipt = await initializeMaintenanceDatabases({
      master,
      initializationId,
      databases: withAdmin,
      migrations: { ...migrations, admin: schema },
      adminRuntime,
      adminReaders,
      clientFactory: pick(clients),
    });
    expect(receipt).toEqual([
      ...DATABASE_FAMILIES.map((family) => ({
        family,
        database: `test_${family}`,
        schemaSha256: `${family}-digest`,
      })),
      { family: 'admin', database: 'test_admin', schemaSha256: schema.digest },
    ]);
    const queries = vi.mocked(master.query).mock.calls.map(([sql]) => sql);
    expect(vi.mocked(master.query).mock.calls[0][1]).toEqual([
      ['test_core', 'test_pii', 'test_state', 'test_admin', 'test_admin_runtime', ...READERS],
    ]);
    expect(queries).toContain(
      'GRANT "test_admin" TO "bootstrap_admin" WITH SET TRUE, INHERIT FALSE'
    );
    expect(queries).toContain(
      `CREATE DATABASE "test_admin" OWNER "test_admin" TEMPLATE template0 ENCODING 'UTF8'`
    );
    expect(queries).toContain('REVOKE ALL ON DATABASE "test_admin" FROM PUBLIC');
    // One per family, plus one around each restricted role's GRANT CONNECT.
    expect(queries.filter((sql) => sql.startsWith('RESET ROLE'))).toHaveLength(7);
    const admin = vi.mocked(clients[3].query).mock.calls;
    expect(admin.map(([sql]) => sql)).toContain(
      'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
    );
    expect(admin.map(([sql]) => sql)).toContain(schema.sql);
    expect(
      admin.find(([sql]) => sql.startsWith('INSERT INTO authrim_aws_schema_initialization'))?.[1]
    ).toEqual([initializationId, 'admin', schema.digest]);
    expect(clients[2].end).toHaveBeenCalledOnce();
    // Core, PII and Admin are opened once to migrate and once to set a restricted role's rights.
    for (const index of [0, 1, 3]) expect(clients[index].end).toHaveBeenCalledTimes(2);
  });
  it('re-runs an opted-in initialization without creating or migrating anything again', async () => {
    const master = masterOf({ existing: true });
    const clients = FOUR.map((family) => targetFor(family, { initialized: true }));
    const receipt = await initializeMaintenanceDatabases({
      master,
      initializationId,
      databases: withAdmin,
      migrations: migrationsWithAdmin,
      adminRuntime,
      adminReaders,
      clientFactory: pick(clients),
    });
    expect(receipt.map((row) => row.family)).toEqual([...FOUR]);
    expect(vi.mocked(master.query).mock.calls.some(([sql]) => sql.startsWith('CREATE'))).toBe(
      false
    );
    for (const client of clients)
      expect(vi.mocked(client.query).mock.calls.some(([sql]) => sql.startsWith('CREATE'))).toBe(
        false
      );
  });
  it('refuses an admin database that holds another family initialization row', async () => {
    const clients = FOUR.map((family) =>
      targetFor(family === 'admin' ? 'core' : family, { initialized: true })
    );
    await expect(
      initializeMaintenanceDatabases({
        master: masterOf({ existing: true }),
        initializationId,
        databases: withAdmin,
        migrations: migrationsWithAdmin,
        adminRuntime,
        adminReaders,
        clientFactory: pick(clients),
      })
    ).rejects.toThrow('aws_database_initialization_invalid');
    expect(vi.mocked(clients[3].query).mock.calls.map(([sql]) => sql)).not.toContain('BEGIN');
  });
  it.each(['test_core', 'test_pii', 'test_state'])(
    'refuses an admin database named %s before any query',
    async (name) => {
      const master = masterOf();
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: { ...dbs, admin: { ...adminDb, name, user: name } },
          migrations: migrationsWithAdmin,
          adminRuntime: { ...adminRuntime, user: `${name}_runtime` },
          adminReaders,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(master.query).not.toHaveBeenCalled();
    }
  );
  it('refuses an admin role whose name differs from its database before any change', async () => {
    const master = masterOf();
    await expect(
      initializeMaintenanceDatabases({
        master,
        initializationId,
        databases: { ...dbs, admin: { ...adminDb, user: 'test_other' } },
        migrations: migrationsWithAdmin,
        adminRuntime,
        adminReaders,
      })
    ).rejects.toThrow('aws_database_initialization_invalid');
    expect(
      vi.mocked(master.query).mock.calls.some(([sql]) => /CREATE|REVOKE|GRANT/.test(sql))
    ).toBe(false);
  });
  it.each([
    [
      'a database without its migrations',
      { databases: withAdmin, migrations, adminRuntime, adminReaders },
    ],
    [
      'migrations without the database',
      { databases: dbs, migrations: migrationsWithAdmin, adminRuntime, adminReaders },
    ],
    [
      'an admin database without its runtime role',
      { databases: withAdmin, migrations: migrationsWithAdmin, adminReaders },
    ],
    [
      'a runtime role without the admin database',
      { databases: dbs, migrations, adminRuntime, adminReaders },
    ],
    [
      'an admin database without its reader roles',
      { databases: withAdmin, migrations: migrationsWithAdmin, adminRuntime },
    ],
    ['reader roles without the admin database', { databases: dbs, migrations, adminReaders }],
    [
      'only the Core reader role',
      {
        databases: withAdmin,
        migrations: migrationsWithAdmin,
        adminRuntime,
        adminReaders: { core: adminReaders.core } as typeof adminReaders,
      },
    ],
  ])('refuses %s before any query', async (_label, input) => {
    const master = masterOf();
    await expect(
      initializeMaintenanceDatabases({ master, initializationId, ...input })
    ).rejects.toThrow('aws_database_initialization_invalid');
    expect(master.query).not.toHaveBeenCalled();
  });
  it('keeps an opted-out initialization to the three families', async () => {
    const master = masterOf();
    const clients = FOUR.map((family) => targetFor(family));
    const receipt = await initializeMaintenanceDatabases({
      master,
      initializationId,
      databases: dbs,
      migrations,
      clientFactory: pick(clients),
    });
    expect(receipt.map((row) => row.family)).toEqual([...DATABASE_FAMILIES]);
    expect(vi.mocked(master.query).mock.calls.some(([sql]) => sql.includes('test_admin'))).toBe(
      false
    );
    expect(clients[3].connect).not.toHaveBeenCalled();
  });

  describe('admin runtime role', () => {
    const runtimeTablesSql = ADMIN_RUNTIME_TABLES.map((name) => `"${name}"`).join(', ');
    const runtimeViewsSql = ADMIN_RUNTIME_VIEWS.map((name) => `"${name}"`).join(', ');
    const SELECT_ALL = `GRANT SELECT ON TABLE ${runtimeTablesSql}, ${runtimeViewsSql} TO "test_admin_runtime"`;
    const READ_ONLY = [
      'GRANT USAGE ON SCHEMA public TO "test_admin_runtime"',
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_admin_runtime"',
      SELECT_ALL,
      'GRANT INSERT, DELETE ON TABLE "admin_sessions" TO "test_admin_runtime"',
      'GRANT UPDATE ("last_activity_at") ON TABLE "admin_sessions" TO "test_admin_runtime"',
      'GRANT UPDATE ("counter", "last_used_at") ON TABLE "admin_credentials" TO "test_admin_runtime"',
    ];
    const SETUP = [
      ...READ_ONLY,
      'GRANT UPDATE ("status", "used_at", "used_ip") ON TABLE "admin_setup_tokens" TO "test_admin_runtime"',
      'GRANT INSERT ON TABLE "admin_credentials" TO "test_admin_runtime"',
      'GRANT UPDATE ("passkey_setup_completed", "updated_at") ON TABLE "admin_users" TO "test_admin_runtime"',
    ];
    // A settings save committed with its admin audit record (and nothing on admins or roles).
    const SETTINGS = [
      ...READ_ONLY,
      'GRANT INSERT ON TABLE "settings_documents" TO "test_admin_runtime"',
      'GRANT UPDATE ("document_json", "version_hash", "revision", "projection_state", "updated_at", "projected_at") ON TABLE "settings_documents" TO "test_admin_runtime"',
      'GRANT INSERT ON TABLE "log_iceberg_records" TO "test_admin_runtime"',
      'GRANT UPDATE ("state") ON TABLE "log_iceberg_records" TO "test_admin_runtime"',
      'GRANT INSERT ON TABLE "admin_audit_log" TO "test_admin_runtime"',
      'GRANT UPDATE ("receipt_hmac") ON TABLE "admin_audit_log" TO "test_admin_runtime"',
    ];
    // The settings grants plus managing the administrators, each change with its audit record.
    const ADMINISTRATION = [
      ...SETTINGS,
      'GRANT UPDATE ("email", "name", "status", "mfa_enabled", "is_active", "failed_login_count", "locked_until", "second_factor_reenroll_until", "updated_at") ON TABLE "admin_users" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_credentials" TO "test_admin_runtime"',
      'GRANT UPDATE ("device_name", "backup_state", "status", "revoked_at", "updated_at") ON TABLE "admin_credentials" TO "test_admin_runtime"',
      'GRANT UPDATE ("passkey_verified_at", "passkey_credential_id", "second_factor_id", "second_factor_verified_at") ON TABLE "admin_sessions" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_roles" TO "test_admin_runtime"',
      'GRANT UPDATE ("display_name", "description", "permissions_json", "hierarchy_level", "inherits_from", "updated_at") ON TABLE "admin_roles" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_role_assignments" TO "test_admin_runtime"',
      'GRANT UPDATE ("scope_type", "scope_id", "expires_at") ON TABLE "admin_role_assignments" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_groups" TO "test_admin_runtime"',
      'GRANT UPDATE ("display_name", "description", "revision", "updated_at") ON TABLE "admin_groups" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_group_members" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_group_role_grants" TO "test_admin_runtime"',
      'GRANT UPDATE ("expires_at", "updated_at") ON TABLE "admin_group_role_grants" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_ip_allowlist" TO "test_admin_runtime"',
      'GRANT UPDATE ("ip_range", "ip_version", "description", "enabled", "updated_at") ON TABLE "admin_ip_allowlist" TO "test_admin_runtime"',
      'GRANT INSERT ON TABLE "admin_notices" TO "test_admin_runtime"',
      'GRANT UPDATE ("resolved_at", "resolved_by") ON TABLE "admin_notices" TO "test_admin_runtime"',
      'GRANT INSERT ON TABLE "approval_requests" TO "test_admin_runtime"',
      'GRANT UPDATE ("approvals_json", "status", "decided_at", "updated_at") ON TABLE "approval_requests" TO "test_admin_runtime"',
      'GRANT INSERT ON TABLE "admin_notice_deliveries" TO "test_admin_runtime"',
      'GRANT UPDATE ("status", "updated_at", "last_error", "next_attempt_at") ON TABLE "internal_notification_events" TO "test_admin_runtime"',
      'GRANT UPDATE ("status", "updated_at") ON TABLE "admin_coordination_state" TO "test_admin_runtime"',
      'GRANT INSERT, DELETE ON TABLE "admin_onboarding_progress" TO "test_admin_runtime"',
    ];
    const READ_WRITE = [
      'GRANT USAGE ON SCHEMA public TO "test_admin_runtime"',
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_admin_runtime"',
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${runtimeTablesSql} TO "test_admin_runtime"`,
      `GRANT SELECT ON TABLE ${runtimeViewsSql} TO "test_admin_runtime"`,
    ];
    const run = async (
      options: Parameters<typeof masterOf>[0] = {},
      runtime: typeof adminRuntime | { profile: string } = adminRuntime,
      setupClosed = false
    ) => {
      const master = masterOf(options);
      const clients = FOUR.map((family) =>
        targetFor(family, { initialized: options.existing, setupClosed })
      );
      const applied: string[] = [];
      await initializeMaintenanceDatabases({
        master,
        initializationId,
        databases: withAdmin,
        migrations: migrationsWithAdmin,
        adminRuntime: { ...adminRuntime, ...runtime } as typeof adminRuntime,
        adminReaders,
        clientFactory: pick(clients),
        now: () => 1_700_000_000_000,
        onAdminRuntimeProfile: (profile) => applied.push(profile),
      });
      return {
        applied,
        closureChecks: vi
          .mocked(clients[3].query)
          .mock.calls.filter(([sql]) => sql.includes('FROM admin_role_assignments')),
        master: vi.mocked(master.query).mock.calls.map(([sql]) => sql),
        admin: vi.mocked(clients[3].query).mock.calls.map(([sql]) => sql),
        core: vi.mocked(clients[0].query).mock.calls.map(([sql]) => sql),
        pii: vi.mocked(clients[1].query).mock.calls.map(([sql]) => sql),
      };
    };
    // The grant transaction, without the setup-closure check that the setup profile runs first.
    const grantsOf = (admin: string[]) =>
      admin
        .slice(admin.lastIndexOf('BEGIN') + 1, -1)
        .filter((sql) => !sql.includes('FROM admin_role_assignments'));

    it('emits the exact statements of each profile', () => {
      expect(ADMIN_RUNTIME_TABLES).toHaveLength(71);
      expect(ADMIN_RUNTIME_TABLES).toContain('admin_credentials');
      expect(ADMIN_RUNTIME_TABLES).not.toContain('admin_passkeys');
      expect(ADMIN_RUNTIME_TABLES).not.toContain('admin_notice_dismissals');
      expect(ADMIN_RUNTIME_TABLES).not.toContain('migration_metadata');
      expect(adminRuntimeGrantStatements('test_admin_runtime', 'read_only')).toEqual(READ_ONLY);
      expect(adminRuntimeGrantStatements('test_admin_runtime', 'read_write')).toEqual(READ_WRITE);
      expect(adminRuntimeGrantStatements('test_admin_runtime', 'setup')).toEqual(SETUP);
      expect(adminRuntimeGrantStatements('test_admin_runtime', 'settings')).toEqual(SETTINGS);
      expect(adminRuntimeGrantStatements('test_admin_runtime', 'administration')).toEqual(
        ADMINISTRATION
      );
      // Nothing on the audit tables beyond what `settings` grants, and never an admin account
      // created or removed, nor a setup token or invitation touched.
      const added = ADMINISTRATION.slice(SETTINGS.length).join('\n');
      expect(added).not.toMatch(/"(?:log_iceberg_records|admin_audit_log|settings_documents)"/u);
      expect(added).not.toMatch(
        /GRANT [A-Z, ]*\b(?:INSERT|DELETE)\b[A-Z, ]* ON TABLE "admin_users"/u
      );
      expect(added).not.toMatch(/"(?:admin_setup_tokens|admin_invitations)"/u);
      for (const sql of [...READ_ONLY, ...READ_WRITE, ...SETUP, ...SETTINGS, ...ADMINISTRATION])
        expect(sql).not.toMatch(/TRUNCATE|CREATE|REFERENCES|TRIGGER|MAINTAIN|ALL PRIVILEGES/u);
    });
    it('creates the runtime role and grants the read_only profile after the schema', async () => {
      const { master, admin } = await run();
      const create = master.indexOf(
        `CREATE ROLE "test_admin_runtime" LOGIN PASSWORD '${'b'.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
      );
      expect(create).toBeGreaterThan(
        master.indexOf('REVOKE ALL ON DATABASE "test_admin" FROM PUBLIC')
      );
      expect(master.slice(create - 1, create + 6)).toEqual([
        'BEGIN',
        master[create],
        `COMMENT ON ROLE "test_admin_runtime" IS '${marker}'`,
        'COMMIT',
        'SET ROLE "test_admin"',
        'GRANT CONNECT ON DATABASE "test_admin" TO "test_admin_runtime"',
        'RESET ROLE',
      ]);
      // The runtime role is not made a member of, or granted to, any other role.
      expect(master.some((sql) => /GRANT "test_admin_runtime" TO/u.test(sql))).toBe(false);
      expect(admin.indexOf(adminMigration.sql)).toBeLessThan(admin.lastIndexOf('BEGIN'));
      expect(grantsOf(admin)).toEqual(READ_ONLY);
      expect(admin.at(-1)).toBe('COMMIT');
    });
    it('re-applies the same rights on a re-run without creating the role again', async () => {
      const { master, admin } = await run({ existing: true });
      expect(master.some((sql) => sql.startsWith('CREATE'))).toBe(false);
      expect(master).toContain('GRANT CONNECT ON DATABASE "test_admin" TO "test_admin_runtime"');
      expect(grantsOf(admin)).toEqual(READ_ONLY);
    });
    it('converges when the profile switches in either direction', async () => {
      const toWrite = await run({ existing: true }, { profile: 'read_write' });
      expect(grantsOf(toWrite.admin)).toEqual(READ_WRITE);
      const back = await run({ existing: true }, { profile: 'read_only' });
      const grants = grantsOf(back.admin);
      // Everything is revoked before the narrower rights are granted, in one transaction.
      expect(grants.indexOf(READ_ONLY[1])).toBeLessThan(grants.indexOf(SELECT_ALL));
      expect(grants.some((sql) => sql.includes('INSERT, UPDATE'))).toBe(false);
    });
    it('converges from setup back to read_only', async () => {
      const toSetup = await run({ existing: true }, { profile: 'setup' });
      expect(grantsOf(toSetup.admin)).toEqual(SETUP);
      const back = await run({ existing: true }, { profile: 'read_only' });
      expect(grantsOf(back.admin)).toEqual(READ_ONLY);
      for (const sql of SETUP.slice(READ_ONLY.length))
        expect(grantsOf(back.admin)).not.toContain(sql);
    });
    it('grants setup while no administrator has enrolled (an empty database included)', async () => {
      for (const existing of [false, true]) {
        const result = await run({ existing }, { profile: 'setup' });
        expect(grantsOf(result.admin)).toEqual(SETUP);
        expect(result.applied).toEqual(['setup']);
        expect(result.closureChecks).toEqual([
          [expect.stringContaining("'role_ar_super_admin'"), [1_700_000_000_000]],
        ]);
      }
    });
    it('grants read_only instead of setup once setup is closed, checked inside the grant transaction', async () => {
      const result = await run({ existing: true }, { profile: 'setup' }, true);
      expect(grantsOf(result.admin)).toEqual(READ_ONLY);
      for (const sql of SETUP.slice(READ_ONLY.length)) expect(result.admin).not.toContain(sql);
      expect(result.applied).toEqual(['read_only']);
      // BEGIN, the closure check, then the grants and COMMIT on the same owner connection.
      const begin = result.admin.lastIndexOf('BEGIN');
      expect(result.admin[begin + 1]).toContain('FROM admin_role_assignments');
      expect(result.admin.at(-1)).toBe('COMMIT');
    });
    it('grants the administration profile on a re-run, and back to read_only', async () => {
      const toAdministration = await run({ existing: true }, { profile: 'administration' });
      expect(grantsOf(toAdministration.admin)).toEqual(ADMINISTRATION);
      expect(toAdministration.applied).toEqual(['administration']);
      const back = await run({ existing: true }, { profile: 'read_only' });
      expect(grantsOf(back.admin)).toEqual(READ_ONLY);
    });
    describe('the Admin API Core writer role', () => {
      const writer = {
        user: 'test_core_admin_writer',
        password: 'e'.repeat(43),
        connectionString:
          'postgresql://test_core_admin_writer:password@db.example/core?sslmode=verify-full',
      };
      const runWriter = async (profile: string, change: Partial<typeof writer> = {}) => {
        const master = masterOf();
        const clients = FOUR.map((family) => targetFor(family));
        await initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: withAdmin,
          migrations: migrationsWithAdmin,
          adminRuntime: { ...adminRuntime, profile } as typeof adminRuntime,
          adminReaders,
          adminCoreWriter: { ...writer, ...change },
          clientFactory: pick(clients),
          now: () => 1_700_000_000_000,
        });
        return {
          master: vi.mocked(master.query).mock.calls.map(([sql]) => sql),
          core: vi.mocked(clients[0].query).mock.calls.map(([sql]) => sql),
        };
      };
      const lastGrants = (queries: string[]) =>
        queries.slice(queries.lastIndexOf('BEGIN') + 1, queries.lastIndexOf('COMMIT'));

      it('is created on the Core database and granted its writes at the directory profile', async () => {
        const { master, core } = await runWriter('directory');
        expect(master).toContain(
          `CREATE ROLE "test_core_admin_writer" LOGIN PASSWORD '${'e'.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
        );
        expect(master).toContain(
          'GRANT CONNECT ON DATABASE "test_core" TO "test_core_admin_writer"'
        );
        expect(lastGrants(core)).toEqual(
          adminCoreWriterGrantStatements('test_core_admin_writer', 'directory')
        );
        expect(lastGrants(core)).toContainEqual(
          expect.stringMatching(
            /^GRANT UPDATE \("allow_claims_without_scope", .*"client_secret_hash".*"updated_at"\) ON TABLE "oauth_clients" TO "test_core_admin_writer"$/u
          )
        );
        expect(lastGrants(core)).not.toContain(
          'GRANT UPDATE ON TABLE "oauth_clients" TO "test_core_admin_writer"'
        );
      });

      it('holds no table right at any other profile', async () => {
        for (const profile of ['read_only', 'settings', 'administration']) {
          const grants = lastGrants((await runWriter(profile)).core);
          expect(grants).toEqual(
            adminCoreWriterGrantStatements('test_core_admin_writer', profile as never)
          );
          expect(grants).toContain(
            'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_core_admin_writer"'
          );
          expect(grants.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
        }
      });

      it.each([
        ['a writer that is not <core>_admin_writer', { user: 'test_core_writer' }],
        ['the Core reader as writer', { user: 'test_core_reader' }],
        ['a short writer password', { password: 'e'.repeat(42) }],
      ])('refuses %s before any query', async (_label, change) => {
        const master = masterOf();
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: withAdmin,
            migrations: migrationsWithAdmin,
            adminRuntime: { ...adminRuntime, profile: 'directory' },
            adminReaders,
            adminCoreWriter: { ...writer, ...change },
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      });

      it('refuses the directory profile without the writer, and a writer without the Admin family', async () => {
        const master = masterOf();
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: withAdmin,
            migrations: migrationsWithAdmin,
            adminRuntime: { ...adminRuntime, profile: 'directory' },
            adminReaders,
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: dbs,
            migrations,
            adminCoreWriter: writer,
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      });
    });

    describe('the Admin API Lookup writer role', () => {
      const coreWriter = {
        user: 'test_core_admin_writer',
        password: 'e'.repeat(43),
        connectionString:
          'postgresql://test_core_admin_writer:password@db.example/core?sslmode=verify-full',
      };
      const lookupDb = {
        name: 'test_lookup',
        user: 'test_lookup',
        password: 'a'.repeat(43),
        connectionString: 'postgresql://test_lookup:password@db.example/lookup?sslmode=verify-full',
      };
      const lookupMigration = {
        files: ['001_lookup_directory.sql'],
        digest: 'lookup-digest',
        sql: 'CREATE TABLE lookup_tenant_aliases(id text)',
      };
      const writer = {
        user: 'test_lookup_admin_writer',
        password: 'f'.repeat(43),
        connectionString:
          'postgresql://test_lookup_admin_writer:password@db.example/lookup?sslmode=verify-full',
      };
      const FIVE = [...FOUR, 'lookup'] as const;
      const runWriter = async (profile: string, change: Partial<typeof writer> = {}) => {
        const master = masterOf();
        const clients = FIVE.map((family) => targetFor(family));
        await initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: { ...withAdmin, lookup: lookupDb },
          migrations: { ...migrationsWithAdmin, lookup: lookupMigration },
          adminRuntime: { ...adminRuntime, profile } as typeof adminRuntime,
          adminReaders,
          adminCoreWriter: coreWriter,
          adminLookupWriter: { ...writer, ...change },
          clientFactory: (url: string) =>
            clients[FIVE.findIndex((family) => url.includes(`/${family}?`))],
          now: () => 1_700_000_000_000,
        });
        return {
          master: vi.mocked(master.query).mock.calls.map(([sql]) => sql),
          core: vi.mocked(clients[0].query).mock.calls.map(([sql]) => sql),
          lookup: vi.mocked(clients[4].query).mock.calls.map(([sql]) => sql),
        };
      };
      const lastGrants = (queries: string[]) =>
        queries.slice(queries.lastIndexOf('BEGIN') + 1, queries.lastIndexOf('COMMIT'));

      it('creates the Lookup database with its migrations, and grants the writer its alias writes at the clients profile', async () => {
        const { master, core, lookup } = await runWriter('clients');
        expect(master).toContain(
          `CREATE DATABASE "test_lookup" OWNER "test_lookup" TEMPLATE template0 ENCODING 'UTF8'`
        );
        expect(lookup).toContain('CREATE TABLE lookup_tenant_aliases(id text)');
        expect(master).toContain(
          `CREATE ROLE "test_lookup_admin_writer" LOGIN PASSWORD '${'f'.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
        );
        expect(master).toContain(
          'GRANT CONNECT ON DATABASE "test_lookup" TO "test_lookup_admin_writer"'
        );
        expect(lastGrants(lookup)).toEqual(
          adminLookupWriterGrantStatements('test_lookup_admin_writer', 'clients')
        );
        expect(lastGrants(lookup)).toContain(
          'GRANT INSERT ON TABLE "lookup_tenant_aliases" TO "test_lookup_admin_writer"'
        );
        expect(lastGrants(lookup).some((sql) => sql.includes('DELETE'))).toBe(false);
        // The Core writer gets the client create and delete at this profile.
        expect(lastGrants(core)).toEqual(
          adminCoreWriterGrantStatements('test_core_admin_writer', 'clients')
        );
        expect(lastGrants(core)).toContain(
          'GRANT INSERT, DELETE ON TABLE "oauth_clients" TO "test_core_admin_writer"'
        );
        expect(adminCoreWriterGrantStatements('test_core_admin_writer', 'directory')).not.toContain(
          'GRANT INSERT, DELETE ON TABLE "oauth_clients" TO "test_core_admin_writer"'
        );
      });

      it('holds no table right at any other profile', async () => {
        for (const profile of ['read_only', 'settings', 'administration', 'directory']) {
          const grants = lastGrants((await runWriter(profile)).lookup);
          expect(grants).toEqual(
            adminLookupWriterGrantStatements('test_lookup_admin_writer', profile as never)
          );
          expect(grants.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
        }
      });

      it.each([
        ['a writer that is not <lookup>_admin_writer', { user: 'test_lookup_writer' }],
        ['the Core writer as Lookup writer', { user: 'test_core_admin_writer' }],
        ['a short writer password', { password: 'f'.repeat(42) }],
      ])('refuses %s before any query', async (_label, change) => {
        const master = masterOf();
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: { ...withAdmin, lookup: lookupDb },
            migrations: { ...migrationsWithAdmin, lookup: lookupMigration },
            adminRuntime: { ...adminRuntime, profile: 'clients' },
            adminReaders,
            adminCoreWriter: coreWriter,
            adminLookupWriter: { ...writer, ...change },
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      });

      it('refuses the clients profile without the Lookup family, and the family without its writer or the Core writer', async () => {
        const master = masterOf();
        for (const input of [
          {
            databases: withAdmin,
            migrations: migrationsWithAdmin,
            adminCoreWriter: coreWriter,
          },
          {
            databases: { ...withAdmin, lookup: lookupDb },
            migrations: { ...migrationsWithAdmin, lookup: lookupMigration },
            adminCoreWriter: coreWriter,
          },
          {
            databases: { ...withAdmin, lookup: lookupDb },
            migrations: { ...migrationsWithAdmin, lookup: lookupMigration },
            adminLookupWriter: writer,
          },
        ])
          await expect(
            initializeMaintenanceDatabases({
              master,
              initializationId,
              adminRuntime: { ...adminRuntime, profile: 'clients' },
              adminReaders,
              ...input,
            })
          ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      });
    });

    describe('the Admin API PII writer role', () => {
      const coreWriter = {
        user: 'test_core_admin_writer',
        password: 'e'.repeat(43),
        connectionString:
          'postgresql://test_core_admin_writer:password@db.example/core?sslmode=verify-full',
      };
      const lookupDb = {
        name: 'test_lookup',
        user: 'test_lookup',
        password: 'a'.repeat(43),
        connectionString: 'postgresql://test_lookup:password@db.example/lookup?sslmode=verify-full',
      };
      const lookupMigration = {
        files: ['001_lookup_directory.sql'],
        digest: 'lookup-digest',
        sql: 'CREATE TABLE lookup_tenant_aliases(id text)',
      };
      const lookupWriter = {
        user: 'test_lookup_admin_writer',
        password: 'f'.repeat(43),
        connectionString:
          'postgresql://test_lookup_admin_writer:password@db.example/lookup?sslmode=verify-full',
      };
      const writer = {
        user: 'test_pii_admin_writer',
        password: 'g'.repeat(43),
        connectionString:
          'postgresql://test_pii_admin_writer:password@db.example/pii?sslmode=verify-full',
      };
      const FIVE = [...FOUR, 'lookup'] as const;
      const withLookup = {
        databases: { ...withAdmin, lookup: lookupDb },
        migrations: { ...migrationsWithAdmin, lookup: lookupMigration },
      };
      const runWriter = async (profile: string) => {
        const master = masterOf();
        const clients = FIVE.map((family) => targetFor(family));
        await initializeMaintenanceDatabases({
          master,
          initializationId,
          ...withLookup,
          adminRuntime: { ...adminRuntime, profile } as typeof adminRuntime,
          adminReaders,
          adminCoreWriter: coreWriter,
          adminLookupWriter: lookupWriter,
          adminPiiWriter: writer,
          clientFactory: (url: string) =>
            clients[FIVE.findIndex((family) => url.includes(`/${family}?`))],
          now: () => 1_700_000_000_000,
        });
        const queries = (index: number) =>
          vi.mocked(clients[index].query).mock.calls.map(([sql]) => sql);
        return { master: vi.mocked(master.query).mock.calls.map(([sql]) => sql), queries };
      };
      const lastGrants = (queries: string[]) =>
        queries.slice(queries.lastIndexOf('BEGIN') + 1, queries.lastIndexOf('COMMIT'));
      const PII = FIVE.indexOf('pii');

      it('creates the role and grants it the user writes at the users profile, the others theirs', async () => {
        const { master, queries } = await runWriter('users');
        expect(master).toContain(
          `CREATE ROLE "test_pii_admin_writer" LOGIN PASSWORD '${'g'.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
        );
        expect(master).toContain('GRANT CONNECT ON DATABASE "test_pii" TO "test_pii_admin_writer"');
        // The PII connection also carries the reader's grants; the writer's come last.
        expect(lastGrants(queries(PII))).toEqual(
          adminPiiWriterGrantStatements('test_pii_admin_writer', 'users')
        );
        expect(lastGrants(queries(PII))).toContain(
          'GRANT INSERT ON TABLE "account_pii_records" TO "test_pii_admin_writer"'
        );
        expect(lastGrants(queries(FIVE.indexOf('core')))).toEqual(
          adminCoreWriterGrantStatements('test_core_admin_writer', 'users')
        );
        expect(lastGrants(queries(FIVE.indexOf('lookup')))).toEqual(
          adminLookupWriterGrantStatements('test_lookup_admin_writer', 'users')
        );
      });

      it('holds no table right at any other profile', async () => {
        for (const profile of ['read_only', 'settings', 'administration', 'directory', 'clients']) {
          const grants = lastGrants((await runWriter(profile)).queries(PII));
          expect(grants).toEqual(
            adminPiiWriterGrantStatements('test_pii_admin_writer', profile as never)
          );
          expect(grants.some((sql) => /^GRANT (?!USAGE)/u.test(sql))).toBe(false);
          expect(grants).toContain(
            'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_pii_admin_writer"'
          );
        }
      });

      it.each([
        ['a writer that is not <pii>_admin_writer', { user: 'test_pii_writer' }],
        ['the PII reader as PII writer', { user: 'test_pii_reader' }],
        ['the Core writer as PII writer', { user: 'test_core_admin_writer' }],
        ['the Lookup writer as PII writer', { user: 'test_lookup_admin_writer' }],
        ['the Admin runtime role as PII writer', { user: 'test_admin_runtime' }],
        ['the PII owner as PII writer', { user: 'test_pii' }],
        ['a short writer password', { password: 'g'.repeat(42) }],
      ])('refuses %s before any query', async (_label, change) => {
        const master = masterOf();
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            ...withLookup,
            adminRuntime: { ...adminRuntime, profile: 'users' },
            adminReaders,
            adminCoreWriter: coreWriter,
            adminLookupWriter: lookupWriter,
            adminPiiWriter: { ...writer, ...change },
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      });

      it('refuses the users profile without any of the three writers, and the PII writer without the Lookup writer', async () => {
        const master = masterOf();
        for (const input of [
          { adminCoreWriter: coreWriter, adminLookupWriter: lookupWriter },
          { adminCoreWriter: coreWriter, adminPiiWriter: writer },
          { adminLookupWriter: lookupWriter, adminPiiWriter: writer },
        ])
          await expect(
            initializeMaintenanceDatabases({
              master,
              initializationId,
              ...withLookup,
              adminRuntime: { ...adminRuntime, profile: 'users' },
              adminReaders,
              ...input,
            })
          ).rejects.toThrow('aws_database_initialization_invalid');
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            databases: withAdmin,
            migrations: migrationsWithAdmin,
            adminRuntime: { ...adminRuntime, profile: 'clients' },
            adminReaders,
            adminCoreWriter: coreWriter,
            adminPiiWriter: writer,
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      });
    });

    it('checks closure only for the setup profile', async () => {
      for (const profile of ['read_only', 'read_write', 'settings', 'administration']) {
        const result = await run({ existing: true }, { profile }, true);
        expect(result.closureChecks).toEqual([]);
        expect(result.applied).toEqual([profile]);
      }
    });
    it.each([
      ['an unknown profile', { profile: 'admin' }],
      ['a runtime user that is not <database>_runtime', { user: 'test_reader' }],
      ['a runtime user equal to the owner', { user: 'test_admin' }],
      ['a short runtime password', { password: 'b'.repeat(42) }],
    ])('refuses %s before any query', async (_label, change) => {
      const master = masterOf();
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: withAdmin,
          migrations: migrationsWithAdmin,
          adminRuntime: { ...adminRuntime, ...change } as typeof adminRuntime,
          adminReaders,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(master.query).not.toHaveBeenCalled();
    });
    it.each([
      ['a foreign role', { runtimeRole: { marker: 'somebody-else', safe: true } }],
      ['an unsafe role', { runtimeRole: { marker, safe: false } }],
      ['a database', { runtimeDatabase: true }],
    ])('refuses a runtime role name already used by %s before any change', async (_l, options) => {
      const master = masterOf(options);
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: withAdmin,
          migrations: migrationsWithAdmin,
          adminRuntime,
          adminReaders,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(
        vi.mocked(master.query).mock.calls.some(([sql]) => /CREATE|REVOKE|GRANT/u.test(sql))
      ).toBe(false);
    });
    it('covers every table and view the admin migrations create', async () => {
      const directory = new URL('../../../../migrations/admin/postgresql/', import.meta.url);
      const live = new Set<string>();
      for (const file of (await readdir(directory))
        .filter((name) => name.endsWith('.sql'))
        .sort()) {
        const sql = (await readFile(new URL(file, directory), 'utf8')).replace(/--[^\r\n]*/gu, '');
        for (const match of sql.matchAll(
          /\b(?:(CREATE)\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?(TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?|(DROP)\s+(?:MATERIALIZED\s+)?(TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?)(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?/giu
        )) {
          const action = (match[1] ?? match[3]).toUpperCase();
          const kind = (match[2] ?? match[4]).toUpperCase();
          const name = match[5];
          if (action === 'DROP') {
            live.delete(`${kind} ${name}`);
          } else {
            live.add(`${kind} ${name}`);
          }
        }
      }
      expect([...live].sort()).toEqual(
        [
          ...ADMIN_RUNTIME_TABLES.map((name) => `TABLE ${name}`),
          ...ADMIN_RUNTIME_PERMISSION_MANIFEST.migrationTables.map((name) => `TABLE ${name}`),
          ...ADMIN_RUNTIME_VIEWS.map((name) => `VIEW ${name}`),
        ].sort()
      );
    });
  });

  describe('admin reader roles', () => {
    const selectOnly = (
      manifest: typeof CORE_RUNTIME_PERMISSION_MANIFEST | typeof PII_RUNTIME_PERMISSION_MANIFEST,
      role: string
    ) => [
      `GRANT USAGE ON SCHEMA public TO "${role}"`,
      `REVOKE CREATE ON SCHEMA public FROM "${role}"`,
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${role}"`,
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${role}"`,
      `GRANT SELECT ON TABLE ${[...manifest.tables, ...manifest.views]
        .map((name) => `"${name}"`)
        .join(', ')} TO "${role}"`,
    ];
    const CORE = selectOnly(CORE_RUNTIME_PERMISSION_MANIFEST, 'test_core_reader');
    const PII = selectOnly(PII_RUNTIME_PERMISSION_MANIFEST, 'test_pii_reader');
    const run = async (options: Parameters<typeof masterOf>[0] = {}) => {
      const master = masterOf(options);
      const clients = FOUR.map((family) => targetFor(family, { initialized: options.existing }));
      await initializeMaintenanceDatabases({
        master,
        initializationId,
        databases: withAdmin,
        migrations: migrationsWithAdmin,
        adminRuntime,
        adminReaders,
        clientFactory: pick(clients),
      });
      const sqlOf = (client: MaintenanceSqlClient) =>
        vi.mocked(client.query).mock.calls.map(([sql]) => sql);
      return {
        master: sqlOf(master),
        core: sqlOf(clients[0]),
        pii: sqlOf(clients[1]),
        state: sqlOf(clients[2]),
        admin: sqlOf(clients[3]),
      };
    };
    const grantsOf = (sql: string[]) => sql.slice(sql.lastIndexOf('BEGIN') + 1, -1);

    it('emits SELECT only, with no write, DDL or migration-table right', () => {
      expect(adminReaderGrantStatements('core', 'test_core_reader')).toEqual(CORE);
      expect(adminReaderGrantStatements('pii', 'test_pii_reader')).toEqual(PII);
      for (const sql of [...CORE, ...PII].filter((statement) => statement.startsWith('GRANT')))
        expect(sql).not.toMatch(
          /INSERT|UPDATE|DELETE|TRUNCATE|CREATE|REFERENCES|TRIGGER|MAINTAIN|ALL PRIVILEGES|migration_metadata/u
        );
      expect(() => adminReaderGrantStatements('core', 'Bad Role')).toThrow(
        'aws_database_initialization_invalid'
      );
    });
    it('creates each reader once, with CONNECT on its own database only, after the schema', async () => {
      const { master, core, pii, state, admin } = await run();
      for (const [family, password] of [
        ['core', 'c'],
        ['pii', 'd'],
      ] as const) {
        const role = `test_${family}_reader`;
        const create = master.indexOf(
          `CREATE ROLE "${role}" LOGIN PASSWORD '${password.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
        );
        expect(create).toBeGreaterThan(
          master.indexOf('GRANT CONNECT ON DATABASE "test_admin" TO "test_admin_runtime"')
        );
        expect(master.slice(create - 1, create + 6)).toEqual([
          'BEGIN',
          master[create],
          `COMMENT ON ROLE "${role}" IS '${marker}'`,
          'COMMIT',
          `SET ROLE "test_${family}"`,
          `GRANT CONNECT ON DATABASE "test_${family}" TO "${role}"`,
          'RESET ROLE',
        ]);
        // No CONNECT on any other database, and no membership in or of another role.
        expect(master.filter((sql) => sql.includes(`TO "${role}"`))).toEqual([
          `GRANT CONNECT ON DATABASE "test_${family}" TO "${role}"`,
        ]);
        expect(master.some((sql) => sql.startsWith(`GRANT "${role}"`))).toBe(false);
      }
      expect(core.indexOf(migrations.core.sql)).toBeLessThan(core.lastIndexOf('BEGIN'));
      expect(grantsOf(core)).toEqual(CORE);
      expect(core.at(-1)).toBe('COMMIT');
      expect(grantsOf(pii)).toEqual(PII);
      for (const sql of [...state, ...admin]) expect(sql).not.toContain('_reader');
    });
    it('re-applies the same rights on a re-run without creating a role again', async () => {
      const { master, core, pii } = await run({ existing: true });
      expect(master.some((sql) => sql.startsWith('CREATE'))).toBe(false);
      expect(master).toContain('GRANT CONNECT ON DATABASE "test_core" TO "test_core_reader"');
      expect(master).toContain('GRANT CONNECT ON DATABASE "test_pii" TO "test_pii_reader"');
      expect(grantsOf(core)).toEqual(CORE);
      expect(grantsOf(pii)).toEqual(PII);
    });
    it.each([
      ['a Core reader not named <database>_reader', { core: { user: 'test_core_admin_reader' } }],
      ['a Core reader equal to its owner', { core: { user: 'test_core' } }],
      ['a PII reader named for Core', { pii: { user: 'test_core_reader' } }],
      ['a PII reader equal to the admin runtime role', { pii: { user: 'test_admin_runtime' } }],
      ['a short reader password', { pii: { password: 'd'.repeat(42) } }],
    ])('refuses %s before any query', async (_label, change) => {
      const master = masterOf();
      const readers = {
        core: { ...adminReaders.core, ...('core' in change ? change.core : {}) },
        pii: { ...adminReaders.pii, ...('pii' in change ? change.pii : {}) },
      };
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: withAdmin,
          migrations: migrationsWithAdmin,
          adminRuntime,
          adminReaders: readers,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(master.query).not.toHaveBeenCalled();
    });
    it.each([
      [
        'a foreign role',
        { readerRole: { name: 'test_core_reader', marker: 'somebody-else', safe: true } },
      ],
      ['an unsafe role', { readerRole: { name: 'test_pii_reader', marker, safe: false } }],
      ['a database', { readerDatabase: 'test_pii_reader' }],
    ])('refuses a reader role name already used by %s before any change', async (_l, options) => {
      const master = masterOf(options);
      await expect(
        initializeMaintenanceDatabases({
          master,
          initializationId,
          databases: withAdmin,
          migrations: migrationsWithAdmin,
          adminRuntime,
          adminReaders,
        })
      ).rejects.toThrow('aws_database_initialization_invalid');
      expect(
        vi.mocked(master.query).mock.calls.some(([sql]) => /CREATE|REVOKE|GRANT/u.test(sql))
      ).toBe(false);
    });
  });

  describe('tenant runtime roles', () => {
    const tenantRuntimeReaders = {
      coreEndUser: {
        user: 'test_core_end_user',
        password: 'e'.repeat(43),
        connectionString:
          'postgresql://test_core_end_user:password@db.example/core?sslmode=verify-full',
      },
      settingsReader: {
        user: 'test_admin_settings_reader',
        password: 'f'.repeat(43),
        connectionString:
          'postgresql://test_admin_settings_reader:password@db.example/admin?sslmode=verify-full',
      },
      piiEndUser: {
        user: 'test_pii_end_user',
        password: 'g'.repeat(43),
        connectionString:
          'postgresql://test_pii_end_user:password@db.example/pii?sslmode=verify-full',
      },
      coreEndUserPublication: {
        user: 'test_core_end_user_route',
        password: 'h'.repeat(43),
        connectionString:
          'postgresql://test_core_end_user_route:password@db.example/core?sslmode=verify-full',
      },
      lookupEndUserPublication: {
        user: 'test_lookup_end_user_route',
        password: 'i'.repeat(43),
        connectionString:
          'postgresql://test_lookup_end_user_route:password@db.example/lookup?sslmode=verify-full',
      },
      identityMappingReader: {
        user: 'test_admin_mapping_reader',
        password: 'l'.repeat(43),
        connectionString:
          'postgresql://test_admin_mapping_reader:password@db.example/admin?sslmode=verify-full',
      },
      identityMappingReviewWriter: {
        user: 'test_admin_mapping_review',
        password: 'm'.repeat(43),
        connectionString:
          'postgresql://test_admin_mapping_review:password@db.example/admin?sslmode=verify-full',
      },
    };
    // The publication roles need the Lookup database, which comes with the two writers.
    const lookupDb = {
      name: 'test_lookup',
      user: 'test_lookup',
      password: 'a'.repeat(43),
      connectionString: 'postgresql://test_lookup:password@db.example/lookup?sslmode=verify-full',
    };
    const lookupMigration = {
      files: ['001_lookup_directory.sql'],
      digest: 'lookup-digest',
      sql: 'CREATE TABLE lookup_tenant_aliases(id text)',
    };
    const adminCoreWriter = {
      user: 'test_core_admin_writer',
      password: 'j'.repeat(43),
      connectionString:
        'postgresql://test_core_admin_writer:password@db.example/core?sslmode=verify-full',
    };
    const adminLookupWriter = {
      user: 'test_lookup_admin_writer',
      password: 'k'.repeat(43),
      connectionString:
        'postgresql://test_lookup_admin_writer:password@db.example/lookup?sslmode=verify-full',
    };
    const FIVE = [...FOUR, 'lookup'] as const;
    const withLookup = {
      databases: { ...withAdmin, lookup: lookupDb },
      migrations: { ...migrationsWithAdmin, lookup: lookupMigration },
      adminCoreWriter,
      adminLookupWriter,
    };
    const ROLES = [
      ['test_core_end_user', 'test_core', 'e'],
      ['test_admin_settings_reader', 'test_admin', 'f'],
      ['test_pii_end_user', 'test_pii', 'g'],
      ['test_core_end_user_route', 'test_core', 'h'],
      ['test_lookup_end_user_route', 'test_lookup', 'i'],
      ['test_admin_mapping_reader', 'test_admin', 'l'],
      ['test_admin_mapping_review', 'test_admin', 'm'],
    ] as const;
    const run = async (
      readers: typeof tenantRuntimeReaders = tenantRuntimeReaders,
      master = masterOf(),
      clients = FIVE.map((family) => targetFor(family))
    ) => {
      await initializeMaintenanceDatabases({
        master,
        initializationId,
        ...withLookup,
        adminRuntime,
        adminReaders,
        tenantRuntimeReaders: readers,
        clientFactory: (url: string) =>
          clients[FIVE.findIndex((family) => url.includes(`/${family}?`))],
      });
      const sqlOf = (client: MaintenanceSqlClient) =>
        vi.mocked(client.query).mock.calls.map(([sql]) => sql);
      return {
        master: sqlOf(master),
        core: sqlOf(clients[0]),
        pii: sqlOf(clients[1]),
        admin: sqlOf(clients[3]),
        lookup: sqlOf(clients[4]),
      };
    };
    /** The last transaction of grants that names `role` (each role's rights are one transaction). */
    const grantsTo = (sql: string[], role: string) => {
      const transactions: string[][] = [];
      let current: string[] | null = null;
      for (const statement of sql) {
        if (statement === 'BEGIN') current = [];
        else if (statement === 'COMMIT' && current) {
          transactions.push(current);
          current = null;
        } else current?.push(statement);
      }
      return (
        transactions
          .filter((statements) => statements.some((item) => item.includes(`"${role}"`)))
          .at(-1) ?? []
      );
    };

    it('creates the seven roles once, with CONNECT on their own database, and their exact grants', async () => {
      const { master, core, pii, admin, lookup } = await run();
      for (const [role, database, password] of ROLES) {
        expect(master).toContain(
          `CREATE ROLE "${role}" LOGIN PASSWORD '${password.repeat(43)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
        );
        expect(master).toContain(`COMMENT ON ROLE "${role}" IS '${marker}'`);
        expect(master.filter((sql) => sql.includes(`TO "${role}"`))).toEqual([
          `GRANT CONNECT ON DATABASE "${database}" TO "${role}"`,
        ]);
        expect(master.some((sql) => sql.startsWith(`GRANT "${role}"`))).toBe(false);
      }
      expect(grantsTo(core, 'test_core_end_user')).toEqual(
        tenantCoreEndUserGrantStatements('test_core_end_user')
      );
      expect(grantsTo(admin, 'test_admin_settings_reader')).toEqual(
        adminSettingsReaderGrantStatements('test_admin_settings_reader')
      );
      expect(grantsTo(pii, 'test_pii_end_user')).toEqual(
        tenantPiiEndUserGrantStatements('test_pii_end_user')
      );
      expect(grantsTo(core, 'test_core_end_user_route')).toEqual(
        tenantCorePublicationGrantStatements('test_core_end_user_route')
      );
      expect(grantsTo(lookup, 'test_lookup_end_user_route')).toEqual(
        tenantLookupPublicationGrantStatements('test_lookup_end_user_route')
      );
      expect(grantsTo(admin, 'test_admin_mapping_reader')).toEqual(
        adminIdentityMappingReaderGrantStatements('test_admin_mapping_reader')
      );
      expect(grantsTo(admin, 'test_admin_mapping_review')).toEqual(
        adminIdentityMappingReviewWriterGrantStatements('test_admin_mapping_review')
      );
    });

    it('gives the PII end-user role its reads and exactly the Flow screen writes', () => {
      const statements = tenantPiiEndUserGrantStatements('test_pii_end_user');
      expect(statements).toEqual([
        'GRANT USAGE ON SCHEMA public TO "test_pii_end_user"',
        'REVOKE CREATE ON SCHEMA public FROM "test_pii_end_user"',
        'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_pii_end_user"',
        'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "test_pii_end_user"',
        'GRANT SELECT ON TABLE "account_pii_records", "linked_identities", "pii_erasure_tombstones", "screen_responses", "subject_identifiers" TO "test_pii_end_user"',
        'GRANT INSERT ("tenant_id", "account_id", "user_id", "subject_id", "lifecycle_state", "claims_json", "custom_attributes_json", "version", "created_at", "updated_at") ON TABLE "account_pii_records" TO "test_pii_end_user"',
        'GRANT UPDATE ("version", "updated_at") ON TABLE "account_pii_records" TO "test_pii_end_user"',
        'GRANT INSERT, DELETE ON TABLE "screen_responses" TO "test_pii_end_user"',
        'GRANT UPDATE ("answers_json", "updated_at") ON TABLE "screen_responses" TO "test_pii_end_user"',
      ]);
      expect(statements.join('\n')).not.toMatch(
        /migration_metadata|pii_audit_events|pii_event_outbox|TRUNCATE|"claims_json"\) ON|UPDATE \([^)]*"claims_json"/u
      );
      expect(() => tenantPiiEndUserGrantStatements('bad"role')).toThrow();
    });

    it('gives the Core end-user role exactly the writes of enrolment, sign-in and invited sign-up', () => {
      const writes = tenantCoreEndUserGrantStatements('test_core_end_user').filter(
        (sql) => !/^(GRANT USAGE|REVOKE|GRANT SELECT)/u.test(sql)
      );
      expect(writes).toEqual([
        'GRANT UPDATE ("updated_at", "metadata_json", "registration_pending_flow", "registration_pending_created_at", "registration_pending_expires_at") ON TABLE "identity_accounts" TO "test_core_end_user"',
        'GRANT UPDATE ("verification_state", "updated_at") ON TABLE "contact_points" TO "test_core_end_user"',
        'GRANT INSERT ("scope_id", "namespace", "state_key", "status", "epoch_or_version", "fencing_token", "correlation_id", "value_json", "created_at", "updated_at") ON TABLE "core_coordination_state" TO "test_core_end_user"',
        'GRANT UPDATE ("status", "epoch_or_version", "correlation_id", "updated_at", "fencing_token") ON TABLE "core_coordination_state" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "passkeys" TO "test_core_end_user"',
        'GRANT UPDATE ("counter", "last_used_at") ON TABLE "passkeys" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "core_event_outbox" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "core_audit_events" TO "test_core_end_user"',
        'GRANT UPDATE ("retention_until", "event_at", "updated_at") ON TABLE "core_audit_events" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "flow_interactions" TO "test_core_end_user"',
        'GRANT UPDATE ("state", "user_id", "current_node_id", "current_step_id", "current_step_index", "steps_json", "context_json", "contract_hash", "signature", "submit_claim_id", "submit_claim_expires_at", "completed_at", "updated_at") ON TABLE "flow_interactions" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "protocol_release_consents" TO "test_core_end_user"',
        'GRANT UPDATE ("id", "status", "scope", "selected_scopes", "granted_at", "expires_at", "privacy_policy_version", "tos_version", "consent_version", "consent_generation", "presented_json", "approved_json", "declined_json", "release_mode", "release_basis", "decided_at", "created_at", "updated_at") ON TABLE "protocol_release_consents" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "user_consent_records" TO "test_core_end_user"',
        'GRANT UPDATE ("account_id", "version_id", "version", "status", "revision", "withdrawal_generation", "granted_at", "withdrawn_at", "expires_at", "client_id", "ip_address_hash", "user_agent", "receipt_id", "retain_until", "consent_settings_snapshot_at", "record_retention_days_snapshot", "reconsent_interval_days_snapshot", "content_hash", "history_json", "updated_at") ON TABLE "user_consent_records" TO "test_core_end_user"',
        'GRANT INSERT ON TABLE "idempotency_records" TO "test_core_end_user"',
        'GRANT UPDATE ("status", "response_body", "updated_at") ON TABLE "idempotency_records" TO "test_core_end_user"',
        'GRANT UPDATE ("use_count", "updated_at") ON TABLE "tenant_invitations" TO "test_core_end_user"',
        'GRANT INSERT, DELETE ON TABLE "tenant_invitation_redemptions" TO "test_core_end_user"',
        'GRANT UPDATE ("status", "user_id", "expires_at", "updated_at") ON TABLE "tenant_invitation_redemptions" TO "test_core_end_user"',
        'GRANT INSERT ("id", "tenant_id", "subject_id", "role_id", "scope_type", "scope_target", "created_at", "updated_at") ON TABLE "role_assignments" TO "test_core_end_user"',
        'GRANT INSERT ("id", "tenant_id", "group_id", "subject_id", "assignment_source", "source_ref", "starts_at", "expires_at", "stale_after", "created_at", "updated_at") ON TABLE "group_memberships" TO "test_core_end_user"',
        'GRANT UPDATE ("lifecycle_state", "starts_at", "expires_at", "stale_after", "updated_at") ON TABLE "group_memberships" TO "test_core_end_user"',
      ]);
      // Never a DELETE but that of an invitation's reserved use (given back, or expired), nor the
      // expiry or lease of a coordination row.
      expect(
        writes.filter((sql) => !sql.includes('ON TABLE "tenant_invitation_redemptions"')).join('\n')
      ).not.toMatch(/DELETE|"expires_at"[^\n]*"core_coordination_state"|"lease_owner"/u);
      expect(() => tenantCorePublicationGrantStatements('bad"role')).toThrow();
      expect(() => tenantLookupPublicationGrantStatements('bad"role')).toThrow();
    });

    it('gives the identity mapping roles exactly their columns of the Admin database', () => {
      const reader = adminIdentityMappingReaderGrantStatements('test_admin_mapping_reader');
      expect(reader.slice(0, 4)).toEqual([
        'GRANT USAGE ON SCHEMA public TO "test_admin_mapping_reader"',
        'REVOKE CREATE ON SCHEMA public FROM "test_admin_mapping_reader"',
        'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "test_admin_mapping_reader"',
        'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "test_admin_mapping_reader"',
      ]);
      expect(reader.slice(4).every((sql) => /^GRANT SELECT \("/u.test(sql))).toBe(true);
      expect(reader.join('\n')).toContain(
        'GRANT SELECT ("account_id", "audience", "exception_action", "identifier_value", "record_kind", "salt_name", "scope_name", "tenant_id") ON TABLE "mapped_identifiers" TO "test_admin_mapping_reader"'
      );
      expect(reader.join('\n')).not.toMatch(
        /INSERT|UPDATE|DELETE|settings_documents|migration_metadata/u
      );
      const writer = adminIdentityMappingReviewWriterGrantStatements('test_admin_mapping_review');
      expect(writer.slice(4).map((sql) => sql.replace(/ \(.*\)/u, ''))).toEqual([
        'GRANT SELECT ON TABLE "identity_mapping_reviews" TO "test_admin_mapping_review"',
        'GRANT INSERT ON TABLE "identity_mapping_reviews" TO "test_admin_mapping_review"',
        'GRANT UPDATE ON TABLE "identity_mapping_reviews" TO "test_admin_mapping_review"',
      ]);
      expect(() => adminIdentityMappingReaderGrantStatements('bad"role')).toThrow();
      expect(() => adminIdentityMappingReviewWriterGrantStatements('bad"role')).toThrow();
    });

    it('re-applies the grants on a re-run without creating any role again', async () => {
      const existing = masterOf({ existing: true });
      const roles = vi.mocked(existing.query).getMockImplementation();
      if (!roles) throw new Error('master_without_implementation');
      vi.mocked(existing.query).mockImplementation(async (sql: string, values?: unknown[]) => {
        const result = await roles(sql, values);
        if (sql.includes('FROM pg_database')) {
          const rows = [...result.rows, { name: 'test_lookup', owner: 'test_lookup', marker }];
          return { rows, rowCount: rows.length };
        }
        if (!sql.includes('FROM pg_roles')) return result;
        const rows = [
          ...result.rows,
          { name: 'test_lookup', marker, safe: true },
          { name: 'test_core_admin_writer', marker, safe: true },
          { name: 'test_lookup_admin_writer', marker, safe: true },
          ...ROLES.map(([name]) => ({ name, marker, safe: true })),
        ];
        return { rows, rowCount: rows.length };
      });
      const clients = FIVE.map((family) => targetFor(family, { initialized: true }));
      const { master, core, pii, admin, lookup } = await run(
        tenantRuntimeReaders,
        existing,
        clients
      );
      expect(master.some((sql) => sql.startsWith('CREATE'))).toBe(false);
      for (const [role, database] of ROLES)
        expect(master).toContain(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
      expect(grantsTo(core, 'test_core_end_user')).toEqual(
        tenantCoreEndUserGrantStatements('test_core_end_user')
      );
      expect(grantsTo(pii, 'test_pii_end_user')).toEqual(
        tenantPiiEndUserGrantStatements('test_pii_end_user')
      );
      expect(grantsTo(core, 'test_core_end_user_route')).toEqual(
        tenantCorePublicationGrantStatements('test_core_end_user_route')
      );
      expect(grantsTo(lookup, 'test_lookup_end_user_route')).toEqual(
        tenantLookupPublicationGrantStatements('test_lookup_end_user_route')
      );
      expect(grantsTo(admin, 'test_admin_mapping_review')).toEqual(
        adminIdentityMappingReviewWriterGrantStatements('test_admin_mapping_review')
      );
    });

    it.each([
      [
        'an end-user role not named <database>_end_user',
        { coreEndUser: { user: 'test_core_reader_two' } },
      ],
      ['an end-user role equal to the Core reader', { coreEndUser: { user: 'test_core_reader' } }],
      ['an end-user role equal to its owner', { coreEndUser: { user: 'test_core' } }],
      [
        'a settings reader equal to the Admin runtime role',
        { settingsReader: { user: 'test_admin_runtime' } },
      ],
      [
        'a settings reader on the Core database',
        { settingsReader: { user: 'test_core_settings_reader' } },
      ],
      ['a short password', { settingsReader: { password: 'f'.repeat(42) } }],
      [
        'a PII end-user role not named <database>_end_user',
        { piiEndUser: { user: 'test_pii_two' } },
      ],
      ['a PII end-user role equal to the PII reader', { piiEndUser: { user: 'test_pii_reader' } }],
      ['a PII end-user role equal to its owner', { piiEndUser: { user: 'test_pii' } }],
      [
        'a PII end-user role equal to the Core end-user role',
        { piiEndUser: { user: 'test_core_end_user' } },
      ],
      ['a short PII end-user password', { piiEndUser: { password: 'g'.repeat(42) } }],
      [
        'a Core publication role not named <database>_end_user_route',
        { coreEndUserPublication: { user: 'test_core_publication' } },
      ],
      [
        'a Core publication role equal to the Core end-user role',
        { coreEndUserPublication: { user: 'test_core_end_user' } },
      ],
      [
        'a Core publication role equal to the Core writer',
        { coreEndUserPublication: { user: 'test_core_admin_writer' } },
      ],
      [
        'a Lookup publication role on the Core database',
        { lookupEndUserPublication: { user: 'test_core_end_user_route' } },
      ],
      [
        'a Lookup publication role equal to the Lookup writer',
        { lookupEndUserPublication: { user: 'test_lookup_admin_writer' } },
      ],
      [
        'a short Lookup publication password',
        { lookupEndUserPublication: { password: 'i'.repeat(42) } },
      ],
      [
        'a mapping reader not named <database>_mapping_reader',
        { identityMappingReader: { user: 'test_admin_identity_mapping_reader' } },
      ],
      [
        'a mapping reader equal to the settings reader',
        { identityMappingReader: { user: 'test_admin_settings_reader' } },
      ],
      [
        'a mapping reader on the Core database',
        { identityMappingReader: { user: 'test_core_mapping_reader' } },
      ],
      [
        'a review writer equal to the mapping reader',
        { identityMappingReviewWriter: { user: 'test_admin_mapping_reader' } },
      ],
      [
        'a review writer equal to the Admin runtime role',
        { identityMappingReviewWriter: { user: 'test_admin_runtime' } },
      ],
      [
        'a short review writer password',
        { identityMappingReviewWriter: { password: 'm'.repeat(42) } },
      ],
    ])('refuses %s before any query', async (_label, change) => {
      const master = masterOf();
      const readers = Object.fromEntries(
        Object.entries(tenantRuntimeReaders).map(([key, role]) => [
          key,
          { ...role, ...((change as Record<string, object>)[key] ?? {}) },
        ])
      ) as typeof tenantRuntimeReaders;
      await expect(run(readers, master)).rejects.toThrow('aws_database_initialization_invalid');
      expect(master.query).not.toHaveBeenCalled();
    });

    it.each(Object.keys(tenantRuntimeReaders))(
      'refuses the seven roles when %s is missing',
      async (missing) => {
        const master = masterOf();
        const rest = Object.fromEntries(
          Object.entries(tenantRuntimeReaders).filter(([key]) => key !== missing)
        );
        await expect(run(rest as typeof tenantRuntimeReaders, master)).rejects.toThrow(
          'aws_database_initialization_invalid'
        );
        expect(master.query).not.toHaveBeenCalled();
      }
    );

    it('refuses the roles without the Admin or the Lookup family, and a name already used by a foreign role', async () => {
      for (const input of [
        { databases: dbs, migrations },
        {
          databases: withAdmin,
          migrations: migrationsWithAdmin,
          adminRuntime,
          adminReaders,
          adminCoreWriter,
        },
      ]) {
        const master = masterOf();
        await expect(
          initializeMaintenanceDatabases({
            master,
            initializationId,
            ...input,
            tenantRuntimeReaders,
          })
        ).rejects.toThrow('aws_database_initialization_invalid');
        expect(master.query).not.toHaveBeenCalled();
      }
      const foreign = masterOf({
        readerRole: { name: 'test_admin_settings_reader', marker: 'somebody-else', safe: true },
      });
      await expect(run(tenantRuntimeReaders, foreign)).rejects.toThrow(
        'aws_database_initialization_invalid'
      );
      expect(
        vi.mocked(foreign.query).mock.calls.some(([sql]) => /CREATE|REVOKE|GRANT/u.test(sql))
      ).toBe(false);
    });
  });
});

describe('admin reader role names', () => {
  it('stay within PostgreSQL 63 characters wherever the Admin runtime role name does', () => {
    // `<prefix>_admin_runtime` is the longest name the Admin family already needed.
    for (const family of ADMIN_READER_FAMILIES)
      expect(`_${family}_reader`.length).toBeLessThanOrEqual('_admin_runtime'.length);
    const prefix = `a${'b'.repeat(48)}`;
    expect(`${prefix}_core_reader`.length).toBeLessThanOrEqual(63);
  });
  it('keep the tenant runtime readers within 63 characters for every prefix setup generates', () => {
    // setup-execution-plan.mjs: `authrim_dr_` and at most 30 more characters.
    const prefix = `authrim_dr_${'x'.repeat(30)}`;
    for (const name of [
      `${prefix}_core_end_user`,
      `${prefix}_admin_settings_reader`,
      `${prefix}_lookup_end_user_route`,
      `${prefix}_admin_mapping_reader`,
      `${prefix}_admin_mapping_review`,
    ])
      expect(name.length).toBeLessThanOrEqual(63);
  });
});
