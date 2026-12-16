import { upgradeLegacySqliteRowJson } from './legacy-sqlite-compat';
import { samlDrAll } from './saml-dr-writer';
import { openPlannedSqliteRestoreTarget } from './sqlite-restore-plan';
import { encodeTenantBundleManifest } from './bundle-manifest';
import type { TenantBackupRestorePlanInventoryPort } from './restore-plan-inventory';
import type { TenantBackupStepContext, TenantBackupStepResult } from './operation-executor';
import {
  RESTORE_DATASET_STATEMENTS,
  RESTORE_PAGE_ROWS_MAX,
  RESTORE_STATEMENT_BUDGET,
  RESTORE_VERIFY_QUERY_BUDGET,
  restoreRowStatements,
  restoreBatchStatements,
  restoreStatementRows,
  runSqliteRestoreDatasetDeferredStep,
  runSqliteRestoreDatasetStep,
  runSqliteRestoreDatasetVerificationStep,
} from './restore-sqlite-step';
import { sqliteRestoreVerifyRowBudget } from './sqlite-restore-target';
import { assertTenantBackupSqliteRowFits } from './container-dataset-reader';
import { TENANT_BACKUP_MAX_SQLITE_DATASETS } from './installed-sqlite-datasets';
import {
  cloneSqliteDatasetInspectionPolicy,
  sqliteDatasetInspectionPolicyDescriptor,
} from './sqlite-dataset-inspector';

type DatasetInput = Parameters<typeof runSqliteRestoreDatasetStep>[1];
type Source = Pick<DatasetInput, 'policy' | 'manifest' | 'readNextValidatedRow'>;
/**
 * What a batch keeps of a dataset after its rows are read. Dropping the row reader lets the input
 * reader (and its decrypted frames) go once the caller's reader cache evicts it.
 */
type Loaded = Pick<Source, 'policy' | 'manifest'>;
const kept = (loaded: Source): Loaded => ({ policy: loaded.policy, manifest: loaded.manifest });
export interface PlannedSqliteRestoreSequenceJob {
  targetId: string;
  targetOrdinal: number;
  datasetId: string;
  bundleId: string;
  table: string;
  manifestDigest: string;
  policyDigest: string;
  recordCount: number;
  byteCount: number;
  /**
   * The schema generation input validation found in every row of the dataset ('legacy': a backup
   * from before core migration 010; null where it does not matter). Fixed in the sealed plan.
   */
  schemaEra: 'legacy' | 'current' | null;
  reconcilesGeneratedRows: boolean;
}
type Job = PlannedSqliteRestoreSequenceJob;
const fail = () => new Error('backup_restore_sequence_invalid');
// One shared D1 write batch; the restore target accepts at most 500 rows per call.
const EXECUTION_BATCH_ROWS = 500;
const EXECUTION_BATCH_BYTES = 4 * 1024 * 1024;
/** Zero-row datasets read back as empty in one transition (one grouped query per 50). */
const EMPTY_VERIFY_GROUP = 50;

/** Round trips opening one restore target for writing costs the first time (pinning its seed). */
const TARGET_OPEN_STATEMENTS = 80;

/** Rows of a dataset costing `rowStatements` each that fit `room` statements. */
function statementRows(rowStatements: number, room: number): number {
  if (room < 0) return 0;
  return rowStatements ? Math.floor(room / rowStatements) : Number.POSITIVE_INFINITY;
}

/** Round trips reading back `rows` restored rows of `policy` in grouped queries. */
function readbackStatements(policy: Source['policy'], rows: number): number {
  return Math.ceil(
    (rows * RESTORE_VERIFY_QUERY_BUDGET) /
      sqliteRestoreVerifyRowBudget(policy, RESTORE_VERIFY_QUERY_BUDGET)
  );
}

/**
 * Round trips replacing one dataset's generated rows costs: its target's checks, the replacing
 * write, reading the rows back and the count check.
 */
function reconcileStatements(job: Job, policy: Source['policy']): number {
  return 3 * RESTORE_DATASET_STATEMENTS + readbackStatements(policy, job.recordCount);
}

function canShareExecutionBatch(policy: Source['policy']): boolean {
  return (
    policy.restoreDisposition !== 'reference_only' &&
    !policy.restoreHold &&
    !policy.deferredColumns?.length
  );
}

function canShareVerificationBatch(policy: Source['policy']): boolean {
  // Sidecars, deferred references and transformed values are complete before targets are sealed.
  // Their final readback can therefore share one physical target window. Held and reference-only
  // rows retain their dedicated verification rules because their materialized count differs.
  return policy.restoreDisposition !== 'reference_only' && !policy.restoreHold;
}

async function readCompleteDataset(
  source: Source,
  job: Job,
  planDigest: string,
  remainingRows: number,
  remainingBytes: number
): Promise<{ rows: string[]; bytes: number } | null> {
  const rows: string[] = [];
  let bytes = 0;
  let sourceCursor: string | null = null;
  for (;;) {
    const next = await source.readNextValidatedRow({
      datasetId: job.datasetId,
      sourceCursor,
      planDigest,
    });
    if (next === null) return { rows, bytes };
    if (!next.nextCursor || next.nextCursor === sourceCursor) throw fail();
    const rowJson = upgradeLegacySqliteRowJson(job.datasetId, next.rowJson);
    assertTenantBackupSqliteRowFits(rowJson);
    const rowBytes = new TextEncoder().encode(rowJson).length;
    if (rows.length >= remainingRows || bytes + rowBytes > remainingBytes) return null;
    rows.push(rowJson);
    bytes += rowBytes;
    sourceCursor = next.nextCursor;
  }
}

async function transformRows(
  context: TenantBackupStepContext,
  source: Pick<Source, 'policy'>,
  rows: readonly string[],
  mode: 'write' | 'verify'
): Promise<string[]> {
  if (!source.policy.restoreTransform) return [...rows];
  if (rows.length) await source.policy.restoreTransform.prepareRows?.(context, rows, mode);
  const transformed: string[] = [];
  for (const row of rows) {
    const value = await source.policy.restoreTransform.transform(context, row, mode);
    if (!value) throw fail();
    assertTenantBackupSqliteRowFits(value);
    transformed.push(value);
  }
  if (rows.length) await source.policy.restoreTransform.assertPreparedRows?.(context);
  return transformed;
}

