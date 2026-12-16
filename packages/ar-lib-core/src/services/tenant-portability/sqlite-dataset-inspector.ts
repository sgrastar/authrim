import type { TenantBundleInspectorFactory } from './bundle-validation';
import type { TenantPortableDataset } from './module-contract';
import type { TenantBackupStepContext } from './operation-executor';
import type { TenantPortableDependency, TenantPortableRecordIdentity } from './reference-contract';
import type { CaptureSchema } from './sqlite-snapshot';
import { sqliteSnapshotRowInsert } from './sqlite-row-codec';
import { legacySchemaEra, upgradeLegacySqliteRowJson } from './legacy-sqlite-compat';
import { assertEnvironmentTenantKey } from './portable-tenant-key.js';

export type PortableSqliteRow = Readonly<Record<string, readonly [string, string | null]>>;

/** Installed module policy, never metadata supplied by an uploaded bundle. */
export interface SqliteDatasetInspectionPolicy {
  dataset: TenantPortableDataset;
  schema: CaptureSchema;
  /** Installed dataset identities that must be restored before this dataset. */
  restoreAfter?: readonly string[];
  /** Nullable self-reference columns restored in a second pass after every row exists. */
  deferredColumns?: readonly string[];
  /** Installed target-only values that replace source transport columns during restore. */
  restoreOverrides?: Readonly<Record<string, readonly [string, string | null]>>;
  /** Installed target-only values for tenant-key primary-key columns. */
  restoreIdentityOverrides?: Readonly<Record<string, readonly ['text', string]>>;
  /** Columns verified by an installed secret sidecar instead of byte equality. */
  verificationIgnoredColumns?: readonly string[];
  /** Validate and inventory the source rows, but do not materialize them in the restore target. */
  restoreDisposition?: 'reference_only';
  /** Preserve target-owned rows while still verifying every restored source row exactly. */
  restoreAllowsAdditionalRows?: boolean;
  /** Replace only rows proven to be part of the target's pinned fresh-install seed. */
  restoreReplacesInstalledSeedRows?: boolean;
  /** Replace target-generated restore side effects with the exact validated source row set. */
  restoreReconcilesGeneratedRows?: boolean;
  /** Keep these target-owned columns when replacing a pinned fresh-install seed row. */
  restorePreservedSeedColumns?: readonly string[];
  /** Installed, versioned row rewrite applied after validation and before every target operation. */
  restoreTransform?: {
    id: string;
    /**
     * Most D1 statements one call issues for its row (a mapping lookup, an audit entry), not
     * counting lookups cached for the whole slice. Restore transitions carry fewer such rows so
     * these stay within the restore statement budget. Absent: the transform issues none.
     */
    statementsPerRow?: number;
    /** Fixed primary-read cost for an invocation-local bounded authority preflight. */
    statementsPerBatch?: number;
    prepareRows?(
      context: TenantBackupStepContext,
      rowJsons: readonly string[],
      mode: 'write' | 'defer' | 'verify'
    ): Promise<void>;
    assertPreparedRows?(context: TenantBackupStepContext): Promise<void>;
    transform(
      context: TenantBackupStepContext,
      rowJson: string,
      mode: 'write' | 'defer' | 'verify'
    ): Promise<string>;
  };
  /**
   * Installed, versioned admission of one source row for the operation in `context`, checked while
   * the input is validated (before approval and before any target write). A row that the operation
   * may not restore throws; the error stops validation.
   */
  admitRow?: {
    id: string;
    /** Prepare one bounded primary read set; each row still passes `admit` afterwards. */
    prepareRows?(context: TenantBackupStepContext, rowJsons: readonly string[]): Promise<void>;
    admit(context: TenantBackupStepContext, rowJson: string): Promise<void>;
  };
  /** Quarantine selected source work instead of inserting it into a live target queue. */
  restoreHold?: {
    id: string;
    shouldHold(context: TenantBackupStepContext, rowJson: string): Promise<boolean>;
    write(context: TenantBackupStepContext, rowJson: string): Promise<void>;
    verify(context: TenantBackupStepContext, rowJson: string): Promise<void>;
  };
  /** Required for parent-owned rows: identify the parent's installed dataset. */
  parentDataset?: Pick<TenantPortableDataset, 'id' | 'module'>;
  /** Authoritative tenant key, when storage ownership uses it instead of tenant ID. */
  tenantKey?: string;
  /** Target environment tenant key used to verify restored tenant-key-owned rows. */
  restoreTenantKey?: string;
  /** Exact row-partition values assigned to this logical dataset. */
  partitions?: readonly string[];
  /** Installed alternate identities accepted by runtime references, such as a unique screen key. */
  identityAliases?: {
    id: string;
    aliases(
      row: PortableSqliteRow,
      identity: TenantPortableRecordIdentity
    ): readonly TenantPortableRecordIdentity[];
  };
  /** Installed format refusals run before exact column validation, with an operator-facing reason. */
  rowShape?: { id: string; assert(row: PortableSqliteRow): void };
  /** Business fields, secrets and non-ownership references require module-specific validation. */
  inspectRow: (
    row: PortableSqliteRow,
    identity: TenantPortableRecordIdentity
  ) => Promise<readonly TenantPortableDependency[]>;
}

