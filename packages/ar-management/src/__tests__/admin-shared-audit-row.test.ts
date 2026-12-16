// writeAdminAuditRowOrThrow: the AWS admin Env (ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled) commits the
// record with its receipt in one batch, with no Control call; every other Env keeps the log store
// write (createAuditLog), and a malformed flag is refused before anything is written.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  createAuditLog: vi.fn(),
  commitAuditLogWithReceipt: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    requireAdminDatabaseAdapter: () => ({ getType: () => 'postgres' }),
    AdminAuditLogRepository: class {
      createAuditLog = mocks.createAuditLog;
      commitAuditLogWithReceipt = mocks.commitAuditLogWithReceipt;
    },
  };
});

import { writeAdminAuditRowOrThrow } from '../admin-shared';

const row = {
  id: 'audit-1',
  tenant_id: 'default',
  user_id: 'admin-1',
  action: 'user.created',
  resource: 'user',
  resource_id: 'user-1',
  ip_address: null,
  user_agent: null,
  created_at: 1,
} as unknown as Parameters<typeof writeAdminAuditRowOrThrow>[1];

beforeEach(() => {
  mocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  mocks.commitAuditLogWithReceipt.mockReset().mockResolvedValue('audit-1');
});

describe('writeAdminAuditRowOrThrow', () => {
  it('writes through the log store when the flag is absent (Cloudflare)', async () => {
    await expect(writeAdminAuditRowOrThrow({} as Env, row)).resolves.toBe('audit-1');
    expect(mocks.createAuditLog).toHaveBeenCalledWith(row);
    expect(mocks.commitAuditLogWithReceipt).not.toHaveBeenCalled();
  });

  it('commits the record with its receipt, and no log store write, when the flag is enabled', async () => {
    const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' } as unknown as Env;
    await expect(writeAdminAuditRowOrThrow(env, row)).resolves.toBe('audit-1');
    expect(mocks.commitAuditLogWithReceipt).toHaveBeenCalledWith(row);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it('throws a failed receipt commit, never swallowing it', async () => {
    mocks.commitAuditLogWithReceipt.mockRejectedValue(new Error('batch failed'));
    const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' } as unknown as Env;
    await expect(writeAdminAuditRowOrThrow(env, row)).rejects.toThrow('batch failed');
  });

  it('refuses any other flag value before writing', async () => {
    for (const value of ['disabled', '', 'ENABLED', 'true']) {
      const env = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: value } as unknown as Env;
      await expect(writeAdminAuditRowOrThrow(env, row)).rejects.toThrow(
        'settings_audit_co_commit_invalid'
      );
    }
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    expect(mocks.commitAuditLogWithReceipt).not.toHaveBeenCalled();
  });
});
