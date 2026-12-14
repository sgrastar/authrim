import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureLoginUiClient } from '../core/login-ui-client.js';
import { buildBrowserClientMetadata } from '../core/browser-client-metadata.js';
import { generateAllSecrets, saveKeysToDirectory } from '../core/keys.js';

function textResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ensureLoginUiClient', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let tempDir = '';
  let adminBearerToken = '';

  beforeEach(async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();

    const testTempRoot = join(process.cwd(), '.tmp-tests');
    await mkdir(testTempRoot, { recursive: true });
    tempDir = await mkdtemp(join(testTempRoot, 'authrim-login-ui-client-'));
    adminBearerToken = 'secret-token';
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('sends a different Idempotency-Key for a retry that names a new salt', async () => {
    const keys: string[] = [];
    fetchMock.mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'POST') {
        keys.push(headers.get('Idempotency-Key') ?? '');
        return jsonResponse({ client: { client_id: 'client-123' } });
      }
      return jsonResponse({ clients: [], pagination: { total: 0 } });
    });
    const request = {
      apiBaseUrl: 'http://localhost:8787',
      loginUiUrl: 'http://localhost:8787',
      keysDir: tempDir,
      adminBearerToken,
      retryDelayMs: 1,
      maxRetries: 1,
    };

    await ensureLoginUiClient(request);
    await ensureLoginUiClient(request);
    await ensureLoginUiClient({ ...request, idempotencyKeySalt: 'retry-1' });

    // The server replays a stored failure for a repeated key; a salt makes a new request.
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    for (const key of keys) expect(key).toMatch(/^setup-login-ui-[a-f0-9]{32}$/u);
  });

  it('retries when the router is not yet reachable on workers.dev', async () => {
    const progress: string[] = [];

    fetchMock
      .mockResolvedValueOnce(
        textResponse(
          JSON.stringify({
            error_code: 1042,
            error_name: 'workers_dev_script_not_found',
            detail: 'No Workers script was found for this host on workers.dev.',
          }),
          404
        )
      )
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-123',
            client_name: 'Login UI',
          },
        })
      );

    const resultPromise = ensureLoginUiClient({
      apiBaseUrl: 'https://single-ar-router.example.workers.dev',
      loginUiUrl: 'https://single-ar-login-ui.workers.dev',
      keysDir: tempDir,
      adminBearerToken,
      onProgress: (message) => progress.push(message),
      retryDelayMs: 1,
      maxRetries: 2,
    });

    const result = await resultPromise;

    expect(result).toEqual({
      success: true,
      clientId: 'client-123',
      alreadyExists: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(progress.some((message) => message.includes('Retrying in'))).toBe(true);
  });

  it('retries while the runtime lookup registry is propagating', async () => {
    const progress: string[] = [];

    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        textResponse(
          JSON.stringify({
            error: 'server_error',
            details: 'lookup_registry_snapshot_unavailable',
          }),
          500
        )
      )
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-after-registry-publication',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://auth.example.test',
      loginUiUrl: 'https://auth.example.test',
      keysDir: tempDir,
      adminBearerToken,
      onProgress: (message) => progress.push(message),
      retryDelayMs: 1,
      maxRetries: 2,
    });

    expect(result).toEqual({
      success: true,
      clientId: 'client-after-registry-publication',
      alreadyExists: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(progress.some((message) => message.includes('runtime lookup registry'))).toBe(true);
  });

  it('keeps waiting past the retry count while the lookup registry is propagating', async () => {
    const progress: string[] = [];
    const propagating = () =>
      textResponse(
        JSON.stringify({
          error: 'lookup_registry_snapshot_unavailable',
          error_description: 'Runtime lookup registry snapshot is propagating; retry shortly',
        }),
        503
      );
    for (let round = 0; round < 5; round += 1) {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
        .mockResolvedValueOnce(propagating());
    }
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({ client: { client_id: 'client-after-wait', client_name: 'Login UI' } })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://auth.example.test',
      loginUiUrl: 'https://auth.example.test',
      keysDir: tempDir,
      adminBearerToken,
      onProgress: (message) => progress.push(message),
      retryDelayMs: 1,
      // Five propagation answers are more than the retry count allows on its own.
      maxRetries: 2,
      propagationWaitMs: 60_000,
    });

    expect(result).toEqual({ success: true, clientId: 'client-after-wait', alreadyExists: false });
    // Said once, with the reason and that nothing needs to be rerun.
    expect(progress.filter((message) => message.startsWith('Paused:'))).toHaveLength(1);
    expect(progress.some((message) => /\d+s left\)\. Retrying in/u.test(message))).toBe(true);
  });

  it('does not spend the retry count of other errors on propagation rounds', async () => {
    const list = () => jsonResponse({ clients: [], pagination: { total: 0 } });
    const propagating = () =>
      textResponse(JSON.stringify({ error: 'lookup_registry_snapshot_unavailable' }), 503);
    // Three propagation rounds, then one ordinary temporary error, then success. With
    // `maxRetries: 2` the ordinary error is the first of its kind and is retried.
    for (let round = 0; round < 3; round += 1) {
      fetchMock.mockResolvedValueOnce(list()).mockResolvedValueOnce(propagating());
    }
    fetchMock
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(textResponse('Bad Gateway', 502))
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(
        jsonResponse({ client: { client_id: 'client-after-mix', client_name: 'Login UI' } })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://auth.example.test',
      loginUiUrl: 'https://auth.example.test',
      keysDir: tempDir,
      adminBearerToken,
      retryDelayMs: 1,
      maxRetries: 2,
      propagationWaitMs: 60_000,
    });

    expect(result).toEqual({ success: true, clientId: 'client-after-mix', alreadyExists: false });
  });

  it('keeps waiting when another API candidate fails differently in the same round', async () => {
    let rounds = 0;
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
      const target = String(url);
      if (target.startsWith('https://second.example.test')) throw new Error('fetch failed');
      if (init?.method !== 'POST') return jsonResponse({ clients: [], pagination: { total: 0 } });
      rounds += 1;
      return rounds <= 4
        ? textResponse(JSON.stringify({ error: 'lookup_registry_snapshot_unavailable' }), 503)
        : jsonResponse({
            client: { client_id: 'client-first-candidate', client_name: 'Login UI' },
          });
    });

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://first.example.test',
      apiBaseUrls: ['https://first.example.test', 'https://second.example.test'],
      loginUiUrl: 'https://first.example.test',
      keysDir: tempDir,
      adminBearerToken,
      retryDelayMs: 1,
      maxRetries: 2,
      propagationWaitMs: 60_000,
    });

    expect(result).toMatchObject({ success: true, clientId: 'client-first-candidate' });
  });

  it('stops with the reason when the lookup registry does not propagate in time', async () => {
    let clock = 0;
    fetchMock.mockImplementation(async (_url: unknown, init?: { method?: string }) => {
      clock += 20_000;
      return init?.method === 'POST'
        ? textResponse(JSON.stringify({ error: 'lookup_registry_snapshot_unavailable' }), 503)
        : jsonResponse({ clients: [], pagination: { total: 0 } });
    });

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://auth.example.test',
      loginUiUrl: 'https://auth.example.test',
      keysDir: tempDir,
      adminBearerToken,
      retryDelayMs: 1,
      maxRetries: 50,
      propagationWaitMs: 60_000,
      now: () => clock,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('lookup_registry_snapshot_unavailable');
    expect(result.error).toContain('did not finish propagating within 1 minute(s)');
  });

  it('sends X-Tenant-Id for tenant-scoped admin APIs', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-tenant',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://single-ar-router.example.workers.dev',
      loginUiUrl: 'https://single-ar-login-ui.workers.dev',
      keysDir: tempDir,
      adminBearerToken,
      tenantId: 'default',
      maxRetries: 1,
    });

    expect(result.success).toBe(true);
    const firstCallHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    const secondCallHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(firstCallHeaders['X-Tenant-Id']).toBe('default');
    expect(secondCallHeaders['X-Tenant-Id']).toBe('default');
  });

  it('uses setup machine private_key_jwt for Admin API access', async () => {
    const secrets = generateAllSecrets('login-ui-test-key');
    await saveKeysToDirectory(secrets, { targetDir: tempDir });

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'machine-admin-token',
          token_type: 'Bearer',
          expires_in: 600,
          scope: 'admin:clients:*',
        })
      )
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-machine',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://single-ar-router.example.workers.dev',
      loginUiUrl: 'https://single-ar-login-ui.workers.dev',
      keysDir: tempDir,
      tenantId: 'default',
      maxRetries: 1,
    });

    expect(result).toEqual({
      success: true,
      clientId: 'client-machine',
      alreadyExists: false,
    });

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://single-ar-router.example.workers.dev/token'
    );

    const tokenBody = new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(tokenBody.get('grant_type')).toBe('client_credentials');
    expect(tokenBody.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    );

    const listHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    const createHeaders = fetchMock.mock.calls[2]?.[1]?.headers as Record<string, string>;
    expect(listHeaders.Authorization).toBe('Bearer machine-admin-token');
    expect(createHeaders.Authorization).toBe('Bearer machine-admin-token');
  });

  it('retries setup machine token acquisition while workers.dev router is propagating', async () => {
    const secrets = generateAllSecrets('login-ui-test-key');
    await saveKeysToDirectory(secrets, { targetDir: tempDir });
    const progress: string[] = [];

    fetchMock
      .mockResolvedValueOnce(
        textResponse(
          JSON.stringify({
            error_code: 1042,
            error_name: 'workers_dev_script_not_found',
            detail: 'No Workers script was found for this host on workers.dev.',
          }),
          404
        )
      )
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'machine-admin-token',
          token_type: 'Bearer',
          expires_in: 600,
          scope: 'admin:clients:*',
        })
      )
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-machine-after-retry',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://single-ar-router.example.workers.dev',
      loginUiUrl: 'https://single-ar-login-ui.workers.dev',
      keysDir: tempDir,
      tenantId: 'default',
      onProgress: (message) => progress.push(message),
      retryDelayMs: 1,
      maxRetries: 2,
    });

    expect(result).toEqual({
      success: true,
      clientId: 'client-machine-after-retry',
      alreadyExists: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(progress.some((message) => message.includes('Retrying in'))).toBe(true);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://single-ar-router.example.workers.dev/token'
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://single-ar-router.example.workers.dev/token'
    );
  });

  it('prefers a tenant-scoped API candidate for setup machine provisioning', async () => {
    const secrets = generateAllSecrets('login-ui-test-key');
    await saveKeysToDirectory(secrets, { targetDir: tempDir });

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'tenant-machine-admin-token',
          token_type: 'Bearer',
          expires_in: 600,
          scope: 'admin:clients:*',
        })
      )
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'tenant-login-ui-client',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://base.example.test',
      apiBaseUrls: ['https://first.example.test', 'https://base.example.test'],
      loginUiUrl: 'https://login.example.test',
      keysDir: tempDir,
      tenantId: 'first',
      maxRetries: 1,
    });

    expect(result).toEqual({
      success: true,
      clientId: 'tenant-login-ui-client',
      alreadyExists: false,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://first.example.test/token');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://first.example.test/api/admin/clients?search=Login%20UI&limit=10'
    );
    const listHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(listHeaders.Authorization).toBe('Bearer tenant-machine-admin-token');
    expect(listHeaders['X-Tenant-Id']).toBe('first');
  });

  it('falls back to the legacy primary when a tenant-scoped Admin API candidate fails', async () => {
    fetchMock
      .mockResolvedValueOnce(
        textResponse(
          JSON.stringify({
            error: 'not_found',
            error_description: 'Tenant not found',
          }),
          404
        )
      )
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'tenant-login-ui-client',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://base.example.test',
      apiBaseUrls: ['https://first.example.test'],
      loginUiUrl: 'https://login.example.test',
      keysDir: tempDir,
      adminBearerToken,
      tenantId: 'first',
      maxRetries: 1,
    });

    expect(result).toEqual({
      success: true,
      clientId: 'tenant-login-ui-client',
      alreadyExists: false,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://first.example.test/api/admin/clients?search=Login%20UI&limit=10'
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://base.example.test/api/admin/clients?search=Login%20UI&limit=10'
    );
  });

  it('creates the built-in Login UI client with browser refresh tokens disabled', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-login-ui',
            client_name: 'Login UI',
          },
        })
      );

    await ensureLoginUiClient({
      apiBaseUrl: 'https://single-ar-router.example.workers.dev',
      loginUiUrl: 'https://login.example.test',
      keysDir: tempDir,
      adminBearerToken,
      maxRetries: 1,
    });

    const createBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    const createHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(createHeaders['Idempotency-Key']).toMatch(/^setup-login-ui-[a-f0-9]{32}$/u);
    expect(createBody).toMatchObject({
      description: 'System-managed public OAuth client used by the built-in Authrim Login UI.',
      token_endpoint_auth_method: 'none',
      require_pkce: true,
      browser_public_client_mode: 'cookie_fallback',
      browser_refresh_token_policy: 'disabled',
      web_origin_registry: {
        origins: [
          {
            origin: 'https://login.example.test',
            cors: { allowed: true },
            handoff_allowed: true,
            iframe_allowed: false,
          },
        ],
      },
    });
    expect(createBody).not.toHaveProperty('dpop_bound_access_tokens');
  });

  it('reuses the create idempotency key across transient retries', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(textResponse('Service unavailable', 503))
      .mockResolvedValueOnce(jsonResponse({ clients: [], pagination: { total: 0 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          client: {
            client_id: 'client-after-retry',
            client_name: 'Login UI',
          },
        })
      );

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://single-ar-router.example.workers.dev',
      loginUiUrl: 'https://login.example.test',
      keysDir: tempDir,
      adminBearerToken,
      tenantId: 'default',
      retryDelayMs: 1,
      maxRetries: 2,
    });

    expect(result.success).toBe(true);
    const firstHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    const secondHeaders = fetchMock.mock.calls[3]?.[1]?.headers as Record<string, string>;
    expect(firstHeaders['Idempotency-Key']).toBe(secondHeaders['Idempotency-Key']);
  });

  it('updates Login UI callbacks and origins when the canonical issuer changes', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          clients: [
            {
              client_id: 'client-login-ui',
              client_name: 'Login UI',
              is_trusted: true,
              redirect_uris: ['https://old-login.example.test/callback'],
              token_endpoint_auth_method: 'none',
              require_pkce: true,
              browser_refresh_token_policy: 'disabled',
              description:
                'System-managed public OAuth client used by the built-in Authrim Login UI.',
            },
          ],
          pagination: { total: 1 },
        })
      )
      .mockResolvedValueOnce(jsonResponse({ client: { client_id: 'client-login-ui' } }));

    const result = await ensureLoginUiClient({
      apiBaseUrl: 'https://auth.example.test',
      loginUiUrl: 'https://auth.example.test',
      keysDir: tempDir,
      adminBearerToken,
      maxRetries: 1,
    });

    expect(result).toEqual({ success: true, clientId: 'client-login-ui', alreadyExists: true });
    const updateBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    expect(updateBody.redirect_uris).toEqual([
      'https://auth.example.test/callback',
      'https://auth.example.test/reauth/callback',
      'https://auth.example.test/device/callback',
      'https://auth.example.test/ciba/callback',
    ]);
    expect(updateBody.web_origin_registry).toMatchObject({
      origins: [{ origin: 'https://auth.example.test' }],
    });
  });

  it('builds token_session browser client metadata with DPoP-bound refresh token opt-in', () => {
    expect(
      buildBrowserClientMetadata({
        clientName: 'Browser Token App',
        redirectUris: ['https://app.example.test/callback'],
        allowedRedirectOrigins: ['https://app.example.test'],
        sessionProfile: 'token_session',
      })
    ).toMatchObject({
      client_name: 'Browser Token App',
      token_endpoint_auth_method: 'none',
      require_pkce: true,
      browser_public_client_mode: 'strict',
      browser_refresh_token_policy: 'dpop_bound',
      dpop_bound_access_tokens: true,
      allowed_redirect_origins: ['https://app.example.test'],
      web_origin_registry: {
        origins: [
          {
            origin: 'https://app.example.test',
            cors: { allowed: true },
            handoff_allowed: true,
            iframe_allowed: false,
          },
        ],
      },
    });
  });
});
