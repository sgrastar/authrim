import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTHRIM_MIGRATIONS_COLUMN_ALTERS,
  AUTHRIM_MIGRATIONS_TABLE_SQL,
  AUTHRIM_MIGRATION_HISTORY_SQL,
} from '@authrim/ar-lib-core/control-plane';

const execaMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('execa', () => ({
  execa: execaMock,
}));

import {
  calculateD1MigrationChecksum,
  collectManifestMigrationChecksumEvidence,
  executeD1Batch,
  findMigrationsRoot,
  getD1MigrationStatus,
  getD1MigrationStatusForEnvironment,
  queryD1Rows,
  runD1Migrations,
  shouldRefreshD1OAuthCredential,
  findUnsatisfiedRequiredMigrationFiles,
  verifyD1AppliedMigrationFiles,
} from '../core/cloudflare.js';
import {
  DRAFT_RELEASE_MANIFEST_FILENAME,
  writeReleaseMigrationManifest,
} from '../core/release-migrations.js';
import {
  apiError,
  createFakeCloudflareApi,
  d1QueryOk,
  type FakeResponse,
} from './fixtures/cloudflare-d1-api.js';

const HISTORY_SELECT = 'SELECT filename, checksum, applied_at, execution_time_ms';
const AUTH_ERROR = () => apiError(400, 10000, 'Authentication error');
const TEST_DATABASES = [
  { name: 'test-db', uuid: '11111111-1111-4111-8111-111111111111' },
  { name: 'tenant-core', uuid: '22222222-2222-4222-8222-222222222222' },
  { name: 'core-immutable-id-name', uuid: 'core-immutable-id' },
  { name: 'pii-immutable-id-name', uuid: 'pii-immutable-id' },
  { name: 'admin-immutable-id-name', uuid: 'admin-immutable-id' },
];

/**
 * Serve the Cloudflare D1 REST API for one test. `handler` answers each `/query` SQL text
 * (`kind: 'query'`) and each migration import, with the uploaded SQL (`kind: 'migration'`);
 * returning undefined answers with an empty success.
 */
function mockD1(
  handler: (
    sql: string,
    kind: 'query' | 'migration'
  ) => FakeResponse | undefined | Promise<FakeResponse | undefined> = () => undefined
) {
  process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  const api = createFakeCloudflareApi({
    databases: TEST_DATABASES,
    onQuery: (sql) => handler(sql, 'query'),
    onImport: (action, _body, context) =>
      action === 'ingest' ? handler(context.uploadedSql ?? '', 'migration') : undefined,
  });
  fetchMock.mockImplementation(api.fetch);
  return api;
}

const historyRows = (results: unknown[]) => d1QueryOk(results);

