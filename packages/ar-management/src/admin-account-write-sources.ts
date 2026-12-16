/**
 * Where an administrator's write to one end user's profile goes (PUT /api/admin/users/:id): the
 * account's Core and PII stores and the tenant's custom claim schema. An account the ordinary
 * route resolves (active) is written where that route points, as before. An account the route
 * refuses because it is not active (suspended, locked, deprovisioned) is found instead through
 * the admin view of the tenant's account stores (the same search an administrator opens it with),
 * so it can still be corrected. An account being deleted or deleted is never resolved: the admin
 * view leaves it out, and the write answers as for an unknown user.
 */
import {
  resolveCustomClaimRuntimeSourcesFromEnv,
  type DatabaseSource,
  type Env,
  type ResolvedCustomClaimRuntimeSources,
} from '@authrim/ar-lib-core';
import { isInactiveAccountRouteError } from './account-route-errors';
import { accountStoreByBindingRef, accountStoreResolverFromEnv } from './account-store-resolver';
import { CrossShardAccountExactSearchService } from './cross-shard-account-list';

/** The ordinary route's refusal of an account that is not active, on either runtime. */
function isNonActiveAccountRefusal(error: unknown): boolean {
  return (
    isInactiveAccountRouteError(error) ||
    // A runtime's data ports (AWS) resolve active accounts only and refuse any other at Core.
    (error instanceof Error && error.message === 'account_data_destination_account_inactive')
  );
}

export type AdminAccountWriteSources = ResolvedCustomClaimRuntimeSources & {
  nonPiiDb: DatabaseSource;
  piiDb: DatabaseSource;
};

/**
 * The stores of an admin profile write for `userId`. Throws `account_data_route_not_found` when
 * no account the admin view shows (any state but `deleting` / `deleted`) is found.
 */
export async function resolveAdminAccountWriteSources(
  env: Env,
  tenantId: string,
  userId: string
): Promise<AdminAccountWriteSources> {
  try {
    return await resolveCustomClaimRuntimeSourcesFromEnv(env, tenantId, { accountId: userId });
  } catch (error) {
    if (!isNonActiveAccountRefusal(error)) throw error;
  }
  const matches = await new CrossShardAccountExactSearchService(env).find({
    tenantId,
    identifier: userId,
    indexKind: 'account_id',
    purpose: 'admin_view',
  });
  // Gone since the route refused it (its deletion began): not found, as for an unknown user.
  if (matches.length === 0) throw new Error('account_data_route_not_found');
  const match = matches[0];
  if (
    matches.length !== 1 ||
    !match ||
    match.tenantId !== tenantId ||
    match.legacyUserId !== userId ||
    match.id !== `account:${userId}`
  )
    throw new Error('admin_user_route_projection_invalid');
  const stores = accountStoreResolverFromEnv(env);
  const { schemaDb } = await resolveCustomClaimRuntimeSourcesFromEnv(env, tenantId);
  return {
    schemaDb,
    // The stores as the ordinary route gives them (the handler wraps each as before).
    nonPiiDb: accountStoreByBindingRef(
      stores,
      match.coreBindingRef,
      'admin_user_route_binding_unavailable'
    ),
    piiDb: accountStoreByBindingRef(
      stores,
      match.piiBindingRef,
      'admin_user_route_binding_unavailable'
    ),
  };
}
