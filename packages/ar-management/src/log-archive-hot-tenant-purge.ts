import { ensureDatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import { resolveLogIcebergConfig } from '@authrim/ar-lib-core/services/log-iceberg-config';
import { requestLogIcebergTenantPurge } from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import { requestLogIcebergHotOnlyTenantPurge } from '@authrim/ar-lib-core/services/log-iceberg-hot-only-deletion';
import { deriveTenantKeyFromTenantId } from '@authrim/ar-lib-logging/contract';

export type HotTenantPurgeRegistration =
  | { status: 'registered'; scopes: number }
  | { status: 'skipped'; reason: string };

/**
 * Asks the hot log archive to drop a deleted tenant's rows before their retention expires. Called by
 * the tenant deletion job after the tenant is marked deleted; the log maintenance loop does the
 * removal (each retention job applies the request at its next clean start) and the job does not
 * wait for it. Idempotent: scopes already requested or purged are left alone. A tenant that never
 * wrote a log has no retention job and nothing to purge. A hot-only store has no retention jobs:
 * it records one purge request for the tenant, which its maintenance run carries out.
 */
export async function registerHotTenantPurge(
  env: Env,
  tenantId: string
): Promise<HotTenantPurgeRegistration> {
  // No hot archive configured at all (the setting is absent): nothing was ever archived.
  if (env.AUTHRIM_LOG_ARCHIVE_MODE === undefined)
    return { status: 'skipped', reason: 'hot_not_configured' };
  const config = resolveLogIcebergConfig(env);
  if (config.hotOnly) {
    // Hot-only keeps no retention jobs; its records are Admin database rows keyed by tenant ID.
    // One request row per tenant is what the log maintenance run works through (`scopes` is 1
    // when this call made it, 0 when it already existed). No Core lookup of the tenant key.
    if (!env.DB_ADMIN) throw new Error('hot_tenant_purge_admin_database_missing');
    const scopes = await requestLogIcebergHotOnlyTenantPurge(
      config,
      ensureDatabaseAdapter(env.DB_ADMIN, 'tenant-deletion-hot-purge'),
      tenantId
    );
    return { status: 'registered', scopes };
  }
  // Local staging keeps no retention jobs (no remote table), so there is nothing to request.
  if (config.localStagingOnly) return { status: 'skipped', reason: 'hot_local_staging' };
  // An archive exists: a missing database must stop the job (it retries) rather than let it
  // finish with the tenant's rows still in the hot archive.
  if (!env.DB_ADMIN) throw new Error('hot_tenant_purge_admin_database_missing');
  if (!env.DB) throw new Error('hot_tenant_purge_core_database_missing');
  const row = await ensureDatabaseAdapter(env.DB, 'tenant-deletion-hot-purge').queryOne<{
    tenant_key: string | null;
  }>('SELECT tenant_key FROM tenants WHERE id=?', [tenantId], {
    consistencyClass: 'primary_required',
  });
  // The writer refuses a tenant without a row; guessing a derived key could purge the wrong key.
  if (!row) throw new Error('hot_tenant_purge_tenant_row_missing');
  const tenantKey =
    row.tenant_key ?? (await deriveTenantKeyFromTenantId(tenantId, env.LOGGING_TENANT_KEY_SALT));
  const scopes = await requestLogIcebergTenantPurge(
    ensureDatabaseAdapter(env.DB_ADMIN, 'tenant-deletion-hot-purge'),
    config,
    tenantKey
  );
  return { status: 'registered', scopes };
}
