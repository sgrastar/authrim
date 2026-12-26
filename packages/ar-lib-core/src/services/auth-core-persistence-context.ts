import { ensureDatabaseAdapter, type DatabaseAdapter, type DatabaseSource } from '../db';
import type { RuntimeProfileResolverEnv } from './runtime-profile-resolver';
import type { RuntimeDataPorts } from '../types/runtime-data-ports';
import type { AccountRouteSource, AccountStoreResolver } from '../types/account-stores';
import type { Env } from '../types/env';
import { resolveTenantMetadataContext } from './runtime-data-context';
import {
  resolveTenantDatabaseSourceFromRegistry,
  type TenantDatabaseRequestCache,
} from './tenant-database-resolver';

export interface AuthCorePersistenceEnv extends RuntimeProfileResolverEnv {
  RUNTIME_DATA_PORTS?: RuntimeDataPorts;
  ACCOUNT_STORES?: AccountStoreResolver;
  DB: DatabaseSource;
  DB_PII?: DatabaseSource;
  DB_ADMIN?: DatabaseSource;
  TENANT_RUNTIME_REGISTRY?: { get(key: string): Promise<string | null> };
  AUTHRIM_DEPLOYMENT_TARGET?: string;
}

export interface AuthCorePersistenceResolveOptions {
  tenantId?: string;
  requestCache?: TenantDatabaseRequestCache;
  /** `none`: a read that must leave no trace; see `TenantDatabaseResolveOptions.sideEffects`. */
  sideEffects?: 'none';
}

export async function resolveAuthCorePersistenceSourceFromEnv(
  env: AuthCorePersistenceEnv,
  options: AuthCorePersistenceResolveOptions = {}
): Promise<DatabaseSource> {
  if (options.tenantId) {
    if (env.RUNTIME_DATA_PORTS) {
      const metadata = await resolveTenantMetadataContext(env as Env, options.tenantId);
      return metadata.coreDb;
    }
    const resolved = await resolveTenantDatabaseSourceFromRegistry(env, {
      tenantId: options.tenantId,
      role: 'tenant_core',
      dataRole: 'tenant_core/default',
      shardGroup: 'default',
      shardIndex: 0,
      deploymentTarget: env.AUTHRIM_DEPLOYMENT_TARGET,
      requestCache: options.requestCache,
      sideEffects: options.sideEffects,
    });
    return resolved.source;
  }
  if (!env.DB_ADMIN) throw new Error('auth_core_admin_database_required');
  return env.DB_ADMIN;
}

export async function resolveAuthCorePersistenceAdapterFromEnv(
  env: AuthCorePersistenceEnv,
  partition: string = 'auth-core',
  options: AuthCorePersistenceResolveOptions = {}
): Promise<DatabaseAdapter> {
  const source = await resolveAuthCorePersistenceSourceFromEnv(env, options);
  return ensureDatabaseAdapter(source, partition);
}

/** The one store of the role: with several, none of them is the tenant's default. */
async function onlyAccountStore(
  stores: AccountStoreResolver,
  tenantId: string,
  dataRole: AccountRouteSource['dataRole']
): Promise<DatabaseSource> {
  const sources = await stores.activeSources(tenantId, dataRole);
  if (sources.length !== 1) throw new Error('tenant_user_store_not_unique');
  return sources[0].store;
}

export async function resolveTenantUserStoreSourcesFromEnv(
  env: AuthCorePersistenceEnv,
  tenantId: string,
  requestCache?: TenantDatabaseRequestCache
): Promise<{ coreDb: DatabaseSource; piiDb: DatabaseSource }> {
  if (env.ACCOUNT_STORES) {
    const [coreDb, piiDb] = await Promise.all([
      onlyAccountStore(env.ACCOUNT_STORES, tenantId, 'tenant_core/users'),
      onlyAccountStore(env.ACCOUNT_STORES, tenantId, 'tenant_pii'),
    ]);
    return { coreDb, piiDb };
  }
  const [core, pii] = await Promise.all([
    resolveTenantDatabaseSourceFromRegistry(env, {
      tenantId,
      role: 'tenant_core',
      dataRole: 'tenant_core/users',
      shardGroup: 'default',
      shardIndex: 0,
      deploymentTarget: env.AUTHRIM_DEPLOYMENT_TARGET,
      requestCache,
    }),
    resolveTenantDatabaseSourceFromRegistry(env, {
      tenantId,
      role: 'tenant_pii',
      dataRole: 'tenant_pii',
      shardGroup: 'default',
      shardIndex: 0,
      deploymentTarget: env.AUTHRIM_DEPLOYMENT_TARGET,
      requestCache,
    }),
  ]);
  return { coreDb: core.source, piiDb: pii.source };
}

// Compatibility name for integrations that now resolve through the Control Plane registry.
export const resolveUserStoreRuntimeSourcesFromEnv = resolveTenantUserStoreSourcesFromEnv;
