import { describe, expect, it, vi } from 'vitest';
import {
  R2SqlClient,
  R2SqlError,
  r2SqlString,
  readR2SqlNewestFirst,
  readR2SqlWindow,
} from '../r2-sql.js';
import { LOG_ARCHIVE_SCHEMA_VERSION } from '../capabilities.js';
import type { LogArchiveRecord } from '../schema.js';
import { IcebergBudgetError } from '../types.js';

const TENANT = 't_AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const OTHER = 't_ZzZzZzZzZzZzZzZzZzZzZzZzZzZz0123';

function record(id: string, at: number, extra: Partial<LogArchiveRecord> = {}): LogArchiveRecord {
  return {
    schema_version: LOG_ARCHIVE_SCHEMA_VERSION,
    storage_generation: 'g',
    event_id: id,
    tenant_key: TENANT,
    source_dataset: 'audit',
    log_type: 'a',
    event_at: at,
    ingested_at: at,
    expires_at: null,
    action: 'login',
    result: 'success',
    severity: null,
    reason_code: null,
    request_id: null,
    subject_id: null,
    client_id: null,
    resource_id: null,
    detail_ciphertext: 'c',
    detail_key_version: '1',
    payload_hmac: 'a'.repeat(64),
    ...extra,
  };
}

const scope = (client: { query: (sql: string) => Promise<Record<string, unknown>[]> }) => ({
  client,
  namespace: 'authrim',
  table: 'logs_v1',
  tenantKey: TENANT,
  sourceDataset: 'audit',
  nowMs: 1,
});

describe('R2SqlClient', () => {
  const options = { accountId: 'a'.repeat(32), bucket: 'demo-log-archive', token: 'secret-token' };
  const reply = (status: number, body: unknown) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it('posts a Bearer query to the account and bucket URL and returns rows', async () => {
    const fetcher = reply(200, { success: true, result: { rows: [{ a: 1 }] } });
    const rows = await new R2SqlClient({ ...options, fetch: fetcher }).query('SELECT 1');
    expect(rows).toEqual([{ a: 1 }]);
    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://api.sql.cloudflarestorage.com/api/v1/accounts/${'a'.repeat(32)}/basin-sql/query/demo-log-archive`
    );
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    expect((init.headers as Record<string, string>)['User-Agent']).toBeTruthy();
  });

  it('refuses a malformed account or bucket before any token is sent', () => {
    expect(() => new R2SqlClient({ ...options, accountId: 'evil.example' })).toThrow();
    expect(() => new R2SqlClient({ ...options, bucket: 'a/../b' })).toThrow();
    expect(() => new R2SqlClient({ ...options, token: ' ' })).toThrow();
  });

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [504, 'timeout'],
    [503, 'unavailable'],
    [400, 'rejected'],
  ])('maps HTTP %i to the fixed reason %s without echoing the body', async (status, reason) => {
    const fetcher = reply(status, { errors: [{ message: 'secret-token leaked' }] });
    const error = await new R2SqlClient({ ...options, fetch: fetcher })
      .query('SELECT 1')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(R2SqlError);
    expect((error as R2SqlError).reason).toBe(reason);
    expect((error as R2SqlError).message).not.toContain('secret');
  });

  it('treats a network failure and a bad body as failures with fixed reasons', async () => {
    const down = vi.fn().mockRejectedValue(new Error('boom secret-token'));
    await expect(new R2SqlClient({ ...options, fetch: down }).query('x')).rejects.toMatchObject({
      reason: 'unavailable',
    });
    await expect(
      new R2SqlClient({ ...options, fetch: reply(200, { success: false }) }).query('x')
    ).rejects.toMatchObject({ reason: 'response_invalid' });
  });
});

describe('R2SqlClient hardening', () => {
  const options = { accountId: 'a'.repeat(32), bucket: 'demo-log-archive', token: 'secret-token' };
  it('does not follow a redirect and refuses it', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 307 }));
    await expect(
      new R2SqlClient({ ...options, fetch: fetcher }).query('SELECT 1')
    ).rejects.toMatchObject({
      reason: 'rejected',
    });
    expect((fetcher.mock.calls[0] as [string, RequestInit])[1].redirect).toBe('manual');
  });
  it('refuses an answer larger than the byte bound before parsing it', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response('{}', { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } })
      );
    await expect(
      new R2SqlClient({ ...options, fetch: fetcher }).query('SELECT 1')
    ).rejects.toMatchObject({
      reason: 'response_invalid',
    });
  });
});

