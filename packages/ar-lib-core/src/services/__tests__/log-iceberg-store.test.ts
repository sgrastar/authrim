import { consolidatedAdminLogSchemaSql } from './log-iceberg-test-fixture';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { buildLogIcebergRecord } from '../log-iceberg-record';
import type { LogIcebergConfig } from '../log-iceberg-config';
import { SqlLogIcebergRecordStore, type LogIcebergStagedHead } from '../log-iceberg-store';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg/schema';

const now = 1_800_000_000_000;
const config: LogIcebergConfig = {
  mode: 'scheduled',
  generation: 'new-generation',
  schemaVersion: 1,
  activatedAt: now,
  accountId: 'a'.repeat(32),
  bucket: 'logs',
  warehouse: `${'a'.repeat(32)}_logs`,
  catalogUri: `https://catalog.cloudflarestorage.com/${'a'.repeat(32)}/logs`,
  namespace: 'authrim',
  table: 'logs_v1',
  tableUuid: 'f644e0fa-a8d7-4976-bcd7-1520bc0f8d9b',
  physicalFingerprint: 'f'.repeat(64),
  dbRetentionDays: 7,
  exportIntervalMinutes: 10,
};
const keys = { rootKeyHex: 'ab'.repeat(32), keyVersion: 1, contentHmacKeyHex: 'cd'.repeat(32) };
const scope = { tenantId: 'tenant-a', tenantKey: 'key-a', sourceDataset: 'core.audit_log', now };
const makeRecord = (
  id = 'event-1',
  body: Record<string, unknown> = { id, email: 'private@example.invalid' }
) =>
  buildLogIcebergRecord(
    config,
    {
      eventId: id,
      tenantKey: scope.tenantKey,
      sourceDataset: scope.sourceDataset,
      logType: 'audit',
      eventAt: now - 1000,
      ingestedAt: now,
      expiresAt: now + 1000,
      body,
    },
    keys
  );

