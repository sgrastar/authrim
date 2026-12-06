import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { COLD_COMPACTOR_LIMITS, wholeObjectResolver } from './cold-compactor.js';
import { listColdDataFiles, type ColdDataFile } from './cold-planner.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import { IcebergBudgetError, type IcebergCatalogPort, type IcebergObjectStore } from './types.js';

/** Identity of one archive row, as the readers and writers key it. */
export function coldRowKey(row: {
  tenant_key: string;
  source_dataset: string;
  event_id: string;
}): string {
  return JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
}

/** Upper bound of keys held for one bucket x day (a few hundred bytes each in memory). */
export const COLD_KEY_SET_MAX = 400_000;

/** Wall-clock budget of one listing or key read. */
const COLD_KEY_READ_DEADLINE_MS = 25_000;

/**
 * Read-only view of what the cold table already holds, so a transfer appends only what is missing
 * and can prove the day is complete. Reads whole data files (the cold table only holds files the
 * cold writer or compactor produced, at most ~8 MiB each).
 */
export class ColdTableReader {
  constructor(
    private readonly options: {
      catalog: IcebergCatalogPort;
      store: IcebergObjectStore;
      /** Throws once the caller may no longer read (lease lost). */
      assertFence?: () => Promise<void>;
    }
  ) {}

  private async files(): Promise<{ files: ColdDataFile[]; identity: string }> {
    const loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    const identity = `${metadata['table-uuid']}:${String(metadata['current-snapshot-id'])}`;
    const resolver = wholeObjectResolver(
      this.options.store,
      identity,
      COLD_COMPACTOR_LIMITS,
      Date.now() + COLD_KEY_READ_DEADLINE_MS
    );
    return { files: await listColdDataFiles({ metadata, resolver }), identity };
  }

  /** Rows the current snapshot holds for one UTC day, over every bucket. */
  async dayRecordCount(dayStartMs: number): Promise<number> {
    const { files } = await this.files();
    return files
      .filter((file) => file.dayStartMs === dayStartMs)
      .reduce((sum, file) => sum + file.recordCount, 0);
  }

  /** Keys of every row of one bucket and day (all tenants of the bucket). */
  async keys(
    bucket: number,
    dayStartMs: number,
    limits: { maxKeys?: number; deadline?: number } = {}
  ): Promise<Set<string>> {
    const maxKeys = limits.maxKeys ?? COLD_KEY_SET_MAX;
    const { files, identity } = await this.files();
    const wanted = files.filter((file) => file.bucket === bucket && file.dayStartMs === dayStartMs);
    const keys = new Set<string>();
    for (const file of wanted) {
      await this.options.assertFence?.();
      if (limits.deadline !== undefined && Date.now() > limits.deadline)
        throw new IcebergBudgetError('Cold key read deadline exceeded');
      const resolver = wholeObjectResolver(
        this.options.store,
        `${identity}:${file.path}`,
        COLD_COMPACTOR_LIMITS,
        Date.now() + COLD_KEY_READ_DEADLINE_MS
      );
      const buffer = await resolver.reader(file.path);
      const rows = await parquetReadObjects({
        file: buffer,
        compressors,
        columns: ['tenant_key', 'source_dataset', 'event_id'],
      });
      // Held in memory: a bucket x day this large needs a streamed (or smaller) comparison.
      if (keys.size + rows.length > maxKeys)
        throw new IcebergBudgetError('Cold key set budget exceeded');
      for (const row of rows)
        keys.add(
          coldRowKey({
            tenant_key: String(row.tenant_key),
            source_dataset: String(row.source_dataset),
            event_id: String(row.event_id),
          })
        );
    }
    return keys;
  }
}
