import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type {
  ColdTransferMarker,
  ColdTransferScope,
  IcebergBatchCheckpoint,
  IcebergBatchJournal,
  IcebergBatchReceipt,
} from '@authrim/ar-lib-logging/iceberg';

const PRIMARY = { consistencyClass: 'primary_required' } as const;

/** A scope of the hot table with the tenant it belongs to (the readers filter by tenant id). */
export interface ColdTransferHotScope extends ColdTransferScope {
  tenantId: string;
}

/**
 * Tenant x dataset scopes the hot table has seen in any storage generation, in id order (resume
 * cursor of a day). A scope is read by tenant and dataset, whatever generation its rows carry.
 */
export async function listHotScopes(
  admin: DatabaseAdapter,
  hot: { tableUuid: string },
  afterId: string,
  limit: number
): Promise<ColdTransferHotScope[]> {
  // One scope per tenant x dataset, however many generations wrote it: the id is the pair itself,
  // so a generation added later never moves the cursor of a day in progress.
  const rows = await admin.query<{
    id: string;
    tenant_id: string;
    tenant_key: string;
    source_dataset: string;
  }>(
    `SELECT DISTINCT tenant_key||':'||source_dataset AS id,tenant_id,tenant_key,source_dataset
     FROM log_iceberg_retention_jobs
     WHERE table_uuid=? AND source_dataset!='system.snapshot_gc' AND tenant_key||':'||source_dataset>?
     ORDER BY tenant_key||':'||source_dataset LIMIT ?`,
    [hot.tableUuid, afterId, limit],
    PRIMARY
  );
  return rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    tenantKey: row.tenant_key,
    sourceDataset: row.source_dataset,
  }));
}

/** Day markers of one hot/cold table pair. */
export class ColdDayMarkers {
  constructor(
    private readonly admin: DatabaseAdapter,
    private readonly tables: { hotTableUuid: string; coldTableUuid: string },
    private readonly now: () => number = Date.now
  ) {}

  private key(dayStartMs: number): unknown[] {
    return [this.tables.hotTableUuid, this.tables.coldTableUuid, dayStartMs];
  }

  async begin(dayStartMs: number): Promise<ColdTransferMarker> {
    const at = this.now();
    await this.admin.execute(
      `INSERT INTO log_archive_cold_day_markers(hot_table_uuid,cold_table_uuid,day_start_ms,state,created_at,updated_at)
       VALUES(?,?,?,'copying',?,?) ON CONFLICT DO NOTHING`,
      [...this.key(dayStartMs), at, at]
    );
    const row = await this.admin.queryOne<{
      state: 'copying' | 'complete';
      rows_expected: number;
      cursor: string;
    }>(
      `SELECT state,rows_expected,cursor FROM log_archive_cold_day_markers
       WHERE hot_table_uuid=? AND cold_table_uuid=? AND day_start_ms=?`,
      this.key(dayStartMs),
      PRIMARY
    );
    if (!row) throw new Error('log_archive_cold_marker_missing');
    return { state: row.state, rowsExpected: row.rows_expected, cursor: row.cursor };
  }

  /** Never moves a complete day back, and never moves the cursor of another run backwards. */
  async progress(dayStartMs: number, cursor: string, rowsExpected: number): Promise<void> {
    await this.admin.execute(
      `UPDATE log_archive_cold_day_markers SET cursor=?,rows_expected=?,updated_at=?
       WHERE hot_table_uuid=? AND cold_table_uuid=? AND day_start_ms=? AND state='copying'`,
      [cursor, rowsExpected, this.now(), ...this.key(dayStartMs)]
    );
  }

  async complete(dayStartMs: number, rowsExpected: number): Promise<void> {
    const at = this.now();
    await this.admin.execute(
      `UPDATE log_archive_cold_day_markers SET state='complete',rows_expected=?,cursor='',completed_at=?,updated_at=?
       WHERE hot_table_uuid=? AND cold_table_uuid=? AND day_start_ms=?`,
      [rowsExpected, at, at, ...this.key(dayStartMs)]
    );
  }

  /** The oldest day that is not complete at or after `fromDayMs`, or the day after the last one. */
  async nextDay(fromDayMs: number): Promise<number> {
    const rows = await this.admin.query<{ day_start_ms: number; state: string }>(
      `SELECT day_start_ms,state FROM log_archive_cold_day_markers
       WHERE hot_table_uuid=? AND cold_table_uuid=? AND day_start_ms>=? ORDER BY day_start_ms`,
      [this.tables.hotTableUuid, this.tables.coldTableUuid, fromDayMs],
      PRIMARY
    );
    let day = fromDayMs;
    for (const row of rows) {
      if (row.day_start_ms !== day) break;
      if (row.state !== 'complete') return day;
      day += 86_400_000;
    }
    return day;
  }

