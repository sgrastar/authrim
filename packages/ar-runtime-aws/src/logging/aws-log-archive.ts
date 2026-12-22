import { createHash } from 'node:crypto';
import type { R2Bucket } from '@cloudflare/workers-types';
import {
  ensureDatabaseAdapter,
  toCanonicalAccountId,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import type { RuntimeDataPorts } from '@authrim/ar-lib-core/types/runtime-data-ports';
import { SYSTEM_EVENTS_DATASET } from '@authrim/ar-lib-core/services/audit/audit-service';
import { getCachedAnonymizedUserId } from '@authrim/ar-lib-core/services/audit/anonymized-user-id-cache';
import { DEFAULT_PII_CONFIG, type EventSeverity } from '@authrim/ar-lib-core/services/audit/types';
import {
  sanitizeErrorMessage,
  sanitizeEventDetails,
} from '@authrim/ar-lib-core/services/audit/utils';
import {
  createEmptyScheduledLogArchiveTableMetadata,
  createSqlObjectStoreIcebergCatalog,
  inspectLogArchiveTable,
} from '@authrim/ar-lib-core/services/log-iceberg-catalog';
import {
  resolveLogIcebergConfig,
  type LogIcebergRemoteConfig,
} from '@authrim/ar-lib-core/services/log-iceberg-config';
import { prepareLogIcebergRowWrite } from '@authrim/ar-lib-core/services/log-iceberg-emitter';
import { logIcebergDbNow } from '@authrim/ar-lib-core/services/log-iceberg-lease';
import { logIcebergCanonicalJson } from '@authrim/ar-lib-core/services/log-iceberg-record';
import { prepareLogIcebergRetentionScope } from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
import {
  createLogIcebergWritePort,
  type LogIcebergRuntimeEnv,
} from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import { withTenantBackupBackgroundMutation } from '@authrim/ar-lib-core/services/tenant-portability/covered-mutation';
import {
  mapLegacyAuditCategory,
  mapLegacyAuditErrorCode,
  mapLegacyAuditResult,
  mapLegacySeverity,
  resolveAuditEventRetentionUntilFromEnv,
} from '@authrim/ar-lib-core/utils/audit-log';
import {
  mirrorableResourceId,
  resolveAnonymizedUserIdFromEnv,
  resolveAuditClientId,
  resolveAuditSubjectUserId,
  sessionDigest,
} from '@authrim/ar-lib-core/utils/audit-log-subject';
import { AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS } from '../admin/admin-database';
import { awsAdminAuditLogStoreEnv, type AwsAdminAuditLogStore } from '../admin/admin-audit-store';
import {
  awsAuditDrainReceiptKey,
  computeAwsAuditStagingInputDigest,
} from '../storage/postgres-audit';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';
import { createS3LogArchiveBucket, type AwsS3LogArchiveClient } from './s3-log-archive-bucket';

export const AWS_LOG_ARCHIVE_NAMESPACE = 'authrim_logs';
export const AWS_LOG_ARCHIVE_TABLE = 'log_events';
export const AWS_LOG_ARCHIVE_DEFAULT_DB_RETENTION_DAYS = '7';
export const AWS_LOG_ARCHIVE_DEFAULT_EXPORT_INTERVAL_MINUTES = '1';
const AUDIT_DRAIN_PAGE_SIZE = 50;
const DEFAULT_SCOPE_REGISTRATION_MAX_SCOPES = 64;
const IN_FLIGHT_AUDIT_DRAIN_RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const POST_DRAIN_AUDIT_RESEND_GRACE_MS = 24 * 60 * 60 * 1000;
const SYSTEM_EVENT_SOURCE_PATTERN = /^authrim\/[a-z][a-z0-9_]{0,63}$/u;

interface AwsAuditDrainReceipt {
  inputDigest: string;
  anonymizedUserId: string | null;
  retentionUntil?: number;
}

function parseAwsAuditDrainReceipt(raw: unknown): AwsAuditDrainReceipt | null {
  const obj =
    typeof raw === 'string'
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return null;
          }
        })()
      : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.inputDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(rec.inputDigest)) {
    return null;
  }
  const anonymizedUserId =
    typeof rec.anonymizedUserId === 'string' && rec.anonymizedUserId.length > 0
      ? rec.anonymizedUserId
      : rec.anonymizedUserId === null
        ? null
        : undefined;
  if (anonymizedUserId === undefined) return null;
  if (rec.retentionUntil !== undefined) {
    if (
      typeof rec.retentionUntil !== 'number' ||
      !Number.isSafeInteger(rec.retentionUntil) ||
      rec.retentionUntil < 0
    ) {
      return null;
    }
    return {
      inputDigest: rec.inputDigest,
      anonymizedUserId,
      retentionUntil: rec.retentionUntil,
    };
  }
  return { inputDigest: rec.inputDigest, anonymizedUserId };
}

export interface AwsLogArchiveConfig {
  /** 12-digit AWS account ID owning the log archive bucket. */
  accountId: string;
  /** S3 bucket name (`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`). */
  bucket: string;
  /** AWS Region (`ap-northeast-1`, etc.). */
  region: string;
  /** Optional custom S3 client seam for tests. */
  s3Client?: AwsS3LogArchiveClient;
}

/**
 * Deterministic UUIDv4 derived from `(accountId, bucket, storageGeneration)` so the serving Lambda
 * and `AdminTaskFunction` agree on `tableUuid` without extra Secrets Manager fields.
 */
