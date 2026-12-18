/**
 * The AWS entrypoint of token revocation, batch revocation and introspection
 * (src/aws-token-management.ts): which requests reach the app, the named refusal when a port the
 * handlers read is missing, and the media type and size limits applied before the app runs. The
 * handlers themselves on a runtime with ports: token-management-ports.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';

const app = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../index', () => ({ app }));

import * as implementation from '../aws-token-management';
import type * as PublicTypes from '../aws-token-management.public';
import {
  AWS_TOKEN_MANAGEMENT_ROUTES,
  fetchAwsTokenManagement,
  isAwsTokenManagementRoute,
} from '../aws-token-management';

// Fails to compile when the implementation stops matching its public declarations.
const declared: typeof PublicTypes = implementation;
void declared;

const ISSUER = 'https://issuer.example';
const context = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as never;
const FORM = 'application/x-www-form-urlencoded';

function entryEnv(overrides: Record<string, unknown> = {}, auth: Record<string, unknown> = {}) {
  return {
    RUNTIME_DATA_PORTS: {},
    KEY_RUNTIME_PORTS: {},
    AUTH_RUNTIME_PORTS: {
      rateLimit: {},
      sessionRevocation: {},
      tokenRevocation: {},
      refreshTokens: {},
      ...auth,
    },
    ...overrides,
  } as unknown as Env;
}

function request(
  method: string,
  path: string,
  init: { body?: string; type?: string | null; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...init.headers };
  const type =
    init.type === undefined ? (path === '/revoke/batch' ? 'application/json' : FORM) : init.type;
  if (type !== null) headers['content-type'] = type;
  return new Request(`${ISSUER}${path}`, {
    method,
    headers,
    ...(method === 'POST'
      ? { body: init.body ?? (path === '/revoke/batch' ? '{"tokens":[]}' : 'token=x') }
      : {}),
  });
}

async function refusal(response: Response) {
  const body: Record<string, string> = await response.json();
  return { status: response.status, cache: response.headers.get('cache-control'), body };
}

describe('the AWS token management entrypoint', () => {
  beforeEach(() => {
    app.fetch.mockReset().mockImplementation(async () => Response.json({ handled: true }));
  });

  it('serves POST /revoke, /revoke/batch and /introspect and their preflight, and nothing else', () => {
    expect(AWS_TOKEN_MANAGEMENT_ROUTES).toEqual([
      'POST /revoke',
      'POST /introspect',
      'POST /revoke/batch',
    ]);
    for (const path of ['/revoke', '/revoke/batch', '/introspect']) {
      for (const method of ['POST', 'OPTIONS', 'post', 'options']) {
        expect(isAwsTokenManagementRoute(method, path), `${method} ${path}`).toBe(true);
      }
    }
    for (const [method, path] of [
      ['GET', '/revoke'],
      ['PUT', '/introspect'],
      ['DELETE', '/revoke/batch'],
      ['HEAD', '/introspect'],
      ['POST', '/revoke/'],
      ['POST', '/Revoke'],
      ['POST', '/%72evoke'],
      ['POST', '//revoke'],
      ['POST', '/revoke/batch/'],
      ['POST', '/revoke/other'],
      ['POST', '/introspect/'],
      ['POST', '/api/introspect'],
      ['POST', '/token'],
      ['POST', '/register'],
      ['GET', '/api/admin/users'],
    ]) {
      expect(isAwsTokenManagementRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it.each(['/revoke', '/revoke/batch', '/introspect'])(
    'hands a POST %s to the app unchanged',
    async (path) => {
      const incoming = request('POST', path);
      const env = entryEnv();
      const response = await fetchAwsTokenManagement(incoming, env, context);
      expect(response.status).toBe(200);
      expect(app.fetch).toHaveBeenCalledTimes(1);
      expect(app.fetch).toHaveBeenCalledWith(incoming, env, context);
      // The body is still there for the handler to read.
      expect(incoming.bodyUsed).toBe(false);
    }
  );

  it('hands the preflight to the app', async () => {
    const response = await fetchAwsTokenManagement(
      request('OPTIONS', '/introspect'),
      entryEnv(),
      context
    );
    expect(response.status).toBe(200);
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['GET', '/revoke'],
    ['POST', '/revoke/'],
    ['POST', '/%72evoke'],
    ['POST', '/token'],
  ])('answers 404 for %s %s without reaching the app', async (method, path) => {
    const response = await fetchAwsTokenManagement(request(method, path), entryEnv(), context);
    expect(response.status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['RUNTIME_DATA_PORTS', 'runtime_data_ports_unavailable'],
    ['AUTH_RUNTIME_PORTS', 'auth_runtime_ports_unavailable'],
    ['KEY_RUNTIME_PORTS', 'key_runtime_ports_unavailable'],
  ])('names a missing %s', async (binding, code) => {
    const env = entryEnv() as unknown as Record<string, unknown>;
    delete env[binding];
    const result = await refusal(
      await fetchAwsTokenManagement(request('POST', '/revoke'), env as never, context)
    );
    expect(result).toEqual({
      status: 503,
      cache: 'no-store',
      body: { error: 'temporarily_unavailable', error_description: code },
    });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['no revocation store', { tokenRevocation: undefined }, 'token_revocation_state_unavailable'],
    ['no refresh family store', { refreshTokens: undefined }, 'refresh_family_store_unavailable'],
    [
      'no authentication state',
      { sessionRevocation: undefined },
      'session_revocation_state_unavailable',
    ],
    ['no rate limiter', { rateLimit: undefined }, 'auth_runtime_rate_limit_unavailable'],
  ])('names %s, for every route and the preflight', async (_name, auth, code) => {
    for (const [method, path] of [
      ['POST', '/revoke'],
      ['POST', '/revoke/batch'],
      ['POST', '/introspect'],
      ['OPTIONS', '/introspect'],
    ]) {
      const result = await refusal(
        await fetchAwsTokenManagement(request(method, path), entryEnv({}, auth), context)
      );
      expect(result.status).toBe(503);
      expect(result.body.error_description).toBe(code);
    }
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('runs without a rate limiter only where rate limiting is switched off', async () => {
    const env = entryEnv({ ENABLE_RATE_LIMIT: 'false' }, { rateLimit: undefined });
    expect((await fetchAwsTokenManagement(request('POST', '/revoke'), env, context)).status).toBe(
      200
    );
  });

  it.each([
    ['/revoke', 'application/json'],
    ['/revoke', 'multipart/form-data; boundary=x'],
    ['/revoke', 'text/plain; application/x-www-form-urlencoded'],
    ['/introspect', null],
    ['/revoke/batch', FORM],
    ['/revoke/batch', 'text/json'],
  ])('refuses %s with the media type %s', async (path, type) => {
    const result = await refusal(
      await fetchAwsTokenManagement(request('POST', path, { type }), entryEnv(), context)
    );
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_request');
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('accepts the media type with parameters and in another case', async () => {
    for (const type of [`${FORM}; charset=UTF-8`, 'Application/X-WWW-Form-Urlencoded']) {
      const response = await fetchAwsTokenManagement(
        request('POST', '/introspect', { type }),
        entryEnv(),
        context
      );
      expect(response.status).toBe(200);
    }
  });

  it.each([
    ['/revoke', 64 * 1024],
    ['/introspect', 64 * 1024],
    ['/revoke/batch', 1024 * 1024],
  ])('refuses a %s body past %i bytes, and takes one at the limit', async (path, limit) => {
    const over = await fetchAwsTokenManagement(
      request('POST', path, { body: 'a'.repeat(limit + 1) }),
      entryEnv(),
      context
    );
    expect(over.status).toBe(413);
    expect(app.fetch).not.toHaveBeenCalled();
    const declaredOver = await fetchAwsTokenManagement(
      request('POST', path, { body: 'a', headers: { 'content-length': String(limit + 1) } }),
      entryEnv(),
      context
    );
    expect(declaredOver.status).toBe(413);
    const at = await fetchAwsTokenManagement(
      request('POST', path, { body: 'a'.repeat(limit) }),
      entryEnv(),
      context
    );
    expect(at.status).toBe(200);
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });
});
