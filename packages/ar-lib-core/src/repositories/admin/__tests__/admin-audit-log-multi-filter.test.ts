import { describe, expect, it, vi } from 'vitest';
import { AdminAuditLogRepository } from '../admin-audit-log';

function repo() {
  const queryOne = vi.fn(async () => ({ count: 0 }));
  const query = vi.fn(async () => [] as Record<string, unknown>[]);
  return { repository: new AdminAuditLogRepository({ queryOne, query } as never), query };
}

describe('AdminAuditLogRepository.searchAuditLogs several values', () => {
  it('keeps a single value as an equality', async () => {
    const { repository, query } = repo();
    await repository.searchAuditLogs({ tenant_id: 't', action: 'a.x', result: 'failure' });
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('aal.action = ?');
    expect(sql).toContain('aal.result = ?');
    expect(params.slice(0, 3)).toEqual(['t', 'a.x', 'failure']);
  });

  it('matches any of several values for action, result and severity', async () => {
    const { repository, query } = repo();
    await repository.searchAuditLogs({
      tenant_id: 't',
      action: ['a.x', 'b.y'],
      result: ['success', 'failure'],
      severity: ['warn', 'error'],
    });
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('aal.action IN (?, ?)');
    expect(sql).toContain('aal.result IN (?, ?)');
    expect(sql).toContain('aal.severity IN (?, ?)');
    expect(params.slice(0, 7)).toEqual(['t', 'a.x', 'b.y', 'success', 'failure', 'warn', 'error']);
  });

  it('ignores an empty list', async () => {
    const { repository, query } = repo();
    await repository.searchAuditLogs({ tenant_id: 't', action: [] });
    // No action filter (the default view's own `action NOT IN` is not one).
    expect((query.mock.calls[0] as unknown as [string])[0]).not.toMatch(/aal\.action (=|IN)/);
  });

  it('leaves the lifecycle protocol records out after the filters, unless asked for them', async () => {
    const { repository, query } = repo();
    await repository.searchAuditLogs({ tenant_id: 't', action: 'a.x' });
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('aal.id NOT LIKE ?');
    expect(sql).toContain('aal.action NOT IN (?, ?)');
    expect(params.slice(0, 5)).toEqual([
      't',
      'a.x',
      'account-lifecycle-intent:%',
      'user.deleted.finalized',
      'user.anonymized.finalized',
    ]);
    await repository.searchAuditLogs({ tenant_id: 't', include_internal: true });
    expect((query.mock.calls[1] as unknown as [string])[0]).not.toContain('NOT');
  });
});
