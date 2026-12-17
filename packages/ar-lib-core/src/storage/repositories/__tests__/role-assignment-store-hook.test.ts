import { describe, expect, it, vi } from 'vitest';
import type { IStorageAdapter } from '../../interfaces';
import { RoleAssignmentStore } from '../role-assignment-store';

const existing = {
  id: 'ra-1',
  tenant_id: 'tenant-a',
  subject_id: 'user-1',
  role_id: 'role-reader',
  scope_type: 'global',
  scope_target: '',
  expires_at: null,
  assigned_by: 'admin-1',
  metadata_json: null,
  created_at: 100,
  updated_at: 100,
};

function adapter(rows: unknown[] = [existing]) {
  return {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    query: vi.fn().mockResolvedValue(rows),
    execute: vi.fn().mockResolvedValue({ success: true }),
  } as unknown as IStorageAdapter;
}

describe('RoleAssignmentStore change hook (end-user credential re-evaluation)', () => {
  it('names the subject after an update and a delete', async () => {
    const hook = vi.fn().mockResolvedValue(undefined);
    const store = new RoleAssignmentStore(adapter(), hook);
    await store.updateRoleAssignment('tenant-a', 'ra-1', { scope_target: 'x' });
    await store.deleteRoleAssignment('tenant-a', 'ra-1');
    expect(hook.mock.calls).toEqual([
      ['tenant-a', 'user-1'],
      ['tenant-a', 'user-1'],
    ]);
  });

  it('reads nothing extra on delete when nobody listens, and skips a delete of a missing row', async () => {
    const plain = adapter();
    await new RoleAssignmentStore(plain).deleteRoleAssignment('tenant-a', 'ra-1');
    expect(plain.query).not.toHaveBeenCalled();
    const hook = vi.fn();
    await new RoleAssignmentStore(adapter([]), hook).deleteRoleAssignment('tenant-a', 'gone');
    expect(hook).not.toHaveBeenCalled();
  });

  it('the write has happened when the hook runs', async () => {
    const order: string[] = [];
    const store = adapter();
    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    (store.execute as ReturnType<typeof vi.fn>).mockImplementation(() => {
      order.push('write');
      return Promise.resolve({ success: true });
    });
    await new RoleAssignmentStore(store, () => {
      order.push('hook');
      return Promise.resolve();
    }).deleteRoleAssignment('tenant-a', 'ra-1');
    expect(order).toEqual(['write', 'hook']);
  });
});
