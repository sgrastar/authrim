import type { Env } from '@authrim/ar-lib-core';
import {
  R2IcebergObjectStore,
  inspectLogArchiveColdTable,
  type IcebergCatalogPort,
} from '@authrim/ar-lib-logging/iceberg';
import {
  assertPinned,
  defaultCatalog,
  type ColdArchiveConfig,
} from './log-archive-cold-compaction';

export interface OpenColdArchive {
  /** Pinned to the configured table on every load. */
  catalog: IcebergCatalogPort;
  store: R2IcebergObjectStore;
  location: string;
}

/**
 * Opens the cold table for reading and writing. The table is pinned before anything is read or
 * written (and on every reload), and the bucket binding is proven to hold the table: an empty table
 * touches no object, so a binding that points at the wrong bucket would otherwise go unnoticed.
 */
export async function openColdArchive(
  env: Env,
  config: ColdArchiveConfig
): Promise<OpenColdArchive> {
  const base = defaultCatalog(config, env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN!);
  const loaded = await base.loadTable();
  const metadata = inspectLogArchiveColdTable(loaded.metadata);
  await assertPinned(config, metadata, undefined);
  const location = metadata.location;
  const catalog: IcebergCatalogPort = {
    loadTable: async () => {
      const table = await base.loadTable();
      await assertPinned(config, inspectLogArchiveColdTable(table.metadata), location);
      return table;
    },
    commit: (...args: Parameters<IcebergCatalogPort['commit']>) => base.commit(...args),
  };
  const store = new R2IcebergObjectStore(env.LOG_ARCHIVE_COLD!, location);
  try {
    await store.size(loaded.metadataLocation);
  } catch (error) {
    if (error instanceof Error && error.message === 'Iceberg object missing')
      throw new Error('log_archive_cold_bucket_binding_mismatch');
    throw error;
  }
  return { catalog, store, location };
}
