import {
  LOG_ARCHIVE_EQUALS_FIELDS,
  LOG_ARCHIVE_FIELDS,
  assertLogArchiveRecord,
  type LogArchiveEquals,
  type LogArchiveRecord,
} from './schema.js';
import { isLogArchiveTenantKey } from './tenant-bucket.js';
import { IcebergBudgetError } from './types.js';

/**
 * Reads the archive through R2 SQL instead of opening Parquet files in the Worker.
 *
 * R2 SQL always reads the table's current snapshot: a snapshot cannot be named. Paging therefore
 * cuts pages by an exact `(event_at, event_id)` position only (see `readR2SqlNewestFirst`), and the
 * caller reports the result as eventually consistent. Every row is re-checked against the tenant
 * and dataset that were asked for before it leaves this module.
 */

export type R2SqlFailure =
  | 'auth'
  | 'rate_limited'
  | 'timeout'
  | 'rejected'
  | 'unavailable'
  | 'response_invalid';

/** A fixed reason only: neither the query, the token nor the response body is ever echoed. */
export class R2SqlError extends Error {
  constructor(
    readonly reason: R2SqlFailure,
    readonly status?: number
  ) {
    super(`r2_sql_${reason}`);
  }
}

/** Position paging cannot be exact here; the caller reads the window instead. */
export class R2SqlOrderUnsupportedError extends Error {
  constructor() {
    super('r2_sql_order_unsupported');
  }
}

export interface R2SqlClientOptions {
  accountId: string;
  bucket: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
/** A larger answer is refused before it is parsed, so a few huge rows cannot exhaust the Worker. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** R2 SQL accepts at most this value in LIMIT. */
export const R2_SQL_MAX_LIMIT = 10_000;

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new R2SqlError('response_invalid');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Not awaited: a cancel that never settles would hang the request (see catalog.ts).
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
      throw new R2SqlError('response_invalid');
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}
const ACCOUNT_ID = /^[a-f0-9]{32}$/u;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;

export class R2SqlClient {
  private readonly url: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: R2SqlClientOptions) {
    // The token is sent to this URL, so it is built only from validated parts.
    if (
      !ACCOUNT_ID.test(options.accountId) ||
      !BUCKET.test(options.bucket) ||
      !options.token.trim()
    )
      throw new Error('r2_sql_configuration_invalid');
    this.url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${options.accountId}/basin-sql/query/${options.bucket}`;
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Runs one read-only query and returns its rows. */
  async query(sql: string): Promise<Record<string, unknown>[]> {
    let response: Response;
    // Called as a plain function: the native `fetch` throws when invoked as a method of another object.
    const fetcher = this.fetcher;
    try {
      response = await fetcher(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.token.trim()}`,
          'Content-Type': 'application/json',
          // The service's firewall refuses requests without a User-Agent.
          'User-Agent': 'authrim-log-archive-reader',
        },
        body: JSON.stringify({ query: sql }),
        // A redirect would carry the token and the query to another host.
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      throw new R2SqlError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unavailable'
      );
    }
    if (response.status >= 300 && response.status < 400)
      throw new R2SqlError('rejected', response.status);
    if (response.status === 401 || response.status === 403)
      throw new R2SqlError('auth', response.status);
    if (response.status === 429) throw new R2SqlError('rate_limited', 429);
    if (response.status === 408 || response.status === 504)
      throw new R2SqlError('timeout', response.status);
    if (response.status >= 500) throw new R2SqlError('unavailable', response.status);
    if (response.status >= 400) throw new R2SqlError('rejected', response.status);
    let body: unknown;
    try {
      body = JSON.parse(await readBounded(response, MAX_RESPONSE_BYTES));
    } catch (error) {
      if (error instanceof R2SqlError) throw error;
      const name = error instanceof Error ? error.name : '';
      throw new R2SqlError(
        name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'response_invalid'
      );
    }
    const rows = (body as { success?: unknown; result?: { rows?: unknown } } | null)?.result?.rows;
    if ((body as { success?: unknown } | null)?.success !== true || !Array.isArray(rows))
      throw new R2SqlError('response_invalid');
    return rows as Record<string, unknown>[];
  }
}

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/u;
const COLUMNS = LOG_ARCHIVE_FIELDS.map((field) => field.name).join(', ');

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A string literal. Control characters have no place in an identifier or filter value. */
export function r2SqlString(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value))
    throw new Error('r2_sql_literal_invalid');
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * A string expression for an event id, which the writer lets contain control characters (a plain
 * literal cannot). Those are spelled with `chr()` and joined with `||`; NUL has no spelling.
 */
