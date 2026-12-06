import { icebergStageRewrite } from 'icebird/src/write/rewrite.js';
import {
  prepareRewriteManifests,
  stageSnapshotForRewriteManifests,
} from 'icebird/src/write/rewrite-manifests.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import { logArchiveColdFingerprint, COLD_WRITER_LIMITS } from './cold-writer.js';
import {
  COLD_COMPACTION_BOUNDS,
  COLD_COMPACTION_DEFAULTS,
  COLD_COMPACTION_TARGET_FILE_ROWS,
  coldCompactionIdentity,
  coldManifestRewriteIdentity,
  inspectColdManifestList,
  listColdDataFiles,
  planColdCompaction,
  resolveColdCompactionConfig,
  type ColdCompactionConfig,
  type ColdCompactionSet,
} from './cold-planner.js';
import { boundedResolver, type IcebergWriterLimits } from './writer.js';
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
 * Reads are bounded more generously than appends (a merge reads up to ~5 MiB of Parquet plus the
 * manifests) but stay inside the measured Workers memory budget (see `COLD_WRITER_LIMITS`).
 */
export const COLD_COMPACTOR_LIMITS: IcebergWriterLimits = Object.freeze({
  ...COLD_WRITER_LIMITS,
  maxRows: COLD_COMPACTION_DEFAULTS.maxSetRows,
  // List + every manifest (the cold writer adds one per commit; provider maintenance merges them)
  // + the input files. Small Avro files, so this bounds requests rather than memory.
  maxObjects: 512,
  maxFileBytes: 8 * 1024 * 1024,
  maxReadBytes: 16 * 1024 * 1024,
  maxWriteBytes: 24 * 1024 * 1024,
  maxCommitAttempts: 3,
});

/** Reads an execution makes beyond a plan: the manifest list twice, plus the merged input files. */
const PLAN_OBJECT_HEADROOM = 16;
/**
 * Every append adds a manifest and the writer never merges them, so the manifest list grows until
 * planning (which reads each manifest) would exceed its object budget. A dedicated manifest rewrite
 * (one `replace` snapshot, no data files touched) folds them into manifests of at most
 * `MANIFEST_REWRITE_TARGET_BYTES`; it is due once the list reaches `MANIFEST_REWRITE_THRESHOLD`.
 */
export const MANIFEST_REWRITE_THRESHOLD = 32;
const MANIFEST_REWRITE_TARGET_BYTES = 1024 * 1024;

/** Reserved for a read whose size is unknown beforehand: manifests are a few KiB; refined after the read. */
const UNKNOWN_OBJECT_RESERVATION_BYTES = 16 * 1024;

/** Wall-clock budget of one merge (planning has its own), shared by every read, write and commit. */
const COMPACTION_DEADLINE_MS = 25_000;

/**
 * Reads each object once, whole, instead of through the hot reader's range-read path (which makes
 * ~25 requests per Parquet file and has its own fixed 256-request cap). A merge only touches small
 * files, so one request per object keeps the request count equal to the object count and makes the
 * plan's budget an exact prediction of the execution's.
 *
 * The slot for an object is reserved synchronously and concurrent readers of the same path share
 * one in-flight read. The decoded size of these files (our own appends and merges, ~5 MiB of
 * Parquet at most) is not inspected before decoding as the hot reader does; the bytes budget
 * bounds what is held, and PR-D measures the real memory.
 */
