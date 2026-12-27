/**
 * Router Worker Smoke Tests
 *
 * Tests that verify:
 * 1. Path routing to correct workers (service bindings)
 * 2. Security headers applied to non-excluded paths
 * 3. CSP exclusion for /authorize and /session/check
 * 4. CORS configuration
 * 5. 404 handling
 * 6. Health check endpoint
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import app, { LoginUiBackendEntrypoint } from '../index';

// Mock fetcher that tracks which service binding was called
const createMockFetcher = (name: string) => ({
  fetch: vi.fn(async (request: Request) => {
    return new Response(JSON.stringify({ worker: name, path: new URL(request.url).pathname }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }),
});

const createMockKV = (data: Record<string, string> = {}) => ({
  get: vi.fn(async (key: string) => data[key] ?? null),
  put: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
  getWithMetadata: vi.fn(),
});

const createMockCache = () => {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (request: Request) => store.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      store.set(request.url, response.clone());
    }),
  };
};

function createLoginUiBackendEntrypoint(env: ReturnType<typeof createMockEnv>) {
  return new LoginUiBackendEntrypoint(
    {
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
      props: {},
    } as unknown as ExecutionContext,
    env as never
  );
}

// Create mock environment with service bindings
const createMockEnv = () => ({
  OP_DISCOVERY: createMockFetcher('OP_DISCOVERY'),
  OP_VC: createMockFetcher('OP_VC'),
  OP_AUTH: createMockFetcher('OP_AUTH'),
  OP_TOKEN: createMockFetcher('OP_TOKEN'),
  OP_USERINFO: createMockFetcher('OP_USERINFO'),
  OP_MANAGEMENT: createMockFetcher('OP_MANAGEMENT'),
  OP_CONTROL: createMockFetcher('OP_CONTROL'),
  OP_AGENT_ACCESS: createMockFetcher('OP_AGENT_ACCESS'),
  OP_ASYNC: createMockFetcher('OP_ASYNC'),
  OP_SAML: createMockFetcher('OP_SAML'),
  EXTERNAL_IDP: createMockFetcher('EXTERNAL_IDP'),
});

describe('Router Worker', () => {
  let mockEnv: ReturnType<typeof createMockEnv>;
  let originalCaches: unknown;

  beforeEach(() => {
    vi.clearAllMocks();
    originalCaches = (globalThis as { caches?: unknown }).caches;
    delete (globalThis as { caches?: unknown }).caches;
    mockEnv = createMockEnv();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCaches === undefined) {
      delete (globalThis as { caches?: unknown }).caches;
    } else {
      (globalThis as { caches?: unknown }).caches = originalCaches;
    }
  });

  describe('Health Check', () => {
    it('should return health status', async () => {
      const req = new Request('https://example.com/api/health');
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; service: string };
      expect(body.status).toBe('ok');
      expect(body.service).toBe('authrim-router');
    });
  });

  describe('HTTPS Redirect', () => {
    it('redirects external HTTP requests before routing to service bindings', async () => {
      const req = new Request('http://first.example.com/login');
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(308);
      expect(res.headers.get('Location')).toBe('https://first.example.com/login');
      expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
    });

    it('allows loopback HTTP requests for local development', async () => {
      const req = new Request('http://localhost/api/health');
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(200);
    });
  });

  describe('Path Routing', () => {
    describe('Agent Access MCP route', () => {
      it('forwards the complete Streamable HTTP request to its owner Worker', async () => {
        const req = new Request('https://first.example.com/mcp', {
          method: 'POST',
          headers: {
            authorization: 'Bearer token',
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-protocol-version': '2025-11-25',
          },
          body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
        });
        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ worker: 'OP_AGENT_ACCESS', path: '/mcp' });
        expect(mockEnv.OP_AGENT_ACCESS.fetch).toHaveBeenCalledOnce();
      });

      it('returns 404 when the optional binding is absent', async () => {
        const env = { ...mockEnv, OP_AGENT_ACCESS: undefined };
        const res = await app.fetch(new Request('https://first.example.com/mcp'), env);
        expect(res.status).toBe(404);
      });

      it('copies immutable Service Binding response headers before outer middleware runs', async () => {
        const immutableResponse = await fetch(
          'data:application/json,%7B%22status%22%3A%22disabled%22%7D'
        );
        expect(() => immutableResponse.headers.set('x-test', 'value')).toThrow();
        const env = {
          ...mockEnv,
          OP_AGENT_ACCESS: { fetch: vi.fn(async () => immutableResponse) },
        };

        const res = await app.fetch(
          new Request('https://first.example.com/mcp', {
            headers: { accept: 'text/event-stream' },
          }),
          env
        );

        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ status: 'disabled' });
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      });
    });

    describe('OP_DISCOVERY routes', () => {
      it('should route /.well-known/openid-configuration to OP_DISCOVERY', async () => {
        const req = new Request('https://example.com/.well-known/openid-configuration');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_DISCOVERY.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /.well-known/jwks.json to OP_DISCOVERY', async () => {
        const req = new Request('https://example.com/.well-known/jwks.json');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_DISCOVERY.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /.well-known/webfinger to OP_DISCOVERY', async () => {
        const req = new Request('https://example.com/.well-known/webfinger');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_DISCOVERY.fetch).toHaveBeenCalledTimes(1);
      });

      describe('/.well-known/passkey-endpoints', () => {
        const loginUiProxyEnv = (tenantId: string, selfService?: Record<string, unknown>) => ({
          ...mockEnv,
          BASE_DOMAIN: 'example.com',
          DEFAULT_TENANT_ID: tenantId,
          SETTINGS: createMockKV(
            selfService
              ? { [`settings:tenant:${tenantId}:self-service`]: JSON.stringify(selfService) }
              : {}
          ),
          ENABLE_LOGIN_UI_PATH_PROXY: 'true',
          AR_LOGIN_UI_URL: 'https://ar-login-ui.example.workers.dev',
        });

        it('routes to OP_DISCOVERY while this host serves the account page', async () => {
          const res = await app.fetch(
            new Request('https://pkon.example.com/.well-known/passkey-endpoints'),
            loginUiProxyEnv('pkon')
          );

          expect(res.status).toBe(200);
          expect(mockEnv.OP_DISCOVERY.fetch).toHaveBeenCalledTimes(1);
        });

        it('returns 404 while the Login UI path proxy is off', async () => {
          const res = await app.fetch(
            new Request('https://example.com/.well-known/passkey-endpoints'),
            mockEnv
          );

          expect(res.status).toBe(404);
          expect(res.headers.get('Cache-Control')).toBe('no-store');
          expect(mockEnv.OP_DISCOVERY.fetch).not.toHaveBeenCalled();
        });

        it('returns 404 while no Login UI is configured to proxy to', async () => {
          const res = await app.fetch(
            new Request('https://pknoui.example.com/.well-known/passkey-endpoints'),
            { ...loginUiProxyEnv('pknoui'), AR_LOGIN_UI_URL: undefined }
          );

          expect(res.status).toBe(404);
          expect(res.headers.get('Cache-Control')).toBe('no-store');
          expect(mockEnv.OP_DISCOVERY.fetch).not.toHaveBeenCalled();
        });

        it('returns 404 while the tenant account page is disabled', async () => {
          const res = await app.fetch(
            new Request('https://pkoff.example.com/.well-known/passkey-endpoints'),
            loginUiProxyEnv('pkoff', { 'self-service.account_page_enabled': false })
          );

          expect(res.status).toBe(404);
          expect(res.headers.get('Cache-Control')).toBe('no-store');
          expect(mockEnv.OP_DISCOVERY.fetch).not.toHaveBeenCalled();
        });
      });
    });

    describe('OP_VC routes', () => {
      it('should route /.well-known/openid-credential-issuer to OP_VC', async () => {
        const req = new Request('https://example.com/.well-known/openid-credential-issuer');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_VC.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /.well-known/jwt-vc-issuer to OP_VC', async () => {
        const req = new Request('https://example.com/.well-known/jwt-vc-issuer');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_VC.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_DISCOVERY.fetch).not.toHaveBeenCalled();
      });

      it('should route /.well-known/oauth-authorization-server/vci to OP_VC', async () => {
        const req = new Request('https://example.com/.well-known/oauth-authorization-server/vci');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_VC.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_DISCOVERY.fetch).not.toHaveBeenCalled();
      });

      it.each([
        '/.well-known/oauth-authorization-server',
        '/.well-known/oauth-authorization-server/oauth/admin-agent',
      ])('should keep %s on OP_DISCOVERY', async (path) => {
        await app.fetch(new Request(`https://example.com${path}`), mockEnv);

        expect(mockEnv.OP_DISCOVERY.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_VC.fetch).not.toHaveBeenCalled();
      });

      it.each(['/.well-known/jwt-vc-issuer', '/.well-known/oauth-authorization-server/vci'])(
        'should return 404 for %s when OP_VC is not bound',
        async (path) => {
          const res = await app.fetch(new Request(`https://example.com${path}`), {
            ...mockEnv,
            OP_VC: undefined,
          });

          expect(res.status).toBe(404);
          expect(mockEnv.OP_DISCOVERY.fetch).not.toHaveBeenCalled();
        }
      );

      it('should route /vci/* to OP_VC', async () => {
        const req = new Request('https://example.com/vci/credential', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_VC.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /vp/* to OP_VC', async () => {
        const req = new Request('https://example.com/vp/authorize', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_VC.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /did/* to OP_VC', async () => {
        const req = new Request('https://example.com/did/resolve/did:web:example.com');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_VC.fetch).toHaveBeenCalledTimes(1);
      });
    });

    describe('OP_AUTH routes', () => {
      it('should route GET /authorize to OP_AUTH', async () => {
        const req = new Request('https://example.com/authorize?client_id=test');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route POST /authorize to OP_AUTH', async () => {
        const req = new Request('https://example.com/authorize', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it.each(['/flow/login', '/flow/confirm'])(
        'should not route the removed %s form to OP_AUTH',
        async (path) => {
          await app.fetch(new Request(`https://example.com${path}`), mockEnv);
          await app.fetch(new Request(`https://example.com${path}`, { method: 'POST' }), mockEnv);

          expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
        }
      );

      it('should route POST /par to OP_AUTH', async () => {
        const req = new Request('https://example.com/par', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route Admin Agent PAR and browser authorization to OP_AUTH', async () => {
        const env = { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' };
        await app.fetch(
          new Request('https://example.com/oauth/admin-agent/par', { method: 'POST' }),
          env
        );
        await app.fetch(
          new Request('https://example.com/oauth/admin-agent/authorize?request_uri=test'),
          env
        );
        await app.fetch(
          new Request('https://example.com/oauth/admin-agent/authorize', {
            method: 'POST',
            headers: { Origin: 'https://example.com' },
          }),
          env
        );
        await app.fetch(
          new Request('https://example.com/oauth/admin-agent/login-handoff/consume?code=ahc_test'),
          env
        );

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(4);
      });

      it('should route /api/auth/* to OP_AUTH', async () => {
        const req = new Request('https://example.com/api/auth/passkey/register');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route public Admin invitation enrollment to OP_AUTH', async () => {
        const request = new Request('https://auth.example.com/api/admin/invitations/redeem', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://auth.example.com',
          },
          body: '{}',
        });

        await app.fetch(request, { ...mockEnv, ALLOWED_ORIGINS: 'https://auth.example.com' });

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should route /auth/* browser protocol helpers to OP_AUTH', async () => {
        const req = new Request('https://example.com/auth/login-challenge?challenge_id=test');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /auth/consent browser protocol helpers to OP_AUTH', async () => {
        const env = { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' };

        await app.fetch(new Request('https://example.com/auth/consent?challenge_id=test'), env);
        await app.fetch(
          new Request('https://example.com/auth/consent', {
            method: 'POST',
            headers: {
              Origin: 'https://example.com',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ challenge_id: 'test', approved: true }),
          }),
          env
        );

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(2);
      });

      it('should route /api/v1/registration-fields to OP_AUTH', async () => {
        const req = new Request('https://example.com/api/v1/registration-fields');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route the public consent statement API to OP_AUTH', async () => {
        const req = new Request(
          'https://example.com/api/v1/consent-statements/terms?version=20261113'
        );
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route account provisioning status polls to OP_AUTH', async () => {
        const req = new Request('https://example.com/api/v1/auth/account-provisioning/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
          body: JSON.stringify({ provisioning_token: 'opaque-token' }),
        });
        await app.fetch(req, { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' });

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
        const forwarded = mockEnv.OP_AUTH.fetch.mock.calls[0][0] as Request;
        expect(new URL(forwarded.url).pathname).toBe('/api/v1/auth/account-provisioning/status');
        expect(await forwarded.json()).toEqual({ provisioning_token: 'opaque-token' });
      });

      it('should route the passkey enrolment link calls (POST only) to OP_AUTH unchanged', async () => {
        const env = { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' };
        for (const step of ['options', 'verify', 'status']) {
          await app.fetch(
            new Request(`https://example.com/api/v1/auth/passkey-enrolment/${step}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
              body: JSON.stringify({ userId: 'user-a', token: 'opaque' }),
            }),
            env
          );
        }
        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(3);
        const forwarded = mockEnv.OP_AUTH.fetch.mock.calls[1][0];
        expect(new URL(forwarded.url).pathname).toBe('/api/v1/auth/passkey-enrolment/verify');
        expect(await forwarded.json()).toEqual({ userId: 'user-a', token: 'opaque' });
        await app.fetch(
          new Request('https://example.com/api/v1/auth/passkey-enrolment/status'),
          env
        );
        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(3);
      });

      it('should route public invitation validation, and not invitation use, to OP_AUTH', async () => {
        const env = { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' };
        await app.fetch(
          new Request('https://example.com/api/v1/invitations/validate?token=opaque'),
          env
        );
        // An invitation is used only by the sign-up that creates the account.
        const use = await app.fetch(
          new Request('https://example.com/api/v1/invitations/use', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
            body: JSON.stringify({ token: 'opaque', user_id: 'user_victim' }),
          }),
          env
        );

        for (const step of ['send', 'verify']) {
          await app.fetch(
            new Request(`https://example.com/api/v1/invitations/email-verification/${step}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
              body: JSON.stringify({ token: 'opaque' }),
            }),
            env
          );
        }

        expect(use.status).toBe(404);
        expect(
          mockEnv.OP_AUTH.fetch.mock.calls.map(([request]) => [
            request.method,
            new URL(request.url).pathname,
          ])
        ).toEqual([
          ['GET', '/api/v1/invitations/validate'],
          ['POST', '/api/v1/invitations/email-verification/send'],
          ['POST', '/api/v1/invitations/email-verification/verify'],
        ]);
      });

      it('should route LoginUI runtime interactions to OP_AUTH', async () => {
        const env = { ...mockEnv, BASE_DOMAIN: 'example.com', DEFAULT_TENANT_ID: 'acme' };
        await app.fetch(
          new Request('https://acme.example.com/api/v1/login/interactions/start', {
            method: 'POST',
            headers: { Origin: 'https://acme.example.com' },
          }),
          env
        );
        await app.fetch(
          new Request('https://acme.example.com/api/v1/login/interactions/interaction_1/submit', {
            method: 'POST',
            headers: { Origin: 'https://acme.example.com' },
          }),
          env
        );

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(2);
      });

      it('should route /api/sessions/* to OP_AUTH', async () => {
        const req = new Request('https://example.com/api/sessions/status');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /session/check to OP_AUTH', async () => {
        const req = new Request('https://example.com/session/check');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /logout to OP_AUTH', async () => {
        const req = new Request('https://example.com/logout');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route the same-origin logout confirmation POST /logout to OP_AUTH', async () => {
        const req = new Request('https://example.com/logout', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: 'https://example.com',
            Cookie: 'authrim_logout_confirmation=token-1',
          },
          body: new URLSearchParams({ confirmation_token: 'token-1' }),
        });
        const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });

        expect(res.status).toBe(200);
        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
        const forwarded = mockEnv.OP_AUTH.fetch.mock.calls[0][0] as Request;
        expect(forwarded.method).toBe('POST');
        expect(new URL(forwarded.url).pathname).toBe('/logout');
        const forwardedBody = new URLSearchParams(await forwarded.text());
        expect(forwardedBody.get('confirmation_token')).toBe('token-1');
        expect(forwarded.headers.get('Cookie')).toContain('authrim_logout_confirmation=token-1');
      });

      it('should not let a cross-origin POST /logout reach OP_AUTH (router CSRF check stays on)', async () => {
        const req = new Request('https://example.com/logout', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: 'https://evil.example',
          },
          body: new URLSearchParams({ confirmation_token: 'token-1' }),
        });
        const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });

        expect(res.status).toBe(403);
        expect(((await res.json()) as { error: string }).error).toBe('csrf_validation_failed');
        expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
      });

      it('should not let a POST /logout without Origin or Referer reach OP_AUTH', async () => {
        const req = new Request('https://example.com/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ confirmation_token: 'token-1' }),
        });
        const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });

        expect(res.status).toBe(403);
        expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
      });

      it('should route POST /logout/backchannel to OP_AUTH', async () => {
        const req = new Request('https://example.com/logout/backchannel', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      });
    });

    describe('OP_TOKEN routes', () => {
      it('should route POST /token to OP_TOKEN', async () => {
        const req = new Request('https://example.com/token', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_TOKEN.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route POST /oauth/admin-agent/token to OP_TOKEN', async () => {
        const req = new Request('https://example.com/oauth/admin-agent/token', {
          method: 'POST',
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_TOKEN.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route DPoP-authenticated Mode B delegation without browser Origin', async () => {
        const req = new Request('https://example.com/oauth/admin-agent/delegation', {
          method: 'POST',
          headers: {
            Authorization: 'DPoP machine-access-token',
            DPoP: 'proof-jwt',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'grant_id=grant-1&scope=agent%3Aread',
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_TOKEN.fetch).toHaveBeenCalledTimes(1);
      });
    });

    describe('OP_USERINFO routes', () => {
      it('should route GET /userinfo to OP_USERINFO', async () => {
        const req = new Request('https://example.com/userinfo');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_USERINFO.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route POST /userinfo to OP_USERINFO', async () => {
        const req = new Request('https://example.com/userinfo', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_USERINFO.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/protected/customer-profiles/* to OP_USERINFO', async () => {
        const req = new Request('https://example.com/api/protected/customer-profiles/user-123');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_USERINFO.fetch).toHaveBeenCalledTimes(1);
      });
    });

    describe('OP_ASYNC routes', () => {
      it('should route POST /device_authorization to OP_ASYNC', async () => {
        const req = new Request('https://example.com/device_authorization', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /device to OP_ASYNC', async () => {
        const req = new Request('https://example.com/device');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
      });

      it.each(['/api/devices/verify', '/api/devices/lookup'])(
        'should forward the Login UI device decision %s to OP_ASYNC with its session',
        async (path) => {
          const req = new Request(`https://example.com${path}`, {
            method: 'POST',
            headers: {
              Origin: 'https://example.com',
              Cookie: 'authrim_session=session-1',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ user_code: 'WDJB-MJHT' }),
          });
          const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });

          expect(res.status).toBe(200);
          expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
          const forwarded = mockEnv.OP_ASYNC.fetch.mock.calls[0][0] as Request;
          expect(forwarded.method).toBe('POST');
          expect(new URL(forwarded.url).pathname).toBe(path);
          expect(forwarded.headers.get('Cookie')).toBe('authrim_session=session-1');
          await expect(forwarded.json()).resolves.toEqual({ user_code: 'WDJB-MJHT' });
        }
      );

      it.each(['/api/devices/verify', '/api/devices/lookup'])(
        'should keep the device decision %s behind router CSRF protection',
        async (path) => {
          const req = new Request(`https://example.com${path}`, {
            method: 'POST',
            headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_code: 'WDJB-MJHT' }),
          });
          const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });
          const body = (await res.json()) as { error: string };

          expect(res.status).toBe(403);
          expect(body.error).toBe('csrf_validation_failed');
          expect(mockEnv.OP_ASYNC.fetch).not.toHaveBeenCalled();
        }
      );

      it('should refuse a query-string bearer token on the device decision API', async () => {
        const req = new Request('https://example.com/api/devices/verify?access_token=leaked', {
          method: 'POST',
          headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_code: 'WDJB-MJHT' }),
        });
        const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });

        expect(res.status).toBe(400);
        expect(mockEnv.OP_ASYNC.fetch).not.toHaveBeenCalled();
      });

      it('should route POST /bc-authorize to OP_ASYNC', async () => {
        const req = new Request('https://example.com/bc-authorize', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/ciba/* to OP_ASYNC', async () => {
        const req = new Request('https://example.com/api/ciba/approve');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['GET', '/api/ciba/pending'],
        ['GET', '/api/ciba/requests/auth-req-1'],
        ['POST', '/api/ciba/approve'],
        ['POST', '/api/ciba/deny'],
      ])('should forward the Login UI CIBA call %s %s to OP_ASYNC', async (method, path) => {
        const req = new Request(`https://example.com${path}`, {
          method,
          headers: {
            Origin: 'https://example.com',
            Cookie: 'authrim_session=session-1',
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(method === 'POST' ? { body: JSON.stringify({ auth_req_id: 'auth-req-1' }) } : {}),
        });
        const res = await app.fetch(req, { ...mockEnv, ISSUER_URL: 'https://example.com' });

        expect(res.status).toBe(200);
        expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
        const forwarded = mockEnv.OP_ASYNC.fetch.mock.calls[0][0] as Request;
        expect(forwarded.method).toBe(method);
        expect(new URL(forwarded.url).pathname).toBe(path);
        expect(forwarded.headers.get('Cookie')).toBe('authrim_session=session-1');
      });

      it('should return 404 when OP_ASYNC is not bound', async () => {
        const req = new Request('https://example.com/device_authorization', { method: 'POST' });
        const env = { ...mockEnv, OP_ASYNC: undefined };
        const res = await app.fetch(req, env);

        expect(res.status).toBe(404);
      });
    });

    describe('OP_MANAGEMENT routes', () => {
      it('should route GET /api/auth/tenant-status to OP_MANAGEMENT, not OP_AUTH', async () => {
        const req = new Request('https://acme.example.com/api/auth/tenant-status');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
        const proxied: Request = mockEnv.OP_MANAGEMENT.fetch.mock.calls[0][0];
        expect(new URL(proxied.url).pathname).toBe('/api/auth/tenant-status');
        expect(proxied.headers.get('X-Authrim-Forwarded-Host')).toBe('acme.example.com');
      });

      it('should not answer a tenant-status call relayed by the Login UI', async () => {
        const req = new Request('https://gone.example.com/api/auth/tenant-status', {
          headers: {
            'X-Authrim-Ui-Proxy': 'login-ui',
            'X-Authrim-Forwarded-Host': 'gone.example.com',
            'X-Authrim-Original-Host': 'gone.example.com',
          },
        });
        // Only the Login UI's private entrypoint keeps the relay marker; the public one strips it.
        const res = await createLoginUiBackendEntrypoint(mockEnv).fetch(req);

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: 'unavailable' });
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should route POST /register to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/register', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('routes restricted Admin Agent DCR without requiring browser CSRF headers', async () => {
        const req = new Request('https://example.com/oauth/admin-agent/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Codex',
            redirect_uris: ['http://127.0.0.1:49152/callback/test'],
          }),
        });

        const response = await app.fetch(req, mockEnv);

        expect(response.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('does not extend the restricted Admin Agent DCR CSRF exception to child paths', async () => {
        const response = await app.fetch(
          new Request('https://example.com/oauth/admin-agent/register/unexpected', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
          mockEnv
        );

        expect(response.status).toBe(403);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should route GET /clients/:client_id to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/clients/client-123');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route PUT /clients/:client_id to OP_MANAGEMENT without router CSRF rejection', async () => {
        const req = new Request('https://example.com/clients/client-123', {
          method: 'PUT',
          headers: {
            Origin: 'https://foreign.example.test',
            Authorization: 'Bearer reg-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ client_name: 'Updated smoke client' }),
        });

        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route DELETE /clients/:client_id to OP_MANAGEMENT without router CSRF rejection', async () => {
        const req = new Request('https://example.com/clients/client-123', {
          method: 'DELETE',
          headers: {
            Origin: 'https://foreign.example.test',
            Authorization: 'Bearer reg-token',
          },
        });

        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route the public client configuration GET /clients/:client_id/config to OP_MANAGEMENT', async () => {
        const res = await app.fetch(
          new Request('https://example.com/clients/client-123/config', {
            headers: { Origin: 'https://spa.example.test' },
          }),
          mockEnv
        );

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
        const forwarded = mockEnv.OP_MANAGEMENT.fetch.mock.calls[0][0] as Request;
        expect(new URL(forwarded.url).pathname).toBe('/clients/client-123/config');
      });

      it('should not route non-GET methods on /clients/:client_id/config', async () => {
        const res = await app.fetch(
          new Request('https://example.com/clients/client-123/config', {
            method: 'DELETE',
            headers: { Authorization: 'Bearer reg-token' },
          }),
          mockEnv
        );

        expect(res.status).toBe(404);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it.each([
        ['GET', '/api/user/consents'],
        ['DELETE', '/api/user/consents/client-123'],
        ['POST', '/api/user/data-export'],
        ['GET', '/api/user/data-export/export-1'],
        ['GET', '/api/user/data-export/export-1/download'],
        ['GET', '/api/user/data-export/artifacts/artifact-1'],
        ['GET', '/api/user/data-export/artifacts/artifact-1/chunks/0'],
        ['GET', '/api/user/data-export/artifacts/artifact-1/download'],
      ])('should route user self-service %s %s to OP_MANAGEMENT', async (method, path) => {
        const res = await app.fetch(
          new Request(`https://example.com${path}`, {
            method,
            headers: { Origin: 'https://example.com', Cookie: 'authrim_session=session-1' },
          }),
          { ...mockEnv, ISSUER_URL: 'https://example.com' }
        );

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
        const forwarded = mockEnv.OP_MANAGEMENT.fetch.mock.calls[0][0] as Request;
        expect(forwarded.method).toBe(method);
        expect(new URL(forwarded.url).pathname).toBe(path);
        expect(forwarded.headers.get('Cookie')).toContain('authrim_session=session-1');
      });

      it.each([
        ['DELETE', '/api/user/consents/client-123'],
        ['POST', '/api/user/data-export'],
      ])('should keep router CSRF in front of cookie-authenticated %s %s', async (method, path) => {
        const res = await app.fetch(
          new Request(`https://example.com${path}`, {
            method,
            headers: { Origin: 'https://evil.example', Cookie: 'authrim_session=session-1' },
          }),
          { ...mockEnv, ISSUER_URL: 'https://example.com' }
        );

        expect(res.status).toBe(403);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should let Bearer-authenticated user self-service calls skip browser CSRF', async () => {
        const res = await app.fetch(
          new Request('https://example.com/api/user/consents/client-123', {
            method: 'DELETE',
            headers: { Authorization: 'Bearer user-token' },
          }),
          mockEnv
        );

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should classify a percent-encoded spelling of a Bearer-only path the same way', async () => {
        const res = await app.fetch(
          new Request('https://example.com/api/%75ser/consents?access_token=leaked-token'),
          mockEnv
        );

        expect(res.status).toBe(400);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should reject query access_token on user self-service endpoints', async () => {
        const res = await app.fetch(
          new Request('https://example.com/api/user/consents?access_token=leaked-token'),
          mockEnv
        );

        expect(res.status).toBe(400);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should route /api/auth/discovery/grant/verify to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/auth/discovery/grant/verify', {
          method: 'POST',
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route POST /introspect to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/introspect', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route POST /revoke to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/revoke', { method: 'POST' });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/admin/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/admin/clients');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('returns a retryable 503 when the Admin Management binding is rolling out', async () => {
        mockEnv.OP_MANAGEMENT.fetch.mockRejectedValueOnce(
          new Error('service binding temporarily unavailable')
        );

        const response = await app.fetch(
          new Request('https://example.com/api/admin/users', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: 'https://example.com',
            },
            body: '{}',
          }),
          { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' }
        );

        expect(response.status).toBe(503);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('Retry-After')).toBe('5');
        await expect(response.json()).resolves.toMatchObject({
          error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE',
        });
      });

      it('routes only the diagnostic log ingest endpoint to OP_MANAGEMENT', async () => {
        const ingestResponse = await app.fetch(
          new Request('https://example.com/api/v1/diagnostic-logs/ingest', {
            method: 'POST',
            headers: { Authorization: 'Bearer client-credential' },
          }),
          mockEnv
        );

        expect(ingestResponse.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);

        vi.clearAllMocks();
        const adminAliasResponse = await app.fetch(
          new Request('https://example.com/api/v1/diagnostic-logs/test-connection', {
            method: 'POST',
            headers: { Authorization: 'Bearer x' },
          }),
          mockEnv
        );

        expect(adminAliasResponse.status).toBe(404);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('routes the proof-bearing bootstrap accelerator request only to Control', async () => {
        const req = new Request('https://example.com/api/internal/control/bootstrap/advance', {
          method: 'POST',
          headers: { Authorization: 'Bearer header.payload.signature' },
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_CONTROL.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
        const forwarded = mockEnv.OP_CONTROL.fetch.mock.calls[0]?.[0] as Request;
        expect(forwarded.headers.get('Authorization')).toBe('Bearer header.payload.signature');
      });

      it('should route /api/approval-artifacts/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/approval-artifacts/apc_123/portal');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/approval-receipts/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/approval-receipts/adr_123');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /auth/step-up/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/auth/step-up/start', {
          method: 'POST',
          headers: {
            Origin: 'https://app.example.test',
            Authorization: 'Bearer actor-token',
            'Content-Type': 'application/json',
            'Idempotency-Key': 'idem-123',
          },
          body: JSON.stringify({ step_up_token: 'stu_123' }),
        });
        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route self-service /me/devices to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/me/devices?limit=50', {
          headers: {
            Origin: 'https://app.example.test',
            Authorization: 'Bearer user-token',
          },
        });
        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route Account Page API requests to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/account/profile', {
          headers: {
            Cookie: 'authrim_session=g1:apac:3:session_123',
          },
        });
        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route self-service /me/devices/:id mutations without router CSRF rejection', async () => {
        const req = new Request('https://example.com/me/devices/ins_123', {
          method: 'PATCH',
          headers: {
            Origin: 'https://app.example.test',
            Authorization: 'Bearer user-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ display_name: 'My iPhone' }),
        });
        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/avatars/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/avatars/user123.png');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/assets/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/assets/first/login-ui/logo/logo-123.png');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });

      it('opens public Login UI images to other origins and keeps the rest same-origin', async () => {
        const asset = await app.fetch(
          new Request('https://example.com/api/assets/first/login-ui/logo/logo-123.png'),
          mockEnv
        );
        expect(asset.headers.get('cross-origin-resource-policy')).toBe('cross-origin');

        const other = await app.fetch(
          new Request('https://example.com/api/avatars/u.png'),
          mockEnv
        );
        expect(other.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      });

      it('should route /scim/v2/* to OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/scim/v2/Users');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      });
    });

    describe('OP_SAML routes', () => {
      it('should route /saml/idp/* to OP_SAML', async () => {
        const req = new Request('https://example.com/saml/idp/metadata');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /saml/sp/* to OP_SAML', async () => {
        const req = new Request('https://example.com/saml/sp/acs');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        '/idp/profile/SAML2/POST/SSO',
        '/idp/profile/SAML2/Redirect/SSO',
        '/idp/profile/SAML2/POST/SLO',
        '/idp/profile/SAML2/Redirect/SLO',
      ])('should route %s to OP_SAML', async (path) => {
        const req = new Request(`https://example.com${path}`);
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
      });

      it('should not route Shibboleth 1.0 SSO profile to OP_SAML', async () => {
        const req = new Request('https://example.com/idp/profile/Shibboleth/SSO');
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).not.toHaveBeenCalled();
      });

      it('should route /api/admin/saml-providers to OP_SAML instead of OP_MANAGEMENT', async () => {
        const req = new Request('https://example.com/api/admin/saml-providers', {
          headers: { 'X-Tenant-Id': 'default' },
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should route /api/admin/saml-attribute-presets to OP_SAML', async () => {
        const req = new Request('https://example.com/api/admin/saml-attribute-presets', {
          headers: { 'X-Tenant-Id': 'default' },
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route /api/admin/saml-settings to OP_SAML', async () => {
        const req = new Request('https://example.com/api/admin/saml-settings', {
          headers: { 'X-Tenant-Id': 'default' },
        });
        await app.fetch(req, mockEnv);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should route /api/admin/saml-metadata/preview to OP_SAML', async () => {
        const envWithAdminOrigin = {
          ...mockEnv,
          ALLOWED_ORIGINS: 'https://admin.example.com',
        };
        const req = new Request('https://example.com/api/admin/saml-metadata/preview', {
          method: 'POST',
          headers: { Origin: 'https://admin.example.com', 'X-Tenant-Id': 'default' },
        });
        await app.fetch(req, envWithAdminOrigin);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
      });

      it('should route federation source refreshes to OP_SAML', async () => {
        const envWithAdminOrigin = {
          ...mockEnv,
          ALLOWED_ORIGINS: 'https://admin.example.com',
        };
        const req = new Request(
          'https://example.com/api/admin/saml-federation-sources/source-a/refresh-metadata',
          {
            method: 'POST',
            headers: { Origin: 'https://admin.example.com', 'X-Tenant-Id': 'default' },
          }
        );
        await app.fetch(req, envWithAdminOrigin);

        expect(mockEnv.OP_SAML.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
      });

      it('should return 404 when OP_SAML is not bound', async () => {
        const req = new Request('https://example.com/saml/sp/metadata');
        const env = { ...mockEnv, OP_SAML: undefined };
        const res = await app.fetch(req, env);

        expect(res.status).toBe(404);
      });
    });
  });

  describe('Security Headers', () => {
    it('should apply secure headers to regular endpoints', async () => {
      const req = new Request('https://example.com/api/health');
      const res = await app.fetch(req, mockEnv);

      // Check for security headers
      expect(res.headers.get('X-Frame-Options')).toBe('DENY');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=');
      expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
      expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    });

    it('should apply secure headers to /token endpoint', async () => {
      const req = new Request('https://example.com/token', { method: 'POST' });
      const res = await app.fetch(req, mockEnv);

      expect(res.headers.get('X-Frame-Options')).toBe('DENY');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });

    it('should NOT apply CSP to /authorize (allows nonce-based CSP)', async () => {
      const req = new Request('https://example.com/authorize?client_id=test');
      const res = await app.fetch(req, mockEnv);

      // CSP should be absent (op-auth handles its own CSP with nonces)
      expect(res.headers.get('Content-Security-Policy')).toBeNull();
    });

    it('should NOT replace the Admin Agent authorize CSP used by its localized consent page', async () => {
      const upstreamCsp = "default-src 'none'; style-src 'nonce-test'";
      mockEnv.OP_AUTH.fetch.mockResolvedValueOnce(
        new Response('consent', {
          headers: { 'Content-Security-Policy': upstreamCsp },
        })
      );
      const req = new Request(
        'https://example.com/oauth/admin-agent/authorize?request_uri=test&client_id=test'
      );
      const res = await app.fetch(req, mockEnv);

      expect(res.headers.get('Content-Security-Policy')).toBe(upstreamCsp);
      expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledOnce();
    });

    it.each(['/logged-out', '/logout-complete'])(
      'should preserve the Login UI CSP on the %s issuer-hosted completion page',
      async (path) => {
        const upstreamCsp = "default-src 'self'; style-src 'self' 'unsafe-inline'";
        const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
        loginUiWorker.fetch.mockResolvedValueOnce(
          new Response('logout complete', {
            headers: { 'Content-Security-Policy': upstreamCsp },
          })
        );
        const envWithIssuerLoginUiPaths = {
          ...mockEnv,
          ENABLE_LOGIN_UI_PATH_PROXY: 'true',
          ENABLE_LOGIN_UI_PROXY: 'false',
          AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
          LOGIN_UI_WORKER: loginUiWorker,
        };

        const response = await app.fetch(
          new Request(`https://test.example.com${path}`),
          envWithIssuerLoginUiPaths
        );

        expect(response.headers.get('Content-Security-Policy')).toBe(upstreamCsp);
        expect(loginUiWorker.fetch).toHaveBeenCalledOnce();
      }
    );

    it('should apply CSP to /logout-error (ar-auth no longer serves inline HTML there)', async () => {
      const req = new Request('https://example.com/logout-error?error=invalid_client');
      const res = await app.fetch(req, mockEnv);

      expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    });

    it('should NOT apply CSP to /session/check (iframe embedding)', async () => {
      const req = new Request('https://example.com/session/check');
      const res = await app.fetch(req, mockEnv);

      // session/check needs custom headers for iframe support
      expect(res.headers.get('Content-Security-Policy')).toBeNull();
      expect(res.headers.get('X-Frame-Options')).toBeNull();
    });

    it('should NOT apply frame-blocking headers to RP front-channel logout endpoints', async () => {
      const req = new Request(
        'https://example.com/auth/external/oidf/frontchannel-logout?iss=https%3A%2F%2Fop.example&sid=session-1'
      );
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(200);
      expect(mockEnv.EXTERNAL_IDP.fetch).toHaveBeenCalledOnce();
      expect(res.headers.get('Content-Security-Policy')).toBeNull();
      expect(res.headers.get('X-Frame-Options')).toBeNull();
    });
  });

  describe('CORS Headers', () => {
    it('should include CORS headers with request origin when no whitelist configured', async () => {
      const req = new Request('https://example.com/api/health', {
        headers: { Origin: 'https://app.example.com' },
      });
      const res = await app.fetch(req, mockEnv);

      // When ALLOWED_ORIGINS is not set, returns the request origin (not '*')
      // This is more secure per CORS spec
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
      // Credentials should be disabled when no whitelist is configured
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    });

    it('strips credentialed CORS headers returned by a backend without a router allowlist', async () => {
      mockEnv.OP_AUTH.fetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ session_id: 'must-not-be-readable-cross-origin' }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Credentials': 'true',
          },
        })
      );
      const req = new Request('https://example.com/api/sessions/issue', {
        method: 'POST',
        headers: { Origin: 'https://attacker.example' },
      });

      const res = await app.fetch(req, mockEnv);

      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://attacker.example');
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    });

    it('should allow whitelisted origin with credentials when ALLOWED_ORIGINS is set', async () => {
      const envWithOrigins = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://app.example.com,https://admin.example.com',
      };
      const req = new Request('https://example.com/api/health', {
        headers: { Origin: 'https://app.example.com' },
      });
      const res = await app.fetch(req, envWithOrigins);

      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    });

    it('should reject non-whitelisted origin when ALLOWED_ORIGINS is set', async () => {
      const envWithOrigins = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://app.example.com',
      };
      const req = new Request('https://example.com/api/health', {
        headers: { Origin: 'https://evil.example.com' },
      });
      const res = await app.fetch(req, envWithOrigins);

      // Non-whitelisted origin should not get CORS headers
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    it('should handle OPTIONS preflight requests', async () => {
      const req = new Request('https://example.com/token', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, Authorization',
        },
      });
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
      expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type');
      expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    });

    it('should allow step-up and delegated-write request headers in preflight', async () => {
      const req = new Request('https://example.com/auth/step-up/actions/action_123/complete', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers':
            'Content-Type, Authorization, Idempotency-Key, Authrim-Step-Up-Receipt',
        },
      });
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(204);
      const allowHeaders = res.headers.get('Access-Control-Allow-Headers');
      expect(allowHeaders).toContain('Idempotency-Key');
      expect(allowHeaders).toContain('Authrim-Step-Up-Receipt');
      expect(allowHeaders).toContain('X-Authrim-Interaction-Id');
      expect(allowHeaders).not.toContain('X-Session-Id');
    });

    it('should expose rate limit and ETag headers', async () => {
      const req = new Request('https://example.com/api/health', {
        headers: { Origin: 'https://app.example.com' },
      });
      const res = await app.fetch(req, mockEnv);

      const exposeHeaders = res.headers.get('Access-Control-Expose-Headers');
      expect(exposeHeaders).toContain('X-RateLimit-Limit');
      expect(exposeHeaders).toContain('ETag');
      expect(exposeHeaders).toContain('Location');
      expect(exposeHeaders).toContain('Date');
    });

    it('should expose the log coverage and read-cost headers', async () => {
      const req = new Request('https://example.com/api/health', {
        headers: { Origin: 'https://app.example.com' },
      });
      const res = await app.fetch(req, mockEnv);

      const exposed = (res.headers.get('Access-Control-Expose-Headers') ?? '')
        .split(',')
        .map((h) => h.trim().toLowerCase());
      for (const name of [
        'x-authrim-log-consistency',
        'x-authrim-log-pending-deliveries',
        'x-authrim-log-complete',
        'x-authrim-log-read-rounds',
        'x-authrim-log-read-requests',
        'x-authrim-log-read-bytes',
        'x-authrim-log-read-files-total',
        'x-authrim-log-read-files-read',
        'x-authrim-log-read-files-skipped',
        'x-authrim-log-read-files-dictionary-skipped',
        'x-authrim-log-read-dictionary-fallbacks',
        'x-authrim-log-read-summary-cache-hits',
        'x-authrim-log-read-summary-lane-ms',
        'x-authrim-log-read-dictionary-lane-ms',
      ]) {
        expect(exposed).toContain(name);
      }
    });

    it('should allow exact Admin UI origin with credentials for Admin API preflight', async () => {
      const envWithAdminOrigin = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://admin.example.com',
      };
      const req = new Request('https://api.example.com/api/admin/clients', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://admin.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Content-Type, X-Tenant-Id',
        },
      });

      const res = await app.fetch(req, envWithAdminOrigin);

      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://admin.example.com');
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
      const allowHeaders = res.headers.get('Access-Control-Allow-Headers');
      expect(allowHeaders).toContain('X-Tenant-Id');
      expect(allowHeaders).not.toContain('X-Session-Id');
    });

    it('should not allow unrelated origins for Admin API credentialed CORS', async () => {
      const envWithAdminOrigin = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://admin.example.com',
      };
      const req = new Request('https://api.example.com/api/admin/clients', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Content-Type, X-Tenant-Id',
        },
      });

      const res = await app.fetch(req, envWithAdminOrigin);

      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    });
  });

  describe('Bearer Token Transport', () => {
    it('should reject query access_token on canonical Authrim endpoints', async () => {
      const req = new Request('https://example.com/userinfo?access_token=leaked-token');
      const res = await app.fetch(req, mockEnv);
      const body = (await res.json()) as {
        error: string;
        error_details?: { code?: string };
      };

      expect(res.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_details?.code).toBe('bearer_token_transport_unsupported');
      expect(mockEnv.OP_USERINFO.fetch).not.toHaveBeenCalled();
    });

    it('should reject form access_token on canonical Authrim endpoints', async () => {
      const req = new Request('https://example.com/userinfo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'access_token=leaked-token',
      });
      const res = await app.fetch(req, mockEnv);
      const body = (await res.json()) as {
        error: string;
        error_details?: { code?: string };
      };

      expect(res.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_details?.code).toBe('bearer_token_transport_unsupported');
      expect(mockEnv.OP_USERINFO.fetch).not.toHaveBeenCalled();
    });

    it('should not apply query access_token rejection to external IdP callbacks', async () => {
      const req = new Request(
        'https://example.com/auth/external/github/callback?access_token=provider-token'
      );
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(200);
      expect(mockEnv.EXTERNAL_IDP.fetch).toHaveBeenCalledTimes(1);
    });

    it('should route legacy api external IdP callbacks to the bridge', async () => {
      const req = new Request('https://example.com/api/external/github/callback?code=code');
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(200);
      expect(mockEnv.EXTERNAL_IDP.fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      '/auth/external/oidf/callback',
      '/api/external/oidf/callback',
      '/auth/external/oidf/backchannel-logout',
      '/api/external/oidf/backchannel-logout',
      '/auth/external/facebook/data-deletion',
      '/api/external/facebook/data-deletion',
      '/auth/external/facebook/deauthorize',
      '/api/external/facebook/deauthorize',
    ])(
      'should allow external provider protocol POST without same-origin CSRF: %s',
      async (path) => {
        const req = new Request(`https://example.com${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: 'https://external-op.example',
          },
          body: 'state=state-value&code=code-value',
        });

        const res = await app.fetch(req, mockEnv);

        expect(res.status).toBe(200);
        expect(mockEnv.EXTERNAL_IDP.fetch).toHaveBeenCalledTimes(1);
      }
    );

    it('should keep linked-identity mutations behind same-origin CSRF protection', async () => {
      const req = new Request('https://example.com/auth/external/links', {
        method: 'POST',
        headers: { Origin: 'https://external-op.example' },
      });

      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(403);
      expect(mockEnv.EXTERNAL_IDP.fetch).not.toHaveBeenCalled();
    });

    it('should route handoff finalize to external IdP bridge', async () => {
      const env = { ...mockEnv, ALLOWED_ORIGINS: 'https://example.com' };
      const req = new Request('https://example.com/handoff/finalize', {
        method: 'POST',
        headers: { Origin: 'https://example.com' },
      });
      const res = await app.fetch(req, env);

      expect(res.status).toBe(200);
      expect(mockEnv.EXTERNAL_IDP.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('404 Handling', () => {
    it('should return 404 for unknown paths', async () => {
      const req = new Request('https://example.com/unknown/path');
      const res = await app.fetch(req, mockEnv);

      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('not_found');
    });

    it('should return helpful hint in 404 response', async () => {
      const req = new Request('https://example.com/nonexistent');
      const res = await app.fetch(req, mockEnv);

      const body = (await res.json()) as { hint: string };
      expect(body.hint).toContain('Authrim Router');
    });
  });

  describe('Request Forwarding', () => {
    it('should forward full URL to service binding', async () => {
      const req = new Request('https://example.com/.well-known/openid-configuration');
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_DISCOVERY.fetch.mock.calls[0][0];
      expect(forwardedRequest.url).toBe('https://example.com/.well-known/openid-configuration');
    });

    it('should forward query parameters', async () => {
      const req = new Request(
        'https://example.com/authorize?client_id=test&response_type=code&redirect_uri=https://app.example.com/callback'
      );
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_AUTH.fetch.mock.calls[0][0];
      const url = new URL(forwardedRequest.url);
      expect(url.searchParams.get('client_id')).toBe('test');
      expect(url.searchParams.get('response_type')).toBe('code');
    });

    it('should forward request method', async () => {
      const req = new Request('https://example.com/token', {
        method: 'POST',
        body: 'grant_type=authorization_code',
      });
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_TOKEN.fetch.mock.calls[0][0];
      expect(forwardedRequest.method).toBe('POST');
    });

    it('should forward request headers', async () => {
      const req = new Request('https://example.com/userinfo', {
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        },
      });
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_USERINFO.fetch.mock.calls[0][0];
      expect(forwardedRequest.headers.get('Authorization')).toBe('Bearer test-token');
    });

    it('should forward original host hints to service bindings', async () => {
      const req = new Request('https://first.multi-tenant.authrim.com/token', {
        method: 'POST',
        body: 'grant_type=client_credentials',
      });
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_TOKEN.fetch.mock.calls[0][0];
      expect(forwardedRequest.headers.get('X-Authrim-Forwarded-Host')).toBe(
        'first.multi-tenant.authrim.com'
      );
      expect(forwardedRequest.headers.get('X-Forwarded-Host')).toBe(
        'first.multi-tenant.authrim.com'
      );
    });

    it('should overwrite spoofed forwarded host hints at the router boundary', async () => {
      const req = new Request('https://first.multi-tenant.authrim.com/token', {
        method: 'POST',
        headers: {
          'X-Authrim-Forwarded-Host': 'attacker.example.com',
          'X-Forwarded-Host': 'attacker.example.com',
        },
        body: 'grant_type=client_credentials',
      });
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_TOKEN.fetch.mock.calls[0][0];
      expect(forwardedRequest.headers.get('X-Authrim-Forwarded-Host')).toBe(
        'first.multi-tenant.authrim.com'
      );
      expect(forwardedRequest.headers.get('X-Forwarded-Host')).toBe(
        'first.multi-tenant.authrim.com'
      );
    });

    it('should overwrite spoofed forwarded host hints when the Login UI marker is supplied', async () => {
      const req = new Request('https://first.multi-tenant.authrim.com/token', {
        method: 'POST',
        headers: {
          'X-Authrim-Ui-Proxy': 'login-ui',
          'X-Authrim-Forwarded-Host': 'victim.multi-tenant.authrim.com',
          'X-Authrim-Original-Host': 'victim.multi-tenant.authrim.com',
          'X-Authrim-Browser-Origin': 'https://victim-ui.example.com',
        },
        body: 'grant_type=client_credentials',
      });
      await app.fetch(req, mockEnv);

      const forwardedRequest = mockEnv.OP_TOKEN.fetch.mock.calls[0][0];
      expect(new URL(forwardedRequest.url).host).toBe('first.multi-tenant.authrim.com');
      expect(forwardedRequest.headers.get('Host')).toBe('first.multi-tenant.authrim.com');
      expect(forwardedRequest.headers.get('X-Authrim-Forwarded-Host')).toBe(
        'first.multi-tenant.authrim.com'
      );
      expect(forwardedRequest.headers.get('X-Authrim-Ui-Proxy')).toBeNull();
      expect(forwardedRequest.headers.get('X-Authrim-Original-Host')).toBeNull();
      expect(forwardedRequest.headers.get('X-Authrim-Browser-Origin')).toBeNull();
    });

    it('should allow POST from tenant subdomain origin in multi-tenant mode', async () => {
      const mtEnv = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'acme',
      };
      const req = new Request('https://acme.example.com/login', {
        method: 'POST',
        headers: {
          Host: 'acme.example.com',
          Origin: 'https://acme.example.com',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'email=user%40example.com',
      });

      const res = await app.fetch(req, mtEnv);

      // Should NOT return 403 csrf_validation_failed
      expect(res.status).not.toBe(403);
    });

    it('should block POST from a foreign origin in multi-tenant mode', async () => {
      const mtEnv = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'acme',
      };
      const req = new Request('https://acme.example.com/login', {
        method: 'POST',
        headers: {
          Host: 'acme.example.com',
          Origin: 'https://evil.attacker.com',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'email=user%40example.com',
      });

      const res = await app.fetch(req, mtEnv);
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(403);
      expect(body.error).toBe('csrf_validation_failed');
    });

    it('should allow state-changing Admin API requests from exact Admin UI origin', async () => {
      const envWithAdminOrigin = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://admin.example.com',
      };
      const req = new Request('https://api.example.com/api/admin/clients', {
        method: 'POST',
        headers: {
          Origin: 'https://admin.example.com',
          'Content-Type': 'application/json',
          'X-Tenant-Id': 'first',
        },
        body: JSON.stringify({ client_name: 'Test Client' }),
      });

      const res = await app.fetch(req, envWithAdminOrigin);

      expect(res.status).toBe(200);
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      const forwardedRequest = mockEnv.OP_MANAGEMENT.fetch.mock.calls[0][0];
      expect(new URL(forwardedRequest.url).pathname).toBe('/api/admin/clients');
      expect(forwardedRequest.headers.get('X-Tenant-Id')).toBe('first');
    });

    it('should block state-changing Admin API requests from unrelated origins', async () => {
      const envWithAdminOrigin = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://admin.example.com',
      };
      const req = new Request('https://api.example.com/api/admin/clients', {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ client_name: 'Test Client' }),
      });

      const res = await app.fetch(req, envWithAdminOrigin);
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(403);
      expect(body.error).toBe('csrf_validation_failed');
      expect(mockEnv.OP_MANAGEMENT.fetch).not.toHaveBeenCalled();
    });

    it('should bypass router CSRF for initial admin setup API and forward the request', async () => {
      const envWithOrigins = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://login.example.com',
      };
      const req = new Request('https://example.com/api/admin-init-setup/initialize', {
        method: 'POST',
        headers: {
          Origin: 'https://example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          setup_token: 'token',
          email: 'admin@example.com',
          csrf_token: 'csrf',
        }),
      });

      const res = await app.fetch(req, envWithOrigins);

      expect(res.status).toBe(200);
      expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      const forwardedRequest = mockEnv.OP_AUTH.fetch.mock.calls[0][0];
      expect(new URL(forwardedRequest.url).pathname).toBe('/api/admin-init-setup/initialize');
    });

    it('should bypass router CSRF only for the capability-authenticated CIBA conformance action', async () => {
      const request = new Request(
        'https://example.com/api/ciba/conformance-action?secret=capability&auth_req_id=req&action=allow',
        { method: 'POST' }
      );

      const response = await app.fetch(request, mockEnv);

      expect(response.status).toBe(200);
      expect(mockEnv.OP_ASYNC.fetch).toHaveBeenCalledTimes(1);
      const forwardedRequest = mockEnv.OP_ASYNC.fetch.mock.calls[0][0];
      expect(new URL(forwardedRequest.url).pathname).toBe('/api/ciba/conformance-action');
    });

    it('should keep normal CIBA approval mutations behind router CSRF protection', async () => {
      const request = new Request('https://example.com/api/ciba/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auth_req_id: 'req' }),
      });

      const response = await app.fetch(request, mockEnv);
      const body = (await response.json()) as { error: string };

      expect(response.status).toBe(403);
      expect(body.error).toBe('csrf_validation_failed');
      expect(mockEnv.OP_ASYNC.fetch).not.toHaveBeenCalled();
    });

    it('should proxy login-ui redirects without following them server-side', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, {
          status: 303,
          headers: {
            Location: 'https://first.example.com/login',
          },
        })
      );

      const envWithLoginUi = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://login-ui.example.com',
      };

      const req = new Request('https://example.com/discover?/resolve', {
        method: 'POST',
        headers: {
          Host: 'example.com',
          Origin: 'https://example.com',
          Referer: 'https://example.com/discover',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'mode=tenant_code&value=first',
      });

      const res = await app.fetch(req, envWithLoginUi);

      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe('https://first.example.com/login');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const proxiedRequest = fetchMock.mock.calls[0]?.[0];
      expect(proxiedRequest).toBeInstanceOf(Request);
      expect((proxiedRequest as Request).redirect).toBe('manual');
    });

    it('should proxy login UI through service binding when configured', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithLoginUi = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://first.example.com',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://first.example.com/login?client_id=test', {
        headers: { 'X-Authrim-Shared-Login-Host': 'true' },
      });
      const res = await app.fetch(req, envWithLoginUi);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);

      const proxiedRequest = loginUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).origin).toBe(
        'https://phase9-ar-login-ui.example.workers.dev'
      );
      expect(new URL(proxiedRequest.url).pathname).toBe('/login');
      expect(new URL(proxiedRequest.url).search).toBe('?client_id=test');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('first.example.com');
      expect(proxiedRequest.headers.get('X-Authrim-Shared-Login-Host')).toBeNull();
    });

    it('passes the Router edge context to the Login UI edge entrypoint when bound', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const handle = vi.fn(async (_request: Request, _context: unknown) => new Response('edge'));
      const env = {
        ...mockEnv,
        // A sibling origin the Router's own CSRF check allows, but not this request's origin.
        ALLOWED_ORIGINS: 'https://first.example.com,https://rp.example.com',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        LOGIN_UI_EDGE: { handle, ping: async () => 'ok' },
      };
      const post = (headers: Record<string, string>) =>
        app.fetch(
          new Request('https://first.example.com/login', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'CF-Connecting-IP': '203.0.113.5',
              'x-authrim-edge-context': '{"v":1,"originVerified":true}',
              ...headers,
            },
            body: 'a=1',
          }),
          env
        );

      const sameOrigin = await post({ Origin: 'https://first.example.com' });
      expect(await sameOrigin.text()).toBe('edge');
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
      const [request, context] = handle.mock.calls[0] ?? [];
      expect(context).toEqual({
        originVerified: true,
        clientIp: '203.0.113.5',
        publicOrigin: 'https://first.example.com',
      });
      expect(request?.headers.get('origin')).toBe('https://phase9-ar-login-ui.example.workers.dev');
      expect(request?.headers.get('x-authrim-edge-context')).toBeNull();

      await post({ Origin: 'https://rp.example.com' });
      expect(handle.mock.calls[1]?.[1]).toMatchObject({ originVerified: false });
      expect(handle.mock.calls[1]?.[0].headers.get('origin')).toBe('https://rp.example.com');
      // Without Origin, a Referer does not count (SvelteKit refuses such a form POST anyway).
      await post({ Referer: 'https://first.example.com/login?x=1' });
      expect(handle.mock.calls[2]?.[1]).toMatchObject({ originVerified: false });
      // An opaque Origin never reaches the Login UI (the Router's own CSRF check refuses it).
      const opaque = await post({ Origin: 'null', Referer: 'https://first.example.com/login' });
      expect(opaque.status).toBe(403);
      expect(handle).toHaveBeenCalledTimes(3);

      await app.fetch(new Request('https://first.example.com/login'), env);
      expect(handle.mock.calls[3]?.[1]).toMatchObject({ originVerified: null });
    });

    it('uses the plain Login UI binding while the deployed UI lacks the edge entrypoint', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const handle = vi.fn(async (_request: Request, _context: unknown) => new Response('edge'));
      const ping = vi.fn(async () => {
        throw new Error('no such entrypoint');
      });
      const env = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://first.example.com',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        LOGIN_UI_EDGE: { handle, ping },
      };
      for (let i = 0; i < 3; i++) {
        const res = await app.fetch(new Request('https://first.example.com/login'), env);
        expect(res.status).toBe(200);
      }
      expect(handle).not.toHaveBeenCalled();
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(3);
      // Asked once, then remembered for a while.
      expect(ping).toHaveBeenCalledTimes(1);
    });

    it('passes a POST from the Login UI origin itself as an opaque origin', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const env = {
        ...mockEnv,
        // The Router's own CSRF check allows the UI origin in this configuration.
        ALLOWED_ORIGINS: 'https://first.example.com,https://phase9-ar-login-ui.example.workers.dev',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };
      await app.fetch(
        new Request('https://first.example.com/login', {
          method: 'POST',
          headers: {
            Origin: 'https://phase9-ar-login-ui.example.workers.dev',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'a=1',
        }),
        env
      );
      expect(loginUiWorker.fetch.mock.calls[0][0].headers.get('origin')).toBe('null');
    });

    it('asks again after the edge entrypoint fails, sending a GET the plain way', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const handle = vi.fn(async (_request: Request, _context: unknown): Promise<Response> => {
        throw new Error('entrypoint gone');
      });
      const ping = vi.fn(async () => 'ok');
      const env = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://first.example.com',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        LOGIN_UI_EDGE: { handle, ping },
      };
      const res = await app.fetch(new Request('https://first.example.com/login'), env);
      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      ping.mockImplementation(async () => {
        throw new Error('missing');
      });
      await app.fetch(new Request('https://first.example.com/login'), env);
      // The next request asked again, found it missing, and used the plain binding.
      expect(ping).toHaveBeenCalledTimes(2);
      expect(handle).toHaveBeenCalledTimes(1);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(2);
    });

    it('never sends a request other than GET or HEAD again after the edge entrypoint fails', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const env = {
        ...mockEnv,
        ALLOWED_ORIGINS: 'https://first.example.com',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };
      for (const init of [
        { method: 'POST' },
        { method: 'POST', body: 'a=1' },
        { method: 'DELETE' },
      ]) {
        const handle = vi.fn(async (_request: Request, _context: unknown): Promise<Response> => {
          throw new Error('call failed');
        });
        const res = await app.fetch(
          new Request('https://first.example.com/login', {
            ...init,
            headers: {
              Origin: 'https://first.example.com',
              'Content-Type': 'application/x-www-form-urlencoded',
            },
          }),
          { ...env, LOGIN_UI_EDGE: { handle, ping: async () => 'ok' } }
        );
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(handle).toHaveBeenCalledTimes(1);
      }
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('does not rewrite a cross-origin Origin or Referer to the Login UI origin', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const env = {
        ...mockEnv,
        // A sibling origin the Router's own CSRF check allows, but not this request's origin.
        ALLOWED_ORIGINS: 'https://first.example.com,https://rp.example.com',
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };
      await app.fetch(
        new Request('https://first.example.com/login', {
          method: 'POST',
          headers: {
            Origin: 'https://rp.example.com',
            Referer: 'https://rp.example.com/page',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'a=1',
        }),
        env
      );
      const crossSite = loginUiWorker.fetch.mock.calls[0][0];
      expect(crossSite.headers.get('origin')).toBe('https://rp.example.com');
      expect(crossSite.headers.get('referer')).toBe('https://rp.example.com/page');

      await app.fetch(
        new Request('https://first.example.com/login', {
          method: 'POST',
          headers: {
            Origin: 'https://first.example.com',
            Referer: 'https://first.example.com/login?x=1',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'a=1',
        }),
        env
      );
      const sameSite = loginUiWorker.fetch.mock.calls[1][0];
      expect(sameSite.headers.get('origin')).toBe('https://phase9-ar-login-ui.example.workers.dev');
      expect(sameSite.headers.get('referer')).toBe(
        'https://phase9-ar-login-ui.example.workers.dev/login?x=1'
      );
    });

    it('should serve canonical Login UI paths without replacing the API response at the Router root', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithIssuerLoginUiPaths = {
        ...mockEnv,
        ENABLE_LOGIN_UI_PATH_PROXY: 'true',
        ENABLE_LOGIN_UI_PROXY: 'false',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const loginResponse = await app.fetch(
        new Request('https://test.example.com/login?client_id=test'),
        envWithIssuerLoginUiPaths
      );
      expect(loginResponse.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);

      const loggedOutResponse = await app.fetch(
        new Request('https://test.example.com/logged-out'),
        envWithIssuerLoginUiPaths
      );
      expect(loggedOutResponse.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(2);
      expect(new URL(loginUiWorker.fetch.mock.calls[1][0].url).pathname).toBe('/logged-out');

      const rootResponse = await app.fetch(
        new Request('https://test.example.com/'),
        envWithIssuerLoginUiPaths
      );
      expect(rootResponse.status).toBe(200);
      expect(await rootResponse.json()).toMatchObject({ name: 'Authrim OIDC Provider' });
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(2);
    });

    it('should proxy the public statement page to Login UI on the issuer host', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const env = {
        ...mockEnv,
        ENABLE_LOGIN_UI_PATH_PROXY: 'true',
        ENABLE_LOGIN_UI_PROXY: 'false',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const response = await app.fetch(
        new Request('https://test.example.com/statements/terms?version=20261113'),
        env
      );

      expect(response.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
      expect(new URL(loginUiWorker.fetch.mock.calls[0][0].url).pathname).toBe('/statements/terms');
    });

    it('should proxy browser requests on the configured Login UI host to Login UI before API routing', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithSeparateLoginUiHost = {
        ...mockEnv,
        LOGIN_UI_URL: 'https://login.example.com',
        LOGIN_UI_HOST_MODE: 'dedicated',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://login.example.com/api/auth/authentication-methods');
      const res = await app.fetch(req, envWithSeparateLoginUiHost);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
      const proxiedRequest = loginUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).pathname).toBe('/api/auth/authentication-methods');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('login.example.com');
      expect(proxiedRequest.headers.get('X-Authrim-Shared-Login-Host')).toBe('true');
    });

    it.each(['/logged-out', '/logout-complete'])(
      'should proxy the %s completion page on the configured Login UI host',
      async (path) => {
        const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
        const envWithSeparateLoginUiHost = {
          ...mockEnv,
          LOGIN_UI_URL: 'https://login.example.com',
          LOGIN_UI_HOST_MODE: 'dedicated' as const,
          ENABLE_LOGIN_UI_PROXY: 'true',
          AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
          LOGIN_UI_WORKER: loginUiWorker,
        };

        const response = await app.fetch(
          new Request(`https://login.example.com${path}`),
          envWithSeparateLoginUiHost
        );

        expect(response.status).toBe(200);
        expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
        expect(mockEnv.OP_AUTH.fetch).not.toHaveBeenCalled();
        expect(new URL(loginUiWorker.fetch.mock.calls[0][0].url).pathname).toBe(path);
      }
    );

    it('should reject protocol-relative Login UI paths before proxying', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithSeparateLoginUiHost = {
        ...mockEnv,
        LOGIN_UI_URL: 'https://login.example.com',
        LOGIN_UI_HOST_MODE: 'dedicated' as const,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://login.example.com//attacker.example/path');
      const res = await app.fetch(req, envWithSeparateLoginUiHost);

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'invalid_request',
        message: 'Invalid UI proxy path',
      });
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('should keep API routes on a shared Login UI host routed to API workers', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithSharedLoginUiHost = {
        ...mockEnv,
        LOGIN_UI_URL: 'https://example.com',
        LOGIN_UI_HOST_MODE: 'shared',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://example.com/api/auth/authentication-methods');
      const res = await app.fetch(req, envWithSharedLoginUiHost);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      const proxiedRequest = mockEnv.OP_MANAGEMENT.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).pathname).toBe('/api/auth/authentication-methods');
      expect(proxiedRequest.headers.get('Host')).toBe('example.com');
    });

    it('should cache authentication methods by tenant host, client query, and revision', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const settingsData: Record<string, string> = {};
      const envWithCache = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        SETTINGS: createMockKV(settingsData),
      };

      const first = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods?client_id=a'),
        envWithCache
      );
      const second = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods?client_id=a'),
        envWithCache
      );
      const otherClient = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods?client_id=b'),
        envWithCache
      );
      const otherTenant = await app.fetch(
        new Request('https://second.example.com/api/auth/authentication-methods?client_id=a'),
        envWithCache
      );

      expect(first.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('miss');
      expect(second.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('hit');
      expect(otherClient.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('miss');
      expect(otherTenant.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('miss');
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(3);

      settingsData['cache:authentication-methods:v1:revision:tenant:first'] = 'rev-2';
      const afterRevision = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods?client_id=a'),
        envWithCache
      );

      expect(afterRevision.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe(
        'miss'
      );
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(4);
      expect(cache.put).toHaveBeenCalledTimes(4);
    });

    it('should cache cross-origin authentication methods without reusing stale CORS headers', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const envWithCache = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        SETTINGS: createMockKV(),
      };
      mockEnv.OP_MANAGEMENT.fetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ worker: 'OP_MANAGEMENT', path: '/api/auth/authentication-methods' }),
          {
            status: 200,
            headers: {
              'Access-Control-Allow-Origin': 'https://rp-a.example.com',
              'Content-Type': 'application/json',
              'Server-Timing': 'management_cache;dur=12.3',
              Vary: 'Origin',
              'X-Authrim-Authentication-Methods-Cache': 'hit',
              'X-Authrim-Diagnostic-Session-Id': 'test-diagnostic',
            },
          }
        )
      );

      const first = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods', {
          headers: { Origin: 'https://rp-a.example.com' },
        }),
        envWithCache
      );
      const second = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods', {
          headers: { Origin: 'https://rp-b.example.com' },
        }),
        envWithCache
      );
      const stored = [...cache.store.values()][0];

      expect(first.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('miss');
      expect(first.headers.get('Access-Control-Allow-Origin')).toBe('https://rp-a.example.com');
      expect(second.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('hit');
      expect(second.headers.get('Access-Control-Allow-Origin')).toBe('https://rp-b.example.com');
      expect(stored?.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(stored?.headers.get('Vary')).toBeNull();
      expect(stored?.headers.get('Server-Timing')).toBeNull();
      expect(stored?.headers.get('X-Authrim-Authentication-Methods-Cache')).toBeNull();
      expect(stored?.headers.get('X-Authrim-Diagnostic-Session-Id')).toBeNull();
      expect(second.headers.get('Server-Timing')).toBeNull();
      expect(second.headers.get('X-Authrim-Authentication-Methods-Cache')).toBeNull();
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      expect(cache.match).toHaveBeenCalledTimes(2);
      expect(cache.put).toHaveBeenCalledTimes(1);
    });

    it('should bypass the authentication methods cache for authorized requests', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const envWithCache = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        SETTINGS: createMockKV(),
      };

      const authorized = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods', {
          headers: { Authorization: 'Bearer token' },
        }),
        envWithCache
      );

      expect(authorized.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe(
        'bypass'
      );
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      expect(cache.match).not.toHaveBeenCalled();
      expect(cache.put).not.toHaveBeenCalled();
    });

    it('should not store authentication methods responses marked no-store', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const envWithCache = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        SETTINGS: createMockKV(),
      };
      mockEnv.OP_MANAGEMENT.fetch.mockResolvedValue(
        new Response(JSON.stringify({ methods: {} }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Cloudflare-CDN-Cache-Control': 'no-store',
          },
        })
      );

      const first = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods'),
        envWithCache
      );
      await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods'),
        envWithCache
      );

      expect(first.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('bypass');
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(2);
      expect(cache.put).not.toHaveBeenCalled();
    });

    it('should not store authentication methods responses that set cookies', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const envWithCache = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        SETTINGS: createMockKV(),
      };
      mockEnv.OP_MANAGEMENT.fetch.mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=60',
            'Set-Cookie': 'sid=test; HttpOnly; Secure',
          },
        })
      );

      const first = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods'),
        envWithCache
      );
      const second = await app.fetch(
        new Request('https://first.example.com/api/auth/authentication-methods'),
        envWithCache
      );

      expect(first.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('bypass');
      expect(second.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('bypass');
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(2);
      expect(cache.match).toHaveBeenCalledTimes(2);
      expect(cache.put).not.toHaveBeenCalled();
    });

    it('should cache Login UI backend proxy requests by forwarded tenant host', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const envWithCache = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        LOGIN_UI_URL: 'https://login.example.com',
        LOGIN_UI_HOST_MODE: 'dedicated',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: createMockFetcher('LOGIN_UI_WORKER'),
        SETTINGS: createMockKV(),
      };
      const request = () =>
        new Request('https://first.example.com/api/auth/authentication-methods?client_id=a', {
          headers: {
            'X-Authrim-Ui-Proxy': 'login-ui',
            'X-Authrim-Forwarded-Host': 'first.example.com',
            'X-Authrim-Original-Host': 'first.example.com',
          },
        });
      const loginUiBackend = createLoginUiBackendEntrypoint(envWithCache);

      const first = await loginUiBackend.fetch(request());
      const second = await loginUiBackend.fetch(request());

      expect(first.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('miss');
      expect(second.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('hit');
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
      const proxiedRequest = mockEnv.OP_MANAGEMENT.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).host).toBe('first.example.com');
      expect(proxiedRequest.headers.get('Host')).toBe('first.example.com');
    });

    it('should cache authentication methods on the naked issuer domain when enabled', async () => {
      const cache = createMockCache();
      (globalThis as { caches?: unknown }).caches = { default: cache };
      const envWithNakedIssuer = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        NAKED_DOMAIN_AS_ISSUER: 'true',
        PRIMARY_TENANT_ID: 'primary',
        SETTINGS: createMockKV(),
      };

      const first = await app.fetch(
        new Request('https://example.com/api/auth/authentication-methods'),
        envWithNakedIssuer
      );
      const second = await app.fetch(
        new Request('https://example.com/api/auth/authentication-methods'),
        envWithNakedIssuer
      );

      expect(first.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('miss');
      expect(second.headers.get('X-Authrim-Router-Authentication-Methods-Cache')).toBe('hit');
      expect(mockEnv.OP_MANAGEMENT.fetch).toHaveBeenCalledTimes(1);
    });

    it('should keep protocol routes on a shared Login UI host routed to auth workers', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithSharedLoginUiHost = {
        ...mockEnv,
        LOGIN_UI_URL: 'https://example.com',
        LOGIN_UI_HOST_MODE: 'shared',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request(
        'https://example.com/authorize?response_type=code&client_id=client&redirect_uri=https%3A%2F%2Frp.example%2Fcb'
      );
      const res = await app.fetch(req, envWithSharedLoginUiHost);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
      expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      const proxiedRequest = mockEnv.OP_AUTH.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).pathname).toBe('/authorize');
      expect(proxiedRequest.headers.get('Host')).toBe('example.com');
    });

    it('should route Login UI backend proxy requests to API workers and preserve forwarded tenant host', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithSeparateLoginUiHost = {
        ...mockEnv,
        LOGIN_UI_URL: 'https://login.example.com',
        LOGIN_UI_HOST_MODE: 'dedicated',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://first.example.com/auth/login-challenge?challenge_id=test', {
        headers: {
          'X-Authrim-Ui-Proxy': 'login-ui',
          'X-Authrim-Forwarded-Host': 'first.example.com',
          'X-Authrim-Original-Host': 'first.example.com',
          'X-Authrim-Browser-Origin': 'https://login.example.com',
        },
      });
      const res = await createLoginUiBackendEntrypoint(envWithSeparateLoginUiHost).fetch(req);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
      expect(mockEnv.OP_AUTH.fetch).toHaveBeenCalledTimes(1);
      const proxiedRequest = mockEnv.OP_AUTH.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).host).toBe('first.example.com');
      expect(proxiedRequest.headers.get('Host')).toBe('first.example.com');
      expect(proxiedRequest.headers.get('X-Authrim-Forwarded-Host')).toBe('first.example.com');
      expect(proxiedRequest.headers.get('X-Forwarded-Host')).toBe('first.example.com');
      expect(proxiedRequest.headers.get('X-Authrim-Ui-Proxy')).toBe('login-ui');
      expect(proxiedRequest.headers.get('X-Authrim-Browser-Origin')).toBe(
        'https://login.example.com'
      );
    });

    it('rejects inconsistent tenant host hints on the private Login UI entrypoint', async () => {
      const req = new Request('https://first.example.com/token', {
        method: 'POST',
        headers: {
          'X-Authrim-Ui-Proxy': 'login-ui',
          'X-Authrim-Forwarded-Host': 'victim.example.com',
          'X-Authrim-Original-Host': 'victim.example.com',
        },
      });

      const response = await createLoginUiBackendEntrypoint(mockEnv).fetch(req);

      expect(response.status).toBe(403);
      expect(mockEnv.OP_TOKEN.fetch).not.toHaveBeenCalled();
    });

    it('rejects requests without the Login UI marker on the private entrypoint', async () => {
      const req = new Request('https://first.example.com/token', {
        method: 'POST',
        headers: {
          'X-Authrim-Forwarded-Host': 'first.example.com',
          'X-Authrim-Original-Host': 'first.example.com',
        },
      });

      const response = await createLoginUiBackendEntrypoint(mockEnv).fetch(req);

      expect(response.status).toBe(403);
      expect(mockEnv.OP_TOKEN.fetch).not.toHaveBeenCalled();
    });

    it('should fast-redirect anonymous tenant root requests to /login when configured', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithLoginUi = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://first.example.com/');
      const res = await app.fetch(req, envWithLoginUi);

      expect(res.status).toBe(303);
      expect(res.headers.get('Location')).toBe('/login');
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('should proxy tenant root requests with a session cookie to Login UI', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithLoginUi = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://first.example.com/', {
        headers: { Cookie: 'authrim_session=session_123' },
      });
      const res = await app.fetch(req, envWithLoginUi);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      const proxiedRequest = loginUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).origin).toBe(
        'https://phase9-ar-login-ui.example.workers.dev'
      );
      expect(new URL(proxiedRequest.url).pathname).toBe('/');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('first.example.com');
    });

    it('should not read service-site settings before root Login UI proxy when no SERVICE_SITE binding exists', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const settings = createMockKV();
      const envWithLoginUi = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        SETTINGS: settings,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://first.example.com/');
      const res = await app.fetch(req, envWithLoginUi);

      expect(res.status).toBe(303);
      expect(settings.get).not.toHaveBeenCalledWith('settings:tenant:first:service-site');
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('should proxy naked-domain root requests to Login UI when Login UI shares the API host', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithLoginUiOnApiHost = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        ADMIN_UI_URL: 'https://admin.example.com',
        LOGIN_UI_URL: 'https://example.com',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const req = new Request('https://example.com/');
      const res = await app.fetch(req, envWithLoginUiOnApiHost);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(adminUiWorker.fetch).not.toHaveBeenCalled();

      const proxiedRequest = loginUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).pathname).toBe('/');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('example.com');
    });

    it('should proxy admin UI through service binding when configured', async () => {
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithAdminUi = {
        ...mockEnv,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const req = new Request('https://admin.example.com/admin/info');
      const res = await app.fetch(req, envWithAdminUi);

      expect(res.status).toBe(200);
      expect(adminUiWorker.fetch).toHaveBeenCalledTimes(1);

      const proxiedRequest = adminUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).origin).toBe(
        'https://phase9-ar-admin-ui.example.workers.dev'
      );
      expect(new URL(proxiedRequest.url).pathname).toBe('/admin/info');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('admin.example.com');
    });

    it('should return explicit 404 responses when UI proxies are not enabled', async () => {
      const adminResponse = await app.fetch(
        new Request('https://admin.example.com/admin/info'),
        mockEnv
      );
      const adminBody = (await adminResponse.json()) as Record<string, string>;
      expect(adminResponse.status).toBe(404);
      expect(adminBody.message).toBe('Admin UI proxy is not enabled');
      expect(adminBody.hint).toContain('ENABLE_ADMIN_UI_PROXY=true');

      const setupResponse = await app.fetch(
        new Request('https://admin.example.com/setup/complete'),
        mockEnv
      );
      const setupBody = (await setupResponse.json()) as Record<string, string>;
      expect(setupResponse.status).toBe(404);
      expect(setupBody.message).toBe('Admin UI proxy is not enabled');

      const adminRootResponse = await app.fetch(
        new Request('https://admin.example.com/admin'),
        mockEnv
      );
      const adminRootBody = (await adminRootResponse.json()) as Record<string, string>;
      expect(adminRootResponse.status).toBe(404);
      expect(adminRootBody.message).toBe('Admin UI proxy is not enabled');

      const loginSubpathResponse = await app.fetch(
        new Request('https://first.example.com/login/reset-password'),
        mockEnv
      );
      const loginSubpathBody = (await loginSubpathResponse.json()) as Record<string, string>;
      expect(loginSubpathResponse.status).toBe(404);
      expect(loginSubpathBody.message).toBe('Login UI proxy is not enabled');

      const geoResponse = await app.fetch(
        new Request('https://admin.example.com/geo/world.json'),
        mockEnv
      );
      const geoBody = (await geoResponse.json()) as Record<string, string>;
      expect(geoResponse.status).toBe(404);
      expect(geoBody.message).toBe('Admin UI proxy is not enabled');
    });

    it('should rewrite Origin and Referer when proxying state-changing Login UI requests', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const envWithLoginUi = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'first',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const req = new Request('https://first.example.com/signup', {
        method: 'POST',
        headers: {
          Host: 'first.example.com',
          Origin: 'https://first.example.com',
          Referer: 'https://first.example.com/signup?client_id=test',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'email=user%40example.com',
      });
      const res = await app.fetch(req, envWithLoginUi);

      expect(res.status).toBe(200);
      const proxiedRequest = loginUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).origin).toBe(
        'https://phase9-ar-login-ui.example.workers.dev'
      );
      expect(proxiedRequest.headers.get('Origin')).toBe(
        'https://phase9-ar-login-ui.example.workers.dev'
      );
      expect(proxiedRequest.headers.get('Referer')).toBe(
        'https://phase9-ar-login-ui.example.workers.dev/signup?client_id=test'
      );
    });

    it('should proxy Login UI static assets through the dedicated namespace', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithLoginAssetProxy = {
        ...mockEnv,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const req = new Request('https://example.com/_authrim_login/immutable/chunk.js');
      const res = await app.fetch(req, envWithLoginAssetProxy);
      const body = (await res.json()) as { worker: string };

      expect(res.status).toBe(200);
      expect(body.worker).toBe('LOGIN_UI_WORKER');
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(adminUiWorker.fetch).not.toHaveBeenCalled();
      expect(new URL(loginUiWorker.fetch.mock.calls[0][0].url).origin).toBe(
        'https://phase9-ar-login-ui.example.workers.dev'
      );
      expect(new URL(loginUiWorker.fetch.mock.calls[0][0].url).pathname).toBe(
        '/_authrim_login/immutable/chunk.js'
      );
    });

    it('should proxy Admin UI static assets through the dedicated namespace', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithAdminAssetProxy = {
        ...mockEnv,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const req = new Request('https://example.com/_authrim_admin/immutable/chunk.js');
      const res = await app.fetch(req, envWithAdminAssetProxy);
      const body = (await res.json()) as { worker: string };

      expect(res.status).toBe(200);
      expect(body.worker).toBe('ADMIN_UI_WORKER');
      expect(adminUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
      expect(new URL(adminUiWorker.fetch.mock.calls[0][0].url).origin).toBe(
        'https://phase9-ar-admin-ui.example.workers.dev'
      );
      expect(new URL(adminUiWorker.fetch.mock.calls[0][0].url).pathname).toBe(
        '/_authrim_admin/immutable/chunk.js'
      );
    });

    it('should not proxy /_app assets to Authrim UI workers', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithUis = {
        ...mockEnv,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const res = await app.fetch(
        new Request('https://example.com/_app/immutable/missing.js'),
        envWithUis
      );
      const body = (await res.json()) as Record<string, string>;

      expect(res.status).toBe(404);
      expect(body.message).toBe('The requested resource was not found');
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
      expect(adminUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('should rewrite enabled Account Page prefixes to the Login UI account route', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const settings = createMockKV({
        'settings:tenant:acct:self-service': JSON.stringify({
          'self-service.account_page_enabled': true,
          'self-service.account_page_path': '/mypage',
        }),
      });
      const envWithAccountPage = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'acct',
        SETTINGS: settings,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const res = await app.fetch(
        new Request('https://acct.example.com/mypage/security?tab=passkeys'),
        envWithAccountPage
      );
      const body = (await res.json()) as { worker: string; path: string };

      expect(res.status).toBe(200);
      expect(body.worker).toBe('LOGIN_UI_WORKER');
      expect(body.path).toBe('/account/security');
      expect(new URL(loginUiWorker.fetch.mock.calls[0][0].url).search).toBe('?tab=passkeys');
      expect(res.headers.get('Content-Security-Policy')).toBeNull();
    });

    describe('Account Page on a custom domain', () => {
      const accountPageEnv = (
        tenantHost: { resolveTenantForHost: ReturnType<typeof vi.fn> } | undefined,
        defaultTenantId: string
      ) => ({
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: defaultTenantId,
        SETTINGS: createMockKV({
          'settings:tenant:vanity-acme:self-service': JSON.stringify({
            'self-service.account_page_enabled': true,
            'self-service.account_page_path': '/acme-account',
          }),
          // The default tenant serves the same prefix, so falling back to it would be visible.
          [`settings:tenant:${defaultTenantId}:self-service`]: JSON.stringify({
            'self-service.account_page_enabled': true,
            'self-service.account_page_path': '/acme-account',
          }),
        }),
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: createMockFetcher('LOGIN_UI_WORKER'),
        ...(tenantHost ? { TENANT_HOST: tenantHost } : {}),
      });

      it('reads the settings of the tenant that owns the custom domain', async () => {
        const tenantHost = {
          resolveTenantForHost: vi.fn(async () => ({ tenantId: 'vanity-acme' })),
        };
        const env = accountPageEnv(tenantHost, 'vanity-default-1');

        const first = await app.fetch(new Request('https://id.acme.test/acme-account'), env);
        const second = await app.fetch(new Request('https://id.acme.test/acme-account/x'), env);

        expect(first.status).toBe(200);
        expect(await first.json()).toMatchObject({ path: '/account' });
        expect(second.status).toBe(200);
        // Answered once per isolate, then from the cache.
        expect(tenantHost.resolveTenantForHost).toHaveBeenCalledTimes(1);
        expect(tenantHost.resolveTenantForHost).toHaveBeenCalledWith('id.acme.test');
      });

      it('asks again once a cached answer expires', async () => {
        const tenantHost = {
          resolveTenantForHost: vi.fn(async () => ({ tenantId: 'vanity-acme' })),
        };
        const env = accountPageEnv(tenantHost, 'vanity-default-6');
        const now = vi.spyOn(Date, 'now');
        now.mockReturnValue(1_000_000);
        await app.fetch(new Request('https://id.ttl.test/acme-account'), env);
        now.mockReturnValue(1_000_000 + 59_000);
        await app.fetch(new Request('https://id.ttl.test/acme-account'), env);
        expect(tenantHost.resolveTenantForHost).toHaveBeenCalledTimes(1);
        now.mockReturnValue(1_000_000 + 61_000);
        await app.fetch(new Request('https://id.ttl.test/acme-account'), env);
        expect(tenantHost.resolveTenantForHost).toHaveBeenCalledTimes(2);
      });

      it('serves no account page when the lookup fails, without caching it', async () => {
        const tenantHost = {
          resolveTenantForHost: vi.fn(async () => {
            throw new Error('unavailable');
          }),
        };
        const env = accountPageEnv(tenantHost, 'vanity-default-2');

        const first = await app.fetch(new Request('https://id.fail.test/acme-account'), env);
        await app.fetch(new Request('https://id.fail.test/acme-account'), env);

        expect(first.status).toBe(404);
        // Once per request (not cached across requests), however many checks ask.
        expect(tenantHost.resolveTenantForHost).toHaveBeenCalledTimes(2);
      });

      it('ignores a malformed tenant id from the lookup', async () => {
        const tenantHost = {
          resolveTenantForHost: vi.fn(async () => ({ tenantId: '../vanity-acme' })),
        };
        const res = await app.fetch(
          new Request('https://id.malformed.test/acme-account'),
          accountPageEnv(tenantHost, 'vanity-default-3')
        );

        expect(res.status).toBe(404);
      });

      it('does not ask for hosts inside BASE_DOMAIN', async () => {
        const tenantHost = {
          resolveTenantForHost: vi.fn(async () => ({ tenantId: 'vanity-acme' })),
        };
        await app.fetch(
          new Request('https://vanity-sub.example.com/acme-account'),
          accountPageEnv(tenantHost, 'vanity-default-4')
        );

        expect(tenantHost.resolveTenantForHost).not.toHaveBeenCalled();
      });

      it('serves no account page on a custom domain no tenant owns', async () => {
        const tenantHost = { resolveTenantForHost: vi.fn(async () => ({ tenantId: null })) };
        const res = await app.fetch(
          new Request('https://id.unowned.test/acme-account'),
          accountPageEnv(tenantHost, 'vanity-default-7')
        );

        expect(res.status).toBe(404);
        expect(tenantHost.resolveTenantForHost).toHaveBeenCalledTimes(1);
      });

      it('keeps the default tenant on a custom domain while TENANT_HOST is not bound', async () => {
        const res = await app.fetch(
          new Request('https://id.unbound.test/acme-account'),
          accountPageEnv(undefined, 'vanity-default-5')
        );

        expect(res.status).toBe(200);
      });

      it('keeps the default tenant on the configured Login UI host without asking', async () => {
        const tenantHost = { resolveTenantForHost: vi.fn(async () => ({ tenantId: null })) };
        const res = await app.fetch(new Request('https://login.ui.test/acme-account'), {
          ...accountPageEnv(tenantHost, 'vanity-default-8'),
          LOGIN_UI_URL: 'https://login.ui.test',
        });

        expect(res.status).toBe(200);
        expect(tenantHost.resolveTenantForHost).not.toHaveBeenCalled();
      });
    });

    it('should leave Account Page prefixes to 404 when self-service is disabled', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const settings = createMockKV({
        'settings:tenant:acctdisabled:self-service': JSON.stringify({
          'self-service.account_page_enabled': false,
          'self-service.account_page_path': '/mypage',
        }),
      });
      const envWithDisabledAccountPage = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        DEFAULT_TENANT_ID: 'acctdisabled',
        SETTINGS: settings,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const res = await app.fetch(
        new Request('https://acctdisabled.example.com/mypage/security'),
        envWithDisabledAccountPage
      );
      const body = (await res.json()) as Record<string, string>;

      expect(res.status).toBe(404);
      expect(body.message).toBe('The requested resource was not found');
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('should fallback unknown paths to SERVICE_SITE only when explicitly enabled', async () => {
      const serviceSite = createMockFetcher('SERVICE_SITE');
      const settings = createMockKV({
        'settings:tenant:svcsite:service-site': JSON.stringify({
          'service-site.fallback_enabled': true,
        }),
      });
      const envWithServiceSite = {
        ...mockEnv,
        DEFAULT_TENANT_ID: 'svcsite',
        SETTINGS: settings,
        SERVICE_SITE: serviceSite,
      };

      const res = await app.fetch(
        new Request('https://example.com/mypage/assets/app.js'),
        envWithServiceSite
      );
      const body = (await res.json()) as { worker: string; path: string };

      expect(res.status).toBe(200);
      expect(body.worker).toBe('SERVICE_SITE');
      expect(body.path).toBe('/mypage/assets/app.js');
    });

    it('should keep unknown paths as 404 when SERVICE_SITE exists but fallback is disabled', async () => {
      const serviceSite = createMockFetcher('SERVICE_SITE');
      const settings = createMockKV({
        'settings:tenant:svcdisabled:service-site': JSON.stringify({
          'service-site.fallback_enabled': false,
        }),
      });
      const envWithServiceSite = {
        ...mockEnv,
        DEFAULT_TENANT_ID: 'svcdisabled',
        SETTINGS: settings,
        SERVICE_SITE: serviceSite,
      };

      const res = await app.fetch(new Request('https://example.com/mypage'), envWithServiceSite);
      const body = (await res.json()) as Record<string, string>;

      expect(res.status).toBe(404);
      expect(body.message).toBe('The requested resource was not found');
      expect(serviceSite.fetch).not.toHaveBeenCalled();
    });

    it('should route root to SERVICE_SITE when fallback is enabled', async () => {
      const serviceSite = createMockFetcher('SERVICE_SITE');
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const settings = createMockKV({
        'settings:tenant:svcroot:service-site': JSON.stringify({
          'service-site.fallback_enabled': true,
        }),
      });
      const envWithServiceSite = {
        ...mockEnv,
        DEFAULT_TENANT_ID: 'svcroot',
        SETTINGS: settings,
        SERVICE_SITE: serviceSite,
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
      };

      const res = await app.fetch(new Request('https://example.com/'), envWithServiceSite);
      const body = (await res.json()) as { worker: string; path: string };

      expect(res.status).toBe(200);
      expect(body.worker).toBe('SERVICE_SITE');
      expect(body.path).toBe('/');
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();
    });

    it('should keep Authrim reserved paths ahead of SERVICE_SITE fallback', async () => {
      const serviceSite = createMockFetcher('SERVICE_SITE');
      const settings = createMockKV({
        'settings:tenant:svcauth:service-site': JSON.stringify({
          'service-site.fallback_enabled': true,
        }),
      });
      const envWithServiceSite = {
        ...mockEnv,
        DEFAULT_TENANT_ID: 'svcauth',
        SETTINGS: settings,
        SERVICE_SITE: serviceSite,
      };

      const res = await app.fetch(new Request('https://example.com/authorize'), envWithServiceSite);
      const body = (await res.json()) as { worker: string; path: string };

      expect(res.status).toBe(200);
      expect(body.worker).toBe('OP_AUTH');
      expect(serviceSite.fetch).not.toHaveBeenCalled();
    });

    it('should keep admin root requests on Admin UI when both UI proxies are configured', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithUis = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        ADMIN_UI_URL: 'https://admin.example.com',
        LOGIN_UI_URL: 'https://example.com',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const req = new Request('https://admin.example.com/');
      const res = await app.fetch(req, envWithUis);

      expect(res.status).toBe(200);
      expect(adminUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(loginUiWorker.fetch).not.toHaveBeenCalled();

      const proxiedRequest = adminUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).pathname).toBe('/');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('admin.example.com');
    });

    it('should prefer Login UI at root when API, Admin UI, and Login UI share one host', async () => {
      const loginUiWorker = createMockFetcher('LOGIN_UI_WORKER');
      const adminUiWorker = createMockFetcher('ADMIN_UI_WORKER');
      const envWithSharedHostUis = {
        ...mockEnv,
        BASE_DOMAIN: 'example.com',
        ADMIN_UI_URL: 'https://example.com',
        LOGIN_UI_URL: 'https://example.com',
        ENABLE_LOGIN_UI_PROXY: 'true',
        AR_LOGIN_UI_URL: 'https://phase9-ar-login-ui.example.workers.dev',
        LOGIN_UI_WORKER: loginUiWorker,
        ENABLE_ADMIN_UI_PROXY: 'true',
        AR_ADMIN_UI_URL: 'https://phase9-ar-admin-ui.example.workers.dev',
        ADMIN_UI_WORKER: adminUiWorker,
      };

      const req = new Request('https://example.com/');
      const res = await app.fetch(req, envWithSharedHostUis);

      expect(res.status).toBe(200);
      expect(loginUiWorker.fetch).toHaveBeenCalledTimes(1);
      expect(adminUiWorker.fetch).not.toHaveBeenCalled();

      const proxiedRequest = loginUiWorker.fetch.mock.calls[0][0];
      expect(new URL(proxiedRequest.url).pathname).toBe('/');
      expect(proxiedRequest.headers.get('X-Authrim-Original-Host')).toBe('example.com');
    });

    it('should return API metadata at root when no UI proxy is enabled', async () => {
      const res = await app.fetch(new Request('https://api.example.com/'), mockEnv);
      const body = (await res.json()) as {
        name: string;
        endpoints: Record<string, string>;
      };

      expect(res.status).toBe(200);
      expect(body.name).toBe('Authrim OIDC Provider');
      expect(body.endpoints).toMatchObject({
        discovery: '/.well-known/openid-configuration',
        authorize: '/authorize',
        token: '/token',
        userinfo: '/userinfo',
      });
    });

    it('should convert service binding failures into router server_error responses', async () => {
      const envWithFailingToken = {
        ...mockEnv,
        OP_TOKEN: {
          fetch: vi.fn(async () => {
            throw new Error('token worker unavailable');
          }),
        },
      };

      const res = await app.fetch(
        new Request('https://example.com/token', {
          method: 'POST',
          body: 'grant_type=client_credentials',
        }),
        envWithFailingToken
      );
      const body = (await res.json()) as Record<string, string>;

      expect(res.status).toBe(500);
      expect(body.error).toBe('server_error');
      expect(body.error_description).toBe('An unexpected error occurred in the router');
    });
  });
});
