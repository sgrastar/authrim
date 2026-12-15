/**
 * Pipeline A of the restore stage `reassert_deletions`: the worker leases the recovery from
 * Control, re-runs a page of restored deletions on the recovery's own shards (explicit stores from
 * its target set) and checkpoints; an empty page completes the stage.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlTenantDisasterRecoveryDeletionReassertWork, Env } from '@authrim/ar-lib-core';
import { runAccountDeletion } from '../account-deletion-runner';
import {
  processTenantDisasterRecoveryDeletionReassert,
  tenantDisasterRecoveryReassertTarget,
} from '../tenant-disaster-recovery-reassert';
import {
  deletionFixture,
  ROUTE,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';
import { d1OverSqlite } from './helpers/d1-over-sqlite';

let fixture: DeletionFixture | undefined;
afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

const target = (
  dataRole: 'tenant_core/default' | 'tenant_core/users' | 'tenant_pii',
  shardId: string,
  bindingRef: string
) => ({
  shardId,
  dataRole,
  residencyPartition: 'default',
  assignmentGeneration: 1,
  shardGeneration: 1,
  bindingRef,
  providerDatabaseId: `${shardId}-db`,
  migrationStreamId: dataRole === 'tenant_pii' ? ('pii-d1' as const) : ('core-d1' as const),
  releaseId: 'release-1',
  manifestDigest: 'a'.repeat(64),
  restoreConfirmedAt: 1,
  migrationVerifiedAt: 1,
  lookupReprojectedAt: null,
  bindingSmokeVerifiedAt: null,
});

function work(
  overrides: Partial<ControlTenantDisasterRecoveryDeletionReassertWork> = {}
): ControlTenantDisasterRecoveryDeletionReassertWork {
  return {
    operationId: 'tenant-dr:op',
    environmentId: 'env-test',
    tenantId: TENANT,
    residencyPolicyId: ROUTE.residencyPolicyId,
    ownerId: 'owner',
    fencingToken: 3,
    leaseExpiresAt: 9_999_999_999,
    cursor: { afterCreatedAt: 0, afterId: '' },
    reassertedAccounts: 0,
    targets: [
      target('tenant_core/default', 'meta-1', 'TDB_META_1'),
      target('tenant_core/users', 'users-1', 'TDB_USERS_1'),
      target('tenant_pii', 'pii-1', 'TDB_PII_1'),
    ],
    ...overrides,
  };
}

function envFor(current: DeletionFixture, control: Record<string, unknown>): Env {
  return {
    AUTHRIM_ENVIRONMENT_NAME: 'env-test',
    DB_ADMIN: d1OverSqlite(current.admin.db),
    TDB_USERS_1: d1OverSqlite(current.core.db),
    TDB_PII_1: d1OverSqlite(current.pii.db),
    TDB_META_1: d1OverSqlite(current.metadata.db),
    CONTROL: control,
  } as unknown as Env;
}

describe('tenant DR deletion reassert worker', () => {
  it('builds the route from the recovery target set: users and PII at their shard generation', () => {
    fixture = deletionFixture();
    const built = tenantDisasterRecoveryReassertTarget(envFor(fixture, {}), work());
    expect({ residencyPolicyId: built.residencyPolicyId, targets: built.targets }).toEqual({
      residencyPolicyId: ROUTE.residencyPolicyId,
      targets: ROUTE.targets,
    });
    expect(() =>
      tenantDisasterRecoveryReassertTarget(
        envFor(fixture!, {}),
        work({ targets: work().targets.filter(({ dataRole }) => dataRole !== 'tenant_pii') })
      )
    ).toThrow('tenant_dr_reassert_target_invalid');
  });

  it('reasserts a page on the recovered shards, checkpoints it, and completes on the empty page', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount('user-a');
    fixture.seedPersonalData('user-a');
    await runAccountDeletion(fixture.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
      request: fixture.request(),
    });
    // A restored PII row of the deleted account, as from an older snapshot.
    fixture.pii.db
      .prepare(
        `INSERT INTO screen_responses (id, tenant_id, account_id, user_id, screen_id, screen_key, answers_json, created_at, updated_at)
         VALUES ('screen-restored', ?, 'account:user-a', 'user-a', 'screen-1', 'terms', '{}', 1, 1)`
      )
      .run(TENANT);
    let lease = 0;
    const checkpoints: unknown[] = [];
    const control = {
      claimNextTenantDisasterRecoveryDeletionReassert: vi.fn(
        async ({ ownerId }: { ownerId: string }) =>
          work({
            ownerId,
            fencingToken: ++lease,
            cursor: (checkpoints.at(-1) as { cursor: never } | undefined)?.cursor ?? {
              afterCreatedAt: 0,
              afterId: '',
            },
          })
      ),
      checkpointTenantDisasterRecoveryDeletionReassert: vi.fn(
        async (request: { afterCreatedAt: number; afterId: string; reassertedDelta: number }) => {
          checkpoints.push({
            cursor: { afterCreatedAt: request.afterCreatedAt, afterId: request.afterId },
            delta: request.reassertedDelta,
          });
        }
      ),
      completeTenantDisasterRecoveryDeletionReassert: vi.fn(async () => undefined),
    };
    const env = envFor(fixture, control);
    const portsFor = (userId: string) => fixture!.ports({}, userId);

    const first = await processTenantDisasterRecoveryDeletionReassert(env, { portsFor });
    expect(first).toEqual({ processed: true, operationId: 'tenant-dr:op', done: false });
    expect(checkpoints).toEqual([
      { cursor: { afterCreatedAt: 1, afterId: 'account:user-a' }, delta: 1 },
    ]);
    expect(fixture.pii.db.prepare('SELECT COUNT(*) AS count FROM screen_responses').get()).toEqual({
      count: 0,
    });
    expect(control.completeTenantDisasterRecoveryDeletionReassert).not.toHaveBeenCalled();

    const second = await processTenantDisasterRecoveryDeletionReassert(env, { portsFor });
    expect(second).toEqual({ processed: true, operationId: 'tenant-dr:op', done: true });
    expect(control.completeTenantDisasterRecoveryDeletionReassert).toHaveBeenCalledWith({
      operationId: 'tenant-dr:op',
      ownerId: expect.stringMatching(/^tenant-dr-reassert:/u) as unknown,
      fencingToken: 2,
    });
  });

  it('leaves the lease unreleased when a page fails, and does nothing without a recovery', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount('user-a');
    await runAccountDeletion(fixture.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
      request: fixture.request(),
    });
    const control = {
      claimNextTenantDisasterRecoveryDeletionReassert: vi.fn(
        async ({ ownerId }: { ownerId: string }) => work({ ownerId })
      ),
      checkpointTenantDisasterRecoveryDeletionReassert: vi.fn(),
      completeTenantDisasterRecoveryDeletionReassert: vi.fn(),
    };
    await expect(
      processTenantDisasterRecoveryDeletionReassert(envFor(fixture, control), {
        portsFor: (userId) =>
          fixture!.ports(
            {
              eraseIdentifierValues: async () => {
                throw new Error('admin_target_unavailable');
              },
            },
            userId
          ),
      })
    ).rejects.toThrow('admin_target_unavailable');
    expect(control.checkpointTenantDisasterRecoveryDeletionReassert).not.toHaveBeenCalled();
    expect(control.completeTenantDisasterRecoveryDeletionReassert).not.toHaveBeenCalled();

    control.claimNextTenantDisasterRecoveryDeletionReassert.mockResolvedValueOnce(null as never);
    await expect(
      processTenantDisasterRecoveryDeletionReassert(envFor(fixture, control))
    ).resolves.toEqual({ processed: false, operationId: null, done: false });
  });
});
