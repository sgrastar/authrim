import { fetchManifestEntries, icebergManifestList } from 'icebird/src/manifest.js';
import {
  canRewriteSpec,
  partitionSchema,
  stageSnapshotForRewriteManifests,
  writeManifestFile,
} from 'icebird/src/write/rewrite-manifests.js';
import { newSnapshotId } from 'icebird/src/write/stage.js';
import { findAppliedCompaction, wholeObjectResolver } from './cold-compactor.js';
import { COLD_WRITER_LIMITS } from './cold-writer.js';
import { inspectLogArchiveTable, logArchivePhysicalFingerprint } from './physical-schema.js';
import { digest, type IcebergWriterLimits } from './writer.js';
import {
  IcebergBatchCollisionError,
  IcebergBudgetError,
  IcebergCatalogConflictError,
  IcebergCommitUnknownError,
  type IcebergCatalogPort,
  type IcebergLoadedTable,
  type IcebergObjectStore,
  type IcebergTableMetadata,
} from './types.js';

/**
 * The hot table gets one manifest per Pipelines commit and the provider's own maintenance does not
 * fold small new ones, so a current-engine read opens one object per manifest. This folds the older
 * data manifests into a few larger ones (one `replace` snapshot; no data file is read or written).
 *
 * It is due once the current snapshot lists more data manifests than this.
 */
export const HOT_MANIFEST_REWRITE_THRESHOLD = 16;
/** The newest commits are left alone: the provider's maintenance may still be replacing them. */
export const HOT_MANIFEST_KEEP_RECENT = 5;
const HOT_MANIFEST_TARGET_BYTES = 1024 * 1024;
/**
 * One run folds at most this much, oldest first; a longer backlog is folded over several runs.
 * Bounded by what the decoder holds (every entry of every folded manifest is in memory at once) and
 * by the object budget (the list is read again before staging).
 */
const MAX_FOLDED_MANIFESTS = 128;
const MAX_FOLDED_ENTRIES = 20_000;
const MAX_FOLDED_BYTES = 4 * 1024 * 1024;
const REWRITE_DEADLINE_MS = 25_000;
/** Summary key stamped on the rewrite's snapshot (when it ran, for the status view). */
export const HOT_MANIFEST_REWRITE_MARKER = 'authrim.hot-manifest-rewrite';

/** Reads a rewrite makes: the list, every folded manifest, and the new manifests it writes. */
export const HOT_MANIFEST_REWRITE_LIMITS: IcebergWriterLimits = Object.freeze({
  ...COLD_WRITER_LIMITS,
  maxRows: 1,
  maxObjects: 512,
  maxFileBytes: 8 * 1024 * 1024,
  maxReadBytes: 16 * 1024 * 1024,
  maxWriteBytes: 24 * 1024 * 1024,
  maxCommitAttempts: 2,
});

export type HotManifestRewriteResult =
  | {
      status: 'committed';
      snapshotId: string;
      manifestsBefore: number;
      manifestsAfter: number;
    }
  | { status: 'already-applied'; snapshotId: string }
  | {
      status: 'skipped';
      reason: 'below-threshold' | 'nothing-to-rewrite' | 'manifests-replaced' | 'head-moved';
      manifests: number;
    };

/** Exclusive-run guard; the host backs it with a lease and it must throw once the lease is lost. */
export interface HotManifestFence {
  assertFence(): Promise<void>;
}

type ManifestResolver = Parameters<typeof icebergManifestList>[0]['resolver'];

/** Data manifests of the current snapshot, oldest first (by sequence number, then path). */
async function listDataManifests(metadata: IcebergTableMetadata, resolver: ManifestResolver) {
  const { manifests } = await icebergManifestList({ metadata, resolver });
  const specId = metadata['default-spec-id'];
  const data = manifests.filter(
    (manifest) => (manifest.content ?? 0) === 0 && (manifest.partition_spec_id ?? 0) === specId
  );
  data.sort((a, b) => {
    const left = BigInt(a.sequence_number ?? 0);
    const right = BigInt(b.sequence_number ?? 0);
    if (left !== right) return left < right ? -1 : 1;
    return a.manifest_path < b.manifest_path ? -1 : a.manifest_path > b.manifest_path ? 1 : 0;
  });
  return data;
}

