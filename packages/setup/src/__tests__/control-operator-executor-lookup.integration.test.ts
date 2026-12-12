import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReleaseArtifactStore } from '@authrim/ar-lib-core/control-plane';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  executeSetupControlOperatorCreate,
  executeSetupControlOperatorMigration,
  type SetupOperatorD1Client,
} from '../core/control-operator-executor';
import { listPendingControlOperatorOperations } from '../core/control-operator-operations';

type SqlValue = string | number | bigint | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const ENV = 'env-test';
const LOOKUP_SQL = `CREATE TABLE lookup_coordination_state (
  scope_id TEXT NOT NULL,
  namespace TEXT NOT NULL CHECK (namespace IN (
    'shard_metadata',
    'schema_metadata',
    'runtime_probe',
    'directory_job_cursor',
    'migration_state'
  )),
  state_key TEXT NOT NULL,
  epoch_or_version INTEGER NOT NULL DEFAULT 0 CHECK (epoch_or_version >= 0),
  correlation_id TEXT,
  value_json TEXT CHECK (
    value_json IS NULL OR (json_valid(value_json) AND length(value_json) <= 16384)
  ),
  lease_owner TEXT,
  lease_expires_at INTEGER,
  budget_remaining INTEGER NOT NULL DEFAULT 0 CHECK (budget_remaining >= 0),
  last_started_at INTEGER,
  last_completed_at INTEGER,
  last_error_code TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, namespace, state_key)
);`;
const MANIFEST = `${JSON.stringify({
  formatVersion: 2,
  productVersion: '0.4.2',
  streams: [
    {
      id: 'lookup-d1',
      schemaFamily: 'lookup',
      dialect: 'sqlite',
      targetKind: 'cloudflare-d1',
      logicalRoles: ['lookup'],
      files: [
        { path: '001_lookup.sql', checksum: createHash('sha256').update(LOOKUP_SQL).digest('hex') },
      ],
    },
  ],
})}\n`;
const DIGEST = createHash('sha256').update(MANIFEST).digest('hex');
const OPERATION = 'op_26349f8b2e439a9c077e06b692c71ea0';
const DESIRED = 'd1_26349f8b2e439a9c077e06b692c71ea0';
const SHARD = 'lookup_26349f8b2e439a9c077e06b692c71ea0';
const DATABASE_NAME = 'env-test-authrim-tenant-lookup-default-db-26349f8b';
const DATABASE_ID = '11111111-1111-4111-8111-111111111111';

function statementResult(database: DatabaseSync, sql: string, params: unknown[] = []) {
  const statement = database.prepare(sql);
  const values = params as SqlValue[];
  if (/^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql))
    return { success: true, results: statement.all(...values), meta: { changes: 0 } };
  const run = statement.run(...values);
  return { success: true, results: [], meta: { changes: Number(run.changes) } };
}

