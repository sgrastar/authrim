import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import type { TenantBackupStepContext } from '@authrim/ar-lib-core/services/tenant-portability/operation-executor';
import { phase8RestoreHoldReason } from '@authrim/ar-lib-core/services/tenant-portability/phase8-restore-holds';
import { PHASE8_RESTORED_SENSITIVE_COLUMNS } from '@authrim/ar-lib-core/services/tenant-portability/phase8-sqlite-references';
import {
  restorePortableTotpSecret,
  verifyPortableTotpSecret,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-totp-secret';
import {
  restorePortableOperationalLogDetail,
  verifyPortableOperationalLogDetail,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-operational-log-detail';
import {
  restorePortableLinkedIdentityTokens,
  verifyPortableLinkedIdentityTokens,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-linked-identity-tokens';
import {
  restorePortablePiiLogValues,
  verifyPortablePiiLogValues,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-pii-log-values';
import type { Phase3OtherStoreSource } from './tenant-backup-phase3-other-stores';
import {
  createPhase5OtherStoreHandlers,
  type Phase5OtherStorePorts,
} from './tenant-backup-phase5-other-stores';
import type { Env } from '@authrim/ar-lib-core';
import {
  ICEBERG_LOG_RECORDS_DATASETS,
  type IcebergLogRecordDatasetId,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-iceberg-log';
import {
  decodePortableUserAvatar,
  USER_AVATARS_DATASET,
} from '@authrim/ar-lib-core/services/tenant-portability/phase5-record-datasets';
import {
  ARTIFACT_OBJECT_BODIES_DATASET,
  decodePortableR2ObjectChunk,
  LOG_ARCHIVE_OBJECT_BODIES_DATASET,
  type PortableR2DatasetId,
  type PortableR2ObjectChunk,
} from '@authrim/ar-lib-core/services/tenant-portability/portable-r2-object';

type Purpose = 'restore' | 'verify';
const USER_AVATAR_DATASET_ID = 'users.public_avatars' as const;
type DatasetId =
  | 'core.core_audit_events'
  | 'core.notification_delivery_intents'
  | 'core.totp_credentials'
  | 'pii.linked_identities'
  | 'pii.pii_audit_events'
  | 'users.public_avatars'
  | IcebergLogRecordDatasetId
  | PortableR2DatasetId;

type RecordDatasetId =
  | typeof USER_AVATAR_DATASET_ID
  | PortableR2DatasetId
  | IcebergLogRecordDatasetId;
type SqlDatasetId = Exclude<DatasetId, RecordDatasetId>;

const DATASETS: readonly DatasetId[] = [
  'core.core_audit_events',
  'core.notification_delivery_intents',
  'core.totp_credentials',
  'pii.linked_identities',
  'pii.pii_audit_events',
  USER_AVATAR_DATASET_ID,
  ARTIFACT_OBJECT_BODIES_DATASET.id,
  LOG_ARCHIVE_OBJECT_BODIES_DATASET.id,
  ...ICEBERG_LOG_RECORDS_DATASETS.map((dataset) => dataset.id),
];

const RECORD_BATCH_LIMIT = 4;
function isIcebergLogDataset(id: DatasetId): id is IcebergLogRecordDatasetId {
  return ICEBERG_LOG_RECORDS_DATASETS.some((dataset) => dataset.id === id);
}

interface Cursor {
  version: 1;
  purpose: Purpose;
  stage: 'phase5' | 'phase8';
  datasetId: DatasetId | null;
  sourceCursor: string | null;
}

export interface Phase8OtherStorePorts extends Phase5OtherStorePorts {
  isDatasetSelected(
    context: TenantBackupStepContext,
    planDigest: string,
    datasetId: string
  ): Promise<boolean>;
  importIcebergLog(
    context: TenantBackupStepContext,
    planDigest: string,
    rowJson: string
  ): Promise<void>;
  verifyIcebergLog(
    context: TenantBackupStepContext,
    planDigest: string,
    rowJson: string
  ): Promise<boolean>;
  loadPhase8Sqlite(
    context: TenantBackupStepContext,
    planDigest: string,
    purpose: Purpose,
    datasetId: SqlDatasetId
  ): Promise<Phase3OtherStoreSource>;
  loadPhase8Record(
    context: TenantBackupStepContext,
    planDigest: string,
    purpose: Purpose,
    datasetId: RecordDatasetId
  ): Promise<Omit<Phase3OtherStoreSource, 'target'>>;
  importR2Chunk(
    context: TenantBackupStepContext,
    planDigest: string,
    datasetId: PortableR2DatasetId,
    chunk: PortableR2ObjectChunk
  ): Promise<void>;
  verifyR2Chunk(
    context: TenantBackupStepContext,
    planDigest: string,
    datasetId: PortableR2DatasetId,
    chunk: PortableR2ObjectChunk
  ): Promise<boolean>;
  restorePhase8Envelope(
    context: TenantBackupStepContext,
    datasetId: SqlDatasetId,
    source: Phase3OtherStoreSource,
    rowJson: string
  ): Promise<void>;
  verifyPhase8Envelope(
    context: TenantBackupStepContext,
    datasetId: SqlDatasetId,
    source: Phase3OtherStoreSource,
    rowJson: string
  ): Promise<boolean>;
}

function invalid(): never {
  throw new Error('backup_phase8_other_store_invalid');
}

function encode(cursor: Cursor): string {
  const value = JSON.stringify(cursor);
  if (value.length > 4096) invalid();
  return value;
}

function parse(value: string | null, purpose: Purpose): Cursor {
  if (value === null)
    return { version: 1, purpose, stage: 'phase5', datasetId: null, sourceCursor: null };
  try {
    const cursor = JSON.parse(value) as Cursor;
    if (
      !cursor ||
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      Object.keys(cursor).sort().join(',') !== 'datasetId,purpose,sourceCursor,stage,version' ||
      cursor.version !== 1 ||
      cursor.purpose !== purpose ||
      !['phase5', 'phase8'].includes(cursor.stage) ||
      (cursor.stage === 'phase5' && cursor.datasetId !== null) ||
      (cursor.stage === 'phase8' && !DATASETS.includes(cursor.datasetId as DatasetId)) ||
      (cursor.sourceCursor !== null &&
        (typeof cursor.sourceCursor !== 'string' ||
          !cursor.sourceCursor ||
          cursor.sourceCursor.length > 3072))
    )
      invalid();
    return cursor;
  } catch {
    return invalid();
  }
}

function advance(datasetId: DatasetId, purpose: Purpose) {
  const index = DATASETS.indexOf(datasetId) + 1;
  return index === DATASETS.length
    ? { cursor: null, done: true }
    : {
        cursor: encode({
          version: 1,
          purpose,
          stage: 'phase8',
          datasetId: DATASETS[index],
          sourceCursor: null,
        }),
        done: false,
      };
}

function targetKeyVersion(env: Pick<Env, 'PII_ENCRYPTION_KEY_VERSION'>): number {
  const value = env.PII_ENCRYPTION_KEY_VERSION ?? '1';
  if (!/^[1-9][0-9]{0,8}$/.test(value)) invalid();
  return Number(value);
}

/** Apply target-environment ciphertext only after the portable rows are fenced in staging. */
export function createPhase8OtherStoreHandlers(
  env: Pick<Env, 'RP_TOKEN_ENCRYPTION_KEY' | 'PII_ENCRYPTION_KEY' | 'PII_ENCRYPTION_KEY_VERSION'>,
  ports: Phase8OtherStorePorts
) {
  const phase5 = createPhase5OtherStoreHandlers(env, ports);
  const run = async (
    context: TenantBackupStepContext,
    planDigest: string,
    cursorValue: string | null,
    purpose: Purpose
  ): Promise<{ cursor: string | null; done: boolean }> => {
    if (!/^[a-f0-9]{64}$/.test(planDigest)) invalid();
    const cursor = parse(cursorValue, purpose);
    context.signal.throwIfAborted();
    if (cursor.stage === 'phase5') {
      const result =
        purpose === 'restore'
          ? await phase5.restoreOtherStores(context, planDigest, cursor.sourceCursor)
          : await phase5.verifyOtherStores(context, planDigest, cursor.sourceCursor);
      if (!result.done)
        return {
          cursor: encode({ ...cursor, sourceCursor: result.cursor }),
          done: false,
        };
      return {
        cursor: encode({
          version: 1,
          purpose,
          stage: 'phase8',
          datasetId: DATASETS[0],
          sourceCursor: null,
        }),
        done: false,
      };
    }

    const datasetId = cursor.datasetId ?? invalid();
    if (!(await ports.isDatasetSelected(context, planDigest, datasetId))) {
      if (cursor.sourceCursor !== null) invalid();
      return advance(datasetId, purpose);
    }
    if (
      isIcebergLogDataset(datasetId) ||
      datasetId === USER_AVATAR_DATASET_ID ||
      datasetId === ARTIFACT_OBJECT_BODIES_DATASET.id ||
      datasetId === LOG_ARCHIVE_OBJECT_BODIES_DATASET.id
    ) {
      const source = await ports.loadPhase8Record(context, planDigest, purpose, datasetId);
      if (source.policy.dataset.id !== datasetId) invalid();
      let sourceCursor = cursor.sourceCursor;
      let exhausted = false;
      const rows: Array<{ rowJson: string; nextCursor: string }> = [];
      for (let index = 0; index < RECORD_BATCH_LIMIT; index += 1) {
        const row = await source.readNextValidatedRow({ sourceCursor });
        if (row === null) {
          exhausted = true;
          break;
        }
        if (!row.nextCursor || row.nextCursor === sourceCursor) invalid();
        rows.push(row);
        sourceCursor = row.nextCursor;
      }
      if (isIcebergLogDataset(datasetId)) {
        for (const { rowJson } of rows) {
          if (purpose === 'restore') await ports.importIcebergLog(context, planDigest, rowJson);
          else if (!(await ports.verifyIcebergLog(context, planDigest, rowJson))) invalid();
        }
      } else if (datasetId === USER_AVATAR_DATASET_ID) {
        const avatars = await Promise.all(
          rows.map(({ rowJson }) => decodePortableUserAvatar(rowJson, context.lease.tenantId))
        );
        await samlDrAll(
          avatars.map(async (avatar) => {
            if (purpose === 'restore') await ports.importAsset(context, avatar);
            else if (!(await ports.verifyAsset(context, avatar))) invalid();
          })
        );
      } else {
        const chunks = await Promise.all(
          rows.map(({ rowJson }) => decodePortableR2ObjectChunk(rowJson, context.lease.tenantId))
        );
        const byObject = new Map<string, PortableR2ObjectChunk[]>();
        for (const chunk of chunks) {
          const objectChunks = byObject.get(chunk.objectId) ?? [];
          objectChunks.push(chunk);
          byObject.set(chunk.objectId, objectChunks);
        }
        await samlDrAll(
          [...byObject.values()].map(async (objectChunks) => {
            for (const chunk of objectChunks) {
              if (purpose === 'restore')
                await ports.importR2Chunk(context, planDigest, datasetId, chunk);
              else if (!(await ports.verifyR2Chunk(context, planDigest, datasetId, chunk)))
                invalid();
            }
          })
        );
      }
      context.signal.throwIfAborted();
      if (exhausted) return advance(datasetId, purpose);
      return { cursor: encode({ ...cursor, sourceCursor }), done: false };
    }
    const source = await ports.loadPhase8Sqlite(context, planDigest, purpose, datasetId);
    if (source.policy.dataset.id !== datasetId) invalid();
    const expectedColumns = PHASE8_RESTORED_SENSITIVE_COLUMNS[datasetId] ?? invalid();
    const ignored = source.policy.verificationIgnoredColumns ?? [];
    if (
      expectedColumns.some((column) => !ignored.includes(column)) ||
      ignored.some((column) => !expectedColumns.includes(column))
    )
      invalid();
    let sourceCursor = cursor.sourceCursor;
    let exhausted = false;
    const rows: Array<{ rowJson: string; nextCursor: string }> = [];
    for (let index = 0; index < RECORD_BATCH_LIMIT; index += 1) {
      const row = await source.readNextValidatedRow({ sourceCursor });
      if (row === null) {
        exhausted = true;
        break;
      }
      if (!row.nextCursor || row.nextCursor === sourceCursor) invalid();
      rows.push(row);
      sourceCursor = row.nextCursor;
    }
    await samlDrAll(
      rows.map(async (row) => {
        // The SQL restore intentionally omitted quarantined work, so its sidecar must do the same.
        if (phase8RestoreHoldReason(datasetId, row.rowJson) !== null) return;
        if (
          datasetId === 'core.totp_credentials' ||
          datasetId === 'core.core_audit_events' ||
          datasetId === 'pii.linked_identities' ||
          datasetId === 'pii.pii_audit_events'
        ) {
          if (datasetId === 'core.core_audit_events') {
            const parsedRow = JSON.parse(row.rowJson) as Record<
              string,
              readonly [string, string | null]
            >;
            if (
              parsedRow.reason_detail_encrypted?.[0] === 'null' &&
              parsedRow.encryption_key_version?.[0] === 'null'
            ) {
              return;
            }
          }
          const common = {
            target: source.target,
            policy: source.policy,
            manifest: source.manifest,
            rowJson: row.rowJson,
            targetKey: env.PII_ENCRYPTION_KEY,
            targetKeyVersion: targetKeyVersion(env),
          };
          if (datasetId === 'pii.linked_identities') {
            const linked = {
              target: source.target,
              policy: source.policy,
              manifest: source.manifest,
              rowJson: row.rowJson,
              targetKey: env.RP_TOKEN_ENCRYPTION_KEY,
            };
            if (purpose === 'restore') await restorePortableLinkedIdentityTokens(linked);
            else await verifyPortableLinkedIdentityTokens(linked);
          } else if (datasetId === 'pii.pii_audit_events') {
            const pii = { ...common, targetKey: env.PII_ENCRYPTION_KEY };
            const mode =
              purpose === 'restore'
                ? await restorePortablePiiLogValues(pii)
                : await verifyPortablePiiLogValues(pii);
            if (mode === 'external') {
              if (purpose === 'restore')
                await ports.restorePhase8Envelope(context, datasetId, source, row.rowJson);
              else if (!(await ports.verifyPhase8Envelope(context, datasetId, source, row.rowJson)))
                invalid();
            }
          } else if (datasetId === 'core.totp_credentials') {
            if (purpose === 'restore') await restorePortableTotpSecret(common);
            else await verifyPortableTotpSecret(common);
          } else if (purpose === 'restore') await restorePortableOperationalLogDetail(common);
          else await verifyPortableOperationalLogDetail(common);
        } else if (purpose === 'restore')
          await ports.restorePhase8Envelope(context, datasetId, source, row.rowJson);
        else if (!(await ports.verifyPhase8Envelope(context, datasetId, source, row.rowJson)))
          invalid();
      })
    );
    context.signal.throwIfAborted();
    if (exhausted) return advance(datasetId, purpose);
    return { cursor: encode({ ...cursor, sourceCursor }), done: false };
  };
  return {
    restoreOtherStores: (
      context: TenantBackupStepContext,
      planDigest: string,
      cursor: string | null
    ) => run(context, planDigest, cursor, 'restore'),
    verifyOtherStores: (
      context: TenantBackupStepContext,
      planDigest: string,
      cursor: string | null
    ) => run(context, planDigest, cursor, 'verify'),
  };
}
