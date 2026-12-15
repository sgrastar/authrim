/**
 * Pipeline A of the restore (Control tenant DR): the worker of the state `reasserting_deletions`.
 * It leases the recovery from Control, re-runs one page of restored deletions on the recovered
 * shards (explicit stores from the recovery's target set, never env routing: the tenant is still
 * denied), and checkpoints the cursor; after the last page it completes the stage, and Control
 * moves the recovery on to the Lookup reprojection (which starts with `retire_deleted`).
 */
import {
  requireDedicatedAdminDatabaseAdapter,
  type ControlTenantDisasterRecoveryDeletionReassertWork,
  type Env,
} from '@authrim/ar-lib-core';
import {
  accountDeletionReassertPortsFromEnv,
  reassertAccountDeletionsPage,
  reassertBinding,
  type AccountDeletionReassertTarget,
} from './account-deletion-reassert';
import type { AccountDeletionPorts } from './account-deletion-runner';

const PURPOSE = 'tenant-dr-reassert';
const DEADLINE_MS = 20_000;

/** The explicit stores and route targets of a recovery's target set. */
export function tenantDisasterRecoveryReassertTarget(
  env: Env,
  work: ControlTenantDisasterRecoveryDeletionReassertWork
): AccountDeletionReassertTarget {
  const one = (role: string) => {
    const found = work.targets.filter((entry) => entry.dataRole === role);
    if (found.length !== 1) throw new Error('tenant_dr_reassert_target_invalid');
    return found[0];
  };
  const users = one('tenant_core/users');
  const pii = one('tenant_pii');
  const metadata = one('tenant_core/default');
  return {
    stores: {
      core: reassertBinding(env, users.bindingRef, PURPOSE),
      pii: reassertBinding(env, pii.bindingRef, PURPOSE),
      admin: requireDedicatedAdminDatabaseAdapter(env, PURPOSE),
      metadata: reassertBinding(env, metadata.bindingRef, PURPOSE),
    },
    residencyPolicyId: work.residencyPolicyId,
    targets: [users, pii].map((entry) => ({
      dataRole: entry.dataRole,
      residencyPartition: entry.residencyPartition,
      shardId: entry.shardId,
      bindingRef: entry.bindingRef,
      requiredBindingRouteGeneration: entry.shardGeneration,
    })),
  };
}

export async function processTenantDisasterRecoveryDeletionReassert(
  env: Env,
  options: {
    now?: () => number;
    budgetMs?: number;
    /** The runner's ports per account (tests); defaults to the env's restore ports. */
    portsFor?: (
      userId: string,
      target: AccountDeletionReassertTarget,
      tenantId: string
    ) => AccountDeletionPorts;
  } = {}
): Promise<{ processed: boolean; operationId: string | null; done: boolean }> {
  const control = env.CONTROL;
  if (
    !control?.claimNextTenantDisasterRecoveryDeletionReassert ||
    !control.checkpointTenantDisasterRecoveryDeletionReassert ||
    !control.completeTenantDisasterRecoveryDeletionReassert ||
    !env.AUTHRIM_ENVIRONMENT_NAME
  ) {
    return { processed: false, operationId: null, done: false };
  }
  const now = options.now ?? Date.now;
  const ownerId = `tenant-dr-reassert:${crypto.randomUUID()}`;
  const work = await control.claimNextTenantDisasterRecoveryDeletionReassert({ ownerId });
  if (!work) return { processed: false, operationId: null, done: false };
  if (work.environmentId !== env.AUTHRIM_ENVIRONMENT_NAME || work.ownerId !== ownerId) {
    throw new Error('tenant_dr_reassert_claim_mismatch');
  }
  const target = tenantDisasterRecoveryReassertTarget(env, work);
  const deadline = now() + (options.budgetMs ?? DEADLINE_MS);
  const page = await reassertAccountDeletionsPage({
    tenantId: work.tenantId,
    target,
    cursor: work.cursor,
    portsFor: (userId) =>
      options.portsFor?.(userId, target, work.tenantId) ??
      accountDeletionReassertPortsFromEnv(env, {
        tenantId: work.tenantId,
        userId,
        stores: target.stores,
      }),
    outOfTime: () => now() >= deadline,
  });
  if (page.done) {
    if (page.reasserted > 0) {
      await control.checkpointTenantDisasterRecoveryDeletionReassert({
        operationId: work.operationId,
        ownerId,
        fencingToken: work.fencingToken,
        afterCreatedAt: page.cursor.afterCreatedAt,
        afterId: page.cursor.afterId,
        reassertedDelta: page.reasserted,
      });
      // The checkpoint released the lease: the next claim completes the stage on an empty page.
      return { processed: true, operationId: work.operationId, done: false };
    }
    await control.completeTenantDisasterRecoveryDeletionReassert({
      operationId: work.operationId,
      ownerId,
      fencingToken: work.fencingToken,
    });
    return { processed: true, operationId: work.operationId, done: true };
  }
  await control.checkpointTenantDisasterRecoveryDeletionReassert({
    operationId: work.operationId,
    ownerId,
    fencingToken: work.fencingToken,
    afterCreatedAt: page.cursor.afterCreatedAt,
    afterId: page.cursor.afterId,
    reassertedDelta: page.reasserted,
  });
  return { processed: true, operationId: work.operationId, done: false };
}