async function runDatasetExecutionBatch(
  context: TenantBackupStepContext,
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  loaded: Source,
  job: Job,
  phase: 'apply_sqlite_dataset' | 'apply_sqlite_dataset_deferred' | 'verify_sqlite_dataset',
  cursor: string
): Promise<TenantBackupStepResult> {
  let currentPhase = phase;
  let currentCursor = cursor;
  // A capacity-sized write, deferred-reference pass and readback belong to one dataset execution
  // batch. Persist only when that capacity is exhausted or the whole dataset is complete.
  for (let transition = 0; transition < 3; transition++) {
    const run =
      currentPhase === 'apply_sqlite_dataset'
        ? runSqliteRestoreDatasetStep
        : currentPhase === 'apply_sqlite_dataset_deferred'
          ? runSqliteRestoreDatasetDeferredStep
          : runSqliteRestoreDatasetVerificationStep;
    const result = await run(
      {
        ...context,
        operation: {
          ...context.operation,
          phase: currentPhase,
          cursor_json: currentCursor,
        },
      },
      {
        ...input,
        ...loaded,
        targetId: job.targetId,
        ordinal: job.targetOrdinal,
      }
    );
    if (result.phase === 'advance_restore_dataset' || result.phase === currentPhase) return result;
    if (
      typeof result.cursor !== 'string' ||
      !(
        (currentPhase === 'apply_sqlite_dataset' &&
          ['apply_sqlite_dataset_deferred', 'verify_sqlite_dataset'].includes(result.phase)) ||
        (currentPhase === 'apply_sqlite_dataset_deferred' &&
          result.phase === 'verify_sqlite_dataset')
      )
    )
      throw fail();
    // A row transform that issues statements spends the transition's budget in one pass.
    if (restoreRowStatements(loaded.policy) || restoreBatchStatements(loaded.policy)) return result;
    currentPhase = result.phase as typeof currentPhase;
    currentCursor = result.cursor;
  }
  throw fail();
}

/**
 * Open the registered targets from `opened` on, as many as the statement budget allows, and
 * return how many are open; targets are taken in a fixed order so a later transition resumes.
 */
async function openRegisteredRestoreTargets(
  context: TenantBackupStepContext,
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  jobs: readonly Job[],
  opened: number
): Promise<{ opened: number; total: number }> {
  const targets = new Map<string, { targetId: string; targetOrdinal: number }>();
  for (const job of jobs) {
    const existing = targets.get(job.targetId);
    if (existing && existing.targetOrdinal !== job.targetOrdinal) throw fail();
    targets.set(job.targetId, {
      targetId: job.targetId,
      targetOrdinal: job.targetOrdinal,
    });
  }

  const all = [...targets.values()];
  if (!Number.isSafeInteger(opened) || opened < 0 || opened > all.length) throw fail();
  const pending = all.slice(
    opened,
    opened + Math.max(1, Math.floor(RESTORE_STATEMENT_BUDGET / TARGET_OPEN_STATEMENTS))
  );
  for (let offset = 0; offset < pending.length; offset += 4) {
    await samlDrAll(
      pending.slice(offset, offset + 4).map((target) =>
        openPlannedSqliteRestoreTarget({
          ...input,
          context,
          targetId: target.targetId,
          ordinal: target.targetOrdinal,
          mode: 'write',
        })
      )
    );
  }
  return { opened: opened + pending.length, total: all.length };
}

/** Round trips reconciling every dataset of the sequence that needs it costs. */
async function reconcileReserve(
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  jobs: readonly Job[]
): Promise<number> {
  let total = 0;
  for (const job of jobs) {
    if (!job.reconcilesGeneratedRows) continue;
    const { policy } = await input.loadValidatedDataset(structuredClone(job));
    if (policy.restoreReconcilesGeneratedRows === true) total += reconcileStatements(job, policy);
  }
  return total;
}

async function reconcileGeneratedRestoreRows(
  context: TenantBackupStepContext,
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  jobs: readonly Job[],
  planDigest: string
): Promise<void> {
  for (const job of jobs) {
    if (!job.reconcilesGeneratedRows) continue;
    const loaded = await input.loadValidatedDataset(structuredClone(job));
    if (loaded.policy.restoreReconcilesGeneratedRows !== true) continue;
    if (!loaded.policy.restoreHold || loaded.policy.restoreTransform) throw fail();
    const complete = await readCompleteDataset(loaded, job, planDigest, 500, EXECUTION_BATCH_BYTES);
    if (!complete || complete.rows.length !== job.recordCount) throw fail();
    const materialized: string[] = [];
    for (const rowJson of complete.rows) {
      if (!(await loaded.policy.restoreHold.shouldHold(context, rowJson)))
        materialized.push(rowJson);
    }
    const target = await openPlannedSqliteRestoreTarget({
      ...input,
      context,
      targetId: job.targetId,
      ordinal: job.targetOrdinal,
    });
    await target.reconcileGeneratedRows(loaded.policy, loaded.manifest, materialized);
  }
}

/**
 * The HAIP re-mark of a restored core.status_lists dataset (see `remarkStatusListHaip`), decided
 * from the sealed plan alone: it runs when the dataset has rows and issued_credentials is part of
 * the same restore, and it is the old-backup variant when input validation found old-schema rows.
 * Without issued_credentials nothing is known about references and the flag stays as restored.
 */
function statusListHaipRemark(
  job: Job,
  registeredJobs: readonly Job[]
): { legacy: boolean } | null {
  if (job.datasetId !== 'core.status_lists' || job.recordCount === 0) return null;
  // The credentials may come from another bundle of a combined restore; what counts is that they
  // land in the same target, where an administrator credential forces the flag to 1 wherever it
  // came from.
  const credentials = registeredJobs.filter(
    (other) => other.datasetId === 'core.issued_credentials' && other.targetId === job.targetId
  );
  if (!credentials.length) return null;
  if (job.schemaEra === null) throw fail();
  // A flag is lowered to 0 only when the list and the credentials are of the same old era, which
  // is what makes the used_count comparison conclusive; any other mix keeps the restored value.
  return {
    legacy:
      job.schemaEra === 'legacy' &&
      credentials.every((other) => other.schemaEra === 'legacy' || other.schemaEra == null),
  };
}

async function remarkStatusLists(
  context: TenantBackupStepContext,
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  jobs: readonly Job[]
): Promise<void> {
  for (const job of jobs) {
    if (job.datasetId !== 'core.status_lists') continue;
    const remark = statusListHaipRemark(job, jobs);
    if (!remark) continue;
    const loaded = await input.loadValidatedDataset(structuredClone(job));
    const target = await openPlannedSqliteRestoreTarget({
      ...input,
      context,
      targetId: job.targetId,
      ordinal: job.targetOrdinal,
    });
    await target.remarkStatusListHaip(loaded.policy, remark);
  }
}