/** Identity of one rewrite: the table and the exact manifests it folds (retry-safe, collision-safe). */
async function rewriteIdentity(tableUuid: string, replacedPaths: string[]) {
  const batchDigest = await digest(
    JSON.stringify(['hot-manifest-rewrite-v1', tableUuid, [...replacedPaths].sort()])
  );
  return { batchId: `hot_mf_${batchDigest.slice(0, 48)}`, batchDigest };
}

/**
 * Number of data manifests the current snapshot lists, and when the last rewrite ran. For the
 * platform status view; one manifest-list read, no manifest is opened.
 */
export async function hotManifestStatus(options: {
  table: IcebergLoadedTable;
  store: IcebergObjectStore;
}): Promise<{ dataManifests: number; lastRewriteAt: number | null }> {
  const metadata = options.table.metadata;
  const lastRewriteAt =
    (metadata.snapshots ?? [])
      .filter(
        (snapshot) =>
          // A later snapshot copies the previous summary (a GC fence, for one): only the `replace`
          // snapshot the rewrite itself committed counts.
          (snapshot.summary as Record<string, string | undefined> | undefined)?.operation ===
            'replace' &&
          (snapshot.summary as Record<string, string | undefined> | undefined)?.[
            HOT_MANIFEST_REWRITE_MARKER
          ] === '1'
      )
      .map((snapshot) => Number(snapshot['timestamp-ms']))
      .sort((a, b) => b - a)[0] ?? null;
  if (metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0)
    return { dataManifests: 0, lastRewriteAt };
  const resolver = wholeObjectResolver(
    options.store,
    `hot-mf-status:${metadata['table-uuid']}`,
    HOT_MANIFEST_REWRITE_LIMITS,
    Date.now() + REWRITE_DEADLINE_MS
  );
  const data = await listDataManifests(metadata, resolver);
  return { dataManifests: data.length, lastRewriteAt };
}

export class HotManifestRewriter {
  constructor(
    private readonly options: {
      catalog: IcebergCatalogPort;
      store: IcebergObjectStore;
      fence: HotManifestFence;
      tableLocation: string;
      /** The activated table's identity and physical shape; a replaced table is never rewritten. */
      tableUuid: string;
      physicalFingerprint: string;
      threshold?: number;
      keepRecent?: number;
      /** Test hook: lower the per-run entry budget. */
      maxFoldedEntries?: number;
    }
  ) {}

  private async load(): Promise<IcebergLoadedTable> {
    const table = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveTable(table.metadata).metadata;
    if (metadata['table-uuid'] !== this.options.tableUuid)
      throw new IcebergBatchCollisionError('Archive table identity changed');
    if (metadata.location !== this.options.tableLocation)
      throw new Error('Archive table location changed');
    if ((await logArchivePhysicalFingerprint(metadata)) !== this.options.physicalFingerprint)
      throw new IcebergBatchCollisionError('Archive physical schema changed');
    return table;
  }

  /** Every object write re-checks the lease and the deadline, so a lost lease stops further writes. */
  private resolver(identity: string, deadline: number) {
    const { store, fence } = this.options;
    const guarded: IcebergObjectStore = {
      read: (path, maximumBytes) => store.read(path, maximumBytes),
      ...(store.size ? { size: (path: string) => store.size!(path) } : {}),
      ...(store.readRange
        ? {
            readRange: (path: string, offset: number, length: number) =>
              store.readRange!(path, offset, length),
          }
        : {}),
      putImmutable: async (path, bytes, id) => {
        await fence.assertFence();
        if (Date.now() > deadline)
          throw new IcebergBudgetError('Hot manifest rewrite deadline exceeded');
        return store.putImmutable(path, bytes, id);
      },
    };
    return wholeObjectResolver(guarded, identity, HOT_MANIFEST_REWRITE_LIMITS, deadline);
  }

  /** Cheap check: one manifest-list read. */
  async due(): Promise<{ due: boolean; manifests: number }> {
    const table = await this.load();
    const status = await hotManifestStatus({ table, store: this.options.store });
    return {
      due: status.dataManifests > (this.options.threshold ?? HOT_MANIFEST_REWRITE_THRESHOLD),
      manifests: status.dataManifests,
    };
  }

