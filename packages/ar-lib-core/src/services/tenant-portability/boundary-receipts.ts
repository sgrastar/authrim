import { sqliteBoundaryClockParameter } from './sqlite-boundary-clock';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  SELECT_MUTATION_BOUNDARY_COLUMNS_SQL,
  type TenantMutationBoundary,
} from './mutation-admission';

export interface BackupBoundaryIdentity {
  environmentId: string;
  tenantId: string;
  boundaryId: string;
  operationId: string;
  inventoryDigest: string;
}
export interface BackupBoundaryParticipant {
  resourceId: string;
  snapshotId: string;
}

function sortParticipants(
  participants: readonly BackupBoundaryParticipant[]
): BackupBoundaryParticipant[] {
  return participants
    .map(({ resourceId, snapshotId }) => ({ resourceId, snapshotId }))
    .sort((a, b) => (a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0));
}

/** Trusted coordinator only: the sealed inventory, not a public request, supplies participants. */
export class TenantBackupBoundaryReceipts {
  constructor(
    private readonly database: Pick<DatabaseAdapter, 'queryOne'>,
    private readonly databaseClock = false
  ) {}

  private identity(input: BackupBoundaryIdentity, now: number): string[] {
    const ids = [input.boundaryId, input.environmentId, input.tenantId, input.operationId];
    if (
      ids.some((id) => !/^[A-Za-z0-9_.:-]{1,256}$/.test(id)) ||
      !/^[a-f0-9]{64}$/.test(input.inventoryDigest) ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      throw new Error('backup_boundary_receipt_input');
    return [...ids, input.inventoryDigest];
  }

  private serializeParticipants(participants: readonly BackupBoundaryParticipant[]): string {
    if (
      participants.length < 1 ||
      participants.length > 64 ||
      new Set(participants.map((item) => item.resourceId)).size !== participants.length ||
      participants.some((item) =>
        [item.resourceId, item.snapshotId].some((id) => !/^[A-Za-z0-9_.:-]{1,256}$/.test(id))
      )
    )
      throw new Error('backup_boundary_participants_invalid');
    return JSON.stringify(sortParticipants(participants));
  }

  async assertHeld(input: BackupBoundaryIdentity, now: number): Promise<void> {
    const identity = this.identity(input, now);
    const held = await this.database.queryOne(
      `SELECT boundary_id AS id
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state = 'held'
          AND created_at <= ?
          AND deadline_at > ${sqliteBoundaryClockParameter(this.databaseClock)}`,
      [...identity, now, now]
    );
    if (!held) throw new Error('backup_boundary_not_held');
  }

  /** Failure cleanup is restricted to the same pinned attempt, including operation and inventory. */
  async abort(input: BackupBoundaryIdentity, now: number): Promise<void> {
    const identity = this.identity(input, now);
    await this.database.queryOne(
      `UPDATE control_backup_boundaries
          SET state = 'aborted', updated_at = ?
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state IN ('draining', 'held')
          AND created_at <= ?
       RETURNING boundary_id AS id`,
      [now, ...identity, now]
    );
  }

  /** Read-only response recovery; never restart snapshots after a successful release. */
  async readReleased(
    input: BackupBoundaryIdentity,
    participants: readonly BackupBoundaryParticipant[],
    now: number
  ): Promise<TenantMutationBoundary | null> {
    const identity = this.identity(input, now);
    const serialized = this.serializeParticipants(participants);
    return this.database.queryOne<TenantMutationBoundary>(
      `SELECT ${SELECT_MUTATION_BOUNDARY_COLUMNS_SQL}
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state = 'released'
          AND released_at <= ${sqliteBoundaryClockParameter(this.databaseClock)}
          AND participants_json = ?`,
      [...identity, now, serialized]
    );
  }

  /** Freeze the complete required list before holding the gate. Exact replay is harmless. */
  async plan(
    input: BackupBoundaryIdentity,
    participants: readonly BackupBoundaryParticipant[],
    now: number
  ): Promise<boolean> {
    const identity = this.identity(input, now);
    const serialized = this.serializeParticipants(participants);
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    await this.database.queryOne(
      `UPDATE control_backup_boundaries
          SET participants_json = ?,
              participant_count = ?,
              updated_at = ?
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state = 'draining'
          AND created_at <= ?
          AND deadline_at > ${clock}
          AND participants_json IS NULL
       RETURNING boundary_id`,
      [serialized, participants.length, now, ...identity, now, now]
    );
    return !!(await this.database.queryOne(
      `SELECT boundary_id
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state IN ('draining', 'held')
          AND created_at <= ?
          AND deadline_at > ${clock}
          AND participants_json = ?`,
      [...identity, now, now, serialized]
    ));
  }

  /** Call only after verifying the exact participant snapshot is active under this boundary. */
  async acknowledge(
    input: BackupBoundaryIdentity,
    participant: BackupBoundaryParticipant,
    now: number
  ): Promise<boolean> {
    const identity = this.identity(input, now);
    if (
      [participant.resourceId, participant.snapshotId].some(
        (id) => !/^[A-Za-z0-9_.:-]{1,256}$/.test(id)
      )
    )
      throw new Error('backup_boundary_participant_invalid');
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const current = await this.database.queryOne<{
        participants_json: string | null;
        receipts_json: string;
      }>(
        `SELECT participants_json, receipts_json
           FROM control_backup_boundaries
          WHERE boundary_id = ?
            AND boundary_kind = 'mutation_boundary'
            AND environment_id = ?
            AND tenant_id = ?
            AND operation_id = ?
            AND inventory_digest = ?
            AND state = 'held'
            AND created_at <= ?
            AND deadline_at > ${clock}`,
        [...identity, now, now]
      );
      if (!current || !current.participants_json) return false;
      const planned = JSON.parse(current.participants_json) as BackupBoundaryParticipant[];
      if (
        !planned.some(
          (item) =>
            item.resourceId === participant.resourceId && item.snapshotId === participant.snapshotId
        )
      ) {
        return false;
      }
      const existing = JSON.parse(current.receipts_json) as BackupBoundaryParticipant[];
      if (
        existing.some(
          (item) =>
            item.resourceId === participant.resourceId && item.snapshotId === participant.snapshotId
        )
      ) {
        return true;
      }
      if (existing.some((item) => item.resourceId === participant.resourceId)) {
        return false;
      }
      const nextReceipts = sortParticipants([
        ...existing,
        { resourceId: participant.resourceId, snapshotId: participant.snapshotId },
      ]);
      const nextJson = JSON.stringify(nextReceipts);
      const updated = await this.database.queryOne<{ boundary_id: string }>(
        `UPDATE control_backup_boundaries
            SET receipts_json = ?,
                receipt_count = ?,
                last_acknowledged_at = CASE
                  WHEN last_acknowledged_at IS NULL OR last_acknowledged_at < ${clock} THEN ${clock}
                  ELSE last_acknowledged_at
                END,
                updated_at = ?
          WHERE boundary_id = ?
            AND boundary_kind = 'mutation_boundary'
            AND environment_id = ?
            AND tenant_id = ?
            AND operation_id = ?
            AND inventory_digest = ?
            AND state = 'held'
            AND created_at <= ?
            AND deadline_at > ${clock}
            AND receipts_json = ?
         RETURNING boundary_id`,
        [nextJson, nextReceipts.length, now, now, now, ...identity, now, now, current.receipts_json]
      );
      if (updated) return true;
    }
    return false;
  }

