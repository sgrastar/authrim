import { createHash } from 'node:crypto';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
  assertLogArchiveTableLocations,
  inspectLogArchiveColdTable,
  logArchiveColdFingerprint,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import { z } from 'zod';
import {
  LogArchiveMaintenanceCredentialSchema,
  type LogArchiveConfig,
  type LogArchiveMaintenanceCredential,
} from './log-archive-config.js';
import {
  ensureOwnedCatalog,
  ensureLogArchiveCatalogCredential,
  LogArchiveApiError,
  type LogArchiveApi,
} from './log-archive.js';
import type {
  ProvisioningResourceCheckpoint,
  ProvisioningResourceIdentity,
} from './provisioning-intent.js';

/**
 * The cold archive lives in its OWN R2 bucket and Data Catalog, apart from the hot one. The hot
 * table keeps provider snapshot expiration disabled (its snapshots are pinned and retained by
 * Authrim's own lifecycle); the provider only lets a table enable expiration after its Catalog
 * does, so sharing a Catalog would put the hot table one missed setting away from losing data.
 * Isolation also keeps the query engine's bucket-wide read token away from hot data.
 */
export const LOG_ARCHIVE_COLD_CATALOG_BINDING = 'LOG_ARCHIVE_COLD_CATALOG';

/** Owned by Authrim: snapshot expiration deletes replaced files; compaction is Authrim's own job. */
export const LOG_ARCHIVE_COLD_MAINTENANCE_POLICY = Object.freeze({
  snapshotExpiration: Object.freeze({
    state: 'enabled' as const,
    // Pending-batch pins live 24 h; expire after that, never leaving fewer than 5 snapshots.
    maxSnapshotAge: '2d' as const,
    minSnapshotsToKeep: 5 as const,
  }),
  providerCompaction: 'disabled' as const,
});
export const LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST = createHash('sha256')
  .update(
    JSON.stringify({
      owner: 'authrim',
      version: 1,
      kind: 'cold',
      ...LOG_ARCHIVE_COLD_MAINTENANCE_POLICY,
    })
  )
  .digest('hex');

/** Ownership digest stored on the cold table: any change of its physical shape changes it. */
export const LOG_ARCHIVE_COLD_SCHEMA_DIGEST = createHash('sha256')
  .update(
    JSON.stringify([
      LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
      LOG_ARCHIVE_COLD_PARTITION_SPEC,
      LOG_ARCHIVE_COLD_WRITE_ORDER,
    ])
  )
  .digest('hex');

export interface LogArchiveColdPlace {
  bucketName: string;
  namespace: string;
  tableName: string;
}

export type LogArchiveColdLock = z.infer<typeof LogArchiveColdLockSchema>;

const COLD_BUCKET_SUFFIX = '-log-archive-cold';
const coldIdentifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/u);

/**
 * The cold place is derived from the hot config, never chosen independently: same environment and
 * generation, a different bucket. The hot lock requires `-log-archive`, so the names cannot collide.
 */
export function deriveLogArchiveColdPlace(archive: LogArchiveConfig): LogArchiveColdPlace {
  const environment = archive.bucketName.endsWith('-log-archive')
    ? archive.bucketName.slice(0, -'-log-archive'.length)
    : undefined;
  if (!environment) throw new Error('log_archive_bucket_identity_invalid');
  return {
    bucketName: `${environment}${COLD_BUCKET_SUFFIX}`,
    namespace: archive.namespace,
    tableName: `cold_v${archive.schemaVersion}_${archive.storageGeneration.replaceAll('-', '')}`,
  };
}

