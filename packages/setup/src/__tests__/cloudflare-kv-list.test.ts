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
import {
  apiError,
  createFakeCloudflareApi,
  TEST_ACCOUNT_ID,
  textResponse,
} from './fixtures/cloudflare-d1-api.js';

function useKvApi(options: Parameters<typeof createFakeCloudflareApi>[0] = {}) {
  process.env.CLOUDFLARE_ACCOUNT_ID = TEST_ACCOUNT_ID;
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  const api = createFakeCloudflareApi(options);
  fetchMock.mockImplementation(api.fetch);
  return api;
}

describe('Cloudflare KV namespace listing', () => {
  it('recognizes an absent completion key from the KV "key not found" response', async () => {
    const api = useKvApi();
    await expect(checkAdminSetupStatus('config-id')).resolves.toEqual({ completed: false });
    expect(api.callsOf('kv-get')).toHaveLength(1);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('recognizes a registered administrator from the exact completion key', async () => {
    useKvApi({ kv: new Map([['config-id/setup:completed', 'true\n']]) });
    await expect(checkAdminSetupStatus('config-id')).resolves.toEqual({ completed: true });
  });

  it('keeps namespace and authorization failures distinct from an absent completion key', async () => {
    useKvApi({ onKvGet: () => apiError(404, 10013, 'namespace not found') });
    const status = await checkAdminSetupStatus('config-id');
    expect(status.completed).toBe(false);
    expect(status.error).toContain('404');

    useKvApi({ onKvGet: () => apiError(403, 10000, 'Authentication error') });
    const denied = await checkAdminSetupStatus('config-id');
    expect(denied.completed).toBe(false);
    expect(denied.error).toContain('code: 10000');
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

  it('parses exact KV key inventory output from a local Wrangler target', () => {
    expect(parseKVKeyListOutput('[{"name":"region_shard_config:tenant-a"}]')).toEqual([
      { name: 'region_shard_config:tenant-a' },
    ]);
  });

  it('reads an optional remote KV value with one GET of the exact encoded key', async () => {
    const api = useKvApi({
      kv: new Map([['namespace-a/region_shard_config:tenant-a', '{"version":2}']]),
    });

    await expect(
      getOptionalKVKeyByNamespaceId('namespace-a', 'region_shard_config:tenant-a')
    ).resolves.toBe('{"version":2}');
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.url.toString()).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCOUNT_ID}/storage/kv/namespaces/namespace-a/values/region_shard_config%3Atenant-a`
    );
    expect(api.calls[0]?.headers.authorization).toBe('Bearer test-token');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('returns null for a remote KV key that is absent', async () => {
    const api = useKvApi({
      kv: new Map([['namespace-a/region_shard_config:tenant-a:other', 'other']]),
    });
    await expect(
      getOptionalKVKeyByNamespaceId('namespace-a', 'region_shard_config:tenant-a')
    ).resolves.toBeNull();
    expect(api.callsOf('kv-get')).toHaveLength(1);
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('does not read a raw 404 body as an absent KV key', async () => {
    useKvApi({ onKvGet: () => textResponse('not json', 404) });
    await expect(
      getOptionalKVKeyByNamespaceId('namespace-a', 'region_shard_config:tenant-a')
    ).rejects.toThrow('HTTP status 404');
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
