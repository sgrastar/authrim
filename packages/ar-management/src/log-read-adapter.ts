import type { DatabaseAdapter, Env, QueryOptions } from '@authrim/ar-lib-core';
import type { Context } from 'hono';
import {
  countLogIcebergDataset,
  readLogIcebergDataset,
  readLogIcebergNewestFirstPage,
  loadLogIcebergProtectedDetail,
  LogIcebergOrderMismatchError,
  LogIcebergSnapshotExpiredError,
  type LogIcebergDatasetReadResult,
  type LogIcebergEquals,
} from '@authrim/ar-lib-core/services/log-iceberg-read';
import type { LogIcebergSqlRow } from '@authrim/ar-lib-core/services/log-iceberg-row-codec';
import {
  LogQueryCursorExpiredError,
  LogQueryIncompleteError,
  LogQueryInvalidRequestError,
  type LogReadWindow,
} from './log-archive-query';
import { executeLogQuery } from './log-iceberg-query-engine';

const COLUMNS: Readonly<Record<string, string>> = {
  'core.event_log':
    'id tenant_id event_type event_category result severity error_code error_message anonymized_user_id client_id session_id request_id duration_ms details_json retention_until created_at ip_address user_agent',
  'core.audit_log':
    'id tenant_id user_id action resource_type resource_id ip_address user_agent metadata_json created_at severity',
  'core.operational_logs':
    'id tenant_id subject_type subject_id actor_id action reason_detail_encrypted encryption_key_version detail_object_catalog_id request_id created_at expires_at',
  'core.permission_check_audit':
    'id tenant_id subject_id permission permission_json allowed resolved_via_json final_decision reason api_key_id client_id checked_at',
  'runtime.system_events':
    'id tenant_id source event_type event_category result severity error_code target_type target_id request_id details_json created_at retention_until',
  'admin.admin_audit_log':
    'id tenant_id admin_user_id admin_email action resource_type resource_id result error_code error_message severity ip_address user_agent request_id session_id before_json after_json metadata_json created_at detail_object_catalog_id actor_type actor_sub actor_mode actor_assurance token_binding act_client_id act_principal_id grant_id elevation_id mcp_tool',
};
/**
 * The reason an archive read failed, for the Worker log. Our own checks name theirs; Core errors
 * carry a code (`log_iceberg_*`) or a short sentence ("Iceberg catalog read failed"), and D1 or
 * fetch errors a sentence too, so the message is kept when it is plain words: no URL, query
 * string, quote or long token, which is where a secret or a row value could sit. The `cause`
 * chain is followed the same way, so a wrapped HTTP or D1 failure still names itself.
 */
export function logReadFailureReason(error: unknown): string {
  if (error instanceof LogQueryIncompleteError) return error.reason;
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    parts.push(plainReason(current));
    current = current.cause;
  }
  return parts.length ? parts.join(' <- ') : 'non_error';
}
function plainReason(error: Error): string {
  const message = error.message.trim();
  // Plain words only: no URL, quote, `=`, `@` or `/`, and no unbroken run of 24+ characters,
  // which is what a token or a hash looks like (codes are `_`-separated and pass).
  const plain = /^[A-Za-z0-9_ .,:()-]{1,160}$/.test(message) && !/[A-Za-z0-9]{24,}/.test(message);
  const name = error.name || 'Error';
  if (!message) return name;
  if (!plain) return `${name}(redacted)`;
  return name === 'Error' || message.startsWith(name) ? message : `${name}: ${message}`;
}
/** `reason` is a short internal code for the Worker log: never SQL, parameters or row data. */
function fail(reason: string): never {
  throw new LogQueryIncompleteError(reason);
}

export interface LogRowCount {
  /** Rows of the dataset in the window, after the view's expiry, erasure and publication rules. */
  count: number;
  /** True when the window holds `count` rows or more: the count stopped at the reader's ceiling. */
  at_least: boolean;
  coverage: LogReadCoverage;
}
/**
 * Counts the rows a view of `dataset` would hold in a time window (`fromMs` and `toMs` inclusive,
 * in milliseconds), without reading them: the archive decodes only the columns the count needs
 * and keeps no row, so a window a `SELECT COUNT(*)` through the SQL view cannot materialize
 * within the read budgets is still counted. The count stops at the reader's ceiling
 * (`at_least`). Failures are reported like the SQL view's: `LogQueryIncompleteError` with the
 * reason for the Worker log.
 */