export const LogArchiveColdLockSchema = z
  .object({
    storageGeneration: z.guid(),
    accountId: z.string().regex(/^[a-f0-9]{32}$/u),
    bucketName: z
      .string()
      .min(3)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/u),
    namespace: coldIdentifier,
    tableName: coldIdentifier,
    catalogUri: z.url(),
    warehouse: z.string().min(1),
    catalog: z.object({ id: z.string().min(1), name: z.string().min(1) }).strict(),
    maintenance: z
      .object({
        policyDigest: z.literal(LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST),
        snapshotExpiration: z
          .object({
            state: z.literal('enabled'),
            maxSnapshotAge: z.literal(
              LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.maxSnapshotAge
            ),
            minSnapshotsToKeep: z.literal(
              LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.minSnapshotsToKeep
            ),
          })
          .strict(),
        providerCompaction: z.literal('disabled'),
        credential: LogArchiveMaintenanceCredentialSchema,
      })
      .strict(),
    activation: z
      .object({
        basis: z.literal('new_owned_empty_table'),
        tableUuid: z.guid(),
        schemaId: z.number().int().nonnegative(),
        specId: z.number().int().nonnegative(),
        physicalFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
        metadataLocation: z.string().min(1),
        checkedAt: z.iso.datetime(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.catalogUri !==
        `https://catalog.cloudflarestorage.com/${value.accountId}/${value.bucketName}` ||
      value.warehouse !== `${value.accountId}_${value.bucketName}` ||
      value.catalog.name !== value.warehouse
    )
      context.addIssue({ code: 'custom', message: 'log_archive_cold_catalog_identity_mismatch' });
    if (!value.bucketName.endsWith(COLD_BUCKET_SUFFIX))
      context.addIssue({ code: 'custom', message: 'log_archive_cold_bucket_identity_invalid' });
  });

/** A copied or stale cold lock must not redirect credentials or the compactor to another place. */
export function assertLogArchiveColdLockMatches(
  archive: LogArchiveConfig,
  lock: unknown,
  expectedAccountId?: string
): asserts lock is z.infer<typeof LogArchiveColdLockSchema> {
  const parsed = LogArchiveColdLockSchema.safeParse(lock);
  const place = deriveLogArchiveColdPlace(archive);
  if (
    !parsed.success ||
    parsed.data.storageGeneration !== archive.storageGeneration ||
    parsed.data.bucketName !== place.bucketName ||
    parsed.data.namespace !== place.namespace ||
    parsed.data.tableName !== place.tableName ||
    (expectedAccountId && parsed.data.accountId !== expectedAccountId)
  )
    throw new Error('log_archive_cold_resource_configuration_mismatch');
}

/** Runtime identity of the cold table; the Worker checks these before it writes or compacts. */
export function logArchiveColdRuntimeVars(
  archive: LogArchiveConfig,
  lock: unknown,
  expectedAccountId: string
): Record<string, string> {
  // The account is the hot lock's, so a cold lock from another account cannot redirect the worker.
  assertLogArchiveColdLockMatches(archive, lock, expectedAccountId);
  return {
    AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: lock.accountId,
    AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: lock.bucketName,
    AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: lock.catalogUri,
    AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: lock.warehouse,
    AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE: lock.namespace,
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE: lock.tableName,
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: lock.activation.tableUuid,
    AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: lock.activation.physicalFingerprint,
  };
}

/** Pure plan: the resource identities, with no request, credential or billing change. */
export function planLogArchiveCold(place: LogArchiveColdPlace): {
  resources: ProvisioningResourceIdentity[];
} {
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(place.namespace))
    throw new Error('log_archive_cold_namespace_invalid');
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(place.tableName))
    throw new Error('log_archive_cold_table_invalid');
  return {
    resources: [
      { kind: 'r2', binding: 'LOG_ARCHIVE_COLD', name: place.bucketName },
      { kind: 'catalog', binding: LOG_ARCHIVE_COLD_CATALOG_BINDING, name: place.bucketName },
    ],
  };
}

export interface LogArchiveColdProvisionOptions {
  place: LogArchiveColdPlace;
  storageGeneration: string;
  /** The hot archive's bucket. The cold archive must never share it (see the module comment). */
  hotBucketName: string;
  api: LogArchiveApi;
  /** Registered as the cold Catalog's maintenance credential (Catalog Write + Storage Write). */
  catalogWriteToken: string;
  maintenanceCredential?: LogArchiveMaintenanceCredential;
  checkpoints: Readonly<Record<string, ProvisioningResourceCheckpoint>>;
  checkpoint: (resource: ProvisioningResourceCheckpoint) => Promise<void>;
  /** The cold bucket's creation_date; catalog entries older than it belong to an earlier bucket. */
  bucketCreationDate?: string;
  /** R2 ownership must be verified with the existing marker + creation_date implementation. */
  assertBucketOwned: () => Promise<void>;
  /** Creates the table through the same Iceberg schema and client as runtime. */
  /** Returns the table Setup created or adopted; its identity is re-checked before maintenance. */
  prepareColdTable: (catalog: {
    catalogUri: string;
    warehouse: string;
  }) => Promise<IcebergLoadedTable>;
  loadColdTable: () => Promise<IcebergLoadedTable>;
  onProgress?: (message: string) => void;
  readinessTimeoutMs?: number;
  waitForReadiness?: (milliseconds: number) => Promise<void>;
}

type Config = Record<string, unknown>;
const record = (value: unknown): Config =>
  value !== null && typeof value === 'object' ? (value as Config) : {};
/** Table-level answers wrap the policy in `maintenance_config`; accept a bare policy as well. */
const policyOf = (answer: unknown): Config => {
  const wrapped = record(record(answer).maintenance_config);
  return Object.keys(wrapped).length > 0 ? wrapped : record(answer);
};

