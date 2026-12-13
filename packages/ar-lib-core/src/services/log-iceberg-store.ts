import {
  logIcebergRestoreVisibleSql,
  logIcebergRestoreWriteGuard,
  filterLogIcebergRestoreRecords,
} from './log-iceberg-restore-hold';
import {
  assertLogArchiveRecord,
  type LogArchiveRecord,
} from '@authrim/ar-lib-logging/iceberg/schema';
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { logIcebergDbNow } from './log-iceberg-lease';
import {
  filterUnErasedLogIcebergRecords,
  assertLogIcebergPiiSubject,
} from './log-iceberg-erasure-filter';

const PART_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;
/** Staged heads a counting page holds (headers are at most 16 KiB each). */
export const LOG_ICEBERG_STAGING_COUNT_PAGE = 512;
/**
 * Bytes (stored body and header) one newest-first page of staged rows may hold. Below the 4 MiB the
 * read path allows a set of records, so a page that was cut here always passes it.
 */
export const LOG_ICEBERG_STAGING_PAGE_BYTES = 3 * 1024 * 1024;

export interface LogIcebergTenantScope {
  tenantId: string;
  tenantKey: string;
  sourceDataset: string;
  now: number;
  fromMs?: number;
  toMs?: number;
  eventId?: string;
}
const encoder = new TextEncoder();

/** Source-owned static SQL; request values belong only in params. */
export interface LogIcebergSqlGuard {
  where: string;
  params: unknown[];
}
export function logIcebergGuard(guard?: LogIcebergSqlGuard): { sql: string; params: unknown[] } {
  if (!guard) return { sql: '', params: [] };
  if (
    typeof guard.where !== 'string' ||
    !guard.where.trim() ||
    guard.where.length > 8192 ||
    !Array.isArray(guard.params) ||
    guard.params.length > 100
  )
    throw new Error('log_iceberg_sql_guard_invalid');
  return { sql: ` AND (${guard.where})`, params: [...guard.params] };
}

export interface LogIcebergStagedHead {
  id: string;
  publication_id: string | null;
  tenant_id: string;
  tenant_key: string;
  source_dataset: string;
  event_id: string;
  storage_generation: string;
  event_at: number;
  ingested_at: number;
  expires_at: number | null;
  payload_hmac: string;
  envelope_digest: string;
  header_json: string;
  body_bytes: number;
  part_count: number;
  batch_id: string | null;
}

export async function logIcebergDigest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function logIcebergRecordId(
  record: Pick<LogArchiveRecord, 'tenant_key' | 'source_dataset' | 'event_id'>
): Promise<string> {
  return logIcebergDigest(
    JSON.stringify([record.tenant_key, record.source_dataset, record.event_id])
  );
}

export function logIcebergEventReceiptId(recordId: string): string {
  return `event_receipt:${recordId}`;
}

/** Direct writers have NULL publication_id; Core preparations require a durable publish witness. */
export function logIcebergPublicationVisibleSql(alias = 'log_iceberg_records'): string {
  if (!/^[a-z_][a-z0-9_]*$/u.test(alias)) throw new Error('log_iceberg_sql_alias_invalid');
  return `((${alias}.publication_id IS NULL OR EXISTS(SELECT 1 FROM log_object_catalog p WHERE p.object_kind='iceberg_publication' AND p.id=${alias}.publication_id AND p.record_id=${alias}.id AND p.payload_hmac=${alias}.payload_hmac AND p.status='published')) AND ${logIcebergRestoreVisibleSql(alias)})`;
}

const STAGED_HEAD_COLUMNS =
  'id,publication_id,tenant_id,tenant_key,source_dataset,event_id,storage_generation,event_at,ingested_at,expires_at,payload_hmac,envelope_digest,header_json,body_bytes,part_count,batch_id';

/** `admin_jobs.job_type` of a hot-only tenant purge request (one row per tenant). */
export const LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE = 'log_iceberg_hot_only_purge';

