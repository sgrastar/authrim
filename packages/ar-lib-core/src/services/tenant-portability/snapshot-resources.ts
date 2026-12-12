import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupLease } from './operation-store';
import type { TenantBackupStepContext } from './operation-executor';
import {
  cleanupSqliteBackupSnapshotPage,
  tombstoneSqliteBackupSnapshot,
} from './sqlite-snapshot-cleanup';

type Database = Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
interface SnapshotResource {
  resource_id: string;
  snapshot_id: string;
  cleaned: number;
}

function snapResRowId(operationId: string, resourceId: string): string {
  return `snap_res:${operationId}:${resourceId}`;
}

/** Durable write-ahead ownership, retained after cancellation for retry and audit. */
export class TenantBackupSnapshotResources {
  constructor(
    private readonly database: Database,
    private readonly now: () => number
  ) {}

  private params(lease: Readonly<TenantBackupLease>): unknown[] {
    const timestamp = this.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('backup_resource_clock');
    return [
      lease.tenantId,
      lease.operationId,
      lease.owner,
      lease.fencingToken,
      timestamp,
      timestamp,
    ];
  }

  private async assertCancellation(lease: Readonly<TenantBackupLease>): Promise<void> {
    const live = await this.database.queryOne(
      `SELECT id FROM tenant_backup_operations WHERE tenant_id=? AND id=? AND lease_owner=?
      AND fencing_token=? AND lease_expires_at>? AND updated_at<=? AND state='cancelling'`,
      this.params(lease)
    );
    if (!live) throw new Error('backup_resource_fenced');
  }

  private async assertRunning(lease: Readonly<TenantBackupLease>): Promise<void> {
    const live = await this.database.queryOne(
      `SELECT id FROM tenant_backup_operations WHERE tenant_id=? AND id=? AND lease_owner=?
      AND fencing_token=? AND lease_expires_at>? AND updated_at<=? AND state='running'`,
      this.params(lease)
    );
    if (!live) throw new Error('backup_resource_fenced');
  }

  async assertCaptureOwner(
    lease: Readonly<TenantBackupLease>,
    resourceId: string,
    snapshotId: string
  ): Promise<void> {
    const live = await this.database.queryOne(
      `SELECT r.record_key AS snapshot_id FROM tenant_backup_operation_datasets r
      JOIN tenant_backup_operations o ON o.id=r.operation_id AND o.tenant_id=r.tenant_id
      WHERE r.entry_kind='snapshot_resource' AND r.dataset_id=? AND r.record_key=? AND r.ordinal=0
        AND o.tenant_id=? AND o.id=? AND o.lease_owner=? AND o.fencing_token=?
        AND o.lease_expires_at>? AND o.updated_at<=? AND o.state='running'`,
      [resourceId, snapshotId, ...this.params(lease)]
    );
    if (!live) throw new Error('backup_resource_fenced');
  }

  async assertCaptureOwners(
    lease: Readonly<TenantBackupLease>,
    owners: readonly { resourceId: string; snapshotId: string }[]
  ): Promise<void> {
    if (owners.length === 0) return;
    if (new Set(owners.map(({ resourceId }) => resourceId)).size !== owners.length)
      throw new Error('backup_resource_identity');
    const CHUNK = 32;
    for (let start = 0; start < owners.length; start += CHUNK) {
      const slice = owners.slice(start, start + CHUNK);
      const predicates = slice.map(() => '(r.dataset_id=? AND r.record_key=?)').join(' OR ');
      const pairParams = slice.flatMap(({ resourceId, snapshotId }) => [resourceId, snapshotId]);
      const live = await this.database.queryOne<{ owned: number | string }>(
        `SELECT count(DISTINCT r.dataset_id) AS owned FROM tenant_backup_operation_datasets r
        JOIN tenant_backup_operations o ON o.id=r.operation_id AND o.tenant_id=r.tenant_id
        WHERE r.entry_kind='snapshot_resource' AND r.ordinal=0
          AND (${predicates})
          AND o.tenant_id=? AND o.id=? AND o.lease_owner=? AND o.fencing_token=?
          AND o.lease_expires_at>? AND o.updated_at<=? AND o.state='running'`,
        [...pairParams, ...this.params(lease)]
      );
      if (Number(live?.owned) !== slice.length) throw new Error('backup_resource_fenced');
    }
  }

