import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execaMock = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: execaMock }));

import { buildRuntimeProfileSeedSql, seedRuntimeProfiles } from '../core/cloudflare.js';
import { createDefaultConfig } from '../core/config.js';
import {
  apiError,
  createFakeCloudflareApi,
  setTestCloudflareCredentials,
} from './fixtures/cloudflare-d1-api.js';

const ok = { exitCode: 0, stdout: '', stderr: '', timedOut: false };

function configWith(backend: 'kv' | 'database') {
  const config = createDefaultConfig('dev');
  config.profiles.registry.backend = backend;
  config.profiles.seed.audit = [
    {
      id: 'custom:audit:http-export',
      label: 'HTTP Export',
      primary: null,
      archive: null,
      sinks: [{ type: 'http', url: 'https://example.com/audit' }],
    },
  ];
  return config;
}

describe('seedRuntimeProfiles writes D1 first, for every backend', () => {
  const fetchMock = vi.fn();
  let restoreCredentials: () => void = () => undefined;

  function useApi(options: Parameters<typeof createFakeCloudflareApi>[0] = {}) {
    const api = createFakeCloudflareApi({
      databases: [{ name: 'core-db', uuid: 'core-db-id' }],
      ...options,
    });
    fetchMock.mockImplementation(api.fetch);
    return api;
  }

  beforeEach(() => {
    execaMock.mockReset();
    execaMock.mockResolvedValue(ok);
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    restoreCredentials = setTestCloudflareCredentials();
  });

  afterEach(() => {
    restoreCredentials();
    vi.unstubAllGlobals();
  });

  it('with the KV backend: the D1 row first (the source of truth), then the KV projection', async () => {
    const api = useApi();
    const result = await seedRuntimeProfiles('dev', configWith('kv'), undefined, {
      databaseIdentifier: 'core-db',
      configNamespaceId: 'config-namespace-id',
    });
    expect(result).toMatchObject({ success: true, backend: 'kv', seededCount: 1 });
    const writes = api.calls.filter((call) => call.kind === 'd1-query' || call.kind === 'kv-put');
    expect(writes.map((call) => call.kind)).toEqual(['d1-query', 'kv-put']);
    const sql = String((writes[0]?.body as { sql?: unknown }).sql);
    expect(sql).toContain('core_coordination_state');
    expect(sql).toContain('profile_registry');
    expect(writes[0]?.url.pathname).toContain('/d1/database/core-db-id/query');
    // Remote and by the locked namespace ID.
    expect(writes[1]?.url.pathname).toContain(
      '/storage/kv/namespaces/config-namespace-id/values/' +
        encodeURIComponent('profile-registry:audit:custom:audit:http-export')
    );
    // The same payload goes to both.
    const kvValue = writes[1]?.rawBody ?? '';
    expect(kvValue).not.toBe('');
    expect(sql).toContain(kvValue.replace(/'/g, "''"));
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('with the KV backend: fails before KV without the AUTHRIM_CONFIG namespace ID', async () => {
    const api = useApi();
    const result = await seedRuntimeProfiles('dev', configWith('kv'), undefined, {
      databaseIdentifier: 'core-db',
    });
    expect(result).toMatchObject({
      success: false,
      error: 'authrim_config_namespace_required_for_profile_seed',
    });
    expect(api.callsOf('d1-query')).toHaveLength(1);
    expect(api.callsOf('kv-put')).toHaveLength(0);
  });

  it('with the KV backend: nothing is written to KV when the D1 seed fails', async () => {
    const api = useApi({
      onQuery: () => apiError(400, 7500, 'no such table: core_coordination_state'),
    });
    const result = await seedRuntimeProfiles('dev', configWith('kv'), undefined, {
      databaseIdentifier: 'core-db',
      configNamespaceId: 'config-namespace-id',
    });
    expect(result.success).toBe(false);
    expect(api.callsOf('d1-query')).toHaveLength(1);
    expect(api.callsOf('kv-put')).toHaveLength(0);
  });

  it('with the database backend: D1 only', async () => {
    const api = useApi();
    const result = await seedRuntimeProfiles('dev', configWith('database'), undefined, {
      databaseIdentifier: 'core-db',
    });
    expect(result).toMatchObject({ success: true, backend: 'database' });
    expect(api.callsOf('d1-query')).toHaveLength(1);
    expect(api.callsOf('kv-put')).toHaveLength(0);
  });
});

describe('the seed SQL replaces a tombstone', () => {
  it('overwrites a deleted-profile row (an explicit seed is the operator intent)', () => {
    let sqlite3: string | null = null;
    try {
      sqlite3 = execFileSync('which', ['sqlite3'], { encoding: 'utf-8' }).trim() || null;
    } catch {
      sqlite3 = null;
    }
    if (!sqlite3) return;
    const dbPath = join(mkdtempSync(join(tmpdir(), 'authrim-profile-seed-')), 'test.db');
    const run = (sql: string) =>
      execFileSync(sqlite3 as string, [dbPath], { input: sql, encoding: 'utf-8' });
    run(`CREATE TABLE core_coordination_state (
      scope_id TEXT NOT NULL,
      namespace TEXT NOT NULL,
      state_key TEXT NOT NULL,
      value_json TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_id, namespace, state_key));
      INSERT INTO core_coordination_state (scope_id, namespace, state_key, value_json, created_at, updated_at)
        VALUES ('__global__', 'profile_registry', 'audit:custom:audit:http-export', '{"__authrim_profile_deleted":true}', 1, 1);`);
    run(buildRuntimeProfileSeedSql(configWith('kv')) as string);
    const stored = execFileSync(
      sqlite3,
      [
        dbPath,
        "SELECT value_json FROM core_coordination_state WHERE scope_id = '__global__' AND namespace = 'profile_registry' AND state_key = 'audit:custom:audit:http-export'",
      ],
      { encoding: 'utf-8' }
    );
    expect(stored).toContain('"type":"http"');
    expect(stored).not.toContain('__authrim_profile_deleted');
  });
});