export interface SqlLogIcebergRecordStoreOptions {
  /**
   * Hot-only (`AUTHRIM_LOG_ARCHIVE_HOT_ONLY`): a tenant with a hot-only purge request row,
   * requested or completed, is fenced for good. The guarded INSERTs write nothing for it, so no
   * record can be left behind a completed purge (log-iceberg-hot-only-deletion.ts). Deleted tenant
   * IDs are never reused (the tenant row stays as `deleted`, and creation refuses an existing ID).
   * Off for every other mode, whose SQL text stays as it was.
   */
  tenantPurgeFence?: boolean;
}

/** The Admin staging store is never used as a pipeline retry source or log copy. */
export class SqlLogIcebergRecordStore {
  constructor(
    readonly adapter: DatabaseAdapter,
    readonly options: SqlLogIcebergRecordStoreOptions = {}
  ) {}

  /** Whether the tenant has a hot-only purge request (requested or completed). */
  private async tenantPurgeRequested(tenantId: string): Promise<boolean> {
    return Boolean(
      await this.adapter.queryOne(
        `SELECT 1 AS present FROM admin_jobs WHERE tenant_id=? AND job_type='${LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE}' LIMIT 1`,
        [tenantId],
        { consistencyClass: 'primary_required' }
      )
    );
  }

