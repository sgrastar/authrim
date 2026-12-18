import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDefaultConfig } from '../core/config.js';
import { runGeneratedAuthFlowSmoke } from '../core/generated-auth-flow-smoke.js';
import { generateAllSecrets, saveKeysToDirectory } from '../core/keys.js';
import { stubFetchWithCloudflareApi } from './fixtures/cloudflare-d1-api.js';

vi.mock('execa', () => ({
  execa: vi.fn(async () => ({ stdout: '', stderr: '', all: '', exitCode: 0 })),
}));

async function createGeneratedEnv(grantTypes: string[]) {
  const testTempRoot = join(process.cwd(), '.tmp-tests');
  await mkdir(testTempRoot, { recursive: true });
  const baseDir = await mkdtemp(join(testTempRoot, 'authrim-auth-smoke-'));
  const env = 'single';
  const envDir = join(baseDir, '.authrim', env);
  const keysDir = join(baseDir, '.authrim-keys', env);
  await mkdir(envDir, { recursive: true });
  await mkdir(keysDir, { recursive: true });

  const config = createDefaultConfig(env);
  config.oidc.grantTypes = grantTypes;
  config.urls = {
    api: { custom: null, auto: 'https://single-ar-router.example.workers.dev' },
    loginUi: { custom: null, auto: 'https://single-login.workers.dev', sameAsApi: false },
    adminUi: { custom: null, auto: 'https://single-admin.workers.dev', sameAsApi: false },
  };

  await writeFile(join(envDir, 'config.json'), JSON.stringify(config, null, 2));
  await writeFile(
    join(envDir, 'lock.json'),
    JSON.stringify({
      version: '1.0.0',
      env,
      createdAt: '2026-08-31T00:00:00.000Z',
      d1: {
        DB_ADMIN: { id: 'admin-immutable-id', name: `${env}-authrim-admin-db` },
      },
      kv: {},
    })
  );
  await saveKeysToDirectory(generateAllSecrets('auth-flow-setup-key'), { targetDir: keysDir });

  return { baseDir, env };
}

function mockSetupMachineToken(fetchMock: ReturnType<typeof vi.fn>) {
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        access_token: 'machine-admin-token',
        token_type: 'Bearer',
        expires_in: 600,
        scope: 'admin:clients:*',
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    )
  );
}

function mockAdminClientLifecycle(fetchMock: ReturnType<typeof vi.fn>) {
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        client: {
          client_id: 'client-1',
          client_secret: 'secret-1',
          client_name: 'Generated Auth Flow Smoke Client',
        },
      }),
      { status: 201, headers: { 'content-type': 'application/json' } }
    )
  );
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ client: { client_id: 'client-1' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  );
  fetchMock.mockImplementationOnce(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { client_name?: string };
    return new Response(
      JSON.stringify({ client: { client_id: 'client-1', client_name: body.client_name } }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
  });
}

describe('generated auth flow smoke', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('runs admin-client + client_credentials smoke against a generated environment', async () => {
    const { baseDir, env } = await createGeneratedEnv([
      'authorization_code',
      'refresh_token',
      'client_credentials',
    ]);

    const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    const d1Api = stubFetchWithCloudflareApi(fetchMock, vi.stubGlobal, vi.stubEnv, {
      databases: [{ name: 'single-authrim-admin-db', uuid: 'admin-immutable-id' }],
    });

    mockSetupMachineToken(fetchMock);
    mockAdminClientLifecycle(fetchMock);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: 'access-1', token_type: 'Bearer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ active: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ revoked: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ active: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    const result = await runGeneratedAuthFlowSmoke({ baseDir, env });
    // The validation machine SQL (bootstrap and cleanup) ran on the pinned admin D1 by its ID.
    expect(d1Api.callsOf('d1-query').length).toBeGreaterThan(0);
    for (const call of d1Api.callsOf('d1-query')) {
      expect(call.url.pathname).toMatch(/\/d1\/database\/admin-immutable-id\/query$/u);
    }

    expect(result.ok).toBe(true);
    expect(result.clientId).toBe('client-1');
    expect(result.checks.map((check) => check.id)).toContain('token-introspect-after-revoke');
    const createHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(createHeaders['Idempotency-Key']).toMatch(/^setup-auth-flow-smoke-client-\d+$/u);
    // The client registered client_secret_basic, so it authenticates with HTTP Basic at the token,
    // introspection and revocation endpoints, never with credentials in the body.
    // (The first token call is the setup machine's own, before the client exists.)
    const clientCalls = fetchMock.mock.calls
      .filter(([input]) => /\/(?:token|introspect|revoke)$/u.test(String(input)))
      .slice(1);
    expect(clientCalls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/token',
      '/introspect',
      '/revoke',
      '/introspect',
    ]);
    for (const [, init] of clientCalls) {
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe(
        `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`
      );
      const body = new URLSearchParams(String(init?.body));
      expect(body.has('client_id')).toBe(false);
      expect(body.has('client_secret')).toBe(false);
    }
  });

  it('downgrades client_credentials unsupported response to warning in auto mode', async () => {
    const { baseDir, env } = await createGeneratedEnv([
      'authorization_code',
      'refresh_token',
      'client_credentials',
    ]);

    const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
    const d1Api = stubFetchWithCloudflareApi(fetchMock, vi.stubGlobal, vi.stubEnv, {
      databases: [{ name: 'single-authrim-admin-db', uuid: 'admin-immutable-id' }],
    });

    mockSetupMachineToken(fetchMock);
    mockAdminClientLifecycle(fetchMock);
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'unsupported_grant_type',
          error_description: 'disabled',
        }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    const result = await runGeneratedAuthFlowSmoke({ baseDir, env, clientCredentialsMode: 'auto' });
    // The validation machine SQL (bootstrap and cleanup) ran on the pinned admin D1 by its ID.
    expect(d1Api.callsOf('d1-query').length).toBeGreaterThan(0);
    for (const call of d1Api.callsOf('d1-query')) {
      expect(call.url.pathname).toMatch(/\/d1\/database\/admin-immutable-id\/query$/u);
    }

    expect(result.ok).toBe(true);
    expect(result.checks.find((check) => check.id === 'client-credentials-token')?.status).toBe(
      'warn'
    );
  });
});
