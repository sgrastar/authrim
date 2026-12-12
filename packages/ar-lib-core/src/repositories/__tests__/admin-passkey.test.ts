import { describe, expect, it, vi } from 'vitest';
import { AdminPasskeyNotFirstError, AdminPasskeyRepository } from '../admin/admin-passkey';
import type { DatabaseAdapter, ExecuteResult, TransactionContext } from '../../db/adapter';

function createAdapter(rowsAffected: number): DatabaseAdapter & {
  execute: ReturnType<typeof vi.fn>;
} {
  const executeResult: ExecuteResult = { rowsAffected, success: true };
  return {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn().mockResolvedValue(executeResult),
    transaction: vi.fn(async <T>(fn: (tx: TransactionContext) => Promise<T>) =>
      fn({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() })
    ),
    batch: vi.fn(),
    healthCheck: vi.fn(),
  } as unknown as DatabaseAdapter & { execute: ReturnType<typeof vi.fn> };
}

describe('AdminPasskeyRepository', () => {
  it('deletes a passkey with an atomic last-key guard', async () => {
    const adapter = createAdapter(1);
    const repository = new AdminPasskeyRepository(adapter);

    await expect(
      repository.deletePasskeyIfUserHasAnother('passkey-a', 'admin-user-a')
    ).resolves.toBe(true);

    expect(adapter.execute).toHaveBeenCalledWith(expect.stringContaining('EXISTS'), [
      'passkey-a',
      'admin-user-a',
      'admin-user-a',
      'passkey-a',
    ]);
    expect(adapter.execute.mock.calls[0][0]).toContain('id <> ?');
  });

  it('inserts a first passkey only while the admin has none', async () => {
    const adapter = createAdapter(1);
    const repository = new AdminPasskeyRepository(adapter);
    const input = { admin_user_id: 'admin-user-a', credential_id: 'cred-a', public_key: 'pk' };

    await repository.createPasskey(input, { onlyIfFirst: true });

    const [sql, params] = adapter.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain(
      "NOT EXISTS (SELECT 1 FROM admin_credentials WHERE admin_user_id = ? AND factor_role = 'primary_passkey' AND status = 'active')"
    );
    expect(params.at(-1)).toBe('admin-user-a');
  });

  it('updates only counter and last_used_at in updateCounter for standby column-grant compatibility', async () => {
    const adapter = createAdapter(1);
    const repository = new AdminPasskeyRepository(adapter);

    await expect(repository.updateCounter('passkey-a', 5)).resolves.toBe(true);

    const [sql] = adapter.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('UPDATE admin_credentials SET counter = ?, last_used_at = ?');
    expect(sql).not.toContain('updated_at');
  });

  it('reports a first-passkey insert that lost to another registration', async () => {
    const adapter = createAdapter(0);
    (adapter.query as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'passkey-b', admin_user_id: 'admin-user-a', credential_id: 'cred-b' },
    ]);
    const repository = new AdminPasskeyRepository(adapter);

    await expect(
      repository.createPasskey(
        { admin_user_id: 'admin-user-a', credential_id: 'cred-a', public_key: 'pk' },
        { onlyIfFirst: true }
      )
    ).rejects.toBeInstanceOf(AdminPasskeyNotFirstError);
  });

  it('returns false when the conditional delete affects no rows', async () => {
    const adapter = createAdapter(0);
    const repository = new AdminPasskeyRepository(adapter);

    await expect(
      repository.deletePasskeyIfUserHasAnother('passkey-a', 'admin-user-a')
    ).resolves.toBe(false);
  });
});
