import {
  LOG_ARCHIVE_IMPLEMENTED_MODES,
  LOG_ARCHIVE_SCHEMA_VERSION,
  type LogArchiveMode,
} from '@authrim/ar-lib-logging/iceberg/capabilities';

/** Non-secret settings for the two new storage modes. */
export interface LogIcebergSettingsEnv {
  AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY?: string;
  /**
   * 'enabled': a deployment keeps its encrypted log/audit records in the Admin database only, with
   * no remote archive (no export, no Catalog, no DB-age retention). Records are still deleted in the
   * database when they expire, on tenant purge and on subject erasure (log-iceberg-hot-only-deletion).
   * Scheduled mode only; every remote,
   * Catalog, export and DB-retention key is refused alongside it. Deployment composition (env), not KV.
   */
  AUTHRIM_LOG_ARCHIVE_HOT_ONLY?: string;
  /**
   * 'enabled': serving writers stage only `log_iceberg_records` rows and defer `admin_jobs`
   * retention-scope registration to the scheduled maintenance task (used when the serving role has
   * least-privilege grants without `admin_jobs` INSERT).
   */
  AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE?: string;
  /** Pipeline read window margin in ms (60000..604800000) or 'off'; see log-iceberg-read.ts. */
  AUTHRIM_LOG_ARCHIVE_READ_WINDOW_MARGIN_MS?: string;
  /** 'off' reads every listing page by its whole window instead of newest first. */
  AUTHRIM_LOG_ARCHIVE_NEWEST_FIRST?: string;
  /** 'off' ignores equality filters pushed to the archive reader (every row is decoded). */
  AUTHRIM_LOG_ARCHIVE_ROW_FILTERS?: string;
  /** 'off' stops caching per-file summaries for newest-first cursor pages. */
  AUTHRIM_LOG_ARCHIVE_FILE_SUMMARIES?: string;
  /** 'off' stops skipping files whose dictionary pages prove no row matches an equality filter. */
  AUTHRIM_LOG_ARCHIVE_DICTIONARY_SKIP?: string;
  ISSUER_URL?: string;
  AUTHRIM_LOG_ARCHIVE_MODE?: string;
  AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION?: string;
  AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION?: string;
  AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT?: string;
  AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID?: string;
  AUTHRIM_LOG_ARCHIVE_BUCKET?: string;
  AUTHRIM_LOG_ARCHIVE_CATALOG_URI?: string;
  AUTHRIM_LOG_ARCHIVE_WAREHOUSE?: string;
  AUTHRIM_LOG_ARCHIVE_NAMESPACE?: string;
  AUTHRIM_LOG_ARCHIVE_TABLE?: string;
  AUTHRIM_LOG_ARCHIVE_TABLE_UUID?: string;
  AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT?: string;
  AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS?: string;
  AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES?: string;
}

interface LogIcebergCommonConfig {
  mode: LogArchiveMode;
  generation: string;
  schemaVersion: number;
  activatedAt: number;
  dbRetentionDays: number | null;
  exportIntervalMinutes: number | null;
}
export interface LogIcebergRemoteConfig extends LogIcebergCommonConfig {
  localStagingOnly?: false;
  hotOnly?: false;
  accountId: string;
  bucket: string;
  catalogUri: string;
  warehouse: string;
  namespace: string;
  table: string;
  tableUuid: string;
  physicalFingerprint: string;
}
/**
 * No remote archive: the encrypted rows stay in the Admin database. Either a developer machine
 * (`AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY`, localhost issuer only) or a deployment that opted into
 * `AUTHRIM_LOG_ARCHIVE_HOT_ONLY` (`hotOnly: true`, no export interval, no DB retention).
 */
export interface LogIcebergLocalConfig extends LogIcebergCommonConfig {
  localStagingOnly: true;
  hotOnly?: true;
  mode: 'scheduled';
  accountId: null;
  bucket: null;
  catalogUri: null;
  warehouse: null;
  namespace: null;
  table: null;
  tableUuid: null;
  physicalFingerprint: null;
}
export type LogIcebergConfig = LogIcebergRemoteConfig | LogIcebergLocalConfig;

export function assertLogIcebergRemoteConfig(
  config: LogIcebergConfig
): asserts config is LogIcebergRemoteConfig {
  if (config.hotOnly) throw new Error('log_iceberg_hot_only_archive_not_provided');
  if (config.localStagingOnly) throw new Error('log_iceberg_local_cold_archive_not_connected');
}

function invalid(): never {
  throw new Error('log_iceberg_configuration_invalid');
}

function integer(value: string | undefined, minimum: number, maximum: number): number {
  if (!value || !/^(0|[1-9][0-9]*)$/.test(value)) invalid();
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) invalid();
  return number;
}

