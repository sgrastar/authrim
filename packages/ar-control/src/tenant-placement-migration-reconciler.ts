import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import type { ControlTenantPlacementMigrationState } from '@authrim/ar-lib-core/control-plane';
import type { ControlService } from './service';
import {
  classifyTenantMigrationSchema,
  inspectTenantMigrationSchema,
  orderTenantMigrationTables,
  type TenantMigrationForeignKey,
  type TenantMigrationOwnershipRule,
  type TenantMigrationTableColumn,
  type TenantMigrationTableInventory,
} from './tenant-placement-migration-inventory';
import { buildTenantMigrationCapturePlan } from './tenant-placement-migration-capture';
import {
  applyTenantMigrationBackfillPage,
  applyTenantMigrationOutboxBatch,
  buildTenantMigrationPurgeQuery,
  readTenantMigrationBackfillPage,
  readTenantMigrationOutboxBatch,
  type TenantMigrationTransferExecutor,
} from './tenant-placement-migration-transfer';
import {
  parsePlacementMigrationCheckpoint,
  parsePlacementShardCursorEnvelope,
  physicalPlacementMigrationState,
  physicalPlacementShardState,
  resolveLogicalPlacementMigrationState,
  resolveLogicalPlacementShardState,
  serializePlacementShardCursorEnvelope,
  type LogicalPlacementMigrationShardState,
  type PlacementMigrationCheckpoint,
  type PlacementMigrationShardCursorEnvelope,
} from './tenant-placement-migration';

const LEASE_SECONDS = 2 * 60;
const INSTALL_BATCH_SIZE = 20;
const PURGE_BATCH_SIZE = 100;
const EMPTY_CHECKSUM = '0'.repeat(64);
const DEFAULT_TENANT_ID = 'default';

interface CandidateOperationRow {
  operation_id: string;
  environment_id: string;
  tenant_id: string;
  state: string;
  residency_policy_id: string;
  residency_partition: string;
  source_route_generation: number;
  target_route_generation: number;
  authoritative_checkpoint_json: string;
  lock_owner: string | null;
  fencing_token: number;
  lock_expires_at: number | null;
}

interface ActiveOperationRow extends CandidateOperationRow {
  migration_state: ControlTenantPlacementMigrationState;
  checkpoint: PlacementMigrationCheckpoint;
}

interface RawMigrationShardRow {
  operation_id: string;
  environment_id: string;
  tenant_id: string;
  data_role: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii';
  source_shard_id: string;
  source_assignment_generation: number;
  target_shard_id: string | null;
  target_assignment_generation: number | null;
  state: string;
  cursor_json: string;
  inventory_json: string;
  inventory_verified_at: number | null;
  source_row_count: number;
  copied_row_count: number;
  residency_policy_id: string | null;
  residency_partition: string | null;
}

interface MigrationShardRow extends RawMigrationShardRow {
  logical_state: LogicalPlacementMigrationShardState;
  cursor_envelope: PlacementMigrationShardCursorEnvelope;
  resolved_residency_policy_id: string;
  resolved_residency_partition: string;
  last_observed_source_sequence: number;
  last_applied_source_sequence: number;
  capture_fencing_token: number | null;
}

interface DatabaseRouteRow {
  source_database_id: string | null;
  target_database_id: string | null;
}

interface StoredInventoryEntry {
  table_name: string;
  ownership_kind: string;
  disposition: 'migrate' | 'retain_target_local';
  primary_key_json: string;
  columns_json: string;
  foreign_keys_json: string;
  ownership_json: string;
  columns_digest: string;
  observed_at: number;
}

interface VerificationCursor {
  phase: 'preliminary' | 'final';
  tableIndex: number;
  cursor: Record<string, unknown> | null;
  rowCount: number;
  checksum: string;
  baselineSequence: number;
}

interface OutboxStatus {
  maxSequence: number;
  pendingCount: number;
}

function targetDatabaseId(route: DatabaseRouteRow): string {
  if (!route.target_database_id) {
    throw new Error('control_tenant_placement_database_route_unavailable');
  }
  return route.target_database_id;
}

function sourceDatabaseId(route: DatabaseRouteRow): string {
  if (!route.source_database_id) {
    throw new Error('control_tenant_placement_database_route_unavailable');
  }
  return route.source_database_id;
}

function primary(database: D1Database): D1DatabaseSession {
  if (typeof database.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return database.withSession('first-primary');
}

function rowsEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function sha256(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (item) => item.toString(16).padStart(2, '0')).join('');
}

function parseJsonObject(value: string, code: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error(code);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(code);
  return parsed as Record<string, unknown>;
}

function parseJsonArray<T>(value: string, code: string): T[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error(code);
  }
  if (!Array.isArray(parsed)) throw new Error(code);
  return parsed as T[];
}

function hydrateShard(operation: ActiveOperationRow, raw: RawMigrationShardRow): MigrationShardRow {
  const envelope = parsePlacementShardCursorEnvelope(raw.cursor_json);
  const logical = resolveLogicalPlacementShardState(raw.state, envelope, raw.inventory_verified_at);
  return {
    ...raw,
    logical_state: logical,
    cursor_envelope: envelope,
    resolved_residency_policy_id:
      envelope.residencyPolicyId ?? raw.residency_policy_id ?? operation.residency_policy_id,
    resolved_residency_partition:
      envelope.residencyPartition ?? raw.residency_partition ?? operation.residency_partition,
    last_observed_source_sequence: Number(envelope.lastObservedSourceSequence ?? 0),
    last_applied_source_sequence: Number(envelope.lastAppliedSourceSequence ?? 0),
    capture_fencing_token:
      typeof envelope.captureFencingToken === 'number' ? envelope.captureFencingToken : null,
  };
}

function tableCursorObject(shard: MigrationShardRow, code: string): Record<string, unknown> {
  const cursor = shard.cursor_envelope.tableCursor;
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
    throw new Error(code);
  }
  return cursor;
}

export class TenantPlacementMigrationReconciler {
  constructor(
    private readonly database: D1Database,
    private readonly control: ControlService,
    private readonly d1: TenantMigrationTransferExecutor,
    private readonly now: () => number
  ) {}

  async reconcile(limit = 5): Promise<number> {
    let processed = 0;
    for (; processed < limit; processed += 1) {
      const claimed = await this.claimNext();
      if (!claimed) break;
      try {
        await this.process(claimed);
      } catch (error) {
        await this.block(claimed, error);
      } finally {
        await this.release(claimed);
      }
    }
    return processed;
  }

