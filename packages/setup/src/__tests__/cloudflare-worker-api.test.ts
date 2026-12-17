import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bulkUpdateWorkerSecrets,
  createWorkerDeployment,
  createWorkerVersionWithSecrets,
  getLatestWorkerDeployment,
  getWorkerVersionDetail,
  listDeployableWorkerVersions,
  listWorkerDeployments,
  listWorkerSecrets,
  WorkerApiOutcomeUnknownError,
} from '../core/cloudflare.js';
import { jsonResponse, textResponse } from './fixtures/cloudflare-d1-api.js';
import {
  createFakeWorkersApi,
  TEST_ACCOUNT_ID,
  workersApiError,
  workersApiResult,
  type FakeWorkersApi,
  type FakeWorkersApiHandler,
} from './fixtures/cloudflare-workers-api.js';

const WORKER = 'test-ar-auth';
const SCRIPT_PATH = `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/${WORKER}`;
const SECRET_VALUE = 'super-secret-value-that-must-not-leak';

let api: FakeWorkersApi;

function install(handler?: FakeWorkersApiHandler): FakeWorkersApi {
  api = createFakeWorkersApi(handler);
  vi.stubGlobal('fetch', api.fetch);
  return api;
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

beforeEach(() => {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', TEST_ACCOUNT_ID);
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  install();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Worker secret, version and deployment REST helpers', () => {
  it('lists secrets with GET …/secrets and returns the result as-is', async () => {
    install(() => workersApiResult([{ name: 'A', type: 'secret_text' }]));

    await expect(listWorkerSecrets(WORKER)).resolves.toEqual([{ name: 'A', type: 'secret_text' }]);
    const [call] = api.calls;
    expect(call?.method).toBe('GET');
    expect(call?.url.pathname).toBe(`${SCRIPT_PATH}/secrets`);
    expect(call?.headers.authorization).toBe('Bearer test-token');
  });

  it('sets and deletes secrets with one merge-patch PATCH to …/secrets-bulk', async () => {
    await bulkUpdateWorkerSecrets(WORKER, { NEW_SECRET: SECRET_VALUE, OLD_SECRET: null });

    const [call] = api.calls;
    expect(call?.method).toBe('PATCH');
    expect(call?.url.pathname).toBe(`${SCRIPT_PATH}/secrets-bulk`);
    expect(call?.headers['content-type']).toBe('application/merge-patch+json');
    expect(call?.body).toEqual({
      secrets: {
        NEW_SECRET: { name: 'NEW_SECRET', text: SECRET_VALUE, type: 'secret_text' },
        OLD_SECRET: null,
      },
    });
    expect(call?.url.toString()).not.toContain(SECRET_VALUE);
  });

  it('creates an undeployed secret version with PATCH …/workers/workers/{name}/versions/latest', async () => {
    install(() => workersApiResult({ id: 'version-new' }));

    await expect(
      createWorkerVersionWithSecrets(WORKER, {
        secrets: { TOKEN: SECRET_VALUE, OLD: null },
        tag: 'generation-tag',
      })
    ).resolves.toEqual({ id: 'version-new' });
    const [call] = api.calls;
    expect(call?.method).toBe('PATCH');
    expect(call?.url.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/workers/${WORKER}/versions/latest`
    );
    expect(call?.headers['content-type']).toBe('application/merge-patch+json');
    expect(call?.body).toEqual({
      env: { TOKEN: { type: 'secret_text', text: SECRET_VALUE }, OLD: null },
      annotations: { 'workers/message': 'Bulk updated 2 secrets', 'workers/tag': 'generation-tag' },
    });
  });

  it('reads one version with GET …/versions/{id}', async () => {
    install((call) => workersApiResult({ id: call.versionId, resources: { bindings: [] } }));

    await expect(getWorkerVersionDetail(WORKER, 'version-1')).resolves.toEqual({
      id: 'version-1',
      resources: { bindings: [] },
    });
    expect(api.calls[0]?.url.pathname).toBe(`${SCRIPT_PATH}/versions/version-1`);
  });

  it('lists the ten newest deployable versions oldest first, as `versions list --json` did', async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      id: `version-${index}`,
      metadata: { created_on: `2026-12-${String(index + 1).padStart(2, '0')}T00:00:00Z` },
    })).reverse();
    install(() => workersApiResult({ items }));

    const versions = (await listDeployableWorkerVersions(WORKER)) as Array<{ id: string }>;
    expect(versions.map((version) => version.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `version-${index + 2}`)
    );
    const [call] = api.calls;
    expect(call?.url.pathname).toBe(`${SCRIPT_PATH}/versions`);
    expect(call?.url.searchParams.get('deployable')).toBe('true');
  });

  it('lists deployments oldest first and reads the newest as the latest deployment', async () => {
    const deployments = [
      { id: 'newest', created_on: '2026-12-03T00:00:00Z' },
      { id: 'middle', created_on: '2026-12-02T00:00:00Z' },
      { id: 'oldest', created_on: '2026-12-01T00:00:00Z' },
    ];
    install(() => workersApiResult({ deployments }));

    await expect(listWorkerDeployments(WORKER)).resolves.toEqual([...deployments].reverse());
    await expect(getLatestWorkerDeployment(WORKER)).resolves.toEqual(deployments[0]);
    expect(api.calls.every((call) => call.url.pathname === `${SCRIPT_PATH}/deployments`)).toBe(
      true
    );

    install(() => workersApiResult({ deployments: [] }));
    await expect(getLatestWorkerDeployment(WORKER)).rejects.toThrow('has no deployments');
  });

  it('creates a percentage deployment with POST …/deployments', async () => {
    install(() => workersApiResult({ id: 'deployment-1' }));

    await createWorkerDeployment(WORKER, [
      { versionId: 'version-old', percentage: 90 },
      { versionId: 'version-new', percentage: 10 },
    ]);
    const [call] = api.calls;
    expect(call?.method).toBe('POST');
    expect(call?.url.pathname).toBe(`${SCRIPT_PATH}/deployments`);
    expect(call?.headers['content-type']).toBe('application/json');
    expect(call?.body).toEqual({
      strategy: 'percentage',
      versions: [
        { version_id: 'version-old', percentage: 90 },
        { version_id: 'version-new', percentage: 10 },
      ],
      annotations: {},
      code_update_strategy: { mode: 'deferred', max_delay: 300 },
    });
  });

  it('deploys <env>-ar-lib-core with the immediate Durable Object code update strategy', async () => {
    install(() => workersApiResult({ id: 'deployment-1' }));

    await createWorkerDeployment('test-ar-lib-core', [
      { versionId: 'version-new', percentage: 100 },
    ]);
    const [call] = api.calls;
    expect(call?.url.pathname).toBe(
      `/client/v4/accounts/${TEST_ACCOUNT_ID}/workers/scripts/test-ar-lib-core/deployments`
    );
    expect((call?.body as { code_update_strategy?: unknown }).code_update_strategy).toEqual({
      mode: 'immediate',
    });
  });

  it('refuses traffic that does not total 100% without sending anything', async () => {
    await expect(
      createWorkerDeployment(WORKER, [{ versionId: 'version-1', percentage: 50 }])
    ).rejects.toThrow('cloudflare_worker_deployment_traffic_invalid');
    expect(api.calls).toHaveLength(0);
  });

  it.each([
    ['secrets-bulk', () => bulkUpdateWorkerSecrets(WORKER, { TOKEN: SECRET_VALUE })],
    [
      'versions/latest',
      () => createWorkerVersionWithSecrets(WORKER, { secrets: { TOKEN: SECRET_VALUE } }),
    ],
    [
      'deployments',
      () => createWorkerDeployment(WORKER, [{ versionId: 'version-1', percentage: 100 }]),
    ],
  ])('never resends the %s mutation after a 503 or a lost response', async (_label, mutate) => {
    install(() => workersApiError(503, 7010, 'Service unavailable'));
    const unavailable = await rejectionOf(mutate());
    expect(api.calls).toHaveLength(1);
    expect(unavailable.message).toContain('HTTP status 503');
    expect(unavailable.message).toContain('[code: 7010]');
    expect(unavailable.message).not.toContain(SECRET_VALUE);
    expect(unavailable.message).not.toContain(WORKER);

    install(() => {
      throw new TypeError('fetch failed');
    });
    const lost = await rejectionOf(mutate());
    expect(api.calls).toHaveLength(1);
    expect(lost.message).toMatch(/network error/u);
    expect(lost.message).not.toContain(SECRET_VALUE);

    install(() => new Promise(() => undefined));
    const timedOut = await rejectionOf(mutate());
    expect(api.calls).toHaveLength(1);
    expect(timedOut.message).toMatch(/timed out/u);
    expect(timedOut.message).not.toContain(SECRET_VALUE);
  });

  it('keeps the HTTP status, Cloudflare code and Retry-After seconds in a rate-limit error', async () => {
    install(() => workersApiError(429, 971, 'Please wait and consider throttling', '7'));

    const error = await rejectionOf(bulkUpdateWorkerSecrets(WORKER, { TOKEN: SECRET_VALUE }));
    expect(error.message).toBe(
      'Cloudflare Worker secret bulk update failed: HTTP status 429: ' +
        'Please wait and consider throttling [code: 971]; retry-after: 7'
    );
    expect(api.calls).toHaveLength(1);
  });

  it('keeps the not-found code deploy recovery reads', async () => {
    install(() => workersApiError(404, 10007, 'This Worker does not exist on your account.'));

    await expect(listWorkerDeployments(WORKER)).rejects.toThrow(
      'This Worker does not exist on your account. [code: 10007]'
    );
  });

  it('sends nothing once the deadline has passed', async () => {
    await expect(
      bulkUpdateWorkerSecrets(WORKER, { TOKEN: SECRET_VALUE }, { deadlineAt: Date.now() - 1 })
    ).rejects.toThrow('was not sent: its operation deadline passed');
    expect(api.calls).toHaveLength(0);
  });

  it('aborts the in-flight request with the caller signal', async () => {
    const controller = new AbortController();
    install((call) => {
      expect(call.signal?.aborted).toBe(false);
      controller.abort();
      return new Promise(() => undefined);
    });

    await expect(listWorkerSecrets(WORKER, { signal: controller.signal })).rejects.toThrow(
      'request was cancelled'
    );
    expect(api.calls[0]?.signal?.aborted).toBe(true);
  });

  it('uses the pinned account and rejects an invalid Worker name before sending', async () => {
    const otherAccount = 'fedcba9876543210fedcba9876543210';
    await listWorkerSecrets(WORKER, { accountId: otherAccount });
    expect(api.calls[0]?.url.pathname).toBe(
      `/client/v4/accounts/${otherAccount}/workers/scripts/${WORKER}/secrets`
    );

    await expect(listWorkerSecrets('../other')).rejects.toThrow('cloudflare_worker_name_invalid');
    expect(api.calls).toHaveLength(1);
  });

  it('sends an explicit apiToken instead of the operator credential, once, without leaking it', async () => {
    const token = 'dedicated-workers-token-value';
    install(() => workersApiError(401, 10000, 'Authentication error'));

    const error = await rejectionOf(listWorkerDeployments(WORKER, { apiToken: ` ${token} ` }));
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.headers.authorization).toBe(`Bearer ${token}`);
    expect(api.calls[0]?.url.pathname).toBe(`${SCRIPT_PATH}/deployments`);
    expect(error.message).toContain('Authentication error');
    expect(error.message).not.toContain(token);
    expect(JSON.stringify(error)).not.toContain(token);
  });

  it('keeps the pinned account for an explicit apiToken', async () => {
    const otherAccount = 'fedcba9876543210fedcba9876543210';
    await listWorkerDeployments(WORKER, { apiToken: 'dedicated', accountId: otherAccount });
    expect(api.calls[0]?.url.pathname).toBe(
      `/client/v4/accounts/${otherAccount}/workers/scripts/${WORKER}/deployments`
    );
    expect(api.calls[0]?.headers.authorization).toBe('Bearer dedicated');
  });

  it.each([
    ['a truncated JSON body', () => textResponse('{"success":tr', 200)],
    ['an empty envelope', () => jsonResponse({}, 200)],
  ])('treats %s on a 2xx mutation as an unknown outcome, never as success', async (_, answer) => {
    install(() => answer());

    const error = await rejectionOf(
      createWorkerDeployment(WORKER, [{ versionId: 'v1', percentage: 100 }])
    );
    expect(error).toBeInstanceOf(WorkerApiOutcomeUnknownError);
    expect(error.message).toMatch(/outcome is unknown/u);
    expect(api.calls).toHaveLength(1);
  });

  it('rejects an unreadable 2xx read instead of returning an empty result', async () => {
    install(() => textResponse('<html>gateway</html>', 200));

    const error = await rejectionOf(listWorkerSecrets(WORKER));
    expect(error).not.toBeInstanceOf(WorkerApiOutcomeUnknownError);
    expect(error.message).toMatch(/unreadable success response/u);
  });

  it('reports a 5xx mutation as an unknown outcome that still reads as transient', async () => {
    install(() => workersApiError(503, 10013, 'Service unavailable'));

    const error = await rejectionOf(bulkUpdateWorkerSecrets(WORKER, { A: SECRET_VALUE }));
    expect(error).toBeInstanceOf(WorkerApiOutcomeUnknownError);
    expect(error.message).toMatch(/HTTP status 503/u);
    expect(error.message).not.toContain(SECRET_VALUE);
  });

  it('keeps a 4xx mutation rejection definite', async () => {
    install(() => workersApiError(400, 10021, 'Invalid secret'));

    const error = await rejectionOf(bulkUpdateWorkerSecrets(WORKER, { A: SECRET_VALUE }));
    expect(error).not.toBeInstanceOf(WorkerApiOutcomeUnknownError);
    expect(error.message).toMatch(/HTTP status 400/u);
  });

  it('sends nothing when the caller has already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const error = await rejectionOf(listWorkerSecrets(WORKER, { signal: controller.signal }));
    expect(error.message).toMatch(/was cancelled/u);
    expect(api.calls).toHaveLength(0);
  });
});