describe('r2SqlString', () => {
  it('doubles quotes and refuses control characters', () => {
    expect(r2SqlString("a'b")).toBe("'a''b'");
    expect(() => r2SqlString('a\nb')).toThrow('r2_sql_literal_invalid');
    expect(() => r2SqlString('a\0b')).toThrow('r2_sql_literal_invalid');
  });
});

describe('readR2SqlWindow', () => {
  it('scopes the query to the tenant and dataset, with the window and filters', async () => {
    const query = vi.fn().mockResolvedValue([record('e1', 5)]);
    const out = await readR2SqlWindow({
      ...scope({ query }),
      eventAtFrom: 10,
      eventAtTo: 20,
      eventIds: ["x'y"],
      equals: { result: ['success'], action: [] },
      maxRows: 100,
    });
    expect(out).toHaveLength(1);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain(`tenant_key = '${TENANT}'`);
    expect(sql).toContain("source_dataset = 'audit'");
    expect(sql).toContain('event_at >= 10 AND event_at < 20');
    expect(sql).toContain("event_id IN ('x''y')");
    expect(sql).toContain("result IN ('success')");
    expect(sql).toContain('FALSE');
    expect(sql).toContain('LIMIT 10000');
  });

  it('refuses a tenant key that is not the exact key format (it is embedded in SQL)', async () => {
    const query = vi.fn();
    await expect(
      readR2SqlWindow({ ...scope({ query }), tenantKey: "t_x' OR '1'='1", maxRows: 10 })
    ).rejects.toThrow('r2_sql_tenant_key_invalid');
    expect(query).not.toHaveBeenCalled();
  });

  it('never returns another tenant’s row, even if the engine did', async () => {
    const query = vi
      .fn()
      .mockResolvedValue([record('e1', 5), record('e2', 6, { tenant_key: OTHER })]);
    await expect(readR2SqlWindow({ ...scope({ query }), maxRows: 10 })).rejects.toMatchObject({
      reason: 'response_invalid',
    });
  });

  it('refuses a column set that is not exactly the archive schema', async () => {
    const query = vi.fn().mockResolvedValue([{ ...record('e1', 5), extra: 'x' }]);
    await expect(readR2SqlWindow({ ...scope({ query }), maxRows: 10 })).rejects.toThrow();
  });

  it('fails with the row budget error when the window holds more rows than allowed', async () => {
    const rows = [record('e1', 1), record('e2', 2), record('e3', 3)];
    const query = vi.fn().mockResolvedValue(rows);
    await expect(readR2SqlWindow({ ...scope({ query }), maxRows: 2 })).rejects.toBeInstanceOf(
      IcebergBudgetError
    );
  });

  it('returns a row delivered twice once, and refuses conflicting duplicates', async () => {
    const dup = vi.fn().mockResolvedValue([record('e1', 5), record('e1', 5, { ingested_at: 9 })]);
    expect(await readR2SqlWindow({ ...scope({ query: dup }), maxRows: 10 })).toHaveLength(1);
    const conflict = vi.fn().mockResolvedValue([record('e1', 5), record('e1', 5, { action: 'x' })]);
    await expect(readR2SqlWindow({ ...scope({ query: conflict }), maxRows: 10 })).rejects.toThrow(
      'r2_sql_conflicting_duplicate'
    );
  });
});

