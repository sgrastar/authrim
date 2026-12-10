import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../../types/env';
import {
  ADMIN_API_READ_ONLY_ALLOWED_WRITES,
  ADMIN_API_READ_ONLY_REFUSED_READS,
  adminApiReadOnlyMiddleware,
  isAllowedOnReadOnlyAdminApi,
  resolveAdminApiMode,
  type AdminApiMode,
} from '../admin-api-read-only';

function app(options: { mode?: AdminApiMode } = {}) {
  const instance = new Hono<{ Bindings: Env }>();
  const reached = vi.fn();
  instance.use('/api/admin/*', adminApiReadOnlyMiddleware(options));
  instance.all('/api/admin/*', (c) => {
    reached(c.req.method, c.req.path);
    return c.json({ ok: true });
  });
  return { instance, reached };
}

const READ_ONLY = { ADMIN_API_MODE: 'read_only' } as Env;

describe('resolveAdminApiMode', () => {
  it.each([undefined, '', '  ', 'read_write', ' read_write '])(
    'allows changes when the setting is %j',
    (value) => {
      expect(resolveAdminApiMode({ ADMIN_API_MODE: value })).toBe('read_write');
    }
  );

  it.each(['read_only', 'readonly', 'READ_WRITE', 'read-write', 'true', 'false', 'off', '0'])(
    'is read-only when the setting is %j',
    (value) => {
      expect(resolveAdminApiMode({ ADMIN_API_MODE: value })).toBe('read_only');
    }
  );

  it('is read-only when the setting is not a string', () => {
    expect(resolveAdminApiMode({ ADMIN_API_MODE: false as unknown as string })).toBe('read_only');
    expect(resolveAdminApiMode({ ADMIN_API_MODE: null as unknown as string })).toBe('read_write');
  });
});

