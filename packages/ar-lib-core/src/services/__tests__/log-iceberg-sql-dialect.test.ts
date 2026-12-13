import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareLogIcebergRowWrite } from '../log-iceberg-emitter';
import {
  LOG_ICEBERG_DB_NOW,
  LOG_ICEBERG_POSTGRES_DB_NOW,
  logIcebergDbNow,
} from '../log-iceberg-lease';
import { logIcebergRestoreWriteGuard } from '../log-iceberg-restore-hold';
import { SqlLogIcebergRecordStore } from '../log-iceberg-store';
import { adminAuditReceiptStatement } from '../admin-audit-receipts';
import type { DatabaseAdapter } from '../../db/adapter';
import { logProducerFixture } from './log-iceberg-producer-fixture';

vi.mock('@authrim/ar-lib-logging/iceberg/capabilities', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-logging/iceberg/capabilities')>()),
  LOG_ARCHIVE_IMPLEMENTED_MODES: ['scheduled', 'pipeline'],
}));

const dispose: (() => void)[] = [];
afterEach(() => {
  dispose.splice(0).forEach((close) => close());
});

describe('database clock and typed parameters per engine', () => {
  const adapter = (type: string) => ({ getType: () => type }) as unknown as DatabaseAdapter;

  it('keeps the D1/SQLite clock byte for byte and uses the server clock on PostgreSQL', () => {
    for (const type of ['d1', 'sqlite', 'mock'])
      expect(logIcebergDbNow(adapter(type))).toBe(LOG_ICEBERG_DB_NOW);
    expect(LOG_ICEBERG_DB_NOW).toBe("(CAST(strftime('%s','now') AS INTEGER)*1000)");
    for (const type of ['postgres', 'hyperdrive'])
      expect(logIcebergDbNow(adapter(type))).toBe(LOG_ICEBERG_POSTGRES_DB_NOW);
    const input = { id: 'r', tenantId: 't', hmac: 'h', generation: 'g', expiresAt: null };
    expect(logIcebergRestoreWriteGuard(input)).toEqual(
      logIcebergRestoreWriteGuard(input, LOG_ICEBERG_DB_NOW)
    );
  });

  it('builds the hot write and the receipt without SQLite-only SQL or untyped NULL tests on PostgreSQL', async () => {
    const f = await logProducerFixture('scheduled');
    dispose.push(() => f.db.close());
    const record = (
      await prepareLogIcebergRowWrite(f.env, f.adapter, {
        tenantId: 'tenant-a',
        sourceDataset: 'admin.admin_audit_log',
        logType: 'admin_audit',
        eventAt: f.now,
        expiresAt: null,
        ingestedAt: f.now,
        row: { id: 'audit-sql-1', tenant_id: 'tenant-a', action: 'user.update' },
      })
    ).record;
    const d1 = await new SqlLogIcebergRecordStore(adapter('d1')).preparePut('tenant-a', record);
    const pg = await new SqlLogIcebergRecordStore(adapter('postgres')).preparePut(
      'tenant-a',
      record
    );
    const statements = [...pg.statements, adminAuditReceiptStatement(record, 'tenant-a')];
    for (const { sql } of statements) {
      expect(sql).not.toMatch(/strftime|INSERT OR|json_extract|json_each|\browid\b|changes\(\)/u);
      // Every NULL test of a parameter is typed for PostgreSQL.
      expect(sql).not.toMatch(/(?<!CAST\()\?\s+IS\s+(NOT\s+)?NULL/u);
    }
    expect(pg.statements.every(({ sql }) => sql.includes(LOG_ICEBERG_POSTGRES_DB_NOW))).toBe(true);
    // D1 differs only by its clock; parameters are identical.
    expect(
      d1.statements.map(({ sql }) =>
        sql.split(LOG_ICEBERG_DB_NOW).join(LOG_ICEBERG_POSTGRES_DB_NOW)
      )
    ).toEqual(pg.statements.map(({ sql }) => sql));
    expect(d1.statements.map(({ params }) => params)).toEqual(
      pg.statements.map(({ params }) => params)
    );
  });
});
