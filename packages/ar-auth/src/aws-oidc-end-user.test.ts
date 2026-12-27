// The AWS entrypoint of an end user's sign-in routes: its exact allow-set, and the refusals it
// answers before the app runs (missing ports, an undeclared surface, an authorization request
// that asks for something the declared surface does not mount).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env, OidcProtocolSurface } from '@authrim/ar-lib-core';
import app from './index';
import {
  AWS_OIDC_END_USER_ROUTES,
  fetchAwsOidcEndUser,
  isAwsOidcEndUserRoute,
  refuseUnmounted,
} from './aws-oidc-end-user';

const ORIGIN = 'https://id.example.test';
const context = {} as ExecutionContext;

const CODE_SIGN_IN: OidcProtocolSurface = {
  version: 2,
  endpoints: ['discovery', 'jwks', 'webfinger', 'authorization', 'token', 'userinfo'],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: ['client_secret_basic', 'none'],
  requestObjects: { byValue: true },
  logout: ['rp_initiated'],
  features: ['dpop', 'resource_indicators'],
};

const NO_SURFACE = Symbol('no surface');

function portsEnv(surface: unknown = CODE_SIGN_IN): Env {
  return {
    RUNTIME_DATA_PORTS: {},
    AUTH_RUNTIME_PORTS: {},
    KEY_RUNTIME_PORTS: {},
    ...(surface === NO_SURFACE ? {} : { OIDC_PROTOCOL_SURFACE: surface }),
  } as unknown as Env;
}

/** An unsigned compact JWS whose payload is `claims` (the entrypoint never verifies it). */
function requestObject(claims: Record<string, unknown>): string {
  const part = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
  return `${part({ alg: 'RS256' })}.${part(claims)}.c2ln`;
}

const EXPECTED_ROUTES = [
  'GET /api/v1/consent-statements/:slug',
  'GET /api/v1/registration-fields',
  'GET /api/v1/invitations/validate',
  'POST /api/v1/invitations/email-verification/send',
  'POST /api/v1/invitations/email-verification/verify',
  'POST /api/v1/auth/passkey-enrolment/options',
  'POST /api/v1/auth/passkey-enrolment/verify',
  'POST /api/v1/auth/passkey-enrolment/status',
  'GET /authorize',
  'POST /authorize',
  'GET /auth/login-challenge',
  'GET /api/sessions/status',
  'POST /api/v1/login/interactions/start',
  'POST /api/v1/login/interactions/:interaction_id/submit',
  'POST /api/v1/login/interactions/:interaction_id/back',
  'POST /api/v1/login/interactions/:interaction_id/cancel',
  'POST /api/v1/login/interactions/:interaction_id/authenticate',
  'POST /api/v1/login/interactions/:interaction_id/email-verification/send',
  'POST /api/v1/login/interactions/:interaction_id/email-verification/verify',
  'POST /api/v1/auth/direct/passkey/login/start',
  'POST /api/v1/auth/direct/passkey/login/finish',
  'POST /api/v1/auth/direct/passkey/signup/start',
  'POST /api/v1/auth/direct/passkey/signup/finish',
  'POST /api/v1/auth/direct/email-code/send',
  'POST /api/v1/auth/direct/email-code/verify',
  'POST /api/v1/auth/account-provisioning/status',
  'POST /api/v1/auth/direct/session',
  'GET /auth/consent',
  'POST /auth/consent',
  'GET /logout',
  'POST /logout',
  'POST /api/v1/auth/direct/logout',
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the end-user allow-set', () => {
  it('is exactly the sign-in and logout routes, the statement read, and the invitation and enrolment calls', () => {
    expect(AWS_OIDC_END_USER_ROUTES).toEqual(EXPECTED_ROUTES);
  });

  it('allows each route with its own method and a preflight, and refuses every other method', () => {
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
    for (const route of EXPECTED_ROUTES) {
      const [method, pattern] = route.split(' ');
      const path = pattern.replace(/:[a-z_]+/gu, 'abc-123_x.y~z');
      expect(isAwsOidcEndUserRoute(method, path), route).toBe(true);
      expect(isAwsOidcEndUserRoute('OPTIONS', path), route).toBe(true);
      const allowed = EXPECTED_ROUTES.filter((other) => other.endsWith(` ${pattern}`)).map(
        (other) => other.split(' ')[0]
      );
      for (const other of methods.filter((verb) => !allowed.includes(verb)))
        expect(isAwsOidcEndUserRoute(other, path), `${other} ${path}`).toBe(false);
    }
  });

  it('refuses trailing slashes, encoded, empty and multi-segment parameters, and neighbours', () => {
    for (const [method, path] of [
      ['GET', '/authorize/'],
      ['GET', '/authorize/x'],
      ['GET', '/%61uthorize'],
      ['GET', '/auth/consent/'],
      ['POST', '/auth/consent/x'],
      ['GET', '/auth/login-challenge/'],
      ['GET', '/api/sessions/status/'],
      ['GET', '/api/sessions'],
      ['DELETE', '/api/sessions/status'],
      ['POST', '/api/v1/login/interactions/start/'],
      ['POST', '/api/v1/login/interactions//submit'],
      ['POST', '/api/v1/login/interactions/a/b/submit'],
      ['POST', '/api/v1/login/interactions/%61bc/submit'],
      ['POST', '/api/v1/login/interactions/abc/submit/'],
      ['POST', '/api/v1/login/interactions/abc/restart'],
      ['GET', '/api/v1/login/interactions/abc'],
      ['POST', '/api/v1/auth/direct/passkey/login/start/'],
      ['POST', '/api/v1/auth/direct/passkey/register/start'],
      ['POST', '/api/v1/auth/direct/email-code/send/'],
      ['POST', '/api/v1/auth/direct/token'],
      ['POST', '/api/v1/auth/direct/logout/'],
      ['GET', '/api/v1/auth/direct/logout'],
      ['POST', '/api/v1/auth/direct/session/'],
      ['POST', '/api/v1/auth/passkey-enrolment/%6Fptions'],
      ['GET', '/api/v1/invitations'],
      ['GET', '/api/v1/invitations/validate/'],
      ['GET', '/api/v1/invitations/%76alidate'],
      ['POST', '/api/v1/invitations/validate'],
      ['GET', '/api/v1/invitations/email-verification/send'],
      ['GET', '/api/v1/consent-statements/%74erms'],
      ['GET', '/api/v1/consent-statements/a/b'],
      ['GET', '/api/v1/consent-statements/'],
      ['POST', '/token'],
      ['GET', '/userinfo'],
      ['GET', '/logout/'],
      ['POST', '/logout/backchannel'],
      ['GET', '/session/check'],
      ['GET', '/logged-out'],
      ['GET', '/logout-error'],
      ['POST', '/par'],
    ]) {
      expect(isAwsOidcEndUserRoute(method, path), `${method} ${path}`).toBe(false);
      // A preflight of a mounted path is answered whatever method the neighbour named.
      if (
        ![
          '/api/sessions/status',
          '/api/v1/auth/direct/logout',
          '/api/v1/invitations/validate',
          '/api/v1/invitations/email-verification/send',
        ].includes(path)
      )
        expect(isAwsOidcEndUserRoute('OPTIONS', path), `OPTIONS ${path}`).toBe(false);
    }
  });
});