/** An installed format refusal with a static operator-facing explanation. */
export class SqliteDatasetShapeRefusal extends Error {}

/** Clone an installed policy without attempting to structured-clone executable callbacks. */
export function cloneSqliteDatasetInspectionPolicy(
  policy: SqliteDatasetInspectionPolicy
): SqliteDatasetInspectionPolicy {
  const {
    inspectRow,
    identityAliases,
    rowShape,
    restoreTransform,
    restoreHold,
    admitRow,
    ...serializable
  } = policy;
  const prepareTransformRows = restoreTransform?.prepareRows?.bind(restoreTransform);
  const assertPreparedTransformRows = restoreTransform?.assertPreparedRows?.bind(restoreTransform);
  const prepareAdmissionRows = admitRow?.prepareRows?.bind(admitRow);
  return {
    ...structuredClone(serializable),
    inspectRow,
    ...(rowShape
      ? { rowShape: { id: rowShape.id, assert: (row: PortableSqliteRow) => rowShape.assert(row) } }
      : {}),
    ...(identityAliases
      ? {
          identityAliases: {
            id: identityAliases.id,
            aliases: (row, identity) => identityAliases.aliases(row, identity),
          },
        }
      : {}),
    ...(restoreTransform
      ? {
          restoreTransform: {
            id: restoreTransform.id,
            ...(restoreTransform.statementsPerRow !== undefined
              ? { statementsPerRow: restoreTransform.statementsPerRow }
              : {}),
            ...(restoreTransform.statementsPerBatch !== undefined
              ? { statementsPerBatch: restoreTransform.statementsPerBatch }
              : {}),
            ...(prepareTransformRows
              ? {
                  prepareRows: (
                    context: TenantBackupStepContext,
                    rows: readonly string[],
                    mode: 'write' | 'defer' | 'verify'
                  ) => prepareTransformRows(context, rows, mode),
                }
              : {}),
            ...(assertPreparedTransformRows
              ? {
                  assertPreparedRows: (context: TenantBackupStepContext) =>
                    assertPreparedTransformRows(context),
                }
              : {}),
            transform: (context, rowJson, mode) =>
              restoreTransform.transform(context, rowJson, mode),
          },
        }
      : {}),
    ...(admitRow
      ? {
          admitRow: {
            id: admitRow.id,
            ...(prepareAdmissionRows
              ? {
                  prepareRows: (context: TenantBackupStepContext, rows: readonly string[]) =>
                    prepareAdmissionRows(context, rows),
                }
              : {}),
            admit: (context: TenantBackupStepContext, rowJson: string) =>
              admitRow.admit(context, rowJson),
          },
        }
      : {}),
    ...(restoreHold
      ? {
          restoreHold: {
            id: restoreHold.id,
            shouldHold: (context: TenantBackupStepContext, rowJson: string) =>
              restoreHold.shouldHold(context, rowJson),
            write: (context: TenantBackupStepContext, rowJson: string) =>
              restoreHold.write(context, rowJson),
            verify: (context: TenantBackupStepContext, rowJson: string) =>
              restoreHold.verify(context, rowJson),
          },
        }
      : {}),
  };
}

