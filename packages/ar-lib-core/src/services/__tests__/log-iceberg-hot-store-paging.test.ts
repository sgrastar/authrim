import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLogIcebergConfig } from '../log-iceberg-config';
import { emitLogIcebergRow } from '../log-iceberg-emitter';
import {
  countLogIcebergDataset,
  LOG_ICEBERG_HOT_STORE_POSITION_MARKER,
  LogIcebergOrderMismatchError,
  LogIcebergSnapshotExpiredError,
  readLogIcebergDataset,
  readLogIcebergNewestFirstPage,
} from '../log-iceberg-read';
import { LOG_ICEBERG_STAGING_PAGE_BYTES } from '../log-iceberg-store';
import { logProducerFixture } from './log-iceberg-producer-fixture';

vi.mock('@authrim/ar-lib-logging/iceberg/capabilities', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-logging/iceberg/capabilities')>()),
  LOG_ARCHIVE_IMPLEMENTED_MODES: ['scheduled', 'pipeline'],
}));

const dispose: (() => void)[] = [];
afterEach(() => {
  dispose.splice(0).forEach((close) => close());
});

const DATASET = 'admin.admin_audit_log';
const TIMESTAMP = { column: 'created_at', unit: 'milliseconds' } as const;

async function fixture() {
  const f = await logProducerFixture('scheduled');
  dispose.push(() => f.close());
  const env = {
    ...f.env,
    LOG_ARCHIVE_WRITER: undefined,
    AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
    ISSUER_URL: 'https://auth.example.test',
  };
  for (const name of [
    'AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID',
    'AUTHRIM_LOG_ARCHIVE_BUCKET',
    'AUTHRIM_LOG_ARCHIVE_CATALOG_URI',
    'AUTHRIM_LOG_ARCHIVE_WAREHOUSE',
    'AUTHRIM_LOG_ARCHIVE_NAMESPACE',
    'AUTHRIM_LOG_ARCHIVE_TABLE',
    'AUTHRIM_LOG_ARCHIVE_TABLE_UUID',
    'AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT',
    'AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS',
    'AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES',
  ] as const)
    delete env[name];
  expect(resolveLogIcebergConfig(env)).toMatchObject({ hotOnly: true });
  const emit = (id: string, at: number, note = 'n', tenantId = 'tenant-a') =>
    emitLogIcebergRow(env, {
      tenantId,
      sourceDataset: DATASET,
      logType: 'admin_audit',
      eventAt: at,
      ingestedAt: at,
      expiresAt: null,
      row: { id, tenant_id: tenantId, action: 'settings.update', created_at: at, note },
    });
  /** Every page of the listing, each asked for `limit` rows. */
  const pages = async (limit: number, scope: { fromMs?: number; toMs?: number } = {}) => {
    const out: string[][] = [];
    let after: { at: number; id: string } | undefined;
    let snapshotId: string | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const page = await readLogIcebergNewestFirstPage(env, {
        tenantId: 'tenant-a',
        sourceDataset: DATASET,
        now: f.now,
        ...scope,
        limit,
        timestamp: TIMESTAMP,
        ...(after ? { after } : {}),
        ...(snapshotId === undefined ? {} : { snapshotId }),
      });
      if (!page) throw new Error('newest-first unavailable');
      expect(page.snapshotId).toBe(LOG_ICEBERG_HOT_STORE_POSITION_MARKER);
      expect(page.consistency).toBe('local_hot_only');
      out.push(page.rows.map((row) => String(row.id)));
      if (!page.hasMore) return out;
      expect(page.last).toBeDefined();
      after = page.last;
      snapshotId = page.snapshotId ?? undefined;
    }
    throw new Error('listing did not end');
  };
  return { ...f, env, emit, pages };
}

describe('newest-first pages of a store with no remote archive', () => {
  it('pages every row once, newest first, ties broken by id, another tenant left out', async () => {
    const f = await fixture();
    const expected: string[] = [];
    for (let i = 0; i < 23; i++) {
      // Three rows share each instant, so page edges fall inside a tie.
      const at = f.now - 1000 * Math.floor(i / 3);
      const id = `e-${String(i).padStart(2, '0')}`;
      await f.emit(id, at);
      expected.push(JSON.stringify([at, id]));
    }
    await f.emit('other', f.now, 'n', 'tenant-b');
    const order = expected
      .map((value) => JSON.parse(value) as [number, string])
      .sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? 1 : -1))
      .map(([, id]) => id);
    const got = await f.pages(5);
    expect(got.slice(0, -1).every((page) => page.length === 5)).toBe(true);
    expect(got.flat()).toEqual(order);
    // A window is honoured by the position read as by the window read.
    const windowed = await f.pages(4, { fromMs: f.now - 3000, toMs: f.now - 1000 });
    expect(windowed.flat()).toEqual(order.slice(3, 12));
  });

  it('reads and counts a scope the window read refuses for its size', async () => {
    const f = await fixture();
    const note = 'x'.repeat(700 * 1024);
    for (let i = 0; i < 8; i++) await f.emit(`big-${i}`, f.now - i, note);
    const scope = { tenantId: 'tenant-a', sourceDataset: DATASET, now: f.now };
    await expect(readLogIcebergDataset(f.env, scope)).rejects.toThrow(/budget_exceeded/);
    const got = await f.pages(1000);
    // The byte ceiling cut the pages; no page was refused and no row was lost.
    expect(got.length).toBeGreaterThan(1);
    expect(got.every((page) => page.length >= 1)).toBe(true);
    expect(got.flat()).toEqual(Array.from({ length: 8 }, (_, i) => `big-${i}`));
    expect(700 * 1024 * 8).toBeGreaterThan(LOG_ICEBERG_STAGING_PAGE_BYTES);
    expect(await countLogIcebergDataset(f.env, scope)).toMatchObject({
      count: 8,
      atLeast: false,
      hasArchive: false,
      consistency: 'local_hot_only',
    });
  });

  it('refuses a cursor of another engine and an id order SQL and the caller may disagree on', async () => {
    const f = await fixture();
    await f.emit('plain', f.now);
    const input = {
      tenantId: 'tenant-a',
      sourceDataset: DATASET,
      now: f.now,
      limit: 10,
      timestamp: TIMESTAMP,
    };
    for (const snapshotId of ['0', '123456789', 'r2sql.abc'])
      await expect(
        readLogIcebergNewestFirstPage(f.env, { ...input, snapshotId })
      ).rejects.toBeInstanceOf(LogIcebergSnapshotExpiredError);
    await f.emit('イベント', f.now - 1);
    await expect(readLogIcebergNewestFirstPage(f.env, input)).rejects.toBeInstanceOf(
      LogIcebergOrderMismatchError
    );
  });

  it('stays out of the way when switched off and for a dataset whose view time is not event_at', async () => {
    const f = await fixture();
    await f.emit('plain', f.now);
    const input = {
      tenantId: 'tenant-a',
      sourceDataset: DATASET,
      now: f.now,
      limit: 10,
      timestamp: TIMESTAMP,
    };
    expect(
      await readLogIcebergNewestFirstPage(
        { ...f.env, AUTHRIM_LOG_ARCHIVE_NEWEST_FIRST: 'off' },
        input
      )
    ).toBeNull();
    expect(
      await readLogIcebergNewestFirstPage(f.env, {
        ...input,
        sourceDataset: 'core.operational_logs',
      })
    ).toBeNull();
  });
});
