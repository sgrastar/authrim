import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type { ControlService } from '../service';
import {
  parsePlacementMigrationCheckpoint,
  parsePlacementShardCursorEnvelope,
  physicalPlacementMigrationState,
  physicalPlacementShardState,
  type LogicalPlacementMigrationShardState,
} from '../tenant-placement-migration';
import { TenantPlacementMigrationReconciler } from '../tenant-placement-migration-reconciler';
import type { TenantMigrationTransferExecutor } from '../tenant-placement-migration-transfer';

const dependencies = vi.hoisted(() => ({
  inspect: vi.fn(),
  classify: vi.fn(),
  readBackfill: vi.fn(),
  applyBackfill: vi.fn(),
  readOutbox: vi.fn(),
  applyOutbox: vi.fn(),
}));

vi.mock('../tenant-placement-migration-inventory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tenant-placement-migration-inventory')>()),
  inspectTenantMigrationSchema: dependencies.inspect,
  classifyTenantMigrationSchema: dependencies.classify,
}));
vi.mock('../tenant-placement-migration-transfer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tenant-placement-migration-transfer')>()),
  readTenantMigrationBackfillPage: dependencies.readBackfill,
  applyTenantMigrationBackfillPage: dependencies.applyBackfill,
  readTenantMigrationOutboxBatch: dependencies.readOutbox,
  applyTenantMigrationOutboxBatch: dependencies.applyOutbox,
}));

type MigrationState =
  | 'planning'
  | 'targets_provisioning'
  | 'inventory_verifying'
  | 'capture_installing'
  | 'backfilling'
  | 'catching_up'
  | 'write_fencing'
  | 'purge_pending';

const TENANT_ROW = { tenant_key: 'tenant-key-a', is_default: 0, default_tenant_guard: null };
/** Setup's initial tenant: another id, marked default in its database. */
const INITIAL_TENANT_ROW = {
  tenant_key: 'tenant-key-a',
  is_default: 1,
  default_tenant_guard: 'default',
};

const purgeInventory = {
  table_name: 'tenants',
  ownership_kind: 'tenant_row',
  ownership_json: '{"kind":"tenant_row","column":"id"}',
  disposition: 'migrate',
  primary_key_json: '["id"]',
  columns_json: '[{"name":"id","primaryKeyPosition":1}]',
  foreign_keys_json: '[]',
  columns_digest: 'b'.repeat(64),
  observed_at: 2,
};

const operation = (migrationState: MigrationState, tenantId = 'tenant-a') => ({
  operation_id: 'migration-a',
  environment_id: 'env-a',
  tenant_id: tenantId,
  state: physicalPlacementMigrationState(migrationState),
  residency_policy_id: 'default',
  residency_partition: 'jp',
  source_route_generation: 1,
  target_route_generation: 2,
  authoritative_checkpoint_json: JSON.stringify({
    phase: migrationState,
    writeFenceState: migrationState === 'write_fencing' ? 'requested' : 'inactive',
    purgeApprovedAt: migrationState === 'purge_pending' ? 90 : null,
  }),
  lock_owner: null,
  fencing_token: 7,
  lock_expires_at: null,
});

const shard = (
  logicalState: LogicalPlacementMigrationShardState,
  overrides: {
    table_cursor_json?: string;
    capture_fencing_token?: number | null;
    inventory?: unknown[];
    inventory_verified_at?: number | null;
    target_shard_id?: string | null;
    target_assignment_generation?: number | null;
    last_observed_source_sequence?: number;
    last_applied_source_sequence?: number;
  } = {}
) => {
  const tableCursor = JSON.parse(
    overrides.table_cursor_json ?? '{"tableIndex":0,"cursor":null}'
  ) as Record<string, unknown>;
  const captureToken =
    overrides.capture_fencing_token === undefined ? 8 : overrides.capture_fencing_token;
  const inventoryList = overrides.inventory ?? [];
  const inventoryVerifiedAt =
    overrides.inventory_verified_at !== undefined
      ? overrides.inventory_verified_at
      : ['target_pending', 'inventory_pending'].includes(logicalState)
        ? null
        : 2;
  return {
    operation_id: 'migration-a',
    environment_id: 'env-a',
    tenant_id: 'tenant-a',
    data_role: 'tenant_core/default',
    residency_policy_id: 'default',
    residency_partition: 'jp',
    source_shard_id: 'source-a',
    source_assignment_generation: 1,
    target_shard_id:
      overrides.target_shard_id !== undefined
        ? overrides.target_shard_id
        : logicalState === 'target_pending'
          ? null
          : 'target-a',
    target_assignment_generation:
      overrides.target_assignment_generation !== undefined
        ? overrides.target_assignment_generation
        : logicalState === 'target_pending'
          ? null
          : 2,
    state: physicalPlacementShardState(logicalState),
    cursor_json: JSON.stringify({
      substate: logicalState,
      residencyPolicyId: 'default',
      residencyPartition: 'jp',
      tableCursor,
      captureFencingToken: captureToken,
      lastObservedSourceSequence: overrides.last_observed_source_sequence ?? 0,
      lastAppliedSourceSequence: overrides.last_applied_source_sequence ?? 0,
      quarantinedAt: logicalState === 'quarantined' ? 50 : null,
    }),
    inventory_json: JSON.stringify(inventoryList),
    inventory_verified_at: inventoryVerifiedAt,
    source_row_count: 0,
    copied_row_count: 0,
  };
};

