import {
  ColdCompactor,
  IcebergRestCatalog,
  R2IcebergObjectStore,
  inspectLogArchiveColdTable,
  logArchiveColdFingerprint,
  type IcebergCatalogPort,
} from '@authrim/ar-lib-logging/iceberg';
import type { Env } from '@authrim/ar-lib-core';

/** One run merges at most this many sets, so a backlog is spread over several runs. */
export const COLD_COMPACTION_MAX_SETS_PER_RUN = 8;
/**
 * No new merge starts after this long, so the rest of the scheduled invocation (drift notices,
 * artifact cleanup) keeps its time; whatever is left is picked up by the next run.
 */
export const COLD_COMPACTION_RUN_BUDGET_MS = 4 * 60 * 1000;

const COLD_VARS = [
  'AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID',
  'AUTHRIM_LOG_ARCHIVE_COLD_BUCKET',
  'AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI',
  'AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE',
  'AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE',
  'AUTHRIM_LOG_ARCHIVE_COLD_TABLE',
  'AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID',
  'AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT',
] as const;

/** True when any cold setting exists (even a partial one), so a half-wired deploy is not hidden. */
export function coldArchiveTouched(
  env: Pick<
    Env,
    (typeof COLD_VARS)[number] | 'LOG_ARCHIVE_COLD' | 'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN'
  >
): boolean {
  return (
    COLD_VARS.some((key) => env[key] !== undefined) ||
    Boolean(env.LOG_ARCHIVE_COLD) ||
    env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN !== undefined
  );
}

export interface ColdArchiveConfig {
  physicalFingerprint: string;
  bucket: string;
  catalogUri: string;
  warehouse: string;
  namespace: string;
  table: string;
  tableUuid: string;
}

/**
 * The cold archive is optional. No variable at all means "not configured" (undefined); a partial
 * or inconsistent set is an error, so a half-wired deploy fails loudly instead of doing nothing.
 */
export function resolveColdArchiveConfig(
  env: Pick<
    Env,
    (typeof COLD_VARS)[number] | 'LOG_ARCHIVE_COLD' | 'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN'
  >
): ColdArchiveConfig | undefined {
  const present = COLD_VARS.filter((key) => env[key] !== undefined && env[key] !== '');
  if (!coldArchiveTouched(env)) return undefined;
  if (present.length !== COLD_VARS.length)
    throw new Error('log_archive_cold_configuration_partial');
  if (!env.LOG_ARCHIVE_COLD) throw new Error('log_archive_cold_bucket_binding_missing');
  if (!env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN)
    throw new Error('log_archive_cold_catalog_credentials_unavailable');
  const accountId = env.AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID!;
  const bucket = env.AUTHRIM_LOG_ARCHIVE_COLD_BUCKET!;
  // The token is sent to this URI, so it must be exactly the account's Data Catalog for the bucket.
  if (!/^[a-f0-9]{32}$/u.test(accountId) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket))
    throw new Error('log_archive_cold_configuration_invalid');
  if (
    env.AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE !== `${accountId}_${bucket}` ||
    env.AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI !==
      `https://catalog.cloudflarestorage.com/${accountId}/${bucket}`
  )
    throw new Error('log_archive_cold_configuration_invalid');
  return {
    physicalFingerprint: env.AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT!,
    bucket: env.AUTHRIM_LOG_ARCHIVE_COLD_BUCKET!,
    catalogUri: env.AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI,
    warehouse: env.AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE,
    namespace: env.AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE!,
    table: env.AUTHRIM_LOG_ARCHIVE_COLD_TABLE!,
    tableUuid: env.AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID!,
  };
}

export interface ColdCompactionRunOptions {
  /** Throws once the run's lease is no longer held; checked before every object write. */
  assertLease: () => Promise<void>;
  now?: () => number;
  /** Injected in tests; defaults to a REST catalog built from the environment. */
  createCatalog?: (config: ColdArchiveConfig, token: string) => IcebergRestCatalog;
}

/**
 * Merges small files of the cold table and, when due, rewrites its manifests. Returns counts only
 * (no tenant data) for the maintenance dashboard.
 */
