import type { D1Database } from '@cloudflare/workers-types';
import {
  createD1Adapter,
  isDatabaseAdapter,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  type AccountRouteSource,
  type AccountStoreResolver,
  type DatabaseAdapter,
  type DatabaseSource,
  type Env,
} from '@authrim/ar-lib-core';
import { createLookupBucketWriteResolver } from './lookup-bucket-write-route';

/** Today's fan-out bounds of the exact search and of the tombstone read (both 32 / 4). */
const MAX_STORES = 32;
const STORE_CONCURRENCY = 4;
const SAFE_BINDING_REF = /^[A-Z][A-Z0-9_]{0,127}$/u;

/**
 * The account stores on Workers, exactly as the call sites resolved them before the port: a
 * binding on `env`, the tenant's registry assignment, the bound-shard repair scan and the mirrored
 * Lookup write route. Nothing is validated here; each call site keeps its own checks and errors.
 */
export function createWorkersAccountStoreResolver(env: Env): AccountStoreResolver {
  let lookupResolver: ((virtualBucket: number) => Promise<D1Database>) | null = null;
  return {
    byBindingRef(bindingRef) {
      const value = (env as unknown as Record<string, unknown>)[bindingRef];
      if (!value || typeof value !== 'object') return null;
      return value as DatabaseSource;
    },
    async activeSources(tenantId, dataRole) {
      const resolved = await resolveTenantAssignedDatabaseSourcesFromRegistry(env, {
        tenantId,
        role: dataRole === 'tenant_pii' ? 'tenant_pii' : 'tenant_core',
        dataRole,
        maxStores: MAX_STORES,
        concurrency: STORE_CONCURRENCY,
      });
      return resolved.map(
        (source): AccountRouteSource => ({
          // The registry's own value: the call sites compare it with the role they asked for.
          dataRole: source.dataRole as AccountRouteSource['dataRole'],
          residencyPartition: source.residencyPartition,
          shardId: source.shardId,
          bindingRef: source.bindingRef,
          routeGeneration: source.bindingRouteGeneration,
          store: source.source,
        })
      );
    },
    async boundCoreSources() {
      return Object.entries(env as unknown as Record<string, unknown>)
        .filter(([bindingRef]) => SAFE_BINDING_REF.test(bindingRef))
        .slice(0, MAX_STORES * 4)
        .map(([bindingRef, value]) => ({ bindingRef, store: value as DatabaseSource }));
    },
    async lookupForBucket(virtualBucket) {
      // Kept only once it was created: a failed creation is tried again on the next call.
      lookupResolver ??= await createLookupBucketWriteResolver(env);
      return lookupResolver(virtualBucket);
    },
  };
}

/**
 * The Lookup write route for an operation. On Workers it is built (registry snapshot and signature
 * verified) here, where the caller awaits it, before any other step, as it always was; only the
 * per-bucket route is resolved later. A runtime's port resolves per bucket.
 */
export async function lookupWriteRouteFromEnv(
  env: Env,
  stores: AccountStoreResolver = accountStoreResolverFromEnv(env)
): Promise<(virtualBucket: number) => Promise<DatabaseSource>> {
  if (!env.ACCOUNT_STORES) return createLookupBucketWriteResolver(env);
  return (virtualBucket) => stores.lookupForBucket(virtualBucket);
}

/** The runtime's store port when it sets one (not Cloudflare), else the Workers resolver. */
export function accountStoreResolverFromEnv(env: Env): AccountStoreResolver {
  return env.ACCOUNT_STORES ?? createWorkersAccountStoreResolver(env);
}

/**
 * The account store a route's binding names, checked as the D1 binding checks did before the
 * port (a D1 database with sessions; an adapter from a runtime's port as given). Throws the call
 * site's own error code.
 */
export function accountStoreByBindingRef(
  resolver: AccountStoreResolver,
  bindingRef: string,
  errorCode: string
): DatabaseSource {
  const store = resolver.byBindingRef(bindingRef);
  if (!store || typeof store !== 'object') throw new Error(errorCode);
  if (!isDatabaseAdapter(store)) {
    const candidate = store as Partial<D1Database>;
    if (
      typeof candidate.prepare !== 'function' ||
      typeof candidate.batch !== 'function' ||
      typeof candidate.withSession !== 'function'
    ) {
      throw new Error(errorCode);
    }
  }
  return store;
}

/**
 * A D1 database behind the adapter interface that behaves as the raw D1 calls it replaces: no
 * retry, and an error surfaces as the very object D1 threw (not wrapped). Like those calls, every
 * read and write goes through one primary session opened here, in order.
 */
export function noRetryD1Adapter(
  db: D1Database,
  label: string,
  options: NoRetryAdapterOptions = {}
): DatabaseAdapter {
  const retryConfig = { maxRetries: 0, rethrowLastError: true };
  // A site that wrote on the database itself (outside any session) keeps doing so.
  if (options.session === false) return createD1Adapter(db, label, { retryConfig });
  if (typeof db.withSession !== 'function') throw new Error('d1_sessions_api_required');
  // A session has no `withSession`: the adapter then runs its primary reads on it as well.
  const session = db.withSession('first-primary') as unknown as D1Database;
  return createD1Adapter(session, label, { retryConfig });
}

export interface NoRetryAdapterOptions {
  /** `false`: on the database itself, as a raw `db.batch` / `db.prepare` site; default a session. */
  session?: boolean;
}

/** A site that used raw D1 (no retry): D1 through `noRetryD1Adapter`, an adapter as given. */
export function noRetryDatabaseAdapter(
  source: DatabaseSource,
  label: string,
  options: NoRetryAdapterOptions = {}
): DatabaseAdapter {
  return isDatabaseAdapter(source) ? source : noRetryD1Adapter(source, label, options);
}