export function r2SqlIdExpression(value: string): string {
  if (typeof value !== 'string' || value.includes('\u0000'))
    throw new Error('r2_sql_literal_invalid');
  if (!hasControlCharacter(value)) return r2SqlString(value);
  const parts: string[] = [];
  let plain = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      if (plain) parts.push(r2SqlString(plain));
      plain = '';
      parts.push(`chr(${code})`);
    } else plain += char;
  }
  if (plain) parts.push(r2SqlString(plain));
  return `(${parts.join(' || ')})`;
}

function r2SqlInteger(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('r2_sql_literal_invalid');
  return String(value);
}

/**
 * The cold table stores `event_at` as a timestamptz, the hot table as a long. This is the ONE place
 * that spells an `event_at` instant in SQL and reads one back. The timestamp spelling
 * (`TIMESTAMP '...Z'`) and the accepted response shapes are NOT yet verified against the real
 * service: a change after that check belongs here and nowhere else.
 */
export function r2SqlEventAt(ms: number, cold: boolean): string {
  const value = r2SqlInteger(ms);
  if (!cold) return value;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) throw new Error('r2_sql_literal_invalid');
  return `TIMESTAMP '${date.toISOString()}'`;
}

/** An `event_at` value read from a cold row, as epoch milliseconds (a number, or an ISO-like text). */
export function r2SqlEventAtToMs(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string') throw new R2SqlError('response_invalid');
  const text = value.trim().replace(' ', 'T');
  // Without a zone the value is read as UTC, the zone the table stores.
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/u.test(text) ? text : `${text}Z`;
  const ms = Date.parse(zoned);
  if (!Number.isSafeInteger(ms)) throw new R2SqlError('response_invalid');
  return ms;
}

export interface R2SqlScope {
  client: Pick<R2SqlClient, 'query'>;
  namespace: string;
  table: string;
  tenantKey: string;
  sourceDataset: string;
  /** Inclusive lower and exclusive upper bound on `event_at` (ms). */
  eventAtFrom?: number;
  eventAtTo?: number;
  equals?: LogArchiveEquals;
  /** Rows whose `expires_at` is at or before this instant are not part of any answer. */
  nowMs?: number;
  /**
   * Set when the table is the cold one: `event_at` is a timestamptz, and the rows are partitioned by
   * `tenant_bucket`, which the query names so the service can skip other tenants' partitions.
   */
  cold?: { tenantBucket: number };
}

function whereClause(scope: R2SqlScope): string[] {
  // The tenant key is embedded in SQL, so only the exact key format is accepted.
  if (!isLogArchiveTenantKey(scope.tenantKey)) throw new Error('r2_sql_tenant_key_invalid');
  const isCold = scope.cold !== undefined;
  const conditions = [
    `tenant_key = ${r2SqlString(scope.tenantKey)}`,
    `source_dataset = ${r2SqlString(scope.sourceDataset)}`,
  ];
  if (scope.eventAtFrom !== undefined)
    conditions.push(`event_at >= ${r2SqlEventAt(scope.eventAtFrom, isCold)}`);
  if (scope.eventAtTo !== undefined)
    conditions.push(`event_at < ${r2SqlEventAt(scope.eventAtTo, isCold)}`);
  if (scope.cold) conditions.push(`tenant_bucket = ${r2SqlInteger(scope.cold.tenantBucket)}`);
  if (scope.nowMs !== undefined)
    conditions.push(`(expires_at IS NULL OR expires_at > ${r2SqlInteger(scope.nowMs)})`);
  for (const field of LOG_ARCHIVE_EQUALS_FIELDS) {
    const values = scope.equals?.[field];
    if (values === undefined) continue;
    // NUL has no SQL spelling; that column is left to the caller's own row filter.
    if (values.some((value) => value.includes('\u0000'))) continue;
    // An empty list matches no row, exactly like the Parquet reader's filter.
    conditions.push(
      values.length === 0 ? 'FALSE' : `${field} IN (${values.map(r2SqlIdExpression).join(', ')})`
    );
  }
  return conditions;
}