/** The one completion of the sequence, for the batch and the per-dataset path alike. */
async function completeRestoreSequence(
  context: TenantBackupStepContext,
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  jobs: readonly Job[],
  planDigest: string
): Promise<void> {
  await reconcileGeneratedRestoreRows(context, input, jobs, planDigest);
  await remarkStatusLists(context, input, jobs);
}

function isJob(value: unknown): value is Job {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const job = value as Record<string, unknown>;
  return (
    Object.keys(job).sort().join(',') ===
      'bundleId,byteCount,datasetId,manifestDigest,policyDigest,reconcilesGeneratedRows,recordCount,schemaEra,table,targetId,targetOrdinal' &&
    typeof job.targetId === 'string' &&
    /^[A-Za-z0-9_.:-]{1,256}$/.test(job.targetId) &&
    typeof job.targetOrdinal === 'number' &&
    Number.isSafeInteger(job.targetOrdinal) &&
    job.targetOrdinal >= 0 &&
    typeof job.datasetId === 'string' &&
    /^[A-Za-z0-9_.:-]{1,256}$/.test(job.datasetId) &&
    typeof job.bundleId === 'string' &&
    /^[a-f0-9]{32}$/.test(job.bundleId) &&
    typeof job.table === 'string' &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(job.table) &&
    typeof job.manifestDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(job.manifestDigest) &&
    typeof job.policyDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(job.policyDigest) &&
    typeof job.recordCount === 'number' &&
    Number.isSafeInteger(job.recordCount) &&
    job.recordCount >= 0 &&
    typeof job.byteCount === 'number' &&
    Number.isSafeInteger(job.byteCount) &&
    job.byteCount >= 0 &&
    (job.schemaEra === null || job.schemaEra === 'legacy' || job.schemaEra === 'current') &&
    typeof job.reconcilesGeneratedRows === 'boolean' &&
    (job.recordCount === 0) === (job.byteCount === 0)
  );
}

/** Decode the sealed sequence item; also read by cleanup, which must not reload the plan. */
export function decodeSqliteRestoreSequenceJobs(value: string): PlannedSqliteRestoreSequenceJob[] {
  return decodeJobs(value);
}

function decodeJobs(value: string): Job[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value) as unknown;
  } catch {
    throw fail();
  }
  if (
    !decoded ||
    typeof decoded !== 'object' ||
    Array.isArray(decoded) ||
    Object.keys(decoded).sort().join(',') !== 'jobs,kind,version' ||
    !('version' in decoded) ||
    decoded.version !== 2 ||
    !('kind' in decoded) ||
    decoded.kind !== 'sqlite-restore-sequence' ||
    !('jobs' in decoded) ||
    !Array.isArray(decoded.jobs) ||
    decoded.jobs.length > TENANT_BACKUP_MAX_SQLITE_DATASETS ||
    decoded.jobs.some((job: unknown) => !isJob(job))
  )
    throw fail();
  return decoded.jobs as Job[];
}

/** Locate one dataset's target from the sealed server-built restore sequence. */
export async function loadPlannedSqliteRestoreSequenceJob(
  inventory: TenantBackupRestorePlanInventoryPort,
  lease: TenantBackupStepContext['lease'],
  planDigest: string,
  datasetId: string
): Promise<{ sequenceOrdinal: number; job: Readonly<PlannedSqliteRestoreSequenceJob> }> {
  if (!/^[a-f0-9]{64}$/.test(planDigest) || !/^[A-Za-z0-9_.:-]{1,256}$/.test(datasetId))
    throw fail();
  const head = await inventory.headForLease(lease);
  if (head.state !== 'sealed' || head.chain_digest !== planDigest) throw fail();
  let sequence: { ordinal: number; item_id: string; payload_json: string } | undefined;
  for (let from = 0; from < head.item_count; ) {
    const rows = await inventory.readPage(from);
    if (!rows.length) throw fail();
    for (const row of rows) {
      if (row.item_id !== 'sqlite-restore-sequence') continue;
      if (sequence) throw fail();
      sequence = row;
    }
    from += rows.length;
  }
  if (!sequence) throw fail();
  const matches = decodeJobs(sequence.payload_json).filter((job) => job.datasetId === datasetId);
  if (matches.length !== 1) throw fail();
  await inventory.headForLease(lease);
  return { sequenceOrdinal: sequence.ordinal, job: Object.freeze({ ...matches[0] }) };
}
async function hash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
async function descriptor(
  input: Pick<DatasetInput, 'targetId' | 'ordinal' | 'manifest' | 'policy'> & {
    recordCount: number;
    byteCount: number;
    schemaEra?: Job['schemaEra'];
  },
  pinnedManifestDigest?: string
): Promise<Job> {
  const policy = input.policy;
  if (
    !/^[A-Za-z0-9_.:-]{1,256}$/.test(input.targetId) ||
    !Number.isSafeInteger(input.ordinal) ||
    input.ordinal < 0 ||
    !Number.isSafeInteger(input.recordCount) ||
    input.recordCount < 0 ||
    !Number.isSafeInteger(input.byteCount) ||
    input.byteCount < 0 ||
    (input.recordCount === 0) !== (input.byteCount === 0) ||
    !input.manifest.datasets.some(
      (dataset) =>
        dataset.id === policy.dataset.id &&
        dataset.store === 'database' &&
        dataset.disposition === 'include'
    )
  )
    throw fail();
  return {
    targetId: input.targetId,
    targetOrdinal: input.ordinal,
    datasetId: policy.dataset.id,
    bundleId: input.manifest.bundleId,
    table: policy.schema.table,
    manifestDigest:
      pinnedManifestDigest ??
      (await hash(encodeTenantBundleManifest(input.manifest, input.manifest))),
    policyDigest: await hash(
      new TextEncoder().encode(JSON.stringify(sqliteDatasetInspectionPolicyDescriptor(policy)))
    ),
    recordCount: input.recordCount,
    byteCount: input.byteCount,
    schemaEra: input.schemaEra ?? null,
    reconcilesGeneratedRows: policy.restoreReconcilesGeneratedRows === true,
  };
}