function expirationMatches(value: unknown): boolean {
  const policy = LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration;
  const actual = record(value);
  return (
    actual.state === policy.state &&
    actual.max_snapshot_age === policy.maxSnapshotAge &&
    Number(actual.min_snapshots_to_keep) === policy.minSnapshotsToKeep
  );
}

const expirationBody = () => ({
  state: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.state,
  max_snapshot_age: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.maxSnapshotAge,
  min_snapshots_to_keep: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.minSnapshotsToKeep,
});

/**
 * Catalog level first: the provider refuses a table's expiration policy until its Catalog has one.
 * The cold Catalog holds only the cold table, so this cannot reach hot data.
 */
async function configureCatalogMaintenance(options: LogArchiveColdProvisionOptions): Promise<void> {
  const path = `basin-catalog/${encodeURIComponent(options.place.bucketName)}/maintenance-configs`;
  const before = policyOf(await options.api.request<Config>(path));
  if (!expirationMatches(before.snapshot_expiration))
    await options.api.request(path, 'POST', { snapshot_expiration: expirationBody() });
  const after = policyOf(await options.api.request<Config>(path));
  if (!expirationMatches(after.snapshot_expiration))
    throw new Error('log_archive_cold_catalog_snapshot_expiration_not_enabled');
}

async function configureTableMaintenance(
  options: LogArchiveColdProvisionOptions,
  recheck: () => Promise<void>
): Promise<void> {
  const { bucketName, namespace, tableName } = options.place;
  const path = `basin-catalog/${encodeURIComponent(bucketName)}/namespaces/${encodeURIComponent(namespace)}/tables/${encodeURIComponent(tableName)}/maintenance-configs`;
  const deadline = Date.now() + (options.readinessTimeoutMs ?? 5 * 60_000);
  let before: Config;
  while (true) {
    try {
      before = policyOf(await options.api.request<Config>(path));
      break;
    } catch (error) {
      if (!(error instanceof LogArchiveApiError) || error.status !== 404) throw error;
      if (Date.now() >= deadline)
        throw new Error('log_archive_cold_table_initialization_pending_retry_setup');
      options.onProgress?.('Waiting for the cold Iceberg table to initialize...');
      await (
        options.waitForReadiness ??
        ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
      )(Math.min(2500, deadline - Date.now()));
    }
  }
  // The wait above can be long: prove it is still our table right before the policy is written.
  await recheck();
  const compaction = record(before.compaction);
  if (!expirationMatches(before.snapshot_expiration) || compaction.state !== 'disabled')
    await options.api.request(path, 'POST', {
      compaction: { state: 'disabled' },
      snapshot_expiration: expirationBody(),
    });
  const after = policyOf(await options.api.request<Config>(path));
  if (!expirationMatches(after.snapshot_expiration))
    throw new Error('log_archive_cold_snapshot_expiration_not_enabled');
  if (record(after.compaction).state !== 'disabled')
    throw new Error('log_archive_cold_provider_compaction_not_disabled');
}

async function probeOwnedEmptyColdTable(
  options: LogArchiveColdProvisionOptions,
  prepared: IcebergLoadedTable
): Promise<LogArchiveColdLock['activation']> {
  const loaded = await options.loadColdTable();
  const metadata = inspectLogArchiveColdTable(loaded.metadata);
  // The baseline is what Setup itself created or adopted, not whatever the first re-read shows.
  const baseline = inspectLogArchiveColdTable(prepared.metadata);
  if (
    (await logArchiveColdFingerprint(metadata)) !== (await logArchiveColdFingerprint(baseline)) ||
    metadata['current-schema-id'] !== baseline['current-schema-id'] ||
    metadata['default-spec-id'] !== baseline['default-spec-id']
  )
    throw new Error('log_archive_cold_table_changed_during_setup');
  // The table we are about to put expiration on must be the one Setup just created or adopted.
  const properties = loaded.metadata.properties;
  if (
    loaded.metadata['table-uuid'] !== prepared.metadata['table-uuid'] ||
    properties?.['authrim.storage-generation'] !== options.storageGeneration ||
    properties?.['authrim.schema-digest'] !== LOG_ARCHIVE_COLD_SCHEMA_DIGEST
  )
    throw new Error('log_archive_cold_table_changed_during_setup');
  assertLogArchiveTableLocations(loaded, options.place.bucketName);
  const current = metadata['current-snapshot-id'];
  if (
    (current !== undefined && current !== null && String(current) !== '-1') ||
    (metadata.snapshots?.length ?? 0) !== 0
  )
    throw new Error('log_archive_cold_initial_table_not_empty');
  if (!loaded.metadataLocation) throw new Error('log_archive_metadata_location_missing');
  return {
    basis: 'new_owned_empty_table',
    tableUuid: metadata['table-uuid'],
    schemaId: metadata['current-schema-id'],
    specId: metadata['default-spec-id'],
    physicalFingerprint: await logArchiveColdFingerprint(metadata),
    metadataLocation: loaded.metadataLocation,
    checkedAt: new Date().toISOString(),
  };
}

