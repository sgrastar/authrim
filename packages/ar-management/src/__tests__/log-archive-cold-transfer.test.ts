import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  coldDayMarkerScopeId,
  encodeColdDayMarkerKey,
} from '@authrim/ar-lib-core/services/log-iceberg-cold-read';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
} from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import type { IcebergBatchCheckpoint } from '@authrim/ar-lib-logging/iceberg';
import { coldTransferSkipReason } from '../log-archive-cold-transfer';
import {
  ColdBatchJournal,
  ColdDayMarkers,
  encodeColdDayMarkerValue,
  listHotScopes,
  parseColdDayMarkerValue,
} from '../log-archive-cold-transfer-store';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const DAY = 1_792_972_800_000;
const HOT = 'hot-uuid';
const COLD = 'cold-uuid';

function extractSection(sql: string, startMarker: string, endMarker: string): string {
  const start = sql.indexOf(startMarker);
  const end = sql.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`Missing DDL section: ${startMarker}`);
  return sql.slice(start, end);
}

function openAdmin(): DatabaseAdapter {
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
  const run = (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[]));
  return {
    query: async (sql: string, params?: unknown[]) => run(sql, params),
    queryOne: async (sql: string, params?: unknown[]) => run(sql, params)[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      const result = db.prepare(sql).run(...((params ?? []) as never[]));
      return { rowsAffected: Number(result.changes), success: true };
    },
  } as unknown as DatabaseAdapter;
}

