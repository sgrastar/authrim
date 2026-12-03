import { describe, expect, it, vi } from 'vitest';
import { AdminAuditLogRepository } from '../admin-audit-log';

function repo() {
  const queryOne = vi.fn(async () => ({ count: 120 }));
  const query = vi.fn(async () => [] as Record<string, unknown>[]);
  const adapter = { queryOne, query } as never;
  return { repository: new AdminAuditLogRepository(adapter), queryOne, query };
}

describe('AdminAuditLogRepository.searchAuditLogs total', () => {
  it('counts by default', async () => {
    const { repository, queryOne } = repo();
    const result = await repository.searchAuditLogs({ tenant_id: 't' }, { page: 1, limit: 50 });
    expect(queryOne).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ total: 120, totalPages: 3, hasNext: true });
  });

  it('skips the COUNT when asked, and still reads the page', async () => {
    const { repository, queryOne, query } = repo();
    const result = await repository.searchAuditLogs(
      { tenant_id: 't' },
      { page: 1, limit: 50, includeTotal: false }
    );
    expect(queryOne).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ items: [], total: 0, totalPages: 0, hasNext: false });
  });
});
