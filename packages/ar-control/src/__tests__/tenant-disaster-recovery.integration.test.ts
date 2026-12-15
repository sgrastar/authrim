import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { D1Database } from '@cloudflare/workers-types';
import { beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { TenantDefaultAllocationService } from '../tenant-default-allocation';
import { TenantDisasterRecoveryService } from '../tenant-disaster-recovery';
import { completeDeletionReassert, seedTenantDr } from './support/tenant-dr-fixtures';

type SqliteValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('required_test_value_missing');
  return value;
}

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqliteValue[]
  ) {}

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>() {
    return {
      success: true,
      results: this.statement.all(...this.values) as T[],
      meta: { changes: 0 },
    };
  }

  async run() {
    return this.executeRun();
  }

  executeRun() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
}

class PreparedStatement {
  constructor(private readonly statement: StatementSync) {}

  bind(...values: unknown[]): BoundStatement {
    return new BoundStatement(
      this.statement,
      values.map((value) => {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          value === null ||
          value instanceof Uint8Array
        ) {
          return value;
        }
        throw new Error(`unsupported_test_sqlite_value:${typeof value}`);
      })
    );
  }
}

function d1(database: DatabaseSync): D1Database {
  const binding = {
    prepare(sql: string) {
      return new PreparedStatement(database.prepare(sql));
    },
    withSession() {
      return binding;
    },
    async batch(statements: unknown[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => {
          if (!(statement instanceof BoundStatement)) throw new Error('invalid_test_statement');
          return statement.executeRun();
        });
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return binding as unknown as D1Database;
}

function seed(database: DatabaseSync): void {
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
    database.exec(sql);
  }
  database.exec('PRAGMA foreign_keys = ON');
  seedTenantDr(database);
}

function evidence(view: Awaited<ReturnType<TenantDisasterRecoveryService['start']>>) {
  return view.targets.map((entry) => ({
    shardId: entry.shardId,
    providerDatabaseId: entry.providerDatabaseId,
    shardGeneration: entry.shardGeneration,
    bindingRef: entry.bindingRef,
    releaseId: entry.releaseId,
    manifestDigest: entry.manifestDigest,
  }));
}

describe('tenant disaster recovery', () => {
  let database: DatabaseSync;
  let now: number;
  let service: TenantDisasterRecoveryService;

  beforeEach(() => {
    database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    seed(database);
    now = 2_000_000_000;
    service = new TenantDisasterRecoveryService(d1(database), () => now);
  });

  it('pins identity, drains for 30 minutes, and requires every verification before reactivation', async () => {
    let recovery = await service.start('env-test', {
      tenantId: 'tenant-a',
      requestedById: 'admin-a',
      reasonCode: 'operator_disaster_recovery',
      idempotencyKey: 'dr-a',
    });
    expect(recovery).toMatchObject({
      state: 'publishing_deny',
      pinnedRouteGeneration: 7,
      canCancel: true,
    });
    expect(recovery.targets).toHaveLength(1);

    const defaultAllocations = new TenantDefaultAllocationService(d1(database), () => now);
    await expect(
      defaultAllocations.reserve(
        {
          tenantId: 'tenant-a',
          residencyPolicyId: 'default',
          residencyPartition: 'apac',
          idempotencyKey: 'blocked',
        },
        'env-test'
      )
    ).rejects.toThrow('control_tenant_dr_allocation_blocked');

    recovery = await service.observeDeny('env-test', {
      operationId: recovery.operationId,
      runtimeGeneration: 12,
      denyRegistryGeneration: 4,
    });
    expect(recovery).toMatchObject({ state: 'draining', drainNotBefore: now + 1800 });
    await expect(
      service.cancel('env-test', {
        operationId: recovery.operationId,
        requestedById: 'admin-a',
        reasonCode: 'operator_cancel_before_deny',
        idempotencyKey: 'cancel-after-deny',
      })
    ).rejects.toThrow('control_tenant_dr_cancel_not_allowed');

    now += 1799;
    expect(await service.reconcileDrain('env-test')).toEqual({ advanced: 0 });
    now += 1;
    expect(await service.reconcileDrain('env-test')).toEqual({ advanced: 1 });
    recovery = required(await service.get('env-test', recovery.operationId));
    expect(recovery).toMatchObject({ state: 'operator_restore_required', canConfirmRestore: true });

    const restoreRequest = {
      operationId: recovery.operationId,
      restoreReferenceDigest: 'b'.repeat(64),
      restoredAt: now - 10,
      requestedById: 'admin-a',
      idempotencyKey: 'restore-a',
    };
    recovery = await service.confirmRestore('env-test', restoreRequest);
    expect(recovery.restoreReferenceRecorded).toBe(true);
    expect(JSON.stringify(recovery)).not.toContain('b'.repeat(64));
    expect(await service.confirmRestore('env-test', restoreRequest)).toEqual(recovery);
    await expect(
      service.confirmRestore('env-test', {
        ...restoreRequest,
        restoreReferenceDigest: 'd'.repeat(64),
      })
    ).rejects.toThrow('control_tenant_dr_restore_idempotency_conflict');
    await expect(
      service.confirmRestore('env-test', { ...restoreRequest, idempotencyKey: 'restore-b' })
    ).rejects.toThrow('control_tenant_dr_restore_idempotency_conflict');
    await expect(
      service.confirmRestore('env-test', { ...restoreRequest, requestedById: 'admin-b' })
    ).rejects.toThrow('control_tenant_dr_restore_idempotency_conflict');

    await expect(
      service.recordVerification('env-test', {
        operationId: recovery.operationId,
        stage: 'migration',
        pinnedRouteGeneration: 7,
        targets: evidence(recovery).map((entry) => ({ ...entry, bindingRef: 'WRONG' })),
      })
    ).rejects.toThrow('control_tenant_dr_verification_target_mismatch');

    recovery = await service.recordVerification('env-test', {
      operationId: recovery.operationId,
      stage: 'migration',
      pinnedRouteGeneration: 7,
      targets: evidence(recovery),
    });
    expect(recovery.state).toBe('reasserting_deletions');
    recovery = await completeDeletionReassert(service);
    const registryDigest = 'c'.repeat(64);
    let work = await service.claimLookupReprojection('env-test', {
      operationId: recovery.operationId,
      ownerId: 'lookup-owner-a',
      registryDigest,
      lookupShardCount: 1,
    });
    expect(work.progress).toMatchObject({ stage: 'cleanup', targetIndex: 0 });
    const staleWork = work;
    now += 121;
    work = await service.claimLookupReprojection('env-test', {
      operationId: recovery.operationId,
      ownerId: 'lookup-owner-b',
      registryDigest,
      lookupShardCount: 1,
    });
    await expect(
      service.checkpointLookupReprojection('env-test', {
        operationId: staleWork.operationId,
        ownerId: staleWork.ownerId,
        fencingToken: staleWork.fencingToken,
        registryDigest,
        lookupShardCount: 1,
        stage: 'cleanup',
        nextStage: 'cleanup',
        targetIndex: 1,
        afterCreatedAt: 0,
        afterId: '',
        afterRowId: 0,
        projectedRowsDelta: 0,
        verifiedRowsDelta: 0,
      })
    ).rejects.toThrow('control_tenant_dr_lookup_stale_lease');
    await service.checkpointLookupReprojection('env-test', {
      operationId: work.operationId,
      ownerId: work.ownerId,
      fencingToken: work.fencingToken,
      registryDigest,
      lookupShardCount: 1,
      stage: 'cleanup',
      nextStage: 'retire_deleted',
      targetIndex: 0,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
      projectedRowsDelta: 0,
      verifiedRowsDelta: 0,
    });
    for (const [stage, nextStage, projectedRowsDelta] of [
      ['retire_deleted', 'account_id', 0],
      ['account_id', 'email_exact', 2],
      ['email_exact', 'external_core', 0],
      ['external_core', 'external_pii', 0],
      ['external_pii', 'verify', 0],
    ] as const) {
      work = await service.claimLookupReprojection('env-test', {
        operationId: recovery.operationId,
        ownerId: `lookup-owner-${stage}`,
        registryDigest,
        lookupShardCount: 1,
      });
      await service.checkpointLookupReprojection('env-test', {
        operationId: work.operationId,
        ownerId: work.ownerId,
        fencingToken: work.fencingToken,
        registryDigest,
        lookupShardCount: 1,
        stage,
        nextStage,
        targetIndex: 0,
        afterCreatedAt: 0,
        afterId: '',
        afterRowId: 0,
        projectedRowsDelta,
        verifiedRowsDelta: 0,
      });
    }
    work = await service.claimLookupReprojection('env-test', {
      operationId: recovery.operationId,
      ownerId: 'lookup-owner-verify',
      registryDigest,
      lookupShardCount: 1,
    });
    await service.checkpointLookupReprojection('env-test', {
      operationId: work.operationId,
      ownerId: work.ownerId,
      fencingToken: work.fencingToken,
      registryDigest,
      lookupShardCount: 1,
      stage: 'verify',
      nextStage: 'verify',
      targetIndex: 1,
      afterCreatedAt: 0,
      afterId: '',
      afterRowId: 0,
      projectedRowsDelta: 0,
      verifiedRowsDelta: 2,
    });
    work = await service.claimLookupReprojection('env-test', {
      operationId: recovery.operationId,
      ownerId: 'lookup-owner-complete',
      registryDigest,
      lookupShardCount: 1,
    });
    recovery = await service.completeLookupReprojection('env-test', {
      operationId: work.operationId,
      ownerId: work.ownerId,
      fencingToken: work.fencingToken,
      registryDigest,
    });
    expect(
      database
        .prepare(
          `SELECT status, progress_current, progress_total
             FROM control_operation_targets
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'verify_runtime_bindings'`
        )
        .get(recovery.operationId)
    ).toEqual({ status: 'running', progress_current: 0, progress_total: 1 });
    await expect(
      service.recordVerification('env-test', {
        operationId: recovery.operationId,
        stage: 'binding_smoke',
        pinnedRouteGeneration: 7,
        targets: evidence(recovery),
      })
    ).rejects.toThrow('control_tenant_dr_binding_smoke_incomplete');
    expect(await service.handoffBindingSmokeToSetup('env-test')).toEqual({ handedOff: 1 });
    expect(
      database
        .prepare(`SELECT status, last_error_code FROM control_operations WHERE operation_id = ?`)
        .get(recovery.operationId)
    ).toEqual({ status: 'blocked', last_error_code: 'operator_action_required' });
    expect(
      database
        .prepare(
          `SELECT status, last_error_code FROM control_operation_targets
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'reconcile_worker_bindings'`
        )
        .get(recovery.operationId)
    ).toEqual({ status: 'blocked', last_error_code: 'operator_action_required' });
    database
      .prepare(
        `UPDATE control_operations
            SET status = 'running', last_error_code = NULL, last_error_redacted = NULL
          WHERE operation_id = ?`
      )
      .run(recovery.operationId);
    database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'succeeded', expected_source_version_id = 'version-a',
                previous_restore_settings_json = '{}', completed_at = ?, updated_at = ?
          WHERE operation_id = ? AND target_kind = 'service_binding_reconciliation'`
      )
      .run(now, now, recovery.operationId);
    database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step' AND target_key IN (
            'reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings'
          )`
      )
      .run(now, now, recovery.operationId);
    database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'succeeded', progress_current = progress_total,
                completed_at = ?, last_error_code = NULL, last_error_redacted = NULL,
                updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step' AND target_key IN (
            'reconcile_worker_bindings', 'smoke_bindings', 'stabilize_bindings'
          )`
      )
      .run(now, now, recovery.operationId);
    database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', last_error_code = NULL, last_error_redacted = NULL,
                updated_at = ?
          WHERE operation_id = ? AND target_kind = 'step'
            AND target_key = 'verify_runtime_bindings'`
      )
      .run(now, recovery.operationId);
    expect(await service.reconcileBindingSmoke('env-test')).toEqual({ completed: 1 });
    recovery = required(await service.get('env-test', recovery.operationId));
    expect(
      database
        .prepare(
          `SELECT status, progress_current, progress_total
             FROM control_operation_targets
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'verify_runtime_bindings'`
        )
        .get(recovery.operationId)
    ).toEqual({ status: 'succeeded', progress_current: 1, progress_total: 1 });
    expect(recovery).toMatchObject({ state: 'ready_for_reactivation', canReactivate: true });

    const reactivationRequest = {
      operationId: recovery.operationId,
      requestedById: 'admin-a',
      reasonCode: 'operator_reactivate_recovered_tenant' as const,
      idempotencyKey: 'reactivate-a',
    };
    recovery = await service.requestReactivation('env-test', reactivationRequest);
    expect(await service.requestReactivation('env-test', reactivationRequest)).toEqual(recovery);
    await expect(
      service.requestReactivation('env-test', {
        ...reactivationRequest,
        idempotencyKey: 'reactivate-b',
      })
    ).rejects.toThrow('control_tenant_dr_reactivation_idempotency_conflict');
    await expect(
      service.requestReactivation('env-test', {
        ...reactivationRequest,
        requestedById: 'admin-b',
      })
    ).rejects.toThrow('control_tenant_dr_reactivation_idempotency_conflict');
    recovery = await service.completeReactivation('env-test', {
      operationId: recovery.operationId,
      runtimeGeneration: 13,
      pinnedRouteGeneration: 7,
    });
    expect(recovery).toMatchObject({
      state: 'succeeded',
      pinnedRouteGeneration: 7,
      reactivatedRuntimeGeneration: 13,
    });
    expect(await service.requestReactivation('env-test', reactivationRequest)).toEqual(recovery);
  });

  it('is idempotent at start and only allows cancel before deny publication', async () => {
    const request = {
      tenantId: 'tenant-a',
      requestedById: 'admin-a',
      reasonCode: 'operator_disaster_recovery' as const,
      idempotencyKey: 'dr-idempotent',
    };
    const first = await service.start('env-test', request);
    expect(await service.start('env-test', request)).toEqual(first);
    const canceled = await service.cancel('env-test', {
      operationId: first.operationId,
      requestedById: 'admin-a',
      reasonCode: 'operator_cancel_before_deny',
      idempotencyKey: 'cancel-a',
    });
    expect(canceled.state).toBe('canceled');
    expect(
      await service.cancel('env-test', {
        operationId: first.operationId,
        requestedById: 'admin-a',
        reasonCode: 'operator_cancel_before_deny',
        idempotencyKey: 'cancel-a',
      })
    ).toEqual(canceled);
    await expect(
      service.cancel('env-test', {
        operationId: first.operationId,
        requestedById: 'admin-a',
        reasonCode: 'operator_cancel_before_deny',
        idempotencyKey: 'cancel-b',
      })
    ).rejects.toThrow('control_tenant_dr_cancel_idempotency_conflict');
    await expect(
      service.cancel('env-test', {
        operationId: first.operationId,
        requestedById: 'admin-b',
        reasonCode: 'operator_cancel_before_deny',
        idempotencyKey: 'cancel-a',
      })
    ).rejects.toThrow('control_tenant_dr_cancel_idempotency_conflict');
  });

  it('serializes disaster recovery with Lookup topology and HMAC mutations', async () => {
    database.exec(`
      INSERT INTO control_operations (
        operation_id, environment_id, operation_kind, idempotency_key, status,
        requested_by_type, requested_by_id, attempt_count, created_at, updated_at
      ) VALUES ('rotation-a', 'env-test', 'rotate_lookup_hmac_key', 'rotation-a', 'running',
        'scheduler', 'control', 1, 1, 1);
      INSERT INTO control_key_states (
        environment_id, record_kind, state_key, operation_id, normalization_version,
        key_generation, key_id, slot, key_fingerprint,
        secondary_key_generation, secondary_key_id, secondary_slot, secondary_key_fingerprint,
        state, updated_at
      ) VALUES (
        'env-test', 'lookup_hmac_rotation', 'rotation-a', 'rotation-a', 1,
        1, 'source-a', 'A', '${'b'.repeat(64)}',
        2, 'candidate-b', 'B', '${'c'.repeat(64)}',
        'reindexing', 1
      );
    `);
    await expect(
      service.start('env-test', {
        tenantId: 'tenant-a',
        requestedById: 'admin-a',
        reasonCode: 'operator_disaster_recovery',
        idempotencyKey: 'dr-topology-busy',
      })
    ).rejects.toThrow('control_tenant_dr_lookup_topology_busy');

    database.exec(`
      UPDATE control_key_states
         SET state = 'blocked'
       WHERE environment_id = 'env-test'
         AND record_kind = 'lookup_hmac_rotation'
         AND state_key = 'rotation-a';
      INSERT INTO control_resources (
        resource_id, environment_id, resource_class, resource_kind, logical_id,
        deterministic_name, ownership_fingerprint, provisioning_state,
        origin_operation_id, provider_create_state, provider_resource_id,
        provider_identity_checkpointed_at, observed_state, observed_at,
        created_at, updated_at
      ) VALUES (
        'lookup-res-1', 'env-test', 'managed', 'd1', 'lookup-1',
        'authrim-test-lookup-1', 'fp-lookup-1', 'active', 'seed-op',
        'identified', '22222222-2222-4222-8222-222222222222', 1, 'present', 1, 1, 1
      );
      INSERT INTO control_lookup_shards (
        lookup_shard_id, environment_id, residency_policy_id, residency_partition,
        lookup_capacity_domain_id, binding_ref, desired_resource_id, status,
        created_at, updated_at
      ) VALUES (
        'lookup-1', 'env-test', 'default', 'apac',
        'lookup:default:apac', 'LOOKUP_DB_1', 'lookup-res-1', 'active', 1, 1
      );
      INSERT INTO control_lookup_bucket_assignments (
        environment_id, virtual_bucket, lookup_shard_id, assignment_generation,
        state, migration_operation_id, migration_state, updated_at
      ) VALUES (
        'env-test', 0, 'lookup-1', 1, 'copying', 'bucket-mig-1', 'planned', 2
      );
    `);

    await expect(
      service.start('env-test', {
        tenantId: 'tenant-a',
        requestedById: 'admin-a',
        reasonCode: 'operator_disaster_recovery',
        idempotencyKey: 'dr-bucket-migration-busy',
      })
    ).rejects.toThrow('control_tenant_dr_lookup_topology_busy');

    database.exec(`
      UPDATE control_lookup_bucket_assignments
         SET state = 'active', migration_state = 'complete'
       WHERE environment_id = 'env-test' AND virtual_bucket = 0;
    `);
    await expect(
      service.start('env-test', {
        tenantId: 'tenant-a',
        requestedById: 'admin-a',
        reasonCode: 'operator_disaster_recovery',
        idempotencyKey: 'dr-topology-clear',
      })
    ).resolves.toMatchObject({ state: 'publishing_deny' });
  });
});
