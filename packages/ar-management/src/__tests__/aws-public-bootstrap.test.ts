// The AWS entrypoint of the login UI's public reads: its allow-set, its refusals before the app,
// and its public type declarations matching the implementation.
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import * as implementation from '../aws-public-bootstrap';
import type * as PublicTypes from '../aws-public-bootstrap.public';
import {
  AWS_PUBLIC_BOOTSTRAP_ROUTES,
  fetchAwsPublicBootstrap,
  isAwsPublicBootstrapRoute,
} from '../aws-public-bootstrap';
import { app } from '../index';

// Fails to compile when the implementation stops matching its public declarations.
const declared: typeof PublicTypes = implementation;
void declared;

const ORIGIN = 'https://id.example.test';
const context = {} as ExecutionContext;

describe('the public bootstrap allow-set', () => {
  it('is the three GET reads, and their preflight', () => {
    expect(AWS_PUBLIC_BOOTSTRAP_ROUTES).toEqual([
      'GET /api/auth/authentication-methods',
      'GET /api/auth/tenant-status',
      'GET /api/auth/discovery',
    ]);
    for (const route of AWS_PUBLIC_BOOTSTRAP_ROUTES) {
      const path = route.slice('GET '.length);
      expect(isAwsPublicBootstrapRoute('GET', path)).toBe(true);
      expect(isAwsPublicBootstrapRoute('get', path)).toBe(true);
      expect(isAwsPublicBootstrapRoute('OPTIONS', path)).toBe(true);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
        expect(isAwsPublicBootstrapRoute(method, path)).toBe(false);
    }
  });

  it('refuses the discovery sub-routes and every variant of an allowed path', () => {
    for (const path of [
      '/api/auth/discovery/',
      '/api/auth/discovery/grant',
      '/api/auth/discovery/grant/verify',
      '/api/auth/discovery/email/start',
      '/api/auth/discovery/email/verify',
      '/api/auth/Discovery',
      '/api/auth//discovery',
      '/api/auth/%64iscovery',
      '/api/auth/tenant-status/x',
      '/api/auth/authentication-methods/',
      '/api/sessions/status',
      '/api/admin/users',
    ])
      expect(isAwsPublicBootstrapRoute('GET', path), path).toBe(false);
  });
});

describe('fetchAwsPublicBootstrap', () => {
  it('answers 404 outside the set without running the app', async () => {
    const spy = vi.spyOn(app, 'fetch');
    for (const [method, path] of [
      ['POST', '/api/auth/discovery'],
      ['GET', '/api/auth/discovery/grant'],
      ['GET', '/api/admin/users'],
    ]) {
      const response = await fetchAwsPublicBootstrap(
        new Request(`${ORIGIN}${path}`, { method }),
        {} as Env,
        context
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('answers 503 by name without the runtime ports, without running the app', async () => {
    const spy = vi.spyOn(app, 'fetch');
    const request = () => new Request(`${ORIGIN}/api/auth/discovery`);
    const missingData = await fetchAwsPublicBootstrap(request(), {} as Env, context);
    expect(missingData.status).toBe(503);
    expect(missingData.headers.get('cache-control')).toBe('no-store');
    expect(await missingData.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'runtime_data_ports_unavailable',
    });
    const missingAuth = await fetchAwsPublicBootstrap(
      request(),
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
    const request = new Request(`${ORIGIN}/api/auth/tenant-status`);
    const response = await fetchAwsPublicBootstrap(request, env, context);
    expect(await response.text()).toBe('from-app');
    expect(spy).toHaveBeenCalledWith(request, env, context);
    spy.mockRestore();
  });
});
