import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execaMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('execa', () => ({
  execa: execaMock,
}));

import {
  checkAdminSetupStatus,
  getOptionalKVKeyByNamespaceId,
  listKVNamespaces,
  parseKVKeyListOutput,
} from '../core/cloudflare.js';

describe('Cloudflare KV namespace listing', () => {
  it('recognizes an absent completion key without issuing a key GET that returns 404', async () => {
    execaMock.mockResolvedValueOnce({ exitCode: 0, stdout: '[]', stderr: '' });
    await expect(checkAdminSetupStatus('config-id')).resolves.toEqual({ completed: false });
    expect(execaMock).toHaveBeenCalledTimes(1);
  });

  it('recognizes a registered administrator from the exact completion key', async () => {
    execaMock
      .mockResolvedValueOnce({ exitCode: 0, stdout: '[{"name":"setup:completed"}]', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'true\n', stderr: '' });
    await expect(checkAdminSetupStatus('config-id')).resolves.toEqual({ completed: true });
  });

  it('keeps namespace and authorization failures distinct from an absent completion key', async () => {
    execaMock.mockRejectedValueOnce(new Error('namespace not found (404)'));
    const status = await checkAdminSetupStatus('config-id');
    expect(status.completed).toBe(false);
    expect(status.error).toContain('404');
  });

  const originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const originalApiToken = process.env.CLOUDFLARE_API_TOKEN;

  beforeEach(() => {
    execaMock.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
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
    vi.unstubAllGlobals();
  });

  it('rejects API rows that do not have the KV namespace shape', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: [{ title: 'missing-id' }] }),
    });

    await expect(listKVNamespaces()).rejects.toThrow('did not contain a title and ID');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('rejects duplicate API KV titles', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [
          { title: 'same-title', id: 'first-id' },
          { title: 'same-title', id: 'second-id' },
        ],
      }),
    });

    await expect(listKVNamespaces()).rejects.toThrow('duplicate resource name');
  });

  it('parses exact KV key inventory and reads only an exact match', async () => {
    expect(parseKVKeyListOutput('[{"name":"region_shard_config:tenant-a"}]')).toEqual([
      { name: 'region_shard_config:tenant-a' },
    ]);
    execaMock
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify([
          { name: 'region_shard_config:tenant-a' },
          { name: 'region_shard_config:tenant-a:other' },
        ]),
        stderr: '',
      })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '{"version":2}', stderr: '' });

    await expect(
      getOptionalKVKeyByNamespaceId('namespace-a', 'region_shard_config:tenant-a')
    ).resolves.toBe('{"version":2}');
    expect(execaMock).toHaveBeenNthCalledWith(
      1,
      'npx',
      [
        'wrangler',
        'kv',
        'key',
        'list',
        '--namespace-id',
        'namespace-a',
        '--prefix',
        'region_shard_config:tenant-a',
        '--remote',
      ],
      expect.objectContaining({
        reject: false,
        timeout: 60000,
        env: expect.objectContaining({ WRANGLER_LOG: 'log' }),
      })
    );
    expect(execaMock.mock.calls[1]?.[2]?.env?.WRANGLER_LOG).toBe('log');
  });

  it('returns null without issuing a value read when the exact KV key is absent', async () => {
    execaMock.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify([{ name: 'region_shard_config:tenant-a:other' }]),
      stderr: '',
    });
    await expect(
      getOptionalKVKeyByNamespaceId('namespace-a', 'region_shard_config:tenant-a')
    ).resolves.toBeNull();
    expect(execaMock).toHaveBeenCalledOnce();
  });

  it('prefers the Cloudflare API when CI credentials are available', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [{ title: 'TEST-AUTHRIM_CONFIG', id: 'current-config-id' }],
        result_info: { total_count: 1 },
      }),
    });

    await expect(listKVNamespaces()).resolves.toEqual([
      { title: 'TEST-AUTHRIM_CONFIG', id: 'current-config-id' },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      new URL(
        'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/storage/kv/namespaces?page=1&per_page=1000'
      ),
      expect.objectContaining({
        headers: { Authorization: 'Bearer test-token' },
        signal: expect.any(AbortSignal),
      })
    );
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('surfaces a Cloudflare API failure without falling back to Wrangler', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValue({ ok: false, status: 503 });

    await expect(listKVNamespaces()).rejects.toThrow('Cloudflare KV namespace list failed (503)');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('requires Cloudflare API credentials instead of invoking Wrangler', async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;

    await expect(listKVNamespaces()).rejects.toThrow(
      'Cloudflare API credentials are unavailable for KV namespace inventory'
    );
    expect(execaMock).not.toHaveBeenCalled();
  });
});