export function wholeObjectResolver(
  store: IcebergObjectStore,
  identity: string,
  limits: IcebergWriterLimits,
  deadline: number
) {
  const base = boundedResolver(store, identity, limits);
  const objects = new Map<string, Promise<Uint8Array>>();
  // Paths whose size lookup (a HEAD on R2) is in flight; they count against the object budget too.
  const sizing = new Set<string>();
  // Bytes already read plus the reserved size of reads in flight.
  let committed = 0;
  const expired = () => {
    if (Date.now() > deadline) throw new IcebergBudgetError('Cold compaction deadline exceeded');
  };
  return {
    reader: async (path: string) => {
      expired();
      let pending = objects.get(path);
      if (!pending) {
        // Reserve before reading: upstream starts every manifest read at once, so a check after
        // the read would run only once all of them had been fetched.
        // Claim an object slot BEFORE the size lookup, or a long manifest list would start one
        // HEAD per manifest before the object budget is ever checked.
        if (!sizing.has(path) && objects.size + sizing.size >= limits.maxObjects)
          throw new IcebergBudgetError('Cold compaction object budget exceeded');
        sizing.add(path);
        let reserved: number;
        try {
          reserved = Math.min(
            limits.maxFileBytes,
            store.size ? await store.size(path) : UNKNOWN_OBJECT_RESERVATION_BYTES
          );
        } finally {
          sizing.delete(path);
        }
        // Re-read the map: another reader may have registered this path while we awaited the size.
        pending = objects.get(path);
        if (!pending) {
          if (objects.size >= limits.maxObjects)
            throw new IcebergBudgetError('Cold compaction object budget exceeded');
          if (committed + reserved > limits.maxReadBytes)
            throw new IcebergBudgetError('Cold compaction read budget exceeded');
          // The size lookup can itself take time: do not start a read after the shared deadline.
          expired();
          committed += reserved;
          pending = store.read(path, limits.maxFileBytes).then((bytes) => {
            committed += bytes.byteLength - reserved;
            if (committed > limits.maxReadBytes)
              throw new IcebergBudgetError('Cold compaction read budget exceeded');
            return bytes;
          });
          objects.set(path, pending);
        }
      }
      const held = await pending;
      expired();
      return {
        byteLength: held.byteLength,
        slice: (start: number, end?: number): ArrayBuffer =>
          held.slice(start, end ?? held.byteLength).buffer,
      };
    },
    writer: (path: string) => {
      expired();
      return base.writer(path);
    },
  };
}

/** A reload after a commit must still be the table this run started on (a restored copy differs). */
function assertSameTable(loaded: IcebergLoadedTable, tableUuid: string): void {
  if (inspectLogArchiveColdTable(loaded.metadata)['table-uuid'] !== tableUuid)
    throw new IcebergBatchCollisionError('Cold Iceberg table identity changed during the run');
}

/** Exclusive-run guard. The host backs it with a lease; it must throw once the lease is lost. */
export interface ColdCompactionFence {
  assertFence(): Promise<void>;
}

export type ColdCompactionResult =
  | {
      status: 'committed';
      snapshotId: string;
      inputFiles: number;
      outputFiles: number;
      records: number;
    }
  | { status: 'already-applied'; snapshotId: string }
  /** An input file is gone or changed (another merge or a rewrite won). Benign: re-plan next run. */
  | { status: 'skipped'; reason: 'inputs-changed' };

function summaryOf(snapshot: { summary?: unknown }): Record<string, string | undefined> {
  return (snapshot.summary ?? {}) as Record<string, string | undefined>;
}

/**
 * Finds the snapshot a previous attempt of this exact merge committed, if it is still reachable from
 * the current snapshot. Matching is by batch ID and digest; a batch ID with another digest is a
 * collision and is refused.
 */
export function findAppliedCompaction(
  metadata: IcebergTableMetadata,
  batchId: string,
  batchDigest: string
): string | undefined {
  const snapshots = metadata.snapshots ?? [];
  for (const snapshot of snapshots) {
    const summary = summaryOf(snapshot);
    if (summary['authrim.batch-id'] === batchId && summary['authrim.batch-digest'] !== batchDigest)
      throw new IcebergBatchCollisionError('Cold compaction batch identity conflict');
  }
  let id = metadata['current-snapshot-id'];
  const seen = new Set<string>();
  while (id !== undefined && id !== null && id >= 0) {
    const key = String(id);
    if (seen.has(key)) throw new Error('Invalid Iceberg snapshot ancestry');
    seen.add(key);
    const snapshot = snapshots.find((candidate) => String(candidate['snapshot-id']) === key);
    if (!snapshot) return undefined;
    const summary = summaryOf(snapshot);
    if (summary['authrim.batch-id'] === batchId && summary['authrim.batch-digest'] === batchDigest)
      return key;
    id = snapshot['parent-snapshot-id'];
  }
  return undefined;
}