function orderDatasets<T extends { targetId: string; policy: DatasetInput['policy'] }>(
  datasets: readonly T[]
): T[] {
  const byDataset = new Map<string, { dataset: T; index: number }>();
  for (const [index, candidate] of datasets.entries()) {
    const id = candidate.policy.dataset.id;
    if (byDataset.has(id)) throw fail();
    byDataset.set(id, { dataset: candidate, index });
  }
  const sourceIndex = (id: string) => {
    const value = byDataset.get(id);
    if (!value) throw fail();
    return value.index;
  };
  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  for (const candidate of datasets) {
    const id = candidate.policy.dataset.id;
    const declared = candidate.policy.restoreAfter ?? [];
    if (new Set(declared).size !== declared.length) throw fail();
    const required = new Set<string>();
    for (const dependency of declared) {
      if (dependency === id) continue;
      if (!byDataset.has(dependency)) throw fail();
      required.add(dependency);
      const downstream = dependents.get(dependency) ?? new Set<string>();
      downstream.add(id);
      dependents.set(dependency, downstream);
    }
    dependencies.set(id, required);
  }
  const ready = [...byDataset.entries()]
    .filter(([id]) => dependencies.get(id)?.size === 0)
    .sort((left, right) => left[1].index - right[1].index)
    .map(([id]) => id);
  const ordered: T[] = [];
  while (ready.length) {
    const previousTarget = ordered.at(-1)?.targetId;
    const preferredIndex = previousTarget
      ? ready.findIndex((id) => byDataset.get(id)?.dataset.targetId === previousTarget)
      : -1;
    const id = ready.splice(preferredIndex >= 0 ? preferredIndex : 0, 1)[0];
    if (!id) throw fail();
    const selected = byDataset.get(id);
    if (!selected) throw fail();
    ordered.push(selected.dataset);
    for (const dependent of dependents.get(id) ?? []) {
      const remaining = dependencies.get(dependent);
      if (!remaining) throw fail();
      remaining.delete(id);
      if (remaining.size === 0) {
        ready.push(dependent);
        ready.sort((left, right) => sourceIndex(left) - sourceIndex(right));
      }
    }
  }
  if (ordered.length !== datasets.length) throw fail();
  return ordered;
}
/**
 * A physical table (of one target) may back several datasets only when they are row partitions of
 * it: identical registered schemas and pairwise disjoint, non-empty partition lists. Anything else
 * would let two datasets claim the same rows. Mirrors the import adapter's registration check.
 */
function sharesTablesOnlyByPartition(
  datasets: readonly Pick<DatasetInput, 'targetId' | 'policy'>[]
): boolean {
  const byTable = new Map<string, DatasetInput['policy'][]>();
  for (const { targetId, policy } of datasets) {
    const key = JSON.stringify([targetId, policy.schema.table]);
    byTable.set(key, [...(byTable.get(key) ?? []), policy]);
  }
  for (const group of byTable.values()) {
    if (group.length === 1) continue;
    const partitions = group.flatMap((policy) => policy.partitions ?? []);
    if (
      new Set(group.map((policy) => JSON.stringify(policy.schema))).size !== 1 ||
      group.some((policy) => !policy.partitions?.length) ||
      new Set(partitions).size !== partitions.length
    )
      return false;
  }
  return true;
}
/** Installed planner supplies complete dependency order after validating the fixed input set. */
export async function persistSqliteRestoreSequence(
  inventory: TenantBackupRestorePlanInventoryPort,
  ordinal: number,
  datasets: readonly (Pick<DatasetInput, 'targetId' | 'ordinal' | 'manifest' | 'policy'> & {
    recordCount: number;
    byteCount: number;
    /** From the dataset inspection receipt; null/absent where the schema generation is moot. */
    schemaEra?: Job['schemaEra'];
  })[]
): Promise<void> {
  if (datasets.length > TENANT_BACKUP_MAX_SQLITE_DATASETS) throw fail();
  const pinned = orderDatasets(
    datasets.map((dataset) => ({
      ...dataset,
      manifest: structuredClone(dataset.manifest),
      policy: cloneSqliteDatasetInspectionPolicy(dataset.policy),
    }))
  );
  const manifestDigests = new Map<string, string>();
  const jobs: Job[] = [];
  for (const dataset of pinned) {
    let manifestDigest = manifestDigests.get(dataset.manifest.bundleId);
    if (!manifestDigest) {
      manifestDigest = await hash(encodeTenantBundleManifest(dataset.manifest, dataset.manifest));
      manifestDigests.set(dataset.manifest.bundleId, manifestDigest);
    }
    jobs.push(await descriptor(dataset, manifestDigest));
  }
  const jobsByBundle = new Map<string, Job[]>();
  for (const job of jobs) {
    const own = jobsByBundle.get(job.bundleId) ?? [];
    own.push(job);
    jobsByBundle.set(job.bundleId, own);
  }
  // A dataset several bundles include is restored from the newest one only (input validation
  // names it the owner), so each dataset has exactly one job and a bundle is checked against the
  // datasets it owns.
  const ownerOf = new Map<string, string>();
  for (const job of jobs) {
    if (ownerOf.has(job.datasetId)) throw fail();
    ownerOf.set(job.datasetId, job.bundleId);
  }
  const boundaries = new Map(
    pinned.map(({ manifest }) => [manifest.bundleId, manifest.boundaryUnixMs])
  );
  const checkedBundles = new Set<string>();
  for (const dataset of pinned) {
    const bundleId = dataset.manifest.bundleId;
    if (checkedBundles.has(bundleId)) continue;
    checkedBundles.add(bundleId);
    const own = jobsByBundle.get(bundleId) ?? [];
    const expected = dataset.manifest.datasets.filter((value) => {
      if (value.store !== 'database' || value.disposition !== 'include') return false;
      const owner = ownerOf.get(value.id);
      if (owner === undefined || owner === bundleId) return true;
      // Another bundle owns it: only a newer (or equally new) one may.
      if ((boundaries.get(owner) ?? -1) < dataset.manifest.boundaryUnixMs) throw fail();
      return false;
    });
    const counts = new Map<string, number>();
    for (const job of own) counts.set(job.datasetId, (counts.get(job.datasetId) ?? 0) + 1);
    if (
      !own.length ||
      own.some((job) => job.manifestDigest !== manifestDigests.get(bundleId)) ||
      expected.some((value) => counts.get(value.id) !== 1) ||
      own.length !== expected.length
    )
      throw fail();
  }
  if (jobs.some((job) => job.targetOrdinal >= ordinal) || !sharesTablesOnlyByPartition(pinned))
    throw fail();
  await inventory.append(
    ordinal,
    'sqlite-restore-sequence',
    JSON.stringify({ version: 2, kind: 'sqlite-restore-sequence', jobs })
  );
}