  /** Resolve the immutable snapshot identity recorded before the source write began. */
  async loadCapture(
    lease: Readonly<TenantBackupLease>,
    resourceId: string
  ): Promise<{ resourceId: string; snapshotId: string }> {
    if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(resourceId)) throw new Error('backup_resource_identity');
    const row = await this.database.queryOne<SnapshotResource>(
      `SELECT r.dataset_id AS resource_id,r.record_key AS snapshot_id,r.ordinal AS cleaned
      FROM tenant_backup_operation_datasets r
      JOIN tenant_backup_operations o ON o.id=r.operation_id AND o.tenant_id=r.tenant_id
      WHERE r.entry_kind='snapshot_resource' AND r.dataset_id=? AND r.ordinal=0
        AND o.tenant_id=? AND o.id=? AND o.lease_owner=?
        AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=? AND o.state='running'`,
      [resourceId, ...this.params(lease)]
    );
    if (!row) throw new Error('backup_resource_fenced');
    return { resourceId: row.resource_id, snapshotId: row.snapshot_id };
  }

  /** Resource ID is the authenticated physical DB ID, never a request-supplied binding name. */
  async reserve(
    lease: Readonly<TenantBackupLease>,
    resourceId: string,
    snapshotId: string
  ): Promise<void> {
    if (![resourceId, snapshotId].every((value) => /^[A-Za-z0-9_.:-]{1,256}$/.test(value)))
      throw new Error('backup_resource_identity');
    const p = this.params(lease);
    const timestamp = p[4] as number;
    const row = await this.database.queryOne<SnapshotResource>(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,dataset_id,record_key,ordinal,created_at)
      SELECT ?,tenant_id,id,'snapshot_resource',?,?,0,?
      FROM tenant_backup_operations
      WHERE tenant_id=? AND id=? AND lease_owner=? AND fencing_token=?
        AND lease_expires_at>? AND updated_at<=? AND state='running'
      ON CONFLICT(id) DO UPDATE SET ordinal=tenant_backup_operation_datasets.ordinal
      WHERE tenant_backup_operation_datasets.record_key=excluded.record_key
        AND tenant_backup_operation_datasets.ordinal=0
      RETURNING dataset_id AS resource_id,record_key AS snapshot_id,ordinal AS cleaned`,
      [snapResRowId(lease.operationId, resourceId), resourceId, snapshotId, timestamp, ...p]
    );
    if (!row) throw new Error('backup_resource_reservation_conflict');
  }

  async cleanupCancellationPage(
    context: TenantBackupStepContext,
    resolve: (
      resourceId: string,
      signal: AbortSignal
    ) => Promise<{ resourceId: string; database: Database }>
  ): Promise<{ done: boolean }> {
    const { lease, signal } = context;
    signal.throwIfAborted();
    await this.assertCancellation(lease);
    const row = await this.database.queryOne<SnapshotResource>(
      `SELECT dataset_id AS resource_id,record_key AS snapshot_id,ordinal AS cleaned
      FROM tenant_backup_operation_datasets
      WHERE entry_kind='snapshot_resource' AND tenant_id=? AND operation_id=? AND ordinal=0
      ORDER BY dataset_id LIMIT 1`,
      [lease.tenantId, lease.operationId]
    );
    if (!row) {
      await this.assertCancellation(lease);
      return { done: true };
    }
    const source = await resolve(row.resource_id, signal);
    signal.throwIfAborted();
    if (source.resourceId !== row.resource_id)
      throw new Error('backup_resource_destination_changed');
    await this.assertCancellation(lease);
    await tombstoneSqliteBackupSnapshot(source.database, row.snapshot_id, lease.tenantId);
    signal.throwIfAborted();
    await this.assertCancellation(lease);
    const result = await cleanupSqliteBackupSnapshotPage(
      source.database,
      row.snapshot_id,
      lease.tenantId,
      true
    );
    signal.throwIfAborted();
    await this.assertCancellation(lease);
    if (!result.complete) return { done: false };
    const marked = await this.database.queryOne(
      `UPDATE tenant_backup_operation_datasets SET ordinal=1
      WHERE entry_kind='snapshot_resource' AND dataset_id=? AND record_key=?
        AND tenant_id=? AND operation_id=?
        AND EXISTS (
          SELECT 1 FROM tenant_backup_operations o
          WHERE o.tenant_id=? AND o.id=? AND o.lease_owner=? AND o.fencing_token=?
            AND o.lease_expires_at>? AND o.updated_at<=? AND o.state='cancelling'
        ) RETURNING dataset_id AS resource_id`,
      [row.resource_id, row.snapshot_id, lease.tenantId, lease.operationId, ...this.params(lease)]
    );
    if (!marked) throw new Error('backup_resource_fenced');
    return { done: false };
  }

  /** Release one SQL snapshot page after artifact verification and before publication. */
  async cleanupPublishedPage(
    context: TenantBackupStepContext,
    resolve: (
      resourceId: string,
      signal: AbortSignal
    ) => Promise<{ resourceId: string; database: Database }>
  ): Promise<{ done: boolean }> {
    const { lease, signal } = context;
    signal.throwIfAborted();
    await this.assertRunning(lease);
    const row = await this.database.queryOne<SnapshotResource>(
      `SELECT dataset_id AS resource_id,record_key AS snapshot_id,ordinal AS cleaned
      FROM tenant_backup_operation_datasets
      WHERE entry_kind='snapshot_resource' AND tenant_id=? AND operation_id=? AND ordinal=0
      ORDER BY dataset_id LIMIT 1`,
      [lease.tenantId, lease.operationId]
    );
    if (!row) {
      await this.assertRunning(lease);
      return { done: true };
    }
    const source = await resolve(row.resource_id, signal);
    signal.throwIfAborted();
    if (source.resourceId !== row.resource_id)
      throw new Error('backup_resource_destination_changed');
    await this.assertRunning(lease);
    await tombstoneSqliteBackupSnapshot(source.database, row.snapshot_id, lease.tenantId);
    signal.throwIfAborted();
    await this.assertRunning(lease);
    const result = await cleanupSqliteBackupSnapshotPage(
      source.database,
      row.snapshot_id,
      lease.tenantId,
      true
    );
    signal.throwIfAborted();
    await this.assertRunning(lease);
    if (!result.complete) return { done: false };
    const marked = await this.database.queryOne(
      `UPDATE tenant_backup_operation_datasets SET ordinal=1
      WHERE entry_kind='snapshot_resource' AND dataset_id=? AND record_key=?
        AND tenant_id=? AND operation_id=?
        AND EXISTS (
          SELECT 1 FROM tenant_backup_operations o
          WHERE o.tenant_id=? AND o.id=? AND o.lease_owner=? AND o.fencing_token=?
            AND o.lease_expires_at>? AND o.updated_at<=? AND o.state='running'
        ) RETURNING dataset_id AS resource_id`,
      [row.resource_id, row.snapshot_id, lease.tenantId, lease.operationId, ...this.params(lease)]
    );
    if (!marked) throw new Error('backup_resource_fenced');
    return { done: false };
  }

  /** Publication guard: every recorded SQL snapshot must have completed durable cleanup. */
  async assertReleased(lease: Readonly<TenantBackupLease>): Promise<void> {
    const timestamp = this.now();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('backup_resource_clock');
    const state = await this.database.queryOne<{ active: number; dirty: number; total: number }>(
      `SELECT
        EXISTS (SELECT 1 FROM tenant_backup_operations WHERE tenant_id=? AND id=? AND lease_owner=?
          AND fencing_token=? AND lease_expires_at>? AND updated_at<=? AND state='running') AS active,
        EXISTS (SELECT 1 FROM tenant_backup_operation_datasets
          WHERE entry_kind='snapshot_resource' AND tenant_id=? AND operation_id=? AND ordinal=0) AS dirty,
        (SELECT count(*) FROM tenant_backup_operation_datasets
          WHERE entry_kind='snapshot_resource' AND tenant_id=? AND operation_id=?) AS total`,
      [
        lease.tenantId,
        lease.operationId,
        lease.owner,
        lease.fencingToken,
        timestamp,
        timestamp,
        lease.tenantId,
        lease.operationId,
        lease.tenantId,
        lease.operationId,
      ]
    );
    if (!state?.active || state.dirty || Number(state.total) < 1)
      throw new Error('backup_resource_not_released');
  }
}
