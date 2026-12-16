/**
 * Test double of `issuer/pre-authorized-gate`: the tenant switch is a mutable value (on by
 * default, so tests of the pre-authorized flow run as before), the HAIP-only rule is the real one.
 *
 *   vi.mock('../../pre-authorized-gate', async () =>
 *     (await import('../../__tests__/pre-authorized-gate-mock')).preAuthorizedGateModule());
 */
import { preAuthorizedIssuanceAllowed } from '@authrim/ar-lib-core';
import type { PreAuthorizedGate } from '../pre-authorized-gate';

export const preAuthorizedGateState: { value: PreAuthorizedGate } = { value: 'enabled' };

export function preAuthorizedGateModule() {
  return {
    readPreAuthorizedGate: async (): Promise<PreAuthorizedGate> => preAuthorizedGateState.value,
    readPreAuthorizedGateFor: async (
      _env: unknown,
      _tenantId: string,
      configurationId: string
    ): Promise<PreAuthorizedGate> => {
      if (preAuthorizedGateState.value !== 'enabled') return preAuthorizedGateState.value;
      return preAuthorizedIssuanceAllowed(configurationId, true) ? 'enabled' : 'disabled';
    },
  };
}
