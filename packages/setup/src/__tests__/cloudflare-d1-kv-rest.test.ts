import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execaMock = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: execaMock }));

import { storeSetupToken } from '../core/admin.js';
import {
  executeD1Command,
  executeD1Migration,
  getKVKeyByNamespaceId,
  getOptionalKVKeyByNamespaceId,
  putKVKeyByNamespaceId,
  type LocalWranglerTarget,
} from '../core/cloudflare.js';
import {
  apiError,
  createFakeCloudflareApi,
  d1QueryOk,
  jsonResponse,
  setTestCloudflareCredentials,
  TEST_ACCOUNT_ID,
  TEST_UPLOAD_URL,
  textResponse,
} from './fixtures/cloudflare-d1-api.js';

const fetchMock = vi.fn();
const DB_UUID = '11111111-1111-4111-8111-111111111111';
const API_BASE = `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCOUNT_ID}`;

function useApi(options: Parameters<typeof createFakeCloudflareApi>[0] = {}) {
  const api = createFakeCloudflareApi({
    databases: [{ name: 'prod-authrim-core-db', uuid: DB_UUID }],
    ...options,
  });
  fetchMock.mockImplementation(api.fetch);
  return api;
}

let restoreCredentials: () => void = () => undefined;
let directory: string;

beforeEach(async () => {
  execaMock.mockReset();
  execaMock.mockResolvedValue({ exitCode: 0, stdout: '[]', stderr: '' });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  restoreCredentials = setTestCloudflareCredentials();
  directory = await realpath(await mkdtemp(join(tmpdir(), 'authrim-d1-kv-rest-')));
});

