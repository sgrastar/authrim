import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execa } from 'execa';
import { executeD1Command, executeD1Migration, putKVKeyByNamespaceId } from '../core/cloudflare.js';
import {
  apiError,
  createFakeCloudflareApi,
  d1QueryOk,
  jsonResponse,
  setTestCloudflareCredentials,
  textResponse,
} from './fixtures/cloudflare-d1-api.js';

vi.mock('execa', () => ({
  execa: vi.fn(),
}));

const fetchMock = vi.fn();
const DATABASES = [
  { name: 'test-db', uuid: '11111111-1111-4111-8111-111111111111' },
  { name: 'control-db', uuid: '22222222-2222-4222-8222-222222222222' },
];
const AUTH_ERROR = () => apiError(400, 10000, 'Authentication error');

function useFakeApi(options: Parameters<typeof createFakeCloudflareApi>[0] = {}) {
  const api = createFakeCloudflareApi({ databases: DATABASES, ...options });
  fetchMock.mockImplementation(api.fetch);
  return api;
}

let restoreCredentials: () => void = () => undefined;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  restoreCredentials = setTestCloudflareCredentials();
});

afterEach(() => {
  restoreCredentials();
  vi.unstubAllGlobals();
});

describe('executeD1Migration retry handling', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'authrim-d1-migration-retry-'));
    vi.mocked(execa).mockReset();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('retries transient D1 upload failures before succeeding', async () => {
    const migrationPath = join(root, '001_core_foundation.sql');
    writeFileSync(migrationPath, 'CREATE TABLE example (id TEXT PRIMARY KEY);');
    let uploads = 0;
    const api = useFakeApi({
      onUpload: (sql) => {
        uploads += 1;
        expect(sql).toContain('CREATE TABLE example');
        return uploads === 1
          ? textResponse('<Error><Code>InternalError</Code></Error>', 500)
          : undefined;
      },
    });

    const progress: string[] = [];
    const result = await executeD1Migration('test-db', migrationPath, (message) =>
      progress.push(message)
    );

    expect(result.success).toBe(true);
    // The presigned PUT is idempotent and retried in place; only one ingest is issued.
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(1);
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('retries a failed upload through the migration loop once in-place retries are spent', async () => {
    const migrationPath = join(root, '001_core_foundation.sql');
    writeFileSync(migrationPath, 'CREATE TABLE example (id TEXT PRIMARY KEY);');
    let uploads = 0;
    const api = useFakeApi({
      onUpload: () => {
        uploads += 1;
        return uploads <= 4 ? textResponse('busy', 503) : undefined;
      },
    });

    const progress: string[] = [];
    const result = await executeD1Migration('test-db', migrationPath, (message) =>
      progress.push(message)
    );

    expect(result.success).toBe(true);
    expect(api.importActions().filter((action) => action === 'init')).toHaveLength(2);
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(1);
    expect(progress.some((message) => message.includes('Transient D1 migration failure'))).toBe(
      true
    );
  });

  it('gives Cloudflare authentication error 10000 an extended retry window', async () => {
    const migrationPath = join(root, '002_core_protocol_and_consent.sql');
    writeFileSync(migrationPath, 'CREATE TABLE protocol_state (id TEXT PRIMARY KEY);');
    let inits = 0;
    const api = useFakeApi({
      onImport: (action) => {
        if (action !== 'init') return undefined;
        inits += 1;
        return inits <= 7 ? AUTH_ERROR() : undefined;
      },
    });

    const progress: string[] = [];
    const result = await executeD1Migration('test-db', migrationPath, (message) =>
      progress.push(message)
    );

    expect(result.success).toBe(true);
    expect(api.importActions().filter((action) => action === 'init')).toHaveLength(8);
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
    expect(
      progress.some(
        (message) =>
          message.includes('Transient Cloudflare D1 authentication failure') &&
          message.includes('attempt 7/8')
      )
    ).toBe(true);
  });

  it('retries a Cloudflare D1 rate-limit rejection before running the migration', async () => {
    const migrationPath = join(root, '003_rate_limited.sql');
    writeFileSync(migrationPath, 'CREATE TABLE rate_limited (id TEXT PRIMARY KEY);');
    let ingests = 0;
    const api = useFakeApi({
      onImport: (action) => {
        if (action !== 'ingest') return undefined;
        ingests += 1;
        return ingests === 1 ? apiError(429, 971, 'Too many requests') : undefined;
      },
    });

    const result = await executeD1Migration('test-db', migrationPath);

    expect(result.success).toBe(true);
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(2);
  });

  it('retries when authentication also prevents the ambiguous-commit check', async () => {
    const migrationPath = join(root, '002_core_protocol_and_consent.sql');
    writeFileSync(migrationPath, 'CREATE TABLE protocol_state (id TEXT PRIMARY KEY);');
    let ingests = 0;
    const api = useFakeApi({
      onImport: (action) => {
        if (action !== 'ingest') return undefined;
        ingests += 1;
        return ingests === 1 ? AUTH_ERROR() : undefined;
      },
    });
    const verifyCommitted = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('Authentication error [code: 10000]'));

    const result = await executeD1Migration('test-db', migrationPath, undefined, {
      verifyCommitted,
    });

    expect(result.success).toBe(true);
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(2);
    expect(verifyCommitted).toHaveBeenCalledTimes(2);
  });

  it('does not re-execute a migration while its commit state remains unverified', async () => {
    const migrationPath = join(root, '002_core_protocol_and_consent.sql');
    writeFileSync(migrationPath, 'CREATE TABLE protocol_state (id TEXT PRIMARY KEY);');
    const api = useFakeApi({
      onImport: (action) => (action === 'ingest' ? AUTH_ERROR() : undefined),
    });
    const verifyCommitted = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValue(new Error('Authentication error [code: 10000]'));

    const result = await executeD1Migration('test-db', migrationPath, undefined, {
      verifyCommitted,
    });

    expect(result).toMatchObject({
      success: false,
    });
    expect(result.error).toContain('could not determine whether the migration committed');
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(1);
    expect(verifyCommitted).toHaveBeenCalledTimes(8);
  });

  it('does not retry deterministic SQL errors', async () => {
    const migrationPath = join(root, '001_bad.sql');
    writeFileSync(migrationPath, 'SELECT * FROM missing_table;');
    const api = useFakeApi({
      onImport: (action) =>
        action === 'ingest'
          ? jsonResponse({
              success: true,
              result: {
                success: true,
                status: 'error',
                errors: ['no such table: missing_table: SQLITE_ERROR'],
                messages: [],
              },
            })
          : undefined,
    });

    const result = await executeD1Migration('test-db', migrationPath);

    expect(result.success).toBe(false);
    expect(result.error).toContain('missing_table');
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(1);
  });

  it('does not mark duplicate column errors as successfully applied', async () => {
    const migrationPath = join(root, '001_duplicate_column.sql');
    writeFileSync(migrationPath, 'ALTER TABLE users_pii_tombstone ADD COLUMN created_at INTEGER;');
    const api = useFakeApi({
      onImport: (action) =>
        action === 'ingest'
          ? jsonResponse({
              success: true,
              result: {
                success: true,
                status: 'error',
                errors: ['duplicate column name: created_at: SQLITE_ERROR'],
                messages: [],
              },
            })
          : undefined,
    });

    const result = await executeD1Migration('test-db', migrationPath);

    expect(result.success).toBe(false);
    expect(result.error).toContain('duplicate column name');
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(1);
  });
});