describe('D1 migration history safety', () => {
  const tempDirs: string[] = [];
  const originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const originalApiToken = process.env.CLOUDFLARE_API_TOKEN;
  const originalD1ApiToken = process.env.CLOUDFLARE_D1_API_TOKEN;

  beforeEach(() => {
    execaMock.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_D1_API_TOKEN;
  });

  afterEach(() => {
    for (const directory of tempDirs.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
    if (originalAccountId === undefined) {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
    } else {
      process.env.CLOUDFLARE_ACCOUNT_ID = originalAccountId;
    }
    if (originalApiToken === undefined) {
      delete process.env.CLOUDFLARE_API_TOKEN;
    } else {
      process.env.CLOUDFLARE_API_TOKEN = originalApiToken;
    }
    if (originalD1ApiToken === undefined) {
      delete process.env.CLOUDFLARE_D1_API_TOKEN;
    } else {
      process.env.CLOUDFLARE_D1_API_TOKEN = originalD1ApiToken;
    }
    vi.unstubAllGlobals();
  });

  function createMigrationFixture(): { directory: string; filename: string; path: string } {
    const directory = mkdtempSync(join(tmpdir(), 'authrim-migration-history-'));
    tempDirs.push(directory);
    const filename = '001_existing_schema.sql';
    const path = join(directory, filename);
    writeFileSync(path, 'CREATE TABLE existing_schema (id TEXT PRIMARY KEY);');
    return { directory, filename, path };
  }

  it('does not borrow migrations from the process cwd in strict source mode', async () => {
    const sourceRoot = mkdtempSync(join(tmpdir(), 'authrim-source-without-migrations-'));
    const fallbackRoot = mkdtempSync(join(tmpdir(), 'authrim-unrelated-checkout-'));
    tempDirs.push(sourceRoot, fallbackRoot);
    mkdirSync(join(fallbackRoot, 'migrations'), { recursive: true });
    const originalCwd = process.cwd();
    try {
      process.chdir(fallbackRoot);
      await expect(
        findMigrationsRoot(sourceRoot, undefined, { strictRoot: true })
      ).resolves.toEqual({
        path: null,
        searchPaths: [join(sourceRoot, 'migrations'), join(sourceRoot, 'authrim', 'migrations')],
      });
      await expect(findMigrationsRoot(sourceRoot)).resolves.toMatchObject({
        path: join(process.cwd(), 'migrations'),
      });
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('executes D1 statements as one strict provider batch', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [
          { success: true, results: [] },
          { success: true, results: [{ id: 'row-1' }] },
        ],
      }),
    });
    const batch = [
      { sql: 'CREATE TABLE record (id TEXT PRIMARY KEY)' },
      { sql: 'SELECT id FROM record WHERE id = ?', params: ['row-1'] },
    ] as const;

    await expect(executeD1Batch('11111111-1111-1111-1111-111111111111', batch)).resolves.toEqual([
      { success: true, results: [] },
      { success: true, results: [{ id: 'row-1' }] },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/d1/database/11111111-1111-1111-1111-111111111111/query',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ batch }),
      })
    );
  });

  it('rejects partial D1 batch success and malformed identifiers', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [{ success: false, results: [] }],
      }),
    });
    await expect(
      executeD1Batch('11111111-1111-1111-1111-111111111111', [{ sql: 'SELECT 1' }])
    ).rejects.toThrow('cloudflare_d1_batch_unsuccessful');
    await expect(executeD1Batch('../database', [{ sql: 'SELECT 1' }])).rejects.toThrow(
      'invalid_d1_database_id'
    );
  });

  it('does not use the Control Worker split D1 token for Setup D1 batches', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'generic-token';
    process.env.CLOUDFLARE_D1_API_TOKEN = 'd1-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: [{ success: true, results: [] }] }),
    });

    await executeD1Batch('11111111-1111-1111-1111-111111111111', [{ sql: 'SELECT 1' }]);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer generic-token' }),
      })
    );
  });

  it('refreshes only an OAuth credential once for an authentication rejection', async () => {
    expect(shouldRefreshD1OAuthCredential({ status: 401, source: 'oauth', attempt: 1 })).toBe(true);
    expect(shouldRefreshD1OAuthCredential({ status: 403, source: 'oauth', attempt: 1 })).toBe(true);
    expect(shouldRefreshD1OAuthCredential({ status: 403, source: 'oauth', attempt: 2 })).toBe(
      false
    );
    expect(shouldRefreshD1OAuthCredential({ status: 403, source: 'env', attempt: 1 })).toBe(false);
  });

  it('does not accept a Control Worker D1 token as the Setup operator credential', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_D1_API_TOKEN = 'd1-token';

    await expect(
      executeD1Batch('11111111-1111-1111-1111-111111111111', [{ sql: 'SELECT 1' }])
    ).rejects.toThrow('cloudflare_api_credentials_required');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('uses an explicit target account without repeating Wrangler account discovery', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: [{ success: true, results: [] }] }),
    });

    await executeD1Batch('11111111-1111-1111-1111-111111111111', [{ sql: 'SELECT 1' }], {
      accountId: 'fedcba9876543210fedcba9876543210',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/accounts/fedcba9876543210fedcba9876543210/'),
      expect.any(Object)
    );
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('reads the D1 API history and skips an already applied migration', async () => {
    const fixture = createMigrationFixture();
    const checksum = calculateD1MigrationChecksum(fixture.path);
    const api = mockD1((sql) =>
      sql.includes(HISTORY_SELECT)
        ? historyRows([
            {
              filename: fixture.filename,
              checksum,
              applied_at: 123,
              execution_time_ms: 10,
            },
          ])
        : undefined
    );

    await expect(runD1Migrations('test-db', fixture.directory)).resolves.toEqual({
      success: true,
      appliedCount: 0,
      skippedCount: 1,
    });
    expect(api.importActions()).toEqual([]);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('retries transient authentication failures while preparing migration tracking', async () => {
    const fixture = createMigrationFixture();
    const progress: string[] = [];
    let createAttempts = 0;
    mockD1((sql, kind) => {
      if (kind === 'migration') return undefined;
      if (sql === AUTHRIM_MIGRATIONS_TABLE_SQL) {
        createAttempts++;
        if (createAttempts === 1) return AUTH_ERROR();
      }
      if (AUTHRIM_MIGRATIONS_COLUMN_ALTERS.some((candidate) => candidate === sql)) {
        const column = sql.match(/ADD COLUMN\s+(\w+)/u)?.[1] ?? 'checksum';
        return apiError(400, 7500, `duplicate column name: ${column}: SQLITE_ERROR`);
      }
      if (sql === AUTHRIM_MIGRATION_HISTORY_SQL) return historyRows([]);
      return undefined;
    });

    await expect(
      runD1Migrations('test-db', fixture.directory, (message) => progress.push(message))
    ).resolves.toEqual({ success: true, appliedCount: 1, skippedCount: 0 });
    expect(createAttempts).toBe(2);
    expect(
      progress.some(
        (message) =>
          message.includes('Transient Cloudflare D1 authentication failure') &&
          message.includes('test-db') &&
          message.includes('attempt 1/8')
      )
    ).toBe(true);
  });

  it('does not hide deterministic migration tracking preparation failures', async () => {
    const fixture = createMigrationFixture();
    const progress: string[] = [];
    const api = mockD1((sql) =>
      sql === AUTHRIM_MIGRATIONS_COLUMN_ALTERS[0]
        ? apiError(400, 7500, 'SQLITE_ERROR: authorization denied while altering migration history')
        : undefined
    );

    const result = await runD1Migrations('test-db', fixture.directory, (message) =>
      progress.push(message)
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not update migration tracking for test-db');
    expect(result.error).toContain('authorization denied');
    expect(progress.some((message) => message.includes('authorization denied'))).toBe(true);
    expect(api.importActions()).toEqual([]);
  });

  it('reads migration history through the Cloudflare D1 API', async () => {
    const fixture = createMigrationFixture();
    const checksum = calculateD1MigrationChecksum(fixture.path);
    const api = mockD1((sql) =>
      sql === AUTHRIM_MIGRATION_HISTORY_SQL
        ? historyRows([
            {
              filename: fixture.filename,
              checksum,
              applied_at: 123,
              execution_time_ms: 10,
            },
          ])
        : undefined
    );

    await expect(runD1Migrations('test-db', fixture.directory)).resolves.toEqual({
      success: true,
      appliedCount: 0,
      skippedCount: 1,
    });
    const historyCall = api
      .callsOf('d1-query')
      .find((call) => (call.body as { sql?: string }).sql === AUTHRIM_MIGRATION_HISTORY_SQL);
    expect(historyCall?.url.toString()).toBe(
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/d1/database/11111111-1111-4111-8111-111111111111/query'
    );
    expect(historyCall?.method).toBe('POST');
    expect(historyCall?.headers).toMatchObject({
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    });
    expect(execaMock).not.toHaveBeenCalled();
    expect(api.importActions()).toEqual([]);
  });

  it('does not fall back to Wrangler when the D1 API history read fails', async () => {
    const fixture = createMigrationFixture();
    const api = mockD1((sql) =>
      sql === AUTHRIM_MIGRATION_HISTORY_SQL ? apiError(503, 7500, 'service unavailable') : undefined
    );

    const result = await runD1Migrations('test-db', fixture.directory);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not read migration history');
    expect(execaMock).not.toHaveBeenCalled();
    expect(api.importActions()).toEqual([]);
  });

  it('queries D1 rows through the Cloudflare D1 API', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: [{ name: 'test-db', uuid: 'database-id' }],
          result_info: { total_count: 1 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: [{ success: true, results: [{ state: 'ready' }] }],
        }),
      });

    await expect(
      queryD1Rows<{ state: string }>('test-db', 'SELECT state FROM rollout')
    ).resolves.toEqual([{ state: 'ready' }]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/d1/database/database-id/query',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ sql: 'SELECT state FROM rollout' }),
      })
    );
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('resolves an immutable D1 UUID before unrelated same-name inventory rows', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: [
            { name: 'fixed-name', uuid: 'replacement-id' },
            { name: 'fixed-name', uuid: 'locked-database-id' },
          ],
          result_info: { total_count: 2 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: [{ success: true, results: [{ state: 'ready' }] }],
        }),
      });

    await expect(
      queryD1Rows<{ state: string }>('locked-database-id', 'SELECT state FROM rollout')
    ).resolves.toEqual([{ state: 'ready' }]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/d1/database/locked-database-id/query',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('refuses an ambiguous D1 database name', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [
          { name: 'fixed-name', uuid: 'first-id' },
          { name: 'fixed-name', uuid: 'second-id' },
        ],
        result_info: { total_count: 2 },
      }),
    });

    await expect(queryD1Rows('fixed-name', 'SELECT 1')).rejects.toThrow(
      'Cloudflare D1 database name fixed-name is ambiguous'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports the D1 API failure without a Wrangler fallback', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValue({ ok: false, status: 503 });

    await expect(queryD1Rows('test-db', 'SELECT state FROM rollout')).rejects.toThrow(
      'Cloudflare D1 database list failed (503)'
    );
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('refuses to execute migrations when applied history cannot be parsed', async () => {
    const fixture = createMigrationFixture();
    const api = mockD1((sql) =>
      sql.includes(HISTORY_SELECT) ? historyRows([{ unexpected: 'shape' }]) : undefined
    );

    const result = await runD1Migrations('test-db', fixture.directory);

    expect(result.success).toBe(false);
    expect(result.appliedCount).toBe(0);
    expect(result.error).toContain('Could not read migration history');
    expect(result.error).toContain('Refusing to run migrations');
    expect(api.importActions()).toEqual([]);
  });

  it('records the migration in the same SQL transaction as its schema changes', async () => {
    const fixture = createMigrationFixture();
    let executedSql = '';
    mockD1((sql, kind) => {
      if (kind === 'migration') executedSql = sql;
      return undefined;
    });

    await expect(runD1Migrations('test-db', fixture.directory)).resolves.toEqual({
      success: true,
      appliedCount: 1,
      skippedCount: 0,
    });
    expect(executedSql).toContain('CREATE TABLE existing_schema');
    expect(executedSql).toContain('INSERT INTO authrim_migrations');
    expect(executedSql).toContain(fixture.filename);
    expect(executedSql).toContain("CAST(strftime('%s', 'now') AS INTEGER) * 1000");
    expect(executedSql).not.toMatch(/applied_at[^\n]*\b\d{13}\b/u);
  });

  describe('same-version draft append tail', () => {
    function createAppendFixture() {
      const directory = mkdtempSync(join(tmpdir(), 'authrim-draft-append-'));
      tempDirs.push(directory);
      const baselinePath = join(directory, '001_0_4_0_core_baseline.sql');
      const appendedPath = join(directory, '018_oauth_client_consent_revocations.sql');
      writeFileSync(baselinePath, 'CREATE TABLE existing_schema (id TEXT PRIMARY KEY);');
      writeFileSync(appendedPath, 'CREATE TABLE oauth_client_consent_revocations (id TEXT);');
      return {
        directory,
        baseline: {
          filename: '001_0_4_0_core_baseline.sql',
          checksum: calculateD1MigrationChecksum(baselinePath),
        },
        appended: {
          filename: '018_oauth_client_consent_revocations.sql',
          checksum: calculateD1MigrationChecksum(appendedPath),
        },
      };
    }

    function mockHistory(
      rows: Array<{ filename: string; checksum: string }>,
      executed: string[] = []
    ) {
      return mockD1((sql, kind) => {
        if (kind === 'migration') {
          executed.push(sql);
          return undefined;
        }
        if (sql.includes(HISTORY_SELECT)) {
          return historyRows(rows.map((row) => ({ ...row, applied_at: 1, execution_time_ms: 1 })));
        }
        return undefined;
      });
    }

    it('applies only the unrecorded tail to a database that already holds the baseline', async () => {
      const fixture = createAppendFixture();
      const executed: string[] = [];
      const rows = [fixture.baseline];
      mockHistory(rows, executed);
      const options = {
        manifestFiles: [{ path: fixture.appended.filename, checksum: fixture.appended.checksum }],
        releaseVersion: '0.4.2',
      };

      await expect(
        runD1Migrations('test-db', fixture.directory, undefined, options)
      ).resolves.toEqual({
        success: true,
        appliedCount: 1,
        skippedCount: 0,
      });
      expect(executed).toHaveLength(1);
      expect(executed[0]).toContain('oauth_client_consent_revocations');
      expect(executed[0]).not.toContain('CREATE TABLE existing_schema');

      expect(executed[0]).toContain('INSERT INTO authrim_migrations');
      expect(executed[0]).toContain(fixture.appended.filename);

      // A rerun after the commit is recorded does not execute the migration again.
      rows.push(fixture.appended);
      executed.length = 0;
      await expect(
        runD1Migrations('test-db', fixture.directory, undefined, options)
      ).resolves.toEqual({
        success: true,
        appliedCount: 0,
        skippedCount: 1,
      });
      expect(executed).toHaveLength(0);
    });

    describe('recorded prefix evidence', () => {
      function threeFileFixture() {
        const fixture = createAppendFixture();
        const middlePath = join(fixture.directory, '002_middle.sql');
        writeFileSync(middlePath, 'CREATE TABLE middle_table (id TEXT);');
        const middle = {
          filename: '002_middle.sql',
          checksum: calculateD1MigrationChecksum(middlePath),
        };
        const asFile = (row: { filename: string; checksum: string }) => ({
          path: row.filename,
          checksum: row.checksum,
        });
        return {
          ...fixture,
          middle,
          required: [asFile(fixture.baseline), asFile(middle)],
          tail: [asFile(fixture.appended)],
        };
      }

      it('applies the tail when every recorded prefix file is present and identical', async () => {
        const fixture = threeFileFixture();
        const executed: string[] = [];
        mockHistory([fixture.baseline, fixture.middle], executed);
        await expect(
          runD1Migrations('test-db', fixture.directory, undefined, {
            manifestFiles: fixture.tail,
            requiredAppliedFiles: fixture.required,
            releaseVersion: '0.4.2',
          })
        ).resolves.toEqual({ success: true, appliedCount: 1, skippedCount: 0 });
        expect(executed).toHaveLength(1);
        expect(executed[0]).toContain('oauth_client_consent_revocations');
      });

      it('stops before executing when a prefix file differs from the database', async () => {
        const fixture = threeFileFixture();
        const executed: string[] = [];
        mockHistory([{ ...fixture.baseline, checksum: 'c'.repeat(64) }, fixture.middle], executed);
        await expect(
          runD1Migrations('test-db', fixture.directory, undefined, {
            manifestFiles: fixture.tail,
            requiredAppliedFiles: fixture.required,
            releaseVersion: '0.4.2',
          })
        ).resolves.toMatchObject({
          success: false,
          error: expect.stringContaining('does not match the recorded evidence'),
        });
        expect(executed).toHaveLength(0);
      });

      it('stops before executing when a recorded prefix file is missing', async () => {
        const fixture = threeFileFixture();
        const executed: string[] = [];
        mockHistory([fixture.baseline], executed);
        await expect(
          runD1Migrations('test-db', fixture.directory, undefined, {
            manifestFiles: fixture.tail,
            requiredAppliedFiles: fixture.required,
            releaseVersion: '0.4.2',
          })
        ).resolves.toMatchObject({
          success: false,
          error: expect.stringContaining('002_middle.sql'),
        });
        expect(executed).toHaveLength(0);
      });

      it('reads history with SELECT only and never repairs a missing tracking table', async () => {
        const fixture = threeFileFixture();
        const commands: string[] = [];
        const api = mockD1((sql) => {
          commands.push(sql);
          return sql.includes('SELECT filename, checksum')
            ? apiError(400, 7500, 'D1_ERROR: no such table: authrim_migrations')
            : undefined;
        });
        await expect(
          verifyD1AppliedMigrationFiles('test-db', fixture.required)
        ).resolves.toMatchObject({ success: false });
        expect(commands).toHaveLength(1);
        expect(commands.some((command) => /CREATE TABLE|ALTER TABLE/u.test(command))).toBe(false);
        expect(api.importActions()).toEqual([]);
      });

      it('verifies a database that needs no change without executing anything', async () => {
        const fixture = threeFileFixture();
        const executed: string[] = [];
        mockHistory([fixture.baseline, fixture.middle], executed);
        await expect(verifyD1AppliedMigrationFiles('test-db', fixture.required)).resolves.toEqual({
          success: true,
        });
        mockHistory([fixture.baseline, { ...fixture.middle, checksum: 'd'.repeat(64) }], executed);
        await expect(
          verifyD1AppliedMigrationFiles('test-db', fixture.required)
        ).resolves.toMatchObject({ success: false });
        expect(executed).toHaveLength(0);
      });
    });

    it('lets the runner go on when a required file is held as its superseded drafts', () => {
      const required = [
        {
          path: '002_consolidated.sql',
          checksum: 'c'.repeat(64),
          supersedes: [
            { path: '003_old_a.sql', checksum: 'a'.repeat(64) },
            { path: '004_old_b.sql', checksum: 'b'.repeat(64) },
          ],
        },
      ];
      const pending = { filename: '002_consolidated.sql', status: 'pending' as const };
      const orphaned = (filename: string, appliedChecksum: string) => ({
        filename,
        status: 'orphaned' as const,
        appliedChecksum,
      });
      const both = [
        orphaned('003_old_a.sql', 'a'.repeat(64)),
        orphaned('004_old_b.sql', 'b'.repeat(64)),
      ];
      const unsatisfied = (migrations: unknown[], files = required) =>
        findUnsatisfiedRequiredMigrationFiles(
          migrations as Parameters<typeof findUnsatisfiedRequiredMigrationFiles>[0],
          files
        );
      expect(unsatisfied([pending, ...both])).toEqual([]);
      expect(unsatisfied([pending, both[0]])).toEqual(['002_consolidated.sql']);
      expect(unsatisfied([pending, both[0], orphaned('004_old_b.sql', 'd'.repeat(64))])).toEqual([
        '002_consolidated.sql',
      ]);
      // Without `supersedes` the file itself must be applied, as before.
      expect(
        unsatisfied(
          [pending, ...both],
          [{ path: required[0]!.path, checksum: required[0]!.checksum }]
        )
      ).toEqual(['002_consolidated.sql']);
      // A row of the file itself with another checksum is never accepted through its drafts.
      expect(
        unsatisfied([
          { filename: '002_consolidated.sql', status: 'changed', appliedChecksum: 'e'.repeat(64) },
          ...both,
        ])
      ).toEqual(['002_consolidated.sql']);
      expect(
        unsatisfied([
          { filename: '002_consolidated.sql', status: 'applied', appliedChecksum: 'c'.repeat(64) },
        ])
      ).toEqual([]);
    });

    it('accepts a consolidated file whose superseded drafts are all recorded', async () => {
      const executed: string[] = [];
      const draftA = { filename: '003_old_a.sql', checksum: 'a'.repeat(64) };
      const draftB = { filename: '004_old_b.sql', checksum: 'b'.repeat(64) };
      const required = [
        {
          path: '002_consolidated.sql',
          checksum: 'c'.repeat(64),
          supersedes: [
            { path: draftA.filename, checksum: draftA.checksum },
            { path: draftB.filename, checksum: draftB.checksum },
          ],
        },
      ];
      mockHistory([draftA, draftB], executed);
      await expect(verifyD1AppliedMigrationFiles('test-db', required)).resolves.toEqual({
        success: true,
      });
      // One draft missing, or recorded with another checksum: not evidence.
      mockHistory([draftA], executed);
      await expect(verifyD1AppliedMigrationFiles('test-db', required)).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('002_consolidated.sql'),
      });
      mockHistory([draftA, { ...draftB, checksum: 'd'.repeat(64) }], executed);
      await expect(verifyD1AppliedMigrationFiles('test-db', required)).resolves.toMatchObject({
        success: false,
      });
      // The consolidated file recorded with another checksum is a mismatch even with the drafts.
      mockHistory(
        [{ filename: '002_consolidated.sql', checksum: 'e'.repeat(64) }, draftA, draftB],
        executed
      );
      await expect(verifyD1AppliedMigrationFiles('test-db', required)).resolves.toMatchObject({
        success: false,
      });
      expect(executed).toHaveLength(0);
    });

    it('refuses a database whose recorded tail differs from the draft', async () => {
      const fixture = createAppendFixture();
      const executed: string[] = [];
      mockHistory(
        [fixture.baseline, { filename: fixture.appended.filename, checksum: 'e'.repeat(64) }],
        executed
      );

      await expect(
        runD1Migrations('test-db', fixture.directory, undefined, {
          manifestFiles: [{ path: fixture.appended.filename, checksum: fixture.appended.checksum }],
          releaseVersion: '0.4.2',
        })
      ).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('Applied migration file checksum mismatch'),
      });
      expect(executed).toHaveLength(0);
    });
  });

  it('backfills legacy blank checksums only when a published manifest authorizes it', async () => {
    const fixture = createMigrationFixture();
    const checksum = calculateD1MigrationChecksum(fixture.path);
    let historyQueries = 0;
    let backfillSql = '';
    let backfillAttempts = 0;
    mockD1((command) => {
      if (command.includes(HISTORY_SELECT)) {
        historyQueries += 1;
        return historyRows([
          {
            filename: fixture.filename,
            checksum: historyQueries === 1 ? null : checksum,
            applied_at: 123,
            execution_time_ms: null,
          },
        ]);
      }
      if (command.includes('UPDATE authrim_migrations SET checksum')) {
        backfillSql = command;
        backfillAttempts += 1;
        if (backfillAttempts === 1) return AUTH_ERROR();
      }
      return undefined;
    });

    await expect(
      runD1Migrations('test-db', fixture.directory, undefined, {
        manifestFiles: [{ path: fixture.filename, checksum }],
        releaseVersion: '1.0.0',
        backfillLegacyChecksums: true,
      })
    ).resolves.toEqual({ success: true, appliedCount: 0, skippedCount: 1 });
    expect(backfillSql).toContain(fixture.filename);
    expect(backfillSql).toContain(checksum);
    expect(backfillAttempts).toBe(2);
  });

  it('backfills legacy superseded rows before materializing a consolidated release file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'authrim-release-legacy-superseded-'));
    tempDirs.push(directory);
    const sourcePath = join(directory, '001_draft.sql');
    writeFileSync(sourcePath, 'CREATE TABLE legacy_draft (id TEXT PRIMARY KEY);');
    const sourceChecksum = calculateD1MigrationChecksum(sourcePath);
    rmSync(sourcePath);
    const bundlePath = join(directory, '001_release.sql');
    writeFileSync(bundlePath, 'CREATE TABLE legacy_draft (id TEXT PRIMARY KEY);');
    const bundleChecksum = calculateD1MigrationChecksum(bundlePath);
    let historyQueries = 0;
    let backfillSql = '';
    let consolidatedRecordAttempts = 0;
    mockD1((command) => {
      if (command.includes(HISTORY_SELECT)) {
        historyQueries += 1;
        return historyRows([
          {
            filename: '001_draft.sql',
            checksum: historyQueries === 1 ? null : sourceChecksum,
            applied_at: 123,
            execution_time_ms: null,
          },
        ]);
      }
      if (command.includes('UPDATE authrim_migrations SET checksum')) backfillSql = command;
      if (
        command.includes('INSERT INTO authrim_migrations') &&
        command.includes('001_release.sql')
      ) {
        consolidatedRecordAttempts += 1;
        if (consolidatedRecordAttempts === 1) return apiError(429, 971, 'rate limit exceeded');
      }
      return undefined;
    });

    await expect(
      runD1Migrations('test-db', directory, undefined, {
        manifestFiles: [
          {
            path: '001_release.sql',
            checksum: bundleChecksum,
            supersedes: [{ path: '001_draft.sql', checksum: sourceChecksum }],
          },
        ],
        releaseVersion: '1.0.0',
        backfillLegacyChecksums: true,
      })
    ).resolves.toEqual({ success: true, appliedCount: 0, skippedCount: 1 });
    expect(backfillSql).toContain('001_draft.sql');
    expect(backfillSql).toContain(sourceChecksum);
    expect(consolidatedRecordAttempts).toBe(2);
  });

  it('rejects conflicting checksum evidence in a published release manifest', () => {
    expect(() =>
      collectManifestMigrationChecksumEvidence([
        { path: '001.sql', checksum: 'a'.repeat(64) },
        {
          path: '002.sql',
          checksum: 'b'.repeat(64),
          supersedes: [{ path: '001.sql', checksum: 'c'.repeat(64) }],
        },
      ])
    ).toThrow('Conflicting release manifest checksums: 001.sql');
  });

  it('fails status when a release manifest checksum does not match the local SQL', async () => {
    const fixture = createMigrationFixture();
    mockD1();

    const status = await getD1MigrationStatus('test-db', fixture.directory, 'core', {
      manifestFiles: [{ path: fixture.filename, checksum: 'f'.repeat(64) }],
    });
    expect(status.success).toBe(false);
    expect(status.error).toContain('Release manifest checksum mismatch');
  });

  it('queries environment migration status by pinned UUID while preserving display names', async () => {
    const rootDirectory = mkdtempSync(join(tmpdir(), 'authrim-environment-migration-status-'));
    tempDirs.push(rootDirectory);
    const migrationsRoot = join(rootDirectory, 'migrations');
    mkdirSync(join(migrationsRoot, 'core', 'd1'), { recursive: true });
    mkdirSync(join(migrationsRoot, 'pii', 'd1'), { recursive: true });
    mkdirSync(join(migrationsRoot, 'admin', 'd1'), { recursive: true });
    writeReleaseMigrationManifest(join(migrationsRoot, DRAFT_RELEASE_MANIFEST_FILENAME), {
      formatVersion: 2,
      productVersion: '0.4.0',
      streams: [
        {
          id: 'core-d1',
          schemaFamily: 'core',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['core', 'tenant_core'],
          files: [],
        },
        {
          id: 'pii-d1',
          schemaFamily: 'pii',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['pii', 'tenant_pii'],
          files: [],
        },
        {
          id: 'admin-d1',
          schemaFamily: 'admin',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['admin'],
          files: [],
        },
      ],
    });
    const api = mockD1();

    const status = await getD1MigrationStatusForEnvironment('test', rootDirectory, undefined, {
      productVersion: '0.4.0',
      allowDraft: true,
      databaseIdentifiers: {
        core: 'core-immutable-id',
        pii: 'pii-immutable-id',
        admin: 'admin-immutable-id',
      },
    });

    expect(status.databases.map((database) => database.dbName)).toEqual([
      'test-authrim-core-db',
      'test-authrim-pii-db',
      'test-authrim-admin-db',
    ]);
    const queriedIdentifiers = new Set(
      api
        .callsOf('d1-query')
        .map((call) => /\/d1\/database\/([^/]+)\/query$/u.exec(call.url.pathname)?.[1])
        .filter((value): value is string => typeof value === 'string')
    );
    expect(queriedIdentifiers).toEqual(
      new Set(['core-immutable-id', 'pii-immutable-id', 'admin-immutable-id'])
    );
    expect(queriedIdentifiers.has('test-authrim-core-db')).toBe(false);
  });

  it('fails closed when a pinned environment migration identifier set is incomplete', async () => {
    const rootDirectory = mkdtempSync(join(tmpdir(), 'authrim-environment-migration-status-'));
    tempDirs.push(rootDirectory);
    const migrationsRoot = join(rootDirectory, 'migrations');
    mkdirSync(join(migrationsRoot, 'pii', 'd1'), { recursive: true });
    mkdirSync(join(migrationsRoot, 'admin', 'd1'), { recursive: true });
    writeReleaseMigrationManifest(join(migrationsRoot, DRAFT_RELEASE_MANIFEST_FILENAME), {
      formatVersion: 2,
      productVersion: '0.4.0',
      streams: [
        {
          id: 'core-d1',
          schemaFamily: 'core',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['core', 'tenant_core'],
          files: [],
        },
        {
          id: 'pii-d1',
          schemaFamily: 'pii',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['pii', 'tenant_pii'],
          files: [],
        },
        {
          id: 'admin-d1',
          schemaFamily: 'admin',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['admin'],
          files: [],
        },
      ],
    });

    await expect(
      getD1MigrationStatusForEnvironment('test', rootDirectory, undefined, {
        productVersion: '0.4.0',
        allowDraft: true,
        databaseIdentifiers: { core: 'core-immutable-id' },
      })
    ).rejects.toThrow('fixed_migration_database_id_required:pii');
    expect(execaMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a selected migration file outside the exact release manifest', async () => {
    const fixture = createMigrationFixture();
    const extraFilename = '002_unreleased_schema.sql';
    writeFileSync(join(fixture.directory, extraFilename), 'CREATE TABLE unreleased (id TEXT);');
    const checksum = calculateD1MigrationChecksum(fixture.path);

    const result = await runD1Migrations('test-db', fixture.directory, undefined, {
      manifestFiles: [{ path: fixture.filename, checksum }],
      onlyFiles: new Set([extraFilename]),
      releaseVersion: '1.0.0',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('not part of the selected release manifest');
    expect(execaMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports only migration files selected by the exact release manifest', async () => {
    const fixture = createMigrationFixture();
    writeFileSync(
      join(fixture.directory, '002_unreleased_schema.sql'),
      'CREATE TABLE unreleased (id TEXT);'
    );
    const checksum = calculateD1MigrationChecksum(fixture.path);
    const progress: string[] = [];
    mockD1();

    await expect(
      runD1Migrations('test-db', fixture.directory, (message) => progress.push(message), {
        manifestFiles: [{ path: fixture.filename, checksum }],
        releaseVersion: '0.4.0',
      })
    ).resolves.toEqual({ success: true, appliedCount: 1, skippedCount: 0 });
    expect(progress).toContain('  Found 1 migration files');
    expect(progress).not.toContain('  Found 2 migration files');
  });

  it('auto-discovers supersedes metadata for legacy deploy and tenant call paths', async () => {
    const migrationsRoot = mkdtempSync(join(tmpdir(), 'authrim-release-auto-discovery-'));
    tempDirs.push(migrationsRoot);
    const directory = join(migrationsRoot, 'core', 'd1');
    mkdirSync(directory, { recursive: true });
    const sourceSql = 'CREATE TABLE draft_schema (id TEXT PRIMARY KEY);';
    const sourcePath = join(directory, '001_draft_schema.sql');
    writeFileSync(sourcePath, sourceSql);
    const sourceChecksum = calculateD1MigrationChecksum(sourcePath);
    rmSync(sourcePath);
    const bundlePath = join(directory, '001_release_1_0_0.sql');
    writeFileSync(bundlePath, sourceSql);
    const bundleChecksum = calculateD1MigrationChecksum(bundlePath);
    writeReleaseMigrationManifest(join(migrationsRoot, DRAFT_RELEASE_MANIFEST_FILENAME), {
      formatVersion: 2,
      productVersion: '1.0.0',
      streams: [
        {
          id: 'core-d1',
          schemaFamily: 'core',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['core', 'tenant_core'],
          files: [
            {
              path: '001_release_1_0_0.sql',
              checksum: bundleChecksum,
              supersedes: [{ path: '001_draft_schema.sql', checksum: sourceChecksum }],
            },
          ],
        },
      ],
    });
    const api = mockD1((sql) =>
      sql.includes(HISTORY_SELECT)
        ? historyRows([
            {
              filename: '001_draft_schema.sql',
              checksum: sourceChecksum,
              applied_at: 123,
              execution_time_ms: 1,
            },
          ])
        : undefined
    );

    await expect(runD1Migrations('test-db', directory)).resolves.toEqual({
      success: true,
      appliedCount: 0,
      skippedCount: 1,
    });
    expect(api.importActions()).toEqual([]);
    expect(api.queries().some((sql) => sql.includes('001_release_1_0_0.sql'))).toBe(true);
  });

  it('materializes a consolidated bundle in status when all draft sources were applied', async () => {
    const migrationsRoot = mkdtempSync(join(tmpdir(), 'authrim-release-status-'));
    tempDirs.push(migrationsRoot);
    const directory = join(migrationsRoot, 'core', 'd1');
    mkdirSync(directory, { recursive: true });
    const sourceSql = 'CREATE TABLE status_draft (id TEXT PRIMARY KEY);';
    const sourcePath = join(directory, '001_status_draft.sql');
    writeFileSync(sourcePath, sourceSql);
    const sourceChecksum = calculateD1MigrationChecksum(sourcePath);
    rmSync(sourcePath);
    const bundlePath = join(directory, '001_release_1_0_0.sql');
    writeFileSync(bundlePath, sourceSql);
    const bundleChecksum = calculateD1MigrationChecksum(bundlePath);
    writeReleaseMigrationManifest(join(migrationsRoot, DRAFT_RELEASE_MANIFEST_FILENAME), {
      formatVersion: 2,
      productVersion: '1.0.0',
      streams: [
        {
          id: 'core-d1',
          schemaFamily: 'core',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['core', 'tenant_core'],
          files: [
            {
              path: '001_release_1_0_0.sql',
              checksum: bundleChecksum,
              supersedes: [{ path: '001_status_draft.sql', checksum: sourceChecksum }],
            },
          ],
        },
      ],
    });
    mockD1((sql) =>
      sql.includes(HISTORY_SELECT)
        ? historyRows([
            {
              filename: '001_status_draft.sql',
              checksum: sourceChecksum,
              applied_at: 123,
              execution_time_ms: 7,
            },
          ])
        : undefined
    );

    const status = await getD1MigrationStatus('test-db', directory, 'core', {
      materializeSuperseded: true,
    });

    expect(status.success).toBe(true);
    expect(status.counts).toEqual({ total: 1, applied: 1, pending: 0, changed: 0, orphaned: 0 });
    expect(status.migrations).toEqual([
      expect.objectContaining({
        filename: '001_release_1_0_0.sql',
        status: 'applied',
        appliedChecksum: bundleChecksum,
        appliedAt: 123,
        executionTimeMs: 7,
      }),
    ]);
  });

  it('treats a transient lost response as committed when the atomic history row exists', async () => {
    const fixture = createMigrationFixture();
    const checksum = calculateD1MigrationChecksum(fixture.path);
    let historyQueries = 0;
    const api = mockD1((sql, kind) => {
      if (kind === 'migration') {
        return apiError(500, 7500, 'InternalError after commit; please retry');
      }
      if (sql.includes(HISTORY_SELECT)) {
        historyQueries += 1;
        return historyRows(
          historyQueries === 1
            ? []
            : [
                {
                  filename: fixture.filename,
                  checksum,
                  applied_at: 123,
                  execution_time_ms: null,
                },
              ]
        );
      }
      return undefined;
    });

    await expect(runD1Migrations('test-db', fixture.directory)).resolves.toEqual({
      success: true,
      appliedCount: 1,
      skippedCount: 0,
    });
    expect(api.importActions().filter((action) => action === 'ingest')).toHaveLength(1);
  });

  it('uses the discovered logical stream instead of recursively applying nested database roles', async () => {
    const migrationsRoot = mkdtempSync(join(tmpdir(), 'authrim-stream-filter-'));
    tempDirs.push(migrationsRoot);
    const directory = join(migrationsRoot, 'core', 'd1');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, '001_core.sql'), 'CREATE TABLE core_only (id TEXT);');
    for (const nested of ['pii', 'admin']) {
      const nestedDirectory = join(migrationsRoot, nested, 'd1');
      mkdirSync(nestedDirectory, { recursive: true });
      writeFileSync(
        join(nestedDirectory, `001_${nested}.sql`),
        `CREATE TABLE ${nested}_only (id TEXT);`
      );
    }
    const coreChecksum = calculateD1MigrationChecksum(join(directory, '001_core.sql'));
    writeReleaseMigrationManifest(join(migrationsRoot, DRAFT_RELEASE_MANIFEST_FILENAME), {
      formatVersion: 2,
      productVersion: '1.0.0',
      streams: [
        {
          id: 'core-d1',
          schemaFamily: 'core',
          dialect: 'sqlite',
          targetKind: 'cloudflare-d1',
          logicalRoles: ['core', 'tenant_core'],
          files: [{ path: '001_core.sql', checksum: coreChecksum }],
        },
      ],
    });
    const executedFiles: string[] = [];
    mockD1((sql, kind) => {
      if (kind === 'migration') executedFiles.push(sql);
      return undefined;
    });

    await expect(runD1Migrations('tenant-core', directory)).resolves.toEqual({
      success: true,
      appliedCount: 1,
      skippedCount: 0,
    });
    expect(executedFiles).toHaveLength(1);
    expect(executedFiles[0]).toContain('core_only');
    expect(executedFiles[0]).not.toContain('pii_only');
    expect(executedFiles[0]).not.toContain('admin_only');
  });
});
