/**
 * The tenant's end-user issuance setting as the pushed authorization request sees it: one read,
 * four answers. An unreadable setting is its own answer (a retryable refusal), never "disabled".
 */

import {
  ensureDatabaseAdapter,
  loadEndUserIssuanceSetting,
  resolveTenantMetadataContext,
  type Env,
} from '@authrim/ar-lib-core';

export type EndUserIssuanceGate = 'enabled' | 'disabled' | 'unset' | 'unreadable';

export async function readEndUserIssuanceGate(
  env: Env,
  tenantId: string
): Promise<EndUserIssuanceGate> {
  try {
    const context = await resolveTenantMetadataContext(env, tenantId);
    const setting = await loadEndUserIssuanceSetting(
      ensureDatabaseAdapter(context.coreDb, 'par-end-user-issuance'),
      tenantId
    );
    return setting.state;
  } catch {
    return 'unreadable';
  }
}