function harness(
  state: MigrationState,
  options: {
    migrationShard?: ReturnType<typeof shard> | null;
    route?: { source_database_id: string; target_database_id: string | null } | null;
    inventory?: unknown[];
    remainingShards?: number;
    claimChanges?: number;
    tenantId?: string;
    tenant?: Record<string, unknown>;
  } = {}
) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const batched: { sql: string; params: unknown[] }[][] = [];
  let currentShard = options.migrationShard
    ? {
        ...options.migrationShard,
        inventory_json:
          options.inventory !== undefined
            ? JSON.stringify(options.inventory)
            : options.migrationShard.inventory_json,
      }
    : null;

  const first = vi.fn(async (sql: string) => {
    if (sql.includes('SELECT COUNT(*) AS count')) return { count: options.remainingShards ?? 0 };
    if (sql.includes('FROM control_tenant_shards source_shard')) return options.route ?? null;
    if (sql.includes('AS next_generation')) return { next_generation: 2 };
    if (sql.includes('AS source_database_id')) return { source_database_id: 'source-a-db' };
    throw new Error(`unexpected_first_query:${sql}`);
  });
  const session = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const statement = { sql, params };
          return {
            ...statement,
            first: async <T>() => (await first(sql)) as T | null,
            all: async <T>() => {
              if (sql.includes('FROM control_tenant_placement_migrations m')) {
                return {
                  success: true,
                  results: [operation(state, options.tenantId)] as T[],
                  meta: { changes: 0 },
                };
              }
              if (sql.includes('FROM control_tenant_placement_migration_shards migration_shard')) {
                return {
                  success: true,
                  results: (currentShard ? [currentShard] : []) as T[],
                  meta: { changes: 0 },
                };
              }
              throw new Error(`unexpected_all_query:${sql}`);
            },
            run: async () => {
              statements.push(statement);
              if (
                currentShard &&
                sql.includes('UPDATE control_tenant_placement_migration_shards') &&
                sql.includes('SET inventory_json = ?')
              ) {
                currentShard = {
                  ...currentShard,
                  inventory_json: String(params[0]),
                  inventory_verified_at: Number(params[1]),
                  cursor_json: String(params[2]),
                };
              }
              return {
                success: true,
                results: [],
                meta: {
                  changes: sql.includes('SET lock_owner = ?') && options.claimChanges === 0 ? 0 : 1,
                },
              };
            },
          };
        },
      };
    },
  };
  const database = {
    withSession: () => session,
    batch: vi.fn(async (input: { sql: string; params: unknown[] }[]) => {
      batched.push(input);
      return input.map(() => ({ success: true, results: [], meta: { changes: 1 } }));
    }),
  } as unknown as D1Database;
  const requestTenantShard = vi.fn();
  const control = { requestTenantShard } as unknown as ControlService;
  const queryD1 = vi.fn(async (_databaseId: string, sql: string): Promise<unknown[]> => {
    if (sql.includes('SELECT tenant_key')) {
      return [{ success: true, results: [options.tenant ?? TENANT_ROW] }];
    }
    throw new Error(`unexpected_source_query:${sql}`);
  });
  const queryD1Batch = vi.fn();
  const transfer = { queryD1, queryD1Batch } as unknown as TenantMigrationTransferExecutor;
  const reconciler = new TenantPlacementMigrationReconciler(database, control, transfer, () => 100);
  return { reconciler, statements, batched, requestTenantShard, queryD1, queryD1Batch, first };
}

