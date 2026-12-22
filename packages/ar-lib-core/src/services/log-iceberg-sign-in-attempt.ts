import { ensureDatabaseAdapter, type DatabaseAdapter } from '../db';
import { LOG_ICEBERG_DB_NOW, logIcebergDbNow } from './log-iceberg-lease';
import type { LogArchiveRecord } from '@authrim/ar-lib-logging/iceberg/schema';
import type { LogIcebergConfig } from './log-iceberg-config';
import { createLogIcebergKeyResolver } from './log-iceberg-keys';
import {
  decryptLogIcebergRecord,
  logIcebergCanonicalJson,
  logIcebergContentDigest,
} from './log-iceberg-record';
import { decodeLogIcebergRow, type LogIcebergSqlRow } from './log-iceberg-row-codec';
import { LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE, SqlLogIcebergRecordStore } from './log-iceberg-store';
import {
  prepareLogIcebergRetentionScope,
  shouldDeferLogIcebergRetentionScope,
} from './log-iceberg-retention-scope';
import {
  logIcebergOutboxStatement,
  type LogArchiveWriteServiceBinding,
  type LogIcebergRuntimeEnv,
} from './log-iceberg-runtime';

export interface SignInAttemptLogReservation {
  tenantId: string;
  eventId: string;
  failedAt: number;
  logicalHmac: string;
}
export interface SignInAttemptLogCommit {
  tenantId: string;
  eventId: string;
  record: LogArchiveRecord;
}
const DATASET = 'core.flow_audit_events';
function scope(tenantId: string, eventId: string) {
  if (!tenantId || tenantId.length > 256 || !/^sia:v1:[a-f0-9]{64}$/u.test(eventId))
    throw new Error('log_sign_in_attempt_scope_invalid');
}
function timestamp(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER / 1000)
    throw new Error('log_sign_in_attempt_timestamp_invalid');
}

/** A small reservation fixes identity and first failure time without copying the log body. */
export function signInAttemptLogLogicalHmac(
  env: LogIcebergRuntimeEnv,
  input: {
    tenantId: string;
    eventId: string;
    row: LogIcebergSqlRow;
  }
): Promise<string> {
  scope(input.tenantId, input.eventId);
  const { created_at: _createdAt, ...row } = input.row;
  return logIcebergContentDigest(
    logIcebergCanonicalJson(row),
    createLogIcebergKeyResolver(env)().contentHmacKeyHex,
    {
      domain: 'authrim.sign-in-attempt-receipt.v1',
      tenant_id: input.tenantId,
      event_id: input.eventId,
    }
  );
}

export function logIcebergSignInAttemptReceiptId(tenantId: string, eventId: string): string {
  return `signin_receipt:${tenantId}:${eventId}`;
}

