import { describe, expect, it, vi } from 'vitest';

type Row = { id: string; name: string | null };
const adapterOf = (query: (sql: string, params?: unknown[]) => Promise<Row[]>) =>
  ({ query }) as unknown as Parameters<typeof loadAdminUserNames>[0];

import { loadAdminUserNames } from '../routes/admin-management/admin-audit';

describe('loadAdminUserNames', () => {
  it('looks each distinct admin up once, in one statement', async () => {
    const query = vi.fn(
      async (_sql: string, _params?: unknown[]): Promise<Row[]> => [{ id: 'a', name: 'Alice' }]
    );
    const names = await loadAdminUserNames(adapterOf(query), 't1', [
      'a',
      'a',
      null,
      undefined,
      'a',
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('id IN (?)'), ['t1', 'a']);
    expect(names.get('a')).toBe('Alice');
  });

  it('does not query when no row has an admin', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]): Promise<Row[]> => []);
    const names = await loadAdminUserNames(adapterOf(query), 't1', [null, undefined]);
    expect(query).not.toHaveBeenCalled();
    expect(names.size).toBe(0);
  });

  it('keeps a missing admin out of the map and splits past the bound-parameter limit', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `u${i}`);
    const query = vi.fn(
      async (_sql: string, params?: unknown[]): Promise<Row[]> =>
        (params ?? [])
          .slice(1)
          .filter((id) => id !== 'u7')
          .map((id) => ({ id: String(id), name: null }))
    );
    const names = await loadAdminUserNames(adapterOf(query), 't1', ids);
    expect(query.mock.calls.length).toBe(3);
    for (const call of query.mock.calls) expect((call[1] ?? []).length).toBeLessThanOrEqual(100);
    expect(names.has('u7')).toBe(false);
    expect(names.size).toBe(249);
  });
});
