import {
  IcebergRestCatalog,
  R2IcebergObjectStore,
  inspectLogArchiveColdTable,
  logArchiveColdFingerprint,
  type IcebergCatalogPort,
} from '@authrim/ar-lib-logging/iceberg';
import type { Env } from '../types/env';

/* Moved unchanged from ar-management so the log reader can open the cold table too. */

const COLD_VARS = [
  'AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID',
  'AUTHRIM_LOG_ARCHIVE_COLD_BUCKET',
  'AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI',
  'AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE',
  'AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE',
  'AUTHRIM_LOG_ARCHIVE_COLD_TABLE',
  'AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID',
  'AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT',
] as const;

/** True when any cold setting exists (even a partial one), so a half-wired deploy is not hidden. */
export function coldArchiveTouched(
  env: Pick<
    Env,
    (typeof COLD_VARS)[number] | 'LOG_ARCHIVE_COLD' | 'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN'
  >
): boolean {
  return (
    COLD_VARS.some((key) => env[key] !== undefined) ||
    Boolean(env.LOG_ARCHIVE_COLD) ||
    env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN !== undefined
  );
}

export interface ColdArchiveConfig {
  physicalFingerprint: string;
  bucket: string;
  catalogUri: string;
  warehouse: string;
  namespace: string;
  table: string;
  tableUuid: string;
}

/**
 * The cold archive is optional. No variable at all means "not configured" (undefined); a partial
 * or inconsistent set is an error, so a half-wired deploy fails loudly instead of doing nothing.
 */
export function resolveColdArchiveConfig(
  env: Pick<
    Env,
    (typeof COLD_VARS)[number] | 'LOG_ARCHIVE_COLD' | 'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN'
  >
): ColdArchiveConfig | undefined {
  const present = COLD_VARS.filter((key) => env[key] !== undefined && env[key] !== '');
  if (!coldArchiveTouched(env)) return undefined;
  if (present.length !== COLD_VARS.length)
    throw new Error('log_archive_cold_configuration_partial');
  if (!env.LOG_ARCHIVE_COLD) throw new Error('log_archive_cold_bucket_binding_missing');
  if (!env.LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN)
    throw new Error('log_archive_cold_catalog_credentials_unavailable');
  const accountId = env.AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID!;
  const bucket = env.AUTHRIM_LOG_ARCHIVE_COLD_BUCKET!;
  // The token is sent to this URI, so it must be exactly the account's Data Catalog for the bucket.
  if (!/^[a-f0-9]{32}$/u.test(accountId) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket))
    throw new Error('log_archive_cold_configuration_invalid');
  if (
    env.AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE !== `${accountId}_${bucket}` ||
    env.AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI !==
      `https://catalog.cloudflarestorage.com/${accountId}/${bucket}`
  )
    throw new Error('log_archive_cold_configuration_invalid');
  return {
    physicalFingerprint: env.AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT!,
    bucket: env.AUTHRIM_LOG_ARCHIVE_COLD_BUCKET!,
    catalogUri: env.AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI,
    warehouse: env.AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE,
    namespace: env.AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE!,
    table: env.AUTHRIM_LOG_ARCHIVE_COLD_TABLE!,
    tableUuid: env.AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID!,
  };
}

export function defaultCatalog(config: ColdArchiveConfig, token: string): IcebergRestCatalog {
  return new IcebergRestCatalog({
    uri: config.catalogUri,
    warehouse: config.warehouse,
    namespace: [config.namespace],
    table: config.table,
    bucketName: config.bucket,
    token,
    tableKind: 'cold',
  });
}

export async function assertPinned(
  config: ColdArchiveConfig,
  metadata: { 'table-uuid': string; location: string },
  location: string | undefined
): Promise<void> {
  if (metadata['table-uuid'] !== config.tableUuid)
    throw new Error('log_archive_cold_table_changed');
  if (!metadata.location.startsWith(`s3://${config.bucket}/`))
    throw new Error('log_archive_cold_location_changed');
  if (location !== undefined && metadata.location !== location)
    throw new Error('log_archive_cold_location_changed');
  if ((await logArchiveColdFingerprint(metadata)) !== config.physicalFingerprint)
    throw new Error('log_archive_cold_physical_fingerprint_changed');
}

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