  /** May be composed with an Admin business mutation in the same atomic batch. */
  async preparePut(
    tenantId: string,
    record: LogArchiveRecord,
    guard?: LogIcebergSqlGuard,
    publicationId?: string
  ): Promise<{ id: string; statements: PreparedStatement[] }> {
    const outer = logIcebergGuard(guard);
    const condition = {
      sql: `${outer.sql} AND ((CAST(? AS TEXT) IS NULL AND NOT EXISTS(SELECT 1 FROM log_object_catalog p WHERE p.object_kind='iceberg_publication' AND p.record_id=?)) OR EXISTS(SELECT 1 FROM log_object_catalog p WHERE p.object_kind='iceberg_publication' AND p.id=? AND p.status='prepared' AND p.tenant_id=? AND p.record_id=? AND p.payload_hmac=?))`,
      params: [] as unknown[],
    };
    assertLogArchiveRecord(record);
    if (!tenantId || tenantId.length > 256) throw new Error('log_iceberg_tenant_invalid');
    assertLogIcebergPiiSubject(record.source_dataset, record.subject_id);
    const id = await logIcebergRecordId(record);
    const receiptId = logIcebergEventReceiptId(id);
    const restoreGuard = logIcebergRestoreWriteGuard(
      {
        id,
        tenantId,
        hmac: record.payload_hmac,
        generation: record.storage_generation,
        expiresAt: record.expires_at,
      },
      // The hold is judged by the Admin database's own clock, on whichever engine it runs.
      logIcebergDbNow(this.adapter)
    );
    condition.sql += ` AND (${restoreGuard.where})`;
    condition.params = [
      ...outer.params,
      publicationId ?? null,
      id,
      publicationId ?? null,
      tenantId,
      id,
      record.payload_hmac,
      ...restoreGuard.params,
    ];
    if (this.options.tenantPurgeFence) {
      condition.sql += ` AND NOT EXISTS(SELECT 1 FROM admin_jobs WHERE tenant_id=? AND job_type='${LOG_ICEBERG_HOT_ONLY_PURGE_JOB_TYPE}')`;
      condition.params.push(tenantId);
    }
    const { detail_ciphertext: body, ...header } = record;
    // The envelope is ASCII JSON/base64; splitting cannot cut a UTF-8 code point.
    if (!/^[\x20-\x7e]+$/.test(body) || body.length > MAX_BODY_BYTES)
      throw new Error('log_iceberg_staging_body_invalid');
    const envelopeDigest = await logIcebergDigest(body);
    const headerJson = JSON.stringify(header);
    if (encoder.encode(headerJson).byteLength > 16 * 1024)
      throw new Error('log_iceberg_staging_header_too_large');
    const parts = Math.ceil(body.length / PART_BYTES);
    const partsJson = JSON.stringify(
      Array.from({ length: parts }, (_, i) => body.slice(i * PART_BYTES, (i + 1) * PART_BYTES))
    );
    const subjectId = record.source_dataset === 'pii.pii_log' ? record.subject_id : null;
    const statements: PreparedStatement[] = [
      {
        sql: `INSERT INTO log_iceberg_records(id,record_kind,tenant_id,source_dataset,event_id,state,event_at,expires_at,payload_hmac,created_at)
        SELECT ?,'event_receipt',?,?,?,'staged',CAST(? AS BIGINT),CAST(? AS BIGINT),?,CAST(? AS BIGINT)
        WHERE NOT EXISTS(SELECT 1 FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND tenant_id=? AND source_dataset=? AND subject_id=?)${condition.sql}
        ON CONFLICT(id) DO UPDATE SET state=CASE
          WHEN log_iceberg_records.record_kind='event_receipt'
            AND log_iceberg_records.tenant_id=excluded.tenant_id
            AND log_iceberg_records.source_dataset=excluded.source_dataset
            AND log_iceberg_records.payload_hmac=excluded.payload_hmac
            AND (log_iceberg_records.expires_at=excluded.expires_at OR (log_iceberg_records.expires_at IS NULL AND excluded.expires_at IS NULL))
          THEN log_iceberg_records.state ELSE NULL END`,
        params: [
          receiptId,
          tenantId,
          record.source_dataset,
          id,
          record.ingested_at,
          record.expires_at,
          record.payload_hmac,
          record.ingested_at,
          tenantId,
          record.source_dataset,
          subjectId,
          ...condition.params,
        ],
      },
      {
        sql: `INSERT INTO log_iceberg_records
        (id,record_kind,tenant_id,tenant_key,source_dataset,event_id,storage_generation,state,event_at,ingested_at,
         expires_at,payload_hmac,envelope_digest,header_json,parts_json,body_bytes,part_count,publication_id,created_at)
        SELECT ?,'record',?,?,?,?,?,'published',CAST(? AS BIGINT),CAST(? AS BIGINT),CAST(? AS BIGINT),?,?,?,?,CAST(? AS BIGINT),CAST(? AS BIGINT),?,CAST(? AS BIGINT)
        WHERE EXISTS(SELECT 1 FROM log_iceberg_records WHERE id=? AND record_kind='event_receipt' AND state='staged')
          AND NOT EXISTS(SELECT 1 FROM log_iceberg_governance WHERE governance_kind='subject_erasure' AND tenant_id=? AND source_dataset=? AND subject_id=?)${condition.sql}
        ON CONFLICT(id) DO UPDATE SET state=CASE
          WHEN log_iceberg_records.record_kind='record'
            AND log_iceberg_records.tenant_id=excluded.tenant_id
            AND log_iceberg_records.tenant_key=excluded.tenant_key
            AND log_iceberg_records.source_dataset=excluded.source_dataset
            AND log_iceberg_records.event_id=excluded.event_id
            AND log_iceberg_records.payload_hmac=excluded.payload_hmac
            AND (log_iceberg_records.publication_id=excluded.publication_id OR (log_iceberg_records.publication_id IS NULL AND excluded.publication_id IS NULL))
          THEN log_iceberg_records.state ELSE NULL END`,
        params: [
          id,
          tenantId,
          record.tenant_key,
          record.source_dataset,
          record.event_id,
          record.storage_generation,
          record.event_at,
          record.ingested_at,
          record.expires_at,
          record.payload_hmac,
          envelopeDigest,
          headerJson,
          partsJson,
          body.length,
          parts,
          publicationId ?? null,
          record.ingested_at,
          receiptId,
          tenantId,
          record.source_dataset,
          subjectId,
          ...condition.params,
        ],
      },
    ];
    return { id, statements };
  }

