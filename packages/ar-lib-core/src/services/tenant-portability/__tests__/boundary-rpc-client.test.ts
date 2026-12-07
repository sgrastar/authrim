import { expect, it, vi } from 'vitest';
import { createTenantBackupBoundaryRpcClient } from '../boundary-rpc-client';
import type {
  TenantBackupBoundaryRequest,
  TenantBackupBoundaryResponse,
} from '../boundary-rpc-contract';
const scope = {
  environmentId: 'env',
  tenantId: 'tenant',
  operationId: 'op',
  inventoryDigest: 'ab'.repeat(32),
};
const identity = { ...scope, boundaryId: 'cd'.repeat(32) };
const boundary = {
  id: identity.boundaryId,
  tenant_id: scope.tenantId,
  operation_id: scope.operationId,
  inventory_digest: scope.inventoryDigest,
  state: 'held' as const,
  created_at: 100,
  deadline_at: 2100,
  held_at: 101,
  released_at: null,
};
it('rejects a changed operation scope before sending and requires a usable binding', async () => {
  const send = vi.fn().mockResolvedValue({ environmentId: 'env', boundary: null, accepted: true });
  const client = createTenantBackupBoundaryRpcClient({ tenantBackupSnapshotBoundary: send }, scope);
  for (const override of [
    { environmentId: 'other' },
    { tenantId: 'other' },
    { operationId: 'other' },
    { inventoryDigest: 'ef'.repeat(32) },
  ])
    await expect(client.receipts.abort({ ...identity, ...override }, 100)).rejects.toThrow(
      'backup_boundary_rpc_invalid'
    );
  expect(send).not.toHaveBeenCalled();
  expect(() => createTenantBackupBoundaryRpcClient({}, scope)).toThrow(
    'backup_boundary_rpc_invalid'
  );
});
it('rejects wrong environment, identity, state and inconsistent deadline replies', async () => {
  const replies: TenantBackupBoundaryResponse[] = [
    { environmentId: 'other', boundary, accepted: true },
    { environmentId: 'env', boundary: { ...boundary, operation_id: 'other' }, accepted: true },
    { environmentId: 'env', boundary: { ...boundary, deadline_at: 2200 }, accepted: true },
    {
      environmentId: 'env',
      boundary: { ...boundary, state: 'released', released_at: 2100 },
      accepted: true,
    },
    { environmentId: 'env', boundary: null, accepted: true },
  ];
  for (const reply of replies) {
    const client = createTenantBackupBoundaryRpcClient(
      {
        async tenantBackupSnapshotBoundary() {
          return reply;
        },
      },
      scope
    );
    await expect(client.admission.hold('tenant', identity.boundaryId, 101)).rejects.toThrow(
      'backup_boundary_rpc_invalid'
    );
  }
});
it('names a chosen admission window and leaves the default one out of the request', async () => {
  const send = vi
    .fn<(request: TenantBackupBoundaryRequest) => Promise<TenantBackupBoundaryResponse>>()
    .mockResolvedValue({
      environmentId: 'env',
      boundary: { ...boundary, created_at: 100, deadline_at: 15_100 },
      accepted: true,
    });
  const client = createTenantBackupBoundaryRpcClient({ tenantBackupSnapshotBoundary: send }, scope);
  const admit = client.admission.admit;
  if (!admit) throw new Error('the client admits in one call');
  const value = { ...scope, id: identity.boundaryId, now: 100 };
  const participants = [{ resourceId: 'core', snapshotId: 'snap' }];
  await admit({ ...value, deadlineMs: 15_000 }, participants);
  await admit({ ...value, deadlineMs: 5_000 }, participants);
  await admit(value, participants);
  const sent = send.mock.calls.map(([request]) => request as { deadlineMs?: number });
  expect(sent.map((request) => request.deadlineMs)).toEqual([15_000, undefined, undefined]);
  expect(sent.slice(1).every((request) => !('deadlineMs' in request))).toBe(true);
  for (const deadlineMs of [7_000, 2_000, Number.NaN])
    await expect(admit({ ...value, deadlineMs }, participants)).rejects.toThrow(
      'backup_boundary_rpc_invalid'
    );
  expect(send).toHaveBeenCalledTimes(3);
});
const released = { ...boundary, state: 'released' as const, released_at: 102 };
const participantList = [{ resourceId: 'core', snapshotId: 'snap' }];
it('records every receipt and releases in one call', async () => {
  const send = vi
    .fn<(request: TenantBackupBoundaryRequest) => Promise<TenantBackupBoundaryResponse>>()
    .mockResolvedValue({ environmentId: 'env', boundary: released, accepted: true });
  const client = createTenantBackupBoundaryRpcClient({ tenantBackupSnapshotBoundary: send }, scope);
  expect(await client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 102)).toEqual(
    released
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    action: 'acknowledgeAllAndRelease',
    participants: participantList,
  });
  // A refused release is no boundary; a held (not released) reply is malformed.
  send.mockResolvedValueOnce({ environmentId: 'env', boundary: null, accepted: false });
  expect(
    await client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 103)
  ).toBeNull();
  send.mockResolvedValueOnce({ environmentId: 'env', boundary, accepted: true });
  await expect(
    client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 104)
  ).rejects.toThrow('backup_boundary_rpc_invalid');
});
it('falls back to the two separate calls when an older Control does not know the action', async () => {
  const actions: string[] = [];
  const send = vi.fn(async (request: TenantBackupBoundaryRequest) => {
    actions.push(request.action);
    // An older Control refuses an unknown action before any write.
    if (request.action === 'acknowledgeAllAndRelease')
      throw new Error('invalid_backup_boundary_request');
    if (request.action === 'acknowledgeAll')
      return { environmentId: 'env', boundary: null, accepted: true };
    return { environmentId: 'env', boundary: released, accepted: true };
  });
  const client = createTenantBackupBoundaryRpcClient({ tenantBackupSnapshotBoundary: send }, scope);
  expect(await client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 102)).toEqual(
    released
  );
  expect(actions).toEqual(['acknowledgeAllAndRelease', 'acknowledgeAll', 'release']);
  // The client remembers the older Control and does not ask again.
  actions.length = 0;
  await client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 103);
  expect(actions).toEqual(['acknowledgeAll', 'release']);
});
it('does not release in the fallback when the receipts are refused', async () => {
  const actions: string[] = [];
  const send = vi.fn(async (request: TenantBackupBoundaryRequest) => {
    actions.push(request.action);
    if (request.action === 'acknowledgeAllAndRelease')
      throw new Error('invalid_backup_boundary_request');
    return { environmentId: 'env', boundary: null, accepted: false };
  });
  const client = createTenantBackupBoundaryRpcClient({ tenantBackupSnapshotBoundary: send }, scope);
  expect(
    await client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 102)
  ).toBeNull();
  expect(actions).toEqual(['acknowledgeAllAndRelease', 'acknowledgeAll']);
});
it('never falls back after any other failure, which may have committed', async () => {
  const send = vi.fn(async () => {
    throw new Error('control_internal_error');
  });
  const client = createTenantBackupBoundaryRpcClient({ tenantBackupSnapshotBoundary: send }, scope);
  await expect(
    client.receipts.acknowledgeAllAndRelease?.(identity, participantList, 102)
  ).rejects.toThrow('control_internal_error');
  expect(send).toHaveBeenCalledTimes(1);
});