function batchOn(database: DatabaseSync, batch: readonly { sql: string; params?: unknown[] }[]) {
  database.exec('BEGIN');
  try {
    const results = batch.map(({ sql, params }) => statementResult(database, sql, params));
    database.exec('COMMIT');
    return results;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

const artifactStore: ReleaseArtifactStore = {
  get: async (key) => {
    const value = new Map([
      [`releases/0.4.2/${DIGEST}/manifest.json`, MANIFEST],
      [`releases/0.4.2/${DIGEST}/streams/lookup-d1/001_lookup.sql`, LOOKUP_SQL],
    ]).get(key);
    if (value === undefined) return null;
    const bytes = new TextEncoder().encode(value);
    return { size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer };
  },
};

/** The Cloudflare side of the setup operator: Control and the new lookup D1, both on SQLite. */
function client(
  control: DatabaseSync,
  lookup: DatabaseSync,
  existing: string[] = []
): SetupOperatorD1Client & { created: string[] } {
  const target = (databaseId: string) => {
    if (databaseId === 'control-db') return control;
    if (databaseId === DATABASE_ID) return lookup;
    throw new Error(`unexpected_database:${databaseId}`);
  };
  const databases: Array<{
    uuid: string;
    name: string;
    read_replication: { mode: 'auto' | 'disabled' };
  }> = existing.map((name) => ({
    uuid: DATABASE_ID,
    name,
    read_replication: { mode: 'disabled' },
  }));
  const created: string[] = [];
  return {
    created,
    async listD1Databases() {
      return [...databases];
    },
    async getD1Database(id: string) {
      const found = databases.find(({ uuid }) => uuid === id);
      if (!found) throw new Error('not_found');
      return found;
    },
    async createD1Database(input: { name: string }) {
      const database = {
        uuid: DATABASE_ID,
        name: input.name,
        read_replication: { mode: 'disabled' as const },
      };
      databases.push(database);
      created.push(input.name);
      return database;
    },
    async updateD1Database() {
      throw new Error('unused');
    },
    async queryD1(databaseId: string, sql: string, params?: unknown[]) {
      return [statementResult(target(databaseId), sql, params)];
    },
    async queryD1Batch(databaseId, batch) {
      return batchOn(target(databaseId), batch);
    },
  } as unknown as SetupOperatorD1Client & { created: string[] };
}

/** A lookup shard as Control requests it (createShardPlan), handed to the operator. */
function requestLookupShard(control: DatabaseSync) {
  const resourcePolicyJson = JSON.stringify({
    maxConcurrentProvisioning: 2,
    maxReadySpares: 2,
    maxDbResources: 10,
    dailyDbCreateBudget: 5,
    targetAccountCount: 100000,
    updatedAt: 1,
  });
  const releasePinsJson = JSON.stringify([
    { streamId: 'lookup-d1', releaseId: '0.4.2', manifestDigest: DIGEST, pinnedAt: 10 },
  ]);
  control.exec(`
    INSERT INTO control_environments (
      environment_id, environment_name, issuer, lifecycle_state, resource_policy_json, created_at, updated_at
    ) VALUES ('${ENV}', 'test', 'urn:authrim:control:${ENV}', 'active', '${resourcePolicyJson}', 1, 1);
    INSERT INTO control_residency_partitions (environment_id, residency_policy_id, residency_partition,
      location_hint, status, created_at, updated_at)
      VALUES ('${ENV}', 'default', 'default', NULL, 'active', 1, 1);
    INSERT INTO control_operations (operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, attempt_count, created_at, completed_at, updated_at)
      VALUES ('op-release', '${ENV}', 'register_migration_release', 'release:0.4.2', 'succeeded', 'setup', 1, 1, 1, 1);
    INSERT INTO control_migration_release_catalog (environment_id, stream_id, release_id, manifest_digest,
      manifest_object_key, state, registered_by_operation_id, registered_by_actor_id,
      registered_at, activated_at)
      VALUES ('${ENV}', 'lookup-d1', '0.4.2', '${DIGEST}', 'releases/0.4.2/${DIGEST}/manifest.json',
        'active', 'op-release', 'setup:test', 1, 1);
    INSERT INTO control_operations (operation_id, environment_id, operation_kind, idempotency_key, status,
      requested_by_type, attempt_count, created_at, updated_at, release_id, release_stream_id,
      release_manifest_digest, release_pinned_at, release_pins_json)
      VALUES ('${OPERATION}', '${ENV}', 'provision_shard', 'lookup:default', 'queued', 'scheduler', 0, 10, 10,
        '0.4.2', 'lookup-d1', '${DIGEST}', 10, '${releasePinsJson}');
  `);
  for (const [step, order] of [
    ['create_d1', 10],
    ['apply_migrations', 20],
    ['reconcile_worker_bindings', 30],
    ['smoke_bindings', 40],
    ['stabilize_bindings', 50],
  ] as const)
    control
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, display_order,
           status, attempt_count, created_at, updated_at
         ) VALUES (?, 'step', ?, ?, ?, 'queued', 0, 10, 10)`
      )
      .run(OPERATION, step, ENV, order);
  control
    .prepare(
      `INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind,
         logical_id, resource_scope, tenant_id, deterministic_name, ownership_fingerprint,
         provisioning_state, origin_operation_id, desired_spec_json,
         migration_operation_id, migration_stream_id, migration_release_id,
         migration_manifest_digest, migration_state, migration_applied_file_count,
         created_at, updated_at
       ) VALUES (
         ?, ?, 'managed', 'd1', ?, 'platform', NULL, ?, ?, 'requested', ?, ?,
         ?, 'lookup-d1', '0.4.2', ?, 'requested', 0, 10, 10
       )`
    )
    .run(
      DESIRED,
      ENV,
      SHARD,
      DATABASE_NAME,
      'b'.repeat(64),
      OPERATION,
      JSON.stringify({
        data_role: 'lookup',
        residency_policy_id: 'default',
        residency_partition: 'default',
        read_replication_mode: 'disabled',
        allocation_scope: 'shared_pool',
        owner_tenant_id: null,
      }),
      OPERATION,
      DIGEST
    );
  control
    .prepare(
      `INSERT INTO control_lookup_shards (
         lookup_shard_id, environment_id, residency_policy_id, residency_partition,
         binding_ref, desired_resource_id, status, created_at, updated_at
       ) VALUES (?, ?, 'default', 'default', 'ENV_TEST_TDB_LOOKUP_26349F8B_LOOKUP', ?, 'requested', 10, 10)`
    )
    .run(SHARD, ENV, DESIRED);
  // markOperationAwaitingOperator: automatic provisioning is off.
  control.exec(`
    UPDATE control_operations SET status = 'blocked', next_attempt_at = NULL,
      last_error_code = 'operator_action_required', lock_owner = NULL, lock_expires_at = NULL, updated_at = 11
     WHERE operation_id = '${OPERATION}';
    UPDATE control_operation_targets SET status = 'blocked', next_attempt_at = NULL,
      last_error_code = 'operator_action_required', updated_at = 11
     WHERE operation_id = '${OPERATION}' AND target_kind = 'step';
  `);
}

describe('setup operator on a lookup shard', () => {
  let control: DatabaseSync;
  let lookup: DatabaseSync;
  beforeEach(() => {
    control = new DatabaseSync(':memory:');
    lookup = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      control.exec(sql);
    }
    control.exec('PRAGMA foreign_keys = ON');
    requestLookupShard(control);
  });
  afterEach(() => {
    control.close();
    lookup.close();
  });

  const pending = async (now = 100) => {
    const [operation] = await listPendingControlOperatorOperations({
      controlDatabaseName: 'control-db',
      now,
      query: async <T>(_name: string, sql: string) => control.prepare(sql).all() as T[],
    });
    return operation;
  };
  const stepStatus = (step: string) =>
    control
      .prepare(
        `SELECT status FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'step' AND target_key = ?`
      )
      .get(OPERATION, step);
  const shardStatus = () =>
    control
      .prepare('SELECT status FROM control_lookup_shards WHERE lookup_shard_id = ?')
      .get(SHARD);

  it('creates the D1 of a lookup physical shard and moves it to provisioning', async () => {
    const operation = await pending();
    expect(operation).toMatchObject({ operationId: OPERATION, dataRole: 'lookup', shardId: SHARD });
    const operator = client(control, lookup);
    const result = await executeSetupControlOperatorCreate({
      controlDatabaseId: 'control-db',
      operation,
      client: operator,
      now: () => 100,
    });
    expect(operator.created).toEqual([DATABASE_NAME]);
    expect(result).toMatchObject({ operationId: OPERATION });
    expect(shardStatus()).toEqual({ status: 'provisioning' });
    expect(
      control
        .prepare(
          `SELECT observed_state, provider_resource_id, provider_resource_id AS provider_database_id
             FROM control_resources
            WHERE resource_id = ?`
        )
        .get(DESIRED)
    ).toEqual({
      observed_state: 'present',
      provider_resource_id: DATABASE_ID,
      provider_database_id: DATABASE_ID,
    });
    expect(stepStatus('create_d1')).toEqual({ status: 'succeeded' });
  });

  it('takes over a create whose operator lease expired, and leaves a live one alone', async () => {
    // The state a failed claim left behind: Control's rows say running under an old setup lease.
    const leave = (expiresAt: string) =>
      control.exec(`
        UPDATE control_operations SET status = 'running', last_error_code = NULL,
          lock_owner = 'setup:previous', lock_expires_at = ${expiresAt}, attempt_count = 1,
          fencing_token = 1, updated_at = 12
         WHERE operation_id = '${OPERATION}';
        UPDATE control_operation_targets SET status = 'running', last_error_code = NULL, attempt_count = 1
         WHERE operation_id = '${OPERATION}' AND target_kind = 'step' AND target_key = 'create_d1';
        UPDATE control_resources SET provisioning_state = 'creating', create_started_at = 12
         WHERE resource_id = '${DESIRED}';
      `);
    leave('400');
    expect(await pending(100)).toBeUndefined();

    leave('50');
    const operation = await pending(100);
    expect(operation).toMatchObject({ status: 'running', currentStep: 'create_d1' });
    const operator = client(control, lookup);
    await create(operator);
    expect(operator.created).toEqual([DATABASE_NAME]);
    expect(shardStatus()).toEqual({ status: 'provisioning' });
    expect(stepStatus('create_d1')).toEqual({ status: 'succeeded' });
    expect(
      control
        .prepare(
          'SELECT attempt_count, fencing_token FROM control_operations WHERE operation_id = ?'
        )
        .get(OPERATION)
    ).toEqual({ attempt_count: 2, fencing_token: 2 });
  });

  it('resumes from the create checkpoint read under the new lease, not from the listing', async () => {
    // The previous operator issued the create, and its lease expired.
    control.exec(`
      UPDATE control_operations SET status = 'running', last_error_code = NULL,
        lock_owner = 'setup:previous', lock_expires_at = 50, attempt_count = 1,
        fencing_token = 1, updated_at = 12
       WHERE operation_id = '${OPERATION}';
      UPDATE control_operation_targets SET status = 'running', last_error_code = NULL
       WHERE operation_id = '${OPERATION}' AND target_kind = 'step' AND target_key = 'create_d1';
      UPDATE control_resources SET provisioning_state = 'creating',
        provider_create_state = 'issued', create_started_at = 12
       WHERE resource_id = '${DESIRED}';
    `);
    const operation = await pending();
    expect(operation).toMatchObject({ providerCreateState: 'issued' });
    // The previous operator records the created D1 after the listing was read.
    control
      .prepare(
        `UPDATE control_resources SET provider_create_state = 'identified',
           provider_resource_id = ?, provider_identity_checkpointed_at = 12
         WHERE resource_id = ?`
      )
      .run(DATABASE_ID, DESIRED);
    const operator = client(control, lookup, [DATABASE_NAME]);
    await expect(
      executeSetupControlOperatorCreate({
        controlDatabaseId: 'control-db',
        operation: operation!,
        client: operator,
        now: () => 100,
      })
    ).resolves.toMatchObject({ operationId: OPERATION });
    expect(operator.created).toEqual([]);
    expect(stepStatus('create_d1')).toEqual({ status: 'succeeded' });
  });

  it('recreates an issued create only after the safety delay, never while pending', async () => {
    control.exec(`
      UPDATE control_operations SET status = 'running', last_error_code = NULL,
        lock_owner = 'setup:previous', lock_expires_at = 50, attempt_count = 1,
        fencing_token = 1, updated_at = 12
       WHERE operation_id = '${OPERATION}';
      UPDATE control_operation_targets SET status = 'running', last_error_code = NULL
       WHERE operation_id = '${OPERATION}' AND target_kind = 'step' AND target_key = 'create_d1';
      UPDATE control_resources SET provisioning_state = 'creating',
        provider_create_state = 'issued', create_started_at = 12, updated_at = 12
       WHERE resource_id = '${DESIRED}';
    `);
    const early = client(control, lookup);
    const first = await pending();
    await expect(
      executeSetupControlOperatorCreate({
        controlDatabaseId: 'control-db',
        operation: first!,
        client: early,
        now: () => 100,
      })
    ).resolves.toMatchObject({
      state: 'retry_required',
      errorCode: 'cloudflare_d1_create_outcome_pending',
    });
    expect(early.created).toEqual([]);
    // The claim of the next attempt must not move the issue time.
    control.exec(
      `UPDATE control_operations SET next_attempt_at = NULL WHERE operation_id = '${OPERATION}'`
    );
    const late = client(control, lookup);
    await expect(
      executeSetupControlOperatorCreate({
        controlDatabaseId: 'control-db',
        operation: (await pending())!,
        client: late,
        now: () => 12 + 600,
      })
    ).resolves.toMatchObject({ operationId: OPERATION });
    expect(late.created).toEqual([DATABASE_NAME]);
    expect(stepStatus('create_d1')).toEqual({ status: 'succeeded' });
  });

  it('takes over a migration whose operator lease expired while applying', async () => {
    const operator = client(control, lookup);
    await create(operator);
    control.exec(`
      UPDATE control_operations SET status = 'running', last_error_code = NULL,
        lock_owner = 'setup:previous', lock_expires_at = 50, updated_at = 150
       WHERE operation_id = '${OPERATION}';
      UPDATE control_operation_targets SET status = 'running', last_error_code = NULL
       WHERE operation_id = '${OPERATION}' AND target_kind = 'step' AND target_key = 'apply_migrations';
      UPDATE control_resources SET migration_state = 'applying'
       WHERE resource_id = '${DESIRED}';
    `);
    expect(await pending()).toMatchObject({ status: 'running', currentStep: 'apply_migrations' });
    await expect(migrate(operator)).resolves.toMatchObject({ state: 'awaiting_worker_bindings' });
    expect(stepStatus('apply_migrations')).toEqual({ status: 'succeeded' });
  });

  const create = async (operator: ReturnType<typeof client>) =>
    executeSetupControlOperatorCreate({
      controlDatabaseId: 'control-db',
      operation: await pending(),
      client: operator,
      now: () => 100,
    });
  const migrate = async (operator: ReturnType<typeof client>) =>
    executeSetupControlOperatorMigration({
      controlDatabaseId: 'control-db',
      migrationReleaseBucketName: 'unused',
      operation: await pending(),
      client: operator,
      artifactStore,
      now: () => 200,
    });

  it('migrates the lookup D1 and records the runtime smoke metadata in lookup_coordination_state', async () => {
    const operator = client(control, lookup);
    await create(operator);
    const operation = await pending();
    expect(operation).toMatchObject({
      currentStep: 'apply_migrations',
      migration: { databaseId: DATABASE_ID, streamId: 'lookup-d1', manifestDigest: DIGEST },
    });
    await expect(migrate(operator)).resolves.toMatchObject({
      operationId: OPERATION,
      state: 'awaiting_worker_bindings',
    });
    const [row] = lookup
      .prepare(
        `SELECT scope_id, namespace, state_key, epoch_or_version, correlation_id, value_json, updated_at
           FROM lookup_coordination_state`
      )
      .all() as Array<{
      scope_id: string;
      namespace: string;
      state_key: string;
      epoch_or_version: number;
      correlation_id: string | null;
      value_json: string | null;
      updated_at: number;
    }>;
    expect(row).toMatchObject({
      scope_id: '__shard__',
      namespace: 'shard_metadata',
      state_key: 'singleton',
      epoch_or_version: operation?.migration?.generation,
      correlation_id: '0.4.2',
      updated_at: 200,
    });
    expect(JSON.parse(row?.value_json ?? '')).toEqual({
      binding_ref: 'ENV_TEST_TDB_LOOKUP_26349F8B_LOOKUP',
      data_role: 'lookup',
      residency_partition: 'default',
      migration_generation: operation?.migration?.generation,
      release_id: '0.4.2',
      manifest_digest: DIGEST,
      expected_file_count: 1,
      last_filename: '001_lookup.sql',
    });
    expect(shardStatus()).toEqual({ status: 'ready' });
    expect(stepStatus('apply_migrations')).toEqual({ status: 'succeeded' });
    expect(stepStatus('reconcile_worker_bindings')).toEqual({ status: 'blocked' });
  });

  it('does not mark the migration done when the metadata does not read back', async () => {
    const operator = client(control, lookup);
    await create(operator);
    // The migration creates the table; corrupt every write to it afterwards.
    const original = operator.queryD1Batch.bind(operator);
    operator.queryD1Batch = async (databaseId, batch) => {
      if (batch.some(({ sql }) => sql.includes('INSERT INTO lookup_coordination_state')))
        lookup.exec(`CREATE TRIGGER IF NOT EXISTS corrupt AFTER INSERT ON lookup_coordination_state
          BEGIN UPDATE lookup_coordination_state SET value_json = '{}'
            WHERE scope_id = NEW.scope_id AND namespace = NEW.namespace AND state_key = NEW.state_key; END`);
      return original(databaseId, batch);
    };
    const result = await migrate(operator);
    expect(result.state).not.toBe('awaiting_worker_bindings');
    expect(result.errorCode).toBe('control_migration_metadata_write_failed');
    expect(shardStatus()).toEqual({ status: 'provisioning' });
    expect(stepStatus('apply_migrations')).not.toEqual({ status: 'succeeded' });
  });
});