function tableName(scope: R2SqlScope): string {
  if (!IDENTIFIER.test(scope.namespace) || !IDENTIFIER.test(scope.table))
    throw new Error('r2_sql_identifier_invalid');
  return `${scope.namespace}.${scope.table}`;
}

const logicalKey = (row: LogArchiveRecord) =>
  JSON.stringify([row.tenant_key, row.source_dataset, row.event_id]);
const VOLATILE = new Set([
  'detail_ciphertext',
  'detail_key_version',
  'storage_generation',
  'ingested_at',
]);

/** The same row delivered twice may differ only in how it was stored; anything else is a conflict. */
function sameContent(a: LogArchiveRecord, b: LogArchiveRecord): boolean {
  return LOG_ARCHIVE_FIELDS.every(({ name }) => VOLATILE.has(name) || a[name] === b[name]);
}

/** Cold rows carry a timestamptz `event_at`; the archive record holds epoch milliseconds. */
function normalizeRow(
  raw: Record<string, unknown>,
  scope: Pick<R2SqlScope, 'cold'>
): Record<string, unknown> {
  return scope.cold ? { ...raw, event_at: r2SqlEventAtToMs(raw.event_at) } : raw;
}

function toRecords(
  rows: readonly Record<string, unknown>[],
  scope: Pick<R2SqlScope, 'tenantKey' | 'sourceDataset' | 'cold'>
): LogArchiveRecord[] {
  const byKey = new Map<string, LogArchiveRecord>();
  for (const original of rows) {
    const raw = normalizeRow(original, scope);
    assertLogArchiveRecord(raw);
    const row = raw as LogArchiveRecord;
    // Never trust the engine to have applied the scope: another tenant's row must not get through.
    if (row.tenant_key !== scope.tenantKey || row.source_dataset !== scope.sourceDataset)
      throw new R2SqlError('response_invalid');
    const key = logicalKey(row);
    const existing = byKey.get(key);
    if (!existing) byKey.set(key, row);
    else if (!sameContent(existing, row)) throw new Error('r2_sql_conflicting_duplicate');
  }
  return [...byKey.values()];
}

export interface R2SqlWindowOptions extends R2SqlScope {
  /** Required: an answer must never include rows already expired at this instant. */
  nowMs: number;
  eventIds?: readonly string[];
  /** Rows beyond this refuse the read, as the Parquet reader's row budget does. */
  maxRows: number;
}

/** Every row of one tenant and dataset in a window (all pages of the window at once). */
export async function readR2SqlWindow(options: R2SqlWindowOptions): Promise<LogArchiveRecord[]> {
  const conditions = whereClause(options);
  if (options.eventIds)
    conditions.push(
      options.eventIds.length === 0
        ? 'FALSE'
        : `event_id IN (${options.eventIds.map(r2SqlIdExpression).join(', ')})`
    );
  const rows = await options.client.query(
    `SELECT ${COLUMNS} FROM ${tableName(options)} WHERE ${conditions.join(' AND ')} LIMIT ${r2SqlInteger(R2_SQL_MAX_LIMIT)}`
  );
  // A full answer may have been cut by the service's own limit, so it cannot be called complete.
  if (rows.length >= R2_SQL_MAX_LIMIT)
    throw new IcebergBudgetError('Archive materialized row budget exceeded');
  // The row budget counts distinct events: a row delivered twice is still one row.
  const records = toRecords(rows, options);
  if (records.length > options.maxRows)
    throw new IcebergBudgetError('Archive materialized row budget exceeded');
  return records;
}

export interface R2SqlNewestFirstOptions extends R2SqlScope {
  nowMs: number;
  /** Rows wanted; one more distinct row proves `hasMore`. */
  limit: number;
  /** Last row of the previous page: only strictly older rows (by event_at, then id) follow. */
  after?: { at: number; id: string };
}

/** Physical reads are bounded separately from the logical page: duplicates cost reads, not rows. */
const MAX_NEWEST_FIRST_ATTEMPTS = 8;
const VERIFY_CHUNK = 500;
const NON_ASCII_PATTERN = /[\u0080-\u{10ffff}]/u;
/** Ids SQL cannot order or spell exactly (outside ASCII, or containing NUL). */
const NON_ASCII = {
  test: (value: string) => NON_ASCII_PATTERN.test(value) || value.includes('\u0000'),
};