  async rewrite(): Promise<HotManifestRewriteResult> {
    const threshold = this.options.threshold ?? HOT_MANIFEST_REWRITE_THRESHOLD;
    const keepRecent = this.options.keepRecent ?? HOT_MANIFEST_KEEP_RECENT;
    const deadline = Date.now() + REWRITE_DEADLINE_MS;
    let table = await this.load();
    for (let attempt = 0; attempt < HOT_MANIFEST_REWRITE_LIMITS.maxCommitAttempts; attempt++) {
      const metadata = table.metadata;
      if (metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0)
        return { status: 'skipped', reason: 'below-threshold', manifests: 0 };
      await this.options.fence.assertFence();
      const resolver = this.resolver(`${metadata['table-uuid']}:hot-mf:${attempt}`, deadline);
      const data = await listDataManifests(metadata, resolver);
      if (data.length <= threshold)
        return { status: 'skipped', reason: 'below-threshold', manifests: data.length };
      // Never the newest commits (not manifests: one commit can add several): every manifest added
      // by one of the newest snapshots stays. The rest is taken oldest first up to the run's bounds.
      const newest = new Map<string, bigint>();
      for (const manifest of data) {
        const key = String(manifest.added_snapshot_id);
        const sequence = BigInt(manifest.sequence_number ?? 0);
        const seen = newest.get(key);
        if (seen === undefined || sequence > seen) newest.set(key, sequence);
      }
      const protectedSnapshots = new Set(
        [...newest.entries()]
          .sort((a, b) => (a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1))
          .slice(0, keepRecent)
          .map(([key]) => key)
      );
      const selected = [];
      let foldedEntries = 0;
      let foldedBytes = 0;
      for (const manifest of data) {
        if (protectedSnapshots.has(String(manifest.added_snapshot_id))) continue;
        const entriesHere =
          Number(manifest.added_files_count) +
          Number(manifest.existing_files_count) +
          Number(manifest.deleted_files_count);
        const bytesHere = Number(manifest.manifest_length);
        if (!Number.isSafeInteger(entriesHere) || !Number.isSafeInteger(bytesHere))
          throw new Error('Hot manifest list entry has no usable counts');
        if (selected.length >= MAX_FOLDED_MANIFESTS) break;
        // One manifest too large for the remaining budget stays as it is; later, smaller ones can
        // still be folded, so a single huge manifest never blocks the job for good.
        if (
          foldedEntries + entriesHere > (this.options.maxFoldedEntries ?? MAX_FOLDED_ENTRIES) ||
          foldedBytes + bytesHere > MAX_FOLDED_BYTES
        )
          continue;
        selected.push(manifest);
        foldedEntries += entriesHere;
        foldedBytes += bytesHere;
      }
      if (selected.length < 2)
        return { status: 'skipped', reason: 'nothing-to-rewrite', manifests: data.length };

      const specId = metadata['default-spec-id'];
      const spec = metadata['partition-specs'].find((candidate) => candidate['spec-id'] === specId);
      const schema = spec ? partitionSchema(metadata, spec) : undefined;
      if (!spec || !schema || !canRewriteSpec(schema, spec))
        throw new Error('Archive partition spec cannot be rewritten');
      const replacedPaths = selected.map((manifest) => manifest.manifest_path);
      const { batchId, batchDigest } = await rewriteIdentity(metadata['table-uuid'], replacedPaths);
      const applied = findAppliedCompaction(metadata, batchId, batchDigest);
      if (applied) return { status: 'already-applied', snapshotId: applied };

      // Live entries of exactly the folded manifests, carried as EXISTING with their own sequence
      // numbers (so delete applicability is unchanged); tombstones are dropped.
      const entries = [];
      let expectedLive = 0;
      for (const manifest of selected) {
        expectedLive += Number(manifest.added_files_count) + Number(manifest.existing_files_count);
        for (const entry of await fetchManifestEntries(manifest, resolver))
          if (entry.status !== 2) entries.push({ ...entry, status: 0 as const });
      }
      if (entries.length !== expectedLive)
        throw new IcebergBatchCollisionError('Hot manifest rewrite changed the live entry count');

      const snapshotId = newSnapshotId(metadata);
      const manifestUuid = crypto.randomUUID();
      const totalBytes = selected.reduce((sum, m) => sum + Number(m.manifest_length), 0);
      const outputs = Math.max(1, Math.ceil(totalBytes / HOT_MANIFEST_TARGET_BYTES));
      if (outputs >= selected.length)
        return { status: 'skipped', reason: 'nothing-to-rewrite', manifests: data.length };
      const formatVersion = metadata['format-version'] as 2 | 3;
      const sequenceNumber = BigInt(metadata['last-sequence-number'] ?? 0) + 1n;
      const perManifest = Math.max(1, Math.ceil(entries.length / outputs));
      const manifests = [];
      for (let i = 0; i < entries.length; i += perManifest) {
        manifests.push(
          await writeManifestFile({
            resolver,
            manifestPath: `${this.options.tableLocation}/metadata/${manifestUuid}-m${manifests.length}.avro`,
            schema,
            spec,
            content: 0,
            entries: entries.slice(i, i + perManifest),
            snapshotId,
            sequenceNumber,
            formatVersion,
          })
        );
      }
      const prepared = {
        snapshotId,
        manifestUuid,
        formatVersion,
        replacedPaths: new Set(replacedPaths),
        replacedFirstRowIds: new Map(
          selected.map((m) => [
            m.manifest_path,
            m.first_row_id == null ? undefined : BigInt(m.first_row_id),
          ])
        ),
        manifests,
        entriesProcessed: entries.length,
        writtenFiles: manifests.map((m) => m.manifest_path),
      };

      // The head may have moved while the manifests were written: stage against the freshest
      // metadata (commits made meanwhile are carried forward untouched).
      const fresh = await this.load();
      const staged = await stageSnapshotForRewriteManifests({
        tableUrl: this.options.tableLocation,
        metadata: fresh.metadata,
        prepared,
        resolver,
      });
      // A folded manifest is gone: the provider replaced it. Nothing to retry on this base.
      if (!staged)
        return { status: 'skipped', reason: 'manifests-replaced', manifests: data.length };
      const summary = staged.snapshot.summary as Record<string, string | undefined>;
      if (summary.operation !== 'replace')
        throw new IcebergBatchCollisionError('Hot manifest rewrite is not a replace snapshot');
      summary['authrim.batch-id'] = batchId;
      summary['authrim.batch-digest'] = batchDigest;
      summary[HOT_MANIFEST_REWRITE_MARKER] = '1';
      staged.requirements.push(
        {
          type: 'assert-current-schema-id',
          'current-schema-id': fresh.metadata['current-schema-id'],
        },
        { type: 'assert-default-spec-id', 'default-spec-id': fresh.metadata['default-spec-id'] },
        {
          type: 'assert-default-sort-order-id',
          'default-sort-order-id': fresh.metadata['default-sort-order-id'],
        }
      );
      await this.options.fence.assertFence();
      if (Date.now() > deadline)
        throw new IcebergBudgetError('Hot manifest rewrite deadline exceeded before commit');
      try {
        await this.options.catalog.commit(staged);
      } catch (error) {
        if (
          !(error instanceof IcebergCatalogConflictError) &&
          !(error instanceof IcebergCommitUnknownError)
        )
          throw error;
        table = await this.load();
        const done = findAppliedCompaction(table.metadata, batchId, batchDigest);
        if (done) return { status: 'already-applied', snapshotId: done };
        if (error instanceof IcebergCommitUnknownError) throw error;
        // The head moved under the commit: plan once more against the new head.
        continue;
      }
      table = await this.load();
      const committed = findAppliedCompaction(table.metadata, batchId, batchDigest);
      if (!committed)
        throw new IcebergCommitUnknownError(
          'Hot manifest rewrite not confirmed in current history'
        );
      return {
        status: 'committed',
        snapshotId: committed,
        manifestsBefore: data.length,
        manifestsAfter: data.length - selected.length + manifests.length,
      };
    }
    return { status: 'skipped', reason: 'head-moved', manifests: 0 };
  }
}
