import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  hasTenantDiscardRemaining,
  TENANT_DISCARD_UNPLANNED_TABLES,
  planTenantDiscard,
  runTenantDiscardPage,
  type TenantDiscardDataset,
} from '../restore-target-discard';
import { readBackupSqliteSchema, readBackupSqliteSchemaDefinitions } from '../sqlite-schema-reader';

let db: DatabaseSync;
const signal = new AbortController().signal;
const identity = { tenantId: 'a', tenantKey: 'key-a' };

function adapter() {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null;
    },
    async execute(sql: string, params: unknown[] = []) {
      return {
        success: true,
        rowsAffected: Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
      };
    },
  };
}

function dataset(
  table: string,
  columns: string[],
  kind: TenantDiscardDataset['kind'] = 'settings',
  deferredColumns: string[] = []
): TenantDiscardDataset {
  return {
    id: `admin.${table}`,
    kind,
    capture: { table, columns, primaryKey: ['id'], uniqueKeys: [], tenantColumn: 'tenant_id' },
    referenceOnly: false,
    deferredColumns,
  };
}

async function plan(datasets: TenantDiscardDataset[]) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
    .all() as { name: string }[];
  const schema = await Promise.all(
    tables.map(({ name }) => readBackupSqliteSchema(adapter(), name))
  );
  return planTenantDiscard({ family: 'admin', schema, datasets, identity });
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
});
afterEach(() => db.close());

it('blocks consent authority before partially deleting any ordinary restored data', async () => {
  db.exec(`CREATE TABLE user_consent_records(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL);
    INSERT INTO user_consent_records VALUES('record','a');
    CREATE TABLE statement_consent_key_states(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,statement_id TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id,statement_id)) WITHOUT ROWID;
    INSERT INTO statement_consent_key_states VALUES('a','u','s');`);
  const schema = await Promise.all(
    ['user_consent_records', 'statement_consent_key_states'].map((table) =>
      readBackupSqliteSchema(adapter(), table)
    )
  );
  const records = dataset('user_consent_records', ['id', 'tenant_id'], 'users');
  const keys = dataset(
    'statement_consent_key_states',
    ['tenant_id', 'user_id', 'statement_id'],
    'users'
  );
  const datasets: TenantDiscardDataset[] = [
    { ...records, id: 'core.user_consent_records' },
    {
      ...keys,
      id: 'core.statement_consent_key_states',
      capture: { ...keys.capture, primaryKey: ['tenant_id', 'user_id', 'statement_id'] },
    },
  ];
  const discard = planTenantDiscard({ family: 'core', schema, datasets, identity });
  expect(
    await runTenantDiscardPage({
      database: adapter(),
      plan: discard,
      authorize: async () => {},
      signal,
    })
  ).toEqual({
    done: false,
    blocked: { table: 'statement_consent_key_states', reason: 'restricted' },
  });
  expect(db.prepare('SELECT count(*) AS n FROM user_consent_records').get()).toEqual({ n: 1 });
});

it('keeps immutable Guest denials while discarding ordinary restored lifecycle rows', async () => {
  db.exec(`CREATE TABLE guest_accounts(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,phase TEXT NOT NULL);
    INSERT INTO guest_accounts VALUES ('active','a','active'),('finalized','a','registered'),('pending','a','deleting'),('gone','a','deleted'),('foreign','b','active');
    CREATE TRIGGER keep_guest_denial BEFORE DELETE ON guest_accounts WHEN OLD.phase IN ('deleting','deleted') BEGIN SELECT RAISE(ABORT,'immutable'); END;
    CREATE TABLE core_coordination_state(scope_id TEXT NOT NULL,namespace TEXT NOT NULL,state_key TEXT NOT NULL,epoch_or_version INTEGER NOT NULL,PRIMARY KEY(scope_id,namespace,state_key));
    INSERT INTO core_coordination_state VALUES('__shard__','guest_mutation_epoch','singleton',7);`);
  const schema = await Promise.all(
    ['guest_accounts', 'core_coordination_state'].map((name) =>
      readBackupSqliteSchema(adapter(), name)
    )
  );
  const lifecycle = {
    ...dataset('guest_accounts', ['id', 'tenant_id', 'phase'], 'users'),
    id: 'core.guest_accounts',
  };
  const discard = planTenantDiscard({ family: 'core', schema, datasets: [lifecycle], identity });
  await expect(
    runTenantDiscardPage({ database: adapter(), plan: discard, authorize: async () => {}, signal })
  ).resolves.toEqual({ done: true });
  expect(db.prepare('SELECT id FROM guest_accounts ORDER BY id').all()).toEqual([
    { id: 'foreign' },
    { id: 'gone' },
    { id: 'pending' },
  ]);
  expect(await hasTenantDiscardRemaining(adapter(), discard)).toBe(false);
  expect(
    db
      .prepare(
        "SELECT epoch_or_version FROM core_coordination_state WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch'"
      )
      .get()
  ).toEqual({
    epoch_or_version: 7,
  });
});

