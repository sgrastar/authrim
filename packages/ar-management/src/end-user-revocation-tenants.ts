/**
 * The tenant page of the end-user credential revocation job (Phase 1C, C12).
 *
 * The shared maintenance listing (`listMaintenanceTenantIds` in `index.ts`) resolves every
 * tenant's `tenant_core` shards in one loop, so one tenant with an unavailable shard throws, the
 * cursor is never advanced and every job on that helper stays behind it. The revocation job only
 * needs tenant ids (it resolves each tenant's metadata database itself, one tenant at a time,
 * failures isolated in `processScheduledEndUserCredentialRevocation`), so it lists ids alone: no
 * shard is touched here, and the cursor always advances with the page. The shared helper and the
 * other jobs on it are unchanged.
 */
import { listEnvironmentTenantDefaultStores, type Env } from '@authrim/ar-lib-core';

export const END_USER_REVOCATION_TENANT_CURSOR_KEY =
  'jobs:end-user-credential-revocation:tenant-cursor';
export const END_USER_REVOCATION_TENANT_PAGE_SIZE = 8;

export interface EndUserRevocationTenantPage {
  tenantIds: string[];
  cursorKey: string;
  /** The last tenant of a full page, '' after the last page (the next run starts over). */
  nextCursor: string;
}

export interface EndUserRevocationTenantListDependencies {
  listTenants(
    env: Env,
    options: { limit: number; afterTenantId?: string; concurrency: number }
  ): Promise<Array<{ tenantId: string }>>;
}

export async function listEndUserRevocationTenantPage(
  env: Env,
  deps: EndUserRevocationTenantListDependencies = {
    listTenants: listEnvironmentTenantDefaultStores,
  }
): Promise<EndUserRevocationTenantPage> {
  if (!env.AUTHRIM_CONFIG) throw new Error('maintenance_tenant_directory_unavailable');
  const afterTenantId =
    (await env.AUTHRIM_CONFIG.get(END_USER_REVOCATION_TENANT_CURSOR_KEY))?.trim() || undefined;
  const tenants = await deps.listTenants(env, {
    limit: END_USER_REVOCATION_TENANT_PAGE_SIZE,
    afterTenantId,
    concurrency: 4,
  });
  return {
    tenantIds: [...new Set(tenants.map((tenant) => tenant.tenantId))],
    cursorKey: END_USER_REVOCATION_TENANT_CURSOR_KEY,
    nextCursor:
      tenants.length === END_USER_REVOCATION_TENANT_PAGE_SIZE
        ? (tenants[tenants.length - 1]?.tenantId ?? '')
        : '',
  };
}