/** Drive every SQL dataset in a sealed plan; completion here does not activate any target. */
export async function runSqliteRestoreSequenceStep(
  context: TenantBackupStepContext,
  input: Pick<DatasetInput, 'inventory' | 'now' | 'resolve' | 'assertValidatedUnpublishedPlan'> & {
    sequenceOrdinal: number;
    loadValidatedDataset: (job: Readonly<Job>) => Promise<Source>;
  }
): Promise<TenantBackupStepResult> {
  context.signal.throwIfAborted();
  if (
    context.operation.kind !== 'import' ||
    context.operation.state !== 'running' ||
    context.operation.id !== context.lease.operationId ||
    context.operation.tenant_id !== context.lease.tenantId ||
    context.operation.lease_owner !== context.lease.owner ||
    context.operation.fencing_token !== context.lease.fencingToken
  )
    throw fail();
  const head = await input.inventory.headForLease(context.lease);
  const rows = await input.inventory.readPage(input.sequenceOrdinal);
  if (!rows.length || rows[0].item_id !== 'sqlite-restore-sequence') throw fail();
  const registeredJobs = decodeJobs(rows[0].payload_json);
  const jobs = registeredJobs.filter(({ recordCount }) => recordCount > 0);
  const cursor: unknown = JSON.parse(context.operation.cursor_json ?? 'null');
  if (
    !cursor ||
    typeof cursor !== 'object' ||
    !('version' in cursor) ||
    cursor.version !== 1 ||
    !('sequenceOrdinal' in cursor) ||
    cursor.sequenceOrdinal !== input.sequenceOrdinal ||
    !('jobIndex' in cursor) ||
    !Number.isSafeInteger(cursor.jobIndex) ||
    typeof cursor.jobIndex !== 'number' ||
    cursor.jobIndex < 0 ||
    cursor.jobIndex > jobs.length ||
    !('datasetCursor' in cursor) ||
    (cursor.datasetCursor !== null && typeof cursor.datasetCursor !== 'string') ||
    !('emptyPrepared' in cursor) ||
    typeof cursor.emptyPrepared !== 'boolean'
  )
    throw fail();
  await input.assertValidatedUnpublishedPlan(head.chain_digest);
  const starting = context.operation.phase === 'start_sqlite_restore_sequence';
  if (starting && !cursor.emptyPrepared) {
    if (cursor.jobIndex !== 0 || cursor.datasetCursor !== null) throw fail();
    // The sealed plan already authenticates every registered dataset descriptor, including its
    // zero count and zero byte length. Open each physical target once to pin its seed fingerprint
    // and unpublished lease; do not reload policies or query one destination table per empty item.
    // Many targets take several transitions; `targetsOpened` says where the next one resumes.
    const targets = await openRegisteredRestoreTargets(
      context,
      input,
      registeredJobs,
      'targetsOpened' in cursor ? (cursor.targetsOpened as number) : 0
    );
    return {
      phase: 'start_sqlite_restore_sequence',
      cursor: JSON.stringify({
        version: 1,
        sequenceOrdinal: input.sequenceOrdinal,
        jobIndex: 0,
        datasetCursor: null,
        completedRows: [],
        ...(targets.opened < targets.total
          ? { emptyPrepared: false, targetsOpened: targets.opened }
          : { emptyPrepared: true }),
      }),
      disposition: 'continue',
    };
  }
  if (!cursor.emptyPrepared) throw fail();
  const rawCompleted: unknown =
    'completedRows' in cursor ? cursor.completedRows : starting ? [] : null;
  if (
    !Array.isArray(rawCompleted) ||
    rawCompleted.length !== cursor.jobIndex ||
    rawCompleted.some(
      (count: unknown) => typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0
    )
  )
    throw fail();
  const completedRows = [...(rawCompleted as number[])];
  if (['verify_restore_targets', 'verify_sealed_sqlite_datasets'].includes(context.operation.phase))
    return finalizeSqliteTargets(
      context,
      input,
      registeredJobs,
      jobs,
      { ...cursor, jobIndex: cursor.jobIndex, datasetCursor: cursor.datasetCursor },
      completedRows
    );
  let index = cursor.jobIndex;
  let datasetCursor = cursor.datasetCursor;
  if (starting && (index !== 0 || datasetCursor !== null)) throw fail();
  if (context.operation.phase === 'advance_restore_dataset') {
    if (index >= jobs.length || typeof datasetCursor !== 'string') throw fail();
    const result: unknown = JSON.parse(datasetCursor);
    if (
      !result ||
      typeof result !== 'object' ||
      !('rowsVerified' in result) ||
      !('rowsWritten' in result) ||
      result.rowsVerified !== result.rowsWritten ||
      !Number.isSafeInteger(result.rowsWritten) ||
      typeof result.rowsWritten !== 'number' ||
      result.rowsWritten < 0 ||
      result.rowsWritten > jobs[index].recordCount ||
      !('datasetId' in result) ||
      result.datasetId !== jobs[index].datasetId ||
      !('targetId' in result) ||
      result.targetId !== jobs[index].targetId ||
      !('targetOrdinal' in result) ||
      result.targetOrdinal !== jobs[index].targetOrdinal ||
      !('sourceCursor' in result) ||
      !('verifySourceCursor' in result) ||
      result.sourceCursor !== result.verifySourceCursor
    )
      throw fail();
    if (result.rowsWritten !== jobs[index].recordCount) {
      const held = await input.loadValidatedDataset(structuredClone(jobs[index]));
      const actual = await descriptor({
        ...held,
        targetId: jobs[index].targetId,
        ordinal: jobs[index].targetOrdinal,
        recordCount: jobs[index].recordCount,
        byteCount: jobs[index].byteCount,
        schemaEra: jobs[index].schemaEra,
      });
      if (JSON.stringify(actual) !== JSON.stringify(jobs[index]) || !held.policy.restoreHold)
        throw fail();
    }
    completedRows.push(result.rowsWritten);
    index++;
    datasetCursor = null;
  } else if (
    !starting &&
    !['apply_sqlite_dataset', 'apply_sqlite_dataset_deferred', 'verify_sqlite_dataset'].includes(
      context.operation.phase
    )
  )
    throw fail();
  function envelope(inner: string | null) {
    return JSON.stringify({
      version: 1,
      sequenceOrdinal: input.sequenceOrdinal,
      jobIndex: index,
      datasetCursor: inner,
      completedRows,
      emptyPrepared: true,
    });
  }
  if (index === jobs.length) {
    if (!starting && context.operation.phase !== 'advance_restore_dataset') throw fail();
    await completeRestoreSequence(context, input, registeredJobs, head.chain_digest);
    return { phase: 'restore_other_stores', cursor: envelope(null), disposition: 'continue' };
  }
  let job = jobs[index];
  if (datasetCursor === null) {
    const batch: { job: Job; loaded: Loaded; rows: string[]; bytes: number }[] = [];
    let batchRows = 0;
    let batchBytes = 0;
    // Row statements and one count check per dataset; a batch that ends the sequence also leaves
    // room to reconcile generated rows in this transition.
    let batchStatements = 0;
    let reserve: number | undefined;
    for (let candidateIndex = index; candidateIndex < jobs.length; candidateIndex++) {
      const candidate = jobs[candidateIndex];
      if (batch.length && candidate.targetId !== batch[0].job.targetId) break;
      if (candidateIndex === jobs.length - 1)
        reserve ??= await reconcileReserve(input, registeredJobs);
      const room =
        RESTORE_STATEMENT_BUDGET -
        batchStatements -
        RESTORE_DATASET_STATEMENTS -
        (candidateIndex === jobs.length - 1 ? (reserve ?? 0) : 0);
      if (batch.length && room < 0) break;
      const loaded = await input.loadValidatedDataset(structuredClone(candidate));
      const actual = await descriptor({
        ...loaded,
        targetId: candidate.targetId,
        ordinal: candidate.targetOrdinal,
        recordCount: candidate.recordCount,
        byteCount: candidate.byteCount,
        schemaEra: candidate.schemaEra,
      });
      if (JSON.stringify(actual) !== JSON.stringify(candidate)) throw fail();
      const rowStatements = restoreRowStatements(loaded.policy);
      const fixedStatements = restoreBatchStatements(loaded.policy);
      if (room < fixedStatements) break;
      const complete = await readCompleteDataset(
        loaded,
        candidate,
        head.chain_digest,
        Math.min(
          EXECUTION_BATCH_ROWS - batchRows,
          loaded.policy.restoreTransform?.prepareRows ? 500 : Infinity,
          statementRows(rowStatements, room - fixedStatements)
        ),
        EXECUTION_BATCH_BYTES - batchBytes
      );
      if (
        !complete ||
        complete.rows.length !== candidate.recordCount ||
        (complete.rows.length && !canShareExecutionBatch(loaded.policy))
      )
        break;
      batch.push({ job: candidate, loaded: kept(loaded), ...complete });
      batchRows += complete.rows.length;
      batchBytes += complete.bytes;
      batchStatements +=
        complete.rows.length * rowStatements + RESTORE_DATASET_STATEMENTS + fixedStatements;
    }
    if (batch.length) {
      await input.inventory.headForLease(context.lease);
      await input.assertValidatedUnpublishedPlan(head.chain_digest);
      const writableEmpty = batch.filter(
        ({ loaded, rows }) =>
          rows.length === 0 && loaded.policy.restoreDisposition !== 'reference_only'
      );
      const writableRows = batch.filter(({ rows }) => rows.length > 0);
      if (writableEmpty.length || writableRows.length) {
        const target = await openPlannedSqliteRestoreTarget({
          ...input,
          context,
          targetId: batch[0].job.targetId,
          ordinal: batch[0].job.targetOrdinal,
        });
        if (writableEmpty.length)
          await target.verifyEmptyDatasets(writableEmpty.map(({ loaded }) => loaded.policy));
        if (writableRows.length) {
          const preparedRows = await samlDrAll(
            writableRows.map(async ({ loaded, rows }) => ({
              policy: loaded.policy,
              manifest: loaded.manifest,
              rowJsons: await transformRows(context, loaded, rows, 'write'),
            }))
          );
          await target.writeDatasetRows(preparedRows);
          for (const { loaded, rows } of writableRows) {
            await loaded.policy.restoreTransform?.assertPreparedRows?.(context);
            await target.verifyDataset(loaded.policy, rows.length);
          }
        }
      }
      completedRows.push(...batch.map(({ rows }) => rows.length));
      index += batch.length;
      datasetCursor = null;
      if (index === jobs.length) {
        await completeRestoreSequence(context, input, registeredJobs, head.chain_digest);
        return { phase: 'restore_other_stores', cursor: envelope(null), disposition: 'continue' };
      }
      job = jobs[index];
    }
    datasetCursor = JSON.stringify({
      version: 1,
      targetId: job.targetId,
      targetOrdinal: job.targetOrdinal,
      datasetId: job.datasetId,
      sourceCursor: null,
      rowsWritten: 0,
    });
    return {
      phase: 'apply_sqlite_dataset',
      cursor: envelope(datasetCursor),
      disposition: 'continue',
    };
  }
  const loaded = await input.loadValidatedDataset(structuredClone(job));
  const actual = await descriptor({
    ...loaded,
    targetId: job.targetId,
    ordinal: job.targetOrdinal,
    recordCount: job.recordCount,
    byteCount: job.byteCount,
    schemaEra: job.schemaEra,
  });
  if (JSON.stringify(actual) !== JSON.stringify(job)) throw fail();
  await input.inventory.headForLease(context.lease);
  const phase = context.operation.phase as
    | 'apply_sqlite_dataset'
    | 'apply_sqlite_dataset_deferred'
    | 'verify_sqlite_dataset';
  const result = await runDatasetExecutionBatch(context, input, loaded, job, phase, datasetCursor);
  return { ...result, cursor: envelope(result.cursor) };
}