/**
 * Every stored copy of the page's logical keys, wherever it sits in time. A copy that differs from
 * the page row (for example another `event_at`) would otherwise reappear on a later page unseen.
 */
async function assertCopiesAgree(
  options: R2SqlScope,
  page: readonly LogArchiveRecord[]
): Promise<void> {
  const byId = new Map(page.map((row) => [row.event_id, row]));
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += VERIFY_CHUNK) {
    const chunk = ids.slice(i, i + VERIFY_CHUNK);
    // No window, filter or expiry here: a copy that differs in any of those must be seen.
    const conditions = whereClause({
      ...options,
      eventAtFrom: undefined,
      eventAtTo: undefined,
      equals: undefined,
      nowMs: undefined,
    });
    conditions.push(`event_id IN (${chunk.map(r2SqlIdExpression).join(', ')})`);
    const rows = await options.client.query(
      `SELECT ${COLUMNS} FROM ${tableName(options)} WHERE ${conditions.join(' AND ')} LIMIT ${r2SqlInteger(R2_SQL_MAX_LIMIT)}`
    );
    if (rows.length >= R2_SQL_MAX_LIMIT)
      throw new IcebergBudgetError('Archive copy check budget exceeded');
    const seen = new Set<string>();
    for (const original of rows) {
      const raw = normalizeRow(original, options);
      assertLogArchiveRecord(raw);
      const row = raw as LogArchiveRecord;
      if (row.tenant_key !== options.tenantKey || row.source_dataset !== options.sourceDataset)
        throw new R2SqlError('response_invalid');
      const expected = byId.get(row.event_id);
      if (expected && !sameContent(expected, row)) throw new Error('r2_sql_conflicting_duplicate');
      seen.add(row.event_id);
    }
    // The check may read a different state than the page did; a vanished row means the page is stale.
    if (chunk.some((id) => !seen.has(id))) throw new R2SqlError('unavailable');
  }
}

/**
 * One newest-first page. Pages are cut by position alone, because a snapshot cannot be pinned:
 * rows added after the first page are newer than its boundary or arrive late, never duplicates.
 * The engine's own order is kept (its string order is not JavaScript's for non-ASCII ids). A row
 * delivered twice counts once; the fetch widens until `limit + 1` distinct rows are in hand or the
 * table has no more, so a page is never short by accident.
 */
export async function readR2SqlNewestFirst(
  options: R2SqlNewestFirstOptions
): Promise<{ records: LogArchiveRecord[]; hasMore: boolean }> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000)
    throw new Error('Invalid newest-first limit');
  const conditions = whereClause(options);
  const isColdScope = options.cold !== undefined;
  if (options.after && NON_ASCII.test(options.after.id)) throw new R2SqlOrderUnsupportedError();
  if (options.after)
    conditions.push(
      `(event_at < ${r2SqlEventAt(options.after.at, isColdScope)} OR (event_at = ${r2SqlEventAt(options.after.at, isColdScope)} AND event_id < ${r2SqlIdExpression(options.after.id)}))`
    );
  const wanted = options.limit + 1;
  let fetch = Math.min(wanted + Math.ceil(wanted / 2), R2_SQL_MAX_LIMIT);
  for (let attempt = 0; attempt < MAX_NEWEST_FIRST_ATTEMPTS; attempt += 1) {
    const rows = await options.client.query(
      `SELECT ${COLUMNS} FROM ${tableName(options)} WHERE ${conditions.join(' AND ')} ORDER BY event_at DESC, event_id DESC LIMIT ${r2SqlInteger(fetch)}`
    );
    // toRecords keeps first-seen order, which is the engine's order.
    const records = toRecords(rows, options);
    // The engine orders strings by code point, the admin view by UTF-16 unit: they disagree only
    // outside ASCII, where a page boundary could skip rows. Fail closed rather than lose events.
    if (records.some((row) => NON_ASCII.test(row.event_id))) throw new R2SqlOrderUnsupportedError();
    const exhausted = rows.length < fetch;
    if (records.length >= wanted || exhausted) {
      const page = records.slice(0, options.limit);
      await assertCopiesAgree(options, page);
      return { records: page, hasMore: records.length > options.limit };
    }
    if (fetch >= R2_SQL_MAX_LIMIT) break;
    fetch = Math.min(fetch * 2, R2_SQL_MAX_LIMIT);
  }
  throw new IcebergBudgetError('Archive newest-first duplicate budget exceeded');
}
