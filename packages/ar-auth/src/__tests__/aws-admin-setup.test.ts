import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../index', () => ({ default: { fetch: vi.fn(async () => new Response('ok')) } }));
import { fetchAwsAdminSetup, isAwsAdminSetupRoute } from '../aws-admin-setup';
import app from '../index';
import type { Env } from '@authrim/ar-lib-core';

const HOST = 'https://admin.example.test';
const ALLOWED = [
  '/api/admin/setup-token/verify',
  '/api/admin/setup-token/passkey/options',
  '/api/admin/setup-token/passkey/complete',
];

async function call(method: string, path: string) {
  const request = new Request(`${HOST}${path}`, { method });
  const env = {} as Env;
  const execution = {} as ExecutionContext;
  const response = await fetchAwsAdminSetup(request, env, execution);
  return { request, env, execution, response };
}

describe('AWS admin setup entry', () => {
  beforeEach(() => vi.mocked(app.fetch).mockClear());

  it.each(ALLOWED)('delegates POST %s to the app', async (path) => {
    const { request, env, execution, response } = await call('POST', path);
    expect(isAwsAdminSetupRoute('POST', path)).toBe(true);
    expect(isAwsAdminSetupRoute('post', path)).toBe(true);
    expect(app.fetch).toHaveBeenCalledWith(request, env, execution);
    expect(response.status).toBe(200);
  });

  it.each(ALLOWED)('delegates the preflight for %s', async (path) => {
    expect(isAwsAdminSetupRoute('OPTIONS', path)).toBe(true);
    await call('OPTIONS', path);
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['POST', '/api/admin/setup-token/generate'],
    ['OPTIONS', '/api/admin/setup-token/generate'],
    ['GET', '/api/admin/setup-token/verify'],
    ['PUT', '/api/admin/setup-token/verify'],
    ['DELETE', '/api/admin/setup-token/passkey/complete'],
    ['POST', '/api/admin/auth/passkey/options'],
    ['POST', '/api/admin/auth/passkey/verify'],
    ['GET', '/api/admin/auth/methods'],
    ['POST', '/api/admin/invitations/redeem'],
    ['POST', '/api/admin-init-setup/initialize'],
    ['POST', '/api/admin/users'],
    ['POST', '/api/admin/logout'],
  ])('refuses %s %s', async (method, path) => {
    const { response } = await call(method, path);
    expect(isAwsAdminSetupRoute(method, path)).toBe(false);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    '/api/admin/setup-token/%76erify',
    '/api/admin/setup-token%2Fverify',
    '/api/admin/setup-token/passkey/complete/',
    '/api/admin/setup-token/passkey/complete%2F',
    '/api/admin/setup-token/Verify',
    '/api/admin/Setup-Token/verify',
    '/API/admin/setup-token/verify',
    '/api/admin//setup-token/verify',
    '/api/admin/setup-token/passkey//options',
  ])('refuses the near spelling %s without decoding or folding', async (path) => {
    expect(isAwsAdminSetupRoute('POST', path)).toBe(false);
    const { response } = await call('POST', path);
    expect(response.status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });
});
