import { createHash } from 'node:crypto';

/**
 * A small fake of the Cloudflare REST endpoints Setup uses for remote D1 and KV data operations:
 * the D1 database list, `/query`, the `/import` flow (init → presigned PUT → ingest → poll) and KV
 * values. Tests install `api.fetch` with `vi.stubGlobal('fetch', ...)` and answer individual
 * requests through the hooks.
 */

export const TEST_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
export const TEST_UPLOAD_URL = 'https://upload.d1.example/presigned-object?signature=secret';

export type FakeResponse = {
  ok: boolean;
  status: number;
  headers: Headers;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

export function jsonResponse(
  body: unknown,
  status = 200,
  headers?: ConstructorParameters<typeof Headers>[0]
): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

export function textResponse(
  body: string,
  status = 200,
  headers?: ConstructorParameters<typeof Headers>[0]
): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => JSON.parse(body) as unknown,
    text: async () => body,
  };
}

/** A successful `/query` envelope with one result entry per given rows array. */
export function d1QueryOk(...rowSets: unknown[][]): FakeResponse {
  const sets = rowSets.length > 0 ? rowSets : [[]];
  return jsonResponse({
    success: true,
    errors: [],
    result: sets.map((results) => ({ results, success: true, meta: { changes: 0 } })),
  });
}

/** A Cloudflare API rejection envelope. */
export function apiError(status: number, code: number, message: string): FakeResponse {
  return jsonResponse({ success: false, errors: [{ code, message }], messages: [] }, status);
}

export interface FakeApiCall {
  kind: 'd1-list' | 'd1-query' | 'd1-import' | 'upload' | 'kv-get' | 'kv-put' | 'other';
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}

type Answer = FakeResponse | Promise<FakeResponse> | undefined;

export interface FakeCloudflareApiOptions {
  databases?: Array<{ name: string; uuid: string }>;
  /** Answer a `/query` POST; return undefined for an empty successful result. */
  onQuery?: (sql: string, databaseUuid: string, call: FakeApiCall) => Answer;
  /** Answer an import step; return undefined for the default happy path. */
  onImport?: (
    action: string,
    body: Record<string, unknown>,
    context: { databaseUuid: string; uploadedSql: string | undefined }
  ) => Answer;
  /** Answer the presigned PUT; return undefined to accept it with the matching md5 etag. */
  onUpload?: (sql: string) => Answer;
  kv?: Map<string, string>;
  onKvGet?: (namespaceId: string, key: string) => Answer;
  onKvPut?: (namespaceId: string, key: string, value: string, url: URL) => Answer;
  onOther?: (call: FakeApiCall) => Answer;
}

function headersRecord(
  headers: ConstructorParameters<typeof Headers>[0] | undefined
): Record<string, string> {
  return Object.fromEntries(
    [...new Headers(headers).entries()].map(([name, value]) => [name.toLowerCase(), value])
  );
}