function blockedCode(statements: { sql: string; params: unknown[] }[]): unknown {
  return statements.find((statement) => statement.sql.includes("SET state = 'blocked'"))?.params[1];
}

function transitionedPhases(statements: { sql: string; params: unknown[] }[]): string[] {
  return statements
    .filter(
      (statement) =>
        statement.sql.includes('UPDATE control_tenant_placement_migrations') &&
        statement.sql.includes('SET state = ?, authoritative_checkpoint_json = ?')
    )
    .map((statement) => parsePlacementMigrationCheckpoint(String(statement.params[1])).phase ?? '');
}

describe('tenant placement reconciler guards', () => {
  beforeEach(() => {
    Object.values(dependencies).forEach((mock) => mock.mockReset());
  });

  it('does not process an operation when another worker wins the lease', async () => {
    const context = harness('planning', { claimChanges: 0 });

    expect(await context.reconciler.reconcile()).toBe(0);
    expect(context.statements).toHaveLength(1);
    expect(context.statements[0].sql).toContain('fencing_token = ?');
    expect(context.statements[0].params.slice(-4)).toEqual(['migration-a', 'env-a', 7, 100]);
    expect(context.batched).toHaveLength(0);
  });

  it('plans a tenant that is not the default one', async () => {
    const context = harness('planning');

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(transitionedPhases(context.statements)).toEqual(['targets_provisioning']);
  });

  it.each([
    ['the baseline tenant', 'default', TENANT_ROW],
    ["setup's initial tenant", 'tenant-a', INITIAL_TENANT_ROW],
  ])('refuses %s before provisioning a target', async (_name, tenantId, tenant) => {
    const context = harness('planning', { tenantId, tenant });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_default_tenant_unsupported'
    );
    expect(transitionedPhases(context.statements)).toEqual([]);
    expect(context.requestTenantShard).not.toHaveBeenCalled();
  });

  it('blocks a tenant made the default during the move before copying more rows', async () => {
    const context = harness('backfilling', {
      migrationShard: shard('backfilling'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
      tenant: INITIAL_TENANT_ROW,
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_default_tenant_unsupported'
    );
    expect(dependencies.readBackfill).not.toHaveBeenCalled();
    expect(dependencies.applyBackfill).not.toHaveBeenCalled();
  });

  it('waits for target provisioning and retries with the same tenant-scoped idempotency key', async () => {
    const context = harness('targets_provisioning', {
      migrationShard: shard('target_pending'),
    });
    context.requestTenantShard.mockResolvedValueOnce({ operation: { status: 'running' } });
    context.requestTenantShard.mockResolvedValueOnce({
      operation: { status: 'succeeded' },
      plan: { shardId: 'target-a' },
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(context.batched).toHaveLength(0);
    expect(blockedCode(context.statements)).toBeUndefined();

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(context.requestTenantShard).toHaveBeenCalledTimes(2);
    expect(context.requestTenantShard.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      {
        environmentId: 'env-a',
        tenantId: 'tenant-a',
        dataRole: 'tenant_core/default',
        residencyPolicyId: 'default',
        residencyPartition: 'jp',
        allocationScope: 'tenant_exclusive',
        ownerTenantId: 'tenant-a',
        idempotencyKey: 'placement-target:migration-a:source-a',
      },
      {
        environmentId: 'env-a',
        tenantId: 'tenant-a',
        dataRole: 'tenant_core/default',
        residencyPolicyId: 'default',
        residencyPartition: 'jp',
        allocationScope: 'tenant_exclusive',
        ownerTenantId: 'tenant-a',
        idempotencyKey: 'placement-target:migration-a:source-a',
      },
    ]);
    expect(context.batched).toHaveLength(1);
    expect(context.batched[0][0].params).toEqual([
      'env-a',
      'tenant-a',
      'tenant_core/default',
      'default',
      'jp',
      'target-a',
      2,
      'migration-a',
      100,
      100,
    ]);
    expect(context.batched[0][1].params).toEqual([
      'target-a',
      2,
      expect.stringContaining('"substate":"inventory_pending"'),
      100,
      'migration-a',
      'source-a',
      expect.any(String),
      8,
    ]);
  });

  it('blocks a failed target and releases the claimed lease without inserting an assignment', async () => {
    const context = harness('targets_provisioning', {
      migrationShard: shard('target_pending'),
    });
    context.requestTenantShard.mockResolvedValue({
      operation: { status: 'blocked', lastErrorCode: 'provider_capacity_exhausted' },
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('provider_capacity_exhausted');
    expect(context.statements.at(-1)?.sql).toContain('SET lock_owner = NULL');
    expect(context.batched).toHaveLength(0);
  });

  it('redacts an unsafe provider error before storing the blocked state', async () => {
    const context = harness('targets_provisioning', {
      migrationShard: shard('target_pending'),
    });
    context.requestTenantShard.mockRejectedValue(new Error('secret=provider-token'));

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_migration_internal_error'
    );
    expect(JSON.stringify(context.statements)).not.toContain('secret=provider-token');
  });

  it('blocks a missing target route before schema inspection or external writes', async () => {
    const context = harness('inventory_verifying', {
      migrationShard: shard('inventory_pending'),
      route: { source_database_id: 'source-a-db', target_database_id: null },
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_database_route_unavailable'
    );
    expect(context.queryD1).not.toHaveBeenCalled();
    expect(context.queryD1Batch).not.toHaveBeenCalled();
    expect(context.batched).toHaveLength(0);
  });

  it('blocks source and target schema drift before persisting an inventory snapshot', async () => {
    const context = harness('inventory_verifying', {
      migrationShard: shard('inventory_pending'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
    });
    dependencies.inspect.mockResolvedValueOnce({ tables: ['tenants'] });
    dependencies.inspect.mockResolvedValueOnce({ tables: ['other_table'] });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(dependencies.inspect).toHaveBeenCalledTimes(2);
    expect(dependencies.classify).not.toHaveBeenCalled();
    expect(blockedCode(context.statements)).toBe('control_tenant_placement_schema_mismatch');
    expect(
      context.statements.some((statement) => statement.sql.includes('SET inventory_json = ?'))
    ).toBe(false);
  });

  it('persists a verified inventory before marking the shard ready for capture', async () => {
    const context = harness('inventory_verifying', {
      migrationShard: shard('inventory_pending'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
    });
    dependencies.inspect.mockResolvedValue({ tables: ['tenants'] });
    dependencies.classify.mockReturnValue({
      state: 'ready',
      tables: [
        {
          table: 'tenants',
          ownership: { kind: 'tenant_row', column: 'id' },
          disposition: 'migrate',
          primaryKey: ['id'],
          columns: [{ name: 'id', primaryKeyPosition: 1 }],
          foreignKeys: [],
        },
      ],
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(dependencies.classify).toHaveBeenCalledWith('tenant_core/default', {
      tables: ['tenants'],
    });
    const persistStmt = context.statements.find((statement) =>
      statement.sql.includes('SET inventory_json = ?')
    );
    expect(persistStmt?.sql).toContain('AND inventory_verified_at IS NULL');
    expect(JSON.parse(String(persistStmt?.params[0]))).toEqual([
      expect.objectContaining({
        table_name: 'tenants',
        disposition: 'migrate',
        observed_at: 100,
      }),
    ]);
    expect(persistStmt?.params[1]).toBe(100);
    expect(parsePlacementShardCursorEnvelope(String(persistStmt?.params[2])).substate).toBe(
      'capture_pending'
    );
  });

  it('does not mark capture installed when source verification belongs to another tenant', async () => {
    const context = harness('capture_installing', {
      migrationShard: shard('capture_pending'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1Batch.mockImplementation(async (_databaseId: string, queries: unknown[]) =>
      queries.map(() => ({ success: true }))
    );
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([
      {
        success: true,
        results: [
          {
            tenant_id: 'tenant-b',
            source_shard_id: 'source-a',
            migration_generation: 2,
            capture_state: 'capturing',
            fencing_token: 8,
          },
        ],
      },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_capture_verification_failed'
    );
    expect(context.queryD1Batch).toHaveBeenCalledOnce();
    expect(
      context.statements.some((statement) => statement.sql.includes("SET state = 'copying'"))
    ).toBe(false);
  });

  it('checkpoints a capture only after the source confirms tenant and fencing token', async () => {
    const context = harness('capture_installing', {
      migrationShard: shard('capture_pending'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1Batch.mockImplementation(async (_databaseId: string, queries: unknown[]) =>
      queries.map(() => ({ success: true }))
    );
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([
      {
        success: true,
        results: [
          {
            tenant_id: 'tenant-a',
            source_shard_id: 'source-a',
            migration_generation: 2,
            capture_state: 'capturing',
            fencing_token: 8,
          },
        ],
      },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(context.queryD1Batch).toHaveBeenCalledOnce();
    const copyStmt = context.statements.find((statement) =>
      statement.sql.includes("SET state = 'copying'")
    );
    expect(copyStmt?.sql).toContain('AND inventory_verified_at IS NOT NULL');
    const cursor = parsePlacementShardCursorEnvelope(String(copyStmt?.params[0]));
    expect(cursor).toMatchObject({
      substate: 'backfilling',
      captureFencingToken: 8,
      captureInstalledAt: 100,
    });
  });

  it('blocks an invalid backfill cursor before reading or writing tenant data', async () => {
    const context = harness('backfilling', {
      migrationShard: shard('backfilling', { table_cursor_json: '{"tableIndex":-1}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_backfill_cursor_invalid'
    );
    expect(context.queryD1).toHaveBeenCalledExactlyOnceWith(
      'source-a-db',
      'SELECT tenant_key, is_default, default_tenant_guard FROM tenants WHERE id = ? LIMIT 1',
      ['tenant-a']
    );
    expect(context.queryD1Batch).not.toHaveBeenCalled();
  });

  it('checkpoints a backfill page only after applying tenant rows to the target', async () => {
    const context = harness('backfilling', {
      migrationShard: shard('backfilling'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readBackfill.mockResolvedValue({
      rows: [{ id: 'tenant-a' }],
      done: true,
      nextCursor: null,
    });
    dependencies.applyBackfill.mockResolvedValue(undefined);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(dependencies.readBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceDatabaseId: 'source-a-db',
        tenantId: 'tenant-a',
        tenantKey: 'tenant-key-a',
      })
    );
    expect(dependencies.applyBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        targetDatabaseId: 'target-a-db',
        tenantId: 'tenant-a',
        rows: [{ id: 'tenant-a' }],
      })
    );
    const updateStmt = context.statements.find((statement) =>
      statement.sql.includes('source_row_count = source_row_count + ?')
    );
    expect(parsePlacementShardCursorEnvelope(String(updateStmt?.params[0])).tableCursor).toEqual({
      tableIndex: 1,
      cursor: null,
    });
    expect(updateStmt?.params.slice(1, 6)).toEqual([1, 1, 100, 'migration-a', 'source-a']);
  });

  it('does not advance the backfill cursor when the target write fails', async () => {
    const context = harness('backfilling', {
      migrationShard: shard('backfilling'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readBackfill.mockResolvedValue({
      rows: [{ id: 'tenant-a' }],
      done: true,
      nextCursor: null,
    });
    dependencies.applyBackfill.mockRejectedValue(new Error('target_d1_write_failed'));

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('target_d1_write_failed');
    expect(
      context.statements.some((statement) => statement.sql.includes('source_row_count ='))
    ).toBe(false);
  });

  it('requires an installed capture fence before applying outbox changes', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up', { capture_fencing_token: null }),
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('control_tenant_placement_capture_fence_missing');
    expect(context.queryD1).not.toHaveBeenCalled();
    expect(context.queryD1Batch).not.toHaveBeenCalled();
  });

  it('advances the outbox sequence only after replay is applied to the target', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readOutbox.mockResolvedValue([{ sourceSequence: 9 }]);
    dependencies.applyOutbox.mockResolvedValue({ lastAppliedSequence: 9 });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(dependencies.readOutbox).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceDatabaseId: 'source-a-db',
        operationId: 'migration-a',
        tenantId: 'tenant-a',
        fencingToken: 8,
        afterSequence: 0,
      })
    );
    expect(dependencies.applyOutbox).toHaveBeenCalledWith(
      expect.objectContaining({
        targetDatabaseId: 'target-a-db',
        tenantId: 'tenant-a',
        records: [{ sourceSequence: 9 }],
      })
    );
    const seqStmt = context.statements.find((statement) =>
      statement.sql.includes('UPDATE control_tenant_placement_migration_shards')
    );
    expect(parsePlacementShardCursorEnvelope(String(seqStmt?.params[0]))).toMatchObject({
      lastObservedSourceSequence: 9,
      lastAppliedSourceSequence: 9,
    });
  });

  it('keeps the old outbox sequence when replay to the target fails', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readOutbox.mockResolvedValue([{ sourceSequence: 9 }]);
    dependencies.applyOutbox.mockRejectedValue(new Error('target_outbox_apply_failed'));

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('target_outbox_apply_failed');
    expect(
      context.statements.some((statement) =>
        statement.sql.includes('UPDATE control_tenant_placement_migration_shards')
      )
    ).toBe(false);
  });

  it('starts verification only when the tenant outbox is fully caught up', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readOutbox.mockResolvedValue([]);
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([
      { success: true, results: [{ max_sequence: 0, pending_count: 0 }] },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(context.queryD1).toHaveBeenNthCalledWith(
      2,
      'source-a-db',
      expect.stringContaining('FROM core_event_outbox'),
      ['migration-a', 'tenant-a', 8]
    );
    const verifyStmt = context.statements.find((statement) =>
      statement.sql.includes('UPDATE control_tenant_placement_migration_shards')
    );
    const cursor = parsePlacementShardCursorEnvelope(String(verifyStmt?.params[0]));
    expect(cursor.substate).toBe('verifying');
    expect(cursor.tableCursor).toEqual({
      phase: 'preliminary',
      tableIndex: 0,
      cursor: null,
      rowCount: 0,
      checksum: '0'.repeat(64),
      baselineSequence: 0,
    });
  });

  it('refuses a malformed outbox status instead of starting verification', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readOutbox.mockResolvedValue([]);
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([
      { success: true, results: [{ max_sequence: '0', pending_count: 0 }] },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('control_tenant_placement_outbox_status_invalid');
    expect(
      context.statements.some((statement) =>
        statement.sql.includes('UPDATE control_tenant_placement_migration_shards')
      )
    ).toBe(false);
  });

  it('waits while tenant outbox deliveries are pending', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readOutbox.mockResolvedValue([]);
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([
      { success: true, results: [{ max_sequence: 1, pending_count: 1 }] },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(
      context.statements.some((statement) =>
        statement.sql.includes('UPDATE control_tenant_placement_migration_shards')
      )
    ).toBe(false);
  });

  it('records an observed source sequence before starting verification on a later pass', async () => {
    const context = harness('catching_up', {
      migrationShard: shard('catching_up'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    dependencies.readOutbox.mockResolvedValue([]);
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([
      { success: true, results: [{ max_sequence: 1, pending_count: 0 }] },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    const seqStmt = context.statements.find((statement) =>
      statement.sql.includes('UPDATE control_tenant_placement_migration_shards')
    );
    const cursor = parsePlacementShardCursorEnvelope(String(seqStmt?.params[0]));
    expect(cursor).toMatchObject({
      substate: 'catching_up',
      lastObservedSourceSequence: 1,
      lastAppliedSourceSequence: 1,
    });
  });

  it('does not accept a write fence with the wrong capture token', async () => {
    const context = harness('write_fencing', {
      migrationShard: shard('verifying'),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([{ success: true, meta: { changes: 1 } }]);
    context.queryD1.mockResolvedValueOnce([
      { success: true, results: [{ capture_state: 'write_fenced', fencing_token: 7 }] },
    ]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_write_fence_verification_failed'
    );
    expect(context.queryD1).toHaveBeenNthCalledWith(
      2,
      'source-a-db',
      expect.stringContaining("SET status = 'write_fenced'"),
      [100, 'tenant-a', 'migration-a', 'source-a', 8]
    );
    expect(context.batched).toHaveLength(0);
  });

  it('rejects a corrupt purge cursor before deleting source data', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', { table_cursor_json: '{"purgeTableIndex":-1}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('control_tenant_placement_purge_cursor_invalid');
    expect(context.queryD1).not.toHaveBeenCalled();
    expect(context.queryD1Batch).not.toHaveBeenCalled();
  });

  it('never purges a source without a valid capture fence', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', {
        table_cursor_json: '{"purgeTableIndex":0}',
        capture_fencing_token: null,
      }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('control_tenant_placement_purge_capture_invalid');
    expect(context.queryD1).not.toHaveBeenCalled();
    expect(context.queryD1Batch).not.toHaveBeenCalled();
  });

  it('checkpoints a source purge only after its tenant-scoped delete succeeds', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', { table_cursor_json: '{"purgeTableIndex":0}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1Batch.mockImplementation(async (_databaseId: string, queries: unknown[]) =>
      queries.map(() => ({ success: true }))
    );
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([{ success: true, meta: { changes: 1 } }]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(context.queryD1Batch).toHaveBeenCalledOnce();
    expect(context.queryD1Batch.mock.calls[0][0]).toBe('source-a-db');
    expect(context.queryD1).toHaveBeenNthCalledWith(
      2,
      'source-a-db',
      expect.stringContaining('DELETE FROM "tenants"'),
      ['tenant-a', 100]
    );
    const cursorStmt = context.statements.find((statement) =>
      statement.sql.includes('SET cursor_json = ?')
    );
    expect(parsePlacementShardCursorEnvelope(String(cursorStmt?.params[0])).tableCursor).toEqual({
      purgeTableIndex: 1,
    });
  });

  it('still purges a moved source whose tenant was made the default after cutover', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', { table_cursor_json: '{"purgeTableIndex":0}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1Batch.mockImplementation(async (_databaseId: string, queries: unknown[]) =>
      queries.map(() => ({ success: true }))
    );
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [INITIAL_TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([{ success: true, meta: { changes: 1 } }]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    const cursorStmt = context.statements.find((statement) =>
      statement.sql.includes('SET cursor_json = ?')
    );
    expect(parsePlacementShardCursorEnvelope(String(cursorStmt?.params[0])).tableCursor).toEqual({
      purgeTableIndex: 1,
    });
  });

  it('does not advance the purge checkpoint if the source rejects the delete', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', { table_cursor_json: '{"purgeTableIndex":0}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1Batch.mockImplementation(async (_databaseId: string, queries: unknown[]) =>
      queries.map(() => ({ success: true }))
    );
    context.queryD1.mockResolvedValueOnce([{ success: true, results: [TENANT_ROW] }]);
    context.queryD1.mockResolvedValueOnce([{ success: false, meta: { changes: 1 } }]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe('control_tenant_placement_source_purge_failed');
    expect(
      context.statements.some((statement) => statement.sql.includes('SET cursor_json = ?'))
    ).toBe(false);
    expect(context.batched).toHaveLength(0);
  });

  it('retires a quarantined source only after its outbox is empty', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', { table_cursor_json: '{"purgeTableIndex":1}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1.mockResolvedValueOnce([{ success: true, meta: { changes: 0 } }]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(context.queryD1).toHaveBeenCalledExactlyOnceWith(
      'source-a-db',
      expect.stringContaining('DELETE FROM core_event_outbox'),
      ['migration-a', 'tenant-a', 100]
    );
    expect(context.batched).toHaveLength(1);
    expect(context.batched[0][0].sql).toContain("SET state = 'source_retired'");
    expect(context.batched[0][1].sql).toContain("SET state = 'retired'");
  });

  it('keeps a source quarantined when its outbox delete fails', async () => {
    const context = harness('purge_pending', {
      migrationShard: shard('quarantined', { table_cursor_json: '{"purgeTableIndex":1}' }),
      route: { source_database_id: 'source-a-db', target_database_id: 'target-a-db' },
      inventory: [purgeInventory],
    });
    context.queryD1.mockResolvedValueOnce([{ success: false, meta: { changes: 0 } }]);

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_source_outbox_purge_failed'
    );
    expect(context.batched).toHaveLength(0);
  });

  it('does not complete purge while any shard remains unpurged', async () => {
    const context = harness('purge_pending', { remainingShards: 1 });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBe(
      'control_tenant_placement_source_purge_incomplete'
    );
    expect(context.batched).toHaveLength(0);
  });

  it('completes a fully purged operation with an idempotent audit event', async () => {
    const context = harness('purge_pending', { remainingShards: 0 });

    expect(await context.reconciler.reconcile(1)).toBe(1);
    expect(blockedCode(context.statements)).toBeUndefined();
    expect(context.batched).toHaveLength(1);
    expect(context.batched[0][0].sql).toContain("SET state = 'completed'");
    expect(context.batched[0][1].sql).toContain("SET status = 'succeeded'");
    expect(context.batched[0][2].sql).toContain('INSERT INTO control_audit_events');
    expect(context.batched[0][2].sql).toContain('ON CONFLICT (event_id) DO NOTHING');
    expect(context.batched[0][2].params).toEqual([
      'audit:migration-a:source-purge-complete',
      'env-a',
      'migration-a',
      'migration-a',
      100,
    ]);
  });
});
