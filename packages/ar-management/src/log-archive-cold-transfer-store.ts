import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import {
  coldDayMarkerScopeId,
  DAY_MS,
  encodeColdDayMarkerKey,
} from '@authrim/ar-lib-core/services/log-iceberg-cold-read';
import {
  logIcebergRetentionScopeKeyRange,
  parseLogIcebergRetentionJobConfig,
} from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import type {
  ColdTransferMarker,
  ColdTransferScope,
  IcebergBatchCheckpoint,
  IcebergBatchJournal,
  IcebergBatchReceipt,
} from '@authrim/ar-lib-logging/iceberg';

/** Complete days this recent are looked at again for rows that reached the hot table late. */
export const COLD_RECOPY_WINDOW_DAYS = 7;
/** A complete day is looked at again at most this often. */
export const COLD_RECOPY_INTERVAL_MS = 86_400_000;

const PRIMARY = { consistencyClass: 'primary_required' } as const;

export interface ColdDayMarkerValue {
  day_start_ms: number;
  cursor: string;
  hot_scan_at: number | null;
  completed_at: number | null;
  recopied_at: number | null;
  created_at: number;
}

export function encodeColdDayMarkerValue(value: ColdDayMarkerValue): string {
  return JSON.stringify({
    day_start_ms: value.day_start_ms,
    cursor: value.cursor,
    hot_scan_at: value.hot_scan_at,
    completed_at: value.completed_at,
    recopied_at: value.recopied_at,
    created_at: value.created_at,
  });
}

export function parseColdDayMarkerValue(
  raw: string | null | undefined,
  fallbackDayStartMs: number
): ColdDayMarkerValue {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          day_start_ms:
            typeof parsed.day_start_ms === 'number' && Number.isSafeInteger(parsed.day_start_ms)
              ? parsed.day_start_ms
              : fallbackDayStartMs,
          cursor: typeof parsed.cursor === 'string' ? parsed.cursor : '',
          hot_scan_at:
            typeof parsed.hot_scan_at === 'number' && Number.isSafeInteger(parsed.hot_scan_at)
              ? parsed.hot_scan_at
              : null,
          completed_at:
            typeof parsed.completed_at === 'number' && Number.isSafeInteger(parsed.completed_at)
              ? parsed.completed_at
              : null,
          recopied_at:
            typeof parsed.recopied_at === 'number' && Number.isSafeInteger(parsed.recopied_at)
              ? parsed.recopied_at
              : null,
          created_at:
            typeof parsed.created_at === 'number' && Number.isSafeInteger(parsed.created_at)
              ? parsed.created_at
              : 0,
        };
      }
    } catch {
      // Fall back to defaults below.
    }
  }
  return {
    day_start_ms: fallbackDayStartMs,
    cursor: '',
    hot_scan_at: null,
    completed_at: null,
    recopied_at: null,
    created_at: 0,
  };
}

export interface ColdBatchCatalogMetadata {
  checkpoint_json: string;
  receipt_json: string | null;
}

export function encodeColdBatchMetadata(meta: ColdBatchCatalogMetadata): string {
  return JSON.stringify({
    checkpoint_json: meta.checkpoint_json,
    receipt_json: meta.receipt_json,
  });
}

export function parseColdBatchMetadata(raw: string | null | undefined): ColdBatchCatalogMetadata {
  if (typeof raw !== 'string' || !raw) {
    throw new Error('log_archive_cold_batch_missing');
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    typeof parsed.checkpoint_json !== 'string'
  ) {
    throw new Error('log_archive_cold_batch_missing');
  }
  return {
    checkpoint_json: parsed.checkpoint_json,
    receipt_json: typeof parsed.receipt_json === 'string' ? parsed.receipt_json : null,
  };
}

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
  const range = logIcebergRetentionScopeKeyRange(hot.tableUuid);
  const rows = await admin.query<{
    tenant_id: string;
    tenant_key: string | null;
    config: string | null;
  }>(
    `SELECT tenant_id,tenant_key,config FROM admin_jobs
     WHERE job_type='log_iceberg_retention' AND scope_key>=? AND scope_key<?
     ORDER BY scope_key`,
    [range.lower, range.upper],
    PRIMARY
  );
  const byId = new Map<string, ColdTransferHotScope>();
  for (const row of rows) {
    if (!row.tenant_key) continue;
    const cfg = parseLogIcebergRetentionJobConfig(row.config);
    if (!cfg || cfg.table_uuid !== hot.tableUuid || cfg.source_dataset === 'system.snapshot_gc')
      continue;
    const id = `${row.tenant_key}:${cfg.source_dataset}`;
    if (id <= afterId || byId.has(id)) continue;
    byId.set(id, {
      id,
      tenantId: row.tenant_id,
      tenantKey: row.tenant_key,
      sourceDataset: cfg.source_dataset,
    });
  }
  return [...byId.values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}