describe('readR2SqlNewestFirst', () => {
  it('pages by an exact (event_at, event_id) position and proves hasMore with one extra row', async () => {
    const query = vi.fn().mockResolvedValue([record('c', 30), record('b', 20), record('a', 10)]);
    const page = await readR2SqlNewestFirst({
      ...scope({ query }),
      limit: 2,
      after: { at: 40, id: 'z' },
    });
    expect(page.records.map((r) => r.event_id)).toEqual(['c', 'b']);
    expect(page.hasMore).toBe(true);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain("(event_at < 40 OR (event_at = 40 AND event_id < 'z'))");
    expect(sql).toContain('ORDER BY event_at DESC, event_id DESC');
  });

  it('reports no more rows when the table is exhausted', async () => {
    const query = vi.fn().mockResolvedValue([record('b', 20), record('a', 10)]);
    const page = await readR2SqlNewestFirst({ ...scope({ query }), limit: 2 });
    expect(page.records).toHaveLength(2);
    expect(page.hasMore).toBe(false);
  });

  it('widens the fetch when duplicates eat the extra rows, never returning a short page', async () => {
    const sizes: number[] = [];
    const query = vi.fn().mockImplementation((sql: string) => {
      const size = Number(/LIMIT (\d+)/u.exec(sql)![1]);
      sizes.push(size);
      // Every event is delivered twice: the first fetch holds too few distinct rows.
      const rows: LogArchiveRecord[] = [];
      for (let i = 0; rows.length < size && i < 100; i += 1)
        rows.push(
          record(`e${String(99 - Math.floor(i / 2)).padStart(3, '0')}`, 1000 - Math.floor(i / 2))
        );
      return Promise.resolve(rows);
    });
    const page = await readR2SqlNewestFirst({ ...scope({ query }), limit: 5 });
    expect(page.records).toHaveLength(5);
    expect(page.hasMore).toBe(true);
    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes[1]).toBeGreaterThan(sizes[0]);
  });

  it('refuses a limit outside 1..1000', async () => {
    const query = vi.fn();
    await expect(readR2SqlNewestFirst({ ...scope({ query }), limit: 0 })).rejects.toThrow();
    await expect(readR2SqlNewestFirst({ ...scope({ query }), limit: 1001 })).rejects.toThrow();
  });
});

describe('R2 SQL limits and copies', () => {
  it('never asks for more than the service limit, even with the production row budget', async () => {
    const query = vi.fn().mockResolvedValue([]);
    await readR2SqlWindow({ ...scope({ query }), maxRows: 10_000 });
    expect(query.mock.calls[0][0]).toMatch(/LIMIT 10000$/);
  });
  it('keeps the engine order and refuses a copy that differs in another position', async () => {
    const page = [record('b', 200), record('a', 100)];
    const query = vi
      .fn()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce([...page, record('a', 50)]);
    await expect(readR2SqlNewestFirst({ ...scope({ query }), limit: 2 })).rejects.toThrow(
      'r2_sql_conflicting_duplicate'
    );
  });
});

describe('R2 SQL expiry, order and verification', () => {
  it('leaves expired rows out in the query, so they cost neither limit nor budget', async () => {
    const query = vi.fn().mockResolvedValue([]);
    await readR2SqlWindow({ ...scope({ query }), nowMs: 5000, maxRows: 10 });
    expect(query.mock.calls[0][0]).toContain('(expires_at IS NULL OR expires_at > 5000)');
  });
  it('counts the row budget on distinct events, not on copies', async () => {
    const rows = [record('a', 1), record('a', 1), record('b', 2), record('b', 2)];
    const query = vi.fn().mockResolvedValue(rows);
    await expect(readR2SqlWindow({ ...scope({ query }), maxRows: 2 })).resolves.toHaveLength(2);
  });
  it('fails closed on an event id outside ASCII, whose order differs between engines', async () => {
    const query = vi.fn().mockResolvedValue([record('\u{10000}', 2), record('\ue000', 2)]);
    await expect(readR2SqlNewestFirst({ ...scope({ query }), limit: 2 })).rejects.toThrow(
      'r2_sql_order_unsupported'
    );
  });
  it('treats a page row that vanished from the copy check as stale', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([record('b', 200), record('a', 100)])
      .mockResolvedValueOnce([record('b', 200)]);
    await expect(readR2SqlNewestFirst({ ...scope({ query }), limit: 2 })).rejects.toMatchObject({
      reason: 'unavailable',
    });
  });
  it('classifies a timeout while reading the body as a timeout', async () => {
    const body = new ReadableStream({
      pull() {
        throw Object.assign(new Error('t'), { name: 'TimeoutError' });
      },
    });
    const fetcher = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));
    await expect(
      new R2SqlClient({
        accountId: 'a'.repeat(32),
        bucket: 'demo-log-archive',
        token: 'x',
        fetch: fetcher,
      }).query('SELECT 1')
    ).rejects.toMatchObject({ reason: 'timeout' });
  });
});

