import {
  ColdCompactor,
  IcebergRestCatalog,
  R2IcebergObjectStore,
  inspectLogArchiveColdTable,
  type IcebergCatalogPort,
} from '@authrim/ar-lib-logging/iceberg';
import type { Env } from '@authrim/ar-lib-core';
import {
  assertPinned,
  defaultCatalog,
  resolveColdArchiveConfig,
  type ColdArchiveConfig,
} from '@authrim/ar-lib-core/services/log-archive-cold-archive';

/** One run merges at most this many sets, so a backlog is spread over several runs. */
export const COLD_COMPACTION_MAX_SETS_PER_RUN = 8;
/**
 * No new merge starts after this long, so the rest of the scheduled invocation (drift notices,
 * artifact cleanup) keeps its time; whatever is left is picked up by the next run.
 */
export const COLD_COMPACTION_RUN_BUDGET_MS = 4 * 60 * 1000;

export {
  coldArchiveTouched,
  resolveColdArchiveConfig,
  assertPinned,
  defaultCatalog,
  type ColdArchiveConfig,
} from '@authrim/ar-lib-core/services/log-archive-cold-archive';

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