/** Day markers of one hot/cold table pair. */
export class ColdDayMarkers {
  constructor(
    private readonly admin: DatabaseAdapter,
    private readonly tables: { hotTableUuid: string; coldTableUuid: string },
    private readonly now: () => number = Date.now,
    /**
     * Commit time (ms) of the hot snapshot this run reads. A day's copy remembers the oldest one
     * its scopes were read from, so a later pass can read only what was committed since.
     */
    private readonly hotScanAt: number | null = null
  ) {}

  private get scopeId(): string {
    return coldDayMarkerScopeId(this.tables);
  }

  async begin(dayStartMs: number): Promise<ColdTransferMarker> {
    const at = this.now();
    const stateKey = encodeColdDayMarkerKey(dayStartMs);
    const initialValue = encodeColdDayMarkerValue({
      day_start_ms: dayStartMs,
      cursor: '',
      hot_scan_at: null,
      completed_at: null,
      recopied_at: null,
      created_at: at,
    });
    await this.admin.execute(
      `INSERT INTO admin_coordination_state(scope_id,namespace,state_key,status,epoch_or_version,value_json,updated_at)
       VALUES(?,'log_cold_day_marker',?,'copying',0,?,?)
       ON CONFLICT(scope_id,namespace,state_key) DO NOTHING`,
      [this.scopeId, stateKey, initialValue, at]
    );
    const row = await this.admin.queryOne<{
      status: string | null;
      epoch_or_version: number;
      value_json: string | null;
    }>(
      `SELECT status,epoch_or_version,value_json FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?`,
      [this.scopeId, stateKey],
      PRIMARY
    );
    if (!row || (row.status !== 'copying' && row.status !== 'complete'))
      throw new Error('log_archive_cold_marker_missing');
    const meta = parseColdDayMarkerValue(row.value_json, dayStartMs);
    // A copy that has not saved a scope yet starts from this run's snapshot. One that has keeps the
    // snapshot of the run that began it (scopes handled then may miss what came since); a copy
    // without a recorded one stays unknown, so its day is read in full later.
    if (
      this.hotScanAt !== null &&
      row.status === 'copying' &&
      meta.cursor === '' &&
      meta.hot_scan_at === null &&
      row.value_json !== null
    ) {
      const nextValue = encodeColdDayMarkerValue({ ...meta, hot_scan_at: this.hotScanAt });
      await this.admin.execute(
        `UPDATE admin_coordination_state SET value_json=?
         WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?
           AND status='copying' AND value_json=?`,
        [nextValue, this.scopeId, stateKey, row.value_json]
      );
    }
    return { state: row.status, rowsExpected: Number(row.epoch_or_version), cursor: meta.cursor };
  }

  /** Never moves a complete day back, and never moves the cursor of another run backwards. */
  async progress(dayStartMs: number, cursor: string, rowsExpected: number): Promise<void> {
    const stateKey = encodeColdDayMarkerKey(dayStartMs);
    const row = await this.admin.queryOne<{ status: string | null; value_json: string | null }>(
      `SELECT status,value_json FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?`,
      [this.scopeId, stateKey],
      PRIMARY
    );
    if (!row || row.status !== 'copying') return;
    const meta = parseColdDayMarkerValue(row.value_json, dayStartMs);
    // Starting over (empty cursor): the snapshot the day was read from no longer applies.
    const nextValue = encodeColdDayMarkerValue({
      ...meta,
      cursor,
      hot_scan_at: cursor === '' ? null : meta.hot_scan_at,
    });
    await this.admin.execute(
      `UPDATE admin_coordination_state
       SET epoch_or_version=?,value_json=?,updated_at=?
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=? AND status='copying'`,
      [rowsExpected, nextValue, this.now(), this.scopeId, stateKey]
    );
  }

