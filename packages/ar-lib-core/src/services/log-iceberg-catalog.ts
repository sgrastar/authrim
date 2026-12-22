import {
  IcebergRestCatalog,
  R2IcebergObjectStore,
  assertLogArchivePhysicalFingerprint,
  assertLogArchiveTableLocations,
  inspectLogArchiveTable,
  type IcebergCatalogPort,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import {
  assertLogIcebergRemoteConfig,
  type LogIcebergConfig,
  type LogIcebergRemoteConfig,
} from './log-iceberg-config';
import type { LogIcebergRuntimeEnv } from './log-iceberg-runtime';

export {
  createSqlObjectStoreIcebergCatalog,
  type SqlObjectStoreIcebergCatalogInput,
} from './log-iceberg-object-catalog';
export {
  createEmptyScheduledLogArchiveTableMetadata,
  inspectLogArchiveTable,
  logArchivePhysicalFingerprint,
} from '@authrim/ar-lib-logging/iceberg';
export interface LogIcebergCatalogEnv extends LogIcebergRuntimeEnv {
  LOG_ARCHIVE_CATALOG_READ_TOKEN?: string;
  LOG_ARCHIVE_CATALOG_WRITE_TOKEN?: string;
  LOG_ARCHIVE_R2_SQL_READ_TOKEN?: string;
  LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN?: string;
  /**
   * Optional injected catalog port factory (for object-store + SQL CAS catalogs without an
   * external Iceberg REST endpoint, such as S3 + PostgreSQL on AWS).
   */
  LOG_ARCHIVE_CATALOG_PORT?: (
    config: LogIcebergRemoteConfig,
    access: 'read' | 'write'
  ) => IcebergCatalogPort;
}

export const LOG_ICEBERG_CATALOG_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Secrets stay in the server; a fresh load is required for each source-delete boundary. */
export function createLogIcebergCatalog(
  env: LogIcebergCatalogEnv,
  config: LogIcebergConfig,
  access: 'read' | 'write' = 'read'
): IcebergCatalogPort {
  assertLogIcebergRemoteConfig(config);
  if (env.LOG_ARCHIVE_CATALOG_PORT) {
    return env.LOG_ARCHIVE_CATALOG_PORT(config, access);
  }
  const token =
    access === 'write' ? env.LOG_ARCHIVE_CATALOG_WRITE_TOKEN : env.LOG_ARCHIVE_CATALOG_READ_TOKEN;
  if (!token) throw new Error('log_iceberg_catalog_credentials_unavailable');
  return new IcebergRestCatalog({
    uri: config.catalogUri,
    warehouse: config.warehouse,
    namespace: [config.namespace],
    table: config.table,
    bucketName: config.bucket,
    token,
    // Pipeline tables gain a snapshot per provider commit, so table metadata outgrows the 2 MiB
    // default within weeks. Use the largest limit the catalog client accepts.
    maxResponseBytes: LOG_ICEBERG_CATALOG_MAX_RESPONSE_BYTES,
  });
}

export async function validateLogIcebergTable(
  config: LogIcebergConfig,
  table: IcebergLoadedTable
): Promise<void> {
  assertLogIcebergRemoteConfig(config);
  assertLogArchiveTableLocations(table, config.bucket);
  if (table.metadata['table-uuid'] !== config.tableUuid)
    throw new Error('log_iceberg_table_identity_changed');
  inspectLogArchiveTable(table.metadata, config.mode);
  await assertLogArchivePhysicalFingerprint(table.metadata, config.physicalFingerprint);
}

export function createLogIcebergObjectStore(
  env: LogIcebergCatalogEnv,
  table: IcebergLoadedTable
): R2IcebergObjectStore {
  if (!env.LOG_ARCHIVE) throw new Error('log_iceberg_bucket_unavailable');
  return new R2IcebergObjectStore(env.LOG_ARCHIVE, table.metadata.location);
}