/** Parsing is separate from activation so Setup can validate an unfinished resource plan. */
export function resolveLogIcebergConfig(env: LogIcebergSettingsEnv): LogIcebergConfig {
  const mode = env.AUTHRIM_LOG_ARCHIVE_MODE;
  if (mode === undefined) throw new Error('log_iceberg_configuration_required');
  if (mode !== 'pipeline' && mode !== 'scheduled') invalid();
  const generation = env.AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION;
  if (!generation || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/.test(generation)) invalid();
  const schemaVersion = integer(env.AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION, 1, 1_000);
  if (schemaVersion !== LOG_ARCHIVE_SCHEMA_VERSION) invalid();
  const activatedText = env.AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT;
  const activatedAt = Date.parse(activatedText ?? '');
  if (
    !Number.isSafeInteger(activatedAt) ||
    activatedAt < 0 ||
    new Date(activatedAt).toISOString() !== activatedText
  )
    invalid();
  const remote = [
    env.AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID,
    env.AUTHRIM_LOG_ARCHIVE_BUCKET,
    env.AUTHRIM_LOG_ARCHIVE_CATALOG_URI,
    env.AUTHRIM_LOG_ARCHIVE_WAREHOUSE,
    env.AUTHRIM_LOG_ARCHIVE_NAMESPACE,
    env.AUTHRIM_LOG_ARCHIVE_TABLE,
    env.AUTHRIM_LOG_ARCHIVE_TABLE_UUID,
    env.AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT,
  ];
  if (env.AUTHRIM_LOG_ARCHIVE_HOT_ONLY !== undefined) {
    // Fail closed on any mixture: a remote, Catalog, export or retention key means the operator
    // expects an archive (or its GC) that this mode never runs.
    if (
      env.AUTHRIM_LOG_ARCHIVE_HOT_ONLY !== 'enabled' ||
      mode !== 'scheduled' ||
      env.AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY !== undefined ||
      env.AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS !== undefined ||
      env.AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES !== undefined ||
      remote.some((value) => value !== undefined)
    )
      invalid();
    return {
      mode,
      localStagingOnly: true,
      hotOnly: true,
      generation,
      schemaVersion,
      activatedAt,
      dbRetentionDays: null,
      exportIntervalMinutes: null,
      accountId: null,
      bucket: null,
      catalogUri: null,
      warehouse: null,
      namespace: null,
      table: null,
      tableUuid: null,
      physicalFingerprint: null,
    };
  }
  const dbRetentionDays =
    mode === 'scheduled' ? integer(env.AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS, 1, 3650) : null;
  const exportIntervalMinutes =
    mode === 'scheduled' ? integer(env.AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES, 1, 1440) : null;
  if (
    mode === 'pipeline' &&
    (env.AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS !== undefined ||
      env.AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES !== undefined)
  )
    invalid();
  if (env.AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY !== undefined) {
    if (env.AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY !== 'true' || mode !== 'scheduled') invalid();
    let issuer: URL;
    try {
      issuer = new URL(env.ISSUER_URL ?? '');
    } catch {
      return invalid();
    }
    if (
      issuer.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)
    )
      invalid();
    if (remote.some((value) => value !== undefined)) invalid();
    return {
      mode,
      localStagingOnly: true,
      generation,
      schemaVersion,
      activatedAt,
      dbRetentionDays,
      exportIntervalMinutes,
      accountId: null,
      bucket: null,
      catalogUri: null,
      warehouse: null,
      namespace: null,
      table: null,
      tableUuid: null,
      physicalFingerprint: null,
    };
  }
  const accountId = env.AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID;
  const bucket = env.AUTHRIM_LOG_ARCHIVE_BUCKET;
  const isCloudflareAccount = Boolean(accountId && /^[a-f0-9]{32}$/.test(accountId));
  const isAwsAccount = Boolean(accountId && /^\d{12}$/.test(accountId));
  if (!accountId || (!isCloudflareAccount && !isAwsAccount)) invalid();
  if (!bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) invalid();
  const warehouse = env.AUTHRIM_LOG_ARCHIVE_WAREHOUSE;
  if (!warehouse || warehouse !== `${accountId}_${bucket}`) invalid();
  const catalogUri = env.AUTHRIM_LOG_ARCHIVE_CATALOG_URI;
  const expectedCatalogUri = isAwsAccount
    ? `https://authrim-iceberg-catalog.aws.internal/${accountId}/${bucket}`
    : `https://catalog.cloudflarestorage.com/${accountId}/${bucket}`;
  if (catalogUri !== expectedCatalogUri) invalid();
  const namespace = env.AUTHRIM_LOG_ARCHIVE_NAMESPACE;
  const table = env.AUTHRIM_LOG_ARCHIVE_TABLE;
  if (!namespace || !table || ![namespace, table].every((v) => /^[a-z][a-z0-9_]{0,62}$/.test(v)))
    invalid();
  const tableUuid = env.AUTHRIM_LOG_ARCHIVE_TABLE_UUID;
  const physicalFingerprint = env.AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT;
  if (
    !tableUuid ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(tableUuid)
  )
    invalid();
  if (!physicalFingerprint || !/^[a-f0-9]{64}$/.test(physicalFingerprint)) invalid();
  return {
    mode,
    generation,
    schemaVersion,
    activatedAt,
    accountId,
    bucket,
    catalogUri,
    warehouse,
    namespace,
    table,
    tableUuid,
    physicalFingerprint,
    dbRetentionDays,
    exportIntervalMinutes,
  };
}

export function assertLogIcebergActivated(config: LogIcebergConfig): void {
  if (!LOG_ARCHIVE_IMPLEMENTED_MODES.includes(config.mode))
    throw new Error('log_iceberg_mode_not_implemented');
}
