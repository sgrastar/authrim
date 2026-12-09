import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execaMock = vi.hoisted(() => vi.fn());
const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('execa', () => ({
  execa: execaMock,
}));

import {
  deleteR2Bucket,
  deleteWorker,
  getD1Info,
  getWorkerDeployments,
  getWorkerVersion,
  listPagesProjects,
  normalizeWorkerDeploymentsResponse,
} from '../core/cloudflare.js';

type FetchInit = { method?: string; body?: unknown };

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const API_BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}`;

function apiResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  };
}

describe('Cloudflare REST-only resource helpers', () => {
  const originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const originalApiToken = process.env.CLOUDFLARE_API_TOKEN;

  beforeEach(() => {
    execaMock.mockReset();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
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

  function withoutCredentials() {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
  }

  describe('getD1Info', () => {
    it('maps the D1 database detail response looked up by exact name', async () => {
      const uuid = '11111111-1111-4111-8111-111111111111';
      fetchMock.mockImplementation(async (rawUrl: string | URL) => {
        const url = new URL(String(rawUrl));
        if (url.pathname.endsWith('/d1/database')) {
          return apiResponse({
            success: true,
            result: [
              { name: 'prod-authrim-core', uuid },
              { name: 'prod-authrim-core-copy', uuid: '22222222-2222-4222-8222-222222222222' },
            ],
            result_info: { page: 1, per_page: 1000, count: 2, total_count: 2 },
          });
        }
        return apiResponse({
          success: true,
          result: {
            uuid,
            name: 'prod-authrim-core',
            created_at: '2026-05-18T07:36:06.414Z',
            file_size: 1_234_567,
            num_tables: 42,
            running_in_region: 'APAC',
          },
        });
      });

      await expect(getD1Info('prod-authrim-core')).resolves.toEqual({
        name: 'prod-authrim-core',
        createdAt: '2026-05-18T07:36:06.414Z',
        databaseSize: '1.23 MB',
        numTables: 42,
        region: 'APAC',
      });
      expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe(`${API_BASE}/d1/database/${uuid}`);
      expect(execaMock).not.toHaveBeenCalled();
    });

    it('returns empty details without Wrangler when credentials are unavailable', async () => {
      withoutCredentials();

      await expect(getD1Info('prod-authrim-core')).resolves.toEqual({
        name: 'prod-authrim-core',
        createdAt: null,
        databaseSize: null,
        numTables: null,
        region: null,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(execaMock).not.toHaveBeenCalled();
    });
  });

  describe('deleteWorker', () => {
    it('force-deletes the Worker script through the REST API', async () => {
      fetchMock.mockResolvedValueOnce(apiResponse({ success: true, result: null }));

      await expect(deleteWorker('test-ar-lib-core')).resolves.toBe(true);
      const [url, init] = fetchMock.mock.calls[0] as [string, FetchInit];
      expect(url).toBe(`${API_BASE}/workers/scripts/test-ar-lib-core?force=true`);
      expect(init.method).toBe('DELETE');
      expect(execaMock).not.toHaveBeenCalled();
    });

    it('treats a provider 404 as already absent without retrying', async () => {
      fetchMock.mockResolvedValue(
        apiResponse(
          {
            success: false,
            errors: [{ code: 10_007, message: 'workers.api.error.script_not_found' }],
          },
          404
        )
      );

      await expect(deleteWorker('test-ar-missing')).resolves.toBe(false);
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('fails without contacting Cloudflare when credentials are unavailable', async () => {
      withoutCredentials();

      await expect(deleteWorker('test-ar-lib-core')).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(execaMock).not.toHaveBeenCalled();
    });
  });

  describe('Worker deployment and version inventory', () => {
    it('labels deployment sources the way Wrangler does', () => {
      const deployment = (row: Record<string, unknown>) =>
        normalizeWorkerDeploymentsResponse({
          success: true,
          result: {
            deployments: [{ created_on: '2026-05-18T07:36:06.414Z', versions: [], ...row }],
          },
        });

      expect(deployment({ source: 'dash' })).toMatchObject({
        source: 'Dashboard 🖥️',
        author: null,
        versionId: null,
      });
      expect(deployment({ source: 'wrangler' }).source).toBe('Wrangler 🤠');
      expect(deployment({ source: 'sdk' }).source).toBe('Other (sdk)');
      expect(
        deployment({ source: 'wrangler', annotations: { 'workers/triggered_by': 'secret' } }).source
      ).toBe('Secret Change');
      expect(
        deployment({ source: 'wrangler', annotations: { 'workers/triggered_by': 'custom' } }).source
      ).toBe('Unknown (custom)');
    });

    it('rejects empty or malformed deployment lists', () => {
      expect(() =>
        normalizeWorkerDeploymentsResponse({ success: true, result: { deployments: [] } })
      ).toThrow('cloudflare_worker_deployment_response_empty');
      expect(() =>
        normalizeWorkerDeploymentsResponse({
          success: true,
          result: { deployments: [{ created_on: 'not-a-date' }] },
        })
      ).toThrow('cloudflare_worker_deployment_response_invalid');
    });

    it('fails closed when the provider returns a different Worker version', async () => {
      fetchMock.mockResolvedValueOnce(
        apiResponse({ success: true, result: { id: '33333333-3333-4333-8333-333333333333' } })
      );

      await expect(
        getWorkerVersion('test-ar-lib-core', '22222222-2222-4222-8222-222222222222')
      ).rejects.toThrow('cloudflare_worker_version_id_mismatch');
    });

    it('requires Cloudflare API credentials with a login hint', async () => {
      withoutCredentials();

      await expect(getWorkerDeployments('test-ar-lib-core')).rejects.toThrow(
        /Cloudflare API credentials are unavailable for Worker deployment inventory for test-ar-lib-core; .*Run: /
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(execaMock).not.toHaveBeenCalled();
    });
  });

  describe('credential-less callers', () => {
    it('throws for Pages project inventory instead of invoking Wrangler', async () => {
      withoutCredentials();

      await expect(listPagesProjects()).rejects.toThrow(
        'Cloudflare API credentials are unavailable for Pages project inventory'
      );
      expect(execaMock).not.toHaveBeenCalled();
    });

    it('fails R2 bucket deletion before reading identity through Wrangler', async () => {
      withoutCredentials();
      const ownershipId = '11111111-1111-4111-8111-111111111111';

      await expect(
        deleteR2Bucket('prod-audit-archive', {
          ownership: {
            name: 'prod-audit-archive',
            creationDate: '2026-08-31T00:00:00.000Z',
            ownershipMarkerKey: `__authrim_setup__/ownership-v1-${ownershipId}.json`,
            ownershipId,
          },
        })
      ).resolves.toMatchObject({
        status: 'failed',
        error: expect.stringContaining('Cloudflare API credentials are unavailable'),
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(execaMock).not.toHaveBeenCalled();
    });
  });
});