describe('isAllowedOnReadOnlyAdminApi', () => {
  it.each(['GET', 'HEAD', 'OPTIONS', 'get'])('lets %s through on any path', (method) => {
    expect(isAllowedOnReadOnlyAdminApi(method, '/api/admin/users/u1')).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE', 'CONNECT', 'PROPFIND', ''])(
    'refuses %j on an ordinary path',
    (method) => {
      expect(isAllowedOnReadOnlyAdminApi(method, '/api/admin/users')).toBe(false);
    }
  );

  it('takes each listed sign-in and sign-out request, and nothing near it', () => {
    for (const entry of ADMIN_API_READ_ONLY_ALLOWED_WRITES) {
      const [method, path] = entry.split(' ');
      expect(isAllowedOnReadOnlyAdminApi(method, path)).toBe(true);
      expect(isAllowedOnReadOnlyAdminApi(method.toLowerCase(), path)).toBe(true);
      for (const other of ['PUT', 'PATCH', 'DELETE']) {
        expect(isAllowedOnReadOnlyAdminApi(other, path)).toBe(false);
      }
      for (const near of [`${path}/`, `${path}/x`, `${path}%2F`, path.toUpperCase(), `/x${path}`]) {
        expect(isAllowedOnReadOnlyAdminApi(method, near)).toBe(false);
      }
    }
  });

  it('lists exact paths only: no parameter, wildcard or percent sign', () => {
    expect(ADMIN_API_READ_ONLY_ALLOWED_WRITES.size).toBe(3);
    for (const entry of ADMIN_API_READ_ONLY_ALLOWED_WRITES) {
      expect(entry).toMatch(/^POST \/api\/admin\/[a-z/-]+$/u);
    }
  });

  it('does not take a read-shaped POST, a session revocation or the setup routes', () => {
    for (const [method, path] of [
      ['POST', '/api/admin/identity-mapping/preview-effective'],
      ['POST', '/api/admin/policies/simulate'],
      ['DELETE', '/api/admin/sessions/s1'],
      ['POST', '/api/admin/auth/wallet-login/start'],
      ['POST', '/api/admin/auth/wallet-login/complete'],
      ['POST', '/api/admin/setup-token/verify'],
      ['POST', '/api/admin/invitations/redeem'],
      ['POST', '/api/admin-init-setup/initialize'],
      ['POST', '/api/rebac/write'],
    ]) {
      expect(isAllowedOnReadOnlyAdminApi(method, path)).toBe(false);
    }
  });
});

describe('reads that write', () => {
  const concrete = (route: string) => route.replace(/:[A-Za-z]+/gu, 'x1');

  it.each(ADMIN_API_READ_ONLY_REFUSED_READS.map(({ route }) => route))(
    'refuses GET and HEAD %s, and still answers OPTIONS',
    (route) => {
      const path = concrete(route);
      expect(isAllowedOnReadOnlyAdminApi('GET', path)).toBe(false);
      expect(isAllowedOnReadOnlyAdminApi('HEAD', path)).toBe(false);
      expect(isAllowedOnReadOnlyAdminApi('OPTIONS', path)).toBe(true);
    }
  );

  it('matches whole routes only', () => {
    for (const path of [
      '/api/admin/screens/s1/responses',
      '/api/admin/screens/',
      '/api/admin/tenant-policy/presets',
      '/api/admin/settings/meta',
      '/api/admin/tenants/t1/settings',
      // The settings views read without writing on a read-only deployment.
      '/api/admin/tenants/t1/settings/oauth',
      '/api/admin/clients/c1/settings',
      '/api/admin/clients/c1/settings/client',
      '/api/admin/platform/settings/oauth',
      '/api/admin/tenants/t1/directory-auth/compliance/evidence-exports',
      '/api/admin/me/keyring',
      '/api/admin/pluginsx',
      '/x/api/admin/plugins',
    ]) {
      expect(isAllowedOnReadOnlyAdminApi('GET', path), path).toBe(true);
    }
  });

  it('every entry is a plain route under /api/admin with a reason', () => {
    expect(ADMIN_API_READ_ONLY_REFUSED_READS).toHaveLength(16);
    for (const { route, why } of ADMIN_API_READ_ONLY_REFUSED_READS) {
      expect(route).toMatch(/^\/api\/admin(\/(:[A-Za-z]+|[a-z-]+))+$/u);
      expect(why.length).toBeGreaterThan(5);
    }
  });

  it('the middleware refuses one on a read-only deployment only', async () => {
    const { instance, reached } = app();
    const path = '/api/admin/screens';
    expect((await instance.request(path, {}, READ_ONLY)).status).toBe(403);
    expect(reached).not.toHaveBeenCalled();
    expect((await instance.request(path, {}, {})).status).toBe(200);
  });
});

describe('adminApiReadOnlyMiddleware', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'passes %s through on an ordinary deployment',
    async (method) => {
      const { instance, reached } = app();
      for (const env of [{}, { ADMIN_API_MODE: '' }, { ADMIN_API_MODE: 'read_write' }]) {
        const response = await instance.request('/api/admin/settings', { method }, env);
        expect(response.status).toBe(200);
      }
      expect(reached).toHaveBeenCalledTimes(3);
    }
  );

  it('passes through when the request carries no environment at all', async () => {
    const { instance, reached } = app();
    expect((await instance.request('/api/admin/settings', { method: 'PUT' })).status).toBe(200);
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'refuses %s on a read-only deployment without reaching the handler',
    async (method) => {
      const { instance, reached } = app();
      const response = await instance.request('/api/admin/settings', { method }, READ_ONLY);
      expect(response.status).toBe(403);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Retry-After')).toBeNull();
      expect(await response.json()).toEqual({
        error: 'ADMIN_API_READ_ONLY',
        message:
          'This deployment serves the Admin API read-only and this request changes data. Use the primary deployment.',
      });
      expect(reached).not.toHaveBeenCalled();
    }
  );

  it('refuses on a mistyped setting', async () => {
    const { instance, reached } = app();
    const env = { ADMIN_API_MODE: 'readwrite' } as Env;
    expect((await instance.request('/api/admin/settings', { method: 'PUT' }, env)).status).toBe(
      403
    );
    expect(reached).not.toHaveBeenCalled();
  });

  it('answers reads on a read-only deployment', async () => {
    const { instance, reached } = app();
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const response = await instance.request('/api/admin/settings', { method }, READ_ONLY);
      expect(response.status).toBe(200);
    }
    expect(reached).toHaveBeenCalledTimes(3);
  });

  it('lets an administrator sign in and out on a read-only deployment', async () => {
    const { instance, reached } = app();
    for (const entry of ADMIN_API_READ_ONLY_ALLOWED_WRITES) {
      const [method, path] = entry.split(' ');
      expect((await instance.request(path, { method }, READ_ONLY)).status).toBe(200);
    }
    expect(reached).toHaveBeenCalledTimes(ADMIN_API_READ_ONLY_ALLOWED_WRITES.size);
  });

  it('judges the path the router routes: an encoded spelling is the same route', async () => {
    const { instance, reached } = app();
    const response = await instance.request('/api/admin/logou%74', { method: 'POST' }, READ_ONLY);
    expect(response.status).toBe(200);
    // The handler ran for the very path the gate allowed, not for some other route.
    expect(reached).toHaveBeenCalledWith('POST', '/api/admin/logout');
  });

  it('refuses an encoded path that is not an allowed one once decoded', async () => {
    const { instance, reached } = app();
    for (const path of ['/api/admin/logout%2Fx', '/api/admin/logout%00', '/api/admin/%6Cogout/x']) {
      expect((await instance.request(path, { method: 'POST' }, READ_ONLY)).status).toBe(403);
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it('a mode fixed in code wins over the environment, both ways', async () => {
    const fixedReadOnly = app({ mode: 'read_only' });
    const open = { ADMIN_API_MODE: 'read_write' } as Env;
    expect(
      (await fixedReadOnly.instance.request('/api/admin/settings', { method: 'PUT' }, open)).status
    ).toBe(403);
    expect(fixedReadOnly.reached).not.toHaveBeenCalled();

    const fixedOpen = app({ mode: 'read_write' });
    expect(
      (await fixedOpen.instance.request('/api/admin/settings', { method: 'PUT' }, READ_ONLY)).status
    ).toBe(200);
  });
});