export async function countLogRows(input: {
  env: Env;
  tenantId: string;
  dataset: string;
  fromMs?: number;
  toMs?: number;
}): Promise<LogRowCount> {
  if (!input.tenantId || !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_]*$/.test(input.dataset))
    fail('scope_invalid');
  for (const value of [input.fromMs, input.toMs])
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      fail('window_bind_invalid');
  if (input.fromMs !== undefined && input.toMs !== undefined && input.fromMs > input.toMs)
    throw new LogQueryInvalidRequestError('Invalid log time range.');
  try {
    const result = await countLogIcebergDataset(input.env, {
      tenantId: input.tenantId,
      sourceDataset: input.dataset,
      ...(input.fromMs === undefined ? {} : { fromMs: input.fromMs }),
      ...(input.toMs === undefined ? {} : { toMs: input.toMs }),
      now: Date.now(),
    });
    if (
      !Number.isSafeInteger(result.count) ||
      result.count < 0 ||
      typeof result.atLeast !== 'boolean' ||
      typeof result.hasArchive !== 'boolean' ||
      !['eventual', 'snapshot', 'local_hot_only'].includes(result.consistency) ||
      !Number.isSafeInteger(result.pendingDeliveries) ||
      result.pendingDeliveries < 0
    )
      fail('core_result_shape');
    return {
      count: result.count,
      at_least: result.atLeast,
      coverage: {
        consistency: result.consistency,
        pending_deliveries: result.pendingDeliveries,
        complete: result.consistency === 'snapshot',
      },
    };
  } catch (error) {
    if (error instanceof LogQueryInvalidRequestError || error instanceof LogQueryIncompleteError)
      throw error;
    return fail(logReadFailureReason(error));
  }
}
interface Token {
  word: string;
  at: number;
  end: number;
  depth: number;
}
/** Internal fixed SQL only; quoted text and comments cannot add clauses or parameters. */
function tokens(sql: string): Token[] {
  const out: Token[] = [];
  let depth = 0;
  for (let i = 0; i < sql.length; ) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const start = i++;
      while (i < sql.length) {
        if (sql[i++] !== ch) continue;
        if (sql[i] === ch) {
          i++;
          continue;
        }
        break;
      }
      if (ch !== "'") out.push({ word: sql.slice(start + 1, i - 1), at: start, end: i, depth });
    } else if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) fail('sql_unbalanced');
      i = end + 2;
    } else if (ch === '(') {
      depth++;
      i++;
    } else if (ch === ')') {
      depth--;
      i++;
    } else if (ch === '?') {
      out.push({ word: '?', at: i, end: i + 1, depth });
      i++;
    } else if (/[a-z_]/i.test(ch)) {
      const at = i++;
      while (i < sql.length && /[a-z_0-9]/i.test(sql[i])) i++;
      out.push({ word: sql.slice(at, i), at, end: i, depth });
    } else i++;
  }
  return out;
}
interface SelectSource {
  where: string;
  alias: string;
  end: number;
  beforeBinds: number;
  sourceBinds: number;
  hasWhere: boolean;
  whereAt: number;
}
function selectSource(sql: string, table: string): SelectSource | null {
  const words = tokens(sql).filter((t) => t.depth === 0 && t.word !== '?');
  if (words[0]?.word.toUpperCase() !== 'SELECT') return null;
  const index = words.findIndex((t) => t.word.toUpperCase() === 'FROM');
  if (index < 0 || words[index + 1]?.word !== table) return null;
  const from = words[index];
  const where = words.find((t) => t.at > from.at && t.word.toUpperCase() === 'WHERE');
  const end =
    words.find(
      (t) =>
        t.at > from.at &&
        ['GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'UNION'].includes(t.word.toUpperCase())
    )?.at ?? sql.length;
  const next = words[index + 2];
  const alias =
    next?.word.toUpperCase() === 'AS'
      ? words[index + 3]?.word
      : next &&
          !['WHERE', 'LEFT', 'INNER', 'JOIN', 'GROUP', 'ORDER', 'LIMIT'].includes(
            next.word.toUpperCase()
          )
        ? next.word
        : table;
  if (!alias || !/^[a-z_][a-z_0-9]*$/i.test(alias)) fail('sql_source_alias');
  const binds = tokens(sql).filter((t) => t.word === '?');
  return {
    alias,
    end,
    where: where && where.at < end ? sql.slice(where.end, end) : '',
    whereAt: where?.end ?? from.end,
    beforeBinds: binds.filter((t) => t.at < from.at).length,
    sourceBinds: binds.filter((t) => t.at >= from.at && t.at < end).length,
    hasWhere: !!where && where.at < end,
  };
}

export interface LogCursorPagination {
  mode: 'cursor';
  limit: number;
  has_more: boolean;
  next_cursor: string | null;
}
export interface LogPageRequest {
  limit: number;
  cursor?: string;
  scope: string;
  page?: number;
}
/** The most values one list filter may carry. */
export const MAX_FILTER_VALUES = 20;

/**
 * The values of a list filter: `name=a&name=b` and `name=a,b` both work (and mix). Blank entries
 * are dropped and repeats collapsed, keeping the order given. Validation is the caller's.
 */
export function queryValues(
  c: { req: { queries(name: string): string[] | undefined } },
  name: string
): string[] {
  const out: string[] = [];
  for (const raw of c.req.queries(name) ?? []) {
    for (const part of raw.split(',')) {
      const value = part.trim();
      if (value && !out.includes(value)) out.push(value);
      // Stop reading past the limit: the caller refuses more than MAX_FILTER_VALUES anyway.
      if (out.length > MAX_FILTER_VALUES) return out;
    }
  }
  return out;
}

/**
 * Whether a filter was given a value that holds no usable value (`result=%20`, `severity=,`):
 * that is refused rather than read as "no filter". An empty `name=` stays "no filter".
 */
export function blankFilter(
  c: { req: { queries(name: string): string[] | undefined } },
  name: string
): boolean {
  const raw = c.req.queries(name) ?? [];
  return raw.some((value) => value !== '') && queryValues(c, name).length === 0;
}

/** `column IN (?, ?, …)` (or `column = ?` for one value) with its bindings. */
export function inClause(column: string, values: readonly string[]): [string, string[]] {
  return values.length === 1
    ? [`${column} = ?`, [values[0]]]
    : [`${column} IN (${values.map(() => '?').join(', ')})`, [...values]];
}

/**
 * Keeps only the filters the archive reader accepts (1..100 values of 1..512 characters). A
 * filter it would reject is left to the query's own SQL, which returns the same rows, so an
 * odd search value can never turn into a failed read.
 */
export function archiveEquals(
  filters: Partial<Record<keyof LogIcebergEquals, readonly string[] | undefined>>
): LogIcebergEquals | undefined {
  const entries = Object.entries(filters).filter(
    (entry): entry is [string, readonly string[]] =>
      !!entry[1] &&
      entry[1].length >= 1 &&
      entry[1].length <= 100 &&
      entry[1].every((value) => value.length >= 1 && value.length <= 512)
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}
export function cursorText(value: unknown): string {
  return btoa(
    Array.from(new TextEncoder().encode(JSON.stringify(value)), (b) => String.fromCharCode(b)).join(
      ''
    )
  )
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}
export function decodeCursor(
  value: string | undefined,
  scope: string
): { at: number; id: string; snapshotId?: string } | undefined {
  if (!value) return;
  try {
    if (value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const decoded: unknown = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
          c.charCodeAt(0)
        )
      )
    );
    if (
      !decoded ||
      typeof decoded !== 'object' ||
      !('v' in decoded) ||
      (decoded.v !== 1 && decoded.v !== 2) ||
      !('scope' in decoded) ||
      decoded.scope !== scope ||
      !('at' in decoded) ||
      typeof decoded.at !== 'number' ||
      !Number.isSafeInteger(decoded.at) ||
      decoded.at < 0 ||
      !('id' in decoded) ||
      typeof decoded.id !== 'string' ||
      !decoded.id ||
      decoded.id.length > 256
    )
      throw new Error();
    // v2 also pins the archive snapshot of the first page; v1 only carries a position.
    if ('snapshotId' in decoded && decoded.snapshotId !== undefined) {
      if (
        decoded.v !== 2 ||
        typeof decoded.snapshotId !== 'string' ||
        // A snapshot id, a composite pin (hot and cold snapshots plus the completed-day digest),
        // the R2 SQL composite pin (the completed-day digest alone), or the marker of a store with
        // no remote archive (LOG_ICEBERG_HOT_STORE_POSITION_MARKER: a position, no snapshot).
        !/^(\d{1,20}|hot\.0|r2sql\.[0-9a-z]{1,8}|c1\.(\d{1,20}|-)\.(\d{1,20}|-)\.[0-9a-z]{1,8})$/.test(
          decoded.snapshotId
        )
      )
        throw new Error();
      return { at: decoded.at, id: decoded.id, snapshotId: decoded.snapshotId };
    }
    return { at: decoded.at, id: decoded.id };
  } catch {
    throw new LogQueryInvalidRequestError('Invalid log cursor for this query.');
  }
}