  async put(
    tenantId: string,
    record: LogArchiveRecord,
    publicationId?: string,
    beforeStatements: PreparedStatement[] = []
  ): Promise<void> {
    if (!(await filterUnErasedLogIcebergRecords(this.adapter, tenantId, [record])).length) return;
    const { id, statements } = await this.preparePut(tenantId, record, undefined, publicationId);
    const receiptId = logIcebergEventReceiptId(id);
    try {
      await this.adapter.batch([...beforeStatements, ...statements]);
    } catch (error) {
      const saved = await this.adapter.queryOne<{ payload_hmac: string | null }>(
        `SELECT payload_hmac FROM log_iceberg_records WHERE record_kind='record' AND id=?`,
        [id],
        { consistencyClass: 'primary_required' }
      );
      if (saved && saved.payload_hmac !== record.payload_hmac)
        throw new Error('log_iceberg_event_id_collision');
      const byEvent = await this.adapter.queryOne<{ payload_hmac: string | null }>(
        `SELECT payload_hmac FROM log_iceberg_records WHERE record_kind='record' AND tenant_key=? AND source_dataset=? AND event_id=?`,
        [record.tenant_key, record.source_dataset, record.event_id],
        { consistencyClass: 'primary_required' }
      );
      if (byEvent && byEvent.payload_hmac !== record.payload_hmac)
        throw new Error('log_iceberg_event_id_collision');
      const receipt = await this.adapter.queryOne<{ payload_hmac: string | null }>(
        `SELECT payload_hmac FROM log_iceberg_records WHERE record_kind='event_receipt' AND id=?`,
        [receiptId],
        { consistencyClass: 'primary_required' }
      );
      if (receipt && receipt.payload_hmac !== record.payload_hmac)
        throw new Error('log_iceberg_event_id_collision');
      throw error;
    }
    const saved = await this.adapter.queryOne<LogIcebergStagedHead>(
      `SELECT ${STAGED_HEAD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND id=?`,
      [id],
      { consistencyClass: 'primary_required' }
    );
    if (!saved) {
      if (!(await filterUnErasedLogIcebergRecords(this.adapter, tenantId, [record])).length) return;
      // A purged tenant's record is dropped, as an erased subject's is.
      if (this.options.tenantPurgeFence && (await this.tenantPurgeRequested(tenantId))) return;
      const receipt = await this.adapter.queryOne<{
        payload_hmac: string | null;
        tenant_id: string;
        source_dataset: string;
        state: string;
      }>(
        `SELECT payload_hmac,tenant_id,source_dataset,state FROM log_iceberg_records WHERE record_kind='event_receipt' AND id=?`,
        [receiptId],
        { consistencyClass: 'primary_required' }
      );
      if (
        receipt?.state === 'published' &&
        receipt.payload_hmac === record.payload_hmac &&
        receipt.tenant_id === tenantId &&
        receipt.source_dataset === record.source_dataset
      )
        return;
    }
    // Identical content with a fresh encryption nonce is a retry, never an overwrite.
    if (
      !saved ||
      saved.tenant_id !== tenantId ||
      saved.tenant_key !== record.tenant_key ||
      saved.source_dataset !== record.source_dataset ||
      saved.event_id !== record.event_id ||
      saved.payload_hmac !== record.payload_hmac ||
      saved.publication_id !== (publicationId ?? null)
    )
      throw new Error('log_iceberg_event_id_collision');
  }