it('retains terminal PII markers on cancel while discarding non-marker tombstones and PII records', async () => {
  db.exec(`
    CREATE TABLE pii_erasure_tombstones(
      tenant_id TEXT NOT NULL,
      erasure_kind TEXT NOT NULL,
      record_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      erasure_state TEXT,
      PRIMARY KEY(tenant_id, erasure_kind, record_id)
    );
    INSERT INTO pii_erasure_tombstones VALUES
      ('a', 'guest_marker', 'deny-guest', 'deny-guest', 'deleted'),
      ('a', 'account_marker', 'deny-acct', 'deny-acct', 'deleted'),
      ('a', 'anonymization_map', 'live-user', 'live-user', NULL),
      ('a', 'tombstone', 'old-tomb', 'old-tomb', NULL);
    CREATE TABLE pii_coordination_state(
      scope_id TEXT NOT NULL,
      namespace TEXT NOT NULL,
      state_key TEXT NOT NULL,
      epoch_or_version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(scope_id, namespace, state_key)
    );
    INSERT INTO pii_coordination_state VALUES('__shard__', 'guest_mutation_epoch', 'singleton', 3, 1);
    CREATE TABLE account_pii_records(
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY(tenant_id, account_id)
    );
    INSERT INTO account_pii_records VALUES ('a', 'account:live', 'live');
  `);
  const schema = await Promise.all(
    ['pii_erasure_tombstones', 'pii_coordination_state', 'account_pii_records'].map((name) =>
      readBackupSqliteSchema(adapter(), name)
    )
  );
  const datasets: TenantDiscardDataset[] = [
    {
      id: 'pii.pii_erasure_tombstones',
      kind: 'users',
      capture: {
        table: 'pii_erasure_tombstones',
        columns: ['tenant_id', 'erasure_kind', 'record_id', 'user_id', 'erasure_state'],
        primaryKey: ['tenant_id', 'erasure_kind', 'record_id'],
        uniqueKeys: [],
        tenantColumn: 'tenant_id',
      },
      referenceOnly: false,
      deferredColumns: [],
    },
    {
      id: 'pii.account_pii_records',
      kind: 'users',
      capture: {
        table: 'account_pii_records',
        columns: ['tenant_id', 'account_id', 'user_id'],
        primaryKey: ['tenant_id', 'account_id'],
        uniqueKeys: [],
        tenantColumn: 'tenant_id',
      },
      referenceOnly: false,
      deferredColumns: [],
    },
  ];
  const discard = planTenantDiscard({ family: 'pii', schema, datasets, identity });
  expect(discard.tables.map((value) => value.table).sort()).toEqual([
    'account_pii_records',
    'pii_erasure_tombstones',
  ]);
  await expect(
    runTenantDiscardPage({ database: adapter(), plan: discard, authorize: async () => {}, signal })
  ).resolves.toEqual({ done: true });
  expect(db.prepare('SELECT * FROM account_pii_records').all()).toEqual([]);
  expect(
    db
      .prepare('SELECT erasure_kind, record_id FROM pii_erasure_tombstones ORDER BY erasure_kind')
      .all()
  ).toEqual([
    { erasure_kind: 'account_marker', record_id: 'deny-acct' },
    { erasure_kind: 'guest_marker', record_id: 'deny-guest' },
  ]);
  expect(await hasTenantDiscardRemaining(adapter(), discard)).toBe(false);
});

it('clears self references, deletes children first and leaves other tenants alone', async () => {
  db.exec(`
    CREATE TABLE groups(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, parent_id TEXT REFERENCES groups(id));
    CREATE TABLE members(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, group_id TEXT NOT NULL REFERENCES groups(id));
    INSERT INTO groups VALUES ('g1','a',NULL),('g2','a','g1'),('g3','a','g2'),('gb','b',NULL);
    INSERT INTO members VALUES ('m1','a','g3'),('mb','b','gb');
  `);
  const discard = await plan([
    dataset('groups', ['id', 'tenant_id', 'parent_id']),
    dataset('members', ['id', 'tenant_id', 'group_id']),
  ]);
  expect(discard.tables.map(({ table }) => table)).toEqual(['members', 'groups']);
  expect(discard.tables[1].detachColumns).toEqual(['parent_id']);
  for (let i = 0; i < 5; i++) {
    const page = await runTenantDiscardPage({
      database: adapter(),
      plan: discard,
      authorize: async () => {},
      signal,
      statements: 1,
    });
    if (page.done) break;
    expect(page).not.toHaveProperty('blocked');
  }
  expect(await hasTenantDiscardRemaining(adapter(), discard)).toBe(false);
  expect(db.prepare('SELECT id FROM groups UNION ALL SELECT id FROM members').all()).toEqual([
    { id: 'gb' },
    { id: 'mb' },
  ]);
});

