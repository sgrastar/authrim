import { fetchManifestEntries, icebergManifestList } from 'icebird/src/manifest.js';
import { advanceIcebergMainForGc } from './gc-fence.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import { IcebergLifecycle } from './lifecycle.js';
import {
  IcebergBudgetError,
  type IcebergCatalogPort,
  type IcebergLoadedTable,
  type IcebergObjectStore,
  type IcebergTableMetadata,
} from './types.js';

/** Bytes of one metadata object (manifest list or manifest) the reaper will read. */
const MAX_METADATA_OBJECT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOTS = 4096;
const MAX_MANIFESTS = 4096;

/** What the reaper needs from the bucket. Paths are full `s3://` locations under the table. */
export interface ColdObjectPort {
  list(
    prefix: string,
    cursor?: string
  ): Promise<{ objects: { path: string; uploadedMs: number }[]; cursor?: string }>;
  head(path: string): Promise<{ uploadedMs: number } | null>;
  delete(path: string): Promise<void>;
}

type Resolver = NonNullable<Parameters<typeof icebergManifestList>[0]['resolver']>;

/** A read-only resolver: whole objects, no caching (the reaper walks many manifests once each). */
function readResolver(store: IcebergObjectStore, deadline: number): Resolver {
  return {
    reader: async (path: string) => {
      if (Date.now() > deadline) throw new IcebergBudgetError('Cold reaper deadline exceeded');
      const bytes = await store.read(path, MAX_METADATA_OBJECT_BYTES);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  } as unknown as Resolver;
}

/**
 * Every object any snapshot of the table still names: the current and earlier metadata files, each
 * snapshot's manifest list and manifests, and every data file of those manifests (deleted entries
 * too, since their bytes belong to the snapshot that listed them). Snapshots that are not ancestors
 * of the current one count as well.
 */
export async function collectColdReachable(options: {
  metadata: IcebergTableMetadata;
  metadataLocation: string;
  store: IcebergObjectStore;
  deadline: number;
}): Promise<Set<string>> {
  const { metadata } = options;
  const snapshots = metadata.snapshots ?? [];
  if (snapshots.length > MAX_SNAPSHOTS) throw new IcebergBudgetError('Cold snapshot budget');
  const reachable = new Set<string>([options.metadataLocation]);
  const log = (metadata as unknown as Record<string, unknown>)['metadata-log'];
  if (Array.isArray(log))
    for (const entry of log as unknown[]) {
      const file = (entry as { 'metadata-file'?: unknown } | null)?.['metadata-file'];
      if (typeof file === 'string') reachable.add(file);
    }
  const resolver = readResolver(options.store, options.deadline);
  const seenManifests = new Set<string>();
  for (const snapshot of snapshots) {
    if (!snapshot['manifest-list']) throw new Error('Cold snapshot has no manifest list');
    reachable.add(snapshot['manifest-list']);
    const { manifests } = await icebergManifestList({
      metadata,
      resolver,
      snapshotId: snapshot['snapshot-id'],
    });
    for (const manifest of manifests) {
      if (seenManifests.has(manifest.manifest_path)) continue;
      if (seenManifests.size >= MAX_MANIFESTS) throw new IcebergBudgetError('Cold manifest budget');
      seenManifests.add(manifest.manifest_path);
      reachable.add(manifest.manifest_path);
      for (const entry of await fetchManifestEntries(manifest, resolver))
        reachable.add(entry.data_file.file_path);
    }
  }
  return reachable;
}

/** `true` when every snapshot of the table other than `snapshotId` descends from it. */
export function allSnapshotsDescendFrom(metadata: IcebergTableMetadata, snapshotId: string) {
  const byId = new Map((metadata.snapshots ?? []).map((s) => [String(s['snapshot-id']), s]));
  if (!byId.has(snapshotId)) return false;
  for (const id of byId.keys()) {
    let cursor: string | undefined = id;
    const seen = new Set<string>();
    while (cursor !== undefined && cursor !== snapshotId) {
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      const parent: number | bigint | null | undefined = byId.get(cursor)?.['parent-snapshot-id'];
      cursor = parent === undefined || parent === null ? undefined : String(parent);
    }
    if (cursor !== snapshotId) return false;
  }
  return true;
}

export interface ColdReclaimResult {
  status: 'clean' | 'partial' | 'table-changed' | 'incomplete';
  /** Snapshot the unreachable-object decision was made on (the GC fence's, when one was needed). */
  snapshotId: string | undefined;
  deleted: number;
  /** Unreachable objects too recent to delete yet. */
  tooYoung: number;
  /** Objects that were still there after their delete. */
  notAbsent: number;
}

const OWNED = (location: string, path: string) =>
  path.startsWith(`${location}/data/`) || path.startsWith(`${location}/metadata/`);

/**
 * Physical clean-up of the cold table, copy-on-write's other half: snapshots older than a cutoff are
 * expired, then objects no remaining snapshot names are deleted. Deletion is bounded by what a
 * fresh GC fence proves: a commit that was in flight when the fence landed can no longer land, and
 * anything uploaded later is younger than the grace period.
 */
export class ColdReaper {
  private readonly lifecycle: IcebergLifecycle;
  constructor(
    private readonly options: {
      catalog: IcebergCatalogPort;
      store: IcebergObjectStore;
      objects: ColdObjectPort;
      fence: { assertFence(): Promise<void> };
      tableLocation: string;
      now?: () => number;
    }
  ) {
    this.lifecycle = new IcebergLifecycle({
      catalog: options.catalog,
      store: options.store,
      tableLocation: options.tableLocation,
      assertTable: (metadata) => inspectLogArchiveColdTable(metadata),
    });
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * Drops snapshots older than `olderThanMs` from the table. The current snapshot, every live
   * tag/branch target (DR pins, pending batches) and each protected snapshot stay, and so does the
   * path from main down to a protected snapshot, so that "every snapshot descends from it" still
   * holds. (A tag past its own `max-ref-age-ms` is a lapsed lease and goes, as on the hot table.)
   */
  async expire(input: {
    olderThanMs: number;
    /** Kept as they are, wherever they are in the table's history. */
    protectedSnapshotIds: readonly string[];
    /** Kept together with the whole path from each of them to the current snapshot. */
    pathAnchorIds?: readonly string[];
    maximumSnapshots?: number;
  }): Promise<number> {
    await this.options.fence.assertFence();
    const { metadata } = await this.options.catalog.loadTable();
    const byId = new Map((metadata.snapshots ?? []).map((s) => [String(s['snapshot-id']), s]));
    const history = new Set<string>();
    for (
      let id: number | bigint | null | undefined = metadata['current-snapshot-id'];
      id != null && id >= 0 && !history.has(String(id));
      id = byId.get(String(id))?.['parent-snapshot-id']
    )
      history.add(String(id));
    // The path from the oldest anchor to the current snapshot contains every newer anchor's path,
    // so one anchor stands for all of them (the lifecycle takes at most 128).
    const onHistory = (input.pathAnchorIds ?? []).filter((id) => history.has(id));
    const oldest = onHistory.sort(
      (a, b) =>
        Number(byId.get(a)?.['sequence-number'] ?? 0) -
        Number(byId.get(b)?.['sequence-number'] ?? 0)
    )[0];
    const anchors =
      oldest === undefined
        ? []
        : [
            {
              tableUuid: metadata['table-uuid'],
              snapshotId: oldest,
              sequenceNumber: byId.get(oldest)?.['sequence-number'] ?? 0,
            },
          ];
    const explicit = [
      ...new Set([...input.protectedSnapshotIds, ...(input.pathAnchorIds ?? [])]),
    ].filter((id) => byId.has(id));
    return this.lifecycle.expireSnapshots(
      input.olderThanMs,
      anchors,
      input.maximumSnapshots ?? 128,
      explicit
    );
  }

  /** Deletes unreachable objects older than the grace period (at most `maxDeletes`). */
  async reclaim(input: {
    graceMs: number;
    maxDeletes: number;
    deadline: number;
    operationId: string;
  }): Promise<ColdReclaimResult> {
    const { catalog, store, objects, fence, tableLocation } = this.options;
    const loaded = await catalog.loadTable();
    inspectLogArchiveColdTable(loaded.metadata);
    if (loaded.metadata.location !== tableLocation) throw new Error('Cold table location changed');
    // First look without a fence: most runs find nothing to delete and then change nothing.
    const first = await this.scan(loaded, input);
    if (first.candidates.length === 0) return this.result(loaded, first, 0, 0);
    await fence.assertFence();
    const fenced = await advanceIcebergMainForGc({
      catalog,
      store,
      operationId: input.operationId,
      assertFence: () => fence.assertFence(),
      inspect: (metadata) => inspectLogArchiveColdTable(metadata),
    });
    const scan = await this.scan(fenced.table, input);
    let deleted = 0;
    let notAbsent = 0;
    const batch = 64;
    for (let i = 0; i < scan.candidates.length && deleted < input.maxDeletes; i += batch) {
      if (Date.now() > input.deadline) break;
      // Nothing may have been committed since the decision, or what it saw is out of date.
      const now = await catalog.loadTable();
      if (String(now.metadata['current-snapshot-id']) !== fenced.snapshotId)
        return { ...this.result(now, scan, deleted, notAbsent), status: 'table-changed' };
      for (const path of scan.candidates.slice(i, i + batch)) {
        if (deleted >= input.maxDeletes) break;
        await fence.assertFence();
        await objects.delete(path);
        deleted++;
        if ((await objects.head(path)) !== null) notAbsent++;
      }
    }
    return this.result(fenced.table, scan, deleted, notAbsent);
  }

  private result(
    table: IcebergLoadedTable,
    scan: { candidates: string[]; tooYoung: number; complete: boolean },
    deleted: number,
    notAbsent: number
  ): ColdReclaimResult {
    const clean =
      scan.complete && scan.tooYoung === 0 && notAbsent === 0 && deleted === scan.candidates.length;
    return {
      status: clean ? 'clean' : 'partial',
      snapshotId:
        table.metadata['current-snapshot-id'] == null || table.metadata['current-snapshot-id'] < 0
          ? undefined
          : String(table.metadata['current-snapshot-id']),
      deleted,
      tooYoung: scan.tooYoung,
      notAbsent,
    };
  }

  /** Lists the table's objects and sorts out the ones no snapshot names. */
  private async scan(
    table: IcebergLoadedTable,
    input: { graceMs: number; maxDeletes: number; deadline: number }
  ): Promise<{ candidates: string[]; tooYoung: number; complete: boolean }> {
    const { store, objects, tableLocation } = this.options;
    const reachable = await collectColdReachable({
      metadata: table.metadata,
      metadataLocation: table.metadataLocation,
      store,
      deadline: input.deadline,
    });
    const candidates: string[] = [];
    let tooYoung = 0;
    let cursor: string | undefined;
    const youngerThan = this.now() - input.graceMs;
    for (;;) {
      if (Date.now() > input.deadline) return { candidates, tooYoung, complete: false };
      const page = await objects.list(`${tableLocation}/`, cursor);
      for (const object of page.objects) {
        if (!OWNED(tableLocation, object.path) || reachable.has(object.path)) continue;
        if (object.uploadedMs >= youngerThan) tooYoung++;
        else if (candidates.length < input.maxDeletes) candidates.push(object.path);
        else return { candidates, tooYoung, complete: false };
      }
      cursor = page.cursor;
      if (cursor === undefined) return { candidates, tooYoung, complete: true };
    }
  }
}
