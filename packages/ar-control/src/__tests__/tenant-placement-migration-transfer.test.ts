import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CloudflareD1QueryResult } from '@authrim/ar-lib-core/control-plane';
import {
  applyTenantMigrationBackfillPage,
  applyTenantMigrationOutboxBatch,
  buildTenantMigrationPurgeQuery,
  readTenantMigrationBackfillPage,
  readTenantMigrationOutboxBatch,
  type TenantMigrationTransferExecutor,
} from '../tenant-placement-migration-transfer';
import type { TenantMigrationTableInventory } from '../tenant-placement-migration-inventory';

const CONSOLIDATED_OUTBOX_DDL = `
CREATE TABLE core_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  state_key TEXT NOT NULL,
  status TEXT,
  epoch_or_version INTEGER NOT NULL DEFAULT 0,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  correlation_id TEXT,
  value_json TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);
CREATE TABLE core_event_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  outbox_kind TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT 'core.event',
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  operation_id TEXT,
  sequence_number INTEGER,
  fencing_token INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  payload_json TEXT NOT NULL DEFAULT '{}',
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

type SqlValue = string | number | bigint | null | Uint8Array;

function values(input: readonly unknown[] | undefined): SqlValue[] {
  return (input ?? []).map((value) => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    throw new Error('unsupported_test_sql_value');
  });
}

class SqliteTransferExecutor implements TenantMigrationTransferExecutor {
  constructor(private readonly databases: ReadonlyMap<string, DatabaseSync>) {}

  async queryD1(
    databaseId: string,
    sql: string,
    params?: unknown[]
  ): Promise<CloudflareD1QueryResult[]> {
    const database = this.databases.get(databaseId);
    if (!database) throw new Error('test_database_missing');
    const statement = database.prepare(sql);
    if (/^\s*(?:SELECT|PRAGMA)\b/iu.test(sql)) {
      return [{ success: true, results: statement.all(...values(params)) }];
    }
    const result = statement.run(...values(params));
    return [{ success: true, results: [], meta: { changes: Number(result.changes) } }];
  }

  async queryD1Batch(
    databaseId: string,
    batch: readonly { sql: string; params?: unknown[] }[]
  ): Promise<CloudflareD1QueryResult[]> {
    const results: CloudflareD1QueryResult[] = [];
    for (const query of batch)
      results.push(...(await this.queryD1(databaseId, query.sql, query.params)));
    return results;
  }
}

const usersInventory: TenantMigrationTableInventory = {
  table: 'users',
  columns: [
    { name: 'id', primaryKeyPosition: 1 },
    { name: 'tenant_id', primaryKeyPosition: 0 },
    { name: 'display_name', primaryKeyPosition: 0 },
  ],
  primaryKey: ['id'],
  ownership: { kind: 'tenant_column', column: 'tenant_id' },
  disposition: 'migrate',
};

const attemptsInventory: TenantMigrationTableInventory = {
  table: 'attempts',
  columns: [
    { name: 'id', primaryKeyPosition: 1 },
    { name: 'event_id', primaryKeyPosition: 0 },
    { name: 'status', primaryKeyPosition: 0 },
  ],
  primaryKey: ['id'],
  ownership: {
    kind: 'parent',
    foreignKeyColumn: 'event_id',
    parentTable: 'events',
    parentKeyColumn: 'id',
    parentTenantColumn: 'tenant_id',
  },
  disposition: 'migrate',
};

describe('tenant placement migration outbox transfer', () => {
  let source: DatabaseSync;
  let target: DatabaseSync;
  let executor: SqliteTransferExecutor;

  beforeEach(() => {
    source = new DatabaseSync(':memory:');
    target = new DatabaseSync(':memory:');
    source.exec(CONSOLIDATED_OUTBOX_DDL);
    source.exec(
      'CREATE TABLE users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, display_name TEXT NOT NULL)'
    );
    target.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, display_name TEXT NOT NULL);
      CREATE TABLE events (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
      CREATE TABLE attempts (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL,
        FOREIGN KEY (event_id) REFERENCES events(id)
      );
    `);
    source
      .prepare(
        `INSERT INTO core_coordination_state (
           scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
           correlation_id, value_json, created_at, updated_at
         ) VALUES (?, 'tenant_placement_capture', ?, 'capturing', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'tenant-a',
        'migration-a',
        2,
        7,
        'source-a',
        JSON.stringify({ source_shard_id: 'source-a', installed_at: 100 }),
        100,
        100
      );
    executor = new SqliteTransferExecutor(
      new Map([
        ['source', source],
        ['target', target],
      ])
    );
  });

  it('purges only the selected tenant in bounded primary-key batches', async () => {
    const insert = source.prepare(
      'INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)'
    );
    for (let index = 0; index < 150; index += 1) {
      insert.run(`tenant-a-${String(index).padStart(3, '0')}`, 'tenant-a', `A ${index}`);
    }
    insert.run('tenant-b-000', 'tenant-b', 'Tenant B remains');
    const query = buildTenantMigrationPurgeQuery({
      table: usersInventory,
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      limit: 100,
    });

    const first = await executor.queryD1('source', query.sql, query.params);
    const second = await executor.queryD1('source', query.sql, query.params);

    expect(first[0]?.meta?.changes).toBe(100);
    expect(second[0]?.meta?.changes).toBe(50);
    expect(source.prepare('SELECT id, tenant_id FROM users').all()).toEqual([
      { id: 'tenant-b-000', tenant_id: 'tenant-b' },
    ]);
  });

  afterEach(() => {
    source.close();
    target.close();
  });

  let nextSeq = 0;

  function enqueue(input: {
    table: string;
    kind: 'upsert' | 'delete';
    key: Record<string, unknown>;
    row: Record<string, unknown> | null;
  }): void {
    nextSeq += 1;
    source
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, operation_id,
           sequence_number, fencing_token, status, payload_json, created_at, updated_at
         ) VALUES (?, ?, 'tenant_placement_migration', 'tenant.placement_migration', ?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
      .run(
        `migration-a:${nextSeq}`,
        'tenant-a',
        input.kind,
        'migration-a',
        nextSeq,
        7,
        JSON.stringify({
          table_name: input.table,
          mutation_kind: input.kind,
          mutation_key_json: JSON.stringify(input.key),
          row_json: input.row ? JSON.stringify(input.row) : null,
        }),
        100,
        100
      );
  }

  it('applies and acknowledges a bounded batch idempotently after response loss', async () => {
    enqueue({
      table: 'users',
      kind: 'upsert',
      key: { id: 'user-a' },
      row: { id: 'user-a', tenant_id: 'tenant-a', display_name: 'User A' },
    });
    const records = await readTenantMigrationOutboxBatch({
      executor,
      sourceDatabaseId: 'source',
      operationId: 'migration-a',
      tenantId: 'tenant-a',
      fencingToken: 7,
      afterSequence: 0,
    });

    await applyTenantMigrationOutboxBatch({
      executor,
      sourceDatabaseId: 'source',
      targetDatabaseId: 'target',
      operationId: 'migration-a',
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      fencingToken: 7,
      inventory: [usersInventory],
      records,
      now: 110,
    });
    await applyTenantMigrationOutboxBatch({
      executor,
      sourceDatabaseId: 'source',
      targetDatabaseId: 'target',
      operationId: 'migration-a',
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      fencingToken: 7,
      inventory: [usersInventory],
      records,
      now: 111,
    });

    expect(target.prepare('SELECT * FROM users').all()).toEqual([
      { id: 'user-a', tenant_id: 'tenant-a', display_name: 'User A' },
    ]);
    expect(
      source
        .prepare(
          "SELECT status, completed_at FROM core_event_outbox WHERE outbox_kind = 'tenant_placement_migration'"
        )
        .get()
    ).toEqual({ status: 'applied', completed_at: 110 });
  });

  it('backfills by primary-key cursor without reading a co-resident tenant', async () => {
    const insert = source.prepare(
      'INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)'
    );
    insert.run('a-1', 'tenant-a', 'A1');
    insert.run('a-2', 'tenant-a', 'A2');
    insert.run('b-1', 'tenant-b', 'B1');

    const first = await readTenantMigrationBackfillPage({
      executor,
      sourceDatabaseId: 'source',
      table: usersInventory,
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      cursor: null,
      limit: 1,
    });
    expect(first).toMatchObject({
      rows: [{ id: 'a-1', tenant_id: 'tenant-a', display_name: 'A1' }],
      nextCursor: { id: 'a-1' },
      done: false,
    });
    await applyTenantMigrationBackfillPage({
      executor,
      targetDatabaseId: 'target',
      table: usersInventory,
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      rows: first.rows,
    });

    const second = await readTenantMigrationBackfillPage({
      executor,
      sourceDatabaseId: 'source',
      table: usersInventory,
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      cursor: first.nextCursor,
      limit: 100,
    });
    expect(second).toMatchObject({
      rows: [{ id: 'a-2', tenant_id: 'tenant-a', display_name: 'A2' }],
      nextCursor: { id: 'a-2' },
      done: true,
    });
    await applyTenantMigrationBackfillPage({
      executor,
      targetDatabaseId: 'target',
      table: usersInventory,
      tenantId: 'tenant-a',
      tenantKey: 'tenant-key-a',
      rows: second.rows,
    });

    expect(target.prepare('SELECT * FROM users ORDER BY id').all()).toEqual([
      { id: 'a-1', tenant_id: 'tenant-a', display_name: 'A1' },
      { id: 'a-2', tenant_id: 'tenant-a', display_name: 'A2' },
    ]);
  });

  it('rejects a cross-tenant upsert before writing the target', async () => {
    enqueue({
      table: 'users',
      kind: 'upsert',
      key: { id: 'user-b' },
      row: { id: 'user-b', tenant_id: 'tenant-b', display_name: 'User B' },
    });
    const records = await readTenantMigrationOutboxBatch({
      executor,
      sourceDatabaseId: 'source',
      operationId: 'migration-a',
      tenantId: 'tenant-a',
      fencingToken: 7,
      afterSequence: 0,
    });

    await expect(
      applyTenantMigrationOutboxBatch({
        executor,
        sourceDatabaseId: 'source',
        targetDatabaseId: 'target',
        operationId: 'migration-a',
        tenantId: 'tenant-a',
        tenantKey: 'tenant-key-a',
        fencingToken: 7,
        inventory: [usersInventory],
        records,
        now: 110,
      })
    ).rejects.toThrow('tenant_migration_outbox_owner_mismatch');
    expect(target.prepare('SELECT * FROM users').all()).toEqual([]);
  });

  it('does not delete a target row owned by another tenant', async () => {
    target
      .prepare('INSERT INTO users (id, tenant_id, display_name) VALUES (?, ?, ?)')
      .run('user-b', 'tenant-b', 'User B');
    enqueue({ table: 'users', kind: 'delete', key: { id: 'user-b' }, row: null });
    const records = await readTenantMigrationOutboxBatch({
      executor,
      sourceDatabaseId: 'source',
      operationId: 'migration-a',
      tenantId: 'tenant-a',
      fencingToken: 7,
      afterSequence: 0,
    });

    await expect(
      applyTenantMigrationOutboxBatch({
        executor,
        sourceDatabaseId: 'source',
        targetDatabaseId: 'target',
        operationId: 'migration-a',
        tenantId: 'tenant-a',
        tenantKey: 'tenant-key-a',
        fencingToken: 7,
        inventory: [usersInventory],
        records,
        now: 110,
      })
    ).rejects.toThrow('tenant_migration_outbox_owner_mismatch');
    expect(target.prepare('SELECT tenant_id FROM users WHERE id = ?').get('user-b')).toEqual({
      tenant_id: 'tenant-b',
    });
  });

  it('requires an indirectly owned row to resolve through the target parent', async () => {
    target.prepare('INSERT INTO events (id, tenant_id) VALUES (?, ?)').run('event-b', 'tenant-b');
    enqueue({
      table: 'attempts',
      kind: 'upsert',
      key: { id: 'attempt-b' },
      row: { id: 'attempt-b', event_id: 'event-b', status: 'queued' },
    });
    const records = await readTenantMigrationOutboxBatch({
      executor,
      sourceDatabaseId: 'source',
      operationId: 'migration-a',
      tenantId: 'tenant-a',
      fencingToken: 7,
      afterSequence: 0,
    });

    await expect(
      applyTenantMigrationOutboxBatch({
        executor,
        sourceDatabaseId: 'source',
        targetDatabaseId: 'target',
        operationId: 'migration-a',
        tenantId: 'tenant-a',
        tenantKey: 'tenant-key-a',
        fencingToken: 7,
        inventory: [attemptsInventory],
        records,
        now: 110,
      })
    ).rejects.toThrow('tenant_migration_outbox_parent_owner_mismatch');
  });
});
