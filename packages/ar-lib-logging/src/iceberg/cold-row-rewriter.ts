import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { icebergStageRewrite } from 'icebird/src/write/rewrite.js';
import { inspectLogArchiveColdTable } from './cold-schema.js';
import {
  COLD_COMPACTOR_LIMITS,
  findAppliedCompaction,
  wholeObjectResolver,
} from './cold-compactor.js';
import { logArchiveColdFingerprint } from './cold-writer.js';
import {
  COLD_COMPACTION_BOUNDS,
  COLD_COMPACTION_TARGET_FILE_ROWS,
  listColdDataFiles,
  type ColdDataFile,
} from './cold-planner.js';
import { digest, type IcebergWriterLimits } from './writer.js';
import {
  IcebergBatchCollisionError,
  IcebergBudgetError,
  IcebergCatalogConflictError,
  IcebergCommitUnknownError,
  type IcebergCatalogPort,
  type IcebergLoadedTable,
  type IcebergObjectStore,
} from './types.js';

/**
 * Which rows of the cold table a sweep removes. The cold table has no delete files (the compactor
 * refuses them), so a removal is a copy-on-write rewrite of the files that hold such rows.
 */
export type ColdDropRule =
  /** Rows whose `expires_at` has passed (`expires_at <= nowMs`, as every reader treats them). */
  | { kind: 'expired'; nowMs: number }
  /** Every row of one PII subject of one tenant. */
  | { kind: 'subject'; tenantKey: string; sourceDataset: string; subjectId: string }
  /** Every row of one tenant (the tenant was deleted). Other tenants of the same bucket stay. */
  | { kind: 'tenant'; tenantKey: string };

/** Columns the drop rules look at, so scanning a file decodes as little as possible. */
const SCAN_COLUMNS = ['tenant_key', 'source_dataset', 'subject_id', 'expires_at'];

type DroppableRow = Record<string, unknown>;

export function coldRowDropped(rule: ColdDropRule, row: DroppableRow): boolean {
  if (rule.kind === 'expired') {
    if (row.expires_at === null || row.expires_at === undefined) return false;
    return Number(row.expires_at) <= rule.nowMs;
  }
  if (rule.kind === 'tenant') return row.tenant_key === rule.tenantKey;
  return (
    row.tenant_key === rule.tenantKey &&
    row.source_dataset === rule.sourceDataset &&
    row.subject_id === rule.subjectId
  );
}

function snapshotDescends(
  metadata: ReturnType<typeof inspectLogArchiveColdTable>,
  snapshotId: string
): boolean {
  const byId = new Map(
    (metadata.snapshots ?? []).map((snapshot) => [String(snapshot['snapshot-id']), snapshot])
  );
  const seen = new Set<string>();
  let id: number | bigint | null | undefined = metadata['current-snapshot-id'];
  while (id !== undefined && id !== null && id >= 0 && !seen.has(String(id))) {
    if (String(id) === snapshotId) return true;
    seen.add(String(id));
    id = byId.get(String(id))?.['parent-snapshot-id'];
  }
  return false;
}

/** The rule without the volatile part: a retry must find its own earlier commit. */
function ruleIdentity(rule: ColdDropRule): unknown[] {
  if (rule.kind === 'expired') return ['expired'];
  if (rule.kind === 'tenant') return ['tenant', rule.tenantKey];
  return ['subject', rule.tenantKey, rule.sourceDataset, rule.subjectId];
}

/** Hard bounds of one rewrite: the reader's budgets, never more rows than a compaction set. */
const MAX_REWRITE_FILES = 8;
const REWRITE_DEADLINE_MS = 25_000;
/** Read budget kept for the manifest list and manifests of a rewrite. */
const REWRITE_MANIFEST_RESERVE_BYTES = 2 * 1024 * 1024;

export type ColdRewriteResult =
  | {
      status: 'committed';
      snapshotId: string;
      inputFiles: number;
      outputFiles: number;
      droppedRows: number;
      keptRows: number;
    }
  | { status: 'already-applied'; snapshotId: string }
  /** A file is gone or changed (a merge or another rewrite won). Benign: re-plan next run. */
  | { status: 'skipped'; reason: 'inputs-changed' | 'nothing-to-remove' };

export async function coldRewriteIdentity(input: {
  rule: ColdDropRule;
  baseSnapshotId: string;
  bucket: number;
  dayStartMs: number;
  files: readonly ColdDataFile[];
}): Promise<{ batchId: string; batchDigest: string }> {
  const batchDigest = await digest(
    JSON.stringify([
      'cold-row-rewrite-v1',
      ruleIdentity(input.rule),
      input.baseSnapshotId,
      input.bucket,
      input.dayStartMs,
      input.files.map((file) => [file.path, file.sizeBytes, file.recordCount]),
    ])
  );
  return { batchId: `cold_rw_${batchDigest.slice(0, 48)}`, batchDigest };
}

/**
 * Removes rows from the cold table by rewriting the files of one (bucket x day) partition that hold
 * them, in one `replace` snapshot: the kept rows go to new files, and the old files leave the
 * current snapshot (their objects are reclaimed separately, by the reaper). Idempotent per (rule,
 * base snapshot, file set) through the snapshot summary, like a compaction. Mutual exclusion is the
 * host's lease (`fence`); a second runner is stopped by the catalog's compare-and-swap.
 */