/** Filters that take several values: spelling and order of the values do not change the query. */
const MULTI_VALUE_FILTERS = new Set(['action', 'result', 'severity', 'source']);

/** A short stable digest (cyrb53): the cursor names its query by it when the query text is long. */
function digest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function logPageRequest(
  c: Context,
  tenantId: string,
  limit: number,
  /** Filters this endpoint reads as several values; the others are exact single values. */
  multiValueFilters: ReadonlySet<string> = MULTI_VALUE_FILTERS
): LogPageRequest {
  const url = new URL(c.req.url);
  const multi = new Map<string, Set<string>>();
  const filters: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (['page', 'cursor', 'limit'].includes(key)) continue;
    if (!multiValueFilters.has(key)) filters.push([key, value]);
    else {
      const set = multi.get(key) ?? new Set<string>();
      for (const part of value.split(',')) if (part.trim()) set.add(part.trim());
      multi.set(key, set);
    }
  }
  for (const [key, set] of multi) for (const value of set) filters.push([key, value]);
  filters.sort(
    ([a, av], [b, bv]) =>
      a.localeCompare(b) || av.localeCompare(bv) || (av < bv ? -1 : av > bv ? 1 : 0)
  );
  const scope = JSON.stringify([tenantId, url.pathname, filters]);
  return {
    limit,
    cursor: c.req.query('cursor'),
    page: Number(c.req.query('page') ?? 1),
    // The cursor carries the scope; a long query (many values) is named by a digest so the
    // cursor stays under the size the API accepts. Short scopes are unchanged.
    scope: scope.length > 512 ? `h:${digest(scope)}:${scope.length}` : scope,
  };
}

