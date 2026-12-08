import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const execaMock = vi.hoisted(() => vi.fn());
vi.mock('execa', () => ({ execa: execaMock }));

import {
  executeD1Command,
  executeD1Migration,
  getKVKeyByNamespaceId,
  getOptionalKVKeyByNamespaceId,
  putKVKeyByNamespaceId,
  queryD1Rows,
  type LocalWranglerTarget,
} from '../core/cloudflare.js';
import {
  createFakeCloudflareApi,
  setTestCloudflareCredentials,
} from './fixtures/cloudflare-d1-api.js';

const fetchMock = vi.fn();

const target: LocalWranglerTarget = {
  configPath: '/repo/.authrim-local/local/seed/wrangler.toml',
  persistTo: '/repo/.authrim-local/local/state',
  cwd: '/repo',
};

function argsOfLastCall(): string[] {
  const [, args] = execaMock.mock.calls.at(-1)!;
  return args as string[];
}

describe('D1 and KV helpers with a local target', () => {
  beforeEach(() => {
    execaMock.mockReset();
    execaMock.mockResolvedValue({ exitCode: 0, stdout: '[]', stderr: '' });
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    // Local targets never reach the Cloudflare API.
    vi.unstubAllGlobals();
  });

  it('runs D1 commands against the local state, never --remote', async () => {
    await executeD1Command('local-authrim-core-db', 'SELECT 1', { target });
    const args = argsOfLastCall();
    expect(args).toEqual(
      expect.arrayContaining([
        'd1',
        'execute',
        'local-authrim-core-db',
        '--local',
        '--persist-to',
        target.persistTo,
        '-c',
        target.configPath,
      ])
    );
    expect(args).not.toContain('--remote');
    expect(execaMock.mock.calls.at(-1)![2]).toMatchObject({ cwd: '/repo' });
  });

  it('still targets the remote database (through the D1 API) when no target is given', async () => {
    const restore = setTestCloudflareCredentials();
    try {
      const api = createFakeCloudflareApi({
        databases: [{ name: 'prod-authrim-core-db', uuid: 'core-id' }],
      });
      fetchMock.mockImplementation(api.fetch);
      await executeD1Command('prod-authrim-core-db', 'SELECT 1');
      expect(api.queries()).toEqual(['SELECT 1']);
      expect(execaMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('queries local rows without the Cloudflare API fallback', async () => {
    execaMock.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify([{ results: [{ n: 1 }], success: true }]),
      stderr: '',
    });
    await expect(queryD1Rows('db', 'SELECT 1 AS n', { target })).resolves.toEqual([{ n: 1 }]);
    expect(execaMock).toHaveBeenCalledTimes(1);
  });

  it('writes, reads and lists KV in the local state', async () => {
    await putKVKeyByNamespaceId('LOCAL-SETTINGS', 'key', 'value', { target, expirationTtl: 60 });
    expect(argsOfLastCall()).toEqual(
      expect.arrayContaining([
        'kv',
        'key',
        'put',
        'key',
        '--namespace-id',
        'LOCAL-SETTINGS',
        '--local',
        '--persist-to',
        target.persistTo,
        '--ttl',
        '60',
      ])
    );
    expect(argsOfLastCall()).not.toContain('--remote');

    execaMock.mockResolvedValue({ exitCode: 0, stdout: 'value', stderr: '' });
    await getKVKeyByNamespaceId('LOCAL-SETTINGS', 'key', target);
    expect(argsOfLastCall()).toContain('--local');
    expect(argsOfLastCall()).not.toContain('--remote');

    execaMock.mockResolvedValue({ exitCode: 0, stdout: '[]', stderr: '' });
    await expect(
      getOptionalKVKeyByNamespaceId('LOCAL-SETTINGS', 'key', target)
    ).resolves.toBeNull();
    expect(argsOfLastCall()).toEqual(expect.arrayContaining(['kv', 'key', 'list', '--local']));
  });

  it('keeps the remote KV default (through the KV API) when no target is given', async () => {
    const restore = setTestCloudflareCredentials();
    try {
      const api = createFakeCloudflareApi();
      fetchMock.mockImplementation(api.fetch);
      await putKVKeyByNamespaceId('namespace-id', 'key', 'value');
      expect(api.kv.get('namespace-id/key')).toBe('value');
      expect(execaMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('executes a migration file against the local database', async () => {
    const directory = await mkdtemp(join(process.cwd(), '.tmp-local-target-'));
    try {
      await mkdir(directory, { recursive: true });
      const file = join(directory, '001.sql');
      await writeFile(file, 'CREATE TABLE t (id INTEGER);');
      const result = await executeD1Migration('local-authrim-core-db', file, undefined, { target });
      expect(result).toEqual({ success: true });
      expect(argsOfLastCall()).toEqual(
        expect.arrayContaining(['d1', 'execute', '--local', '--file'])
      );
      expect(argsOfLastCall()).not.toContain('--remote');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