export function createSignInAttemptLogPort(
  env: LogIcebergRuntimeEnv,
  config: LogIcebergConfig,
  writer: Pick<
    LogArchiveWriteServiceBinding,
    'resolveTenantKey' | 'preparePipelineReferences' | 'dispatchPipelineReferences'
  >
) {
  const admin = () => {
    if (!env.DB_ADMIN) throw new Error('log_sign_in_attempt_admin_database_required');
    return ensureDatabaseAdapter(env.DB_ADMIN, 'log-sign-in-attempt');
  };
  return {
    async reserveSignInAttempt(input: SignInAttemptLogReservation): Promise<{ failedAt: number }> {
      input = { ...input };
      scope(input.tenantId, input.eventId);
      timestamp(input.failedAt);
      if (!/^[a-f0-9]{64}$/u.test(input.logicalHmac))
        throw new Error('log_sign_in_attempt_digest_invalid');
      const receiptId = logIcebergSignInAttemptReceiptId(input.tenantId, input.eventId);
      const conflict = `ON CONFLICT(id) DO UPDATE SET state=CASE
          WHEN log_iceberg_records.record_kind='sign_in_attempt_receipt'
            AND log_iceberg_records.tenant_id=excluded.tenant_id
            AND log_iceberg_records.event_id=excluded.event_id
            AND log_iceberg_records.logical_hmac=excluded.logical_hmac
          THEN log_iceberg_records.state ELSE NULL END`;
      const values = [
        receiptId,
        input.tenantId,
        input.eventId,
        input.failedAt,
        input.logicalHmac,
        input.failedAt,
      ];
      // Hot-only: a tenant with a hot-only purge request (requested or completed) is fenced for
      // good, as the record writes are (log-iceberg-store.ts `tenantPurgeFence`), so no row of a
      // purged tenant is created here either. Every other mode keeps its statement as it was.
      const fenced = config.hotOnly === true;
      if (fenced)
        await admin().execute(
          `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,source_dataset,event_id,state,event_at,logical_hmac,payload_hmac,created_at)
        SELECT ?,'sign_in_attempt_receipt',?,'sign_in_attempt',?,'reserved',CAST(? AS BIGINT),?,NULL,CAST(? AS BIGINT)
        WHERE NOT EXISTS(SELECT 1 FROM admin_jobs WHERE tenant_id=? AND job_type='${LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE}')
        ${conflict}`,
          [...values, input.tenantId]
        );
      else
        await admin().execute(
          `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,source_dataset,event_id,state,event_at,logical_hmac,payload_hmac,created_at)
        VALUES(?,'sign_in_attempt_receipt',?,'sign_in_attempt',?,'reserved',?,?,NULL,?)
        ${conflict}`,
          values
        );
      const saved = await admin().queryOne<{ failed_at: number; logical_hmac: string | null }>(
        `SELECT event_at AS failed_at,logical_hmac FROM log_iceberg_records WHERE record_kind='sign_in_attempt_receipt' AND tenant_id=? AND event_id=?`,
        [input.tenantId, input.eventId],
        { consistencyClass: 'primary_required' }
      );
      if (
        !saved &&
        fenced &&
        (await admin().queryOne(
          `SELECT 1 AS present FROM admin_jobs WHERE tenant_id=? AND job_type='${LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE}' LIMIT 1`,
          [input.tenantId],
          { consistencyClass: 'primary_required' }
        ))
      )
        throw new Error('log_sign_in_attempt_tenant_purged');
      if (!saved || saved.logical_hmac !== input.logicalHmac)
        throw new Error('sign_in_attempt_event_id_collision');
      timestamp(saved.failed_at);
      return { failedAt: saved.failed_at };
    },
    async commitSignInAttempt(input: SignInAttemptLogCommit): Promise<void> {
      input = { ...input, record: { ...input.record } };
      scope(input.tenantId, input.eventId);
      const record = input.record;
      if (
        record.event_id !== input.eventId ||
        record.source_dataset !== DATASET ||
        record.storage_generation !== config.generation ||
        record.expires_at !== null ||
        record.log_type !== 'normal' ||
        record.ingested_at < config.activatedAt
      )
        throw new Error('log_sign_in_attempt_record_invalid');
      const receiptId = logIcebergSignInAttemptReceiptId(input.tenantId, input.eventId);
      const receipt = await admin().queryOne<{
        failed_at: number;
        logical_hmac: string | null;
        payload_hmac: string | null;
        state: string;
      }>(
        `SELECT event_at AS failed_at,logical_hmac,payload_hmac,state FROM log_iceberg_records WHERE record_kind='sign_in_attempt_receipt' AND tenant_id=? AND event_id=?`,
        [input.tenantId, input.eventId],
        { consistencyClass: 'primary_required' }
      );
      if (!receipt || !receipt.logical_hmac)
        throw new Error('log_sign_in_attempt_reservation_required');
      timestamp(receipt.failed_at);
      const keys = createLogIcebergKeyResolver(env);
      const body = await decryptLogIcebergRecord(
        record,
        {
          tenantKey: await writer.resolveTenantKey(input.tenantId),
          sourceDataset: DATASET,
          eventId: input.eventId,
        },
        async (version) => keys(version)
      );
      const row = decodeLogIcebergRow(body, input.tenantId, input.eventId);
      if (
        row.created_at !== receipt.failed_at ||
        record.event_at !== receipt.failed_at * 1000 ||
        row.event_type !== 'flow.sign_in_attempt.failed' ||
        row.user_id !== null ||
        receipt.logical_hmac !== (await signInAttemptLogLogicalHmac(env, { ...input, row })) ||
        (receipt.payload_hmac !== null && receipt.payload_hmac !== record.payload_hmac)
      )
        throw new Error('sign_in_attempt_event_id_collision');
      const refs =
        config.mode === 'pipeline'
          ? await writer.preparePipelineReferences({
              tenantId: input.tenantId,
              storageGeneration: config.generation,
              records: [record],
            })
          : [];
      const committedReceipt = {
        where: `EXISTS(SELECT 1 FROM log_iceberg_records WHERE record_kind='sign_in_attempt_receipt' AND tenant_id=? AND event_id=? AND state='committed' AND logical_hmac=? AND event_at=? AND payload_hmac=?)`,
        params: [
          input.tenantId,
          input.eventId,
          receipt.logical_hmac,
          receipt.failed_at,
          record.payload_hmac,
        ],
      };
      const a = admin();
      const dbNow =
        typeof (a as Partial<DatabaseAdapter>).getType === 'function'
          ? logIcebergDbNow(a)
          : LOG_ICEBERG_DB_NOW;
      const scopes = shouldDeferLogIcebergRetentionScope(env, config)
        ? []
        : await prepareLogIcebergRetentionScope(
            config,
            { tenantId: input.tenantId, tenantKey: record.tenant_key, sourceDataset: DATASET },
            committedReceipt,
            dbNow
          );
      const statements =
        config.mode === 'scheduled'
          ? (
              await new SqlLogIcebergRecordStore(admin(), {
                tenantPurgeFence: config.hotOnly === true,
              }).preparePut(input.tenantId, record, committedReceipt)
            ).statements
          : refs.map((ref) =>
              logIcebergOutboxStatement(input.tenantId, ref, Date.now(), committedReceipt)
            );
      const result = await admin().batch([
        {
          sql: `UPDATE log_iceberg_records SET state=CASE
            WHEN logical_hmac=? AND event_at=? AND (payload_hmac IS NULL OR payload_hmac=?) THEN 'committed' ELSE NULL END,
            payload_hmac=CASE
            WHEN logical_hmac=? AND event_at=? AND (payload_hmac IS NULL OR payload_hmac=?) THEN ? ELSE NULL END
          WHERE id=? AND record_kind='sign_in_attempt_receipt' AND tenant_id=? AND event_id=?`,
          params: [
            receipt.logical_hmac,
            receipt.failed_at,
            record.payload_hmac,
            receipt.logical_hmac,
            receipt.failed_at,
            record.payload_hmac,
            record.payload_hmac,
            receiptId,
            input.tenantId,
            input.eventId,
          ],
        },
        ...statements,
        ...scopes,
      ]);
      if (result[0]?.rowsAffected !== 1) throw new Error('log_sign_in_attempt_reservation_changed');
      if (refs.length)
        await writer.dispatchPipelineReferences({ tenantId: input.tenantId, references: refs });
    },
  };
}