/** The timestamp hint narrows a lookup; absence always includes the current Iceberg snapshot. */
export function logDetailWindow(c: Context): { window: LogReadWindow } {
  const hint = c.req.query('event_at');
  if (!hint) return { window: {} };
  const ms = Number(hint);
  if (!Number.isSafeInteger(ms) || ms < 0)
    throw new LogQueryInvalidRequestError('event_at must be a Unix timestamp in milliseconds.');
  return { window: { fromMs: ms, toMs: ms } };
}
/** What a newest-first listing cost the archive; every field is a plain count or duration. */
export interface LogReadMeter {
  /** Archive reads this response needed (more than one when the view's filters dropped rows). */
  rounds: number;
  requests: number;
  bytes: number;
  filesTotal: number;
  filesRead: number;
  filesSkipped: number;
  filesDictionarySkipped: number;
  dictionaryFallbacks: number;
  summaryCacheHits: number;
  summaryLaneMs: number;
  dictionaryLaneMs: number;
}
export interface LogReadCoverage {
  consistency: 'eventual' | 'snapshot' | 'local_hot_only';
  pending_deliveries: number | null;
  complete: boolean;
}
/** Coverage headers: X-Authrim-Log-Consistency, -Pending-Deliveries and -Complete. */
export function logCoverageHeaders(c: Context): (coverage: LogReadCoverage) => void {
  return (coverage) => {
    c.header('X-Authrim-Log-Consistency', coverage.consistency);
    if (coverage.pending_deliveries !== null)
      c.header('X-Authrim-Log-Pending-Deliveries', String(coverage.pending_deliveries));
    c.header('X-Authrim-Log-Complete', String(coverage.complete));
  };
}

/** The header names set by {@link logReadCostHeaders}, in one place for CORS and tests. */
export const LOG_READ_COST_HEADERS = [
  'X-Authrim-Log-Read-Rounds',
  'X-Authrim-Log-Read-Requests',
  'X-Authrim-Log-Read-Bytes',
  'X-Authrim-Log-Read-Files-Total',
  'X-Authrim-Log-Read-Files-Read',
  'X-Authrim-Log-Read-Files-Skipped',
  'X-Authrim-Log-Read-Files-Dictionary-Skipped',
  'X-Authrim-Log-Read-Dictionary-Fallbacks',
  'X-Authrim-Log-Read-Summary-Cache-Hits',
  'X-Authrim-Log-Read-Summary-Lane-Ms',
  'X-Authrim-Log-Read-Dictionary-Lane-Ms',
] as const;