  private async listDueMarkers(
    windowDays: number,
    intervalMs: number
  ): Promise<Array<{ dayStartMs: number; hotScanAt: number | null; lookedAt: number }>> {
    const at = this.now();
    const minDay = at - windowDays * DAY_MS;
    const maxLookedAt = at - intervalMs;
    const rows = await this.admin.query<{ state_key: string; value_json: string | null }>(
      `SELECT state_key,value_json FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND status='complete'
         AND state_key>=?
       ORDER BY state_key`,
      [this.scopeId, encodeColdDayMarkerKey(minDay)],
      PRIMARY
    );
    const due: Array<{ dayStartMs: number; hotScanAt: number | null; lookedAt: number }> = [];
    for (const row of rows) {
      const dayStartMs = Number(row.state_key);
      if (!Number.isSafeInteger(dayStartMs) || dayStartMs < minDay) continue;
      const meta = parseColdDayMarkerValue(row.value_json, dayStartMs);
      const lookedAt = meta.recopied_at ?? meta.completed_at ?? 0;
      if (lookedAt <= maxLookedAt) {
        due.push({ dayStartMs, hotScanAt: meta.hot_scan_at, lookedAt });
      }
    }
    due.sort((a, b) => a.lookedAt - b.lookedAt || a.dayStartMs - b.dayStartMs);
    return due;
  }

  /**
   * Complete days of the last `windowDays` days whose late rows have not been looked for within
   * `intervalMs` (completing the day counts as a look), least recently looked at first. `hotScanAt` null = read the whole day.
   */
  async recopyDue(
    windowDays: number,
    intervalMs: number,
    limit: number
  ): Promise<Array<{ dayStartMs: number; hotScanAt: number | null }>> {
    const due = await this.listDueMarkers(windowDays, intervalMs);
    return due.slice(0, limit).map(({ dayStartMs, hotScanAt }) => ({ dayStartMs, hotScanAt }));
  }

  /** How many days `recopyDue` would list (no limit). */
  async recopyDueCount(windowDays: number, intervalMs: number): Promise<number> {
    return (await this.listDueMarkers(windowDays, intervalMs)).length;
  }

  /** A pass over a complete day finished: its late rows are in the cold table as of this run's snapshot; the day now holds `coldRows`. */
  async recopied(dayStartMs: number, coldRows: number): Promise<void> {
    const at = this.now();
    const stateKey = encodeColdDayMarkerKey(dayStartMs);
    const row = await this.admin.queryOne<{ status: string | null; value_json: string | null }>(
      `SELECT status,value_json FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?`,
      [this.scopeId, stateKey],
      PRIMARY
    );
    if (!row || row.status !== 'complete') return;
    const meta = parseColdDayMarkerValue(row.value_json, dayStartMs);
    const nextValue = encodeColdDayMarkerValue({
      ...meta,
      hot_scan_at: this.hotScanAt ?? meta.hot_scan_at,
      recopied_at: at,
    });
    await this.admin.execute(
      `UPDATE admin_coordination_state
       SET epoch_or_version=?,value_json=?,updated_at=?
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=? AND status='complete'`,
      [coldRows, nextValue, at, this.scopeId, stateKey]
    );
  }

  async complete(dayStartMs: number, rowsExpected: number): Promise<void> {
    const at = this.now();
    const stateKey = encodeColdDayMarkerKey(dayStartMs);
    const row = await this.admin.queryOne<{ value_json: string | null }>(
      `SELECT value_json FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?`,
      [this.scopeId, stateKey],
      PRIMARY
    );
    const meta = parseColdDayMarkerValue(row?.value_json, dayStartMs);
    const nextValue = encodeColdDayMarkerValue({
      ...meta,
      cursor: '',
      completed_at: at,
    });
    await this.admin.execute(
      `UPDATE admin_coordination_state
       SET status='complete',epoch_or_version=?,value_json=?,updated_at=?
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?`,
      [rowsExpected, nextValue, at, this.scopeId, stateKey]
    );
  }

