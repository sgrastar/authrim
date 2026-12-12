import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { Env } from '@authrim/ar-lib-core';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
} from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const D = 86_400_000;
const NOW = 1_793_000_000_000;
const TODAY = Math.floor(NOW / D) * D;
const HOT = 'hot-uuid';
const COLD = 'cold-uuid';
/** Commit times of the hot snapshots the fake catalog serves. */
const SNAPSHOT_AT = NOW - 3_600_000;

const reads: Array<{ from: number; to: number; addedFrom: number | undefined }> = [];

vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  ensureDatabaseAdapter: (adapter: unknown) => adapter,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-config', () => ({
  assertLogIcebergActivated: () => {},
  resolveLogIcebergConfig: () => ({
    mode: 'pipeline',
    localStagingOnly: false,
    tableUuid: HOT,
    activatedAt: TODAY - 6 * D,
  }),
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-catalog', () => ({
  createLogIcebergCatalog: () => ({
    loadTable: async () => ({
      metadata: {
        'current-snapshot-id': 7,
        snapshots: [{ 'snapshot-id': 7, 'timestamp-ms': SNAPSHOT_AT }],
      },
    }),
  }),
  createLogIcebergObjectStore: () => ({}),
  validateLogIcebergTable: async () => {},
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-read', () => ({
  assertLogIcebergWatermarkLineage: () => {},
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-erasure-filter', () => ({
  filterUnErasedLogIcebergRecords: async (_a: unknown, _t: string, rows: unknown[]) => rows,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-core-publication', () => ({
  filterPublishedCoreLogRecords: async (_a: unknown, _t: string, rows: unknown[]) => rows,
}));
vi.mock('../log-archive-cold-compaction', () => ({
  coldArchiveTouched: () => true,
  resolveColdArchiveConfig: () => ({ tableUuid: COLD }),
}));
vi.mock('../log-archive-cold-open', () => ({
  openColdArchive: async () => ({ catalog: {}, store: {}, location: 'loc' }),
}));
vi.mock('../log-archive-cold-transfer-deleted-tenants', () => ({
  createDeletedTenantCheck: () => ({ prefetch: async () => {} }),
  excludeDeletedTenants: (_check: unknown, _tenantOf: unknown, ports: object) => ports,
}));
vi.mock('@authrim/ar-lib-logging/iceberg', async (original) => {
  const actual = await original<typeof import('@authrim/ar-lib-logging/iceberg')>();
  return {
    ...actual,
    ColdIcebergWriter: class {
      async appendChunk() {
        return {};
      }
    },
    ColdTableReader: class {
      async keys() {
        return new Set<string>();
      }
      async dayRecordCount() {
        return 1_000_000;
      }
    },
    readSnapshotRecords: async (options: {
      eventAtFrom: number;
      eventAtTo: number;
      dataManifestsAddedFrom?: number;
    }) => {
      reads.push({
        from: options.eventAtFrom,
        to: options.eventAtTo,
        addedFrom: options.dataManifestsAddedFrom,
      });
      return { records: [] };
    },
  };
});

import { runColdArchiveTransfer } from '../log-archive-cold-transfer';
import {
  encodeColdDayMarkerValue,
  parseColdDayMarkerValue,
} from '../log-archive-cold-transfer-store';

function extractSection(sql: string, startMarker: string, endMarker: string): string {
  const start = sql.indexOf(startMarker);
  const end = sql.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`Missing DDL section: ${startMarker}`);
  return sql.slice(start, end);
}

function adminDb() {
  const db = new DatabaseSync(':memory:');
  const ddl = readRenderedMigrationSql(
    resolve(REPO_ROOT, 'migrations/admin/d1'),
    '008_consolidate_admin_schema.sql'
  );
  db.exec(
    [
      extractSection(ddl, '-- 4.9 Admin coordination state', '-- 4.10 Admin idempotency records'),
      extractSection(ddl, '-- 4.32 Admin jobs', '-- 4.34 Log chunk record index'),
    ].join('\n')
  );
  db.prepare(
    `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at)
     VALUES('1','tenant-a','t_a','log_iceberg_retention','completed',?,?,'[]','none',1,1)`
  ).run(
    encodeLogIcebergRetentionScopeKey({
      tableUuid: HOT,
      storageGeneration: 'g',
      tenantKey: 't_a',
      sourceDataset: 'core.event_log',
    }),
    encodeLogIcebergRetentionJobConfig({
      table_uuid: HOT,
      storage_generation: 'g',
      source_dataset: 'core.event_log',
      cutoff: 0,
      snapshot_id: null,
    })
  );
  const run = (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[]));
  const adapter = {
    query: async (sql: string, params?: unknown[]) => run(sql, params),
    queryOne: async (sql: string, params?: unknown[]) => run(sql, params)[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      const result = db.prepare(sql).run(...((params ?? []) as never[]));
      return { rowsAffected: Number(result.changes), success: true };
    },
  };
  return { adapter, db };
}

