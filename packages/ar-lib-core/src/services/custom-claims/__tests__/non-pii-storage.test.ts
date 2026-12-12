import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db';
import {
  CustomFieldAccountRemovedError,
  deleteUserCustomFieldValue,
  upsertUserCustomFieldValue,
} from '../non-pii-storage';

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

describe('non-pii-storage', () => {
  it('updates custom_fields_json with optimistic version CAS and emits custom_profile webhook for published user accounts', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce({
      id: 'account:user-1',
      account_type: 'user',
      lifecycle_state: 'active',
      registration_state: 'registered',
      directory_publication_state: 'active',
      custom_fields_json: '{}',
      version: 3,
    });
    vi.mocked(adapter.batch).mockResolvedValueOnce([
      { success: true, rowsAffected: 1 },
      { success: true, rowsAffected: 1 },
    ]);

    await upsertUserCustomFieldValue({
      adapter,
      userId: 'user-1',
      tenantId: 'tenant-1',
      fieldName: 'department',
      fieldValue: 'Sales',
      fieldType: 'string',
    });

    expect(adapter.batch).toHaveBeenCalledTimes(1);
    const [statements, options] = vi.mocked(adapter.batch).mock.calls[0];
    expect(options).toEqual({ retry: false });
    expect(statements[0].sql).toContain('UPDATE identity_accounts');
    expect(statements[0].sql).toContain("lifecycle_state NOT IN ('deleting', 'deleted')");
    expect(statements[0].params).toEqual([
      JSON.stringify({ department: { value: 'Sales', type: 'string' } }),
      4,
      'tenant-1',
      'account:user-1',
      3,
    ]);
    expect(statements[1].sql).toContain('INSERT INTO core_event_outbox');
    expect(statements[1].sql).toContain("'account_webhook'");
    expect(JSON.parse(String(statements[1].params?.[3]))).toMatchObject({
      user_id: 'user-1',
      event_type: 'account.updated',
      changed_field: 'custom_profile',
    });
  });

  it('skips webhook outbox when stored custom fields did not change', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce({
      id: 'account:user-1',
      account_type: 'user',
      lifecycle_state: 'active',
      registration_state: 'registered',
      directory_publication_state: 'active',
      custom_fields_json: JSON.stringify({ department: { value: 'Sales', type: 'string' } }),
      version: 2,
    });
    vi.mocked(adapter.execute).mockResolvedValueOnce({ success: true, rowsAffected: 1 });

    await upsertUserCustomFieldValue({
      adapter,
      userId: 'user-1',
      tenantId: 'tenant-1',
      fieldName: 'department',
      fieldValue: 'Sales',
      fieldType: 'string',
    });

    expect(adapter.batch).not.toHaveBeenCalled();
    expect(adapter.execute).toHaveBeenCalledTimes(1);
  });

  it('retries CAS when a concurrent writer updates version first', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne)
      .mockResolvedValueOnce({
        id: 'account:user-1',
        account_type: 'user',
        lifecycle_state: 'active',
        registration_state: 'registered',
        directory_publication_state: 'pending',
        custom_fields_json: '{}',
        version: 1,
      })
      .mockResolvedValueOnce({
        id: 'account:user-1',
        account_type: 'user',
        lifecycle_state: 'active',
        registration_state: 'registered',
        directory_publication_state: 'pending',
        custom_fields_json: JSON.stringify({ title: { value: 'Staff', type: 'string' } }),
        version: 2,
      });
    vi.mocked(adapter.execute)
      .mockResolvedValueOnce({ success: true, rowsAffected: 0 })
      .mockResolvedValueOnce({ success: true, rowsAffected: 1 });

    await upsertUserCustomFieldValue({
      adapter,
      userId: 'user-1',
      tenantId: 'tenant-1',
      fieldName: 'department',
      fieldValue: 'Sales',
      fieldType: 'string',
    });

    expect(adapter.execute).toHaveBeenCalledTimes(2);
    expect(vi.mocked(adapter.execute).mock.calls[1][1]).toEqual([
      JSON.stringify({
        department: { value: 'Sales', type: 'string' },
        title: { value: 'Staff', type: 'string' },
      }),
      3,
      'tenant-1',
      'account:user-1',
      2,
    ]);
  });

  it('throws when no account exists for an upsert, and returns false on delete', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.queryOne).mockResolvedValueOnce(null);

    await expect(
      upsertUserCustomFieldValue({
        adapter,
        userId: 'user-1',
        tenantId: 'tenant-1',
        fieldName: 'department',
        fieldValue: 'Sales',
        fieldType: 'string',
      })
    ).rejects.toThrow('custom_field_account_not_found');

    vi.mocked(adapter.queryOne).mockResolvedValueOnce(null);
    await expect(
      deleteUserCustomFieldValue({
        adapter,
        userId: 'user-1',
        tenantId: 'tenant-1',
        fieldName: 'department',
      })
    ).resolves.toBe(false);
  });

  it('refuses writes for an account being deleted or already deleted without using FOR SHARE', async () => {
    const adapter = createMockAdapter();
    vi.mocked(adapter.getType).mockReturnValue('postgres');
    for (const lifecycle_state of ['deleting', 'deleted']) {
      vi.mocked(adapter.queryOne).mockResolvedValueOnce({
        id: 'account:user-1',
        account_type: 'user',
        lifecycle_state,
        registration_state: 'registered',
        directory_publication_state: 'disabled',
        custom_fields_json: '{}',
        version: 5,
      });

      await expect(
        upsertUserCustomFieldValue({
          adapter,
          userId: 'user-1',
          tenantId: 'tenant-1',
          fieldName: 'department',
          fieldValue: 'Sales',
          fieldType: 'string',
        })
      ).rejects.toBeInstanceOf(CustomFieldAccountRemovedError);
    }

    expect(adapter.execute).not.toHaveBeenCalled();
    expect(adapter.batch).not.toHaveBeenCalled();
    expect(String(vi.mocked(adapter.queryOne).mock.calls[0][0])).not.toContain('FOR SHARE');
  });
});