describe('new-generation encrypted DB staging (real SQL)', () => {
  let fixture: ReturnType<typeof sqliteAdapter>;
  let store: SqlLogIcebergRecordStore;
  beforeEach(() => {
    fixture = sqliteAdapter();
    fixture.db.exec(consolidatedAdminLogSchemaSql());
    store = new SqlLogIcebergRecordStore(fixture.adapter);
  });
  afterEach(() => {
    fixture.db.close();
  });

  it('stores a large encrypted envelope in bounded parts without plaintext or a legacy log INSERT', async () => {
    const record = await makeRecord('large', { value: '日本語'.repeat(220_000) });
    expect(record.detail_ciphertext.length).toBeGreaterThan(2_000_000);
    await store.put(scope.tenantId, record);
    const stored = fixture.db
      .prepare(
        "SELECT parts_json,part_count,header_json FROM log_iceberg_records WHERE record_kind='record'"
      )
      .get() as { parts_json?: string; part_count?: number; header_json?: string } | undefined;
    const parts = JSON.parse(String(stored?.parts_json ?? '[]')) as string[];
    const maxPartBytes = Math.max(...parts.map((p) => new TextEncoder().encode(p).byteLength));
    expect(maxPartBytes).toBeLessThanOrEqual(65536);
    expect(parts.length).toBeGreaterThan(30);
    expect(stored?.part_count).toBe(parts.length);
    expect(await store.readTenant(scope)).toEqual([record]);
    expect(fixture.db.prepare('SELECT COUNT(*) AS n FROM core_audit_events').get()?.n).toBe(0);
    expect(stored?.header_json).not.toContain('日本語');
    expect(stored?.header_json).not.toContain('private@example.invalid');
  });

  it('counts the tenant rows in pages without reading a body', async () => {
    for (const id of ['event-1', 'event-2', 'event-3'])
      await store.put(scope.tenantId, await makeRecord(id, { id, value: 'x'.repeat(50_000) }));
    const pages: LogArchiveRecord[][] = [];
    await store.countTenant(scope, (rows) => {
      pages.push([...rows]);
    });
    expect(pages).toHaveLength(1);
    const rows = pages[0];
    expect(rows.map((row) => row.event_id).sort()).toEqual(['event-1', 'event-2', 'event-3']);
    // The header's own values are returned; only the detail is a placeholder.
    const full = (await store.readTenant(scope)).find((row) => row.event_id === 'event-2');
    const counted = rows.find((row) => row.event_id === 'event-2');
    expect(counted).toEqual({ ...full, detail_ciphertext: 'position-only' });
    // A visitor that returns false stops the stream.
    let delivered = 0;
    await store.countTenant(scope, (page) => {
      delivered += page.length;
      return false;
    });
    expect(delivered).toBe(3);
    // The window applies as it does to a read.
    const windowed: string[] = [];
    await store.countTenant({ ...scope, eventId: 'event-3' }, (page) => {
      windowed.push(...page.map((row) => row.event_id));
    });
    expect(windowed).toEqual(['event-3']);
  });

  it('retains the first immutable envelope on an identical retry with another nonce', async () => {
    const first = await makeRecord();
    const retry = await makeRecord();
    expect(first.detail_ciphertext).not.toBe(retry.detail_ciphertext);
    await store.put(scope.tenantId, first);
    await store.put(scope.tenantId, retry);
    expect(await store.readTenant(scope)).toEqual([first]);
    expect(
      fixture.db
        .prepare("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record'")
        .get()?.n
    ).toBe(1);
  });

  it('rejects the same logical event with different content without overwriting the first one', async () => {
    const first = await makeRecord();
    await store.put(scope.tenantId, first);
    await expect(
      store.put(scope.tenantId, await makeRecord('event-1', { changed: true }))
    ).rejects.toThrow('log_iceberg_event_id_collision');
    expect(await store.readTenant(scope)).toEqual([first]);
  });

  it('rolls the record and receipt back together when multi-part record insertion fails', async () => {
    fixture.db.exec(`CREATE TRIGGER reject_second_part BEFORE INSERT ON log_iceberg_records
      WHEN NEW.record_kind='record' AND NEW.part_count>1 BEGIN SELECT RAISE(ABORT,'part write failed'); END`);
    await expect(
      store.put(scope.tenantId, await makeRecord('parts', { value: 'x'.repeat(100_000) }))
    ).rejects.toThrow('part write failed');
    expect(
      fixture.db
        .prepare("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record'")
        .get()?.n
    ).toBe(0);
    expect(
      fixture.db
        .prepare("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='event_receipt'")
        .get()?.n
    ).toBe(0);
  });

  it('enforces tenant, dataset, original expiry and event-time windows', async () => {
    const first = await makeRecord();
    await store.put(scope.tenantId, first);
    await store.put(
      scope.tenantId,
      await buildLogIcebergRecord(
        config,
        {
          eventId: 'no-expiry',
          tenantKey: scope.tenantKey,
          sourceDataset: scope.sourceDataset,
          logType: 'audit',
          eventAt: now - 1_000_000,
          ingestedAt: now,
          expiresAt: null,
          body: { id: 'no-expiry' },
        },
        keys
      )
    );
    expect(await store.readTenant({ ...scope, tenantId: 'tenant-b' })).toEqual([]);
    expect(await store.readTenant({ ...scope, tenantKey: 'key-b' })).toEqual([]);
    expect(await store.readTenant({ ...scope, sourceDataset: 'admin.admin_audit_log' })).toEqual(
      []
    );
    expect((await store.readTenant({ ...scope, now: now + 1000 })).map((r) => r.event_id)).toEqual([
      'no-expiry',
    ]);
    expect(
      (await store.readTenant({ ...scope, fromMs: now - 2000 })).map((r) => r.event_id)
    ).toEqual(['event-1']);
    expect((await store.readTenant({ ...scope, toMs: now - 5000 })).map((r) => r.event_id)).toEqual(
      ['no-expiry']
    );
  });

  it('fails when a body is incomplete while its source still exists', async () => {
    await store.put(scope.tenantId, await makeRecord());
    fixture.db.exec("UPDATE log_iceberg_records SET parts_json='[]' WHERE record_kind='record'");
    await expect(store.readTenant(scope)).rejects.toThrow('log_iceberg_staging_parts_missing');
  });

  it('defers a concurrently committed source to the subsequent cold read instead of returning an incomplete body', async () => {
    await store.put(scope.tenantId, await makeRecord());
    const heads = await fixture.adapter.query<LogIcebergStagedHead>(
      "SELECT * FROM log_iceberg_records WHERE record_kind='record'"
    );
    fixture.db.exec("DELETE FROM log_iceberg_records WHERE record_kind='record'");
    expect(await store.read(heads)).toEqual([]);
  });

  it('rejects an oversized result from small heads before loading headers or encrypted bodies', async () => {
    await store.put(scope.tenantId, await makeRecord('a'));
    await store.put(scope.tenantId, await makeRecord('b'));
    fixture.db.exec("UPDATE log_iceberg_records SET body_bytes=3000000 WHERE record_kind='record'");
    const queries = vi.spyOn(fixture.adapter, 'query');
    await expect(store.readTenant(scope)).rejects.toThrow('log_iceberg_staging_budget_exceeded');
    expect(queries.mock.calls).toHaveLength(1);
    expect(queries.mock.calls[0][0]).not.toContain('SELECT *');
    expect(queries.mock.calls[0][0]).not.toContain('parts_json');
  });
});
