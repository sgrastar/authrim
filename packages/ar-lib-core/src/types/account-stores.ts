import type { DatabaseSource } from '../db/adapter-source';
import type { ResolvedLookupHmacKeys } from '../services/lookup-directory/hmac-key-state';

/**
 * Ports through which account create/delete reach the account stores, the Lookup HMAC keys and
 * the account event targets on a runtime other than Workers. Only the types live here: the
 * Workers implementations are in ar-management (which ar-lib-core never imports), the AWS ones in
 * ar-runtime-aws. Cloudflare never sets these keys and keeps its registry-based path.
 */

/** One active account store route of a tenant, with exactly the fields the route checks read. */
export interface AccountRouteSource {
  dataRole: 'tenant_core/users' | 'tenant_pii';
  residencyPartition: string;
  shardId: string;
  bindingRef: string;
  /** The binding's route generation (Workers: `ResolvedTenantStore.bindingRouteGeneration`). */
  routeGeneration: number;
  /** The store itself; each call site wraps it as it does today. */
  store: DatabaseSource;
}

export interface AccountStoreResolver {
  /** The store a route names, or null; each call site throws its own error name for null. */
  byBindingRef(bindingRef: string): DatabaseSource | null;
  /** Active route sources of one tenant and ONE data role (exact search fan-out, tombstone reads). */
  activeSources(
    tenantId: string,
    dataRole: AccountRouteSource['dataRole']
  ): Promise<AccountRouteSource[]>;
  /** Cloudflare's repair fallback (stores bound but not in the registry); absent elsewhere. */
  boundCoreSources?(): Promise<Array<{ bindingRef: string; store: DatabaseSource }>>;
  /** The Lookup store(s) for one virtual bucket. */
  lookupForBucket(virtualBucket: number): Promise<DatabaseSource>;
}

/** Lookup HMAC keys from the deployment instead of the signed runtime registry. */
export interface LookupHmacKeyProvider {
  load(options: { nowMs: number }): Promise<ResolvedLookupHmacKeys>;
}

/** A plugin installation an account lifecycle event is delivered to. */
export interface AccountEventTarget {
  installationId: string;
  capability: 'hook.account.lifecycle';
}

/** The account lifecycle event targets of a tenant, without a plugin runner. */
export interface AccountEventTargetResolver {
  resolve(tenantId: string): Promise<AccountEventTarget[]>;
}
