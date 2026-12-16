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
import {
  checkEnvironmentTenantDefaultStore,
  createLogger,
  listEnvironmentTenantAliasPage,
  type Env,
} from '@authrim/ar-lib-core';

const log = createLogger().module('END-USER-REVOCATION-TENANTS');

export const END_USER_REVOCATION_TENANT_CURSOR_KEY =
  'jobs:end-user-credential-revocation:tenant-cursor';
export const END_USER_REVOCATION_TENANT_PAGE_SIZE = 8;
const CHECK_CONCURRENCY = 4;

export interface EndUserRevocationTenantPage {
  tenantIds: string[];
  cursorKey: string;
  /**
   * The last tenant id ENUMERATED of a full page (whether or not its check succeeded), '' after
   * the last page (the next run starts over).
   */
  nextCursor: string;
}

export interface EndUserRevocationTenantListDependencies {
  listAliases(
    env: Env,
    options: { limit: number; afterTenantId?: string }
  ): Promise<Array<{ tenantId: string }>>;
  /** Null: the route is not servable. Throws on a store that cannot be read. */
  check(env: Env, alias: { tenantId: string }): Promise<{ lifecycleState: string } | null>;
}

const DEFAULT_DEPS: EndUserRevocationTenantListDependencies = {
  listAliases: listEnvironmentTenantAliasPage,
  check: (env, alias) => checkEnvironmentTenantDefaultStore(env, alias as never),
};

export async function listEndUserRevocationTenantPage(
  env: Env,
  deps: EndUserRevocationTenantListDependencies = DEFAULT_DEPS
): Promise<EndUserRevocationTenantPage> {
  if (!env.AUTHRIM_CONFIG) throw new Error('maintenance_tenant_directory_unavailable');
  const afterTenantId =
    (await env.AUTHRIM_CONFIG.get(END_USER_REVOCATION_TENANT_CURSOR_KEY))?.trim() || undefined;
  // The directory is paged by id alone; each tenant is checked on its own below, so one tenant's
  // unreadable default store costs that tenant its turn, not the page.
  const aliases = await deps.listAliases(env, {
    limit: END_USER_REVOCATION_TENANT_PAGE_SIZE,
    afterTenantId,
  });
  const tenantIds: string[] = [];
  let next = 0;
  const checked = new Array<boolean>(aliases.length).fill(false);
  await Promise.all(
    Array.from({ length: Math.min(CHECK_CONCURRENCY, aliases.length) }, async () => {
      while (next < aliases.length) {
        const index = next++;
        const alias = aliases[index];
        try {
          const result = await deps.check(env, alias);
          checked[index] = result !== null && result.lifecycleState === 'active';
        } catch (error) {
          log.warn('End-user credential revocation: a tenant could not be checked, skipped', {
            tenantId: alias.tenantId,
            error: error instanceof Error ? error.message : 'unknown',
          });
        }
      }
    })
  );
  aliases.forEach((alias, index) => {
    if (checked[index]) tenantIds.push(alias.tenantId);
  });
  return {
    tenantIds: [...new Set(tenantIds)],
    cursorKey: END_USER_REVOCATION_TENANT_CURSOR_KEY,
    nextCursor:
      aliases.length === END_USER_REVOCATION_TENANT_PAGE_SIZE
        ? (aliases[aliases.length - 1]?.tenantId ?? '')
        : '',
  };
}