  /** A missing source may have been committed/deleted concurrently. The caller
   * must subsequently load a fresh cold snapshot and the source-delete watermark. */
  async read(
    heads: readonly LogIcebergStagedHead[],
    options?: { restoreOperationId: string }
  ): Promise<LogArchiveRecord[]> {
    let total = 0;
    for (const head of heads) {
      if (
        head.publication_id &&
        !(await this.adapter.queryOne(
          `SELECT id FROM log_object_catalog WHERE object_kind='iceberg_publication' AND id=? AND record_id=? AND payload_hmac=? AND status='published'`,
          [head.publication_id, head.id, head.payload_hmac],
          { consistencyClass: 'primary_required' }
        ))
      )
        throw new Error('log_iceberg_publication_not_published');
      if (
        !Number.isSafeInteger(head.body_bytes) ||
        head.body_bytes < 1 ||
        head.body_bytes > MAX_BODY_BYTES ||
        !Number.isSafeInteger(head.part_count) ||
        head.part_count < 1 ||
        head.part_count > 64
      )
        throw new Error('log_iceberg_staging_invalid');
      total += head.body_bytes;
      if (total > MAX_READ_BYTES) throw new Error('log_iceberg_staging_budget_exceeded');
    }
    const records: LogArchiveRecord[] = [];
    for (const head of heads) {
      const current = await this.adapter.queryOne<{ parts_json: string | null }>(
        `SELECT parts_json FROM log_iceberg_records WHERE record_kind='record' AND id=?`,
        [head.id],
        { consistencyClass: 'primary_required' }
      );
      if (!current) continue;
      if (typeof current.parts_json !== 'string')
        throw new Error('log_iceberg_staging_parts_missing');
      const rawParts = JSON.parse(current.parts_json) as unknown;
      if (!Array.isArray(rawParts) || rawParts.length !== head.part_count)
        throw new Error('log_iceberg_staging_parts_missing');
      if (
        rawParts.some(
          (part) => typeof part !== 'string' || part.length < 1 || part.length > PART_BYTES
        )
      )
        throw new Error('log_iceberg_staging_parts_invalid');
      const body = (rawParts as string[]).join('');
      if (
        body.length !== head.body_bytes ||
        (await logIcebergDigest(body)) !== head.envelope_digest
      )
        throw new Error('log_iceberg_staging_digest_mismatch');
      const header = JSON.parse(head.header_json) as unknown;
      if (!header || typeof header !== 'object' || Array.isArray(header))
        throw new Error('log_iceberg_staging_invalid');
      const record = { ...header, detail_ciphertext: body };
      assertLogArchiveRecord(record);
      if (
        record.tenant_key !== head.tenant_key ||
        record.source_dataset !== head.source_dataset ||
        record.event_id !== head.event_id ||
        record.payload_hmac !== head.payload_hmac ||
        record.storage_generation !== head.storage_generation ||
        record.event_at !== head.event_at ||
        record.ingested_at !== head.ingested_at ||
        record.expires_at !== head.expires_at ||
        (await logIcebergRecordId(record)) !== head.id
      )
        throw new Error('log_iceberg_staging_scope_mismatch');
      records.push(record);
    }
    return filterLogIcebergRestoreRecords(
      this.adapter,
      records.map((record) => {
        const head = heads.find(
          (value) =>
            value.event_id === record.event_id &&
            value.tenant_key === record.tenant_key &&
            value.source_dataset === record.source_dataset
        );
        if (!head) throw new Error('log_iceberg_staging_scope_mismatch');
        return { id: head.id, tenantId: head.tenant_id, record };
      }),
      options?.restoreOperationId
    );
  }