describe('executeD1Command retry handling', () => {
  const originalWorkersToken = process.env.CLOUDFLARE_WORKERS_API_TOKEN;

  beforeEach(() => {
    vi.mocked(execa).mockReset();
    delete process.env.CLOUDFLARE_WORKERS_API_TOKEN;
  });

  afterEach(() => {
    if (originalWorkersToken === undefined) delete process.env.CLOUDFLARE_WORKERS_API_TOKEN;
    else process.env.CLOUDFLARE_WORKERS_API_TOKEN = originalWorkersToken;
  });

  it('retries an exact Cloudflare authentication error 10000 before succeeding', async () => {
    let queries = 0;
    const api = useFakeApi({
      onQuery: () => {
        queries += 1;
        return queries === 1 ? AUTH_ERROR() : d1QueryOk();
      },
    });
    const progress: string[] = [];

    const result = await executeD1Command('control-db', 'SELECT 1;', {
      json: true,
      onProgress: (message) => progress.push(message),
    });

    expect(JSON.parse(result.stdout)).toEqual([
      { results: [], success: true, meta: { changes: 0 } },
    ]);
    expect(api.queries()).toEqual(['SELECT 1;', 'SELECT 1;']);
    expect(progress).toContain(
      '  ⚠️ Transient Cloudflare D1 authentication failure for control-db ' +
        '(attempt 1/8); retrying in 0s'
    );
  });

  it('does not refresh Wrangler OAuth when an explicit API token is authoritative', async () => {
    let queries = 0;
    useFakeApi({
      onQuery: () => {
        queries += 1;
        return queries === 1 ? AUTH_ERROR() : d1QueryOk();
      },
    });

    await expect(
      executeD1Command('control-db', 'SELECT 1;', { json: true })
    ).resolves.toMatchObject({ stderr: '' });
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('does not mistake an unrelated Workers resource secret for a Setup credential', async () => {
    restoreCredentials();
    restoreCredentials = () => undefined;
    delete process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_WORKERS_API_TOKEN = 'control-worker-secret';
    useFakeApi();

    await expect(executeD1Command('control-db', 'SELECT 1;', { json: true })).rejects.toThrow(
      /Cloudflare API credentials are unavailable/u
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not retry a deterministic D1 command failure', async () => {
    const api = useFakeApi({
      onQuery: () => apiError(400, 7500, 'no such table: missing_table: SQLITE_ERROR'),
    });

    await expect(executeD1Command('control-db', 'SELECT * FROM missing_table;')).rejects.toThrow(
      'missing_table'
    );
    expect(api.queries()).toHaveLength(1);
  });

  it('retries a rejected D1 command after provider rate limiting', async () => {
    let queries = 0;
    const api = useFakeApi({
      onQuery: () => {
        queries += 1;
        return queries === 1 ? apiError(429, 971, 'rate limit exceeded') : d1QueryOk();
      },
    });

    await expect(
      executeD1Command('control-db', 'SELECT 1;', { json: true })
    ).resolves.toMatchObject({ stderr: '' });
    expect(api.queries()).toHaveLength(2);
  });
});

describe('putKVKeyByNamespaceId retry handling', () => {
  beforeEach(() => {
    vi.mocked(execa).mockReset();
  });

  it('retries a KV write rejected with authentication error 10000', async () => {
    let puts = 0;
    const api = useFakeApi({
      onKvPut: () => {
        puts += 1;
        return puts === 1 ? AUTH_ERROR() : undefined;
      },
    });

    await expect(putKVKeyByNamespaceId('namespace-id', 'setup:key', 'value')).resolves.toBe(
      undefined
    );
    expect(api.callsOf('kv-put')).toHaveLength(2);
    expect(api.kv.get('namespace-id/setup:key')).toBe('value');
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it('does not retry a deterministic KV write rejection', async () => {
    const api = useFakeApi({
      onKvPut: () => apiError(404, 10013, 'namespace not found'),
    });

    await expect(putKVKeyByNamespaceId('namespace-id', 'setup:key', 'value')).rejects.toThrow(
      'HTTP status 404: namespace not found [code: 10013]'
    );
    expect(api.callsOf('kv-put')).toHaveLength(1);
  });
});