/**
 * Response headers for the three admin log lists (audit, admin activity, system logs) that tell
 * what a newest-first page cost the archive, summed over the archive reads the page needed. Each
 * value is a non-negative integer; no name or key is ever included. Set only once the page is
 * complete, so a failed read carries none; a window read has none to report.
 *   Rounds            archive reads this page needed (more than one when view filters drop rows)
 *   Requests          object-store requests the read budget admitted, taken at the end of each
 *                     archive read and summed (a slow optional check may admit more afterwards)
 *   Bytes             bytes those requests reserved, counted the same way
 *   Files-Total / -Read / -Skipped / -Dictionary-Skipped   candidate data files and what became of them
 *   Dictionary-Fallbacks   dictionary checks that failed or timed out without an answer
 *   Summary-Cache-Hits     cached file summaries used
 *   Summary-Lane-Ms / Dictionary-Lane-Ms   allowance those optimisations used (parallel waits
 *                          add up; a lane that timed out counts its whole allowance)
 */
export function logReadCostHeaders(c: Context): (meter: LogReadMeter) => void {
  return (meter) => {
    const values = [
      meter.rounds,
      meter.requests,
      meter.bytes,
      meter.filesTotal,
      meter.filesRead,
      meter.filesSkipped,
      meter.filesDictionarySkipped,
      meter.dictionaryFallbacks,
      meter.summaryCacheHits,
      meter.summaryLaneMs,
      meter.dictionaryLaneMs,
    ];
    LOG_READ_COST_HEADERS.forEach((name, i) =>
      c.header(name, String(Math.max(0, Math.round(values[i]))))
    );
  };
}