  /** The oldest day that is not complete at or after `fromDayMs`, or the day after the last one. */
  async nextDay(fromDayMs: number): Promise<number> {
    const rows = await this.admin.query<{ state_key: string; status: string | null }>(
      `SELECT state_key,status FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key>=?
       ORDER BY state_key`,
      [this.scopeId, encodeColdDayMarkerKey(fromDayMs)],
      PRIMARY
    );
    let day = fromDayMs;
    for (const row of rows) {
      if (Number(row.state_key) !== day) break;
      if (row.status !== 'complete') return day;
      day += DAY_MS;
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
      rows: number | string | null;
      newest: string | null;
    }>(
      `SELECT COUNT(*) AS days,
              CAST(COALESCE(SUM(epoch_or_version), 0) AS BIGINT) AS rows,
              MAX(state_key) AS newest
       FROM admin_coordination_state
       WHERE scope_id=? AND namespace='log_cold_day_marker' AND status='complete'`,
      [this.scopeId],
      PRIMARY
    );
    return {
      completeDays: Number(row?.days ?? 0),
      rows: Number(row?.rows ?? 0),
      newestCompleteDay: row?.newest != null ? Number(row.newest) : null,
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
    const dayStartMs = Number(day[1]);
    const at = this.now();
    const initialMetadata = encodeColdBatchMetadata({
      checkpoint_json: JSON.stringify(candidate),
      receipt_json: null,
    });
    await this.admin.execute(
      `INSERT INTO log_object_catalog
         (id,object_kind,tenant_key,cold_table_uuid,storage_generation,source_dataset,bucket_start_at,bucket_end_at,bucket,record_count,status,metadata_json,created_at,updated_at)
       VALUES(?,'cold_batch',?,?,?,?,?,?,?,?,'planned',?,?,?)
       ON CONFLICT(id) DO NOTHING`,
      [
        candidate.batchId,
        candidate.tenantKey,
        this.coldTableUuid,
        candidate.storageGeneration,
        candidate.sourceDataset,
        dayStartMs,
        dayStartMs + DAY_MS,
        Number(bucket[1]),
        candidate.recordCount,
        initialMetadata,
        at,
        at,
      ]
    );
    const read = () =>
      this.admin.queryOne<{
        metadata_json: string;
        cold_table_uuid: string | null;
        status: string;
      }>(
        `SELECT metadata_json,cold_table_uuid,status FROM log_object_catalog WHERE id=? AND object_kind='cold_batch'`,
        [candidate.batchId],
        PRIMARY
      );
    let row = await read();
    if (!row || row.cold_table_uuid !== this.coldTableUuid)
      throw new Error('log_archive_cold_batch_missing');
    // A planned batch whose recovery pin has expired can never be committed by the writer. Its
    // commit, if it had landed, would already be in the cold table, and the transfer appends only
    // rows that are missing there; so the batch is planned afresh rather than failing forever.
    let meta = parseColdBatchMetadata(row.metadata_json);
    const stored = JSON.parse(meta.checkpoint_json) as IcebergBatchCheckpoint;
    if (row.status === 'planned' && stored.pinExpiresAt <= this.now()) {
      // The snapshot id (and so the manifest already written under it) stays; only the lease is renewed.
      const renewed = { ...candidate, snapshotId: stored.snapshotId };
      const renewedMetadata = encodeColdBatchMetadata({
        checkpoint_json: JSON.stringify(renewed),
        receipt_json: meta.receipt_json,
      });
      await this.admin.execute(
        `UPDATE log_object_catalog SET metadata_json=?,record_count=?,updated_at=?
         WHERE id=? AND object_kind='cold_batch' AND cold_table_uuid=? AND status='planned' AND metadata_json=?`,
        [
          renewedMetadata,
          renewed.recordCount,
          at,
          candidate.batchId,
          this.coldTableUuid,
          row.metadata_json,
        ]
      );
      row = await read();
      if (!row) throw new Error('log_archive_cold_batch_missing');
      meta = parseColdBatchMetadata(row.metadata_json);
    }
    return JSON.parse(meta.checkpoint_json) as IcebergBatchCheckpoint;
  }

  async markCommitted(receipt: IcebergBatchReceipt): Promise<void> {
    await this.assertLease();
    const row = await this.admin.queryOne<{
      metadata_json: string;
      cold_table_uuid: string | null;
    }>(
      `SELECT metadata_json,cold_table_uuid FROM log_object_catalog WHERE id=? AND object_kind='cold_batch'`,
      [receipt.batchId],
      PRIMARY
    );
    if (!row || row.cold_table_uuid !== this.coldTableUuid) return;
    const meta = parseColdBatchMetadata(row.metadata_json);
    const checkpoint = JSON.parse(meta.checkpoint_json) as IcebergBatchCheckpoint & {
      state?: string;
      sequenceNumber?: number;
    };
    if (checkpoint.batchDigest !== receipt.batchDigest) return;
    const nextCheckpoint = {
      ...checkpoint,
      state: 'committed',
      sequenceNumber: receipt.sequenceNumber,
    };
    const nextMetadata = encodeColdBatchMetadata({
      checkpoint_json: JSON.stringify(nextCheckpoint),
      receipt_json: JSON.stringify(receipt),
    });
    const at = this.now();
    await this.admin.execute(
      `UPDATE log_object_catalog
       SET status='committed',metadata_json=?,updated_at=?,committed_at=COALESCE(committed_at,?)
       WHERE id=? AND object_kind='cold_batch' AND cold_table_uuid=? AND metadata_json=?`,
      [nextMetadata, at, at, receipt.batchId, this.coldTableUuid, row.metadata_json]
    );
  }
}
