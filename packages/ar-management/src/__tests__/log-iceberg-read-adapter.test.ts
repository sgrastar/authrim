import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
const mocks = vi.hoisted(() => {
  class SnapshotExpired extends Error {}
  class OrderMismatch extends Error {}
  return {
    read: vi.fn(),
    detail: vi.fn(),
    newest: vi.fn(),
    SnapshotExpired,
    OrderMismatch,
  };
});
vi.mock('@authrim/ar-lib-core/services/log-iceberg-read', () => ({
  readLogIcebergDataset: mocks.read,
  readLogIcebergNewestFirstPage: mocks.newest,
  LogIcebergSnapshotExpiredError: mocks.SnapshotExpired,
  LogIcebergOrderMismatchError: mocks.OrderMismatch,
  loadLogIcebergProtectedDetail: mocks.detail,
}));
import {
  createLogReadAdapter,
  cursorText,
  archiveEquals,
  LOG_READ_COST_HEADERS,
  logCoverageHeaders,
  logReadCostHeaders,
  logDetailWindow,
  readLogProtectedDetail,
} from '../log-read-adapter';
import {
  LogQueryCursorExpiredError,
  LogQueryIncompleteError,
  LogQueryInvalidRequestError,
  logQueryErrorResponse,
} from '../log-archive-query';