  /** Receipt update for the complete planned participant set; replay is idempotent. */
  private acknowledgeAllStatement(
    identity: string[],
    serialized: string,
    participantCount: number,
    now: number
  ): { sql: string; params: unknown[] } {
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    return {
      sql: `UPDATE control_backup_boundaries
               SET receipts_json = ?,
                   receipt_count = ?,
                   last_acknowledged_at = CASE
                     WHEN last_acknowledged_at IS NULL OR last_acknowledged_at < ${clock} THEN ${clock}
                     ELSE last_acknowledged_at
                   END,
                   updated_at = ?
             WHERE boundary_id = ?
               AND boundary_kind = 'mutation_boundary'
               AND environment_id = ?
               AND tenant_id = ?
               AND operation_id = ?
               AND inventory_digest = ?
               AND state = 'held'
               AND created_at <= ?
               AND deadline_at > ${clock}
               AND participants_json = ?
               AND receipt_count < ?
            RETURNING boundary_id`,
      params: [
        serialized,
        participantCount,
        now,
        now,
        now,
        ...identity,
        now,
        now,
        serialized,
        participantCount,
      ],
    };
  }

  /**
   * Release update: held, before the deadline and with every planned receipt. A given
   * participant list must also equal the plan (the separate acknowledgeAll checks the same).
   */
  private releaseStatement(
    identity: string[],
    now: number,
    serialized?: string
  ): { sql: string; params: unknown[] } {
    const clock = sqliteBoundaryClockParameter(this.databaseClock);
    return {
      sql: `UPDATE control_backup_boundaries
               SET state = 'released',
                   released_at = ${clock},
                   updated_at = ?
             WHERE boundary_id = ?
               AND boundary_kind = 'mutation_boundary'
               AND environment_id = ?
               AND tenant_id = ?
               AND operation_id = ?
               AND inventory_digest = ?
               AND state = 'held'
               AND created_at <= ?
               AND deadline_at > ${clock}
               AND participants_json IS NOT NULL
               ${serialized === undefined ? '' : 'AND participants_json = ?'}
               AND participant_count = receipt_count
               AND (last_acknowledged_at IS NULL OR last_acknowledged_at <= ${clock})
            RETURNING boundary_id AS id`,
      params: [
        now,
        now,
        ...identity,
        now,
        now,
        ...(serialized === undefined ? [] : [serialized]),
        now,
      ],
    };
  }

