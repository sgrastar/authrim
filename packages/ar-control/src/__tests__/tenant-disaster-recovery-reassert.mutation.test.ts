import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { TenantDisasterRecoveryService } from '../tenant-disaster-recovery';
import { START, advanceToSmoke, evidence, seedTenantDr } from './support/tenant-dr-fixtures';
import { controlDatabase, d1Over } from './support/sqlite-d1';

// The Control side of the restore stage `reasserting_deletions` (account deletion spec §4
// "Restore"): between the migration verification and the Lookup reprojection, leased to one
// worker at a time, and required before a recovery can reopen.
const NOW = 2_000_000_000;
const E = 'env-test';
let database: DatabaseSync;
let now: number;
let service: TenantDisasterRecoveryService;
let operationId: string;

async function migrationVerified() {
  let recovery = await service.start(E, START);
  await service.observeDeny(E, {
    operationId: recovery.operationId,
    runtimeGeneration: 12,
    denyRegistryGeneration: 4,
  });
  now += 1800;
  await service.reconcileDrain(E);
  recovery = await service.confirmRestore(E, {
    operationId: recovery.operationId,
    restoreReferenceDigest: 'b'.repeat(64),
    restoredAt: now - 5,
    requestedById: 'admin-a',
    idempotencyKey: 'restore-a',
  });
  return service.recordVerification(E, {
    operationId: recovery.operationId,
    stage: 'migration',
    pinnedRouteGeneration: 7,
    targets: evidence(recovery),
  });
}

beforeEach(async () => {
  database = controlDatabase({ foreignKeys: true });
  seedTenantDr(database);
  now = NOW;
  service = new TenantDisasterRecoveryService(d1Over(database), () => now);
  operationId = (await migrationVerified()).operationId;
});

