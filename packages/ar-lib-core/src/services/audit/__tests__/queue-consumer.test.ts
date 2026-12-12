import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db';
import { cleanupExpiredTenantEventLogs, cleanupExpiredGlobalPIILogs } from '../queue-consumer';

function createMockAdapter(rowsAffected: number): DatabaseAdapter {
  return {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn().mockResolvedValue({
      success: true,
      rowsAffected,
    }),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  };
}

describe('audit queue consumer cleanup helpers', () => {
  it('accepts a DatabaseAdapter source for event log cleanup', async () => {
    const adapter = createMockAdapter(3);

    const deleted = await cleanupExpiredTenantEventLogs(adapter, 'tenant-1', 25);

    expect(deleted).toBe(3);
    expect(adapter.execute).toHaveBeenCalledWith(
      `DELETE FROM core_audit_events
     WHERE id IN (
       SELECT id
       FROM core_audit_events
       WHERE retention_until IS NOT NULL AND retention_until < ? AND tenant_id = ?
       ORDER BY retention_until ASC, created_at ASC, id ASC
       LIMIT ?
     )`,
      [expect.any(Number), 'tenant-1', 25]
    );
  });

  it('accepts a DatabaseAdapter source for pii log cleanup', async () => {
    const adapter = createMockAdapter(7);

    const deleted = await cleanupExpiredGlobalPIILogs(adapter, 50);

    expect(deleted).toBe(7);
    expect(adapter.execute).toHaveBeenCalledWith(
      `DELETE FROM pii_audit_events
      WHERE id IN (
        SELECT id FROM pii_audit_events
         WHERE event_kind = 'pii_change' AND retention_until < ?
         ORDER BY retention_until ASC, created_at ASC, id ASC
         LIMIT ?
      )`,
      [expect.any(Number), 50]
    );
  });
});