export function deriveAwsLogArchiveTableUuid(input: {
  accountId: string;
  bucket: string;
  storageGeneration: string;
}): string {
  const bytes = Uint8Array.from(
    createHash('sha256')
      .update(
        `authrim-aws-iceberg-table:v1:${input.accountId}:${input.bucket}:${input.storageGeneration}`
      )
      .digest()
      .subarray(0, 16)
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic physical schema fingerprint matching `logArchivePhysicalFingerprint` for the v0
 * scheduled Iceberg log archive table schema.
 */
export const AWS_SCHEDULED_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: string = (() => {
  const sample = createEmptyScheduledLogArchiveTableMetadata({
    tableUuid: '00000000-0000-4000-8000-000000000000',
    location: 's3://authrim-sample-logs/authrim_logs/log_events',
    storageGeneration: 'sample-generation',
    lastUpdatedMs: 0,
  });
  const profile = inspectLogArchiveTable(sample);
  const metadata = profile.metadata;
  const normalized = {
    mode: profile.mode,
    formatVersion: metadata['format-version'],
    schemaId: metadata['current-schema-id'],
    schemas: [...metadata.schemas]
      .sort((a, b) => a['schema-id'] - b['schema-id'])
      .map((schema) => ({
        id: schema['schema-id'],
        identifierIds: [...(schema['identifier-field-ids'] ?? [])].sort((a, b) => a - b),
        fields: schema.fields.map(({ id, name, type, required }) => ({ id, name, type, required })),
      })),
    defaultSpecId: metadata['default-spec-id'],
    specs: [...metadata['partition-specs']]
      .sort((a, b) => a['spec-id'] - b['spec-id'])
      .map((spec) => ({
        id: spec['spec-id'],
        fields: spec.fields.map((field) => ({
          id: field['field-id'],
          sourceId: field['source-id'],
          name: field.name,
          transform: field.transform,
        })),
      })),
    defaultSortOrderId: metadata['default-sort-order-id'],
    sortOrders: [...metadata['sort-orders']]
      .sort((a, b) => a['order-id'] - b['order-id'])
      .map((order) => ({
        id: order['order-id'],
        fields: order.fields.map((field) => ({
          sourceId: field['source-id'],
          transform: field.transform,
          direction: field.direction,
          nullOrder: field['null-order'],
        })),
      })),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
})();

/**
 * Parses `AUTHRIM_AWS_LOG_ARCHIVE_BUCKET` from Lambda environment variables; returns `undefined`
 * when absent so pre-S8 stacks remain hot-only with zero changes.
 */
export function parseAwsLogArchiveConfigFromEnv(
  environment: Readonly<Record<string, string | undefined>>,
  location: { accountId: string; region: string }
): AwsLogArchiveConfig | undefined {
  const rawBucket = environment.AUTHRIM_AWS_LOG_ARCHIVE_BUCKET;
  if (rawBucket === undefined || rawBucket === '') return undefined;
  if (
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(rawBucket) ||
    !/^\d{12}$/u.test(location.accountId) ||
    !/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(location.region)
  ) {
    throw new Error('aws_log_archive_config_invalid');
  }
  return {
    accountId: location.accountId,
    bucket: rawBucket,
    region: location.region,
  };
}

/**
 * Composes the shared Iceberg log store bindings for an AWS Admin or Task `Env`:
 * - Without `archive`: hot-only PostgreSQL mode (`awsAdminAuditLogStoreEnv(store)`), unchanged.
 * - With `archive` on `RuntimeFunction` (`maintenanceMode: false`): remote scheduled Iceberg mode
 *   with read-only S3 `LOG_ARCHIVE`, read-only SQL+S3 `LOG_ARCHIVE_CATALOG_PORT`, and
 *   `AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE=enabled` so Admin Console log queries merge hot
 *   PostgreSQL + cold S3 Parquet while serving requests never mutate S3 or `admin_jobs`.
 * - With `archive` on `AdminTaskFunction` (`maintenanceMode: true`): writable S3 `LOG_ARCHIVE`,
 *   CAS-writable `LOG_ARCHIVE_CATALOG_PORT`, and `LOG_ARCHIVE_WRITER` so
 *   `runLogIcebergScheduledMaintenance` exports hot rows to S3 Iceberg Parquet, deletes verified
 *   exported PostgreSQL rows past `dbRetentionDays`, enforces TTL retention, runs snapshot GC, and
 *   executes GDPR subject erasures.
 */
export function composeAwsLogArchiveEnv(input: {
  store: AwsAdminAuditLogStore;
  environmentName: string;
  adminDb: DatabaseAdapter;
  coreDb: DatabaseAdapter;
  controlPort?: object;
  archive?: AwsLogArchiveConfig;
  maintenanceMode?: boolean;
}): Record<string, unknown> {
  const hotBase = awsAdminAuditLogStoreEnv(input.store);
  const maintenanceMode = input.maintenanceMode === true;
  if (!input.archive) {
    const out: Record<string, unknown> = {
      ...hotBase,
      ...(maintenanceMode
        ? {
            AUTHRIM_WORKER_SCRIPT_NAME: `${input.environmentName}-ar-management`,
            AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: undefined,
          }
        : {}),
    };
    if (maintenanceMode) {
      const proxyEnv = withTenantBackupBackgroundMutation({
        ...out,
        AUTHRIM_ENVIRONMENT_NAME: input.environmentName,
        TENANT_BACKUP_WRAPPING_KEY: 'required',
        DB: input.coreDb,
        DB_ADMIN: input.adminDb,
        ...(input.controlPort ? { CONTROL: input.controlPort } : {}),
      }) as unknown as LogIcebergRuntimeEnv;
      const resolved = resolveLogIcebergConfig(proxyEnv);
      out.LOG_ARCHIVE_WRITER = createLogIcebergWritePort(proxyEnv, resolved, Date.now, {
        resolveCorePublicationSource: async () => input.coreDb,
      });
    }
    return out;
  }

  const { accountId, bucket, region, s3Client } = input.archive;
  const tableUuid = deriveAwsLogArchiveTableUuid({
    accountId,
    bucket,
    storageGeneration: input.store.storageGeneration,
  });
  const r2Bucket: R2Bucket = createS3LogArchiveBucket({
    bucket,
    bucketOwner: accountId,
    region,
    readOnly: !maintenanceMode,
    ...(s3Client ? { client: s3Client } : {}),
  });
  const catalogPort = (config: LogIcebergRemoteConfig, access: 'read' | 'write') =>
    createSqlObjectStoreIcebergCatalog({
      admin: input.adminDb,
      bucket: r2Bucket,
      config,
      access: maintenanceMode ? access : 'read',
    });

  const remoteBase: Record<string, unknown> = {
    AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
    AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: input.store.storageGeneration,
    AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
    AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: input.store.activatedAt,
    AUTHRIM_LOG_ARCHIVE_CATALOG_URI: `https://authrim-iceberg-catalog.aws.internal/${accountId}/${bucket}`,
    AUTHRIM_LOG_ARCHIVE_WAREHOUSE: `${accountId}_${bucket}`,
    AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: accountId,
    AUTHRIM_LOG_ARCHIVE_BUCKET: bucket,
    AUTHRIM_LOG_ARCHIVE_NAMESPACE: AWS_LOG_ARCHIVE_NAMESPACE,
    AUTHRIM_LOG_ARCHIVE_TABLE: AWS_LOG_ARCHIVE_TABLE,
    AUTHRIM_LOG_ARCHIVE_TABLE_UUID: tableUuid,
    AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: AWS_SCHEDULED_LOG_ARCHIVE_PHYSICAL_FINGERPRINT,
    AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: AWS_LOG_ARCHIVE_DEFAULT_DB_RETENTION_DAYS,
    AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: AWS_LOG_ARCHIVE_DEFAULT_EXPORT_INTERVAL_MINUTES,
    LOG_ARCHIVE_ROOT_KEYRING: input.store.rootKeyring,
    OBJECT_ENCRYPTION_ROOT_KEY: input.store.rootKey,
    OBJECT_ENCRYPTION_KEY_VERSION: input.store.keyVersion,
    LOG_ARCHIVE_CONTENT_HMAC_KEY: input.store.contentHmacKey,
    LOG_ARCHIVE: r2Bucket,
    LOG_ARCHIVE_CATALOG_PORT: catalogPort,
    ...(maintenanceMode
      ? {
          AUTHRIM_WORKER_SCRIPT_NAME: `${input.environmentName}-ar-management`,
          AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: undefined,
        }
      : { AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: 'enabled' }),
  };

  if (maintenanceMode) {
    const proxyEnv = withTenantBackupBackgroundMutation({
      ...remoteBase,
      AUTHRIM_ENVIRONMENT_NAME: input.environmentName,
      TENANT_BACKUP_WRAPPING_KEY: 'required',
      DB: input.coreDb,
      DB_ADMIN: input.adminDb,
      ...(input.controlPort ? { CONTROL: input.controlPort } : {}),
    }) as unknown as LogIcebergRuntimeEnv;
    const resolved = resolveLogIcebergConfig(proxyEnv);
    remoteBase.LOG_ARCHIVE_WRITER = createLogIcebergWritePort(proxyEnv, resolved, Date.now, {
      resolveCorePublicationSource: async () => input.coreDb,
    });
  }
  return remoteBase;
}

type StagedAuditEventRow = {
  tenant_id: string;
  id: string;
  created_at_ms: string | number;
  action: string;
  payload: unknown;
};

function asOptionalString(value: unknown, maxLen = 512): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Drains staged runtime audit rows from `authrim_aws_audit_events` (written by
 * `createPostgresAuditRuntimePorts` during sign-in, token, and admin flows) into the shared
 * `log_iceberg_records` store (`core.event_log`), then deletes the committed staging rows so the
 * state database never grows unbounded and the Admin Console Audit Log view + S3 Iceberg offload
 * cover runtime authentication events as well.
 */
export async function drainAwsPostgresAuditEventsToLogStore(input: {
  stateDb: PostgresQueryClient;
  adminDb: DatabaseAdapter;
  env: Env;
  deadlineMs: number;
  clock?: () => number;
  retentionMs?: number;
}): Promise<{ drained: number; more: boolean }> {
  const clock = input.clock ?? Date.now;
  const writerEnv: LogIcebergRuntimeEnv = {
    ...(input.env as unknown as LogIcebergRuntimeEnv),
    AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE: undefined,
  };
  let drained = 0;

  while (clock() < input.deadlineMs) {
    const page = await input.stateDb.query<StagedAuditEventRow>(
      `SELECT tenant_id, id, created_at_ms, action, payload
         FROM authrim_aws_audit_events
        ORDER BY created_at_ms ASC, tenant_id ASC, id ASC
        LIMIT $1`,
      [AUDIT_DRAIN_PAGE_SIZE]
    );
    const rows = page.rows ?? [];
    if (rows.length === 0) {
      return { drained, more: false };
    }

    const statements = [];
    const committedPairs: Array<{ tenantId: string; id: string }> = [];
    for (const row of rows) {
      if (clock() >= input.deadlineMs && committedPairs.length > 0) break;
      const createdAt =
        typeof row.created_at_ms === 'number'
          ? row.created_at_ms
          : Number.parseInt(String(row.created_at_ms), 10);
      const eventAt = Number.isSafeInteger(createdAt) && createdAt >= 0 ? createdAt : 0;
      const parsedPayload: Record<string, unknown> =
        typeof row.payload === 'string'
          ? (() => {
              try {
                const parsed: unknown = JSON.parse(row.payload);
                return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : {};
              } catch {
                return {};
              }
            })()
          : row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
            ? (row.payload as Record<string, unknown>)
            : {};

      const metadataRecord: Record<string, unknown> =
        typeof parsedPayload.metadata === 'string'
          ? (() => {
              try {
                const parsed: unknown = JSON.parse(parsedPayload.metadata);
                return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { raw_metadata: parsedPayload.metadata };
              } catch {
                return { raw_metadata: parsedPayload.metadata };
              }
            })()
          : parsedPayload.metadata &&
              typeof parsedPayload.metadata === 'object' &&
              !Array.isArray(parsedPayload.metadata)
            ? (parsedPayload.metadata as Record<string, unknown>)
            : {};
      const effectiveMetadata: Record<string, unknown> = {
        ...(parsedPayload.result !== undefined ? { result: parsedPayload.result } : {}),
        ...(parsedPayload.errorCode !== undefined ? { errorCode: parsedPayload.errorCode } : {}),
        ...(parsedPayload.error_code !== undefined ? { error_code: parsedPayload.error_code } : {}),
        ...metadataRecord,
      };

      const rawUserId =
        asOptionalString(parsedPayload.userId) ?? asOptionalString(parsedPayload.actorId) ?? '';
      const resource = asOptionalString(parsedPayload.resource) ?? '';
      const rawResourceId = asOptionalString(parsedPayload.resourceId) ?? '';
      const isSystemEvent =
        metadataRecord.source_dataset === SYSTEM_EVENTS_DATASET &&
        parsedPayload.userId === 'system' &&
        parsedPayload.ipAddress === 'system' &&
        typeof parsedPayload.userAgent === 'string' &&
        SYSTEM_EVENT_SOURCE_PATTERN.test(parsedPayload.userAgent);
      const mirrorEntry = {
        userId: rawUserId,
        action: row.action,
        resource,
        resourceId: rawResourceId,
      };
      const eventCategory = mapLegacyAuditCategory(
        row.action,
        isSystemEvent && resource === 'system' && !rawResourceId ? '' : resource
      );
      const clientId = isSystemEvent
        ? null
        : (resolveAuditClientId(effectiveMetadata) ?? asOptionalString(parsedPayload.clientId));
      const resolveRetentionUntil = async (): Promise<number> =>
        input.retentionMs !== undefined
          ? eventAt + input.retentionMs
          : resolveAuditEventRetentionUntilFromEnv(writerEnv as unknown as Env, {
              tenantId: row.tenant_id,
              createdAt: eventAt,
              eventCategory,
              ...(clientId ? { clientId } : {}),
            });
      const nowMs = clock();
      const inputDigest = computeAwsAuditStagingInputDigest({
        tenantId: row.tenant_id,
        id: row.id,
        createdAt: eventAt,
        action: row.action,
        payload: parsedPayload,
      });
      const receiptId = awsAuditDrainReceiptKey(row.id);
      // While the staging row still exists in `authrim_aws_audit_events`, any recorded receipt for
      // `(row.tenant_id, receiptId)` is the authoritative in-flight drain receipt regardless of
      // `expires_at_ms` (so near-expiry or already-expired events remain deterministic across
      // 15-minute EventBridge retry ticks).
      const existingReceiptRes = await input.stateDb.query<{ payload: unknown }>(
        `SELECT payload
           FROM authrim_aws_transient_state
          WHERE tenant_id = $1 AND kind = 'kv' AND id = $2`,
        [row.tenant_id, receiptId]
      );
      let receipt = parseAwsAuditDrainReceipt(existingReceiptRes.rows?.[0]?.payload);

      const subjectUserId = isSystemEvent
        ? undefined
        : resolveAuditSubjectUserId(mirrorEntry, effectiveMetadata);
      let anonymizedUserId: string | null;
      let expiresAt: number;
      if (receipt) {
        if (receipt.inputDigest !== inputDigest) {
          // A late conflicting staging row arrived after the original event was already drained;
          // keep the original committed audit event intact and drop the conflicting duplicate so
          // the oldest-first drain queue can never stall.
          committedPairs.push({ tenantId: row.tenant_id, id: row.id });
          continue;
        }
        anonymizedUserId = receipt.anonymizedUserId;
        expiresAt =
          receipt.retentionUntil !== undefined
            ? receipt.retentionUntil
            : await resolveRetentionUntil();
      } else {
        expiresAt = await resolveRetentionUntil();
        anonymizedUserId = await resolveDrainedAnonymizedUserId(
          writerEnv as unknown as Env,
          row.tenant_id,
          subjectUserId
        );
        const inFlightReceiptExpiresAt = Math.max(
          nowMs + IN_FLIGHT_AUDIT_DRAIN_RECEIPT_TTL_MS,
          expiresAt
        );
        const newReceipt: AwsAuditDrainReceipt = {
          inputDigest,
          anonymizedUserId,
          retentionUntil: expiresAt,
        };
        const upsertedRes = await input.stateDb.query<{ payload: unknown }>(
          `INSERT INTO authrim_aws_transient_state
             (tenant_id, kind, id, payload, created_at_ms, expires_at_ms)
           VALUES ($1, 'kv', $2, $3::jsonb, $4, $5)
           ON CONFLICT (tenant_id, kind, id) DO NOTHING
           RETURNING payload`,
          [row.tenant_id, receiptId, JSON.stringify(newReceipt), nowMs, inFlightReceiptExpiresAt]
        );
        if ((upsertedRes.rows?.length ?? 0) === 0) {
          const racedRes = await input.stateDb.query<{ payload: unknown }>(
            `SELECT payload
               FROM authrim_aws_transient_state
              WHERE tenant_id = $1 AND kind = 'kv' AND id = $2`,
            [row.tenant_id, receiptId]
          );
          receipt = parseAwsAuditDrainReceipt(racedRes.rows?.[0]?.payload);
          if (receipt) {
            if (receipt.inputDigest !== inputDigest) {
              committedPairs.push({ tenantId: row.tenant_id, id: row.id });
              continue;
            }
            anonymizedUserId = receipt.anonymizedUserId;
            if (receipt.retentionUntil !== undefined) {
              expiresAt = receipt.retentionUntil;
            }
          }
        }
      }
      const {
        resourceId: dataResourceId,
        resource_id: dataResourceIdSnake,
        ...detailsMetadata
      } = metadataRecord;
      const candidateResourceId = rawResourceId || dataResourceId || dataResourceIdSnake;
      const mirroredResourceId =
        resource === 'session' &&
        typeof candidateResourceId === 'string' &&
        /^sid_[0-9a-f]{64}$/u.test(candidateResourceId)
          ? candidateResourceId
          : await mirrorableResourceId(mirrorEntry, candidateResourceId, subjectUserId);
      const overviewResourceId =
        typeof mirroredResourceId === 'string' ? asOptionalString(mirroredResourceId) : null;

      const resultStatus = mapLegacyAuditResult(row.action, effectiveMetadata);
      const errorCode = mapLegacyAuditErrorCode(resultStatus, effectiveMetadata) ?? null;
      const rawSeverity =
        asOptionalString(parsedPayload.severity) ?? asOptionalString(effectiveMetadata.severity);
      const severity: EventSeverity =
        rawSeverity === 'info' || rawSeverity === 'warning' || rawSeverity === 'critical'
          ? mapLegacySeverity(rawSeverity)
          : rawSeverity === 'warn' || rawSeverity === 'error'
            ? rawSeverity
            : 'info';
      const requestId = asOptionalString(
        effectiveMetadata.requestId ?? effectiveMetadata.request_id ?? parsedPayload.requestId
      );
      const rawSessionId =
        asOptionalString(
          effectiveMetadata.sessionId ?? effectiveMetadata.session_id ?? parsedPayload.sessionId
        ) ?? (resource === 'session' && rawResourceId ? rawResourceId : null);
      const sessionId = rawSessionId
        ? /^sid_[0-9a-f]{64}$/u.test(rawSessionId)
          ? rawSessionId
          : await sessionDigest(rawSessionId)
        : null;
      const rawErrorMessage =
        resultStatus === 'success'
          ? null
          : asOptionalString(
              effectiveMetadata.errorMessage ??
                effectiveMetadata.error_message ??
                parsedPayload.errorMessage,
              1024
            );
      const errorMessage = rawErrorMessage ? sanitizeErrorMessage(rawErrorMessage) : null;
      let prepared;
      if (isSystemEvent) {
        const systemSource = parsedPayload.userAgent as string;
        const targetId = rawResourceId ? asOptionalString(rawResourceId, 200) : null;
        const targetType =
          resource && !(resource === 'system' && targetId === null)
            ? asOptionalString(resource, 128)
            : null;
        const { source_dataset: _sourceDataset, ...rawSystemDetails } = metadataRecord;
        const sanitizedSystemDetails = sanitizeEventDetails(rawSystemDetails, DEFAULT_PII_CONFIG);
        const systemDetailsJson = logIcebergCanonicalJson(
          JSON.parse(JSON.stringify(sanitizedSystemDetails)) as unknown
        );
        prepared = await prepareLogIcebergRowWrite(writerEnv, input.adminDb, {
          tenantId: row.tenant_id,
          sourceDataset: SYSTEM_EVENTS_DATASET,
          logType: 'audit',
          eventAt,
          expiresAt,
          ingestedAt: clock(),
          row: {
            id: row.id,
            tenant_id: row.tenant_id,
            source: systemSource,
            event_type: row.action,
            event_category: eventCategory,
            result: resultStatus,
            severity,
            error_code: errorCode,
            target_type: targetType,
            target_id: targetId,
            request_id: requestId,
            details_json: systemDetailsJson,
            created_at: eventAt,
            retention_until: expiresAt,
          },
          overview: {
            action: row.action,
            result: resultStatus,
            severity,
            reason_code: errorCode,
            request_id: requestId,
            subject_id: null,
            resource_id: targetId,
          },
        });
      } else {
        const sanitizedDetails = sanitizeEventDetails(
          {
            source: 'legacy_audit_log',
            ...(resource ? { resourceType: resource } : {}),
            ...detailsMetadata,
            ...(mirroredResourceId !== undefined ? { resourceId: mirroredResourceId } : {}),
          },
          DEFAULT_PII_CONFIG
        );
        const detailsJson = logIcebergCanonicalJson(
          JSON.parse(JSON.stringify(sanitizedDetails)) as unknown
        );

        prepared = await prepareLogIcebergRowWrite(writerEnv, input.adminDb, {
          tenantId: row.tenant_id,
          sourceDataset: 'core.event_log',
          logType: 'audit',
          eventAt,
          expiresAt,
          ingestedAt: clock(),
          row: {
            id: row.id,
            tenant_id: row.tenant_id,
            event_type: row.action,
            event_category: eventCategory,
            result: resultStatus,
            severity,
            error_code: errorCode,
            error_message: errorMessage,
            anonymized_user_id: anonymizedUserId,
            client_id: clientId,
            session_id: sessionId,
            request_id: requestId,
            duration_ms: null,
            details_r2_key: null,
            details_json: detailsJson,
            retention_until: expiresAt,
            created_at: eventAt,
          },
          overview: {
            action: row.action,
            result: resultStatus,
            severity,
            reason_code: errorCode,
            request_id: requestId,
            subject_id: anonymizedUserId,
            client_id: clientId,
            resource_id: overviewResourceId,
          },
        });
      }
      statements.push(...prepared.statements);
      committedPairs.push({ tenantId: row.tenant_id, id: row.id });
    }

    if (statements.length > 0) {
      await input.adminDb.batch(statements);
    }

    if (committedPairs.length > 0) {
      // Atomically delete the drained staging rows and transition their receipts from the 30-day
      // in-flight TTL to the post-drain resend deduplication window (`max(now + 24h, retentionUntil)`)
      // in one PostgreSQL data-modifying CTE so neither step can commit without the other.
      const placeholders: string[] = [];
      const params: Array<string | number> = [clock() + POST_DRAIN_AUDIT_RESEND_GRACE_MS];
      committedPairs.forEach((pair, index) => {
        const base = index * 2 + 1;
        placeholders.push(`($${base + 1}, $${base + 2})`);
        params.push(pair.tenantId, pair.id);
      });
      await input.stateDb.query(
        `WITH deleted AS (
           DELETE FROM authrim_aws_audit_events
            WHERE (tenant_id, id) IN (${placeholders.join(', ')})
            RETURNING tenant_id, ('authrim-audit-drain-receipt:' || id) AS receipt_id
         )
         UPDATE authrim_aws_transient_state AS t
            SET expires_at_ms = GREATEST(
              $1::bigint,
              CASE
                WHEN jsonb_typeof(t.payload->'retentionUntil') = 'number'
                  THEN (t.payload->>'retentionUntil')::bigint
                ELSE 0
              END
            )
           FROM deleted d
          WHERE t.tenant_id = d.tenant_id AND t.kind = 'kv' AND t.id = d.receipt_id`,
        params
      );
      drained += committedPairs.length;
    }

    if (rows.length < AUDIT_DRAIN_PAGE_SIZE || committedPairs.length < rows.length) {
      return {
        drained,
        more: rows.length >= AUDIT_DRAIN_PAGE_SIZE || committedPairs.length < rows.length,
      };
    }
  }

  return { drained, more: true };
}

/**
 * Dedicated `RuntimeDataPorts` for `AdminTaskFunction` maintenance (`maintenanceEnv`), independent
 * of the Admin API's `m0`..`m6` route profile. Connects `resolveAccountPiiForAudit` directly to the
 * isolated `<prefix>_core_maintenance` and `<prefix>_pii_maintenance` connections so audit drain
 * resolves existing or new user pseudonyms across every Admin API profile (`m0` through `m6`).
 */
export function createAwsMaintenanceAuditDataPorts(databases: {
  core?: DatabaseAdapter;
  pii: DatabaseAdapter;
}): RuntimeDataPorts {
  const unsupported = () => Promise.reject(new Error('aws_maintenance_data_port_unsupported'));
  return {
    resolveTenant: unsupported,
    resolveAccountCore: unsupported,
    resolveAccount: unsupported,
    async resolveAccountPiiForAudit(req: { tenantId: string; accountId: string }) {
      const trimmed = req.accountId.trim();
      const canonicalAccountId = toCanonicalAccountId(trimmed);
      const bareUserId = canonicalAccountId.slice('account:'.length);
      if (!bareUserId) throw new Error('account_data_account_id_invalid');
      const existingMapOrPii = await databases.pii.queryOne<{ found: number }>(
        `SELECT 1 AS found FROM pii_erasure_tombstones
          WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?
         UNION ALL
         SELECT 1 AS found FROM account_pii_records
          WHERE tenant_id = ? AND account_id = ?
         LIMIT 1`,
        [req.tenantId, bareUserId, req.tenantId, canonicalAccountId]
      );
      if (!existingMapOrPii) {
        if (!databases.core) throw new Error('account_data_route_not_found');
        const coreUser = await databases.core.queryOne<{ id: string }>(
          `SELECT id FROM identity_accounts WHERE id = ? AND tenant_id = ?
           UNION ALL
           SELECT id FROM identity_accounts WHERE tenant_id = ? AND user_id = ?
           LIMIT 1`,
          [canonicalAccountId, req.tenantId, req.tenantId, bareUserId]
        );
        if (!coreUser) throw new Error('account_data_route_not_found');
      }
      return databases.pii;
    },
  };
}

async function resolveDrainedAnonymizedUserId(
  env: Env,
  tenantId: string,
  subjectUserId: string | undefined
): Promise<string | null> {
  if (!subjectUserId) return null;
  const bareSubjectUserId = subjectUserId.startsWith('account:')
    ? subjectUserId.slice('account:'.length)
    : subjectUserId;
  if (!bareSubjectUserId) return null;
  const cached = getCachedAnonymizedUserId(tenantId, bareSubjectUserId);
  if (cached) return cached;
  if (!env.RUNTIME_DATA_PORTS && !env.LOOKUP_DB && !env.DB_PII) return null;
  const effectiveEnv: Env =
    env.RUNTIME_DATA_PORTS || env.LOOKUP_DB || !env.DB_PII
      ? env
      : {
          ...env,
          RUNTIME_DATA_PORTS: createAwsMaintenanceAuditDataPorts({
            ...(env.DB ? { core: ensureDatabaseAdapter(env.DB, 'aws-audit-drain-core') } : {}),
            pii: ensureDatabaseAdapter(env.DB_PII, 'aws-audit-drain-pii'),
          }),
        };
  // Awaited directly without swallowing DB/connectivity errors: `resolveAnonymizedUserIdFromEnv`
  // already returns `null` when the account is absent or erased, while transient PII/Core DB
  // errors propagate so no `null` pseudonym is pinned and the staging row retries on the next tick.
  return (await resolveAnonymizedUserIdFromEnv(effectiveEnv, tenantId, bareSubjectUserId)) ?? null;
}

export interface RegisterAwsLogIcebergRetentionScopesOptions {
  deadlineMs?: number;
  maxScopes?: number;
  clock?: () => number;
}

type RetentionScopeTuple = {
  tenant_id: string;
  tenant_key: string;
  source_dataset: string;
};

type RetentionScopeScanCursor = {
  tenantKey: string;
  sourceDataset: string;
};

function parseRetentionScopeScanCursor(raw: string | null): RetentionScopeScanCursor | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.tenantKey === 'string' &&
      obj.tenantKey.length > 0 &&
      typeof obj.sourceDataset === 'string' &&
      obj.sourceDataset.length > 0
    ) {
      return {
        tenantKey: obj.tenantKey,
        sourceDataset: obj.sourceDataset,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isPostgresStatementTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === '57014' || /statement timeout/iu.test(error.message);
}

/**
 * Registers missing `admin_jobs` (`job_type = 'log_iceberg_retention'`) scope rows for hot log
 * records written by the serving Lambda while `AUTHRIM_LOG_ARCHIVE_DEFER_RETENTION_SCOPE=enabled`.
 *
 * Uses O(log N) `LIMIT 1` prefix index seeks over the existing `idx_log_iceberg_records_export`
 * B-tree `(record_kind, storage_generation, tenant_key, source_dataset, ...)` rather than
 * `SELECT DISTINCT`, enforces remaining `deadlineMs` via `SET LOCAL statement_timeout` per step on
 * PostgreSQL, and persists a `{ tenantKey, sourceDataset }` resume cursor in `AUTHRIM_CONFIG`.
 * Meanwhile `exportLogIcebergBatch` atomically registers the exported batch's own scope inside its
 * verified hot-row delete batch so no scope can ever be exported and deleted unregistered.
 */
export async function registerMissingAwsLogIcebergRetentionScopes(
  env: Env,
  adminDb: DatabaseAdapter,
  options: RegisterAwsLogIcebergRetentionScopesOptions = {}
): Promise<{ registered: number; more: boolean }> {
  const config = resolveLogIcebergConfig(env);
  if (config.localStagingOnly) return { registered: 0, more: false };
  const clock = options.clock ?? Date.now;
  const deadlineMs = options.deadlineMs ?? Number.POSITIVE_INFINITY;
  const maxScopes = Math.max(1, options.maxScopes ?? DEFAULT_SCOPE_REGISTRATION_MAX_SCOPES);
  const dbNow = logIcebergDbNow(adminDb);
  const isPostgres = adminDb.getType() === 'postgres';
  let registered = 0;

  // 1. Always reserve an independent bounded slice for pending `pii_coordination_state`
  // (`namespace = 'pii_log_purge'`) intents first so deferred `registerPiiPurgeScope` scopes are
  // registered even while `log_iceberg_records` has multi-page hot-row backlogs (`more: true`).
  let piiScopesVisited = 0;
  let piiMore = false;
  if (env.DB_PII && env.DB) {
    const piiDb = ensureDatabaseAdapter(env.DB_PII, 'aws-pii-purge-scope-scan');
    const coreDb = ensureDatabaseAdapter(env.DB, 'aws-pii-purge-scope-core');
    const isPiiPostgres = piiDb.getType() === 'postgres';
    const isCorePostgres = coreDb.getType() === 'postgres';
    const piiMaxScopes = Math.min(16, Math.max(1, Math.floor(maxScopes / 4)));
    const piiDeadlineMs = Number.isFinite(deadlineMs)
      ? clock() + Math.max(1, Math.floor(Math.max(0, deadlineMs - clock()) / 2))
      : deadlineMs;
    const piiCursorKey = `jobs:log-iceberg:pii-purge-scope-scan-cursor:${config.generation}`;
    const savedPiiCursor = (await env.AUTHRIM_CONFIG?.get(piiCursorKey)) ?? '';
    let afterTenantId = typeof savedPiiCursor === 'string' ? savedPiiCursor : '';
    while (piiScopesVisited < piiMaxScopes) {
      const remainingPiiMs = Number.isFinite(piiDeadlineMs)
        ? Math.floor(piiDeadlineMs - clock())
        : AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS;
      if (remainingPiiMs <= 0) {
        piiMore = true;
        break;
      }
      const localPiiTimeoutMs = Math.max(
        1,
        Math.min(AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS, remainingPiiMs)
      );
      let nextIntent: { scope_id: string } | null = null;
      try {
        nextIntent = await piiDb.transaction(async (tx) => {
          if (isPiiPostgres && Number.isFinite(deadlineMs)) {
            await tx.execute(`SET LOCAL statement_timeout = ${String(localPiiTimeoutMs)}`);
          }
          return tx.queryOne<{ scope_id: string }>(
            `SELECT scope_id FROM pii_coordination_state
              WHERE namespace = 'pii_log_purge' AND scope_id > ?
              ORDER BY scope_id ASC
              LIMIT 1`,
            [afterTenantId]
          );
        });
      } catch (error) {
        if (isPostgresStatementTimeoutError(error)) {
          piiMore = true;
          break;
        }
        throw error;
      }
      if (!nextIntent) {
        afterTenantId = '';
        piiMore = false;
        break;
      }
      afterTenantId = nextIntent.scope_id;
      piiScopesVisited += 1;
      piiMore = true;

      let tenantKey: string | null | undefined;
      try {
        const tenantRow = await coreDb.transaction(async (tx) => {
          if (isCorePostgres && Number.isFinite(deadlineMs)) {
            await tx.execute(`SET LOCAL statement_timeout = ${String(localPiiTimeoutMs)}`);
          }
          return tx.queryOne<{ tenant_key: string | null }>(
            `SELECT tenant_key FROM tenants WHERE id = ? LIMIT 1`,
            [nextIntent.scope_id]
          );
        });
        tenantKey = tenantRow?.tenant_key;
      } catch (error) {
        if (isPostgresStatementTimeoutError(error)) {
          piiMore = true;
          break;
        }
        throw error;
      }
      if (!tenantKey) continue;

      const prepared = await prepareLogIcebergRetentionScope(
        config,
        {
          tenantId: nextIntent.scope_id,
          tenantKey,
          sourceDataset: 'pii.pii_log',
        },
        undefined,
        dbNow
      );
      const id = prepared[0]?.params?.[0];
      if (typeof id === 'string' && id.length > 0) {
        try {
          const inserted = await adminDb.transaction(async (tx) => {
            if (isPostgres && Number.isFinite(deadlineMs)) {
              await tx.execute(`SET LOCAL statement_timeout = ${String(localPiiTimeoutMs)}`);
            }
            const existing = await tx.queryOne<{ id: string }>(
              `SELECT id FROM admin_jobs WHERE job_type = 'log_iceberg_retention' AND id = ?`,
              [id]
            );
            if (existing) return 0;
            let added = 0;
            for (const stmt of prepared) {
              const res = await tx.execute(stmt.sql, stmt.params);
              added += res.rowsAffected ?? 0;
            }
            return added;
          });
          registered += inserted;
        } catch (error) {
          if (isPostgresStatementTimeoutError(error)) {
            piiMore = true;
            break;
          }
          throw error;
        }
      }
    }
    if (env.AUTHRIM_CONFIG?.put) {
      if (afterTenantId && piiMore) {
        await env.AUTHRIM_CONFIG.put(piiCursorKey, afterTenantId);
      } else if (savedPiiCursor) {
        await env.AUTHRIM_CONFIG.put(piiCursorKey, '');
      }
    }
  }

  // 2. Scan `log_iceberg_records` via O(log N) prefix seeks for any remaining scopes.
  const logMaxScopes = Math.max(1, maxScopes - piiScopesVisited);
  const cursorKey = `jobs:log-iceberg:scope-scan-cursor:${config.generation}`;
  const savedCursorRaw = (await env.AUTHRIM_CONFIG?.get(cursorKey)) ?? null;
  let cursor = parseRetentionScopeScanCursor(savedCursorRaw);
  let scopesVisited = 0;
  let logMore = false;

  while (scopesVisited < logMaxScopes) {
    const remainingMs = Number.isFinite(deadlineMs)
      ? Math.floor(deadlineMs - clock())
      : AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS;
    if (remainingMs <= 0) {
      logMore = true;
      break;
    }

    let stepOutcome:
      | { done: true }
      | { done: false; nextCursor: RetentionScopeScanCursor; inserted: number };
    try {
      const localTimeoutMs = Math.max(
        1,
        Math.min(AWS_ADMIN_USERS_STATEMENT_TIMEOUT_MS, remainingMs)
      );
      stepOutcome = await adminDb.transaction(async (tx) => {
        if (isPostgres && Number.isFinite(deadlineMs)) {
          await tx.execute(`SET LOCAL statement_timeout = ${String(localTimeoutMs)}`);
        }
        let nextScope: RetentionScopeTuple | null = null;
        if (cursor !== null) {
          nextScope = await tx.queryOne<RetentionScopeTuple>(
            `SELECT tenant_id, tenant_key, source_dataset
               FROM log_iceberg_records
              WHERE record_kind = 'record'
                AND storage_generation = ?
                AND tenant_key = ?
                AND source_dataset > ?
              ORDER BY source_dataset ASC
              LIMIT 1`,
            [config.generation, cursor.tenantKey, cursor.sourceDataset]
          );
        }
        if (nextScope === null) {
          nextScope = await tx.queryOne<RetentionScopeTuple>(
            `SELECT tenant_id, tenant_key, source_dataset
               FROM log_iceberg_records
              WHERE record_kind = 'record'
                AND storage_generation = ?
                AND tenant_key > ?
              ORDER BY tenant_key ASC, source_dataset ASC
              LIMIT 1`,
            [config.generation, cursor?.tenantKey ?? '']
          );
        }
        if (nextScope === null) {
          return { done: true as const };
        }
        const prepared = await prepareLogIcebergRetentionScope(
          config,
          {
            tenantId: nextScope.tenant_id,
            tenantKey: nextScope.tenant_key,
            sourceDataset: nextScope.source_dataset,
          },
          undefined,
          dbNow
        );
        const id = prepared[0]?.params?.[0];
        let inserted = 0;
        if (typeof id === 'string' && id.length > 0) {
          const existing = await tx.queryOne<{ id: string }>(
            `SELECT id FROM admin_jobs WHERE job_type = 'log_iceberg_retention' AND id = ?`,
            [id]
          );
          if (!existing) {
            for (const stmt of prepared) {
              const res = await tx.execute(stmt.sql, stmt.params);
              inserted += res.rowsAffected ?? 0;
            }
          }
        }
        return {
          done: false as const,
          nextCursor: {
            tenantKey: nextScope.tenant_key,
            sourceDataset: nextScope.source_dataset,
          },
          inserted,
        };
      });
    } catch (error) {
      if (isPostgresStatementTimeoutError(error)) {
        logMore = true;
        break;
      }
      throw error;
    }

    if (stepOutcome.done) {
      cursor = null;
      logMore = false;
      break;
    }
    scopesVisited += 1;
    registered += stepOutcome.inserted;
    cursor = stepOutcome.nextCursor;
    logMore = true;
  }

  if (env.AUTHRIM_CONFIG?.put) {
    if (cursor !== null && logMore) {
      await env.AUTHRIM_CONFIG.put(cursorKey, JSON.stringify(cursor));
    } else if (savedCursorRaw) {
      await env.AUTHRIM_CONFIG.put(cursorKey, '');
    }
  }

  return { registered, more: logMore || piiMore };
}
