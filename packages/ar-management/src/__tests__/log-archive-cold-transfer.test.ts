import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import type { IcebergBatchCheckpoint } from '@authrim/ar-lib-logging/iceberg';
import { coldTransferSkipReason } from '../log-archive-cold-transfer';
import {
  ColdBatchJournal,
  ColdDayMarkers,
  listHotScopes,
} from '../log-archive-cold-transfer-store';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const DAY = 1_792_972_800_000;
const HOT = 'hot-uuid';
const COLD = 'cold-uuid';

function openAdmin(): DatabaseAdapter {
  const db = new DatabaseSync(':memory:');
  db.exec(
    readFileSync(
      resolve(REPO_ROOT, 'migrations/admin/d1/032_log_archive_cold_transfer.sql'),
      'utf8'
    )
  );
  db.exec(`CREATE TABLE log_iceberg_retention_jobs (
    id TEXT PRIMARY KEY, table_uuid TEXT, storage_generation TEXT, tenant_id TEXT,
    tenant_key TEXT, source_dataset TEXT)`);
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
  const check = (over: Record<string, unknown>) =>
    coldTransferSkipReason({ ...ready, ...over } as unknown as Env);

  it('is off unless the deployment opts in, whatever else is configured', () => {
    expect(check({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: undefined })).toBe('transfer_disabled');
    expect(check({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'off' })).toBe('transfer_disabled');
  });

  it('names what is missing', () => {
    expect(check({ AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled' })).toBe('not_pipeline_mode');
    expect(check({ AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: undefined })).toBe('cold_not_configured');
    expect(check({ LOG_ARCHIVE: undefined })).toBe('hot_binding_missing');
    expect(check({ LOG_ARCHIVE_CATALOG_READ_TOKEN: undefined })).toBe(
      'hot_catalog_credentials_missing'
    );
    expect(check({ DB_ADMIN: undefined })).toBe('admin_database_missing');
    expect(check({ DB: undefined })).toBe('core_database_missing');
    expect(check({})).toBeNull();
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
      admin.execute('INSERT INTO log_iceberg_retention_jobs VALUES(?,?,?,?,?,?)', [
        id,
        table,
        gen,
        `tenant-${key}`,
        `t_${key}`,
        dataset,
      ]);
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
