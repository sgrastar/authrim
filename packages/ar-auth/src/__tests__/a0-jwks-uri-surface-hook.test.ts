/**
 * A0 plumbing (§17.3 item 8): the request-object `jwks_uri` early-check hook at /authorize. With
 * no protocol surface (Cloudflare) it is a no-op and the key is fetched as before; a surface that
 * does not mount `client_jwks_uri` refuses before any fetch.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core/types/env';
import {
  DEFAULT_CLIENT,
  createAuthorizeApp,
  createMockEnv,
  redirectedError,
} from './helpers/mut-authorize-env';

const mockGetClient = vi.hoisted(() =>
  vi.fn<(env: unknown, clientId: string) => Promise<Record<string, unknown> | null>>()
);
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getClient: mockGetClient,
    getClientCached: vi.fn((_c: unknown, env: unknown, clientId: string) =>
      mockGetClient(env, clientId)
    ),
    resolveAuthCorePersistenceAdapterFromEnv: vi.fn(
      async (env: { DB: unknown }, partition?: string) =>
        (
          actual as unknown as {
            ensureDatabaseAdapter: (db: unknown, partition?: string) => unknown;
          }
        ).ensureDatabaseAdapter(env.DB, partition)
    ),
  };
});

/** A surface that mounts discovery only; each case lists the features it mounts. */
function surfaceMounting(features: NonNullable<Env['OIDC_PROTOCOL_SURFACE']>['features']) {
  return {
    version: 2,
    endpoints: ['discovery', 'jwks', 'webfinger'],
    grantTypes: [],
    responseTypes: [],
    responseModes: [],
    subjectTypes: ['public'],
    tokenEndpointAuthMethods: [],
    requestObjects: { byValue: false },
    logout: [],
    features,
  } as NonNullable<Env['OIDC_PROTOCOL_SURFACE']>;
}

let app: Hono<{ Bindings: Env }>;
let env: Env;
let keys: { publicKey: CryptoKey; privateKey: CryptoKey };
let publicJwk: JWK;
const fetchMock = vi.fn();

beforeAll(async () => {
  keys = await generateKeyPair('RS256', { extractable: true });
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'rp-1', alg: 'RS256', use: 'sig' };
});

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  mockGetClient.mockResolvedValue({ ...DEFAULT_CLIENT, jwks_uri: 'https://rp.example.org/jwks' });
  app = createAuthorizeApp();
  env = createMockEnv();
});
afterEach(() => vi.unstubAllGlobals());

async function signedRequest(claims: Record<string, unknown>) {
  const request = await new SignJWT({
    client_id: 'test-client',
    redirect_uri: 'https://example.com/callback',
    response_type: 'code',
    scope: 'openid',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'rp-1' })
    .setIssuer('test-client')
    .setAudience('https://test.example.com')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keys.privateKey);
  return app.request(
    `/authorize?client_id=test-client&request=${encodeURIComponent(request)}`,
    { method: 'GET' },
    env
  );
}

describe('/authorize request-object jwks_uri hook (A0)', () => {
  it('is a no-op with no surface: the key is fetched as before', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const response = await signedRequest({ scope: 'openid nope', state: 's' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(redirectedError(response).params.get('error')).toBe('invalid_scope');
  });

  it('refuses before any fetch on a surface that does not mount client jwks_uri', async () => {
    env.OIDC_PROTOCOL_SURFACE = surfaceMounting([]);
    const response = await signedRequest({});
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_request_object',
      error_description: 'client_jwks_uri_unavailable',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps fetching on a surface that mounts it', async () => {
    env.OIDC_PROTOCOL_SURFACE = surfaceMounting(['client_jwks_uri']);
    fetchMock.mockRejectedValueOnce(new Error('down'));
    const response = await signedRequest({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({
      error: 'invalid_request_object',
      error_description: 'Failed to fetch client jwks_uri',
    });
  });
});