/**
 * Merges the small files of one (tenant bucket x day) partition into fewer, larger files, keeping
 * rows sorted by `tenant_key, event_at` within the merged set.
 *
 * Idempotency does not need a journal: the merge identity is derived from the input files and the
 * base snapshot, stamped into the new snapshot's summary, and looked up in the table history after
 * a conflict or an unknown commit outcome. Mutual exclusion is the host's lease (`fence`); a second
 * runner that slips through is stopped by the catalog's compare-and-swap on the main snapshot.
 *
 * Replaced Parquet files stay on storage until the catalog's snapshot expiration removes them
 * (verified on a real catalog, 2026-12-03). A merge that loses a compare-and-swap leaves its freshly
 * written output files unreferenced; they are bounded by one set per lost attempt.
 *
 * Known limitation: `icebergStageRewrite` computes column statistics for every column, so merged
 * files' manifest entries carry bounds of `detail_ciphertext` and `payload_hmac` (16-character
 * prefixes of ciphertext / an HMAC) that the appending writer deliberately omits.
 */
export class ColdCompactor {
  private readonly limits: IcebergWriterLimits;
  constructor(
    private readonly options: {
      catalog: IcebergCatalogPort;
      store: IcebergObjectStore;
      fence: ColdCompactionFence;
      tableLocation: string;
      limits?: Partial<IcebergWriterLimits>;
    }
  ) {
    this.limits = { ...COLD_COMPACTOR_LIMITS, ...options.limits };
    for (const key of Object.keys(COLD_COMPACTOR_LIMITS) as (keyof IcebergWriterLimits)[]) {
      if (
        !Number.isSafeInteger(this.limits[key]) ||
        this.limits[key] < 1 ||
        this.limits[key] > COLD_COMPACTOR_LIMITS[key]
      )
        throw new Error('Invalid cold compactor limit');
    }
    if (this.limits.maxRows < COLD_COMPACTION_BOUNDS.maxSetRows[0])
      throw new Error('Invalid cold compactor limit');
  }

  private resolver(identity: string, deadline = Date.now() + COMPACTION_DEADLINE_MS) {
    return wholeObjectResolver(this.options.store, identity, this.limits, deadline);
  }