/** Serializable policy contract pinned into validation and restore plan digests. */
export function sqliteDatasetInspectionPolicyDescriptor(policy: SqliteDatasetInspectionPolicy) {
  return {
    dataset: policy.dataset,
    schema: policy.schema,
    parentDataset: policy.parentDataset,
    tenantKey: policy.tenantKey,
    partitions: policy.partitions,
    restoreAfter: policy.restoreAfter,
    deferredColumns: policy.deferredColumns,
    restoreOverrides: policy.restoreOverrides,
    restoreIdentityOverrides: policy.restoreIdentityOverrides,
    verificationIgnoredColumns: policy.verificationIgnoredColumns,
    restoreDisposition: policy.restoreDisposition,
    restoreAllowsAdditionalRows: policy.restoreAllowsAdditionalRows,
    restoreReplacesInstalledSeedRows: policy.restoreReplacesInstalledSeedRows,
    restoreReconcilesGeneratedRows: policy.restoreReconcilesGeneratedRows,
    restorePreservedSeedColumns: policy.restorePreservedSeedColumns,
    restoreTransformId: policy.restoreTransform?.id,
    restoreHoldId: policy.restoreHold?.id,
    admitRowId: policy.admitRow?.id,
    identityAliasesId: policy.identityAliases?.id,
    ...(policy.rowShape ? { rowShapeId: policy.rowShape.id } : {}),
    restoreTenantKey: policy.restoreTenantKey,
  };
}
/**
 * The error an installed row admission or restore transform throws for a row that the operation's
 * requester may not restore (see `admitRow`). Restore keeps it as the step's failure code.
 */
export const TENANT_BACKUP_RESTORE_AUTHORITY_REQUIRED = 'backup_restore_authority_required';

const MAX_ROW_BYTES = 16 * 1024 * 1024;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 4096;
function boundedDependencies(value: unknown): boolean {
  return Array.isArray(value) && value.length <= MAX_ITEMS;
}
function invalid(): never {
  throw new Error('backup_sqlite_dataset_invalid');
}
function key(row: PortableSqliteRow, columns: readonly string[]): string {
  const values = columns.map((column) => {
    const value = row[column];
    if (!value || value[0] === 'null') invalid();
    return value;
  });
  const result = JSON.stringify(values);
  if (!values.length || result.length > 4096) invalid();
  return result;
}