export async function runColdArchiveCompaction(
  env: Env,
  options: ColdCompactionRunOptions
): Promise<Record<string, unknown>> {
  const config = resolveColdArchiveConfig(env);
  if (!config) return { configured: false };
  const now = options.now ?? Date.now;
  const startedAt = now();
  const outOfTime = () => now() - startedAt > COLD_COMPACTION_RUN_BUDGET_MS;
  const catalog = (options.createCatalog ?? defaultCatalog)(
    config,
    env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN!
  );

  // Pin the table before anything is read or written: a replaced table must never be compacted.
  const loaded = await catalog.loadTable();
  const metadata = inspectLogArchiveColdTable(loaded.metadata);
  await assertPinned(config, metadata, undefined);
  const location = metadata.location;
  // The compactor reloads the table several times; each reload must still be the pinned table.
  const pinned: IcebergCatalogPort = {
    loadTable: async () => {
      const table = await catalog.loadTable();
      await assertPinned(config, inspectLogArchiveColdTable(table.metadata), location);
      return table;
    },
    commit: (...args: Parameters<IcebergCatalogPort['commit']>) => catalog.commit(...args),
  };

  const store = new R2IcebergObjectStore(env.LOG_ARCHIVE_COLD!, location);
  // An empty table touches no object, so a binding that points at the wrong bucket would go
  // unnoticed: the catalog's current metadata file must be readable through the binding.
  try {
    await store.size(loaded.metadataLocation);
  } catch (error) {
    // Only a missing object means a wrong binding; a transient R2 failure keeps its own cause.
    if (error instanceof Error && error.message === 'Iceberg object missing')
      throw new Error('log_archive_cold_bucket_binding_mismatch');
    throw error;
  }

  const compactor = new ColdCompactor({
    catalog: pinned,
    store,
    fence: { assertFence: options.assertLease },
    tableLocation: location,
  });

  // Manifests first: planning reads every manifest, so a long manifest list must be folded before
  // it can exceed the plan's object budget and block the merges for good.
  let manifestsRewritten = false;
  const due = await compactor.manifestRewriteDue();
  if (due.due && due.baseSnapshotId && !outOfTime()) {
    await options.assertLease();
    if (!outOfTime()) {
      const rewrite = await compactor.rewriteManifests(due.baseSnapshotId);
      manifestsRewritten = rewrite.status === 'committed';
    }
  }

  let committed = 0;
  let skipped = 0;
  let inputFiles = 0;
  let outputFiles = 0;
  const summary = (plannedSets: number) => ({
    configured: true,
    plannedSets,
    committedSets: committed,
    skippedSets: skipped,
    inputFiles,
    outputFiles,
    manifestsRewritten,
    budgetExhausted: outOfTime(),
  });
  if (outOfTime()) return summary(0);
  const plan = await compactor.plan(now());
  const sets = plan?.sets.slice(0, COLD_COMPACTION_MAX_SETS_PER_RUN) ?? [];
  let baseSnapshotId = plan?.baseSnapshotId;
  for (const set of sets) {
    if (!baseSnapshotId || outOfTime()) break;
    await options.assertLease();
    if (outOfTime()) break;
    const result = await compactor.compactSet(set, baseSnapshotId);
    if (result.status === 'committed') {
      committed += 1;
      inputFiles += result.inputFiles;
      outputFiles += result.outputFiles;
      // Each commit moves the main snapshot; the next set is planned against the new head.
      baseSnapshotId = result.snapshotId;
    } else {
      // Already applied or inputs changed: the head is not known to be ours, so re-plan next run.
      skipped += 1;
      break;
    }
  }

  return summary(plan?.sets.length ?? 0);
}

export function defaultCatalog(config: ColdArchiveConfig, token: string): IcebergRestCatalog {
  return new IcebergRestCatalog({
    uri: config.catalogUri,
    warehouse: config.warehouse,
    namespace: [config.namespace],
    table: config.table,
    bucketName: config.bucket,
    token,
    tableKind: 'cold',
  });
}

export async function assertPinned(
  config: ColdArchiveConfig,
  metadata: { 'table-uuid': string; location: string },
  location: string | undefined
): Promise<void> {
  if (metadata['table-uuid'] !== config.tableUuid)
    throw new Error('log_archive_cold_table_changed');
  if (!metadata.location.startsWith(`s3://${config.bucket}/`))
    throw new Error('log_archive_cold_location_changed');
  if (location !== undefined && metadata.location !== location)
    throw new Error('log_archive_cold_location_changed');
  if ((await logArchiveColdFingerprint(metadata)) !== config.physicalFingerprint)
    throw new Error('log_archive_cold_physical_fingerprint_changed');
}
