import { adoptCoreLifecycle, type AccountAuthenticationSnapshot } from '@authrim/ar-lib-core';

/**
 * A stand-in for SessionRevocationStore.adoptCoreLifecycleRpc over a map of account states,
 * following the shared adopt rule. A denial ends the sessions `endedOnDenial` hands out.
 */
export function fakeAdoptCoreLifecycleRpc(
  states: Map<string, { lifecycle: string; lifecycleVersionMs: number | null }>,
  endedOnDenial: () => Array<{ sessionId: string }> = () => []
) {
  return async (
    _tenantId: string,
    _userId: string,
    accountId: string,
    lifecycle: string,
    versionMs: number,
    operationId: string | null
  ) => {
    const known = states.get(accountId);
    const current: AccountAuthenticationSnapshot = {
      revokedAfterMs: null,
      lastLoginAtMs: null,
      lifecycle: (known?.lifecycle ?? null) as AccountAuthenticationSnapshot['lifecycle'],
      lifecycleVersionMs: known?.lifecycleVersionMs ?? null,
      lifecycleOperationId: null,
    };
    const next = adoptCoreLifecycle(current, {
      lifecycle: lifecycle as NonNullable<AccountAuthenticationSnapshot['lifecycle']>,
      versionMs,
      operationId,
    });
    if (!next) return { state: current, endedSessions: [], changed: false };
    states.set(accountId, {
      lifecycle: next.lifecycle as string,
      lifecycleVersionMs: next.lifecycleVersionMs,
    });
    return {
      state: next,
      endedSessions: next.lifecycle === 'active' ? [] : endedOnDenial(),
      changed: true,
    };
  };
}