/** Bounded NDJSON row inspection for the actual SQL exporter, including rows split across frames. */
export function createSqliteDatasetInspectorFactory(
  policy: SqliteDatasetInspectionPolicy
): TenantBundleInspectorFactory {
  const { inspectRow, identityAliases, rowShape } = policy;
  const pinned = structuredClone(sqliteDatasetInspectionPolicyDescriptor(policy));
  return async (dataset, manifest) => {
    if (
      Object.keys(pinned.dataset).some(
        (field) =>
          dataset[field as keyof TenantPortableDataset] !==
          pinned.dataset[field as keyof TenantPortableDataset]
      ) ||
      !['database', 'kv', 'durable_object', 'object'].includes(dataset.store) ||
      dataset.schemaVersion !== 1 ||
      dataset.disposition !== 'include'
    )
      invalid();
    const schema = pinned.schema;
    if (
      (pinned.restoreDisposition !== undefined && pinned.restoreDisposition !== 'reference_only') ||
      (pinned.restoreTransformId !== undefined &&
        !/^[a-z0-9][a-z0-9_.:-]{0,127}$/.test(pinned.restoreTransformId)) ||
      (pinned.restoreHoldId !== undefined &&
        !/^[a-z0-9][a-z0-9_.:-]{0,127}$/.test(pinned.restoreHoldId)) ||
      (pinned.identityAliasesId !== undefined &&
        !/^[a-z0-9][a-z0-9_.:-]{0,127}$/.test(pinned.identityAliasesId)) ||
      (pinned.restoreDisposition === 'reference_only' &&
        (pinned.deferredColumns !== undefined ||
          pinned.restoreOverrides !== undefined ||
          pinned.restoreIdentityOverrides !== undefined ||
          pinned.verificationIgnoredColumns !== undefined ||
          pinned.restoreReplacesInstalledSeedRows !== undefined ||
          pinned.restoreReconcilesGeneratedRows !== undefined ||
          pinned.restorePreservedSeedColumns !== undefined ||
          pinned.restoreTransformId !== undefined ||
          pinned.restoreHoldId !== undefined)) ||
      (pinned.restoreHoldId !== undefined && pinned.deferredColumns !== undefined)
    )
      invalid();
    if (
      (pinned.restoreAllowsAdditionalRows !== undefined &&
        pinned.restoreAllowsAdditionalRows !== true) ||
      (pinned.restoreReplacesInstalledSeedRows !== undefined &&
        pinned.restoreReplacesInstalledSeedRows !== true) ||
      (pinned.restoreReconcilesGeneratedRows !== undefined &&
        pinned.restoreReconcilesGeneratedRows !== true) ||
      (pinned.restoreReconcilesGeneratedRows === true && pinned.restoreHoldId === undefined)
    )
      invalid();
    if (
      pinned.deferredColumns !== undefined &&
      (!pinned.deferredColumns.length ||
        new Set(pinned.deferredColumns).size !== pinned.deferredColumns.length ||
        pinned.deferredColumns.some(
          (column) => !schema.columns.includes(column) || schema.primaryKey.includes(column)
        ))
    )
      invalid();
    if (pinned.restoreOverrides !== undefined) {
      const columns = Object.keys(pinned.restoreOverrides);
      if (
        !columns.length ||
        columns.some(
          (column) =>
            !schema.columns.includes(column) ||
            schema.primaryKey.includes(column) ||
            pinned.deferredColumns?.includes(column)
        )
      )
        invalid();
      sqliteSnapshotRowInsert(schema.table, columns, JSON.stringify(pinned.restoreOverrides));
    }
    if (pinned.restoreIdentityOverrides !== undefined) {
      const columns = Object.keys(pinned.restoreIdentityOverrides);
      const direct = 'parent' in schema ? undefined : schema;
      if (
        !direct ||
        direct.tenantIdentity !== 'tenantKey' ||
        columns.length !== 1 ||
        columns[0] !== direct.tenantColumn ||
        !direct.primaryKey.includes(direct.tenantColumn) ||
        pinned.tenantKey === undefined ||
        pinned.restoreTenantKey === undefined ||
        JSON.stringify(pinned.restoreIdentityOverrides[direct.tenantColumn]) !==
          JSON.stringify(['text', pinned.restoreTenantKey]) ||
        Object.hasOwn(pinned.restoreOverrides ?? {}, direct.tenantColumn)
      )
        invalid();
      assertEnvironmentTenantKey(pinned.restoreTenantKey);
      sqliteSnapshotRowInsert(
        schema.table,
        columns,
        JSON.stringify(pinned.restoreIdentityOverrides)
      );
    } else if (pinned.restoreTenantKey !== undefined) {
      const direct = 'parent' in schema ? undefined : schema;
      if (
        !direct ||
        direct.tenantIdentity !== 'tenantKey' ||
        pinned.restoreOverrides?.[direct.tenantColumn]?.[0] !== 'text' ||
        pinned.restoreOverrides[direct.tenantColumn]?.[1] !== pinned.restoreTenantKey
      )
        invalid();
      assertEnvironmentTenantKey(pinned.restoreTenantKey);
    }
    if (
      pinned.verificationIgnoredColumns !== undefined &&
      (!pinned.verificationIgnoredColumns.length ||
        new Set(pinned.verificationIgnoredColumns).size !==
          pinned.verificationIgnoredColumns.length ||
        pinned.verificationIgnoredColumns.some(
          (column) =>
            !schema.columns.includes(column) ||
            schema.primaryKey.includes(column) ||
            (!Object.hasOwn(pinned.restoreOverrides ?? {}, column) &&
              pinned.restoreTransformId === undefined &&
              !pinned.restorePreservedSeedColumns?.includes(column))
        ))
    )
      invalid();
    if (
      pinned.restorePreservedSeedColumns !== undefined &&
      (pinned.restoreReplacesInstalledSeedRows !== true ||
        !pinned.restorePreservedSeedColumns.length ||
        new Set(pinned.restorePreservedSeedColumns).size !==
          pinned.restorePreservedSeedColumns.length ||
        pinned.restorePreservedSeedColumns.some(
          (column) =>
            !schema.columns.includes(column) ||
            schema.primaryKey.includes(column) ||
            !pinned.verificationIgnoredColumns?.includes(column) ||
            Object.hasOwn(pinned.restoreOverrides ?? {}, column) ||
            pinned.deferredColumns?.includes(column)
        ))
    )
      invalid();
    if ('parent' in schema && !pinned.parentDataset) invalid();
    if (schema.rowPartition) {
      if (
        !pinned.partitions?.length ||
        new Set(pinned.partitions).size !== pinned.partitions.length ||
        pinned.partitions.some((value) => !schema.rowPartition?.values.includes(value))
      )
        invalid();
    } else if (pinned.partitions !== undefined) invalid();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let fragments: string[] = [],
      rowBytes = 0,
      nextOrdinal = 0,
      closed = false,
      failed = false;
    let datasetEra: 'legacy' | 'current' | undefined;
    // Merge similarly sized fragments: even one-byte frames use logarithmic fragment storage.
    function appendFragment(text: string) {
      if (!text) return;
      while (fragments.length && fragments[fragments.length - 1].length <= text.length)
        text = fragments.pop() + text;
      fragments.push(text);
    }
    return {
      async chunk(bytes, ordinal) {
        if (closed || failed || ordinal !== nextOrdinal || bytes.length > MAX_CHUNK_BYTES)
          invalid();
        const records: TenantPortableRecordIdentity[] = [];
        const references: TenantPortableDependency[] = [];
        try {
          let start = 0;
          for (let offset = 0; offset <= bytes.length; offset++) {
            if (offset !== bytes.length && bytes[offset] !== 10) continue;
            const part = bytes.subarray(start, offset);
            rowBytes += part.length;
            if (rowBytes > MAX_ROW_BYTES) invalid();
            const decoded = decoder.decode(part, { stream: true });
            appendFragment(decoded);
            start = offset + 1;
            if (offset === bytes.length) break;
            appendFragment(decoder.decode());
            // Rows from before a column-adding migration get that column's legacy value first.
            const sourceJson = fragments.join('');
            // Old or current schema is decided once per dataset: a mix, or a partial set of the
            // added columns, is not a legacy backup.
            const rowEra = legacySchemaEra(dataset.id, sourceJson);
            if (rowEra === 'partial' || (rowEra && datasetEra && rowEra !== datasetEra)) invalid();
            datasetEra ??= rowEra;
            const json = upgradeLegacySqliteRowJson(dataset.id, sourceJson);
            fragments = [];
            rowBytes = 0;
            // Validate every typed field against the installed column list before using values.
            const parsed: unknown = JSON.parse(json);
            const row = parsed as PortableSqliteRow;
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
              rowShape?.assert(row);
            sqliteSnapshotRowInsert(schema.table, schema.columns, json);
            if (schema.rowPartition) {
              const partition = row[schema.rowPartition.column];
              if (
                partition?.[0] !== 'text' ||
                partition[1] === null ||
                !pinned.partitions?.includes(partition[1])
              )
                invalid();
            }
            const identity: TenantPortableRecordIdentity = {
              module: dataset.module,
              collection: dataset.id,
              id: key(row, schema.primaryKey),
              tenantId: manifest.source.tenantId,
            };
            if ('parent' in schema) {
              const parent = pinned.parentDataset;
              if (!parent) invalid();
              references.push({
                from: identity,
                to: {
                  module: parent.module,
                  collection: parent.id,
                  id: key(row, schema.parent.childColumns),
                  tenantId: manifest.source.tenantId,
                  meaning: 'resource',
                  requirement: 'required',
                },
              });
            } else {
              const owner = row[schema.tenantColumn];
              const expected =
                schema.tenantIdentity === 'tenantKey' ? pinned.tenantKey : manifest.source.tenantId;
              if (!expected || owner?.[0] !== 'text' || owner[1] !== expected) invalid();
              if (schema.scopeTypeColumn) {
                const scope = row[schema.scopeTypeColumn];
                if (scope?.[0] !== 'text' || scope[1] !== 'tenant') invalid();
              }
            }
            const dependencies = await inspectRow(row, identity);
            if (!boundedDependencies(dependencies)) invalid();
            references.push(...dependencies);
            records.push(identity);
            if (identityAliases) {
              const aliases = identityAliases.aliases(row, identity);
              if (aliases.length > MAX_ITEMS) invalid();
              for (const alias of aliases) {
                if (
                  alias.module !== identity.module ||
                  alias.collection !== identity.collection ||
                  alias.tenantId !== identity.tenantId ||
                  typeof alias.id !== 'string' ||
                  !alias.id.length ||
                  alias.id.length > 4096
                )
                  invalid();
                records.push(alias);
              }
            }
            if (records.length > MAX_ITEMS || references.length > MAX_ITEMS) invalid();
          }
          nextOrdinal++;
          return { records, references };
        } catch (error) {
          failed = true;
          fragments = [];
          rowBytes = 0;
          if (error instanceof SqliteDatasetShapeRefusal) throw error;
          return invalid();
        }
      },
      async finish() {
        if (closed || failed || rowBytes !== 0) invalid();
        try {
          if (decoder.decode()) invalid();
        } catch {
          return invalid();
        }
        closed = true;
        fragments = [];
      },
      async dispose() {
        closed = true;
        fragments = [];
        rowBytes = 0;
      },
    };
  };
}
