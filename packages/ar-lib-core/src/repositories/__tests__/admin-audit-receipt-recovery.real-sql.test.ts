/**
 * D1: an admin audit record stored in the log store whose receipt failed to land is recovered
 * from that record on the next commit under the same ID (never written again with new content).
 */
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
}

const emitted = vi.hoisted(() => ({ calls: 0, db: null as Sqlite | null }));

vi.mock('../../services/log-iceberg-emitter', async (original) => ({
  ...(await original<typeof import('../../services/log-iceberg-emitter')>()),
  emitLogIcebergRow: async (_env: unknown, write: { row: { id: string; created_at: number } }) => {
    emitted.calls += 1;
    const hmac = String(write.row.created_at).padStart(64, '0');
    // The log store refuses different content under an ID it holds.
    const held = emitted
      .db!.prepare('SELECT payload_hmac FROM log_iceberg_records WHERE event_id = ?')
      .get(write.row.id) as { payload_hmac: string } | undefined;
    if (held && held.payload_hmac !== hmac) throw new Error('log_iceberg_event_id_collision');
    emitted
      .db!.prepare(
        `INSERT OR IGNORE INTO log_iceberg_records (id, record_kind, tenant_id, source_dataset, event_id, payload_hmac, event_at)
       VALUES (?, 'record', 'tenant-a', 'admin.admin_audit_log', ?, ?, ?)`
      )
      .run(`r:${write.row.id}`, write.row.id, hmac, write.row.created_at);
    return {
      event_id: write.row.id,
      source_dataset: 'admin.admin_audit_log',
      payload_hmac: hmac,
      event_at: write.row.created_at,
    };
  },
}));

const { AdminAuditLogRepository } = await import('../admin/admin-audit-log');

describe('admin audit receipt recovery (D1)', () => {
  it('recovers the receipt of a record stored before a crash, with its original content', async () => {
    const db = new DatabaseSync(':memory:') as Sqlite;
    emitted.db = db;
    db.exec(`
      CREATE TABLE admin_audit_log (id TEXT PRIMARY KEY, tenant_id TEXT, event_kind TEXT,
        action TEXT, result TEXT, receipt_hmac TEXT, created_at INTEGER);
      CREATE TABLE log_iceberg_records (id TEXT PRIMARY KEY, record_kind TEXT, tenant_id TEXT,
        source_dataset TEXT, event_id TEXT, payload_hmac TEXT, event_at INTEGER);
    `);
    let failReceipt = true;
    const adapter = {
      queryOne: async (sql: string, params: unknown[] = []) =>
        db.prepare(sql).get(...params) ?? null,
      execute: async (sql: string, params: unknown[] = []) => {
        if (failReceipt && sql.includes('INSERT INTO admin_audit_log')) {
          failReceipt = false;
          throw new Error('crash_before_receipt');
        }
        return { success: true, rowsAffected: Number(db.prepare(sql).run(...params).changes) };
      },
      getType: () => 'd1',
    } as unknown as DatabaseAdapter;
    const repository = new AdminAuditLogRepository(adapter, {});
    const input = (createdAt: number) => ({
      id: 'account-lifecycle-outcome:u:1',
      tenant_id: 'tenant-a',
      action: 'user.suspended',
      result: 'success' as const,
      created_at: createdAt,
    });
    await expect(repository.commitAuditLogWithReceipt(input(1_000))).rejects.toThrow(
      'crash_before_receipt'
    );
    // The reconciler writes the same outcome ID later, with different content: the record kept
    // is the earlier one, reported as existing (its content is not this input's).
    await expect(repository.commitAuditLogWithReceiptReporting(input(2_000))).resolves.toEqual({
      id: 'account-lifecycle-outcome:u:1',
      stored: 'existing',
    });
    expect(emitted.calls).toBe(1);
    // A record written by this commit is reported as written.
    await expect(
      repository.commitAuditLogWithReceiptReporting({
        ...input(3_000),
        id: 'account-lifecycle-outcome:u:2',
      })
    ).resolves.toEqual({ id: 'account-lifecycle-outcome:u:2', stored: 'written' });
    expect(emitted.calls).toBe(2);
    expect(
      db
        .prepare("SELECT receipt_hmac, created_at FROM admin_audit_log WHERE event_kind='receipt'")
        .get()
    ).toEqual({ receipt_hmac: String(1_000).padStart(64, '0'), created_at: 1_000 });
  });
});
