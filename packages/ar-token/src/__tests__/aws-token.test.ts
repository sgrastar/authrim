/**
 * The AWS entrypoint of the token endpoint (src/aws-token.ts): which requests reach the token app,
 * the grant types it lets through, and the named refusal when a port the grant uses is missing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';

const app = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../index', () => ({ default: app }));

import {
  AWS_TOKEN_GRANT_TYPES,
  AWS_TOKEN_ROUTES,
  fetchAwsToken,
  isAwsTokenRoute,
} from '../aws-token';
import type * as PublicTypes from '../aws-token.public';

const ISSUER = 'https://issuer.example';
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const context = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as never;

function authority() {
  return Object.fromEntries(
    [
      'storeCodeRpc',
      'consumeCodeRpc',
      'registerIssuedTokensV2Rpc',
      'abandonIssuedTokensRpc',
      'attachReplayedIssueRpc',
      'settleRpc',
      'authorityInfoRpc',
    ].map((name) => [name, vi.fn()])
  );
}

function portEnv(auth: Record<string, unknown> = {}): Env {
  return {
    RUNTIME_DATA_PORTS: {},
    KEY_RUNTIME_PORTS: {},
    AUTH_RUNTIME_PORTS: {
      sessions: {},
      authorizationCodes: authority(),
      tokenRevocation: {},
      sessionClients: {},
      refreshTokens: {},
      ...auth,
    },
  } as unknown as Env;
}

function post(body: string, headers: Record<string, string> = FORM, path = '/token') {
  return new Request(`${ISSUER}${path}`, { method: 'POST', headers, body });
}

async function refusal(response: Response) {
  const body: Record<string, string> = await response.json();
  return { status: response.status, cache: response.headers.get('cache-control'), body };
}

beforeEach(() => {
  app.fetch
    .mockReset()
    .mockImplementation(async (request: Request) =>
      Response.json({ handled: await request.text() })
    );
});

describe('the AWS token entrypoint', () => {
  it('serves POST /token (and its preflight) for the code and refresh grants only', () => {
    expect(AWS_TOKEN_ROUTES).toEqual(['POST /token']);
    expect(AWS_TOKEN_GRANT_TYPES).toEqual(['authorization_code', 'refresh_token']);
    expect(isAwsTokenRoute('POST', '/token')).toBe(true);
    expect(isAwsTokenRoute('options', '/token')).toBe(true);
    for (const [method, path] of [
      ['GET', '/token'],
      ['PUT', '/token'],
      ['POST', '/token/'],
      ['POST', '/Token'],
      ['POST', '/%74oken'],
      ['POST', '/api/token'],
      ['POST', '/token/introspect'],
      ['POST', '/revoke'],
    ]) {
      expect(isAwsTokenRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it('hands an authorization code form to the token app with its body unchanged', async () => {
    const body =
      'grant_type=authorization_code&code=abc&redirect_uri=https%3A%2F%2Frp.example%2Fcb';
    const response = await fetchAwsToken(post(body), portEnv(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ handled: body });
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it('hands a refresh token form to the token app with its body unchanged', async () => {
    const body = 'grant_type=refresh_token&refresh_token=x&client_id=app';
    const response = await fetchAwsToken(post(body), portEnv(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ handled: body });
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['client_credentials', 'grant_type=client_credentials'],
    ['password', 'grant_type=password&username=u&password=p'],
    ['urn:openid:params:grant-type:ciba', 'grant_type=urn%3Aopenid%3Aparams%3Agrant-type%3Aciba'],
    [
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer',
    ],
    [
      'urn:ietf:params:oauth:grant-type:token-exchange',
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange',
    ],
    [
      'urn:ietf:params:oauth:grant-type:device_code',
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code',
    ],
  ])('refuses %s before the token app runs', async (grantType, body) => {
    const result = await refusal(await fetchAwsToken(post(body), portEnv(), context));
    expect(result.status).toBe(400);
    expect(result.cache).toBe('no-store');
    expect(result.body).toEqual({
      error: 'unsupported_grant_type',
      error_description: `Grant type '${grantType}' is not supported`,
    });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['no grant type', 'code=abc'],
    ['an empty grant type', 'grant_type='],
    ['two grant types', 'grant_type=authorization_code&grant_type=refresh_token'],
    ['the same grant type twice', 'grant_type=authorization_code&grant_type=authorization_code'],
    ['the refresh grant twice', 'grant_type=refresh_token&grant_type=refresh_token'],
  ])('refuses %s', async (_name, body) => {
    const result = await refusal(await fetchAwsToken(post(body), portEnv(), context));
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('unsupported_grant_type');
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'multipart that also names the form type',
      'multipart/form-data; boundary=b; x=application/x-www-form-urlencoded',
    ],
    ['multipart', 'multipart/form-data; boundary=b'],
    ['JSON', 'application/json'],
    ['no media type', ''],
  ])('refuses a body sent as %s', async (_name, contentType) => {
    const body =
      '--b\r\nContent-Disposition: form-data; name="grant_type"\r\n\r\nrefresh_token\r\n' +
      '--b\r\nContent-Disposition: form-data; name="x"\r\n\r\n&grant_type=authorization_code&\r\n--b--\r\n';
    const headers: Record<string, string> = contentType ? { 'content-type': contentType } : {};
    const result = await refusal(await fetchAwsToken(post(body, headers), portEnv(), context));
    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: 'invalid_request',
      error_description: 'Content-Type must be application/x-www-form-urlencoded',
    });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('accepts the form media type with parameters and in any case', async () => {
    const body = 'grant_type=authorization_code&code=abc';
    for (const contentType of [
      'application/x-www-form-urlencoded; charset=UTF-8',
      'Application/X-WWW-Form-Urlencoded',
    ]) {
      const response = await fetchAwsToken(
        post(body, { 'content-type': contentType }),
        portEnv(),
        context
      );
      expect(response.status).toBe(200);
    }
  });

  it('refuses a form larger than any token request', async () => {
    const big = `grant_type=authorization_code&pad=${'a'.repeat(64 * 1024)}`;
    const result = await refusal(await fetchAwsToken(post(big), portEnv(), context));
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_request');
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('answers the preflight through the token app without reading a body', async () => {
    const request = new Request(`${ISSUER}/token`, { method: 'OPTIONS' });
    await fetchAwsToken(request, portEnv(), context);
    expect(app.fetch).toHaveBeenCalledWith(request, expect.anything(), context);
  });

  it('answers 404 for anything but its route', async () => {
    const response = await fetchAwsToken(
      post('grant_type=authorization_code', FORM, '/token/'),
      portEnv(),
      context
    );
    expect(response.status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['RUNTIME_DATA_PORTS', 'runtime_data_ports_unavailable'],
    ['AUTH_RUNTIME_PORTS', 'auth_runtime_ports_unavailable'],
    ['KEY_RUNTIME_PORTS', 'key_runtime_ports_unavailable'],
  ])('names a missing %s', async (binding, code) => {
    const env = portEnv() as unknown as Record<string, unknown>;
    delete env[binding];
    const result = await refusal(
      await fetchAwsToken(post('grant_type=authorization_code'), env as unknown as Env, context)
    );
    expect(result).toEqual({
      status: 503,
      cache: 'no-store',
      body: { error: 'temporarily_unavailable', error_description: code },
    });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'no code store',
      { authorizationCodes: undefined },
      'authorization_code_authority_unavailable',
    ],
    [
      'a store-only code port',
      { authorizationCodes: { storeCodeRpc: vi.fn() } },
      'authorization_code_authority_unavailable',
    ],
    [
      'an incomplete code authority',
      { authorizationCodes: { storeCodeRpc: vi.fn(), consumeCodeRpc: vi.fn() } },
      'authorization_code_authority_unavailable',
    ],
    ['no revocation store', { tokenRevocation: undefined }, 'token_revocation_state_unavailable'],
    ['no session-client store', { sessionClients: undefined }, 'session_client_store_unavailable'],
    ['no refresh family store', { refreshTokens: undefined }, 'refresh_family_store_unavailable'],
  ])('names %s', async (_name, auth, code) => {
    for (const body of ['grant_type=authorization_code', 'grant_type=refresh_token']) {
      app.fetch.mockClear();
      const result = await refusal(await fetchAwsToken(post(body), portEnv(auth), context));
      expect(result.status).toBe(503);
      expect(result.body.error_description).toBe(code);
      expect(app.fetch).not.toHaveBeenCalled();
    }
  });

  it('declares the types it exports', () => {
    const declared: {
      routes: typeof PublicTypes.AWS_TOKEN_ROUTES;
      grants: typeof PublicTypes.AWS_TOKEN_GRANT_TYPES;
      match: typeof PublicTypes.isAwsTokenRoute;
      fetch: typeof PublicTypes.fetchAwsToken;
    } = {
      routes: AWS_TOKEN_ROUTES,
      grants: AWS_TOKEN_GRANT_TYPES,
      match: isAwsTokenRoute,
      fetch: fetchAwsToken,
    };
    expect(Object.keys(declared)).toHaveLength(4);
  });
});