export class ColdRowRewriter {
  private readonly limits: IcebergWriterLimits;
  constructor(
    private readonly options: {
      catalog: IcebergCatalogPort;
      store: IcebergObjectStore;
      fence: { assertFence(): Promise<void> };
      tableLocation: string;
      limits?: Partial<IcebergWriterLimits>;
    }
  ) {
    this.limits = { ...COLD_COMPACTOR_LIMITS, ...options.limits };
    for (const key of Object.keys(COLD_COMPACTOR_LIMITS) as (keyof IcebergWriterLimits)[])
      if (
        !Number.isSafeInteger(this.limits[key]) ||
        this.limits[key] < 1 ||
        this.limits[key] > COLD_COMPACTOR_LIMITS[key]
      )
        throw new Error('Invalid cold rewriter limit');
  }

  /** The current snapshot and every snapshot it descends from (metadata only, no manifest read). */
  async lineage(): Promise<{
    current: string | undefined;
    ancestors: Set<string>;
    /** Every snapshot the table still has, on the current history or not. */
    snapshotIds: Set<string>;
    lastSequenceNumber: number;
  }> {
    const loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    const ancestors = new Set<string>();
    let id = metadata['current-snapshot-id'];
    const byId = new Map(
      (metadata.snapshots ?? []).map((snapshot) => [String(snapshot['snapshot-id']), snapshot])
    );
    const current = id == null || id < 0 ? undefined : String(id);
    while (id !== undefined && id !== null && id >= 0 && !ancestors.has(String(id))) {
      ancestors.add(String(id));
      id = byId.get(String(id))?.['parent-snapshot-id'];
    }
    return {
      current,
      ancestors,
      snapshotIds: new Set(byId.keys()),
      lastSequenceNumber: Number(metadata['last-sequence-number']),
    };
  }

  /** The live files of the current snapshot and the snapshot they belong to. */
  async list(): Promise<{ files: ColdDataFile[]; snapshotId: string | undefined }> {
    const loaded = await this.options.catalog.loadTable();
    const metadata = inspectLogArchiveColdTable(loaded.metadata);
    if (metadata.location !== this.options.tableLocation)
      throw new Error('Cold Iceberg table location changed');
    if (metadata['current-snapshot-id'] == null || metadata['current-snapshot-id'] < 0)
      return { files: [], snapshotId: undefined };
    const files = await listColdDataFiles({
      metadata,
      resolver: wholeObjectResolver(
        this.options.store,
        `rw-list:${metadata['table-uuid']}`,
        this.limits,
        Date.now() + REWRITE_DEADLINE_MS
      ),
    });
    return { files, snapshotId: String(metadata['current-snapshot-id']) };
  }

  /** How many rows of one file the rule removes (decodes only the columns the rules look at). */
  async count(file: ColdDataFile, rule: ColdDropRule): Promise<number> {
    await this.options.fence.assertFence();
    const resolver = wholeObjectResolver(
      this.options.store,
      `rw-scan:${file.path}`,
      this.limits,
      Date.now() + REWRITE_DEADLINE_MS
    );
    const buffer = await resolver.reader(file.path);
    const rows = await parquetReadObjects({ file: buffer, compressors, columns: SCAN_COLUMNS });
    let dropped = 0;
    for (const row of rows) if (coldRowDropped(rule, row)) dropped++;
    return dropped;
  }