  private async claimNext(): Promise<ActiveOperationRow | null> {
    const session = primary(this.database);
    const now = this.now();
    const candidates = await session
      .prepare(
        `SELECT m.operation_id, m.environment_id, m.tenant_id, m.state,
                m.residency_policy_id, m.residency_partition,
                m.source_route_generation, m.target_route_generation,
                m.authoritative_checkpoint_json,
                op.lock_owner, op.fencing_token, op.lock_expires_at
           FROM control_tenant_placement_migrations m
           JOIN control_operations op
             ON op.operation_id = m.operation_id
            AND op.environment_id = m.environment_id
          WHERE m.state NOT IN ('completed', 'rolled_back', 'blocked')
            AND (op.lock_expires_at IS NULL OR op.lock_expires_at <= ?)
          ORDER BY m.created_at, m.operation_id
          LIMIT 25`
      )
      .bind(now)
      .all<CandidateOperationRow>();

    const candidate = candidates.results
      .map((row) => {
        const checkpoint = parsePlacementMigrationCheckpoint(row.authoritative_checkpoint_json);
        const logicalState = resolveLogicalPlacementMigrationState(row.state, checkpoint);
        return { ...row, migration_state: logicalState, checkpoint };
      })
      .find(
        (row) =>
          !['complete', 'canceled', 'blocked', 'source_quarantined'].includes(row.migration_state)
      );
    if (!candidate) return null;

    const ownerId = `placement-reconciler:${crypto.randomUUID()}`;
    const fencingToken = Number(candidate.fencing_token) + 1;
    const result = await session
      .prepare(
        `UPDATE control_operations
            SET lock_owner = ?, fencing_token = ?, lock_expires_at = ?, updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND fencing_token = ? AND (lock_expires_at IS NULL OR lock_expires_at <= ?)`
      )
      .bind(
        ownerId,
        fencingToken,
        now + LEASE_SECONDS,
        now,
        candidate.operation_id,
        candidate.environment_id,
        candidate.fencing_token,
        now
      )
      .run();
    if (Number(result.meta?.changes ?? 0) !== 1) return null;
    return { ...candidate, lock_owner: ownerId, fencing_token: fencingToken };
  }

  private async release(operation: ActiveOperationRow): Promise<void> {
    const session = primary(this.database);
    await session
      .prepare(
        `UPDATE control_operations
            SET lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
          WHERE operation_id = ? AND environment_id = ? AND lock_owner = ? AND fencing_token = ?`
      )
      .bind(
        this.now(),
        operation.operation_id,
        operation.environment_id,
        operation.lock_owner,
        operation.fencing_token
      )
      .run();
  }

  private async block(operation: ActiveOperationRow, error: unknown): Promise<void> {
    const code =
      error instanceof Error && /^[a-z0-9_:-]{1,200}$/u.test(error.message)
        ? error.message
        : 'control_tenant_placement_migration_internal_error';
    const session = primary(this.database);
    const blockedCheckpoint: PlacementMigrationCheckpoint = {
      ...operation.checkpoint,
      phase: 'blocked',
    };
    await session
      .prepare(
        `UPDATE control_tenant_placement_migrations
            SET state = 'blocked',
                authoritative_checkpoint_json = ?,
                last_error_code = ?,
                updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND state NOT IN ('completed', 'rolled_back', 'cutover_committed')
            AND EXISTS (
              SELECT 1 FROM control_operations op
               WHERE op.operation_id = control_tenant_placement_migrations.operation_id
                 AND op.environment_id = control_tenant_placement_migrations.environment_id
                 AND op.lock_owner = ? AND op.fencing_token = ?
            )`
      )
      .bind(
        JSON.stringify(blockedCheckpoint),
        code,
        this.now(),
        operation.operation_id,
        operation.environment_id,
        operation.lock_owner,
        operation.fencing_token
      )
      .run();
  }

  private async process(operation: ActiveOperationRow): Promise<void> {
    switch (operation.migration_state) {
      case 'planning':
        await this.tenantKey(operation);
        await this.transition(operation, 'planning', 'targets_provisioning');
        return;
      case 'targets_provisioning':
        await this.reconcileTarget(operation);
        return;
      case 'inventory_verifying':
        await this.reconcileInventory(operation);
        return;
      case 'capture_installing':
        await this.reconcileCapture(operation);
        return;
      case 'backfilling':
        await this.reconcileBackfill(operation);
        return;
      case 'catching_up':
        await this.reconcileOutbox(operation);
        return;
      case 'verifying':
        await this.reconcileVerification(operation, 'preliminary');
        return;
      case 'write_fencing':
        await this.reconcileWriteFence(operation);
        return;
      case 'cutover_ready':
      case 'cutover_committed':
      case 'source_quarantined':
        return;
      case 'purge_pending':
        await this.reconcilePurge(operation);
        return;
      case 'complete':
      case 'canceled':
      case 'blocked':
        return;
    }
  }

  private async listShards(operation: ActiveOperationRow): Promise<MigrationShardRow[]> {
    const result = await primary(this.database)
      .prepare(
        `SELECT migration_shard.operation_id, migration_shard.environment_id,
                migration_shard.tenant_id, migration_shard.data_role,
                migration_shard.source_shard_id, migration_shard.source_assignment_generation,
                migration_shard.target_shard_id, migration_shard.target_assignment_generation,
                migration_shard.state, migration_shard.cursor_json,
                migration_shard.inventory_json, migration_shard.inventory_verified_at,
                migration_shard.source_row_count, migration_shard.copied_row_count,
                source_shard.residency_policy_id, source_shard.residency_partition
           FROM control_tenant_placement_migration_shards migration_shard
           LEFT JOIN control_tenant_shards source_shard
             ON source_shard.environment_id = migration_shard.environment_id
            AND source_shard.shard_id = migration_shard.source_shard_id
          WHERE migration_shard.operation_id = ?
          ORDER BY migration_shard.data_role,
                   COALESCE(source_shard.residency_partition, ?),
                   migration_shard.source_shard_id`
      )
      .bind(operation.operation_id, operation.residency_partition)
      .all<RawMigrationShardRow>();
    return result.results.map((raw) => hydrateShard(operation, raw));
  }

  private async shard(
    operation: ActiveOperationRow,
    logicalState: LogicalPlacementMigrationShardState
  ): Promise<MigrationShardRow | null> {
    const shards = await this.listShards(operation);
    return shards.find((item) => item.logical_state === logicalState) ?? null;
  }

  private async quarantinedPurgeShard(
    operation: ActiveOperationRow
  ): Promise<MigrationShardRow | null> {
    const shards = (await this.listShards(operation)).filter(
      (item) => item.logical_state === 'quarantined'
    );
    shards.sort((left, right) => {
      const leftDefault = left.data_role === 'tenant_core/default' ? 1 : 0;
      const rightDefault = right.data_role === 'tenant_core/default' ? 1 : 0;
      if (leftDefault !== rightDefault) return leftDefault - rightDefault;
      return (
        left.data_role.localeCompare(right.data_role) ||
        left.resolved_residency_partition.localeCompare(right.resolved_residency_partition) ||
        left.source_shard_id.localeCompare(right.source_shard_id)
      );
    });
    return shards[0] ?? null;
  }

  private purgeTableIndex(shard: MigrationShardRow): number {
    const cursor = tableCursorObject(shard, 'control_tenant_placement_purge_cursor_invalid');
    if (!Number.isSafeInteger(cursor.purgeTableIndex) || Number(cursor.purgeTableIndex) < 0) {
      throw new Error('control_tenant_placement_purge_cursor_invalid');
    }
    return Number(cursor.purgeTableIndex);
  }

