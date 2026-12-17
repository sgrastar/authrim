// The AWS entrypoint of an end user's sign-in routes: its allow-set at this stage (the public
// consent statement read) and its refusals before the app runs.
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import app from './index';
import {
  AWS_OIDC_END_USER_ROUTES,
  fetchAwsOidcEndUser,
  isAwsOidcEndUserRoute,
} from './aws-oidc-end-user';

const ORIGIN = 'https://id.example.test';
const context = {} as ExecutionContext;

describe('the end-user allow-set', () => {
  it('is the consent statement read and its preflight', () => {
    expect(AWS_OIDC_END_USER_ROUTES).toEqual([
      'GET /api/v1/consent-statements/:slug',
      'POST /api/v1/auth/passkey-enrolment/options',
      'POST /api/v1/auth/passkey-enrolment/verify',
      'POST /api/v1/auth/passkey-enrolment/status',
    ]);
    for (const slug of ['terms_of_service', 'privacy.v2', 'a~b-c']) {
      const path = `/api/v1/consent-statements/${slug}`;
      expect(isAwsOidcEndUserRoute('GET', path)).toBe(true);
      expect(isAwsOidcEndUserRoute('OPTIONS', path)).toBe(true);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
        expect(isAwsOidcEndUserRoute(method, path)).toBe(false);
    }
  });

  it('allows the passkey enrolment calls as POST only, and nothing else under that path', () => {
    for (const step of ['options', 'verify', 'status']) {
      const path = `/api/v1/auth/passkey-enrolment/${step}`;
      expect(isAwsOidcEndUserRoute('POST', path)).toBe(true);
      expect(isAwsOidcEndUserRoute('OPTIONS', path)).toBe(true);
      for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
        expect(isAwsOidcEndUserRoute(method, path)).toBe(false);
    }
    for (const path of [
      '/api/v1/auth/passkey-enrolment',
      '/api/v1/auth/passkey-enrolment/',
      '/api/v1/auth/passkey-enrolment/finish',
      '/api/v1/auth/passkey-enrolment/options/x',
      '/api/v1/auth/passkey-enrolment/%6Fptions',
    ])
      expect(isAwsOidcEndUserRoute('POST', path), path).toBe(false);
  });

  it('refuses other paths, other shapes and encoded or multi-segment slugs', () => {
    for (const path of [
      '/api/v1/consent-statements',
      '/api/v1/consent-statements/',
      '/api/v1/consent-statements/a/b',
      '/api/v1/consent-statements/%74erms',
      '/api/v1/consent-statements/a b',
      '/api/sessions/status',
      '/auth/login-challenge',
      '/api/v1/login/interactions/start',
      '/authorize',
    ]) {
      expect(isAwsOidcEndUserRoute('GET', path), path).toBe(false);
      expect(isAwsOidcEndUserRoute('OPTIONS', path), path).toBe(false);
    }
  });
});

describe('fetchAwsOidcEndUser', () => {
  it('answers 404 outside the set and 503 by name without the ports, without running the app', async () => {
    const spy = vi.spyOn(app, 'fetch');
    const outside = await fetchAwsOidcEndUser(
      new Request(`${ORIGIN}/api/sessions/status`),
      {} as Env,
      context
    );
    expect(outside.status).toBe(404);
    expect(await outside.json()).toEqual({ error: 'not_found' });
    const path = `${ORIGIN}/api/v1/consent-statements/terms`;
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
    spy.mockRestore();
  });

  it('hands an allowed request with the ports to the app unchanged', async () => {
    const spy = vi.spyOn(app, 'fetch').mockResolvedValue(new Response('from-app'));
    const env = { RUNTIME_DATA_PORTS: {}, AUTH_RUNTIME_PORTS: {} } as unknown as Env;
    const request = new Request(`${ORIGIN}/api/v1/consent-statements/terms`);
    expect(await (await fetchAwsOidcEndUser(request, env, context)).text()).toBe('from-app');
    expect(spy).toHaveBeenCalledWith(request, env, context);
    spy.mockRestore();
  });
});