  async rewrite(input: {
    rule: ColdDropRule;
    /** One bucket x day. */
    bucket: number;
    dayStartMs: number;
    files: readonly ColdDataFile[];
    baseSnapshotId: string;
    /** The rows the caller counted in these files; refused if the rewrite removes another number. */
    expectedDropped: number;
  }): Promise<ColdRewriteResult> {
    // Copy before the first await: the identity, the checks and the rewrite see the same files.
    const files = input.files.map((file) => ({ ...file }));
    if (
      files.length < 1 ||
      files.length > Math.min(MAX_REWRITE_FILES, COLD_COMPACTION_BOUNDS.maxSetFiles[1]) ||
      !/^\d+$/.test(input.baseSnapshotId) ||
      !Number.isSafeInteger(input.expectedDropped) ||
      input.expectedDropped < 1
    )
      throw new IcebergBudgetError('Invalid cold rewrite set');
    const totalRecords = files.reduce((sum, file) => sum + file.recordCount, 0);
    if (totalRecords > this.limits.maxRows)
      throw new IcebergBudgetError('Cold rewrite row budget exceeded');
    // Inputs are held whole in memory: the compactor's absolute per-set byte bound applies (a lone
    // file may be larger, up to the single-file limit), and the manifests need room in the read budget.
    const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    if (
      totalBytes >
        Math.max(
          COLD_COMPACTION_BOUNDS.maxSetBytes[1],
          files.length === 1 ? this.limits.maxFileBytes : 0
        ) ||
      totalBytes > this.limits.maxReadBytes - REWRITE_MANIFEST_RESERVE_BYTES
    )
      throw new IcebergBudgetError('Cold rewrite input byte budget exceeded');
    const { batchId, batchDigest } = await coldRewriteIdentity({ ...input, files });
    const deadline = Date.now() + REWRITE_DEADLINE_MS;
    let loaded = await this.options.catalog.loadTable();
    const fingerprint = await logArchiveColdFingerprint(loaded.metadata);
    const tableUuid = inspectLogArchiveColdTable(loaded.metadata)['table-uuid'];
    const assertSame = (table: IcebergLoadedTable) => {
      if (inspectLogArchiveColdTable(table.metadata)['table-uuid'] !== tableUuid)
        throw new IcebergBatchCollisionError('Cold Iceberg table identity changed during rewrite');
    };
    for (let attempt = 0; attempt < this.limits.maxCommitAttempts; attempt++) {
      const metadata = inspectLogArchiveColdTable(loaded.metadata);
      assertSame(loaded);
      if (metadata.location !== this.options.tableLocation)
        throw new Error('Cold Iceberg table location changed');
      if ((await logArchiveColdFingerprint(metadata)) !== fingerprint)
        throw new IcebergBatchCollisionError('Cold Iceberg physical schema changed during rewrite');
      const applied = findAppliedCompaction(metadata, batchId, batchDigest);
      if (applied) return { status: 'already-applied', snapshotId: applied };
      // The write must sit on top of what the caller looked at: the table moved on, not back.
      if (!snapshotDescends(metadata, input.baseSnapshotId))
        return { status: 'skipped', reason: 'inputs-changed' };

      const live = await listColdDataFiles({
        metadata,
        resolver: wholeObjectResolver(
          this.options.store,
          `rw-live:${batchId}`,
          this.limits,
          deadline
        ),
      });
      const byPath = new Map(live.map((file) => [file.path, file]));
      for (const file of files) {
        const now = byPath.get(file.path);
        if (
          !now ||
          now.sizeBytes !== file.sizeBytes ||
          now.recordCount !== file.recordCount ||
          now.bucket !== input.bucket ||
          now.dayStartMs !== input.dayStartMs
        )
          return { status: 'skipped', reason: 'inputs-changed' };
      }

      await this.options.fence.assertFence();
      const guarded: IcebergObjectStore = {
        read: (path, maximumBytes) => this.options.store.read(path, maximumBytes),
        ...(this.options.store.size
          ? { size: (path: string) => this.options.store.size!(path) }
          : {}),
        putImmutable: async (path, bytes, id) => {
          await this.options.fence.assertFence();
          if (Date.now() > deadline) throw new IcebergBudgetError('Cold rewrite deadline exceeded');
          return this.options.store.putImmutable(path, bytes, id);
        },
      };
      const staged = await icebergStageRewrite({
        tableUrl: this.options.tableLocation,
        metadata: {
          ...metadata,
          properties: { ...metadata.properties, 'commit.manifest-merge.enabled': 'false' },
        },
        resolver: wholeObjectResolver(
          guarded,
          `${metadata['table-uuid']}:${batchDigest}`,
          this.limits,
          deadline
        ),
        files: files.map((file) => file.path),
        targetFileRows: COLD_COMPACTION_TARGET_FILE_ROWS,
        rowFilter: (row: Record<string, unknown>) => !coldRowDropped(input.rule, row),
      });
      const summary = staged.snapshot.summary as Record<string, string | undefined>;
      const kept = totalRecords - input.expectedDropped;
      // Never commit a rewrite that does not account for every input row exactly once: the rows
      // counted by the caller are the ones removed, and all others are written back.
      if (
        summary.operation !== 'replace' ||
        summary['deleted-data-files'] !== String(files.length) ||
        summary['deleted-records'] !== String(totalRecords) ||
        Number(summary['added-records'] ?? 0) !== kept
      )
        throw new IcebergBatchCollisionError('Cold rewrite row count mismatch; not committing');
      summary['authrim.batch-id'] = batchId;
      summary['authrim.batch-digest'] = batchDigest;
      summary['authrim.batch-records'] = String(kept);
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
        throw new IcebergBudgetError('Cold rewrite deadline exceeded before commit');
      try {
        await this.options.catalog.commit(staged);
      } catch (error) {
        if (
          !(error instanceof IcebergCatalogConflictError) &&
          !(error instanceof IcebergCommitUnknownError)
        )
          throw error;
        loaded = await this.options.catalog.loadTable();
        assertSame(loaded);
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
      assertSame(loaded);
      const snapshotId = findAppliedCompaction(
        inspectLogArchiveColdTable(loaded.metadata),
        batchId,
        batchDigest
      );
      if (!snapshotId)
        throw new IcebergCommitUnknownError('Cold rewrite not confirmed in current history');
      return {
        status: 'committed',
        snapshotId,
        inputFiles: files.length,
        outputFiles: Number(summary['added-data-files'] ?? 0),
        droppedRows: input.expectedDropped,
        keptRows: kept,
      };
    }
    throw new IcebergCatalogConflictError('Cold rewrite CAS retry budget exhausted');
  }
}