it('keeps a row a cascade would take from another tenant and reports it', async () => {
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
    INSERT INTO users VALUES ('u1','a'),('u2','a');
    INSERT INTO sessions VALUES ('s-own','a','u2'),('s-foreign','b','u1');
  `);
  const discard = await plan([dataset('users', ['id', 'tenant_id'])]);
  const result = await runTenantDiscardPage({
    database: adapter(),
    plan: discard,
    authorize: async () => {},
    signal,
  });
  expect(result).toEqual({
    done: false,
    blocked: { table: 'users', reason: 'foreign_reference' },
  });
  // u2 and its own session went; u1 stays for the foreign session.
  expect(db.prepare('SELECT id FROM users').all()).toEqual([{ id: 'u1' }]);
  expect(db.prepare('SELECT id FROM sessions').all()).toEqual([{ id: 's-foreign' }]);
});

it('follows a cascade through a deleted child to a foreign grandchild', async () => {
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    CREATE TABLE tokens(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE uses(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE SET NULL);
    INSERT INTO users VALUES ('u1','a');
    INSERT INTO tokens VALUES ('t1','a','u1');
    INSERT INTO uses VALUES ('x1','b','t1');
  `);
  const discard = await plan([dataset('users', ['id', 'tenant_id'])]);
  const result = await runTenantDiscardPage({
    database: adapter(),
    plan: discard,
    authorize: async () => {},
    signal,
  });
  expect(result).toMatchObject({ blocked: { table: 'users', reason: 'foreign_reference' } });
  expect(db.prepare('SELECT token_id FROM uses').get()).toEqual({ token_id: 't1' });
});

it('stops on a kept row that restricts the delete', async () => {
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    CREATE TABLE history(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id));
    INSERT INTO users VALUES ('u1','a');
    INSERT INTO history VALUES ('h1','a','u1');
  `);
  const discard = await plan([
    dataset('users', ['id', 'tenant_id']),
    dataset('history', ['id', 'tenant_id', 'user_id'], 'history'),
  ]);
  expect(discard.tables.map(({ table }) => table)).toEqual(['users']);
  expect(
    await runTenantDiscardPage({
      database: adapter(),
      plan: discard,
      authorize: async () => {},
      signal,
    })
  ).toEqual({ done: false, blocked: { table: 'users', reason: 'restricted' } });
  expect(db.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 1 });
});

it('is not blocked when an earlier cleanup lease deletes the same rows meanwhile', async () => {
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    INSERT INTO users VALUES ('u1','a'),('u2','a');
  `);
  const discard = await plan([dataset('users', ['id', 'tenant_id'])]);
  const database = adapter();
  const queryOne = database.queryOne.bind(database);
  let raced = false;
  database.queryOne = async (sql, params) => {
    // The stale worker's delete lands right after this worker found rows to delete.
    if (!raced && sql.includes('count(*)')) {
      raced = true;
      db.exec('DELETE FROM users');
    }
    return queryOne(sql, params);
  };
  expect(
    await runTenantDiscardPage({ database, plan: discard, authorize: async () => {}, signal })
  ).toEqual({ done: true });
});

it('checks the cleanup lease before every write and stops when it is lost', async () => {
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    INSERT INTO users VALUES ('u1','a');
  `);
  const discard = await plan([dataset('users', ['id', 'tenant_id'])]);
  await expect(
    runTenantDiscardPage({
      database: adapter(),
      plan: discard,
      authorize: async () => {
        throw new Error('backup_import_discard_fenced');
      },
      signal,
    })
  ).rejects.toThrow('backup_import_discard_fenced');
  expect(db.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 1 });
});

it('writes nothing once DDL changed the schema the plan was made against', async () => {
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
    INSERT INTO users VALUES ('u1','a');
  `);
  const discard = await plan([dataset('users', ['id', 'tenant_id'])]);
  db.exec(`
    CREATE TABLE grants(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT);
    INSERT INTO grants VALUES ('g-b','b','u1');
  `);
  const { definitions } = await readBackupSqliteSchemaDefinitions(adapter(), signal);
  // Same length, other action: deleting u1 would now cascade into tenant b's grant.
  db.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE grants_next(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
    INSERT INTO grants_next SELECT * FROM grants;
    DROP TABLE grants;
    ALTER TABLE grants_next RENAME TO grants;
    PRAGMA foreign_keys = ON;
  `);
  expect(
    await runTenantDiscardPage({
      database: adapter(),
      plan: discard,
      authorize: async () => {},
      signal,
      schemaDefinitions: definitions,
    })
  ).toEqual({ done: false });
  expect(db.prepare('SELECT id FROM grants').all()).toEqual([{ id: 'g-b' }]);
  expect(db.prepare('SELECT id FROM users').all()).toEqual([{ id: 'u1' }]);
});

it('protects Core/PII engine sentinels and has no Admin business table discard rule', () => {
  for (const family of ['core', 'pii'] as const) {
    expect(TENANT_DISCARD_UNPLANNED_TABLES[family]?.tenant_database_migration_state).toBeNull();
  }
  expect(TENANT_DISCARD_UNPLANNED_TABLES.admin?.tenant_database_migration_state).toBeUndefined();
});
