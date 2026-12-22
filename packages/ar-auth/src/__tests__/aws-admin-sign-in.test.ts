import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../index', () => ({ default: { fetch: vi.fn(async () => new Response('ok')) } }));
import { isAwsAdminSignInRoute, fetchAwsAdminSignIn } from '../aws-admin-sign-in';
import app from '../index';
import type { Env } from '@authrim/ar-lib-core';

const HOST = 'https://admin.example.test';
const ALLOWED: Array<[string, string]> = [
  ['POST', '/api/admin/auth/passkey/options'],
  ['POST', '/api/admin/auth/passkey/verify'],
  ['GET', '/api/admin/auth/methods'],
];

async function call(method: string, path: string) {
  const request = new Request(`${HOST}${path}`, { method });
  const env = {} as Env;
  const execution = {} as ExecutionContext;
  const response = await fetchAwsAdminSignIn(request, env, execution);
  return { request, env, execution, response };
}

describe('AWS admin sign-in entry', () => {
  beforeEach(() => vi.mocked(app.fetch).mockClear());

  it.each(ALLOWED)('delegates %s %s to the app', async (method, path) => {
    const { request, env, execution, response } = await call(method, path);
    expect(isAwsAdminSignInRoute(method, path)).toBe(true);
    expect(app.fetch).toHaveBeenCalledWith(request, env, execution);
    expect(response.status).toBe(200);
  });

  it.each(ALLOWED)('delegates OPTIONS for %s %s', async (_method, path) => {
    expect(isAwsAdminSignInRoute('OPTIONS', path)).toBe(true);
    await call('OPTIONS', path);
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['POST', '/api/admin/auth/wallet-login/start'],
    ['GET', '/api/admin/auth/wallet-login/status'],
    ['POST', '/api/admin/auth/wallet-login/complete'],
    ['POST', '/api/admin/setup-token/verify'],
    ['POST', '/api/admin/setup-token/passkey/options'],
    ['POST', '/api/admin/setup-token/passkey/complete'],
    ['POST', '/api/admin/setup-token/generate'],
    ['POST', '/api/admin/invitations/redeem'],
    ['POST', '/api/admin/invitations/passkey/options'],
    ['POST', '/api/admin/invitations/passkey/register'],
    ['POST', '/api/admin/invitations/activate'],
    ['GET', '/api/admin/auth'],
    ['POST', '/api/admin/auth/passkey'],
    ['POST', '/api/admin/auth/passkey/register'],
    ['POST', '/api/admin/auth/agent-login'],
    ['POST', '/api/admin/users'],
    ['POST', '/api/v1/auth/direct/passkey/login/start'],
    ['POST', '/api/v1/auth/direct/passkey/login/finish'],
    ['POST', '/api/v1/auth/direct/session'],
    ['POST', '/api/v1/login/interactions/start'],
    ['POST', '/api/v1/login/interactions/opaque-id/submit'],
    ['POST', '/api/v1/login/interactions/opaque-id/cancel'],
    ['GET', '/api/auth/health'],
    ['GET', '/auth/login-challenge'],
    ['GET', '/api/sessions/status'],
    ['OPTIONS', '/api/admin/auth/wallet-login/start'],
    ['OPTIONS', '/api/v1/auth/direct/passkey/login/start'],
    ['OPTIONS', '/api/admin/setup-token/verify'],
  ])('refuses %s %s', async (method, path) => {
    const { response } = await call(method, path);
    expect(isAwsAdminSignInRoute(method, path)).toBe(false);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    '/api/admin/auth/passkey/%6Fptions',
    '/api/admin/auth/passkey%2Foptions',
    '/api/admin/auth/%70asskey/verify',
    '/api/admin/auth/methods%2F',
    '/api/admin/auth/Methods',
    '/API/admin/auth/methods',
    '/api/admin/auth/passkey/Options',
    '/api/admin/auth/passkey/VERIFY',
    '//api/admin/auth/methods',
    '/api//admin/auth/methods',
    '/api/admin//auth/passkey/options',
    '/api/admin/auth/passkey//verify',
    '/api/admin/auth/methods/',
    '/api/admin/auth/passkey/options/',
    '/api/admin/auth/passkey/verify/',
    '/api/admin/auth/methods/extra',
    '/api/admin/auth/passkey/options/extra',
    '/api/admin/auth/passkey/verify/extra',
  ])('refuses the variant %s for every method', async (path) => {
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const { response } = await call(method, path);
      expect(response.status).toBe(404);
    }
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/api/admin/auth/passkey/options'],
    ['GET', '/api/admin/auth/passkey/verify'],
    ['POST', '/api/admin/auth/methods'],
    ['PUT', '/api/admin/auth/passkey/options'],
    ['DELETE', '/api/admin/auth/passkey/verify'],
    ['PATCH', '/api/admin/auth/methods'],
    ['HEAD', '/api/admin/auth/methods'],
  ])('refuses the wrong method %s %s', async (method, path) => {
    const { response } = await call(method, path);
    expect(response.status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('matches the method case-insensitively but the path exactly', () => {
    expect(isAwsAdminSignInRoute('post', '/api/admin/auth/passkey/options')).toBe(true);
    expect(isAwsAdminSignInRoute('post', '/api/admin/auth/passkey/Options')).toBe(false);
  });

  it.each([
    ['POST', '/api/admin/invitations/redeem'],
    ['POST', '/api/admin/invitations/passkey/options'],
    ['POST', '/api/admin/invitations/passkey/register'],
    ['POST', '/api/admin/invitations/activate'],
  ])('delegates %s %s only when allowInvitations is enabled', async (method, path) => {
    expect(isAwsAdminSignInRoute(method, path)).toBe(false);
    expect(isAwsAdminSignInRoute(method, path, { allowInvitations: true })).toBe(true);
    expect(isAwsAdminSignInRoute('OPTIONS', path, { allowInvitations: true })).toBe(true);
    expect(isAwsAdminSignInRoute('GET', path, { allowInvitations: true })).toBe(false);

    const request = new Request(`${HOST}${path}`, { method });
    const env = {} as Env;
    const execution = {} as ExecutionContext;
    const response = await fetchAwsAdminSignIn(request, env, execution, {
      allowInvitations: true,
    });
    expect(response.status).toBe(200);
    expect(app.fetch).toHaveBeenCalledWith(request, env, execution);
  });
});
