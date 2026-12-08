import { apiError, jsonResponse, type FakeResponse } from './cloudflare-d1-api.js';

export { TEST_ACCOUNT_ID, setTestCloudflareCredentials } from './cloudflare-d1-api.js';

/**
 * A small fake of the Cloudflare Workers REST endpoints Setup uses for Worker secrets, versions
 * and deployments. Tests install `api.fetch` with `vi.stubGlobal('fetch', ...)` and answer
 * individual requests through `api.handle` (or the constructor hook). A handler returns a
 * FakeResponse, a bare `result` value (wrapped in a success envelope), or undefined for the
 * default answer; a thrown error becomes a rejected fetch (a network failure).
 */

export type FakeWorkersApiOp =
  | 'secrets.list'
  | 'secrets.bulk'
  | 'versions.list'
  | 'versions.view'
  | 'versions.secrets'
  | 'deployments.list'
  | 'deployments.create'
  | 'other';

export interface FakeWorkersApiCall {
  op: FakeWorkersApiOp;
  workerName: string;
  /** The version ID of a `versions.view` request. */
  versionId?: string;
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  signal?: AbortSignal;
}

export type FakeWorkersApiAnswer = FakeResponse | { result: unknown } | undefined;

export type FakeWorkersApiHandler = (
  call: FakeWorkersApiCall
) => FakeWorkersApiAnswer | Promise<FakeWorkersApiAnswer>;

/** A successful Cloudflare envelope around `result`. */
export function workersApiResult(result: unknown): { result: unknown } {
  return { result };
}

/** A Cloudflare rejection, with an optional Retry-After header. */
export function workersApiError(
  status: number,
  code: number,
  message: string,
  retryAfter?: string
): FakeResponse {
  const response = apiError(status, code, message);
  if (retryAfter !== undefined) response.headers.set('retry-after', retryAfter);
  return response;
}

/** The "Worker does not exist" rejection Cloudflare returns for an unknown script. */
export function workerNotFound(): FakeResponse {
  return workersApiError(404, 10007, 'This Worker does not exist on your account.');
}

function classify(
  method: string,
  pathname: string
): { op: FakeWorkersApiOp; workerName: string; versionId?: string } {
  const latest = /\/accounts\/[^/]+\/workers\/workers\/([^/]+)\/versions\/latest$/u.exec(pathname);
  if (latest && method === 'PATCH') {
    return { op: 'versions.secrets', workerName: decodeURIComponent(latest[1]) };
  }
  const script = /\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/(.+)$/u.exec(pathname);
  if (!script) return { op: 'other', workerName: '' };
  const workerName = decodeURIComponent(script[1]);
  const rest = script[2];
  if (rest === 'secrets' && method === 'GET') return { op: 'secrets.list', workerName };
  if (rest === 'secrets-bulk' && method === 'PATCH') return { op: 'secrets.bulk', workerName };
  if (rest === 'versions' && method === 'GET') return { op: 'versions.list', workerName };
  const version = /^versions\/([^/]+)$/u.exec(rest);
  if (version && method === 'GET') {
    return { op: 'versions.view', workerName, versionId: decodeURIComponent(version[1]) };
  }
  if (rest === 'deployments' && method === 'GET') return { op: 'deployments.list', workerName };
  if (rest === 'deployments' && method === 'POST') return { op: 'deployments.create', workerName };
  return { op: 'other', workerName };
}

function defaultAnswer(call: FakeWorkersApiCall): FakeWorkersApiAnswer {
  switch (call.op) {
    case 'secrets.list':
      return workersApiResult([]);
    case 'secrets.bulk':
      return workersApiResult([]);
    case 'versions.list':
      return workersApiResult({ items: [] });
    case 'versions.view':
      return workersApiResult({ id: call.versionId, resources: { bindings: [] } });
    case 'versions.secrets':
      return workersApiResult({ id: 'fake-secret-version' });
    case 'deployments.list':
      return workersApiResult({ deployments: [] });
    case 'deployments.create':
      return workersApiResult({ id: 'fake-deployment' });
    default:
      // Requests outside this fake (for example Cron Trigger or migration-tag reads) fail as
      // unavailable, so those code paths behave as they do without Cloudflare credentials.
      return apiError(503, 7010, 'Service unavailable (not routed by the fake Workers API)');
  }
}

export function createFakeWorkersApi(handler?: FakeWorkersApiHandler) {
  const calls: FakeWorkersApiCall[] = [];
  const api = {
    calls,
    handle: handler,
    fetch: async (
      rawUrl: string | URL,
      init: {
        method?: string;
        headers?: ConstructorParameters<typeof Headers>[0];
        body?: unknown;
        signal?: AbortSignal;
      } = {}
    ): Promise<FakeResponse> => {
      const url = new URL(String(rawUrl));
      const method = init.method ?? 'GET';
      const headers = Object.fromEntries(
        [...new Headers(init.headers).entries()].map(([name, value]) => [name.toLowerCase(), value])
      );
      const rawBody = typeof init.body === 'string' ? init.body : undefined;
      const body =
        rawBody !== undefined && /json$/u.test(headers['content-type'] ?? '')
          ? (JSON.parse(rawBody) as unknown)
          : undefined;
      const call: FakeWorkersApiCall = {
        ...classify(method, url.pathname),
        method,
        url,
        headers,
        body,
        rawBody,
        signal: init.signal,
      };
      calls.push(call);
      const answer = (await api.handle?.(call)) ?? defaultAnswer(call);
      if (answer && 'result' in answer && !('status' in answer)) {
        return jsonResponse({ success: true, errors: [], messages: [], result: answer.result });
      }
      return answer as FakeResponse;
    },
    /** The calls of one kind, in order. */
    callsOf: (op: FakeWorkersApiOp) => calls.filter((call) => call.op === op),
  };
  return api;
}

export type FakeWorkersApi = ReturnType<typeof createFakeWorkersApi>;
