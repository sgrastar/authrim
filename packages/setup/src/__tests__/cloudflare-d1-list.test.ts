import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execaMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('execa', () => ({
  execa: execaMock,
}));

import { listD1Databases } from '../core/cloudflare.js';

describe('Cloudflare D1 database listing', () => {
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

  it('rejects API rows that do not have the D1 database shape', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: [{ name: 'missing-uuid' }] }),
    });

    await expect(listD1Databases()).rejects.toThrow('did not contain a name and UUID');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('rejects duplicate API D1 names', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [
          { name: 'same-name', uuid: 'first-id' },
          { name: 'same-name', uuid: 'second-id' },
        ],
      }),
    });

    await expect(listD1Databases()).rejects.toThrow('duplicate resource name');
  });

  it('prefers the Cloudflare API when CI credentials are available', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [{ name: 'test-authrim-core-db', uuid: 'current-core-id' }],
        result_info: { total_count: 1 },
      }),
    });

    await expect(listD1Databases()).resolves.toEqual([
      { name: 'test-authrim-core-db', uuid: 'current-core-id' },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      new URL(
        'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/d1/database?page=1&per_page=1000'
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
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });

    await expect(listD1Databases()).rejects.toThrow('Cloudflare D1 database list failed (403)');
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('requires Cloudflare API credentials instead of invoking Wrangler', async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;

    await expect(listD1Databases()).rejects.toThrow(
      /Cloudflare API credentials are unavailable for D1 database inventory.*Run: /u
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('rejects a repeated API page instead of satisfying total_count with duplicates', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [{ name: 'repeated', uuid: 'repeated-id' }],
        result_info: { count: 1, page: 1, per_page: 1, total_count: 2, total_pages: 2 },
      }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [{ name: 'repeated', uuid: 'repeated-id' }],
        result_info: { count: 1, page: 1, per_page: 1, total_count: 2, total_pages: 2 },
      }),
    });
    await expect(listD1Databases()).rejects.toThrow('duplicate resource identity');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
