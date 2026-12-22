/**
 * The account stores of an AWS environment with one Core, one PII and one Lookup database (a
 * fresh environment): the values account create and delete route through (ACCOUNT_STORES), and
 * the account event targets (ACCOUNT_EVENT_TARGETS). No registry, no signature, no bound-shard
 * scan: the stores are fixed by the deployment.
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type {
  AccountEventTargetResolver,
  AccountRouteSource,
  AccountStoreResolver,
} from '@authrim/ar-lib-core/types/account-stores';
import { LOOKUP_MAX_VIRTUAL_BUCKET } from '@authrim/ar-lib-core/services/lookup-directory/contract';

/** The one account Core store: the database the discovery projection names (admin-env.ts). */
export const AWS_ACCOUNT_CORE_STORE = Object.freeze({
  dataRole: 'tenant_core/users' as const,
  residencyPartition: 'default',
  shardId: 'platform-core-default',
  bindingRef: 'PLATFORM_TDB_DEFAULT',
  routeGeneration: 1,
});

/** The one account PII store. */
export const AWS_ACCOUNT_PII_STORE = Object.freeze({
  dataRole: 'tenant_pii' as const,
  residencyPartition: 'default',
  shardId: 'platform-pii-default',
  bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
  routeGeneration: 1,
});

export interface AwsSingleStoreAccountDatabases {
  /** The Core writer connection (account rows and their outbox). */
  core: DatabaseAdapter;
  /** The PII writer connection. */
  pii: DatabaseAdapter;
  /** The Lookup writer connection: every virtual bucket lives in this one database. */
  lookup: DatabaseAdapter;
}

/**
 * The single-store resolver: `byBindingRef` knows the two store names only, `activeSources`
 * answers the one store of the role asked for (to every tenant: the environment holds one), and
 * every Lookup bucket is the one Lookup database. `boundCoreSources` is absent: there is no
 * unregistered store to repair from.
 */
export function createAwsSingleStoreAccountResolver(
  databases: AwsSingleStoreAccountDatabases
): AccountStoreResolver {
  const { core, pii, lookup } = databases;
  if (!core || !pii || !lookup || core === pii || core === lookup || pii === lookup)
    throw new Error('aws_account_stores_invalid');
  const byRef: Readonly<Record<string, DatabaseAdapter>> = Object.freeze({
    [AWS_ACCOUNT_CORE_STORE.bindingRef]: core,
    [AWS_ACCOUNT_PII_STORE.bindingRef]: pii,
  });
  return {
    byBindingRef(bindingRef) {
      return Object.hasOwn(byRef, bindingRef) ? byRef[bindingRef] : null;
    },
    async activeSources(_tenantId, dataRole): Promise<AccountRouteSource[]> {
      if (dataRole === 'tenant_core/users') return [{ ...AWS_ACCOUNT_CORE_STORE, store: core }];
      if (dataRole === 'tenant_pii') return [{ ...AWS_ACCOUNT_PII_STORE, store: pii }];
      throw new Error('aws_account_stores_role_invalid');
    },
    async lookupForBucket(virtualBucket) {
      if (
        !Number.isSafeInteger(virtualBucket) ||
        virtualBucket < 0 ||
        virtualBucket > LOOKUP_MAX_VIRTUAL_BUCKET
      )
        throw new Error('aws_account_stores_bucket_invalid');
      return lookup;
    },
  };
}

/**
 * Maintenance-only single-store resolver for `m0`..`m3_directory` environments that have no Lookup
 * writer connection yet, allowing Core/PII retention sweeps (`userTombstoneRetention`, etc.) to
 * resolve `coreMaint` and `piiMaint`.
 */
export function createAwsMaintenanceAccountStoreResolver(databases: {
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
}): AccountStoreResolver {
  const { core, pii } = databases;
  if (!core || !pii || core === pii) throw new Error('aws_account_stores_invalid');
  const byRef: Readonly<Record<string, DatabaseAdapter>> = Object.freeze({
    [AWS_ACCOUNT_CORE_STORE.bindingRef]: core,
    [AWS_ACCOUNT_PII_STORE.bindingRef]: pii,
  });
  return {
    byBindingRef(bindingRef) {
      return Object.hasOwn(byRef, bindingRef) ? byRef[bindingRef] : null;
    },
    async activeSources(_tenantId, dataRole): Promise<AccountRouteSource[]> {
      if (dataRole === 'tenant_core/users') return [{ ...AWS_ACCOUNT_CORE_STORE, store: core }];
      if (dataRole === 'tenant_pii') return [{ ...AWS_ACCOUNT_PII_STORE, store: pii }];
      throw new Error('aws_account_stores_role_invalid');
    },
    async lookupForBucket() {
      throw new Error('aws_account_stores_lookup_unavailable');
    },
  };
}

/**
 * No account lifecycle event is delivered to a plugin: AWS runs no external plugin code (the same
 * decision a tenant's `denied` plugin setting stores on Cloudflare).
 */
export function createAwsAccountEventTargets(): AccountEventTargetResolver {
  return { resolve: async () => [] };
}