const env = {} as Env;
const rows = [
  {
    id: 'c',
    tenant_id: 't',
    event_type: 'auth.failed',
    event_category: 'auth',
    result: 'failure',
    created_at: 3000,
    details_json: '{"ip_address":"192.0.2.1","grant_type":"code"}',
  },
  {
    id: 'b',
    tenant_id: 't',
    event_type: 'auth.success',
    event_category: 'auth',
    result: 'success',
    created_at: 3000,
    details_json: '{"ipAddress":"192.0.2.1","grantType":"code"}',
  },
  {
    id: 'a',
    tenant_id: 't',
    event_type: 'token.issued',
    event_category: 'token',
    result: 'success',
    created_at: 2000,
    details_json: null,
  },
];
beforeEach(() => {
  vi.clearAllMocks();
  // Newest-first is unavailable unless a test turns it on: the window is read instead.
  mocks.newest.mockResolvedValue(null);
  mocks.read.mockResolvedValue({
    rows,
    hasArchive: true,
    consistency: 'snapshot',
    pendingDeliveries: 0,
  });
  mocks.detail.mockResolvedValue({ reason_detail: 'authorized reason' });
});
describe('Iceberg read adapter integration', () => {
  it('uses only the new backend and local SQL, even when an original database is supplied', async () => {
    const db = { query: vi.fn(), queryOne: vi.fn(), getType: () => 'postgres' };
    const read = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      adapter: db as never,
    });
    expect(
      await read.adapter.query(
        'SELECT result,COUNT(*) AS n FROM event_log WHERE tenant_id=? GROUP BY result ORDER BY result',
        ['t']
      )
    ).toEqual([
      { result: 'failure', n: 1 },
      { result: 'success', n: 2 },
    ]);
    expect(db.query).not.toHaveBeenCalled();
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(read.adapter.getType()).toBe('sqlite');
    expect(read.coverage()).toEqual({
      consistency: 'snapshot',
      pending_deliveries: 0,
      complete: true,
    });
  });
  it('pushes conjunctive timestamps and event identity to Core, and always reads cold details', async () => {
    const read = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
    });
    await read.adapter.queryOne(
      'SELECT id FROM event_log WHERE tenant_id=? AND id=? AND created_at>=? AND created_at<=?',
      ['t', 'b', 2000, 4000]
    );
    expect(mocks.read).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        tenantId: 't',
        sourceDataset: 'core.event_log',
        eventId: 'b',
        fromMs: 2000,
        toMs: 4000,
      })
    );
    const app = new Hono();
    app.get('/', (c) => c.json(logDetailWindow(c)));
    expect(await (await app.request('/')).json()).toEqual({ window: {} });
  });
  it('does not push unsafe OR bounds and handles quoted question marks in fixed SQL', async () => {
    const read = createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' });
    await read.adapter.query(
      "SELECT id,'?' AS question FROM event_log WHERE created_at>=? OR id=?",
      [3000, 'a']
    );
    expect(mocks.read.mock.calls[0][1]).not.toHaveProperty('fromMs');
  });
  it('keeps equal-time cursor ordering stable and binds cursors to scope', async () => {
    const first = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope' },
    });
    const sql =
      'SELECT id,created_at FROM event_log WHERE tenant_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?';
    expect(await first.adapter.query(sql, ['t', 1, 0])).toEqual([{ id: 'c', created_at: 3000 }]);
    expect(first.pagination()).toMatchObject({ has_more: true, limit: 1 });
    const second = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope', cursor: first.pagination()?.next_cursor ?? undefined },
    });
    expect(await second.adapter.query(sql, ['t', 1, 0])).toEqual([{ id: 'b', created_at: 3000 }]);
    expect(() =>
      createLogReadAdapter({
        env,
        tenantId: 't',
        dataset: 'core.event_log',
        page: {
          limit: 1,
          scope: 'wrong',
          cursor: cursorText({ v: 1, scope: 'scope', at: 3000, id: 'c' }),
        },
      })
    ).toThrow(LogQueryInvalidRequestError);
  });
  it('uses seconds cursor units for account history, Check audit, and Operational logs', async () => {
    mocks.read.mockResolvedValue({
      rows: [
        { id: 'b', tenant_id: 't', created_at: 2 },
        { id: 'a', tenant_id: 't', created_at: 1 },
      ],
      hasArchive: true,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    });
    const read = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.audit_log',
      page: { limit: 1, scope: 'account' },
    });
    expect(
      await read.adapter.query('SELECT id,created_at FROM audit_log WHERE tenant_id=? LIMIT ?', [
        't',
        1,
      ])
    ).toEqual([{ id: 'b', created_at: 2 }]);
    const cursor = read.pagination()?.next_cursor;
    expect(cursor).toBe(cursorText({ v: 1, scope: 'account', at: 2000, id: 'b' }));
  });
  it('projects private IP/agent metadata in Worker memory for existing security SQL', async () => {
    const read = createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' });
    expect(
      await read.adapter.queryOne(
        "SELECT COUNT(*) AS n FROM event_log WHERE tenant_id=? AND ip_address=? AND event_type LIKE 'auth.%'",
        ['t', '192.0.2.1']
      )
    ).toEqual({ n: 2 });
  });
  it('shares a request-local snapshot for count and list and supports future dataset schemas', async () => {
    const read = createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' });
    await read.adapter.queryOne('SELECT COUNT(*) AS n FROM event_log WHERE tenant_id=?', ['t']);
    await read.adapter.query('SELECT id FROM event_log WHERE tenant_id=? LIMIT ?', ['t', 2]);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    mocks.read.mockResolvedValue({
      rows: [],
      hasArchive: false,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    });
    const other = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.mapping_events',
      columns: ['id', 'tenant_id', 'created_at', 'action'],
    });
    expect(await other.adapter.queryOne('SELECT COUNT(*) AS n FROM mapping_events')).toEqual({
      n: 0,
    });
  });
  it('never marks an empty Pipeline view as complete and exposes delay in headers', async () => {
    mocks.read.mockResolvedValue({
      rows: [],
      hasArchive: false,
      consistency: 'eventual',
      pendingDeliveries: 3,
    });
    const app = new Hono();
    app.get('/', async (c) => {
      const read = createLogReadAdapter({
        env,
        tenantId: 't',
        dataset: 'core.event_log',
        onCoverage: logCoverageHeaders(c),
      });
      const result = await read.adapter.queryOne('SELECT COUNT(*) AS n FROM event_log');
      return c.json({ result, coverage: read.coverage() });
    });
    const response = await app.request('/');
    expect(response.headers.get('X-Authrim-Log-Complete')).toBe('false');
    expect(response.headers.get('X-Authrim-Log-Pending-Deliveries')).toBe('3');
    expect(await response.json()).toMatchObject({
      result: { n: 0 },
      coverage: { consistency: 'eventual', complete: false },
    });
  });
  it('does not disclose tenant delivery volume to a self-service subject', async () => {
    mocks.read.mockResolvedValue({
      rows: [],
      hasArchive: false,
      consistency: 'eventual',
      pendingDeliveries: 999,
    });
    const app = new Hono();
    app.get('/', async (c) => {
      const read = createLogReadAdapter({
        env,
        tenantId: 't',
        dataset: 'core.audit_log',
        includePendingDeliveries: false,
        onCoverage: logCoverageHeaders(c),
      });
      await read.adapter.queryOne('SELECT COUNT(*) AS n FROM audit_log');
      return c.json({ coverage: read.coverage() });
    });
    const response = await app.request('/');
    expect(response.headers.has('X-Authrim-Log-Pending-Deliveries')).toBe(false);
    expect(await response.json()).toMatchObject({
      coverage: { pending_deliveries: null, complete: false },
    });
  });
  it('captures queued parameters and stops queued backend work after a failed query', async () => {
    const read = createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' });
    const values = ['c'];
    const pending = read.adapter.query('SELECT id FROM event_log WHERE id=?', values);
    values[0] = 'a';
    expect(await pending).toEqual([{ id: 'c' }]);
    mocks.read.mockRejectedValueOnce(new Error('catalog unavailable'));
    const failing = read.adapter.query('SELECT id FROM event_log WHERE created_at>=?', [1000]);
    const queued = read.adapter.query('SELECT id FROM event_log WHERE created_at>=?', [2000]);
    const results = await Promise.allSettled([failing, queued]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });
  it('fails closed on Core errors, unsupported SQL, cross-tenant rows and protected plaintext', async () => {
    const read = () =>
      createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' }).adapter;
    mocks.read.mockRejectedValueOnce(new Error('catalog unavailable'));
    await expect(read().query('SELECT id FROM event_log')).rejects.toBeInstanceOf(
      LogQueryIncompleteError
    );
    await expect(read().query('SELECT * FROM object_catalog')).rejects.toBeInstanceOf(
      LogQueryIncompleteError
    );
    mocks.read.mockResolvedValue({
      rows: [{ id: 'x', tenant_id: 'other' }],
      hasArchive: false,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    });
    await expect(read().query('SELECT id FROM event_log')).rejects.toBeInstanceOf(
      LogQueryIncompleteError
    );
    mocks.read.mockResolvedValue({
      rows: [{ id: 'x', tenant_id: 't', before_json: '{"secret":true}' }],
      hasArchive: true,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    });
    await expect(
      createLogReadAdapter({ env, tenantId: 't', dataset: 'admin.admin_audit_log' }).adapter.query(
        'SELECT * FROM admin_audit_log'
      )
    ).rejects.toBeInstanceOf(LogQueryIncompleteError);
  });
  it('maps incomplete reads to explicit 503 and has no write/transaction fallback', async () => {
    const adapter = createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' }).adapter;
    await expect(adapter.execute('DELETE FROM event_log')).rejects.toBeInstanceOf(
      LogQueryIncompleteError
    );
    await expect(adapter.transaction(async () => 1)).rejects.toBeInstanceOf(
      LogQueryIncompleteError
    );
    const app = new Hono();
    app.get('/', (c) => logQueryErrorResponse(c, new LogQueryIncompleteError())!);
    expect((await app.request('/')).status).toBe(503);
  });
  it('keeps the failure reason as a code for the Worker log, never for the client', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loggedText = () => logged.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    const read = () =>
      createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' }).adapter;
    // Core names its failure with a code; the code is the reason.
    mocks.read.mockRejectedValueOnce(new Error('log_iceberg_read_watermark_lineage_incomplete'));
    await expect(read().query('SELECT id FROM event_log')).rejects.toMatchObject({
      reason: 'log_iceberg_read_watermark_lineage_incomplete',
      message: 'Log results are incomplete. Narrow the time range or retry later.',
    });
    // Plain words are kept, with the cause chain; a URL, a quote or a long token is not.
    mocks.read.mockRejectedValueOnce(
      new Error('Iceberg catalog read failed', {
        cause: new Error('D1_ERROR: no such table: log_iceberg_outbox: SQLITE_ERROR'),
      })
    );
    await expect(read().query('SELECT id FROM event_log')).rejects.toMatchObject({
      reason:
        'Iceberg catalog read failed <- D1_ERROR: no such table: log_iceberg_outbox: SQLITE_ERROR',
    });
    mocks.read.mockRejectedValueOnce(new TypeError('fetch failed: https://catalog/secret-token'));
    await expect(read().query('SELECT id FROM event_log')).rejects.toMatchObject({
      reason: 'TypeError(redacted)',
    });
    mocks.read.mockRejectedValueOnce(new Error(`token ${'A'.repeat(24)} rejected`));
    await expect(read().query('SELECT id FROM event_log')).rejects.toMatchObject({
      reason: 'Error(redacted)',
    });
    mocks.read.mockRejectedValueOnce(new Error("value 'x' is unexpected"));
    await expect(read().query('SELECT id FROM event_log')).rejects.toMatchObject({
      reason: 'Error(redacted)',
    });
    // Our own checks name theirs.
    mocks.read.mockResolvedValueOnce({
      rows: [{ id: 'x', tenant_id: 'other' }],
      hasArchive: false,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    });
    await expect(read().query('SELECT id FROM event_log')).rejects.toMatchObject({
      reason: 'row_tenant_or_id',
    });
    expect(logged).not.toHaveBeenCalled();
    // The response mapper logs the code with the path; the body stays generic.
    const app = new Hono();
    app.get(
      '/api/admin/audit-logs',
      (c) =>
        logQueryErrorResponse(c, new LogQueryIncompleteError('log_iceberg_catalog_unavailable')) ??
        c.text('unmapped', 500)
    );
    const response = await app.request('/api/admin/audit-logs?start_date=2026-01-01');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'log_query_incomplete',
      error_description: 'Log results are incomplete. Narrow the time range or retry later.',
      complete: false,
    });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(loggedText()).toContain('log_iceberg_catalog_unavailable');
    expect(loggedText()).toContain('/api/admin/audit-logs');
    expect(loggedText()).not.toContain('start_date');
    logged.mockRestore();
  });
  it('loads protected detail only through the explicit separate API and sanitizes failures', async () => {
    const read = createLogReadAdapter({ env, tenantId: 't', dataset: 'core.event_log' });
    await read.adapter.query('SELECT id FROM event_log');
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(
      await readLogProtectedDetail(env, {
        tenantId: 't',
        sourceDataset: 'core.operational_logs',
        eventId: 'x',
      })
    ).toEqual({ reason_detail: 'authorized reason' });
    mocks.detail.mockRejectedValueOnce(new Error('secret-encryption-material'));
    await expect(
      readLogProtectedDetail(env, {
        tenantId: 't',
        sourceDataset: 'core.operational_logs',
        eventId: 'x',
      })
    ).rejects.toThrow('Log results are incomplete');
  });
});

