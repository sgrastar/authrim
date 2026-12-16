import {
  ensureDatabaseAdapter,
  loadPreAuthorizedIssuanceEnabled,
  preAuthorizedIssuanceAllowed,
  resolveTenantMetadataContext,
  type Env as CoreEnv,
} from '@authrim/ar-lib-core';
import type { Env } from '../types';

/**
 * Pre-authorized (`/vci`) issuance gate.
 *
 * `enabled` is the tenant switch (off unless the tenant turned it on); `unavailable` means the
 * setting could not be read, and callers refuse with a retryable error rather than guess.
 */
export type PreAuthorizedGate = 'enabled' | 'disabled' | 'unavailable';

export async function readPreAuthorizedGate(
  env: Env,
  tenantId: string
): Promise<PreAuthorizedGate> {
  try {
    const tenantMetadata = await resolveTenantMetadataContext(env as unknown as CoreEnv, tenantId);
    const adapter = ensureDatabaseAdapter(tenantMetadata.coreDb, 'vc-pre-authorized-gate');
    return (await loadPreAuthorizedIssuanceEnabled(adapter, tenantId)) ? 'enabled' : 'disabled';
  } catch {
    return 'unavailable';
  }
}

/** The gate for one configuration: the switch and the HAIP-only rule together. */
export async function readPreAuthorizedGateFor(
  env: Env,
  tenantId: string,
  configurationId: string
): Promise<PreAuthorizedGate> {
  const gate = await readPreAuthorizedGate(env, tenantId);
  if (gate !== 'enabled') return gate;
  return preAuthorizedIssuanceAllowed(configurationId, true) ? 'enabled' : 'disabled';
}