  private tenantScope(input: LogIcebergTenantScope): { conditions: string[]; params: unknown[] } {
    if (
      !input.tenantId ||
      !input.tenantKey ||
      !input.sourceDataset ||
      !Number.isSafeInteger(input.now)
    )
      throw new Error('log_iceberg_staging_scope_invalid');
    const conditions = [
      "record_kind='record'",
      'tenant_id=?',
      logIcebergPublicationVisibleSql(),
      'tenant_key=?',
      'source_dataset=?',
      '(expires_at IS NULL OR expires_at>?)',
    ];
    const params: unknown[] = [input.tenantId, input.tenantKey, input.sourceDataset, input.now];
    if (input.eventId !== undefined) {
      if (!input.eventId || input.eventId.length > 256)
        throw new Error('log_iceberg_staging_scope_invalid');
      conditions.push('event_id=?');
      params.push(input.eventId);
    }
    for (const [value, comparison] of [
      [input.fromMs, '>='],
      [input.toMs, '<='],
    ] as const) {
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value < 0)
        throw new Error('log_iceberg_staging_window_invalid');
      conditions.push(`event_at${comparison}?`);
      params.push(value);
    }
    return { conditions, params };
  }

  /**
   * The tenant's staged rows newest first, in pages of `LOG_ICEBERG_STAGING_COUNT_PAGE`, as records
   * whose detail is a placeholder: no body is read, so a count is not bound by the read budget of
   * `readTenant`. Each page passes the restore-hold filter as a read does. The visitor returns false
   * to stop; a stream of more than 1,000 pages is a budget failure.
   */
  async countTenant(
    input: LogIcebergTenantScope,
    onRecords: (rows: readonly LogArchiveRecord[]) => Promise<boolean | void> | boolean | void
  ): Promise<void> {
    const scope = this.tenantScope(input);
    let cursor: { event_at: number; id: string } | undefined;
    for (let page = 0; page < 1000; page++) {
      const conditions = [...scope.conditions];
      const params = [...scope.params];
      if (cursor) {
        conditions.push('(event_at<? OR (event_at=? AND id<?))');
        params.push(cursor.event_at, cursor.event_at, cursor.id);
      }
      const heads = await this.adapter.query<
        Omit<
          LogIcebergStagedHead,
          'publication_id' | 'envelope_digest' | 'body_bytes' | 'part_count' | 'batch_id'
        >
      >(
        `SELECT id,tenant_id,tenant_key,source_dataset,event_id,storage_generation,event_at,ingested_at,expires_at,payload_hmac,header_json
         FROM log_iceberg_records WHERE ${conditions.join(' AND ')}
         ORDER BY event_at DESC,id DESC LIMIT ${LOG_ICEBERG_STAGING_COUNT_PAGE}`,
        params,
        { consistencyClass: 'primary_required' }
      );
      if (heads.length === 0) return;
      const entries: { id: string; tenantId: string; record: LogArchiveRecord }[] = [];
      for (const head of heads) {
        if (typeof head.header_json !== 'string' || head.header_json.length > 16 * 1024)
          throw new Error('log_iceberg_staging_invalid');
        const header = JSON.parse(head.header_json) as unknown;
        if (!header || typeof header !== 'object' || Array.isArray(header))
          throw new Error('log_iceberg_staging_invalid');
        const record = { ...header, detail_ciphertext: 'position-only' };
        assertLogArchiveRecord(record);
        if (
          record.tenant_key !== head.tenant_key ||
          record.source_dataset !== head.source_dataset ||
          record.event_id !== head.event_id ||
          record.payload_hmac !== head.payload_hmac ||
          record.storage_generation !== head.storage_generation ||
          record.event_at !== head.event_at ||
          record.ingested_at !== head.ingested_at ||
          record.expires_at !== head.expires_at
        )
          throw new Error('log_iceberg_staging_scope_mismatch');
        entries.push({ id: head.id, tenantId: head.tenant_id, record });
      }
      const visible = await filterLogIcebergRestoreRecords(this.adapter, entries);
      if ((await onRecords(visible)) === false) return;
      if (heads.length < LOG_ICEBERG_STAGING_COUNT_PAGE) return;
      const last = heads[heads.length - 1];
      cursor = { event_at: last.event_at, id: last.id };
    }
    throw new Error('log_iceberg_staging_budget_exceeded');
  }

  /**
   * One newest-first page of the tenant's staged rows, bodies included, cut by an exact position:
   * `(event_at, event_id)` descending, which is a total order because one identity is stored once
   * (`ux_log_iceberg_records_event`). Unlike `readTenant` this never fails on the size of the scope:
   * the page ends at `limit` rows or at `LOG_ICEBERG_STAGING_PAGE_BYTES`, whichever comes first, and
   * always holds at least one row. `last` is the last row read, also when the restore-hold filter
   * dropped it, so the next page starts strictly after it.
   *
   * `ordered` is false when an event id holds a character outside ASCII: SQL orders ids by byte, a
   * caller's own engine may not, so the caller must not cut by this position.
   */
  async readTenantNewestFirst(
    input: Omit<LogIcebergTenantScope, 'eventId'> & {
      limit: number;
      after?: { at: number; id: string };
    }
  ): Promise<{
    records: LogArchiveRecord[];
    hasMore: boolean;
    last?: { at: number; id: string };
    ordered: boolean;
    /** The byte ceiling ended the page before `limit` rows: asking for more rows will not help. */
    byteCut: boolean;
  }> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)
      throw new Error('log_iceberg_staging_scope_invalid');
    const { conditions, params } = this.tenantScope(input);
    if (input.after) {
      if (
        !Number.isSafeInteger(input.after.at) ||
        input.after.at < 0 ||
        typeof input.after.id !== 'string' ||
        input.after.id.length > 256
      )
        throw new Error('log_iceberg_staging_scope_invalid');
      conditions.push('(event_at<? OR (event_at=? AND event_id<?))');
      params.push(input.after.at, input.after.at, input.after.id);
    }
    const found = await this.adapter.query<LogIcebergStagedHead>(
      `SELECT ${STAGED_HEAD_COLUMNS} FROM log_iceberg_records WHERE ${conditions.join(' AND ')}
       ORDER BY event_at DESC,event_id DESC LIMIT ${input.limit + 1}`,
      params,
      { consistencyClass: 'primary_required' }
    );
    const heads: LogIcebergStagedHead[] = [];
    let bytes = 0;
    let byteCut = false;
    for (const head of found.slice(0, input.limit)) {
      if (
        !Number.isSafeInteger(head.body_bytes) ||
        head.body_bytes < 1 ||
        head.body_bytes > MAX_BODY_BYTES ||
        typeof head.header_json !== 'string' ||
        head.header_json.length < 1 ||
        head.header_json.length > 16 * 1024 ||
        typeof head.event_id !== 'string'
      )
        throw new Error('log_iceberg_staging_invalid');
      // UTF-8 bytes, as the read path measures a set of records (a header may hold any script).
      bytes += head.body_bytes + encoder.encode(head.header_json).byteLength;
      if (heads.length > 0 && bytes > LOG_ICEBERG_STAGING_PAGE_BYTES) {
        byteCut = true;
        break;
      }
      heads.push(head);
    }
    const lastHead = heads[heads.length - 1];
    return {
      records: await this.read(heads),
      hasMore: found.length > heads.length,
      byteCut,
      ...(lastHead ? { last: { at: lastHead.event_at, id: lastHead.event_id } } : {}),
      // eslint-disable-next-line no-control-regex
      ordered: heads.every((head) => /^[\x00-\x7f]*$/.test(head.event_id)),
    };
  }

  async readTenant(input: LogIcebergTenantScope): Promise<LogArchiveRecord[]> {
    const { conditions, params } = this.tenantScope(input);
    const sizes = await this.adapter.query<{
      id: string;
      body_bytes: number;
      header_bytes: number;
    }>(
      `SELECT id,body_bytes,length(header_json) AS header_bytes
       FROM log_iceberg_records WHERE ${conditions.join(' AND ')}
       ORDER BY event_at DESC,id DESC LIMIT 10001`,
      params,
      { consistencyClass: 'primary_required' }
    );
    if (sizes.length > 10000) throw new Error('log_iceberg_staging_budget_exceeded');
    let bytes = 0;
    for (const size of sizes) {
      if (
        !Number.isSafeInteger(size.body_bytes) ||
        size.body_bytes < 1 ||
        !Number.isSafeInteger(size.header_bytes) ||
        size.header_bytes < 1 ||
        size.header_bytes > 16 * 1024
      )
        throw new Error('log_iceberg_staging_invalid');
      bytes += size.body_bytes + size.header_bytes;
      if (bytes > MAX_READ_BYTES) throw new Error('log_iceberg_staging_budget_exceeded');
    }
    const heads: LogIcebergStagedHead[] = [];
    for (let i = 0; i < sizes.length; i += 24) {
      const ids = sizes.slice(i, i + 24).map(({ id }) => id);
      heads.push(
        ...(await this.adapter.query<LogIcebergStagedHead>(
          `SELECT ${STAGED_HEAD_COLUMNS} FROM log_iceberg_records WHERE record_kind='record' AND tenant_id=? AND tenant_key=? AND source_dataset=?
         AND id IN (${ids.map(() => '?').join(',')})`,
          [input.tenantId, input.tenantKey, input.sourceDataset, ...ids],
          { consistencyClass: 'primary_required' }
        ))
      );
    }
    return this.read(heads);
  }
}