  /** Counts for the platform view: complete days, the newest complete day. */
  async summary(): Promise<{
    completeDays: number;
    rows: number;
    newestCompleteDay: number | null;
  }> {
    const row = await this.admin.queryOne<{
      days: number;
      rows: number | null;
      newest: number | null;
    }>(
      `SELECT COUNT(*) AS days, SUM(rows_expected) AS rows, MAX(day_start_ms) AS newest
       FROM log_archive_cold_day_markers
       WHERE hot_table_uuid=? AND cold_table_uuid=? AND state='complete'`,
      [this.tables.hotTableUuid, this.tables.coldTableUuid],
      PRIMARY
    );
    return {
      completeDays: row?.days ?? 0,
      rows: row?.rows ?? 0,
      newestCompleteDay: row?.newest ?? null,
    };
  }
}

/** Cold writer journal on the admin D1; the run's lease is the fence. */
export class ColdBatchJournal implements IcebergBatchJournal {
  constructor(
    private readonly admin: DatabaseAdapter,
    private readonly coldTableUuid: string,
    private readonly assertLease: () => Promise<void>,
    private readonly now: () => number = Date.now
  ) {}

  async assertFence(): Promise<void> {
    await this.assertLease();
  }

  async loadOrCreate(candidate: IcebergBatchCheckpoint): Promise<IcebergBatchCheckpoint> {
    await this.assertLease();
    const day = /^day-(\d+)$/.exec(candidate.sourceDataset);
    const bucket = /^bucket-(\d+)$/.exec(candidate.tenantKey);
    if (!day || !bucket) throw new Error('log_archive_cold_batch_identity_invalid');
    const at = this.now();
    await this.admin.execute(
      `INSERT INTO log_archive_cold_batches(id,cold_table_uuid,day_start_ms,bucket,record_count,state,checkpoint_json,created_at,updated_at)
       VALUES(?,?,?,?,?,'planned',?,?,?) ON CONFLICT(id) DO NOTHING`,
      [
        candidate.batchId,
        this.coldTableUuid,
        Number(day[1]),
        Number(bucket[1]),
        candidate.recordCount,
        JSON.stringify(candidate),
        at,
        at,
      ]
    );
    const read = () =>
      this.admin.queryOne<{ checkpoint_json: string; cold_table_uuid: string; state: string }>(
        'SELECT checkpoint_json,cold_table_uuid,state FROM log_archive_cold_batches WHERE id=?',
        [candidate.batchId],
        PRIMARY
      );
    let row = await read();
    if (!row || row.cold_table_uuid !== this.coldTableUuid)
      throw new Error('log_archive_cold_batch_missing');
    // A planned batch whose recovery pin has expired can never be committed by the writer. Its
    // commit, if it had landed, would already be in the cold table, and the transfer appends only
    // rows that are missing there; so the batch is planned afresh rather than failing forever.
    const stored = JSON.parse(row.checkpoint_json) as IcebergBatchCheckpoint;
    if (row.state === 'planned' && stored.pinExpiresAt <= this.now()) {
      // The snapshot id (and so the manifest already written under it) stays; only the lease is renewed.
      const renewed = { ...candidate, snapshotId: stored.snapshotId };
      await this.admin.execute(
        `UPDATE log_archive_cold_batches SET checkpoint_json=?,updated_at=?
         WHERE id=? AND cold_table_uuid=? AND state='planned' AND json_extract(checkpoint_json,'$.pinExpiresAt')<=?`,
        [JSON.stringify(renewed), at, candidate.batchId, this.coldTableUuid, this.now()]
      );
      row = await read();
      if (!row) throw new Error('log_archive_cold_batch_missing');
    }
    return JSON.parse(row.checkpoint_json) as IcebergBatchCheckpoint;
  }

  async markCommitted(receipt: IcebergBatchReceipt): Promise<void> {
    await this.assertLease();
    await this.admin.execute(
      `UPDATE log_archive_cold_batches SET state='committed',receipt_json=?,
         checkpoint_json=json_set(checkpoint_json,'$.state','committed','$.sequenceNumber',?),updated_at=?
       WHERE id=? AND cold_table_uuid=? AND json_extract(checkpoint_json,'$.batchDigest')=?`,
      [
        JSON.stringify(receipt),
        receipt.sequenceNumber,
        this.now(),
        receipt.batchId,
        this.coldTableUuid,
        receipt.batchDigest,
      ]
    );
  }
}