  private async reconcilePurge(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.quarantinedPurgeShard(operation);
    if (!shard) {
      await this.completePurge(operation);
      return;
    }
    const route = await this.databaseRoutes(shard);
    const sourceDbId = sourceDatabaseId(route);
    const storedInventory = this.loadInventory(shard);
    const inventory = orderTenantMigrationTables(storedInventory).reverse();
    const tableIndex = this.purgeTableIndex(shard);
    if (tableIndex > inventory.length) {
      throw new Error('control_tenant_placement_purge_cursor_invalid');
    }

    if (tableIndex < inventory.length) {
      const fencingToken = shard.capture_fencing_token;
      if (
        typeof fencingToken !== 'number' ||
        !Number.isSafeInteger(fencingToken) ||
        fencingToken < 1
      ) {
        throw new Error('control_tenant_placement_purge_capture_invalid');
      }
      const tenantKey = (await this.sourceTenant(operation)).tenant_key;
      const table = inventory[tableIndex];
      const capture = await buildTenantMigrationCapturePlan({
        operationId: operation.operation_id,
        tenantId: operation.tenant_id,
        tenantKey,
        sourceShardId: shard.source_shard_id,
        migrationGeneration: operation.target_route_generation,
        fencingToken,
        inventory: [table],
        now: this.now(),
      });
      const uninstalled = await this.d1.queryD1Batch(sourceDbId, capture.uninstall);
      if (
        uninstalled.length !== capture.uninstall.length ||
        uninstalled.some((result) => result.success !== true)
      ) {
        throw new Error('control_tenant_placement_purge_trigger_cleanup_failed');
      }
      const query = buildTenantMigrationPurgeQuery({
        table,
        tenantId: operation.tenant_id,
        tenantKey,
        limit: PURGE_BATCH_SIZE,
      });
      const result = await this.d1.queryD1(sourceDbId, query.sql, query.params);
      const changes = Number(result[0]?.meta?.changes ?? -1);
      if (
        result.length !== 1 ||
        result[0]?.success !== true ||
        !Number.isSafeInteger(changes) ||
        changes < 0 ||
        changes > PURGE_BATCH_SIZE
      ) {
        throw new Error('control_tenant_placement_source_purge_failed');
      }
      if (changes < PURGE_BATCH_SIZE) {
        await primary(this.database)
          .prepare(
            `UPDATE control_tenant_placement_migration_shards
                SET cursor_json = ?, updated_at = ?
              WHERE operation_id = ? AND source_shard_id = ?
                AND state = 'cutover_committed' AND cursor_json = ?`
          )
          .bind(
            serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
              substate: 'quarantined',
              tableCursor: { purgeTableIndex: tableIndex + 1 },
            }),
            this.now(),
            operation.operation_id,
            shard.source_shard_id,
            shard.cursor_json
          )
          .run();
      }
      return;
    }

    const outbox = await this.d1.queryD1(
      sourceDbId,
      `DELETE FROM core_event_outbox
        WHERE id IN (
          SELECT id
            FROM core_event_outbox
           WHERE outbox_kind = 'tenant_placement_migration'
             AND operation_id = ? AND tenant_id = ?
           ORDER BY sequence_number
           LIMIT ?
        )`,
      [operation.operation_id, operation.tenant_id, PURGE_BATCH_SIZE]
    );
    const outboxChanges = Number(outbox[0]?.meta?.changes ?? -1);
    if (
      outbox.length !== 1 ||
      outbox[0]?.success !== true ||
      !Number.isSafeInteger(outboxChanges) ||
      outboxChanges < 0 ||
      outboxChanges > PURGE_BATCH_SIZE
    ) {
      throw new Error('control_tenant_placement_source_outbox_purge_failed');
    }
    if (outboxChanges === PURGE_BATCH_SIZE) return;

    const now = this.now();
    const statements = [
      primary(this.database)
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET state = 'source_retired',
                  source_retired_at = ?,
                  cursor_json = ?,
                  updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'cutover_committed'`
        )
        .bind(
          now,
          serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
            substate: 'purged',
            purgedAt: now,
          }),
          now,
          operation.operation_id,
          shard.source_shard_id
        ),
      primary(this.database)
        .prepare(
          `UPDATE control_tenant_shard_assignments
              SET state = 'retired',
                  retired_at = COALESCE(retired_at, ?),
                  updated_at = ?
            WHERE environment_id = ? AND record_kind = 'shard_assignment'
              AND tenant_id = ? AND data_role = ?
              AND residency_partition = ?
              AND shard_id = ? AND assignment_generation = ?
              AND state = 'draining'`
        )
        .bind(
          now,
          now,
          operation.environment_id,
          operation.tenant_id,
          shard.data_role,
          shard.resolved_residency_partition,
          shard.source_shard_id,
          shard.source_assignment_generation
        ),
    ];
    const results = await this.database.batch(statements);
    if (
      results.length !== statements.length ||
      results.some((result) => result.success !== true) ||
      results.some((result) => Number(result.meta?.changes ?? 0) !== 1)
    ) {
      throw new Error('control_tenant_placement_source_purge_checkpoint_failed');
    }
  }

  private async completePurge(operation: ActiveOperationRow): Promise<void> {
    const remaining = await primary(this.database)
      .prepare(
        `SELECT COUNT(*) AS count
           FROM control_tenant_placement_migration_shards
          WHERE operation_id = ? AND state <> 'source_retired'`
      )
      .bind(operation.operation_id)
      .first<{ count: number }>();
    if (!remaining || Number(remaining.count) !== 0) {
      throw new Error('control_tenant_placement_source_purge_incomplete');
    }
    const now = this.now();
    const completedCheckpoint: PlacementMigrationCheckpoint = {
      ...operation.checkpoint,
      phase: 'complete',
    };
    const statements = [
      primary(this.database)
        .prepare(
          `UPDATE control_tenant_placement_migrations
              SET state = 'completed',
                  authoritative_checkpoint_json = ?,
                  completed_at = ?,
                  updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND state = 'source_retiring'
              AND EXISTS (
                SELECT 1 FROM control_operations op
                 WHERE op.operation_id = control_tenant_placement_migrations.operation_id
                   AND op.environment_id = control_tenant_placement_migrations.environment_id
                   AND op.lock_owner = ? AND op.fencing_token = ?
              )`
        )
        .bind(
          JSON.stringify(completedCheckpoint),
          now,
          now,
          operation.operation_id,
          operation.environment_id,
          operation.lock_owner,
          operation.fencing_token
        ),
      primary(this.database)
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', completed_at = COALESCE(completed_at, ?), updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'running'`
        )
        .bind(now, now, operation.operation_id, operation.environment_id),
      primary(this.database)
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'tenant_placement_migration.source_purge_complete', 'system',
                     'control-worker', 'tenant_placement_migration', ?, 'succeeded', '{}', ?)
           ON CONFLICT (event_id) DO NOTHING`
        )
        .bind(
          `audit:${operation.operation_id}:source-purge-complete`,
          operation.environment_id,
          operation.operation_id,
          operation.operation_id,
          now
        ),
    ];
    const results = await this.database.batch(statements);
    if (
      results.length !== statements.length ||
      results.some((result) => result.success !== true) ||
      Number(results[0]?.meta?.changes ?? 0) !== 1
    ) {
      throw new Error('control_tenant_placement_source_purge_complete_failed');
    }
  }

  private async transition(
    operation: ActiveOperationRow,
    expected: ControlTenantPlacementMigrationState,
    next: ControlTenantPlacementMigrationState,
    checkpointPatch: Partial<PlacementMigrationCheckpoint> = {},
    extraCutoverGuard = ''
  ): Promise<void> {
    const session = primary(this.database);
    const expectedPhysical = physicalPlacementMigrationState(expected);
    const nextPhysical = physicalPlacementMigrationState(next);
    const nextCheckpoint: PlacementMigrationCheckpoint = {
      ...operation.checkpoint,
      ...checkpointPatch,
      phase: next,
    };
    const result = await session
      .prepare(
        `UPDATE control_tenant_placement_migrations
            SET state = ?, authoritative_checkpoint_json = ?, updated_at = ?
          WHERE operation_id = ? AND environment_id = ? AND state = ?
            AND authoritative_checkpoint_json = ?
            AND EXISTS (
              SELECT 1 FROM control_operations op
               WHERE op.operation_id = control_tenant_placement_migrations.operation_id
                 AND op.environment_id = control_tenant_placement_migrations.environment_id
                 AND op.lock_owner = ? AND op.fencing_token = ?
            )
            ${extraCutoverGuard}`
      )
      .bind(
        nextPhysical,
        JSON.stringify(nextCheckpoint),
        this.now(),
        operation.operation_id,
        operation.environment_id,
        expectedPhysical,
        operation.authoritative_checkpoint_json,
        operation.lock_owner,
        operation.fencing_token
      )
      .run();
    if (Number(result.meta?.changes ?? 0) !== 1) {
      throw new Error('control_tenant_placement_migration_lease_lost');
    }
    operation.checkpoint = nextCheckpoint;
    operation.authoritative_checkpoint_json = JSON.stringify(nextCheckpoint);
    operation.migration_state = next;
    operation.state = nextPhysical;
  }

  private async reconcileTarget(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.shard(operation, 'target_pending');
    if (!shard) {
      await this.transition(operation, 'targets_provisioning', 'inventory_verifying');
      return;
    }
    const request = await this.control.requestTenantShard(
      {
        environmentId: operation.environment_id,
        tenantId: operation.tenant_id,
        dataRole: shard.data_role,
        residencyPolicyId: shard.resolved_residency_policy_id,
        residencyPartition: shard.resolved_residency_partition,
        allocationScope: 'tenant_exclusive',
        ownerTenantId: operation.tenant_id,
        idempotencyKey: `placement-target:${operation.operation_id}:${shard.source_shard_id}`,
      },
      operation.environment_id
    );
    if (!request.operation || request.operation.status !== 'succeeded') {
      if (request.operation?.status === 'blocked') {
        throw new Error(
          request.operation.lastErrorCode ?? 'control_tenant_placement_target_blocked'
        );
      }
      return;
    }
    const session = primary(this.database);
    const generation = await session
      .prepare(
        `SELECT COALESCE(MAX(assignment_generation), 0) + 1 AS next_generation
           FROM control_tenant_shard_assignments
          WHERE environment_id = ? AND record_kind = 'shard_assignment'
            AND tenant_id = ? AND data_role = ?
            AND residency_partition = ?`
      )
      .bind(
        operation.environment_id,
        operation.tenant_id,
        shard.data_role,
        shard.resolved_residency_partition
      )
      .first<{ next_generation: number }>();
    if (!generation || !Number.isSafeInteger(generation.next_generation)) {
      throw new Error('control_tenant_placement_target_generation_invalid');
    }
    const now = this.now();
    const statements = [
      session
        .prepare(
          `INSERT INTO control_tenant_shard_assignments (
             environment_id, record_kind, tenant_id, data_role, residency_policy_id,
             residency_partition, shard_id, assignment_generation, state,
             source_operation_id, is_write_primary, created_at, updated_at
           ) VALUES (?, 'shard_assignment', ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)
           ON CONFLICT (
             environment_id, record_kind, tenant_id, data_role,
             residency_partition, shard_id, assignment_generation
           ) DO NOTHING`
        )
        .bind(
          operation.environment_id,
          operation.tenant_id,
          shard.data_role,
          shard.resolved_residency_policy_id,
          shard.resolved_residency_partition,
          request.plan.shardId,
          generation.next_generation,
          operation.operation_id,
          now,
          now
        ),
      session
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET target_shard_id = ?,
                  target_assignment_generation = ?,
                  state = 'target_ready',
                  cursor_json = ?,
                  updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'planned' AND target_shard_id IS NULL
              AND EXISTS (
                SELECT 1 FROM control_operations op
                 WHERE op.operation_id = control_tenant_placement_migration_shards.operation_id
                   AND op.environment_id = control_tenant_placement_migration_shards.environment_id
                   AND op.lock_owner = ? AND op.fencing_token = ?
              )`
        )
        .bind(
          request.plan.shardId,
          generation.next_generation,
          serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
            substate: 'inventory_pending',
          }),
          now,
          operation.operation_id,
          shard.source_shard_id,
          operation.lock_owner,
          operation.fencing_token
        ),
    ];
    const results = await this.database.batch(statements);
    if (results.some((result) => result.success !== true)) {
      throw new Error('control_tenant_placement_target_assignment_failed');
    }
  }

  private async databaseRoutes(shard: MigrationShardRow): Promise<DatabaseRouteRow> {
    const row = await primary(this.database)
      .prepare(
        `SELECT CASE
                  WHEN source_res.provider_resource_id IS NOT NULL
                   AND (source_res.observed_state IS NULL OR source_res.observed_state = 'present')
                  THEN source_res.provider_resource_id
                  ELSE NULL
                END AS source_database_id,
                CASE
                  WHEN target_res.provider_resource_id IS NOT NULL
                   AND (target_res.observed_state IS NULL OR target_res.observed_state = 'present')
                  THEN target_res.provider_resource_id
                  ELSE NULL
                END AS target_database_id
           FROM control_tenant_shards source_shard
           JOIN control_resources source_res
             ON source_res.environment_id = source_shard.environment_id
            AND source_res.resource_id = source_shard.desired_resource_id
            AND source_res.resource_class = 'managed'
           LEFT JOIN control_tenant_shards target_shard
             ON target_shard.environment_id = source_shard.environment_id
            AND target_shard.shard_id = ?
           LEFT JOIN control_resources target_res
             ON target_res.environment_id = target_shard.environment_id
            AND target_res.resource_id = target_shard.desired_resource_id
            AND target_res.resource_class = 'managed'
          WHERE source_shard.environment_id = ? AND source_shard.shard_id = ?`
      )
      .bind(shard.target_shard_id, shard.environment_id, shard.source_shard_id)
      .first<DatabaseRouteRow>();
    if (!row?.source_database_id || (shard.target_shard_id && !row.target_database_id)) {
      throw new Error('control_tenant_placement_database_route_unavailable');
    }
    return row;
  }

  private async reconcileInventory(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.shard(operation, 'inventory_pending');
    if (!shard) {
      const allShards = await this.listShards(operation);
      if (allShards.some((item) => item.inventory_verified_at === null)) {
        throw new Error('control_tenant_placement_migration_inventory_incomplete');
      }
      const inventoryDigestEntries = allShards
        .slice()
        .sort((a, b) => a.source_shard_id.localeCompare(b.source_shard_id))
        .flatMap((item) => {
          const entries = parseJsonArray<StoredInventoryEntry>(
            item.inventory_json,
            'control_tenant_placement_inventory_snapshot_invalid'
          );
          return entries
            .slice()
            .sort((a, b) => a.table_name.localeCompare(b.table_name))
            .map((entry) => ({
              source_shard_id: item.source_shard_id,
              table_name: entry.table_name,
              columns_digest: entry.columns_digest,
            }));
        });
      const digest = await sha256(inventoryDigestEntries);
      await this.transition(operation, 'inventory_verifying', 'capture_installing', {
        inventoryDigest: digest,
        inventoryVerifiedAt: this.now(),
      });
      return;
    }
    const route = await this.databaseRoutes(shard);
    const sourceDb = sourceDatabaseId(route);
    const targetDb = targetDatabaseId(route);
    const [sourceSchema, targetSchema] = await Promise.all([
      inspectTenantMigrationSchema(this.d1, sourceDb),
      inspectTenantMigrationSchema(this.d1, targetDb),
    ]);
    if (!rowsEqual(sourceSchema, targetSchema)) {
      throw new Error('control_tenant_placement_schema_mismatch');
    }
    const inventory = classifyTenantMigrationSchema(shard.data_role, sourceSchema);
    if (inventory.state !== 'ready') {
      throw new Error(inventory.blockedReasons[0] ?? 'control_tenant_placement_inventory_blocked');
    }
    const now = this.now();
    const storedEntries: StoredInventoryEntry[] = await Promise.all(
      inventory.tables.map(async (table) => ({
        table_name: table.table,
        ownership_kind: table.ownership.kind,
        disposition: table.disposition,
        primary_key_json: JSON.stringify(table.primaryKey),
        columns_json: JSON.stringify(table.columns),
        foreign_keys_json: JSON.stringify(table.foreignKeys ?? []),
        ownership_json: JSON.stringify(table.ownership),
        columns_digest: await sha256({
          columns: table.columns,
          foreignKeys: table.foreignKeys ?? [],
        }),
        observed_at: now,
      }))
    );
    storedEntries.sort((left, right) => left.table_name.localeCompare(right.table_name));

    const updated = await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET inventory_json = ?,
                inventory_verified_at = ?,
                cursor_json = ?,
                updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND state = 'target_ready'
            AND inventory_verified_at IS NULL
            AND EXISTS (
              SELECT 1 FROM control_operations op
               WHERE op.operation_id = control_tenant_placement_migration_shards.operation_id
                 AND op.environment_id = control_tenant_placement_migration_shards.environment_id
                 AND op.lock_owner = ? AND op.fencing_token = ?
            )`
      )
      .bind(
        JSON.stringify(storedEntries),
        now,
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          substate: 'capture_pending',
        }),
        now,
        operation.operation_id,
        shard.source_shard_id,
        operation.lock_owner,
        operation.fencing_token
      )
      .run();
    if (Number(updated.meta?.changes ?? 0) !== 1) {
      throw new Error('control_tenant_placement_inventory_persist_failed');
    }
  }

  private loadInventory(shard: MigrationShardRow): TenantMigrationTableInventory[] {
    if (shard.inventory_verified_at === null) {
      throw new Error('control_tenant_placement_migration_inventory_incomplete');
    }
    const entries = parseJsonArray<StoredInventoryEntry>(
      shard.inventory_json,
      'control_tenant_placement_inventory_snapshot_invalid'
    );
    return entries
      .slice()
      .sort((left, right) => left.table_name.localeCompare(right.table_name))
      .map((row) => ({
        table: row.table_name,
        ownership: parseJsonObject(
          row.ownership_json,
          'control_tenant_placement_inventory_snapshot_invalid'
        ) as unknown as TenantMigrationOwnershipRule,
        disposition: row.disposition,
        primaryKey: parseJsonArray<string>(
          row.primary_key_json,
          'control_tenant_placement_inventory_snapshot_invalid'
        ),
        columns: parseJsonArray<TenantMigrationTableColumn>(
          row.columns_json,
          'control_tenant_placement_inventory_snapshot_invalid'
        ),
        foreignKeys: parseJsonArray<TenantMigrationForeignKey>(
          row.foreign_keys_json,
          'control_tenant_placement_inventory_snapshot_invalid'
        ),
      }));
  }

  private async tenantKey(operation: ActiveOperationRow): Promise<string> {
    const tenant = await this.sourceTenant(operation);
    if (
      operation.tenant_id === DEFAULT_TENANT_ID ||
      tenant.is_default !== 0 ||
      tenant.default_tenant_guard !== null
    ) {
      throw new Error('control_tenant_placement_default_tenant_unsupported');
    }
    return tenant.tenant_key;
  }

  private async sourceTenant(operation: ActiveOperationRow): Promise<{
    tenant_key: string;
    is_default: unknown;
    default_tenant_guard: unknown;
  }> {
    const row = await primary(this.database)
      .prepare(
        `SELECT resource.provider_resource_id AS source_database_id
           FROM control_tenant_placement_migration_shards migration_shard
           JOIN control_tenant_shards shard
             ON shard.environment_id = migration_shard.environment_id
            AND shard.shard_id = migration_shard.source_shard_id
           JOIN control_resources resource
             ON resource.environment_id = shard.environment_id
            AND resource.resource_id = shard.desired_resource_id
            AND resource.resource_class = 'managed'
            AND resource.provider_resource_id IS NOT NULL
            AND (resource.observed_state IS NULL OR resource.observed_state = 'present')
          WHERE migration_shard.operation_id = ?
            AND migration_shard.data_role = 'tenant_core/default'
          LIMIT 1`
      )
      .bind(operation.operation_id)
      .first<{ source_database_id: string }>();
    if (!row) throw new Error('control_tenant_placement_default_source_unavailable');
    const result = await this.d1.queryD1(
      row.source_database_id,
      'SELECT tenant_key, is_default, default_tenant_guard FROM tenants WHERE id = ? LIMIT 1',
      [operation.tenant_id]
    );
    const tenant = result[0]?.results?.[0] as
      | { tenant_key?: unknown; is_default?: unknown; default_tenant_guard?: unknown }
      | undefined;
    if (
      result.length !== 1 ||
      result[0]?.success !== true ||
      typeof tenant?.tenant_key !== 'string'
    ) {
      throw new Error('control_tenant_placement_tenant_key_unavailable');
    }
    return {
      tenant_key: tenant.tenant_key,
      is_default: tenant.is_default ?? null,
      default_tenant_guard: tenant.default_tenant_guard ?? null,
    };
  }

  private async reconcileCapture(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.shard(operation, 'capture_pending');
    if (!shard) {
      await this.transition(operation, 'capture_installing', 'backfilling');
      return;
    }
    const [route, tenantKey] = await Promise.all([
      this.databaseRoutes(shard),
      this.tenantKey(operation),
    ]);
    const sourceDb = sourceDatabaseId(route);
    const inventory = this.loadInventory(shard);
    const plan = await buildTenantMigrationCapturePlan({
      operationId: operation.operation_id,
      tenantId: operation.tenant_id,
      tenantKey,
      sourceShardId: shard.source_shard_id,
      migrationGeneration: operation.target_route_generation,
      fencingToken: operation.fencing_token,
      inventory,
      now: this.now(),
    });
    for (let offset = 0; offset < plan.install.length; offset += INSTALL_BATCH_SIZE) {
      const results = await this.d1.queryD1Batch(
        sourceDb,
        plan.install.slice(offset, offset + INSTALL_BATCH_SIZE)
      );
      if (
        results.length !== Math.min(INSTALL_BATCH_SIZE, plan.install.length - offset) ||
        results.some((result) => result.success !== true)
      ) {
        throw new Error('control_tenant_placement_capture_install_failed');
      }
    }
    const verification = await this.d1.queryD1(
      sourceDb,
      `SELECT state_key AS operation_id, scope_id AS tenant_id,
              correlation_id AS source_shard_id, epoch_or_version AS migration_generation,
              status AS capture_state, fencing_token
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = 'tenant_placement_capture' AND state_key = ?`,
      [operation.tenant_id, operation.operation_id]
    );
    const capture = verification[0]?.results?.[0] as Record<string, unknown> | undefined;
    if (
      verification.length !== 1 ||
      verification[0]?.success !== true ||
      capture?.tenant_id !== operation.tenant_id ||
      capture?.source_shard_id !== shard.source_shard_id ||
      capture?.migration_generation !== operation.target_route_generation ||
      capture?.capture_state !== 'capturing' ||
      capture?.fencing_token !== operation.fencing_token
    ) {
      throw new Error('control_tenant_placement_capture_verification_failed');
    }
    const now = this.now();
    await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET state = 'copying',
                cursor_json = ?,
                source_row_count = 0,
                copied_row_count = 0,
                updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND state = 'target_ready'
            AND inventory_verified_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM control_operations op
               WHERE op.operation_id = control_tenant_placement_migration_shards.operation_id
                 AND op.environment_id = control_tenant_placement_migration_shards.environment_id
                 AND op.lock_owner = ? AND op.fencing_token = ?
            )`
      )
      .bind(
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          substate: 'backfilling',
          captureFencingToken: operation.fencing_token,
          captureInstalledAt: now,
          tableCursor: { tableIndex: 0, cursor: null },
          rowCountsRecorded: true,
        }),
        now,
        operation.operation_id,
        shard.source_shard_id,
        operation.lock_owner,
        operation.fencing_token
      )
      .run();
  }

  private async reconcileBackfill(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.shard(operation, 'backfilling');
    if (!shard) {
      await this.transition(operation, 'backfilling', 'catching_up');
      return;
    }
    const [route, tenantKey] = await Promise.all([
      this.databaseRoutes(shard),
      this.tenantKey(operation),
    ]);
    const sourceDb = sourceDatabaseId(route);
    const cursor = tableCursorObject(shard, 'control_tenant_placement_backfill_cursor_invalid');
    const tableIndex = cursor.tableIndex;
    if (!Number.isSafeInteger(tableIndex) || (tableIndex as number) < 0) {
      throw new Error('control_tenant_placement_backfill_cursor_invalid');
    }
    const storedInventory = this.loadInventory(shard);
    const inventory = orderTenantMigrationTables(storedInventory);
    if ((tableIndex as number) >= inventory.length) {
      const now = this.now();
      await primary(this.database)
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET cursor_json = ?, updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'copying' AND inventory_verified_at IS NOT NULL
              AND cursor_json = ?`
        )
        .bind(
          serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
            substate: 'catching_up',
            backfillCompletedAt: now,
          }),
          now,
          operation.operation_id,
          shard.source_shard_id,
          shard.cursor_json
        )
        .run();
      return;
    }
    const table = inventory[tableIndex as number];
    const primaryCursor =
      cursor.cursor === null ? null : (cursor.cursor as Record<string, unknown> | undefined);
    if (cursor.cursor !== null && (!primaryCursor || Array.isArray(primaryCursor))) {
      throw new Error('control_tenant_placement_backfill_cursor_invalid');
    }
    const page = await readTenantMigrationBackfillPage({
      executor: this.d1,
      sourceDatabaseId: sourceDb,
      table,
      tenantId: operation.tenant_id,
      tenantKey,
      cursor: primaryCursor ?? null,
    });
    await applyTenantMigrationBackfillPage({
      executor: this.d1,
      targetDatabaseId: targetDatabaseId(route),
      table,
      tenantId: operation.tenant_id,
      tenantKey,
      rows: page.rows,
    });
    const next = page.done
      ? { tableIndex: (tableIndex as number) + 1, cursor: null }
      : { tableIndex, cursor: page.nextCursor };
    await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET cursor_json = ?,
                source_row_count = source_row_count + ?,
                copied_row_count = copied_row_count + ?,
                updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND state = 'copying' AND inventory_verified_at IS NOT NULL
            AND cursor_json = ?`
      )
      .bind(
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          substate: 'backfilling',
          tableCursor: next,
          rowCountsRecorded: true,
        }),
        page.rows.length,
        page.rows.length,
        this.now(),
        operation.operation_id,
        shard.source_shard_id,
        shard.cursor_json
      )
      .run();
  }

  private async reconcileOutbox(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.shard(operation, 'catching_up');
    if (!shard) {
      await this.transition(operation, 'catching_up', 'verifying');
      return;
    }
    if (!shard.capture_fencing_token) {
      throw new Error('control_tenant_placement_capture_fence_missing');
    }
    const [route, tenantKey] = await Promise.all([
      this.databaseRoutes(shard),
      this.tenantKey(operation),
    ]);
    const sourceDb = sourceDatabaseId(route);
    const inventory = this.loadInventory(shard);
    if (await this.applyNextOutboxBatch(operation, shard, route, inventory, tenantKey)) return;
    const status = await this.outboxStatus(operation, shard, sourceDb);
    if (status.pendingCount !== 0 || status.maxSequence !== shard.last_applied_source_sequence) {
      await this.synchronizeAppliedSequence(operation, shard, status);
      return;
    }
    const cursor = this.newVerificationCursor('preliminary', status.maxSequence);
    await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET cursor_json = ?, updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND state = 'copying' AND inventory_verified_at IS NOT NULL
            AND cursor_json = ?`
      )
      .bind(
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          substate: 'verifying',
          lastObservedSourceSequence: status.maxSequence,
          tableCursor: cursor as unknown as Record<string, unknown>,
        }),
        this.now(),
        operation.operation_id,
        shard.source_shard_id,
        shard.cursor_json
      )
      .run();
  }

  private newVerificationCursor(
    phase: VerificationCursor['phase'],
    baselineSequence: number
  ): VerificationCursor {
    return {
      phase,
      tableIndex: 0,
      cursor: null,
      rowCount: 0,
      checksum: EMPTY_CHECKSUM,
      baselineSequence,
    };
  }

  private verificationCursor(
    shard: MigrationShardRow,
    expectedPhase: VerificationCursor['phase']
  ): VerificationCursor {
    const parsed = tableCursorObject(shard, 'control_tenant_placement_verification_cursor_invalid');
    if (
      parsed.phase !== expectedPhase ||
      !Number.isSafeInteger(parsed.tableIndex) ||
      Number(parsed.tableIndex) < 0 ||
      (parsed.cursor !== null &&
        (!parsed.cursor || typeof parsed.cursor !== 'object' || Array.isArray(parsed.cursor))) ||
      !Number.isSafeInteger(parsed.rowCount) ||
      Number(parsed.rowCount) < 0 ||
      typeof parsed.checksum !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(parsed.checksum) ||
      !Number.isSafeInteger(parsed.baselineSequence) ||
      Number(parsed.baselineSequence) < 0
    ) {
      throw new Error('control_tenant_placement_verification_cursor_invalid');
    }
    return parsed as unknown as VerificationCursor;
  }

  private async outboxStatus(
    operation: ActiveOperationRow,
    shard: MigrationShardRow,
    sourceDb: string
  ): Promise<OutboxStatus> {
    if (!shard.capture_fencing_token) {
      throw new Error('control_tenant_placement_capture_fence_missing');
    }
    const status = await this.d1.queryD1(
      sourceDb,
      `SELECT COALESCE(MAX(sequence_number), 0) AS max_sequence,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0)
                AS pending_count
         FROM core_event_outbox
        WHERE outbox_kind = 'tenant_placement_migration'
          AND operation_id = ? AND tenant_id = ? AND fencing_token = ?`,
      [operation.operation_id, operation.tenant_id, shard.capture_fencing_token]
    );
    const row = status[0]?.results?.[0] as
      | { max_sequence?: unknown; pending_count?: unknown }
      | undefined;
    const maxSequence = row?.max_sequence;
    const pendingCount = row?.pending_count;
    if (
      status.length !== 1 ||
      status[0]?.success !== true ||
      typeof maxSequence !== 'number' ||
      !Number.isSafeInteger(maxSequence) ||
      typeof pendingCount !== 'number' ||
      !Number.isSafeInteger(pendingCount)
    ) {
      throw new Error('control_tenant_placement_outbox_status_invalid');
    }
    return {
      maxSequence,
      pendingCount,
    };
  }

  private async synchronizeAppliedSequence(
    operation: ActiveOperationRow,
    shard: MigrationShardRow,
    status: OutboxStatus
  ): Promise<void> {
    if (status.pendingCount !== 0 || status.maxSequence <= shard.last_applied_source_sequence) {
      return;
    }
    await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET cursor_json = ?, updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND cursor_json = ?`
      )
      .bind(
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          lastObservedSourceSequence: status.maxSequence,
          lastAppliedSourceSequence: status.maxSequence,
        }),
        this.now(),
        operation.operation_id,
        shard.source_shard_id,
        shard.cursor_json
      )
      .run();
  }

  private async applyNextOutboxBatch(
    operation: ActiveOperationRow,
    shard: MigrationShardRow,
    route: DatabaseRouteRow,
    inventory: readonly TenantMigrationTableInventory[],
    tenantKey: string
  ): Promise<boolean> {
    if (!shard.capture_fencing_token) {
      throw new Error('control_tenant_placement_capture_fence_missing');
    }
    const sourceDb = sourceDatabaseId(route);
    const records = await readTenantMigrationOutboxBatch({
      executor: this.d1,
      sourceDatabaseId: sourceDb,
      operationId: operation.operation_id,
      tenantId: operation.tenant_id,
      fencingToken: shard.capture_fencing_token,
      afterSequence: Number(shard.last_applied_source_sequence),
    });
    if (records.length === 0) return false;
    const applied = await applyTenantMigrationOutboxBatch({
      executor: this.d1,
      sourceDatabaseId: sourceDb,
      targetDatabaseId: targetDatabaseId(route),
      operationId: operation.operation_id,
      tenantId: operation.tenant_id,
      tenantKey,
      fencingToken: shard.capture_fencing_token,
      inventory,
      records,
      now: this.now(),
    });
    await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET cursor_json = ?, updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND cursor_json = ?`
      )
      .bind(
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          lastObservedSourceSequence: applied.lastAppliedSequence,
          lastAppliedSourceSequence: applied.lastAppliedSequence,
        }),
        this.now(),
        operation.operation_id,
        shard.source_shard_id,
        shard.cursor_json
      )
      .run();
    return true;
  }

  private async reconcileVerification(
    operation: ActiveOperationRow,
    phase: VerificationCursor['phase']
  ): Promise<void> {
    const shard = await this.shard(operation, 'verifying');
    if (!shard) {
      if (phase !== 'preliminary') {
        throw new Error('control_tenant_placement_final_verification_incomplete');
      }
      const allShards = await this.listShards(operation);
      if (allShards.length === 0 || allShards.some((item) => item.logical_state !== 'verified')) {
        throw new Error('control_tenant_placement_write_fence_transition_failed');
      }
      const now = this.now();
      const reset = this.newVerificationCursor('final', 0);
      const nextCheckpoint: PlacementMigrationCheckpoint = {
        ...operation.checkpoint,
        phase: 'write_fencing',
        writeFenceState: 'requested',
        writeFenceStartedAt: operation.checkpoint.writeFenceStartedAt ?? now,
      };
      const results = await this.database.batch([
        primary(this.database)
          .prepare(
            `UPDATE control_tenant_placement_migrations
                SET state = 'verifying',
                    authoritative_checkpoint_json = ?,
                    updated_at = ?
              WHERE operation_id = ? AND environment_id = ? AND state = 'verifying'
                AND authoritative_checkpoint_json = ?
                AND EXISTS (
                  SELECT 1 FROM control_operations op
                   WHERE op.operation_id = control_tenant_placement_migrations.operation_id
                     AND op.environment_id = control_tenant_placement_migrations.environment_id
                     AND op.lock_owner = ? AND op.fencing_token = ?
                )
                AND NOT EXISTS (
                  SELECT 1 FROM control_tenant_placement_migration_shards shard
                   WHERE shard.operation_id = control_tenant_placement_migrations.operation_id
                     AND shard.state <> 'verified'
                )`
          )
          .bind(
            JSON.stringify(nextCheckpoint),
            now,
            operation.operation_id,
            operation.environment_id,
            operation.authoritative_checkpoint_json,
            operation.lock_owner,
            operation.fencing_token
          ),
        ...allShards.map((verifiedShard) =>
          primary(this.database)
            .prepare(
              `UPDATE control_tenant_placement_migration_shards
                  SET state = 'copying',
                      cursor_json = ?,
                      source_row_count = 0,
                      copied_row_count = 0,
                      verification_digest = NULL,
                      verified_at = NULL,
                      updated_at = ?
                WHERE operation_id = ? AND source_shard_id = ? AND state = 'verified'`
            )
            .bind(
              serializePlacementShardCursorEnvelope(verifiedShard.cursor_envelope, {
                substate: 'verifying',
                tableCursor: reset as unknown as Record<string, unknown>,
                rowCountsRecorded: false,
              }),
              now,
              operation.operation_id,
              verifiedShard.source_shard_id
            )
        ),
      ]);
      if (
        results.some((result) => result.success !== true) ||
        Number(results[0]?.meta?.changes ?? 0) !== 1 ||
        results.slice(1).some((result) => Number(result.meta?.changes ?? 0) !== 1)
      ) {
        throw new Error('control_tenant_placement_write_fence_transition_failed');
      }
      return;
    }

    const [route, tenantKey] = await Promise.all([
      this.databaseRoutes(shard),
      this.tenantKey(operation),
    ]);
    const sourceDb = sourceDatabaseId(route);
    const storedInventory = this.loadInventory(shard);
    const inventory = orderTenantMigrationTables(storedInventory);
    const current = this.verificationCursor(shard, phase);
    const statusBefore = await this.outboxStatus(operation, shard, sourceDb);
    if (
      statusBefore.pendingCount !== 0 ||
      statusBefore.maxSequence !== current.baselineSequence ||
      statusBefore.maxSequence !== shard.last_applied_source_sequence
    ) {
      if (await this.applyNextOutboxBatch(operation, shard, route, inventory, tenantKey)) return;
      const status = await this.outboxStatus(operation, shard, sourceDb);
      if (status.pendingCount !== 0 || status.maxSequence !== shard.last_applied_source_sequence) {
        await this.synchronizeAppliedSequence(operation, shard, status);
        return;
      }
      await primary(this.database)
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET cursor_json = ?, updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'copying' AND cursor_json = ?`
        )
        .bind(
          serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
            substate: 'verifying',
            tableCursor: this.newVerificationCursor(phase, status.maxSequence) as unknown as Record<
              string,
              unknown
            >,
          }),
          this.now(),
          operation.operation_id,
          shard.source_shard_id,
          shard.cursor_json
        )
        .run();
      return;
    }
    if (current.tableIndex >= inventory.length) {
      const finalStatus = await this.outboxStatus(operation, shard, sourceDb);
      if (finalStatus.pendingCount !== 0 || finalStatus.maxSequence !== current.baselineSequence) {
        await primary(this.database)
          .prepare(
            `UPDATE control_tenant_placement_migration_shards
                SET cursor_json = ?, updated_at = ?
              WHERE operation_id = ? AND source_shard_id = ?
                AND state = 'copying' AND cursor_json = ?`
          )
          .bind(
            serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
              substate: 'verifying',
              tableCursor: this.newVerificationCursor(
                phase,
                finalStatus.maxSequence
              ) as unknown as Record<string, unknown>,
            }),
            this.now(),
            operation.operation_id,
            shard.source_shard_id,
            shard.cursor_json
          )
          .run();
        return;
      }
      const nextSubstate: LogicalPlacementMigrationShardState =
        phase === 'final' ? 'write_fenced' : 'verified';
      const now = this.now();
      await primary(this.database)
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET state = ?,
                  cursor_json = ?,
                  source_row_count = ?,
                  copied_row_count = ?,
                  verification_digest = ?,
                  verified_at = ?,
                  updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'copying' AND inventory_verified_at IS NOT NULL
              AND cursor_json = ?`
        )
        .bind(
          physicalPlacementShardState(nextSubstate),
          serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
            substate: nextSubstate,
            writeFencedAt:
              nextSubstate === 'write_fenced' ? now : (shard.cursor_envelope.writeFencedAt ?? null),
            rowCountsRecorded: true,
          }),
          current.rowCount,
          current.rowCount,
          current.checksum,
          now,
          now,
          operation.operation_id,
          shard.source_shard_id,
          shard.cursor_json
        )
        .run();
      return;
    }
    const table = inventory[current.tableIndex];
    const [sourcePage, targetPage] = await Promise.all([
      readTenantMigrationBackfillPage({
        executor: this.d1,
        sourceDatabaseId: sourceDb,
        table,
        tenantId: operation.tenant_id,
        tenantKey,
        cursor: current.cursor,
      }),
      readTenantMigrationBackfillPage({
        executor: this.d1,
        sourceDatabaseId: targetDatabaseId(route),
        table,
        tenantId: operation.tenant_id,
        tenantKey,
        cursor: current.cursor,
      }),
    ]);
    if (
      sourcePage.done !== targetPage.done ||
      !rowsEqual(sourcePage.nextCursor, targetPage.nextCursor) ||
      !rowsEqual(sourcePage.rows, targetPage.rows)
    ) {
      const mismatchStatus = await this.outboxStatus(operation, shard, sourceDb);
      if (
        mismatchStatus.pendingCount !== 0 ||
        mismatchStatus.maxSequence !== current.baselineSequence
      ) {
        await this.synchronizeAppliedSequence(operation, shard, mismatchStatus);
        return;
      }
      throw new Error('control_tenant_placement_verification_mismatch');
    }
    const checksum = await sha256({ previous: current.checksum, rows: sourcePage.rows });
    const next: VerificationCursor = sourcePage.done
      ? {
          ...current,
          tableIndex: current.tableIndex + 1,
          cursor: null,
          rowCount: current.rowCount + sourcePage.rows.length,
          checksum,
        }
      : {
          ...current,
          cursor: sourcePage.nextCursor,
          rowCount: current.rowCount + sourcePage.rows.length,
          checksum,
        };
    await primary(this.database)
      .prepare(
        `UPDATE control_tenant_placement_migration_shards
            SET cursor_json = ?, updated_at = ?
          WHERE operation_id = ? AND source_shard_id = ?
            AND state = 'copying' AND cursor_json = ?`
      )
      .bind(
        serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
          substate: 'verifying',
          tableCursor: next as unknown as Record<string, unknown>,
        }),
        this.now(),
        operation.operation_id,
        shard.source_shard_id,
        shard.cursor_json
      )
      .run();
  }

  private async reconcileWriteFence(operation: ActiveOperationRow): Promise<void> {
    const shard = await this.shard(operation, 'verifying');
    if (!shard) {
      const allShards = await this.listShards(operation);
      const roles = new Set(allShards.map((item) => item.data_role));
      if (
        !operation.checkpoint.inventoryDigest ||
        !operation.checkpoint.inventoryVerifiedAt ||
        !operation.checkpoint.writeFenceStartedAt ||
        !roles.has('tenant_core/default') ||
        !roles.has('tenant_core/users') ||
        !roles.has('tenant_pii') ||
        allShards.some(
          (item) =>
            item.logical_state !== 'write_fenced' ||
            item.inventory_verified_at === null ||
            item.last_applied_source_sequence !== item.last_observed_source_sequence
        )
      ) {
        throw new Error('control_tenant_placement_migration_cutover_not_ready');
      }
      await this.transition(
        operation,
        'write_fencing',
        'cutover_ready',
        { writeFenceState: 'active' },
        `AND NOT EXISTS (
           SELECT 1 FROM control_tenant_placement_migration_shards s
            WHERE s.operation_id = control_tenant_placement_migrations.operation_id
              AND (s.state <> 'verified' OR s.inventory_verified_at IS NULL)
         )`
      );
      return;
    }
    if (!shard.capture_fencing_token) {
      throw new Error('control_tenant_placement_capture_fence_missing');
    }
    const [route, tenantKey] = await Promise.all([
      this.databaseRoutes(shard),
      this.tenantKey(operation),
    ]);
    const sourceDb = sourceDatabaseId(route);
    const inventory = this.loadInventory(shard);
    const captureResult = await this.d1.queryD1(
      sourceDb,
      `UPDATE core_coordination_state
          SET status = 'write_fenced', updated_at = ?
        WHERE scope_id = ? AND namespace = 'tenant_placement_capture'
          AND state_key = ? AND correlation_id = ?
          AND fencing_token = ? AND status IN ('capturing', 'write_fenced')`,
      [
        this.now(),
        operation.tenant_id,
        operation.operation_id,
        shard.source_shard_id,
        shard.capture_fencing_token,
      ]
    );
    if (captureResult.length !== 1 || captureResult[0]?.success !== true) {
      throw new Error('control_tenant_placement_write_fence_failed');
    }
    const capture = await this.d1.queryD1(
      sourceDb,
      `SELECT status AS capture_state, fencing_token
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = 'tenant_placement_capture'
          AND state_key = ? AND correlation_id = ?`,
      [operation.tenant_id, operation.operation_id, shard.source_shard_id]
    );
    const captureRow = capture[0]?.results?.[0] as Record<string, unknown> | undefined;
    if (
      capture.length !== 1 ||
      capture[0]?.success !== true ||
      captureRow?.capture_state !== 'write_fenced' ||
      captureRow.fencing_token !== shard.capture_fencing_token
    ) {
      throw new Error('control_tenant_placement_write_fence_verification_failed');
    }
    if (await this.applyNextOutboxBatch(operation, shard, route, inventory, tenantKey)) {
      return;
    }
    const status = await this.outboxStatus(operation, shard, sourceDb);
    if (status.pendingCount !== 0 || status.maxSequence !== shard.last_applied_source_sequence) {
      await this.synchronizeAppliedSequence(operation, shard, status);
      return;
    }
    const cursor = this.verificationCursor(shard, 'final');
    if (cursor.baselineSequence !== status.maxSequence) {
      await primary(this.database)
        .prepare(
          `UPDATE control_tenant_placement_migration_shards
              SET cursor_json = ?, updated_at = ?
            WHERE operation_id = ? AND source_shard_id = ?
              AND state = 'copying' AND cursor_json = ?`
        )
        .bind(
          serializePlacementShardCursorEnvelope(shard.cursor_envelope, {
            substate: 'verifying',
            tableCursor: this.newVerificationCursor(
              'final',
              status.maxSequence
            ) as unknown as Record<string, unknown>,
          }),
          this.now(),
          operation.operation_id,
          shard.source_shard_id,
          shard.cursor_json
        )
        .run();
      return;
    }
    await this.reconcileVerification(operation, 'final');
  }
}
