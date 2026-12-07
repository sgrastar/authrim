import { ensureDatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import { ensureColdTenantPurge } from '@authrim/ar-lib-core/services/log-archive-cold-sweeps';
import { deriveTenantKeyFromTenantId } from '@authrim/ar-lib-logging/contract';
import { coldArchiveTouched, resolveColdArchiveConfig } from './log-archive-cold-compaction';

export type ColdTenantPurgeRegistration =
  | { status: 'registered' }
  | { status: 'skipped'; reason: string };

/**
 * Records that a deleted tenant's rows must leave the cold log archive. Called by the tenant
 * deletion job after the tenant is marked deleted (the transfer then leaves its rows out, see
 * log-archive-cold-transfer-deleted-tenants.ts); the cold maintenance task does the removal and the
 * job does not wait for it. Registered whenever a cold archive is configured, whatever the transfer
 * flag says now: the flag may have been on before, and the sweep applies without it. Idempotent.
 */
export async function registerColdTenantPurge(
  env: Env,
  tenantId: string
): Promise<ColdTenantPurgeRegistration> {
  if (!coldArchiveTouched(env)) return { status: 'skipped', reason: 'cold_not_configured' };
  const config = resolveColdArchiveConfig(env);
  if (!config) return { status: 'skipped', reason: 'cold_not_configured' };
  // A cold archive exists: a missing database must stop the job (it retries) rather than let it
  // finish with the tenant's rows still in the cold table.
  if (!env.DB_ADMIN) throw new Error('cold_tenant_purge_admin_database_missing');
  if (!env.DB) throw new Error('cold_tenant_purge_core_database_missing');
  // The key the log writer used for this tenant: its row's (kept after deletion), else the derived one.
  const row = await ensureDatabaseAdapter(env.DB, 'tenant-deletion-cold-purge').queryOne<{
    tenant_key: string | null;
  }>('SELECT tenant_key FROM tenants WHERE id=?', [tenantId], {
    consistencyClass: 'primary_required',
  });
  // The writer refuses a tenant without a row; guessing a derived key here could purge the wrong
  // key and let the job finish with the real rows still in the cold table.
  if (!row) throw new Error('cold_tenant_purge_tenant_row_missing');
  const tenantKey =
    row.tenant_key ?? (await deriveTenantKeyFromTenantId(tenantId, env.LOGGING_TENANT_KEY_SALT));
  await ensureColdTenantPurge(ensureDatabaseAdapter(env.DB_ADMIN, 'tenant-deletion-cold-purge'), {
    coldTableUuid: config.tableUuid,
    tenantKey,
  });
  return { status: 'registered' };
}