/** Provisions the cold Catalog, table and maintenance policy, and proves the table is ours and empty. */
export async function provisionLogArchiveCold(
  options: LogArchiveColdProvisionOptions
): Promise<LogArchiveColdLock> {
  const plan = planLogArchiveCold(options.place);
  // Before any request: sharing the bucket would let the stale-catalog cleanup below treat the
  // hot archive's empty catalog as a leftover, and would put hot data under cold's expiration.
  if (options.place.bucketName === options.hotBucketName)
    throw new Error('log_archive_cold_bucket_must_differ_from_hot');
  await options.assertBucketOwned();
  const identity = plan.resources.find((resource) => resource.kind === 'catalog')!;
  const { catalog, warehouse, catalogUri } = await ensureOwnedCatalog(
    {
      api: options.api,
      checkpoints: options.checkpoints,
      checkpoint: options.checkpoint,
      bucketCreationDate: options.bucketCreationDate,
      onProgress: options.onProgress,
      archive: { bucketName: options.place.bucketName },
    },
    identity
  );
  const prepared = await options.prepareColdTable({ catalogUri, warehouse });
  // Prove the table is ours, of the cold shape and empty BEFORE changing any maintenance policy:
  // a refused table must not be left with snapshot expiration enabled.
  const activation = await probeOwnedEmptyColdTable(options, prepared);
  const credential = await ensureLogArchiveCatalogCredential({
    api: options.api,
    bucketName: options.place.bucketName,
    catalogWriteToken: options.catalogWriteToken,
    recorded: options.maintenanceCredential,
    onProgress: options.onProgress,
  });
  await configureCatalogMaintenance(options);
  // The readiness wait below can take minutes; the table could be replaced meanwhile. Re-prove the
  // same table is still the one we created right before its policy is set, and again after.
  const sameTable = async () => {
    const again = await probeOwnedEmptyColdTable(options, prepared);
    // A new schema under the same UUID would leave the recorded fingerprint wrong for the runtime.
    if (
      again.tableUuid !== activation.tableUuid ||
      again.physicalFingerprint !== activation.physicalFingerprint ||
      again.schemaId !== activation.schemaId ||
      again.specId !== activation.specId
    )
      throw new Error('log_archive_cold_table_changed_during_setup');
  };
  await sameTable();
  await configureTableMaintenance(options, sameTable);
  await sameTable();
  return {
    ...options.place,
    storageGeneration: options.storageGeneration,
    accountId: options.api.accountId,
    catalogUri,
    warehouse,
    catalog: { id: catalog.id, name: catalog.name },
    maintenance: {
      policyDigest: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST,
      snapshotExpiration: {
        state: 'enabled',
        maxSnapshotAge: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.maxSnapshotAge,
        minSnapshotsToKeep:
          LOG_ARCHIVE_COLD_MAINTENANCE_POLICY.snapshotExpiration.minSnapshotsToKeep,
      },
      providerCompaction: 'disabled',
      credential,
    },
    activation,
  };
}

/** Opted-in environments are complete only with a cold lock that matches the config's derived place. */
export function hasCompleteLogArchiveColdState(input: {
  logging: { archive: LogArchiveConfig; cold?: { enabled: true } } | undefined;
  lock: { logArchiveCold?: unknown; accountId?: string };
  checkpoints?: Readonly<Record<string, ProvisioningResourceCheckpoint>>;
}): boolean {
  if (!input.logging?.cold?.enabled) return input.lock.logArchiveCold === undefined;
  try {
    assertLogArchiveColdLockMatches(
      input.logging.archive,
      input.lock.logArchiveCold,
      input.lock.accountId
    );
    if (!input.checkpoints) return true;
    const locked = input.lock.logArchiveCold as LogArchiveColdLock;
    const checkpoint = input.checkpoints[`catalog:${LOG_ARCHIVE_COLD_CATALOG_BINDING}`];
    return (
      checkpoint?.state === 'created' &&
      checkpoint.name === locked.bucketName &&
      checkpoint.id === locked.catalog.id
    );
  } catch {
    return false;
  }
}

/** Hot plan plus the cold resources when the config opts in; no token is read. */
export function withLogArchiveColdPlan<T extends { resources: ProvisioningResourceIdentity[] }>(
  plan: T,
  logging: { archive: LogArchiveConfig; cold?: { enabled: true } }
): T {
  if (!logging.cold?.enabled) return plan;
  return {
    ...plan,
    resources: [
      ...plan.resources,
      ...planLogArchiveCold(deriveLogArchiveColdPlace(logging.archive)).resources,
    ],
  };
}