/** A read-only, request-local SQL view. Neither SQL nor plaintext rows are sent to a database. */
export function createLogReadAdapter(input: {
  env: Env;
  tenantId: string;
  dataset: string;
  /** Metadata belongs to the caller; this adapter never invokes this connection. */
  adapter?: DatabaseAdapter;
  columns?: readonly string[];
  timestamp?: { column: string; unit: 'seconds' | 'milliseconds' };
  window?: LogReadWindow;
  page?: LogPageRequest;
  /**
   * Equality filters on plaintext archive columns (`subject_id`, `client_id`, `resource_id`,
   * `action`, `result`, `severity`). They only reduce what the archive read decodes and decrypts.
   * The caller promises that every query through this adapter applies the same filters in its
   * SQL, which stays in place, so results are identical with or without them.
   */
  equals?: LogIcebergEquals;
  onCoverage?: (coverage: LogReadCoverage) => void;
  /** Receives what a newest-first page cost, once the page is complete (never on failure). */
  onReadCost?: (meter: LogReadMeter) => void;
  /** Self-service subjects may see their view's latency, never the tenant's delivery volume. */
  includePendingDeliveries?: boolean;
  /**
   * Rows this view leaves out. They are dropped before the query runs, so counts, pages and
   * cursors see the same rows, and the check costs nothing from the query budget.
   */
  excludeRow?: (row: Readonly<LogIcebergSqlRow>) => boolean;
}): {
  adapter: DatabaseAdapter;
  hasArchive: () => boolean;
  pagination: () => LogCursorPagination | undefined;
  coverage: () => LogReadCoverage | undefined;
} {
  input = {
    ...input,
    window: { ...input.window },
    equals: input.equals ? { ...input.equals } : undefined,
    page: input.page ? { ...input.page } : undefined,
    columns: input.columns ? [...input.columns] : undefined,
    timestamp: input.timestamp ? { ...input.timestamp } : undefined,
  };
  if (!input.tenantId || !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_]*$/.test(input.dataset))
    fail('scope_invalid');
  const table = input.dataset.split('.')[1];
  const timestamp = input.timestamp ?? {
    column: input.dataset === 'core.permission_check_audit' ? 'checked_at' : 'created_at',
    unit: ['core.audit_log', 'core.operational_logs', 'core.permission_check_audit'].includes(
      input.dataset
    )
      ? 'seconds'
      : 'milliseconds',
  };
  const factor = timestamp.unit === 'seconds' ? 1000 : 1;
  const now = Date.now();
  let archived = false;
  let coverage: LogReadCoverage | undefined;
  let pagination: LogCursorPagination | undefined;
  const cursor = decodeCursor(input.page?.cursor, input.page?.scope ?? '');
  if (
    input.page &&
    (!Number.isSafeInteger(input.page.limit) ||
      input.page.limit < 1 ||
      input.page.limit > 201 ||
      (input.page.page !== undefined && input.page.page !== 1))
  ) {
    throw new LogQueryInvalidRequestError('Log lists use cursors; start with page 1.');
  }
  const snapshots = new Map<string, Promise<LogIcebergDatasetReadResult>>();
  let failed = false;
  function queryScope(sql: string, params: unknown[], narrowByCursor = true) {
    const scope = { ...input.window };
    if (cursor && narrowByCursor)
      scope.toMs = Math.min(scope.toMs ?? Number.MAX_SAFE_INTEGER, cursor.at);
    let eventId: string | undefined;
    const source = selectSource(sql, table);
    if (
      source &&
      !tokens(source.where).some((t) => t.depth === 0 && t.word.toUpperCase() === 'OR')
    ) {
      const binds = tokens(sql).filter((t) => t.word === '?');
      for (const token of tokens(source.where).filter((t) => t.depth === 0)) {
        if (![timestamp.column, 'id'].includes(token.word)) continue;
        const comparison = /^\s*(>=|<=|>|<|=)\s*\?/.exec(source.where.slice(token.end));
        if (!comparison) continue;
        const at = source.whereAt + token.end + comparison[0].lastIndexOf('?');
        const index = binds.findIndex((t) => t.at === at);
        if (index < 0) fail('window_bind_missing');
        const value = params[index];
        if (token.word === 'id') {
          if (comparison[1] === '=' && typeof value === 'string') eventId = value;
          continue;
        }
        if (typeof value !== 'number' || !Number.isSafeInteger(value * factor) || value < 0)
          fail('window_bind_invalid');
        const ms = value * factor;
        if (['>', '>=', '='].includes(comparison[1]))
          scope.fromMs = Math.max(scope.fromMs ?? 0, ms);
        if (['<', '<=', '='].includes(comparison[1]))
          scope.toMs = Math.min(scope.toMs ?? Number.MAX_SAFE_INTEGER, ms);
      }
    }
    return { ...scope, eventId, ...(input.equals ? { equals: input.equals } : {}) };
  }
  async function runQuery<T>(
    sql: string,
    params: unknown[] = [],
    options?: QueryOptions
  ): Promise<T[]> {
    try {
      if (failed) fail('adapter_failed_earlier');
      const scope = queryScope(sql, params);
      if (scope.fromMs !== undefined && scope.toMs !== undefined && scope.fromMs > scope.toMs)
        throw new LogQueryInvalidRequestError('Invalid log time range.');
      const loadWindow = () => {
        const key = JSON.stringify(scope);
        let loading = snapshots.get(key);
        if (!loading) {
          // Only one prepared source view is retained; the SQL executor is also serialized below.
          snapshots.clear();
          loading = readLogIcebergDataset(input.env, {
            tenantId: input.tenantId,
            sourceDataset: input.dataset,
            ...scope,
            now,
          });
          snapshots.set(key, loading);
        }
        return loading;
      };
      const source = selectSource(sql, table);
      const page = input.page;
      const dataPage =
        !!page &&
        !!source &&
        tokens(sql).some((t) => t.depth === 0 && t.word.toUpperCase() === 'LIMIT');
      /** Prepares the rows read so far and runs the view's SQL over them. */
      const execute = async (result: LogIcebergDatasetReadResult) => {
        let statement = sql;
        let bound = params;
        if (
          !Array.isArray(result.rows) ||
          typeof result.hasArchive !== 'boolean' ||
          !['eventual', 'snapshot', 'local_hot_only'].includes(result.consistency) ||
          !Number.isSafeInteger(result.pendingDeliveries) ||
          result.pendingDeliveries < 0
        )
          fail('core_result_shape');
        archived ||= result.hasArchive;
        coverage = {
          consistency: result.consistency,
          pending_deliveries:
            input.includePendingDeliveries === false ? null : result.pendingDeliveries,
          complete: result.consistency === 'snapshot',
        };
        const names = new Set(input.columns ?? COLUMNS[input.dataset]?.split(' ') ?? []);
        const excludeRow = input.excludeRow;
        const prepared = result.rows.flatMap((original) => {
          if (original.tenant_id !== input.tenantId || typeof original.id !== 'string')
            fail('row_tenant_or_id');
          const row: LogIcebergSqlRow = { ...original };
          if (
            input.dataset === 'admin.admin_audit_log' &&
            (row.before_json != null || row.after_json != null)
          )
            fail('row_protected_plaintext');
          if (input.dataset === 'core.operational_logs' && row.reason_detail_encrypted != null)
            fail('row_protected_plaintext');
          if (input.dataset === 'core.event_log') {
            const json: unknown = row.details_json ? JSON.parse(String(row.details_json)) : null;
            const details =
              json && typeof json === 'object' && !Array.isArray(json)
                ? (json as Record<string, unknown>)
                : {};
            for (const [column, camel] of [
              ['ip_address', 'ipAddress'],
              ['user_agent', 'userAgent'],
            ]) {
              const value = row[column] ?? details[camel] ?? details[column];
              row[column] = typeof value === 'string' ? value : null;
            }
          }
          // Every row passes the checks above first; only then may the view leave it out.
          if (excludeRow?.(original)) return [];
          for (const name of Object.keys(row)) names.add(name);
          return [row];
        });
        if (!names.size) fail('no_columns');
        const columns = [...names];
        for (const row of prepared) for (const name of columns) row[name] ??= null;
        if (dataPage && source && page) {
          const qualified = `${source.alias}.${timestamp.column}`;
          const id = `${source.alias}.id`;
          statement =
            statement.slice(0, source.end) +
            (cursor
              ? `${source.hasWhere ? ' AND' : ' WHERE'} (${qualified} < ? OR (${qualified} = ? AND ${id} < ?))`
              : '') +
            ` ORDER BY ${qualified} DESC, ${id} DESC LIMIT ?`;
          bound = [
            ...bound.slice(0, source.beforeBinds + source.sourceBinds),
            ...(cursor ? [cursor.at / factor, cursor.at / factor, cursor.id] : []),
            page.limit + 1,
          ];
        }
        const values = bound.map((value) => {
          if (
            value === null ||
            typeof value === 'string' ||
            typeof value === 'boolean' ||
            typeof value === 'number'
          )
            return value;
          return fail('param_type');
        });
        return await executeLogQuery({
          sql: statement,
          params: values,
          tables: { [table]: { columns, rows: prepared } },
          now,
          ...(options?.timeoutMs
            ? { limits: { milliseconds: Math.min(5000, options.timeoutMs) } }
            : {}),
        });
      };
      let rows: Awaited<ReturnType<typeof executeLogQuery>> | undefined;
      // Set only when a newest-first read produced this page; a window read has no such cost.
      let meter: LogReadMeter | undefined;
      let pinned: string | undefined;
      // A listing page asks the archive for only as many newest rows as it needs, and asks for
      // more while the view's own filters leave too few. Anything else reads the whole window.
      let exhausted = false;
      // A v1 cursor came from the window path (its position may not be an archive event_at), so
      // that listing continues by window; first pages and v2 cursors read newest first.
      if (
        dataPage &&
        page &&
        scope.eventId === undefined &&
        (!cursor || cursor.snapshotId !== undefined)
      ) {
        const nfScope = queryScope(sql, params, false);
        const gathered: LogIcebergSqlRow[] = [];
        let after = cursor ? { at: cursor.at, id: cursor.id } : undefined;
        let snapshotId = cursor?.snapshotId;
        let size = page.limit + 1;
        const total: LogReadMeter = {
          rounds: 0,
          requests: 0,
          bytes: 0,
          filesTotal: 0,
          filesRead: 0,
          filesSkipped: 0,
          filesDictionarySkipped: 0,
          dictionaryFallbacks: 0,
          summaryCacheHits: 0,
          summaryLaneMs: 0,
          dictionaryLaneMs: 0,
        };
        try {
          for (let round = 0; ; round++) {
            const chunk = await readLogIcebergNewestFirstPage(input.env, {
              tenantId: input.tenantId,
              sourceDataset: input.dataset,
              ...nfScope,
              now,
              limit: size,
              ...(after ? { after } : {}),
              ...(snapshotId === undefined ? {} : { snapshotId }),
              timestamp,
            });
            if (!chunk) break;
            gathered.push(...chunk.rows);
            total.rounds++;
            total.requests += chunk.meter.requests;
            total.bytes += chunk.meter.bytes;
            total.filesTotal += chunk.filesTotal;
            total.filesRead += chunk.filesRead;
            total.filesSkipped += chunk.filesSkipped;
            total.filesDictionarySkipped += chunk.filesDictionarySkipped;
            total.dictionaryFallbacks += chunk.dictionaryFallbacks;
            total.summaryCacheHits += chunk.meter.summaryCacheHits;
            total.summaryLaneMs += chunk.meter.summaryLaneMs;
            total.dictionaryLaneMs += chunk.meter.dictionaryLaneMs;
            snapshotId = chunk.snapshotId ?? undefined;
            const result = {
              rows: gathered,
              // Whether the archive held rows is recorded only if this attempt is adopted.
              hasArchive: false,
              consistency: chunk.consistency,
              pendingDeliveries: chunk.pendingDeliveries,
            };
            if (!Array.isArray(result.rows)) fail('core_result_shape');
            const found = await execute(result);
            if (found.length > page.limit || !chunk.hasMore || !chunk.last) {
              rows = found;
              meter = { ...total };
              pinned = snapshotId;
              archived ||= gathered.length > 0;
              break;
            }
            if (round >= 11) {
              exhausted = true;
              break;
            }
            after = chunk.last;
            // A chunk cut by bytes holds large rows: asking for twice as many would only gather
            // more bytes than this adapter may hold, so ask for the rows still missing.
            size = chunk.byteCut
              ? Math.max(1, page.limit + 1 - found.length)
              : Math.min(1000, size * 2);
          }
        } catch (error) {
          if (error instanceof LogIcebergSnapshotExpiredError)
            throw new LogQueryCursorExpiredError();
          // The view and the archive order rows by different instants here: read the window.
          if (!(error instanceof LogIcebergOrderMismatchError)) throw error;
          rows = undefined;
        }
      }
      // A pinned snapshot can only be read newest first; never switch to another snapshot.
      if (!rows && dataPage && cursor?.snapshotId !== undefined) {
        if (exhausted) return fail('newest_first_filter_rounds');
        throw new LogQueryCursorExpiredError();
      }
      if (!rows) rows = await execute(await loadWindow());
      if (!coverage) return fail('coverage_missing');
      input.onCoverage?.(coverage);
      if (dataPage && page) {
        const selected = rows.slice(0, page.limit);
        const last = selected.at(-1);
        const more = rows.length > page.limit;
        let next: string | null = null;
        if (more) {
          if (!last || typeof last.id !== 'string' || typeof last[timestamp.column] !== 'number')
            fail('cursor_row_shape');
          const at = Number(last[timestamp.column]) * factor;
          if (!Number.isSafeInteger(at) || at < 0) fail('cursor_timestamp');
          next = cursorText(
            pinned === undefined
              ? { v: 1, scope: page.scope, at, id: last.id }
              : { v: 2, scope: page.scope, at, id: last.id, snapshotId: pinned }
          );
        }
        pagination = { mode: 'cursor', limit: page.limit, has_more: more, next_cursor: next };
        if (meter) input.onReadCost?.(meter);
        return selected as T[];
      }
      return rows as T[];
    } catch (error) {
      failed = true;
      if (
        error instanceof LogQueryInvalidRequestError ||
        error instanceof LogQueryCursorExpiredError
      )
        throw error;
      if (coverage) input.onCoverage?.({ ...coverage, complete: false });
      // The client only learns "incomplete"; the reason travels to the response mapper, which
      // logs it so an operator can tell a Catalog, watermark, key or budget failure apart.
      return fail(logReadFailureReason(error));
    }
  }
  let pending: Promise<void> = Promise.resolve();
  async function query<T>(
    sql: string,
    params: unknown[] = [],
    options?: QueryOptions
  ): Promise<T[]> {
    const captured = [...params];
    const previous = pending;
    let release = () => {};
    pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await runQuery<T>(sql, captured, options);
    } finally {
      release();
    }
  }
  const adapter: DatabaseAdapter = {
    query,
    async queryOne<T>(sql: string, params?: unknown[], options?: QueryOptions) {
      return (await query<T>(sql, params, options))[0] ?? null;
    },
    async execute() {
      return fail('write_refused');
    },
    async batch() {
      return fail('write_refused');
    },
    async transaction() {
      return fail('write_refused');
    },
    async isHealthy() {
      try {
        await query(`SELECT COUNT(*) AS count FROM ${table}`);
        return { healthy: true, latencyMs: 0, type: 'log-iceberg' };
      } catch {
        return { healthy: false, latencyMs: 0, type: 'log-iceberg', error: 'log_query_incomplete' };
      }
    },
    getType: () => 'sqlite',
    async close() {},
  };
  return {
    adapter,
    hasArchive: () => archived,
    pagination: () => pagination,
    coverage: () => coverage,
  };
}

/** Additional detail permission/elevation must be checked by the endpoint before this call. */
export async function readLogProtectedDetail(
  env: Env,
  input: { tenantId: string; sourceDataset: string; eventId: string; now?: number }
): Promise<Record<string, unknown> | null> {
  try {
    return await loadLogIcebergProtectedDetail(env, input);
  } catch {
    return fail('detail_unavailable');
  }
}