const env = (admin: unknown): Env =>
  ({
    AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'on',
    AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline',
    LOG_ARCHIVE: {},
    LOG_ARCHIVE_CATALOG_READ_TOKEN: 'x',
    DB_ADMIN: admin,
    DB: {},
  }) as unknown as Env;

describe('the transfer run and rows that reach the hot table late', () => {
  let clock = NOW;
  const options = { assertLease: async () => {}, now: () => clock };
  beforeEach(() => {
    clock = NOW;
    reads.length = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  const markersOf = (db: InstanceType<typeof DatabaseSync>) =>
    (
      db
        .prepare(
          "SELECT state_key,value_json FROM admin_coordination_state WHERE namespace='log_cold_day_marker' ORDER BY state_key"
        )
        .all() as Array<{ state_key: string; value_json: string | null }>
    ).map((r) => {
      const parsed = parseColdDayMarkerValue(r.value_json, Number(r.state_key));
      return {
        day_start_ms: parsed.day_start_ms,
        hot_scan_at: parsed.hot_scan_at,
        recopied_at: parsed.recopied_at,
      };
    });

  it('records the snapshot a day was read from, then reads only what was committed since', async () => {
    const { adapter, db } = adminDb();
    const first = await runColdArchiveTransfer(env(adapter), options);
    expect(first).toMatchObject({ complete: 4, recopy: { days: 0 } });
    expect(reads.every((read) => read.addedFrom === undefined)).toBe(true);
    expect(
      markersOf(db).every((m) => m.hot_scan_at === SNAPSHOT_AT && m.recopied_at === null)
    ).toBe(true);

    // A day later the days that completed in run 1 get their first pass: from that snapshot on.
    clock = NOW + D;
    reads.length = 0;
    const second = await runColdArchiveTransfer(env(adapter), options);
    // The oldest of the four days has left the seven-day window by now.
    expect((second as { recopy: { days: number } }).recopy.days).toBe(3);
    const passes = reads.filter((read) => read.addedFrom !== undefined);
    expect(passes.length).toBeGreaterThan(0);
    expect(
      passes.every((read) => read.addedFrom === SNAPSHOT_AT && read.to - read.from === D)
    ).toBe(true);
    expect(markersOf(db).filter((m) => m.recopied_at === clock)).toHaveLength(3);

    // Within the same day nothing is due again.
    clock = NOW + D + 3_600_000;
    reads.length = 0;
    const third = await runColdArchiveTransfer(env(adapter), options);
    expect((third as { recopy: { days: number } }).recopy.days).toBe(0);
    expect(reads.filter((read) => read.addedFrom !== undefined)).toEqual([]);
  });

  it('reads a day whose snapshot is unknown in full, and records the snapshot it read from', async () => {
    const { adapter, db } = adminDb();
    await runColdArchiveTransfer(env(adapter), options);
    // Days completed before the column existed.
    for (const row of db
      .prepare(
        "SELECT scope_id,state_key,value_json FROM admin_coordination_state WHERE namespace='log_cold_day_marker'"
      )
      .all() as Array<{ scope_id: string; state_key: string; value_json: string | null }>) {
      const parsed = parseColdDayMarkerValue(row.value_json, Number(row.state_key));
      db.prepare(
        "UPDATE admin_coordination_state SET value_json=? WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?"
      ).run(
        encodeColdDayMarkerValue({ ...parsed, hot_scan_at: null }),
        row.scope_id,
        row.state_key
      );
    }
    clock = NOW + D;
    reads.length = 0;
    await runColdArchiveTransfer(env(adapter), options);
    const recopied = markersOf(db).filter((m) => m.recopied_at !== null);
    expect(recopied.length).toBeGreaterThan(0);
    for (const marker of recopied) {
      expect(marker.hot_scan_at).toBe(SNAPSHOT_AT);
      const dayReads = reads.filter((read) => read.from === marker.day_start_ms);
      expect(dayReads.length).toBeGreaterThan(0);
      expect(dayReads.every((read) => read.addedFrom === undefined)).toBe(true);
    }
  });
});