afterEach(async () => {
  restoreCredentials();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

async function writeMigration(sql = 'CREATE TABLE example (id TEXT PRIMARY KEY);') {
  const path = join(directory, '001_example.sql');
  await writeFile(path, sql);
  return path;
}

describe('executeD1Command (remote)', () => {
  it('POSTs the SQL to /query and returns the Wrangler-shaped result array', async () => {
    const api = useApi({ onQuery: () => d1QueryOk([{ id: 'a' }]) });

    const result = await executeD1Command('prod-authrim-core-db', 'SELECT id FROM t', {
      json: true,
    });

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual([
      { results: [{ id: 'a' }], success: true, meta: { changes: 0 } },
    ]);
    const [query] = api.callsOf('d1-query');
    expect(query?.url.toString()).toBe(`${API_BASE}/d1/database/${DB_UUID}/query`);
    expect(query?.method).toBe('POST');
    expect(query?.body).toEqual({ sql: 'SELECT id FROM t' });
    expect(query?.headers.authorization).toBe('Bearer test-token');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('throws when any result entry is not successful', async () => {
    useApi({
      onQuery: () =>
        jsonResponse({
          success: true,
          result: [
            { results: [], success: true },
            { results: [], success: false, error: 'second statement failed' },
          ],
        }),
    });

    await expect(executeD1Command('prod-authrim-core-db', 'SELECT 1; SELECT 2')).rejects.toThrow(
      'second statement failed'
    );
  });

  it('formats provider rejections for the existing D1 error classifiers', async () => {
    useApi({ onQuery: () => apiError(400, 7500, 'no such table: missing: SQLITE_ERROR') });

    await expect(executeD1Command('prod-authrim-core-db', 'SELECT * FROM missing')).rejects.toThrow(
      'HTTP status 400: no such table: missing: SQLITE_ERROR [code: 7500]'
    );
  });

  it('retries a 429 rejection once and then succeeds with exactly two POSTs', async () => {
    let queries = 0;
    const api = useApi({
      onQuery: () => {
        queries += 1;
        return queries === 1 ? apiError(429, 971, 'Too many requests') : d1QueryOk();
      },
    });

    await expect(
      executeD1Command('prod-authrim-core-db', 'INSERT INTO t VALUES (1)')
    ).resolves.toMatchObject({ stderr: '' });
    expect(api.callsOf('d1-query')).toHaveLength(2);
  });

  it('does not replay a query whose response timed out', async () => {
    const api = useApi({ onQuery: () => new Promise(() => undefined) });

    await expect(
      executeD1Command('prod-authrim-core-db', 'INSERT INTO t VALUES (1)', { timeout: 20 })
    ).rejects.toThrow('Cloudflare D1 query timed out; its outcome is unknown');
    expect(api.callsOf('d1-query')).toHaveLength(1);
  });

  it('fails explicitly when the database name is unknown or ambiguous', async () => {
    useApi();
    await expect(executeD1Command('missing-db', 'SELECT 1')).rejects.toThrow(
      'Cloudflare D1 database missing-db was not found'
    );

    useApi({
      databases: [
        { name: 'twin-db', uuid: 'first-id' },
        { name: 'twin-db', uuid: 'second-id' },
      ],
    });
    await expect(executeD1Command('twin-db', 'SELECT 1')).rejects.toThrow(
      'Cloudflare D1 database name twin-db is ambiguous'
    );
  });
});

describe('executeD1Migration (remote import)', () => {
  it('runs init, an unauthenticated presigned PUT, ingest and poll until complete', async () => {
    let polls = 0;
    const api = useApi({
      onImport: (action) => {
        if (action === 'ingest') {
          return jsonResponse({
            success: true,
            result: { success: true, status: 'active', at_bookmark: 'bookmark-0', messages: [] },
          });
        }
        if (action === 'poll') {
          polls += 1;
          return jsonResponse({
            success: true,
            result: {
              success: true,
              status: polls === 1 ? 'active' : 'complete',
              at_bookmark: `bookmark-${polls}`,
              messages: [],
            },
          });
        }
        return undefined;
      },
    });
    const sql = 'CREATE TABLE example (id TEXT PRIMARY KEY);';
    const path = await writeMigration(sql);

    await expect(executeD1Migration('prod-authrim-core-db', path)).resolves.toEqual({
      success: true,
    });

    expect(api.importActions()).toEqual(['init', 'ingest', 'poll', 'poll']);
    const imports = api.callsOf('d1-import');
    const uploadedSql = api.uploads()[0] ?? '';
    const etag = createHash('md5').update(uploadedSql).digest('hex');
    expect(uploadedSql).toContain(sql);
    expect(imports[0]?.url.toString()).toBe(`${API_BASE}/d1/database/${DB_UUID}/import`);
    expect(imports[0]?.body).toEqual({ action: 'init', etag });
    expect(imports[1]?.body).toEqual({ action: 'ingest', filename: 'upload.sql', etag });
    expect(imports[2]?.body).toEqual({ action: 'poll', current_bookmark: 'bookmark-0' });
    expect(imports[3]?.body).toEqual({ action: 'poll', current_bookmark: 'bookmark-1' });

    const [upload] = api.callsOf('upload');
    expect(upload?.method).toBe('PUT');
    expect(upload?.url.toString()).toBe(TEST_UPLOAD_URL);
    expect(upload?.headers.authorization).toBeUndefined();
    expect(upload?.headers['content-length']).toBe(String(Buffer.byteLength(uploadedSql)));
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('skips the upload when init reports the file is already present', async () => {
    const api = useApi({
      onImport: (action) =>
        action === 'init'
          ? jsonResponse({
              success: true,
              result: { success: true, status: 'complete', at_bookmark: 'bookmark-9' },
            })
          : undefined,
    });

    await expect(
      executeD1Migration('prod-authrim-core-db', await writeMigration())
    ).resolves.toEqual({ success: true });
    expect(api.importActions()).toEqual(['init']);
    expect(api.callsOf('upload')).toHaveLength(0);
  });

  it('fails when polling reports an import error', async () => {
    const api = useApi({
      onImport: (action) =>
        action === 'ingest'
          ? jsonResponse({
              success: true,
              result: { success: true, status: 'active', at_bookmark: 'bookmark-0', messages: [] },
            })
          : action === 'poll'
            ? jsonResponse({
                success: true,
                result: {
                  success: true,
                  status: 'error',
                  errors: ['no such table: missing: SQLITE_ERROR'],
                  messages: ['rolled back'],
                },
              })
            : undefined,
    });

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

    expect(result.success).toBe(false);
    expect(result.error).toContain('no such table: missing');
    expect(api.importActions()).toEqual(['init', 'ingest', 'poll']);
  });

  it('fails before ingest when the uploaded etag does not match the md5 of the file', async () => {
    const api = useApi({ onUpload: () => textResponse('', 200, { etag: '"not-the-md5"' }) });

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

    expect(result.success).toBe(false);
    expect(result.error).toContain('etag mismatch');
    expect(result.error).not.toContain(TEST_UPLOAD_URL);
    expect(result.error).not.toContain('signature');
    expect(api.importActions()).not.toContain('ingest');
  });

  it('does not replay init, which starts the import for an already uploaded file', async () => {
    const api = useApi({
      onImport: (action) =>
        action === 'init' ? apiError(503, 7500, 'Service unavailable') : undefined,
    });
    const verifyCommitted = vi.fn(async () => true);

    await expect(
      executeD1Migration('prod-authrim-core-db', await writeMigration(), undefined, {
        verifyCommitted,
      })
    ).resolves.toEqual({ success: true });
    expect(api.importActions()).toEqual(['init']);
    expect(verifyCommitted).toHaveBeenCalledTimes(1);
  });

  it('does not start ingest once the shared import deadline has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const api = useApi({
        onUpload: () => {
          vi.setSystemTime(Date.now() + 181_000);
          return undefined;
        },
      });

      const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

      expect(result.success).toBe(false);
      expect(result.error).toContain('deadline passed before ingest');
      expect(api.importActions()).toEqual(['init']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not run an import again when ingest fails ambiguously and nothing can verify it', async () => {
    const api = useApi({
      onImport: (action) =>
        action === 'ingest' ? apiError(503, 7500, 'Service unavailable') : undefined,
    });

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

    expect(result.success).toBe(false);
    expect(result.error).toContain('outcome is unknown');
    expect(api.importActions()).toEqual(['init', 'ingest']);
  });

  it('keeps polling after a failed poll until the import completes', async () => {
    let polls = 0;
    const api = useApi({
      onImport: (action) => {
        if (action === 'ingest') {
          return jsonResponse({
            success: true,
            result: { success: true, status: 'active', at_bookmark: 'bookmark-0', messages: [] },
          });
        }
        if (action === 'poll') {
          polls += 1;
          return polls === 1 ? apiError(503, 7500, 'Service unavailable') : undefined;
        }
        return undefined;
      },
    });

    await expect(
      executeD1Migration('prod-authrim-core-db', await writeMigration())
    ).resolves.toEqual({ success: true });
    expect(api.importActions()).toEqual(['init', 'ingest', 'poll', 'poll']);
  });

  it('sends no init when the import deadline passed while resolving the database', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const api = useApi();
      fetchMock.mockImplementation(async (url: string | URL, init?: { method?: string }) => {
        if (/\/d1\/database$/u.test(new URL(String(url)).pathname)) {
          vi.setSystemTime(Date.now() + 181_000);
        }
        return api.fetch(url, init);
      });

      const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

      expect(result.success).toBe(false);
      expect(api.importActions()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-polls after a poll that fails inside an HTTP 200 body', async () => {
    let polls = 0;
    const api = useApi({
      onImport: (action) => {
        if (action === 'ingest') {
          return jsonResponse({
            success: true,
            result: { success: true, status: 'active', at_bookmark: 'bookmark-0', messages: [] },
          });
        }
        if (action === 'poll') {
          polls += 1;
          return polls === 1
            ? jsonResponse({
                success: true,
                result: { success: false, error: 'InternalError; please retry' },
              })
            : undefined;
        }
        return undefined;
      },
    });

    await expect(
      executeD1Migration('prod-authrim-core-db', await writeMigration())
    ).resolves.toEqual({ success: true });
    expect(api.importActions()).toEqual(['init', 'ingest', 'poll', 'poll']);
  });

  it('does not run an import again after a malformed 2xx ingest response', async () => {
    const api = useApi({
      onImport: (action) =>
        action === 'ingest'
          ? jsonResponse({ success: true, result: { success: false, error: 'InternalError' } })
          : undefined,
    });

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

    expect(result.success).toBe(false);
    expect(result.error).toContain('outcome is unknown');
    expect(api.importActions()).toEqual(['init', 'ingest']);
  });

  it('treats an init 4xx rejection as definite, not as an unknown outcome', async () => {
    const api = useApi({
      onImport: (action) => (action === 'init' ? apiError(400, 7400, 'Bad request') : undefined),
    });

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

    expect(result.success).toBe(false);
    expect(result.error).not.toContain('outcome is unknown');
    expect(api.importActions()).toEqual(['init']);
  });

  it('bounds the presigned upload retries', async () => {
    const api = useApi({ onUpload: () => textResponse('unavailable', 503) });

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration());

    expect(result.success).toBe(false);
    // Each import attempt (one init) makes at most three PUTs within its own deadline.
    const inits = api.importActions().filter((action) => action === 'init').length;
    expect(inits).toBeGreaterThan(0);
    expect(api.callsOf('upload').length).toBeLessThanOrEqual(3 * inits);
    expect(api.importActions()).not.toContain('ingest');
  });

  it('keeps the presigned URL out of upload failures', async () => {
    const api = useApi({ onUpload: () => textResponse('denied', 403) });
    const progress: string[] = [];

    const result = await executeD1Migration('prod-authrim-core-db', await writeMigration(), (m) =>
      progress.push(m)
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('could not be uploaded (HTTP status 403)');
    expect([result.error, ...progress].join('\n')).not.toContain('signature');
    expect(api.importActions()).not.toContain('ingest');
  });
});

describe('KV values (remote)', () => {
  it('PUTs the raw value with expiration_ttl to the encoded key', async () => {
    const api = useApi();

    await putKVKeyByNamespaceId('namespace-id', 'setup:token', '-leading-dash value', {
      expirationTtl: 300,
    });

    const [put] = api.callsOf('kv-put');
    expect(put?.url.toString()).toBe(
      `${API_BASE}/storage/kv/namespaces/namespace-id/values/setup%3Atoken?expiration_ttl=300`
    );
    expect(put?.method).toBe('PUT');
    expect(put?.rawBody).toBe('-leading-dash value');
    expect(put?.headers['content-type']).toBe('text/plain');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('omits expiration_ttl when no TTL is set', async () => {
    const api = useApi();
    await putKVKeyByNamespaceId('namespace-id', 'key', 'value');
    expect(api.callsOf('kv-put')[0]?.url.search).toBe('');
  });

  it('GETs the raw value text, not JSON', async () => {
    useApi({ onKvGet: () => textResponse('{"version":2}\n') });
    await expect(getKVKeyByNamespaceId('namespace-id', 'key')).resolves.toBe('{"version":2}\n');
  });

  it('throws on a failed GET and on a missing required key', async () => {
    useApi({ onKvGet: () => apiError(403, 10000, 'Authentication error') });
    await expect(getKVKeyByNamespaceId('namespace-id', 'key')).rejects.toThrow(
      'HTTP status 403: Authentication error [code: 10000]'
    );

    useApi();
    await expect(getKVKeyByNamespaceId('namespace-id', 'key')).rejects.toThrow(
      'Cloudflare KV key key was not found'
    );
  });

  it('returns null for an optional key only on the KV "key not found" 404', async () => {
    const api = useApi();
    await expect(getOptionalKVKeyByNamespaceId('namespace-id', 'absent')).resolves.toBeNull();
    expect(api.calls).toHaveLength(1);

    useApi({ onKvGet: () => apiError(404, 10013, 'namespace not found') });
    await expect(getOptionalKVKeyByNamespaceId('namespace-id', 'absent')).rejects.toThrow(
      'namespace not found'
    );
  });
});

describe('admin storeSetupToken', () => {
  it('writes to the AUTHRIM_CONFIG namespace of the ar-auth [env.<env>] section', async () => {
    const keys = join(directory, '.authrim-keys', 'prod');
    await mkdir(keys, { recursive: true });
    await writeFile(join(keys, 'setup_token.txt'), `${'A'.repeat(43)}\n`);
    const worker = join(directory, 'packages', 'ar-auth');
    await mkdir(worker, { recursive: true });
    await writeFile(
      join(worker, 'wrangler.toml'),
      [
        '[[env.dev.kv_namespaces]]',
        'binding = "AUTHRIM_CONFIG"',
        'id = "dev-config-id"',
        '',
        '[[env.prod.kv_namespaces]]',
        'binding = "AUTHRIM_CONFIG"',
        'id = "prod-config-id"',
        '',
      ].join('\n')
    );
    const api = useApi();

    const result = await storeSetupToken({
      env: 'prod',
      baseDir: directory,
      keysBaseDir: directory,
      ttlSeconds: 60,
    });

    expect(result.success).toBe(true);
    expect(api.callsOf('kv-get')[0]?.url.pathname).toContain(
      '/storage/kv/namespaces/prod-config-id/values/setup%3Acompleted'
    );
    expect(api.kv.get('prod-config-id/setup:token')).toBe('A'.repeat(43));
    expect(api.kv.has('dev-config-id/setup:token')).toBe(false);
    expect(execaMock).not.toHaveBeenCalled();
  });
});

describe('local targets stay on Wrangler', () => {
  const target: LocalWranglerTarget = {
    configPath: '/repo/.authrim-local/local/seed/wrangler.toml',
    persistTo: '/repo/.authrim-local/local/state',
    cwd: '/repo',
  };

  it('runs D1 commands, migrations and KV operations through Wrangler without fetch', async () => {
    await executeD1Command('local-db', 'SELECT 1', { target });
    await executeD1Migration('local-db', await writeMigration(), undefined, {
      target,
      skipMappingGraphStep: true,
    });
    await putKVKeyByNamespaceId('LOCAL', 'key', 'value', { target });
    execaMock.mockResolvedValue({ exitCode: 0, stdout: 'value', stderr: '' });
    await getKVKeyByNamespaceId('LOCAL', 'key', target);
    execaMock.mockResolvedValue({ exitCode: 0, stdout: '[]', stderr: '' });
    await expect(getOptionalKVKeyByNamespaceId('LOCAL', 'key', target)).resolves.toBeNull();

    expect(execaMock).toHaveBeenCalledTimes(5);
    for (const [, args] of execaMock.mock.calls) {
      expect(args as string[]).toContain('--local');
      expect(args as string[]).not.toContain('--remote');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
