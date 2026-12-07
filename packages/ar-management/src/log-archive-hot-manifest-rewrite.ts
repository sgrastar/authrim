import { HotManifestRewriter } from '@authrim/ar-lib-logging/iceberg';
import type { Env } from '@authrim/ar-lib-core';
import {
  resolveLogIcebergConfig,
  type LogIcebergSettingsEnv,
} from '@authrim/ar-lib-core/services/log-iceberg-config';
import {
  createLogIcebergCatalog,
  createLogIcebergObjectStore,
  validateLogIcebergTable,
  type LogIcebergCatalogEnv,
} from '@authrim/ar-lib-core/services/log-iceberg-catalog';

/**
 * Why the hot-table manifest rewrite has nothing to do here, or null when it applies. Only the
 * remote Pipelines archive is rewritten: the scheduled mode proves completeness against exact
 * snapshots, and local staging has no remote table.
 */
export function hotManifestRewriteSkipReason(
  env: Pick<
    LogIcebergSettingsEnv,
    'AUTHRIM_LOG_ARCHIVE_MODE' | 'AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY'
  > &
    Pick<LogIcebergCatalogEnv, 'LOG_ARCHIVE' | 'LOG_ARCHIVE_CATALOG_WRITE_TOKEN'>
): string | null {
  if (env.AUTHRIM_LOG_ARCHIVE_MODE !== 'pipeline') return 'not_pipeline_mode';
  if (env.AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY === 'true') return 'local_staging_only';
  // A deployment without the bucket binding (or the catalog write token) simply skips: the job can
  // be deployed ahead of the binding without breaking the maintenance run.
  if (!env.LOG_ARCHIVE) return 'hot_binding_missing';
  if (!env.LOG_ARCHIVE_CATALOG_WRITE_TOKEN) return 'hot_catalog_credentials_missing';
  return null;
}

export interface HotManifestRewriteRunOptions {
  /** Throws once the run's lease is no longer held; checked before every object write. */
  assertLease: () => Promise<void>;
}

/** Folds the older data manifests of the hot table when there are too many. Counts only. */
export async function runHotArchiveManifestRewrite(
  env: Env,
  options: HotManifestRewriteRunOptions
): Promise<Record<string, unknown>> {
  const skipped = hotManifestRewriteSkipReason(env);
  if (skipped) return { skipped };
  const config = resolveLogIcebergConfig(env);
  if (config.localStagingOnly || config.mode !== 'pipeline')
    return { skipped: 'not_pipeline_mode' };
  const catalog = createLogIcebergCatalog(env, config, 'write');
  const loaded = await catalog.loadTable();
  // The same identity, location and physical-shape checks every other use of the table makes.
  await validateLogIcebergTable(config, loaded);
  const rewriter = new HotManifestRewriter({
    catalog,
    store: createLogIcebergObjectStore(env, loaded),
    fence: { assertFence: options.assertLease },
    tableLocation: loaded.metadata.location,
    tableUuid: config.tableUuid,
    physicalFingerprint: config.physicalFingerprint,
  });
  const due = await rewriter.due();
  if (!due.due) return { configured: true, due: false, manifests: due.manifests };
  await options.assertLease();
  const result = await rewriter.rewrite();
  return { configured: true, due: true, ...result };
}
