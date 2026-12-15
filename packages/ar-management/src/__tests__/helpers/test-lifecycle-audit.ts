import {
  createMemoryAccountLifecycleAuditStore,
  systemLifecycleAuditActor,
  type AccountLifecycleAudit,
  type AccountLifecycleAuditAction,
} from '@authrim/ar-lib-core';

/** A lifecycle audit kept in memory (the Admin database's protocol, without the database). */
export function testLifecycleAudit(
  action: AccountLifecycleAuditAction = 'user.lifecycle_changed',
  store = createMemoryAccountLifecycleAuditStore()
): AccountLifecycleAudit & { store: ReturnType<typeof createMemoryAccountLifecycleAuditStore> } {
  return { store, action, actor: systemLifecycleAuditActor('test') };
}

/**
 * A stand-in for `../account-lifecycle-audit` (no Admin database in the test):
 * `vi.mock('../account-lifecycle-audit', async () =>
 *   (await import('./helpers/test-lifecycle-audit')).lifecycleAuditModuleMock())`.
 */
export function lifecycleAuditModuleMock() {
  return {
    accountLifecycleAuditFromContext: async (_c: unknown, action: AccountLifecycleAuditAction) =>
      testLifecycleAudit(action),
    accountLifecycleAuditFromJob: (_env: unknown, action: AccountLifecycleAuditAction) =>
      testLifecycleAudit(action),
  };
}