async function finalizeSqliteTargets(
  context: TenantBackupStepContext,
  input: Parameters<typeof runSqliteRestoreSequenceStep>[1],
  registeredJobs: Job[],
  jobs: Job[],
  cursor: object & { jobIndex: number; datasetCursor: string | null },
  completedRows: number[]
): Promise<TenantBackupStepResult> {
  if (cursor.jobIndex !== jobs.length) throw fail();
  const targets = [
    ...new Map(
      registeredJobs.map((job) => [
        job.targetId,
        { targetId: job.targetId, ordinal: job.targetOrdinal },
      ])
    ).values(),
  ];
  const sealIndex = 'sealIndex' in cursor ? cursor.sealIndex : 0;
  let verifyIndex = 'verifyIndex' in cursor ? cursor.verifyIndex : 0;
  const emptyVerified = 'emptyVerified' in cursor ? cursor.emptyVerified : false;
  if (
    typeof sealIndex !== 'number' ||
    !Number.isSafeInteger(sealIndex) ||
    sealIndex < 0 ||
    sealIndex > targets.length ||
    typeof verifyIndex !== 'number' ||
    !Number.isSafeInteger(verifyIndex) ||
    verifyIndex < 0 ||
    verifyIndex > jobs.length ||
    typeof emptyVerified !== 'boolean'
  )
    throw fail();
  function state(sealed: number, inner: string | null) {
    return JSON.stringify({
      version: 1,
      sequenceOrdinal: input.sequenceOrdinal,
      jobIndex: jobs.length,
      datasetCursor: inner,
      completedRows,
      sealIndex: sealed,
      verifyIndex,
      emptyPrepared: true,
      emptyVerified,
    });
  }
  if (context.operation.phase === 'verify_restore_targets') {
    if (verifyIndex !== 0 || cursor.datasetCursor !== null) throw fail();
    if (sealIndex < targets.length) {
      const batch = targets.slice(sealIndex, sealIndex + 4);
      await samlDrAll(
        batch.map(async (descriptor) => {
          const target = await openPlannedSqliteRestoreTarget({
            ...input,
            context,
            ...descriptor,
            mode: 'seal',
          });
          await target.seal();
        })
      );
      return {
        phase: 'verify_restore_targets',
        cursor: state(sealIndex + batch.length, null),
        disposition: 'continue',
      };
    }
    return {
      phase: 'verify_sealed_sqlite_datasets',
      cursor: JSON.stringify({
        version: 1,
        sequenceOrdinal: input.sequenceOrdinal,
        jobIndex: jobs.length,
        datasetCursor: null,
        completedRows,
        sealIndex,
        verifyIndex: 0,
        emptyPrepared: true,
        emptyVerified: false,
      }),
      disposition: 'continue',
    };
  }
  if (sealIndex !== targets.length) throw fail();
  if (!emptyVerified) {
    // Datasets registered with zero rows (including those completed for an older backup) were
    // never written, so nothing has read them back: each must be empty on its target, within its
    // own partition where several datasets share a table. Bounded groups, one target at a time.
    const targetOrder = new Map(targets.map((target, index) => [target.targetId, index]));
    const zeroRows = registeredJobs
      .filter((job) => job.recordCount === 0)
      .sort(
        (left, right) =>
          (targetOrder.get(left.targetId) ?? 0) - (targetOrder.get(right.targetId) ?? 0)
      );
    const emptyIndex = 'emptyIndex' in cursor ? cursor.emptyIndex : 0;
    if (
      typeof emptyIndex !== 'number' ||
      !Number.isSafeInteger(emptyIndex) ||
      emptyIndex < 0 ||
      emptyIndex > zeroRows.length
    )
      throw fail();
    const emptyState = (next: number) =>
      JSON.stringify({
        version: 1,
        sequenceOrdinal: input.sequenceOrdinal,
        jobIndex: jobs.length,
        datasetCursor: null,
        completedRows,
        sealIndex,
        verifyIndex,
        emptyPrepared: true,
        emptyVerified: next >= zeroRows.length,
        emptyIndex: next,
      });
    if (emptyIndex < zeroRows.length) {
      const group: Job[] = [];
      for (
        let index = emptyIndex;
        index < zeroRows.length &&
        group.length < EMPTY_VERIFY_GROUP &&
        zeroRows[index].targetId === zeroRows[emptyIndex].targetId;
        index++
      )
        group.push(zeroRows[index]);
      const policies: Source['policy'][] = [];
      for (const job of group) {
        const loaded = await input.loadValidatedDataset(structuredClone(job));
        if (
          JSON.stringify(
            await descriptor({
              ...loaded,
              targetId: job.targetId,
              ordinal: job.targetOrdinal,
              recordCount: job.recordCount,
              byteCount: job.byteCount,
              schemaEra: job.schemaEra,
            })
          ) !== JSON.stringify(job)
        )
          throw fail();
        if (loaded.policy.restoreDisposition !== 'reference_only') policies.push(loaded.policy);
      }
      if (policies.length) {
        const target = await openPlannedSqliteRestoreTarget({
          ...input,
          context,
          targetId: group[0].targetId,
          ordinal: group[0].targetOrdinal,
          mode: 'verify',
        });
        await target.verifyEmptyDatasets(policies);
      }
      return {
        phase: 'verify_sealed_sqlite_datasets',
        cursor: emptyState(emptyIndex + group.length),
        disposition: 'continue',
      };
    }
    return {
      phase: 'verify_sealed_sqlite_datasets',
      cursor: emptyState(emptyIndex),
      disposition: 'continue',
    };
  }
  if (verifyIndex === jobs.length) {
    if (cursor.datasetCursor !== null) throw fail();
    return {
      phase: 'verify_other_restore_stores',
      cursor: state(sealIndex, null),
      disposition: 'continue',
    };
  }
  if (cursor.datasetCursor === null) {
    const targetId = jobs[verifyIndex].targetId;
    const empty: { job: Job; loaded: Loaded }[] = [];
    while (
      verifyIndex + empty.length < jobs.length &&
      jobs[verifyIndex + empty.length].targetId === targetId &&
      completedRows[verifyIndex + empty.length] === 0
    ) {
      const candidate = jobs[verifyIndex + empty.length];
      const loaded = await input.loadValidatedDataset(structuredClone(candidate));
      if (
        JSON.stringify(
          await descriptor({
            ...loaded,
            targetId: candidate.targetId,
            ordinal: candidate.targetOrdinal,
            recordCount: candidate.recordCount,
            byteCount: candidate.byteCount,
            schemaEra: candidate.schemaEra,
          })
        ) !== JSON.stringify(candidate)
      )
        throw fail();
      empty.push({ job: candidate, loaded: kept(loaded) });
    }
    if (empty.length) {
      const writable = empty.filter(
        ({ loaded }) => loaded.policy.restoreDisposition !== 'reference_only'
      );
      if (writable.length) {
        const target = await openPlannedSqliteRestoreTarget({
          ...input,
          context,
          targetId: writable[0].job.targetId,
          ordinal: writable[0].job.targetOrdinal,
          mode: 'verify',
        });
        await target.verifyEmptyDatasets(writable.map(({ loaded }) => loaded.policy));
      }
      verifyIndex += empty.length;
      return {
        phase: 'verify_sealed_sqlite_datasets',
        cursor: state(sealIndex, null),
        disposition: 'continue',
      };
    }

    const batch: { job: Job; loaded: Loaded; rows: string[] }[] = [];
    let batchRows = 0;
    let batchBytes = 0;
    // Share of the read-back query budget used so far; wide tables cost more per row.
    let batchQueries = 0;
    // Row statements, and per dataset its read-back call's checks and its count check.
    let batchStatements = 0;
    const verificationHead = await input.inventory.headForLease(context.lease);
    for (let candidateIndex = verifyIndex; candidateIndex < jobs.length; candidateIndex++) {
      const candidate = jobs[candidateIndex];
      if (candidate.targetId !== targetId || completedRows[candidateIndex] === 0) break;
      const loaded = await input.loadValidatedDataset(structuredClone(candidate));
      if (!canShareVerificationBatch(loaded.policy)) break;
      if (
        JSON.stringify(
          await descriptor({
            ...loaded,
            targetId: candidate.targetId,
            ordinal: candidate.targetOrdinal,
            recordCount: candidate.recordCount,
            byteCount: candidate.byteCount,
            schemaEra: candidate.schemaEra,
          })
        ) !== JSON.stringify(candidate)
      )
        throw fail();
      const rowsPerBudget = sqliteRestoreVerifyRowBudget(
        loaded.policy,
        RESTORE_VERIFY_QUERY_BUDGET
      );
      const queryRows = Math.floor(
        ((RESTORE_VERIFY_QUERY_BUDGET - batchQueries) * rowsPerBudget) / RESTORE_VERIFY_QUERY_BUDGET
      );
      const rowStatements = restoreRowStatements(loaded.policy);
      const room = RESTORE_STATEMENT_BUDGET - batchStatements - 2 * RESTORE_DATASET_STATEMENTS;
      const fixedStatements = restoreBatchStatements(loaded.policy);
      if (room < fixedStatements) break;
      const complete = await readCompleteDataset(
        loaded,
        candidate,
        verificationHead.chain_digest,
        Math.min(
          EXECUTION_BATCH_ROWS - batchRows,
          loaded.policy.restoreTransform?.prepareRows ? 500 : Infinity,
          queryRows,
          statementRows(rowStatements, room - fixedStatements)
        ),
        EXECUTION_BATCH_BYTES - batchBytes
      );
      if (!complete || complete.rows.length !== completedRows[candidateIndex]) break;
      batch.push({ job: candidate, loaded: kept(loaded), rows: complete.rows });
      batchRows += complete.rows.length;
      batchBytes += complete.bytes;
      batchQueries += (complete.rows.length * RESTORE_VERIFY_QUERY_BUDGET) / rowsPerBudget;
      batchStatements +=
        complete.rows.length * rowStatements + 2 * RESTORE_DATASET_STATEMENTS + fixedStatements;
    }
    if (batch.length) {
      const target = await openPlannedSqliteRestoreTarget({
        ...input,
        context,
        targetId: batch[0].job.targetId,
        ordinal: batch[0].job.targetOrdinal,
        mode: 'verify',
      });
      for (const { job, loaded, rows } of batch) {
        target.expectStatusListHaip(statusListHaipRemark(job, registeredJobs));
        await target.verifyRows(
          loaded.policy,
          loaded.manifest,
          await transformRows(context, loaded, rows, 'verify')
        );
        await target.verifyDataset(loaded.policy, rows.length);
        if (rows.length) await loaded.policy.restoreTransform?.assertPreparedRows?.(context);
      }
      verifyIndex += batch.length;
      return {
        phase: 'verify_sealed_sqlite_datasets',
        cursor: state(sealIndex, null),
        disposition: 'continue',
      };
    }
  }
  const job = jobs[verifyIndex];
  const loaded = await input.loadValidatedDataset(structuredClone(job));
  if (
    JSON.stringify(
      await descriptor({
        ...loaded,
        targetId: job.targetId,
        ordinal: job.targetOrdinal,
        recordCount: job.recordCount,
        byteCount: job.byteCount,
        schemaEra: job.schemaEra,
      })
    ) !== JSON.stringify(job)
  )
    throw fail();
  const inner =
    cursor.datasetCursor ??
    JSON.stringify({
      version: 1,
      targetId: job.targetId,
      targetOrdinal: job.targetOrdinal,
      datasetId: job.datasetId,
      rowsWritten: completedRows[verifyIndex],
      sourceCursor: completedRows[verifyIndex] ? 'final-readback' : null,
      rowsVerified: 0,
      verifySourceCursor: null,
    });
  const saved: unknown = JSON.parse(inner);
  if (
    !saved ||
    typeof saved !== 'object' ||
    !('rowsWritten' in saved) ||
    saved.rowsWritten !== completedRows[verifyIndex]
  )
    throw fail();
  let verificationCursor = inner;
  // Each page may already spend the whole read-back query budget on wide rows; run more pages in
  // this transition only where whole pages of narrow rows fit into that budget (and the
  // statement budget of row transforms) together.
  const pages = Math.max(
    1,
    Math.min(
      8,
      Math.floor(
        sqliteRestoreVerifyRowBudget(loaded.policy, RESTORE_VERIFY_QUERY_BUDGET) /
          RESTORE_PAGE_ROWS_MAX
      ),
      Math.floor(restoreStatementRows(loaded.policy) / RESTORE_PAGE_ROWS_MAX)
    )
  );
  for (let page = 0; page < pages; page++) {
    const result = await runSqliteRestoreDatasetVerificationStep(
      {
        ...context,
        operation: {
          ...context.operation,
          phase: 'verify_sqlite_dataset',
          cursor_json: verificationCursor,
        },
      },
      {
        ...input,
        ...loaded,
        targetId: job.targetId,
        ordinal: job.targetOrdinal,
        mode: 'verify',
        statusListHaip: statusListHaipRemark(job, registeredJobs),
      }
    );
    if (result.phase === 'advance_restore_dataset') {
      verifyIndex++;
      return {
        phase: 'verify_sealed_sqlite_datasets',
        cursor: state(sealIndex, null),
        disposition: 'continue',
      };
    }
    if (result.phase !== 'verify_sqlite_dataset' || typeof result.cursor !== 'string') throw fail();
    verificationCursor = result.cursor;
  }
  return {
    phase: 'verify_sealed_sqlite_datasets',
    cursor: state(sealIndex, verificationCursor),
    disposition: 'continue',
  };
}