  /** Released row; a given participant list must equal the plan (as readReleased requires). */
  private releasedStatement(
    identity: string[],
    now: number,
    serialized?: string
  ): { sql: string; params: unknown[] } {
    return {
      sql: `SELECT ${SELECT_MUTATION_BOUNDARY_COLUMNS_SQL}
              FROM control_backup_boundaries
             WHERE boundary_id = ?
               AND boundary_kind = 'mutation_boundary'
               AND environment_id = ?
               AND tenant_id = ?
               AND operation_id = ?
               AND inventory_digest = ?
               AND state = 'released'
               AND released_at <= ${sqliteBoundaryClockParameter(this.databaseClock)}
               ${serialized === undefined ? '' : 'AND participants_json = ?'}`,
      params: [...identity, now, ...(serialized === undefined ? [] : [serialized])],
    };
  }

  /** Persist the complete verified participant set in one database round trip. */
  async acknowledgeAll(
    input: BackupBoundaryIdentity,
    participants: readonly BackupBoundaryParticipant[],
    now: number
  ): Promise<boolean> {
    const identity = this.identity(input, now);
    const serialized = this.serializeParticipants(participants);
    const update = this.acknowledgeAllStatement(identity, serialized, participants.length, now);
    await this.database.queryOne(update.sql, update.params);
    return !!(await this.database.queryOne(
      `SELECT boundary_id
         FROM control_backup_boundaries
        WHERE boundary_id = ?
          AND boundary_kind = 'mutation_boundary'
          AND environment_id = ?
          AND tenant_id = ?
          AND operation_id = ?
          AND inventory_digest = ?
          AND state = 'held'
          AND created_at <= ?
          AND deadline_at > ${sqliteBoundaryClockParameter(this.databaseClock)}
          AND participants_json = ?
          AND participant_count = receipt_count`,
      [...identity, now, now, serialized]
    ));
  }

  /**
   * acknowledgeAll followed by release, as statements for ONE atomic batch: the receipt update,
   * the release update (which also requires the exact plan), then the read of the released row.
   */
  acknowledgeAllAndReleaseStatements(
    input: BackupBoundaryIdentity,
    participants: readonly BackupBoundaryParticipant[],
    now: number
  ): Array<{ sql: string; params: unknown[] }> {
    const identity = this.identity(input, now);
    const serialized = this.serializeParticipants(participants);
    return [
      this.acknowledgeAllStatement(identity, serialized, participants.length, now),
      this.releaseStatement(identity, now, serialized),
      this.releasedStatement(identity, now, serialized),
    ];
  }

  /** Atomically release only with all receipts; replay reads the original immutable release. */
  async release(
    input: BackupBoundaryIdentity,
    now: number
  ): Promise<TenantMutationBoundary | null> {
    const identity = this.identity(input, now);
    const update = this.releaseStatement(identity, now);
    await this.database.queryOne(update.sql, update.params);
    const released = this.releasedStatement(identity, now);
    return this.database.queryOne<TenantMutationBoundary>(released.sql, released.params);
  }
}