describe('refuseUnmounted', () => {
  const refusal = (entries: Record<string, string>, surface = CODE_SIGN_IN) =>
    refuseUnmounted(surface, new URLSearchParams(entries));

  it('admits a plain code request, and the mounted DPoP and resource parameters', () => {
    expect(refusal({ response_type: 'code', response_mode: 'form_post' })).toBeNull();
    expect(refusal({ response_type: 'code', dpop_jkt: 'x', resource: 'https://api' })).toBeNull();
    expect(refusal({ request: requestObject({ response_type: 'code' }) })).toBeNull();
    expect(
      refusal(
        { response_type: 'code', prompt: 'create' },
        { ...CODE_SIGN_IN, features: [...CODE_SIGN_IN.features, 'prompt_create'] }
      )
    ).toBeNull();
  });

  it.each([
    [
      { request_uri: 'urn:ietf:params:oauth:request_uri:abc' },
      'invalid_request_uri',
      'par_unavailable',
    ],
    [
      { request_uri: 'https://rp.example.test/r' },
      'invalid_request_uri',
      'request_uri_unavailable',
    ],
    [{ request: 'a.b.c.d.e' }, 'invalid_request_object', 'request_object_encryption_unavailable'],
    [{ response_type: 'code id_token' }, 'unsupported_response_type', 'response_type_unavailable'],
    [{ response_type: 'token' }, 'unsupported_response_type', 'response_type_unavailable'],
    [{ response_mode: 'fragment' }, 'invalid_request', 'response_mode_unavailable'],
    [{ response_mode: 'query.jwt' }, 'invalid_request', 'response_mode_unavailable'],
    [{ prompt: 'login create' }, 'invalid_request', 'prompt_create_unavailable'],
    [{ claims: '{"id_token":{}}' }, 'invalid_request', 'claims_parameter_unavailable'],
    [{ authorization_details: '[]' }, 'invalid_authorization_details', 'rar_unavailable'],
  ])('refuses %j with %s (%s)', (params, error, code) => {
    expect(refusal(params as Record<string, string>)).toEqual({ status: 400, error, code });
  });

  it('refuses what a request object asks for inside it, signed or not', () => {
    for (const [claims, code] of [
      [{ response_type: 'code id_token' }, 'response_type_unavailable'],
      [{ response_mode: 'fragment' }, 'response_mode_unavailable'],
      [{ prompt: 'create' }, 'prompt_create_unavailable'],
      [{ claims: { userinfo: { email: null } } }, 'claims_parameter_unavailable'],
      [{ authorization_details: [{ type: 'x' }] }, 'rar_unavailable'],
      [{ request_uri: 'https://rp.example.test/r' }, 'request_uri_unavailable'],
    ] as const) {
      expect(refusal({ request: requestObject(claims) })?.code, JSON.stringify(claims)).toBe(code);
    }
  });

  it('refuses a request object by value where the surface does not take one', () => {
    expect(
      refusal(
        { request: requestObject({}) },
        { ...CODE_SIGN_IN, requestObjects: { byValue: false } }
      )
    ).toEqual({ status: 400, error: 'request_not_supported', code: 'request_object_unavailable' });
  });

  it('refuses the DPoP and resource parameters where those features are unmounted', () => {
    const bare = { ...CODE_SIGN_IN, features: [] };
    expect(refusal({ dpop_jkt: 'x' }, bare)?.code).toBe('dpop_unavailable');
    expect(refusal({ resource: 'https://api' }, bare)).toEqual({
      status: 400,
      error: 'invalid_target',
      code: 'resource_indicators_unavailable',
    });
    // `audience` names the same target, so it is not a way around the refusal.
    expect(refusal({ audience: 'https://api' }, bare)).toEqual({
      status: 400,
      error: 'invalid_target',
      code: 'resource_indicators_unavailable',
    });
  });

  it('admits PAR and https request_uri only where they are mounted', () => {
    const wide = { ...CODE_SIGN_IN, features: ['par', 'request_uri_https'] } as OidcProtocolSurface;
    expect(refusal({ request_uri: 'urn:ietf:params:oauth:request_uri:abc' }, wide)).toBeNull();
    expect(refusal({ request_uri: 'https://rp.example.test/r' }, wide)).toBeNull();
  });
});