describe('coldTransferSkipReason', () => {
  const ready: Record<string, unknown> = {
    AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'on',
    AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline',
    AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: 'cold',
    LOG_ARCHIVE: {},
    LOG_ARCHIVE_CATALOG_READ_TOKEN: 'x',
    DB_ADMIN: {},
    DB: {},
  };
  const check = async (over: Record<string, unknown>) =>
    coldTransferSkipReason({ ...ready, ...over } as unknown as Env);

  it('is off unless the deployment opts in, whatever else is configured', async () => {
    expect(await check({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: undefined })).toBe('transfer_disabled');
    expect(await check({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'off' })).toBe('transfer_disabled');
  });

  it('names what is missing', async () => {
    expect(await check({ AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled' })).toBe('not_pipeline_mode');
    expect(await check({ AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: undefined })).toBe('cold_not_configured');
    expect(await check({ LOG_ARCHIVE: undefined })).toBe('hot_binding_missing');
    expect(await check({ LOG_ARCHIVE_CATALOG_READ_TOKEN: undefined })).toBe(
      'hot_catalog_credentials_missing'
    );
    expect(await check({ DB_ADMIN: undefined })).toBe('admin_database_missing');
    expect(await check({ DB: undefined })).toBe('core_database_missing');
    expect(await check({})).toBeNull();
  });
});

describe('ColdDayMarkers', () => {
  it('walks days in order and stops at the first one that is not complete', async () => {
    const markers = new ColdDayMarkers(openAdmin(), { hotTableUuid: HOT, coldTableUuid: COLD });
    expect(await markers.nextDay(DAY)).toBe(DAY);
    expect(await markers.begin(DAY)).toEqual({ state: 'copying', rowsExpected: 0, cursor: '' });
    await markers.progress(DAY, 'scope-b', 7);
    expect(await markers.begin(DAY)).toEqual({
      state: 'copying',
      rowsExpected: 7,
      cursor: 'scope-b',
    });
    expect(await markers.nextDay(DAY)).toBe(DAY);
    await markers.complete(DAY, 9);
    expect(await markers.nextDay(DAY)).toBe(DAY + 86_400_000);
    await markers.begin(DAY + 86_400_000);
    expect(await markers.nextDay(DAY)).toBe(DAY + 86_400_000);
    expect(await markers.summary()).toEqual({ completeDays: 1, rows: 9, newestCompleteDay: DAY });
  });

  it('never moves a complete day back to copying', async () => {
    const markers = new ColdDayMarkers(openAdmin(), { hotTableUuid: HOT, coldTableUuid: COLD });
    await markers.begin(DAY);
    await markers.complete(DAY, 3);
    await markers.progress(DAY, 'x', 99);
    expect((await markers.begin(DAY)).state).toBe('complete');
  });

  it('keeps tables apart', async () => {
    const admin = openAdmin();
    const a = new ColdDayMarkers(admin, { hotTableUuid: HOT, coldTableUuid: COLD });
    const b = new ColdDayMarkers(admin, { hotTableUuid: HOT, coldTableUuid: 'other-cold' });
    await a.begin(DAY);
    await a.complete(DAY, 1);
    expect(await b.nextDay(DAY)).toBe(DAY);
  });
});

describe('ColdDayMarkers late-row bookkeeping', () => {
  const D = 86_400_000;
  const tables = { hotTableUuid: HOT, coldTableUuid: COLD };
  const scanAt = async (admin: DatabaseAdapter, day: number) => {
    const row = await admin.queryOne<{ value_json: string | null }>(
      "SELECT value_json FROM admin_coordination_state WHERE scope_id=? AND namespace='log_cold_day_marker' AND state_key=?",
      [coldDayMarkerScopeId(tables), encodeColdDayMarkerKey(day)]
    );
    return row ? parseColdDayMarkerValue(row.value_json, day).hot_scan_at : undefined;
  };

  it('keeps the oldest snapshot a copy started from, and forgets it when the copy starts over', async () => {
    const admin = openAdmin();
    const first = new ColdDayMarkers(admin, tables, () => 5, 1_000);
    await first.begin(DAY);
    expect(await scanAt(admin, DAY)).toBe(1_000);
    await first.progress(DAY, 'scope-a', 3);
    // A later run resumes the copy: scopes handled before it were read from the older snapshot.
    const second = new ColdDayMarkers(admin, tables, () => 6, 9_000);
    await second.begin(DAY);
    expect(await scanAt(admin, DAY)).toBe(1_000);
    // Starting over (mismatch) drops it; the next run's begin records its own.
    await second.progress(DAY, '', 0);
    expect(await scanAt(admin, DAY)).toBeNull();
    await new ColdDayMarkers(admin, tables, () => 7, 12_000).begin(DAY);
    expect(await scanAt(admin, DAY)).toBe(12_000);
  });

  it('leaves a copy that has no recorded snapshot unknown once scopes were saved', async () => {
    const admin = openAdmin();
    // A copy begun before the column existed: scopes saved, snapshot unknown.
    await admin.execute(
      `INSERT INTO admin_coordination_state(scope_id,namespace,state_key,status,epoch_or_version,value_json,updated_at)
       VALUES(?,'log_cold_day_marker',?,'copying',4,?,1)`,
      [
        coldDayMarkerScopeId(tables),
        encodeColdDayMarkerKey(DAY),
        encodeColdDayMarkerValue({
          day_start_ms: DAY,
          cursor: 'scope-a',
          hot_scan_at: null,
          completed_at: null,
          recopied_at: null,
          created_at: 1,
        }),
      ]
    );
    await new ColdDayMarkers(admin, tables, () => 5, 1_000).begin(DAY);
    expect(await scanAt(admin, DAY)).toBeNull();
  });

  it('lists complete days of the last week that were not looked at today, least recent first', async () => {
    const admin = openAdmin();
    const now = DAY + 10 * D;
    let clock = DAY;
    const markers = new ColdDayMarkers(admin, tables, () => clock, now - 1);
    for (const offset of [0, 1, 4, 5, 9]) {
      await markers.begin(DAY + offset * D);
      await markers.complete(DAY + offset * D, 2);
    }
    await markers.begin(DAY + 6 * D); // still copying: never listed
    // The oldest days are outside the window; day 5 was looked at an hour ago, so it is not due.
    clock = now - 3_600_000;
    await markers.recopied(DAY + 5 * D, 0);
    clock = now;
    expect((await markers.recopyDue(7, D, 10)).map((d) => d.dayStartMs)).toEqual([
      DAY + 4 * D,
      DAY + 9 * D,
    ]);
    expect(await markers.recopyDueCount(7, D)).toBe(2);
    // Two days later the window starts at day 5; the one looked at longest ago comes first.
    clock = now + 2 * D;
    expect((await markers.recopyDue(7, D, 10)).map((d) => d.dayStartMs)).toEqual([
      DAY + 9 * D,
      DAY + 5 * D,
    ]);
    expect((await markers.recopyDue(7, D, 1)).length).toBe(1);
  });

  it('does not list a day in the first day after it completed', async () => {
    const admin = openAdmin();
    let clock = DAY + 5 * D;
    const markers = new ColdDayMarkers(admin, tables, () => clock);
    await markers.begin(DAY + 4 * D);
    await markers.complete(DAY + 4 * D, 1);
    clock += D - 1;
    expect(await markers.recopyDueCount(7, D)).toBe(0);
    clock += 1;
    expect(await markers.recopyDueCount(7, D)).toBe(1);
  });

  it('records the cold day total after a pass, its snapshot, and never touches a day still copying', async () => {
    const admin = openAdmin();
    const markers = new ColdDayMarkers(admin, tables, () => 50, 2_000);
    await markers.begin(DAY);
    await markers.complete(DAY, 3);
    await markers.recopied(DAY, 5);
    expect(await markers.summary()).toMatchObject({ completeDays: 1, rows: 5 });
    expect(await scanAt(admin, DAY)).toBe(2_000);
    await markers.begin(DAY + D);
    await markers.recopied(DAY + D, 9);
    expect((await markers.begin(DAY + D)).rowsExpected).toBe(0);
  });
});

describe('ColdBatchJournal', () => {
  const checkpoint = (over: Partial<IcebergBatchCheckpoint> = {}): IcebergBatchCheckpoint => ({
    batchId: 'cold-1',
    batchDigest: 'digest-1',
    tableUuid: COLD,
    snapshotId: '42',
    recordCount: 3,
    sequenceNumber: 0,
    schemaId: 0,
    physicalFingerprint: 'fp',
    createdAt: 1,
    pinExpiresAt: Date.now() + 3_600_000,
    tenantKey: 'bucket-5',
    sourceDataset: `day-${DAY}`,
    storageGeneration: 'g',
    pin: 'authrim-pending-x',
    state: 'planned',
    ...over,
  });

  it('keeps the first checkpoint, so a retry reuses the same snapshot id', async () => {
    const journal = new ColdBatchJournal(openAdmin(), COLD, async () => {});
    const first = await journal.loadOrCreate(checkpoint());
    const again = await journal.loadOrCreate(checkpoint({ snapshotId: '99' }));
    expect(first.snapshotId).toBe('42');
    expect(again.snapshotId).toBe('42');
  });

  it('records the commit and refuses a batch whose identity is malformed', async () => {
    const journal = new ColdBatchJournal(openAdmin(), COLD, async () => {});
    await journal.loadOrCreate(checkpoint());
    await journal.markCommitted({ ...checkpoint(), sequenceNumber: 4 });
    const loaded = await journal.loadOrCreate(checkpoint());
    expect(loaded).toMatchObject({ state: 'committed', sequenceNumber: 4 });
    await expect(
      journal.loadOrCreate(checkpoint({ batchId: 'cold-2', tenantKey: 'tenant-5' }))
    ).rejects.toThrow('log_archive_cold_batch_identity_invalid');
  });

  it('plans again a batch whose recovery pin expired before it was committed', async () => {
    let now = 1_000;
    const journal = new ColdBatchJournal(
      openAdmin(),
      COLD,
      async () => {},
      () => now
    );
    await journal.loadOrCreate(checkpoint({ pinExpiresAt: 5_000, snapshotId: '42' }));
    now = 6_000;
    const again = await journal.loadOrCreate(
      checkpoint({ pinExpiresAt: 9_000, snapshotId: '77', createdAt: 6_000 })
    );
    // The lease is renewed; the snapshot id stays, because the manifest was written under it.
    expect(again).toMatchObject({ snapshotId: '42', pinExpiresAt: 9_000 });
    // A committed batch is never replaced.
    await journal.markCommitted({ ...checkpoint({ snapshotId: '42' }), sequenceNumber: 3 });
    now = 99_000;
    const kept = await journal.loadOrCreate(
      checkpoint({ pinExpiresAt: 200_000, snapshotId: '88' })
    );
    expect(kept).toMatchObject({ snapshotId: '42', state: 'committed' });
  });

  it('checks the lease before every write', async () => {
    const journal = new ColdBatchJournal(openAdmin(), COLD, async () => {
      throw new Error('scheduled_task_lease_lost');
    });
    await expect(journal.loadOrCreate(checkpoint())).rejects.toThrow('scheduled_task_lease_lost');
    await expect(journal.markCommitted(checkpoint())).rejects.toThrow('scheduled_task_lease_lost');
  });
});

describe('listHotScopes', () => {
  it('lists each tenant x dataset once, over every generation, from a stable cursor', async () => {
    const admin = openAdmin();
    const insert = (id: string, table: string, gen: string, key: string, dataset: string) =>
      admin.execute(
        `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at)
         VALUES(?,?,?,'log_iceberg_retention','completed',?,?,'[]','none',1,1)`,
        [
          id,
          `tenant-${key}`,
          `t_${key}`,
          encodeLogIcebergRetentionScopeKey({
            tableUuid: table,
            storageGeneration: gen,
            tenantKey: `t_${key}`,
            sourceDataset: dataset,
          }),
          encodeLogIcebergRetentionJobConfig({
            table_uuid: table,
            storage_generation: gen,
            source_dataset: dataset,
            cutoff: 0,
            snapshot_id: null,
          }),
        ]
      );
    await insert('1', HOT, 'g1', 'a', 'core.event_log');
    await insert('2', HOT, 'g2', 'a', 'core.event_log'); // the same scope in a later generation
    await insert('3', HOT, 'g1', 'a', 'system.snapshot_gc');
    await insert('4', HOT, 'g1', 'b', 'pii.pii_log');
    await insert('5', 'other', 'g1', 'c', 'core.event_log');
    await insert('6', HOT, 'g2', 'd', 'core.event_log'); // written only by a later generation
    const scopes = await listHotScopes(admin, { tableUuid: HOT }, '', 10);
    expect(scopes.map((s) => s.id)).toEqual([
      't_a:core.event_log',
      't_b:pii.pii_log',
      't_d:core.event_log',
    ]);
    expect(scopes[0]).toEqual({
      id: 't_a:core.event_log',
      tenantId: 'tenant-a',
      tenantKey: 't_a',
      sourceDataset: 'core.event_log',
    });
    expect(
      (await listHotScopes(admin, { tableUuid: HOT }, 't_a:core.event_log', 10)).map((s) => s.id)
    ).toEqual(['t_b:pii.pii_log', 't_d:core.event_log']);
  });
});