export function createFakeCloudflareApi(options: FakeCloudflareApiOptions = {}) {
  const databases = options.databases ?? [];
  const kv = options.kv ?? new Map<string, string>();
  const calls: FakeApiCall[] = [];
  let uploadedSql: string | undefined;

  const fetch = async (
    rawUrl: string | URL,
    init: {
      method?: string;
      headers?: ConstructorParameters<typeof Headers>[0];
      body?: unknown;
    } = {}
  ): Promise<FakeResponse> => {
    const url = new URL(String(rawUrl));
    const method = init.method ?? 'GET';
    const headers = headersRecord(init.headers);
    const rawBody =
      typeof init.body === 'string'
        ? init.body
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : undefined;
    let body: unknown;
    if (rawBody !== undefined && headers['content-type'] === 'application/json') {
      body = JSON.parse(rawBody) as unknown;
    }
    const call: FakeApiCall = { kind: 'other', url, method, headers, body, rawBody };
    calls.push(call);

    if (`${url.origin}${url.pathname}` === TEST_UPLOAD_URL.split('?')[0]) {
      call.kind = 'upload';
      uploadedSql = rawBody ?? '';
      const answer = await options.onUpload?.(uploadedSql);
      if (answer) return answer;
      const etag = createHash('md5').update(uploadedSql).digest('hex');
      return textResponse('', 200, { etag: `"${etag}"` });
    }

    const d1 = /\/accounts\/[^/]+\/d1\/database(?:\/([^/]+)\/(query|import))?$/u.exec(url.pathname);
    if (d1 && !d1[1] && method === 'GET') {
      call.kind = 'd1-list';
      return jsonResponse({
        success: true,
        result: databases,
        result_info: {
          page: 1,
          per_page: 1000,
          count: databases.length,
          total_count: databases.length,
        },
      });
    }
    if (d1?.[2] === 'query') {
      call.kind = 'd1-query';
      const sql = String((body as { sql?: unknown }).sql ?? '');
      return (await options.onQuery?.(sql, decodeURIComponent(d1[1]), call)) ?? d1QueryOk();
    }
    if (d1?.[2] === 'import') {
      call.kind = 'd1-import';
      const importBody = body as Record<string, unknown>;
      const action = String(importBody.action);
      const answer = await options.onImport?.(action, importBody, {
        databaseUuid: decodeURIComponent(d1[1]),
        uploadedSql,
      });
      if (answer) return answer;
      if (action === 'init') {
        return jsonResponse({
          success: true,
          result: { success: true, upload_url: TEST_UPLOAD_URL, filename: 'upload.sql' },
        });
      }
      return jsonResponse({
        success: true,
        result: {
          success: true,
          status: 'complete',
          at_bookmark: 'bookmark-1',
          messages: [],
          errors: [],
          result: { num_queries: 1, final_bookmark: 'bookmark-1', meta: {} },
        },
      });
    }

    const kvMatch = /\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/u.exec(url.pathname);
    if (kvMatch) {
      const namespaceId = decodeURIComponent(kvMatch[1]);
      const key = decodeURIComponent(kvMatch[2]);
      if (method === 'PUT') {
        call.kind = 'kv-put';
        const answer = await options.onKvPut?.(namespaceId, key, rawBody ?? '', url);
        if (answer) return answer;
        kv.set(`${namespaceId}/${key}`, rawBody ?? '');
        return jsonResponse({ success: true, errors: [], messages: [], result: null });
      }
      call.kind = 'kv-get';
      const answer = await options.onKvGet?.(namespaceId, key);
      if (answer) return answer;
      const value = kv.get(`${namespaceId}/${key}`);
      return value === undefined
        ? apiError(404, 10009, "get: 'key not found'")
        : textResponse(value);
    }

    return (await options.onOther?.(call)) ?? apiError(404, 7003, 'No route for that URI');
  };

  return {
    fetch,
    calls,
    kv,
    callsOf: (kind: FakeApiCall['kind']) => calls.filter((call) => call.kind === kind),
    /** The SQL text of every `/query` POST, in order. */
    queries: () =>
      calls
        .filter((call) => call.kind === 'd1-query')
        .map((call) => String((call.body as { sql?: unknown }).sql)),
    /** The SQL text of every presigned import upload, in order. */
    uploads: () => calls.filter((call) => call.kind === 'upload').map((call) => call.rawBody ?? ''),
    importActions: () =>
      calls
        .filter((call) => call.kind === 'd1-import')
        .map((call) => String((call.body as { action?: unknown }).action)),
  };
}

export function setTestCloudflareCredentials(): () => void {
  const original = {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
  };
  process.env.CLOUDFLARE_ACCOUNT_ID = TEST_ACCOUNT_ID;
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  return () => {
    if (original.accountId === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = original.accountId;
    if (original.apiToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = original.apiToken;
  };
}

/**
 * Install a global fetch that serves Cloudflare API requests (api.cloudflare.com) from the fake
 * and passes every other request to `appFetch`, so tests that script their application calls in
 * order are not disturbed by Setup's D1/KV REST calls. Sets test credentials with `vi.stubEnv`
 * semantics left to the caller: pass `stubEnv` (usually `vi.stubEnv`).
 */
export function stubFetchWithCloudflareApi(
  appFetch: (input: string | URL | Request, init?: globalThis.RequestInit) => Promise<unknown>,
  stubGlobal: (name: string, value: unknown) => unknown,
  stubEnv: (name: string, value: string) => unknown,
  options: FakeCloudflareApiOptions = {}
) {
  stubEnv('CLOUDFLARE_ACCOUNT_ID', TEST_ACCOUNT_ID);
  stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  const api = createFakeCloudflareApi(options);
  stubGlobal('fetch', (input: string | URL | Request, init?: globalThis.RequestInit) =>
    String(input instanceof Request ? input.url : input).startsWith('https://api.cloudflare.com/')
      ? api.fetch(String(input instanceof Request ? input.url : input), init as never)
      : appFetch(input, init)
  );
  return api;
}