describe('fetchAwsOidcEndUser', () => {
  it('answers 404 outside the set and 503 by name without the ports, without running the app', async () => {
    const spy = vi.spyOn(app, 'fetch');
    const outside = await fetchAwsOidcEndUser(
      new Request(`${ORIGIN}/logout/backchannel`, { method: 'POST' }),
      {} as Env,
      context
    );
    expect(outside.status).toBe(404);
    expect(await outside.json()).toEqual({ error: 'not_found' });
    const path = `${ORIGIN}/api/sessions/status`;
    const missingData = await fetchAwsOidcEndUser(new Request(path), {} as Env, context);
    expect(missingData.status).toBe(503);
    expect(missingData.headers.get('cache-control')).toBe('no-store');
    expect(await missingData.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'runtime_data_ports_unavailable',
    });
    const missingAuth = await fetchAwsOidcEndUser(
      new Request(path),
      { RUNTIME_DATA_PORTS: {} } as unknown as Env,
      context
    );
    expect(await missingAuth.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'auth_runtime_ports_unavailable',
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses /authorize without key ports or a well-formed surface, and where it is unmounted', async () => {
    const spy = vi.spyOn(app, 'fetch');
    const url = `${ORIGIN}/authorize?response_type=code`;
    const noKeys = { RUNTIME_DATA_PORTS: {}, AUTH_RUNTIME_PORTS: {} } as unknown as Env;
    expect(await (await fetchAwsOidcEndUser(new Request(url), noKeys, context)).json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'key_runtime_ports_unavailable',
    });
    for (const surface of [NO_SURFACE, { version: 1 }, 'x']) {
      const response = await fetchAwsOidcEndUser(new Request(url), portsEnv(surface), context);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'oidc_protocol_surface_unavailable',
      });
    }
    const metadataOnly = { ...CODE_SIGN_IN, endpoints: ['discovery', 'jwks'] };
    const unmounted = await fetchAwsOidcEndUser(new Request(url), portsEnv(metadataOnly), context);
    expect(unmounted.status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses an unmounted query or form before the app, with no-store', async () => {
    const spy = vi.spyOn(app, 'fetch');
    const query = await fetchAwsOidcEndUser(
      new Request(
        `${ORIGIN}/authorize?response_type=code&request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3Ax`
      ),
      portsEnv(),
      context
    );
    expect(query.status).toBe(400);
    expect(query.headers.get('cache-control')).toBe('no-store');
    expect(await query.json()).toEqual({
      error: 'invalid_request_uri',
      error_description: 'par_unavailable',
    });
    const form = await fetchAwsOidcEndUser(
      new Request(`${ORIGIN}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ response_type: 'code', claims: '{}' }).toString(),
      }),
      portsEnv(),
      context
    );
    expect(await form.json()).toEqual({
      error: 'invalid_request',
      error_description: 'claims_parameter_unavailable',
    });
    const oversized = await fetchAwsOidcEndUser(
      new Request(`${ORIGIN}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `state=${'a'.repeat(70 * 1024)}`,
      }),
      portsEnv(),
      context
    );
    expect(oversized.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('hands an admitted /authorize form to the app with its body unread', async () => {
    const seen: string[] = [];
    vi.spyOn(app, 'fetch').mockImplementation(async (request: Request) => {
      seen.push(await request.text());
      return new Response('from-app');
    });
    const body = new URLSearchParams({ response_type: 'code', client_id: 'rp' }).toString();
    const response = await fetchAwsOidcEndUser(
      new Request(`${ORIGIN}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      }),
      portsEnv(),
      context
    );
    expect(await response.text()).toBe('from-app');
    expect(seen).toEqual([body]);
  });

  it('refuses /logout without key ports, a surface mounting it, or the session-client store', async () => {
    const spy = vi.spyOn(app, 'fetch');
    const url = `${ORIGIN}/logout`;
    const noKeys = { RUNTIME_DATA_PORTS: {}, AUTH_RUNTIME_PORTS: {} } as unknown as Env;
    expect(await (await fetchAwsOidcEndUser(new Request(url), noKeys, context)).json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'key_runtime_ports_unavailable',
    });
    const malformed = await fetchAwsOidcEndUser(
      new Request(url),
      portsEnv({ version: 1 }),
      context
    );
    expect(await malformed.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'oidc_protocol_surface_unavailable',
    });
    // CODE_SIGN_IN here lists no end_session endpoint: logout is not mounted.
    const unmounted = await fetchAwsOidcEndUser(
      new Request(url, { method: 'POST' }),
      portsEnv(),
      context
    );
    expect(unmounted.status).toBe(404);
    const mounted = { ...CODE_SIGN_IN, endpoints: [...CODE_SIGN_IN.endpoints, 'end_session'] };
    const noStore = await fetchAwsOidcEndUser(new Request(url), portsEnv(mounted), context);
    expect(noStore.status).toBe(503);
    expect(await noStore.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'session_client_store_unavailable',
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('hands /logout to the app where it is mounted with its stores', async () => {
    const spy = vi.spyOn(app, 'fetch').mockImplementation(async () => new Response('from-app'));
    const mounted = { ...CODE_SIGN_IN, endpoints: [...CODE_SIGN_IN.endpoints, 'end_session'] };
    const env = {
      ...portsEnv(mounted),
      AUTH_RUNTIME_PORTS: { sessionClients: {} },
    } as unknown as Env;
    for (const method of ['GET', 'POST']) {
      const request = new Request(`${ORIGIN}/logout`, { method });
      expect(await (await fetchAwsOidcEndUser(request, env, context)).text()).toBe('from-app');
      expect(spy).toHaveBeenLastCalledWith(request, env, context);
    }
    // The Direct Auth logout needs no key ports or surface of its own.
    const bare = { RUNTIME_DATA_PORTS: {}, AUTH_RUNTIME_PORTS: {} } as unknown as Env;
    const direct = new Request(`${ORIGIN}/api/v1/auth/direct/logout`, { method: 'POST' });
    expect(await (await fetchAwsOidcEndUser(direct, bare, context)).text()).toBe('from-app');
  });

  it('hands an allowed non-authorize request with the ports to the app unchanged', async () => {
    const spy = vi.spyOn(app, 'fetch').mockResolvedValue(new Response('from-app'));
    const env = { RUNTIME_DATA_PORTS: {}, AUTH_RUNTIME_PORTS: {} } as unknown as Env;
    const request = new Request(`${ORIGIN}/api/v1/consent-statements/terms`);
    expect(await (await fetchAwsOidcEndUser(request, env, context)).text()).toBe('from-app');
    expect(spy).toHaveBeenCalledWith(request, env, context);
    // A preflight of /authorize needs neither key ports nor a surface.
    const preflight = new Request(`${ORIGIN}/authorize`, { method: 'OPTIONS' });
    await fetchAwsOidcEndUser(preflight, env, context);
    expect(spy).toHaveBeenLastCalledWith(preflight, env, context);
  });
});