describe('R2 SQL leftovers', () => {
  it('refuses a non-ASCII boundary id before any query and skips unrepresentable filters', async () => {
    const query = vi.fn().mockResolvedValue([]);
    await expect(
      readR2SqlNewestFirst({
        ...scope({ query }),
        limit: 1,
        after: { at: 1, id: '\ue000' },
      })
    ).rejects.toThrow('r2_sql_order_unsupported');
    expect(query).not.toHaveBeenCalled();
    await readR2SqlWindow({
      ...scope({ query }),
      maxRows: 5,
      equals: { resource_id: ['a\u0000b'], client_id: ['a\tb'] },
    });
    expect(query.mock.calls[0][0]).not.toContain('resource_id IN');
    expect(query.mock.calls[0][0]).toContain("client_id IN (('a' || chr(9) || 'b'))");
  });
});

describe('event ids with control characters', () => {
  it('spells them with chr() so the copy check and the lookup can read them', async () => {
    const id = 'a\nb';
    const query = vi.fn().mockResolvedValue([record(id, 5)]);
    await readR2SqlNewestFirst({ ...scope({ query }), limit: 1 });
    expect(query.mock.calls[1][0]).toContain("('a' || chr(10) || 'b')");
    await expect(
      readR2SqlWindow({ ...scope({ query }), maxRows: 5, eventIds: ['a\u0000b'] })
    ).rejects.toThrow('r2_sql_literal_invalid');
  });
});

describe('cold table scope (timestamptz event_at, tenant_bucket)', () => {
  const cold = { tenantBucket: 7 };
  const iso = (ms: number) => new Date(ms).toISOString();

  it('spells event_at as a timestamp, adds the bucket, and reads timestamps back as milliseconds', async () => {
    const query = vi.fn().mockResolvedValue([
      { ...record('e1', 0), event_at: '2026-12-07T00:00:00.123Z' },
      { ...record('e2', 0), event_at: '2026-12-07 00:00:00.5' },
    ]);
    const from = Date.UTC(2026, 11, 7);
    const out = await readR2SqlWindow({
      ...scope({ query }),
      cold,
      eventAtFrom: from,
      eventAtTo: from + 86_400_000,
      maxRows: 10,
    });
    expect(out.map((r) => r.event_at)).toEqual([from + 123, from + 500]);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain(`event_at >= TIMESTAMP '${iso(from)}'`);
    expect(sql).toContain(`event_at < TIMESTAMP '${iso(from + 86_400_000)}'`);
    expect(sql).toContain('tenant_bucket = 7');
  });

  it('leaves the hot table spelling (integers, no bucket) untouched', async () => {
    const query = vi.fn().mockResolvedValue([]);
    await readR2SqlWindow({ ...scope({ query }), eventAtFrom: 10, maxRows: 10 });
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain('event_at >= 10');
    expect(sql).not.toContain('tenant_bucket');
    expect(sql).not.toContain('TIMESTAMP');
  });

  it('cuts a newest-first page by a timestamp position and refuses a bad timestamp', async () => {
    const at = Date.UTC(2026, 11, 7, 12);
    const query = vi.fn().mockResolvedValue([{ ...record('b', 0), event_at: iso(at - 1000) }]);
    const page = await readR2SqlNewestFirst({
      ...scope({ query }),
      cold,
      limit: 1,
      after: { at, id: 'z' },
    });
    expect(page.records[0].event_at).toBe(at - 1000);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain(
      `(event_at < TIMESTAMP '${iso(at)}' OR (event_at = TIMESTAMP '${iso(at)}' AND event_id < 'z'))`
    );
    const bad = vi.fn().mockResolvedValue([{ ...record('b', 0), event_at: 'not a time' }]);
    await expect(
      readR2SqlWindow({ ...scope({ query: bad }), cold, maxRows: 10 })
    ).rejects.toMatchObject({ reason: 'response_invalid' });
  });
});