  /** Every object write re-checks the lease, so a lease lost mid-merge stops further writes. */
  private fencedResolver(identity: string, deadline: number) {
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
        // The lease check can itself take time: re-test the shared deadline right before the PUT.
        if (Date.now() > deadline)
          throw new IcebergBudgetError('Cold compaction deadline exceeded');
        return store.putImmutable(path, bytes, id);
      },
    };
    return wholeObjectResolver(guarded, identity, this.limits, deadline);
  }

  /** Reads the current manifests and returns the merge sets worth running now. */
  async plan(
    now: number,
    override: Partial<ColdCompactionConfig> = COLD_COMPACTION_DEFAULTS
  ): Promise<{ baseSnapshotId: string; sets: ColdCompactionSet[] } | undefined> {
    const config = resolveColdCompactionConfig(override);
    // A set must fit the reader's row budget, which the host may have lowered.
    const effective = { ...config, maxSetRows: Math.min(config.maxSetRows, this.limits.maxRows) };
    const loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    if (metadata.location !== this.options.tableLocation)
      throw new Error('Cold Iceberg table location changed');
    if (metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0)
      return undefined;
    const files = await listColdDataFiles({
      metadata,
      // Headroom: planning must run out of budget before an execution of the same table would.
      resolver: wholeObjectResolver(
        this.options.store,
        `plan:${metadata['table-uuid']}`,
        {
          ...this.limits,
          maxObjects: Math.max(1, this.limits.maxObjects - PLAN_OBJECT_HEADROOM),
          // The merge also reads its input files; keep room for them.
          maxReadBytes: Math.max(1, this.limits.maxReadBytes - config.maxSetBytes),
        },
        Date.now() + COMPACTION_DEADLINE_MS
      ),
    });
    return {
      baseSnapshotId: String(metadata['current-snapshot-id']),
      sets: planColdCompaction(files, now, effective),
    };
  }

  async compactSet(
    requested: ColdCompactionSet,
    baseSnapshotId: string
  ): Promise<ColdCompactionResult> {
    // Copy before the first await: the digest, the checks and the rewrite must all see the same
    // files even if the caller mutates its object while this merge waits on I/O.
    const set: ColdCompactionSet = {
      ...requested,
      files: requested.files.map((file) => ({ ...file })),
    };
    if (set.files.length < 2 || set.files.length > 8 || !/^\d+$/.test(baseSnapshotId))
      throw new IcebergBudgetError('Invalid cold compaction set');
    const { batchId, batchDigest } = await coldCompactionIdentity(set, baseSnapshotId);
    // One wall-clock budget for the whole merge: reads, writes and the commit share it.
    const deadline = Date.now() + COMPACTION_DEADLINE_MS;
    let loaded = await this.options.catalog.loadTable();
    const fingerprint = await logArchiveColdFingerprint(loaded.metadata);
    const tableUuid = inspectLogArchiveColdTable(loaded.metadata)['table-uuid'];
    for (let attempt = 0; attempt < this.limits.maxCommitAttempts; attempt++) {
      const metadata = inspectLogArchiveColdTable(loaded.metadata);
      if (metadata['table-uuid'] !== tableUuid)
        throw new IcebergBatchCollisionError('Cold Iceberg table identity changed during merge');
      if (metadata.location !== this.options.tableLocation)
        throw new Error('Cold Iceberg table location changed');
      if ((await logArchiveColdFingerprint(metadata)) !== fingerprint)
        throw new IcebergBatchCollisionError('Cold Iceberg physical schema changed during merge');
      const applied = findAppliedCompaction(metadata, batchId, batchDigest);
      if (applied) return { status: 'already-applied', snapshotId: applied };

      const live = await listColdDataFiles({
        metadata,
        resolver: this.resolver(`list:${batchId}`, deadline),
      });
      const byPath = new Map(live.map((file) => [file.path, file]));
      for (const file of set.files) {
        const now = byPath.get(file.path);
        if (
          !now ||
          now.sizeBytes !== file.sizeBytes ||
          now.recordCount !== file.recordCount ||
          now.bucket !== set.bucket ||
          now.dayStartMs !== set.dayStartMs
        )
          return { status: 'skipped', reason: 'inputs-changed' };
      }

      // The plan may come from a caller with larger limits: apply this compactor's own row budget
      // to the files just confirmed against the current manifest.
      const liveRows = set.files.reduce(
        (total, file) => total + byPath.get(file.path)!.recordCount,
        0
      );
      if (liveRows > this.limits.maxRows)
        throw new IcebergBudgetError('Cold compaction row budget exceeded');
      // Parquet inputs are held whole in memory: the absolute per-set byte bound applies here too.
      const liveBytes = set.files.reduce(
        (total, file) => total + byPath.get(file.path)!.sizeBytes,
        0
      );
      if (liveBytes > Math.min(COLD_COMPACTION_BOUNDS.maxSetBytes[1], this.limits.maxReadBytes))
        throw new IcebergBudgetError('Cold compaction input byte budget exceeded');
      await this.options.fence.assertFence();
      const resolver = this.fencedResolver(`${metadata['table-uuid']}:${batchDigest}`, deadline);
      const staged = await icebergStageRewrite({
        tableUrl: this.options.tableLocation,
        metadata: {
          ...metadata,
          properties: { ...metadata.properties, 'commit.manifest-merge.enabled': 'false' },
        },
        resolver,
        files: set.files.map((file) => file.path),
        targetFileRows: COLD_COMPACTION_TARGET_FILE_ROWS,
      });
      const summary = staged.snapshot.summary as Record<string, string | undefined>;
      // Never commit a merge that does not account for every input row exactly once.
      if (
        summary.operation !== 'replace' ||
        summary['deleted-data-files'] !== String(set.files.length) ||
        summary['deleted-records'] !== String(set.totalRecords) ||
        summary['added-records'] !== String(set.totalRecords) ||
        // A merge must shrink the file count, or it would repeat forever.
        Number(summary['added-data-files']) >= set.files.length
      )
        throw new IcebergBatchCollisionError('Cold compaction row count mismatch; not committing');
      summary['authrim.batch-id'] = batchId;
      summary['authrim.batch-digest'] = batchDigest;
      summary['authrim.batch-records'] = String(set.totalRecords);
      // The checked schema, default spec and sort order must still be current at commit time.
      staged.requirements.push(
        { type: 'assert-current-schema-id', 'current-schema-id': metadata['current-schema-id'] },
        { type: 'assert-default-spec-id', 'default-spec-id': metadata['default-spec-id'] },
        {
          type: 'assert-default-sort-order-id',
          'default-sort-order-id': metadata['default-sort-order-id'],
        }
      );
      await this.options.fence.assertFence();
      if (Date.now() > deadline)
        throw new IcebergBudgetError('Cold compaction deadline exceeded before commit');
      try {
        await this.options.catalog.commit(staged);
      } catch (error) {
        if (
          !(error instanceof IcebergCatalogConflictError) &&
          !(error instanceof IcebergCommitUnknownError)
        )
          throw error;
        loaded = await this.options.catalog.loadTable();
        assertSameTable(loaded, tableUuid);
        const done = findAppliedCompaction(
          inspectLogArchiveColdTable(loaded.metadata),
          batchId,
          batchDigest
        );
        if (done) return { status: 'already-applied', snapshotId: done };
        if (error instanceof IcebergCommitUnknownError) throw error;
        continue;
      }
      loaded = await this.options.catalog.loadTable();
      assertSameTable(loaded, tableUuid);
      const snapshotId = findAppliedCompaction(
        inspectLogArchiveColdTable(loaded.metadata),
        batchId,
        batchDigest
      );
      if (!snapshotId)
        throw new IcebergCommitUnknownError('Cold compaction not confirmed in current history');
      return {
        status: 'committed',
        snapshotId,
        inputFiles: set.files.length,
        outputFiles: Number(summary['added-data-files'] ?? 0),
        records: set.totalRecords,
      };
    }
    throw new IcebergCatalogConflictError('Cold compaction CAS retry budget exhausted');
  }

  /** Cheap check (one object read): is the manifest list long enough to need folding? */
  async manifestRewriteDue(): Promise<{
    due: boolean;
    manifests: number;
    baseSnapshotId?: string;
  }> {
    const loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    if (metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0)
      return { due: false, manifests: 0 };
    const deadline = Date.now() + COMPACTION_DEADLINE_MS;
    const { listed } = await inspectColdManifestList(
      metadata,
      this.resolver(`mf-list:${metadata['table-uuid']}`, deadline)
    );
    return {
      due: listed.length >= MANIFEST_REWRITE_THRESHOLD,
      manifests: listed.length,
      baseSnapshotId: String(metadata['current-snapshot-id']),
    };
  }

  /**
   * Folds the data manifests of the current snapshot into few larger ones. Data files are not read
   * or written. Idempotent per (table, base snapshot) through the snapshot summary, like a merge.
   */
  async rewriteManifests(
    baseSnapshotId: string
  ): Promise<
    | { status: 'committed'; snapshotId: string; manifestsBefore: number; manifestsAfter: number }
    | { status: 'already-applied'; snapshotId: string }
    | { status: 'skipped'; reason: 'base-changed' | 'nothing-to-rewrite' }
  > {
    if (!/^\d+$/.test(baseSnapshotId)) throw new IcebergBudgetError('Invalid base snapshot');
    const deadline = Date.now() + COMPACTION_DEADLINE_MS;
    let loaded = await this.options.catalog.loadTable();
    const fingerprint = await logArchiveColdFingerprint(loaded.metadata);
    // Pinned for the whole run: a catalog that switches to a restored copy must not be followed.
    const tableUuid = inspectLogArchiveColdTable(loaded.metadata)['table-uuid'];
    for (let attempt = 0; attempt < this.limits.maxCommitAttempts; attempt++) {
      const metadata = inspectLogArchiveColdTable(loaded.metadata);
      if (metadata['table-uuid'] !== tableUuid)
        throw new IcebergBatchCollisionError('Cold Iceberg table identity changed during rewrite');
      if (metadata.location !== this.options.tableLocation)
        throw new Error('Cold Iceberg table location changed');
      if ((await logArchiveColdFingerprint(metadata)) !== fingerprint)
        throw new IcebergBatchCollisionError('Cold Iceberg physical schema changed during rewrite');
      const { batchId, batchDigest } = await coldManifestRewriteIdentity(
        metadata['table-uuid'],
        baseSnapshotId
      );
      const applied = findAppliedCompaction(metadata, batchId, batchDigest);
      if (applied) return { status: 'already-applied', snapshotId: applied };
      if (String(metadata['current-snapshot-id']) !== baseSnapshotId)
        return { status: 'skipped', reason: 'base-changed' };

      // One resolver for the whole attempt: the list is read once and every object counts against
      // the same budget, whether it is inspected here or decoded by the rewrite.
      await this.options.fence.assertFence();
      const resolver = this.fencedResolver(`${metadata['table-uuid']}:${batchDigest}`, deadline);
      // Bounds first: manifest count and entry count are known from the list before any decode.
      const before = await inspectColdManifestList(metadata, resolver);
      const prepared = await prepareRewriteManifests({
        tableUrl: this.options.tableLocation,
        metadata,
        resolver,
        targetSizeBytes: MANIFEST_REWRITE_TARGET_BYTES,
      });
      if (!prepared) return { status: 'skipped', reason: 'nothing-to-rewrite' };
      // A rewrite must reduce the manifest count, or it would repeat forever (and only orphan files).
      if (prepared.manifests.length >= prepared.replacedPaths.size)
        return { status: 'skipped', reason: 'nothing-to-rewrite' };
      // Live entries expected from the list (added + existing) of exactly the manifests replaced;
      // anything fewer decoded means entries were lost.
      const expectedLive = before.listed
        .filter((manifest) => prepared.replacedPaths.has(manifest.manifest_path))
        .reduce(
          (total, manifest) =>
            total + Number(manifest.added_files_count) + Number(manifest.existing_files_count),
          0
        );
      if (prepared.entriesProcessed !== expectedLive)
        throw new IcebergBatchCollisionError('Cold manifest rewrite changed the live entry count');
      const staged = await stageSnapshotForRewriteManifests({
        tableUrl: this.options.tableLocation,
        metadata,
        prepared,
        resolver,
      });
      if (!staged) return { status: 'skipped', reason: 'base-changed' };
      const summary = staged.snapshot.summary as Record<string, string | undefined>;
      if (summary.operation !== 'replace')
        throw new IcebergBatchCollisionError('Cold manifest rewrite is not a replace snapshot');
      summary['authrim.batch-id'] = batchId;
      summary['authrim.batch-digest'] = batchDigest;
      staged.requirements.push(
        { type: 'assert-current-schema-id', 'current-schema-id': metadata['current-schema-id'] },
        { type: 'assert-default-spec-id', 'default-spec-id': metadata['default-spec-id'] },
        {
          type: 'assert-default-sort-order-id',
          'default-sort-order-id': metadata['default-sort-order-id'],
        }
      );
      await this.options.fence.assertFence();
      if (Date.now() > deadline)
        throw new IcebergBudgetError('Cold manifest rewrite deadline exceeded before commit');
      try {
        await this.options.catalog.commit(staged);
      } catch (error) {
        if (
          !(error instanceof IcebergCatalogConflictError) &&
          !(error instanceof IcebergCommitUnknownError)
        )
          throw error;
        loaded = await this.options.catalog.loadTable();
        assertSameTable(loaded, tableUuid);
        const done = findAppliedCompaction(
          inspectLogArchiveColdTable(loaded.metadata),
          batchId,
          batchDigest
        );
        if (done) return { status: 'already-applied', snapshotId: done };
        if (error instanceof IcebergCommitUnknownError) throw error;
        continue;
      }
      loaded = await this.options.catalog.loadTable();
      assertSameTable(loaded, tableUuid);
      const snapshotId = findAppliedCompaction(
        inspectLogArchiveColdTable(loaded.metadata),
        batchId,
        batchDigest
      );
      if (!snapshotId)
        throw new IcebergCommitUnknownError(
          'Cold manifest rewrite not confirmed in current history'
        );
      return {
        status: 'committed',
        snapshotId,
        manifestsBefore: before.listed.length,
        manifestsAfter:
          before.listed.length - prepared.replacedPaths.size + prepared.manifests.length,
      };
    }
    throw new IcebergCatalogConflictError('Cold manifest rewrite CAS retry budget exhausted');
  }
}