describe('newest-first listing pages', () => {
  const sql =
    'SELECT id,created_at FROM event_log WHERE tenant_id=? ORDER BY created_at DESC LIMIT ? OFFSET ?';
  const chunk = (
    rowsIn: typeof rows,
    over: Partial<{
      hasMore: boolean;
      snapshotId: string | null;
      filesRead: number;
      filesTotal: number;
      filesSkipped: number;
      filesDictionarySkipped: number;
      dictionaryFallbacks: number;
      byteCut: boolean;
    }> = {}
  ) => ({
    rows: rowsIn,
    hasMore: false,
    last: { at: 2000, id: 'a' },
    snapshotId: '7',
    consistency: 'eventual',
    pendingDeliveries: 0,
    filesRead: 1,
    filesTotal: 3,
    filesSkipped: 1,
    filesDictionarySkipped: 1,
    dictionaryFallbacks: 0,
    meter: { requests: 4, bytes: 1000, summaryCacheHits: 2, summaryLaneMs: 5, dictionaryLaneMs: 7 },
    ...over,
  });
  const make = (cursor?: string) =>
    createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope', ...(cursor ? { cursor } : {}) },
    });

  it('reads only the newest chunk and pins the snapshot in the next cursor', async () => {
    mocks.newest.mockResolvedValue(chunk(rows.slice(0, 2), { hasMore: true }));
    const view = make();
    expect(await view.adapter.query(sql, ['t', 1, 0])).toEqual([{ id: 'c', created_at: 3000 }]);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.newest.mock.calls[0][1]).toMatchObject({ limit: 2, tenantId: 't' });
    expect(view.pagination()).toMatchObject({
      has_more: true,
      next_cursor: cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' }),
    });
  });

  it('hands the equality filters to the archive read, in both the newest-first and window paths', async () => {
    mocks.newest.mockResolvedValue(chunk(rows.slice(0, 2)));
    const equals = { subject_id: ['u1'], action: ['signin'] };
    const view = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope' },
      equals,
    });
    await view.adapter.query(sql, ['t', 1, 0]);
    expect(mocks.newest.mock.calls[0][1]).toMatchObject({ equals });
    // A v1 cursor reads by window; the window read carries the same filters.
    const v1 = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: {
        limit: 1,
        scope: 'scope',
        cursor: cursorText({ v: 1, scope: 'scope', at: 3000, id: 'c' }),
      },
      equals,
    });
    await v1.adapter.query(sql, ['t', 1, 0]);
    expect(mocks.read.mock.calls.at(-1)?.[1]).toMatchObject({ equals });
  });

  it('sends no filter key when none is given', async () => {
    mocks.newest.mockResolvedValue(chunk(rows.slice(0, 2)));
    await make().adapter.query(sql, ['t', 1, 0]);
    expect(mocks.newest.mock.calls[0][1]).not.toHaveProperty('equals');
  });

  it('builds filters from the values that are present only', () => {
    expect(archiveEquals({ subject_id: ['u'], action: undefined, result: [] })).toEqual({
      subject_id: ['u'],
    });
    expect(archiveEquals({ action: undefined })).toBeUndefined();
    // Values the reader would refuse stay with the SQL filter.
    expect(archiveEquals({ action: ['x'.repeat(513)], subject_id: ['u'], result: [''] })).toEqual({
      subject_id: ['u'],
    });
    expect(
      archiveEquals({ action: Array.from({ length: 101 }, (_, i) => `a${i}`) })
    ).toBeUndefined();
  });

  it('continues from the cursor position and the pinned snapshot; v1 cursors continue by window', async () => {
    mocks.newest.mockResolvedValue(chunk([rows[1], rows[2]]));
    const v2 = make(cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' }));
    await v2.adapter.query(sql, ['t', 1, 0]);
    expect(mocks.newest.mock.calls[0][1]).toMatchObject({
      after: { at: 3000, id: 'c' },
      snapshotId: '7',
    });
    // A v1 cursor continues by window: its position may not be an archive event_at.
    const v1 = make(cursorText({ v: 1, scope: 'scope', at: 3000, id: 'c' }));
    await v1.adapter.query(sql, ['t', 1, 0]);
    expect(mocks.newest).toHaveBeenCalledTimes(1);
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });

  it('asks for more rows while the view filters leave too few, then stops', async () => {
    mocks.newest
      .mockResolvedValueOnce(chunk([rows[0]], { hasMore: true }))
      .mockResolvedValueOnce(chunk([rows[1], rows[2]]));
    const view = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope' },
    });
    const filtered =
      "SELECT id,created_at FROM event_log WHERE tenant_id=? AND id<>'c' ORDER BY created_at DESC LIMIT ? OFFSET ?";
    expect(await view.adapter.query(filtered, ['t', 1, 0])).toEqual([
      { id: 'b', created_at: 3000 },
    ]);
    expect(mocks.newest).toHaveBeenCalledTimes(2);
    expect(mocks.newest.mock.calls[1][1]).toMatchObject({
      after: { at: 2000, id: 'a' },
      snapshotId: '7',
      limit: 4,
    });
  });

  it('asks only for the missing rows after a chunk that was cut by bytes', async () => {
    mocks.newest
      .mockResolvedValueOnce(chunk([rows[0]], { hasMore: true, byteCut: true }))
      .mockResolvedValueOnce(chunk([rows[1]], { hasMore: true, byteCut: true }))
      .mockResolvedValueOnce(chunk([rows[2]]));
    const view = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 2, scope: 'scope' },
    });
    expect(await view.adapter.query(sql, ['t', 2, 0])).toHaveLength(2);
    // Three rows are wanted (the page and one more): 3, then the 2 missing, then the 1 missing.
    expect(mocks.newest.mock.calls.map((call) => (call[1] as { limit: number }).limit)).toEqual([
      3, 2, 1,
    ]);
  });

  it('sums the archive read cost over its rounds and sets numeric response headers', async () => {
    mocks.newest
      .mockResolvedValueOnce(
        chunk([rows[0]], {
          hasMore: true,
          filesRead: 1,
          filesSkipped: 2,
          filesDictionarySkipped: 3,
          dictionaryFallbacks: 4,
          filesTotal: 10,
        })
      )
      .mockResolvedValueOnce(
        chunk([rows[1], rows[2]], {
          filesRead: 20,
          filesSkipped: 30,
          filesDictionarySkipped: 40,
          dictionaryFallbacks: 50,
          filesTotal: 100,
        })
      );
    const headers = new Map<string, string>();
    const view = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope' },
      onReadCost: logReadCostHeaders({
        header: (name: string, value: string) => headers.set(name, value),
      } as never),
    });
    const filtered =
      "SELECT id,created_at FROM event_log WHERE tenant_id=? AND id<>'c' ORDER BY created_at DESC LIMIT ? OFFSET ?";
    await view.adapter.query(filtered, ['t', 1, 0]);
    expect([...headers.keys()].sort()).toEqual([...LOG_READ_COST_HEADERS].sort());
    expect(Object.fromEntries(headers)).toMatchObject({
      'X-Authrim-Log-Read-Rounds': '2',
      'X-Authrim-Log-Read-Requests': '8',
      'X-Authrim-Log-Read-Bytes': '2000',
      'X-Authrim-Log-Read-Files-Total': '110',
      'X-Authrim-Log-Read-Files-Read': '21',
      'X-Authrim-Log-Read-Files-Skipped': '32',
      'X-Authrim-Log-Read-Files-Dictionary-Skipped': '43',
      'X-Authrim-Log-Read-Dictionary-Fallbacks': '54',
      'X-Authrim-Log-Read-Summary-Cache-Hits': '4',
      'X-Authrim-Log-Read-Summary-Lane-Ms': '10',
      'X-Authrim-Log-Read-Dictionary-Lane-Ms': '14',
    });
    for (const [name, value] of headers)
      if (name.startsWith('X-Authrim-Log-Read-')) expect(value).toMatch(/^\d+$/);
  });

  it('sets no read-cost headers for a window read', async () => {
    const headers = new Map<string, string>();
    mocks.read.mockResolvedValue({
      rows: rows.slice(0, 2),
      hasArchive: true,
      consistency: 'eventual',
      pendingDeliveries: 0,
    });
    const v1 = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: {
        limit: 1,
        scope: 'scope',
        cursor: cursorText({ v: 1, scope: 'scope', at: 3000, id: 'c' }),
      },
      onReadCost: logReadCostHeaders({
        header: (name: string, value: string) => headers.set(name, value),
      } as never),
    });
    expect(await v1.adapter.query(sql, ['t', 1, 0])).toHaveLength(1);
    expect([...headers.keys()]).toEqual([]);
  });

  it('keeps the read cost out of the coverage and reports it only for a finished page', async () => {
    mocks.newest.mockResolvedValue(chunk(rows.slice(0, 2)));
    const view = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope' },
    });
    await view.adapter.query(sql, ['t', 1, 0]);
    expect(Object.keys(view.coverage() ?? {}).sort()).toEqual([
      'complete',
      'consistency',
      'pending_deliveries',
    ]);
    // A later round that fails reports no cost: the earlier round alone would understate it.
    mocks.newest
      .mockReset()
      .mockResolvedValueOnce(chunk([rows[0]], { hasMore: true }))
      .mockRejectedValueOnce(new Error('budget'));
    const costs: unknown[] = [];
    const failing = createLogReadAdapter({
      env,
      tenantId: 't',
      dataset: 'core.event_log',
      page: { limit: 1, scope: 'scope' },
      onReadCost: (meter) => costs.push(meter),
    });
    const filtered =
      "SELECT id,created_at FROM event_log WHERE tenant_id=? AND id<>'c' ORDER BY created_at DESC LIMIT ? OFFSET ?";
    await expect(failing.adapter.query(filtered, ['t', 1, 0])).rejects.toBeTruthy();
    expect(costs).toEqual([]);
  });

  it('maps an expired snapshot to a 410 and never falls back to another snapshot', async () => {
    mocks.newest.mockRejectedValue(new mocks.SnapshotExpired('gone'));
    const view = make(cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' }));
    await expect(view.adapter.query(sql, ['t', 1, 0])).rejects.toBeInstanceOf(
      LogQueryCursorExpiredError
    );
    expect(mocks.read).not.toHaveBeenCalled();
    const app = new Hono();
    app.get('/', (c) => logQueryErrorResponse(c, new LogQueryCursorExpiredError()) as Response);
    const response = await app.request('/');
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: 'cursor_expired' });
  });

  it('does not expire a pinned cursor for queries that are not listing pages (COUNT)', async () => {
    const pinned = cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' });
    const view = make(pinned);
    expect(
      await view.adapter.query('SELECT COUNT(*) AS n FROM event_log WHERE tenant_id=?', ['t'])
    ).toEqual([{ n: 3 }]);
    expect(mocks.newest).not.toHaveBeenCalled();
  });

  it('falls back to the window when filters exhaust the newest-first rounds on a first page', async () => {
    mocks.newest.mockImplementation(async () => chunk([rows[0]], { hasMore: true }));
    const filtered =
      "SELECT id,created_at FROM event_log WHERE tenant_id=? AND id='zz' ORDER BY created_at DESC LIMIT ? OFFSET ?";
    const view = make();
    mocks.read.mockResolvedValue({
      rows: [],
      hasArchive: false,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    });
    expect(await view.adapter.query(filtered, ['t', 1, 0])).toEqual([]);
    expect(mocks.newest).toHaveBeenCalledTimes(12);
    // The abandoned attempt's rows are not credited to the archive; the window read had none.
    expect(view.hasArchive()).toBe(false);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    const pinned = cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' });
    await expect(make(pinned).adapter.query(filtered, ['t', 1, 0])).rejects.toBeInstanceOf(
      LogQueryIncompleteError
    );
  });

  it('never reads another snapshot when a pinned cursor cannot be read newest first', async () => {
    const pinned = cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' });
    mocks.newest.mockResolvedValue(null);
    await expect(make(pinned).adapter.query(sql, ['t', 1, 0])).rejects.toBeInstanceOf(
      LogQueryCursorExpiredError
    );
    mocks.newest.mockRejectedValue(new mocks.OrderMismatch('mismatch'));
    await expect(make(pinned).adapter.query(sql, ['t', 1, 0])).rejects.toBeInstanceOf(
      LogQueryCursorExpiredError
    );
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('reads the whole window when the view and the archive order rows by different instants', async () => {
    mocks.newest.mockRejectedValue(new mocks.OrderMismatch('mismatch'));
    const view = make();
    expect(await view.adapter.query(sql, ['t', 1, 0])).toEqual([{ id: 'c', created_at: 3000 }]);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(view.pagination()?.next_cursor).toBe(
      cursorText({ v: 1, scope: 'scope', at: 3000, id: 'c' })
    );
  });

  it('accepts a composite pin of the hot and cold snapshots, and nothing like it', () => {
    const pin = (snapshotId: string) =>
      make(cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId }));
    expect(() => pin('c1.7.55.1a2b')).not.toThrow();
    expect(() => pin('c1.-.-.zz')).not.toThrow();
    // The R2 SQL composite pin carries the completed-day digest alone.
    expect(() => pin('r2sql.1a2b')).not.toThrow();
    // The marker of a store with no remote archive (a position, no snapshot), and only that form.
    expect(() => pin('hot.0')).not.toThrow();
    for (const bad of ['hot.', 'hot.1', 'hot.00', 'hot0']) expect(() => pin(bad)).toThrow();
    for (const bad of ['r2sql.', 'r2sql.ZZ', 'r2sql.123456789', 'r2sql.1a.2b'])
      expect(() => pin(bad)).toThrow(LogQueryInvalidRequestError);
    for (const bad of [
      'c1.7.55',
      'c1.7.55.',
      'c1.x.55.zz',
      'c2.7.55.zz',
      'c1.7.55.ZZ',
      'c1.7.55.123456789',
    ])
      expect(() => pin(bad)).toThrow(LogQueryInvalidRequestError);
  });

  it('rejects a malformed snapshot pin', () => {
    expect(() =>
      make(cursorText({ v: 2, scope: 'scope', at: 3000, id: 'c', snapshotId: '../x' }))
    ).toThrow(LogQueryInvalidRequestError);
    expect(() =>
      make(cursorText({ v: 1, scope: 'scope', at: 3000, id: 'c', snapshotId: '7' }))
    ).toThrow(LogQueryInvalidRequestError);
  });
});