describe('deletion reassert stage', () => {
  it('leases the recovery with its tenant, residency policy and targets', async () => {
    const work = await service.claimNextDeletionReassert(E, { ownerId: 'owner-a' });
    expect(work).toMatchObject({
      operationId,
      environmentId: E,
      tenantId: 'tenant-a',
      residencyPolicyId: 'default',
      ownerId: 'owner-a',
      fencingToken: 1,
      leaseExpiresAt: now + 120,
      cursor: { afterCreatedAt: 0, afterId: '' },
      reassertedAccounts: 0,
    });
    expect(work?.targets.map((entry) => entry.shardId)).toEqual(['shard-a']);
    const view = await service.get(E, operationId);
    expect(view?.deletionReassert).toEqual({
      reassertCursor: { afterCreatedAt: 0, afterId: '' },
      reassertedAccounts: 0,
      deletionsReassertedAt: null,
      leaseActive: true,
    });
  });

  it('refuses a second owner while the lease is live and hands it over once expired', async () => {
    await service.claimNextDeletionReassert(E, { ownerId: 'owner-a' });
    await expect(service.claimNextDeletionReassert(E, { ownerId: 'owner-b' })).resolves.toBeNull();
    now += 120;
    await expect(
      service.claimNextDeletionReassert(E, { ownerId: 'owner-b' })
    ).resolves.toMatchObject({ ownerId: 'owner-b', fencingToken: 2 });
  });

  it('moves the cursor forward, counts the accounts and releases the lease', async () => {
    const work = await service.claimNextDeletionReassert(E, { ownerId: 'owner-a' });
    const view = await service.checkpointDeletionReassert(E, {
      operationId,
      ownerId: 'owner-a',
      fencingToken: work!.fencingToken,
      afterCreatedAt: 100,
      afterId: 'account:user-1',
      reassertedDelta: 10,
    });
    expect(view.state).toBe('reasserting_deletions');
    expect(view.deletionReassert).toEqual({
      reassertCursor: { afterCreatedAt: 100, afterId: 'account:user-1' },
      reassertedAccounts: 10,
      deletionsReassertedAt: null,
      leaseActive: false,
    });
    const next = await service.claimNextDeletionReassert(E, { ownerId: 'owner-b' });
    expect(next).toMatchObject({
      fencingToken: 2,
      cursor: { afterCreatedAt: 100, afterId: 'account:user-1' },
      reassertedAccounts: 10,
    });
    // A backward cursor is refused.
    await expect(
      service.checkpointDeletionReassert(E, {
        operationId,
        ownerId: 'owner-b',
        fencingToken: 2,
        afterCreatedAt: 99,
        afterId: 'account:user-9',
        reassertedDelta: 0,
      })
    ).rejects.toThrow('control_tenant_dr_reassert_cursor_invalid');
  });

  it('rejects a checkpoint or completion by a stale owner or fencing token', async () => {
    const work = await service.claimNextDeletionReassert(E, { ownerId: 'owner-a' });
    const base = { operationId, ownerId: 'owner-a', fencingToken: work!.fencingToken };
    await expect(
      service.checkpointDeletionReassert(E, {
        ...base,
        ownerId: 'owner-b',
        afterCreatedAt: 1,
        afterId: 'a',
        reassertedDelta: 1,
      })
    ).rejects.toThrow('control_tenant_dr_reassert_stale_lease');
    await expect(
      service.completeDeletionReassert(E, { ...base, fencingToken: work!.fencingToken + 1 })
    ).rejects.toThrow('control_tenant_dr_reassert_stale_lease');
    now += 120;
    await expect(service.completeDeletionReassert(E, base)).rejects.toThrow(
      'control_tenant_dr_reassert_stale_lease'
    );
    expect((await service.get(E, operationId))?.state).toBe('reasserting_deletions');
  });

  it('completes into the Lookup reprojection and stamps deletionsReassertedAt', async () => {
    const work = await service.claimNextDeletionReassert(E, { ownerId: 'owner-a' });
    const view = await service.completeDeletionReassert(E, {
      operationId,
      ownerId: 'owner-a',
      fencingToken: work!.fencingToken,
    });
    expect(view).toMatchObject({
      state: 'reprojecting_lookup',
      deletionReassert: { deletionsReassertedAt: now, leaseActive: false },
    });
    await expect(service.claimNextDeletionReassert(E, { ownerId: 'owner-a' })).resolves.toBeNull();
    await expect(
      service.completeDeletionReassert(E, {
        operationId,
        ownerId: 'owner-a',
        fencingToken: work!.fencingToken,
      })
    ).rejects.toThrow('control_tenant_dr_reassert_work_unavailable');
  });

  it('rejects an unsafe owner and too large a count', async () => {
    await expect(service.claimNextDeletionReassert(E, { ownerId: 'a b' })).rejects.toThrow(
      'control_tenant_dr_reassert_owner_invalid'
    );
    const work = await service.claimNextDeletionReassert(E, { ownerId: 'owner-a' });
    await expect(
      service.checkpointDeletionReassert(E, {
        operationId,
        ownerId: 'owner-a',
        fencingToken: work!.fencingToken,
        afterCreatedAt: 1,
        afterId: 'a',
        reassertedDelta: 1001,
      })
    ).rejects.toThrow('control_tenant_dr_reassert_count_invalid');
  });
});

describe('reopen gate', () => {
  it('does not offer or accept reactivation for a recovery without the reassert', async () => {
    // A fresh database: the beforeEach recovery would collide with this one's idempotency key.
    database = controlDatabase({ foreignKeys: true });
    seedTenantDr(database);
    now = NOW;
    service = new TenantDisasterRecoveryService(d1Over(database), () => now);
    const recovery = await advanceToSmoke(service, (seconds) => (now += seconds));
    expect(recovery.deletionReassert.deletionsReassertedAt).not.toBeNull();
    database
      .prepare(
        `UPDATE control_disaster_recovery_operations
            SET state = 'ready_for_reopen', binding_smoke_verified_at = ?,
                deletions_reasserted_at = NULL
          WHERE operation_id = ?`
      )
      .run(now, recovery.operationId);
    const view = await service.get(E, recovery.operationId);
    expect(view).toMatchObject({ state: 'ready_for_reactivation', canReactivate: false });
    database
      .prepare(
        `UPDATE control_disaster_recovery_operations SET deletions_reasserted_at = ?
          WHERE operation_id = ?`
      )
      .run(now, recovery.operationId);
    expect(await service.get(E, recovery.operationId)).toMatchObject({ canReactivate: true });
  });
});
