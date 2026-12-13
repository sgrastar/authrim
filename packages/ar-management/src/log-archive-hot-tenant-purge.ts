import { ensureDatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import { resolveLogIcebergConfig } from '@authrim/ar-lib-core/services/log-iceberg-config';
import { requestLogIcebergTenantPurge } from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import { deriveTenantKeyFromTenantId } from '@authrim/ar-lib-logging/contract';

export type HotTenantPurgeRegistration =
  | { status: 'registered'; scopes: number }
  | { status: 'skipped'; reason: string };

/**
 * Asks the hot log archive to drop a deleted tenant's rows before their retention expires. Called by
 * the tenant deletion job after the tenant is marked deleted; the log maintenance loop does the
 * removal (each retention job applies the request at its next clean start) and the job does not
 * wait for it. Idempotent: scopes already requested or purged are left alone. A tenant that never
 * wrote a log has no retention job and nothing to purge.
 */
export async function registerHotTenantPurge(
  env: Env,
  tenantId: string
): Promise<HotTenantPurgeRegistration> {
  // No hot archive configured at all (the setting is absent): nothing was ever archived.
  if (env.AUTHRIM_LOG_ARCHIVE_MODE === undefined)
    return { status: 'skipped', reason: 'hot_not_configured' };
  const config = resolveLogIcebergConfig(env);
  // Hot-only keeps no retention jobs either and nothing removes its rows: the deleted tenant's
  // records stay in the Admin database. Named apart from local staging so the job result says so.
  if (config.hotOnly) return { status: 'skipped', reason: 'hot_only_no_purge' };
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
