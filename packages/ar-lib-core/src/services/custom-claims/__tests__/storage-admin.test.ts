import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db';
import {
  countUsersWithNonPiiCustomClaimData,
  countUsersWithPiiCustomClaimData,
  listNonPiiFieldUsage,
  countUsersWithNonPiiFieldData,
  countUsersWithPiiFieldData,
  deleteStoredCustomClaimData,
  renameStoredCustomClaimData,
} from '../storage-admin';

function createMockAdapter(): DatabaseAdapter {
  return {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn().mockResolvedValue({ success: true, rowsAffected: 1 }),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  };
}

describe('storage-admin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns non-PII counts and field usage', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.query)
      .mockResolvedValueOnce([{ count: 3 }])
      .mockResolvedValueOnce([
        {
          user_id: 'u1',
          custom_fields_json: JSON.stringify({ department: 'Sales', title: 'Lead' }),
        },
        {
          user_id: 'u2',
          custom_fields_json: JSON.stringify({ department: 'Engineering' }),
        },
      ])
      .mockResolvedValueOnce([
        {
          user_id: 'u1',
          custom_fields_json: JSON.stringify({ department: 'Sales', title: 'Lead' }),
        },
        {
          user_id: 'u2',
          custom_fields_json: JSON.stringify({ department: 'Engineering' }),
        },
      ]);

    await expect(countUsersWithNonPiiCustomClaimData(adapter, 'tenant-1')).resolves.toBe(3);
    await expect(listNonPiiFieldUsage(adapter, 'tenant-1')).resolves.toEqual([
      { fieldName: 'department', count: 2 },
      { fieldName: 'title', count: 1 },
    ]);
    await expect(countUsersWithNonPiiFieldData(adapter, 'tenant-1', 'department')).resolves.toBe(2);
  });

  it('returns approximate PII user counts', async () => {
    const piiAdapter = createMockAdapter();
    vi.mocked(piiAdapter.query).mockResolvedValueOnce([{ count: 7 }]);

    await expect(countUsersWithPiiCustomClaimData(piiAdapter, 'tenant-1')).resolves.toBe(7);
  });

  it('counts PII users for one field-level value key', async () => {
    const piiAdapter = createMockAdapter();
    vi.mocked(piiAdapter.query).mockResolvedValueOnce([
      { user_id: 'u1', custom_attributes_json: JSON.stringify({ tax_id: 'TX-1' }) },
      { user_id: 'u2', custom_attributes_json: JSON.stringify({ tax_id: 'TX-2', other: 'v' }) },
      { user_id: 'u3', custom_attributes_json: JSON.stringify({ other: 'v' }) },
    ]);

    await expect(countUsersWithPiiFieldData(piiAdapter, 'tenant-1', 'tax_id')).resolves.toBe(2);
    expect(piiAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM account_pii_records'),
      ['tenant-1', '']
    );
  });

  it('deletes non-PII field storage via shared helper', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.query).mockResolvedValueOnce([
      {
        id: 'account:u1',
        user_id: 'u1',
        custom_fields_json: JSON.stringify({ department: 'Sales', title: 'Lead' }),
      },
      {
        id: 'account:u2',
        user_id: 'u2',
        custom_fields_json: JSON.stringify({ title: 'Staff' }),
      },
    ]);

    const result = await deleteStoredCustomClaimData({
      db: adapter,
      tenantId: 'tenant-1',
      fieldKey: 'department',
      isPii: false,
    });

    expect(result).toEqual({
      affectedUsers: 1,
      processedUsers: 2,
      failedUsers: 0,
    });
    // A CAS on the value read, refused for an account being deleted or deleted.
    expect(adapter.execute).toHaveBeenCalledWith(
      expect.stringMatching(
        /UPDATE identity_accounts[\s\S]*custom_fields_json = \?[\s\S]*AND custom_fields_json = \?[\s\S]*lifecycle_state NOT IN \('deleting', 'deleted'\)/
      ),
      [
        JSON.stringify({ title: { value: 'Lead', type: 'string' } }),
        'tenant-1',
        'account:u1',
        JSON.stringify({ department: 'Sales', title: 'Lead' }),
      ]
    );
  });

  it('renames PII field storage and tracks failures', async () => {
    const coreAdapter = createMockAdapter();
    const piiAdapter = createMockAdapter();
    vi.mocked(piiAdapter.query)
      .mockResolvedValueOnce([
        {
          account_id: 'account:user-1',
          user_id: 'user-1',
          custom_attributes_json: '{"old_key":"value"}',
        },
        { account_id: 'account:user-2', user_id: 'user-2', custom_attributes_json: '{bad-json' },
      ])
      .mockResolvedValueOnce([]);

    const result = await renameStoredCustomClaimData({
      db: coreAdapter,
      dbPii: piiAdapter,
      tenantId: 'tenant-1',
      oldKey: 'old_key',
      newKey: 'new_key',
      isPii: true,
      updatedAt: 123,
      piiBatchSize: 10,
    });

    expect(result).toEqual({
      affectedUsers: 1,
      processedUsers: 2,
      failedUsers: 1,
    });
    expect(piiAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE account_pii_records'),
      [JSON.stringify({ new_key: 'value' }), 123, 'tenant-1', 'account:user-1']
    );
  });
});
