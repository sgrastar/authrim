import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db';
import { AnonymizationService } from '../anonymization';

function createMockAdapter(): DatabaseAdapter {
  return {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  };
}

describe('AnonymizationService', () => {
  it('returns an existing anonymized ID without inserting', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce({ anonymized_user_id: 'anon-existing' });

    const service = new AnonymizationService(adapter);
    const result = await service.getAnonymizedUserId('tenant-1', 'user-1');

    expect(result).toBe('anon-existing');
    expect(adapter.execute).not.toHaveBeenCalled();
  });

  it('treats UNIQUE constraint errors as expected insert races', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ anonymized_user_id: 'anon-raced' });
    // The mapping is written in one batch with the PII anchor (K1).
    vi.mocked(adapter.batch).mockRejectedValueOnce(new Error('UNIQUE constraint failed'));

    const service = new AnonymizationService(adapter);
    const result = await service.getAnonymizedUserId('tenant-1', 'user-2');

    expect(result).toBe('anon-raced');
    expect(adapter.batch).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          sql: expect.stringContaining('INSERT INTO account_pii_records') as unknown,
        }),
        expect.objectContaining({
          sql: expect.stringContaining('INSERT INTO pii_erasure_tombstones') as unknown,
          params: expect.arrayContaining(['tenant-1', 'user-2']) as unknown,
        }),
      ],
      { retry: false }
    );
    expect(adapter.execute).not.toHaveBeenCalled();
  });
});
