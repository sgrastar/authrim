import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../../types/env';
import {
  ADMIN_API_READ_ONLY_ALLOWED_WRITES,
  ADMIN_API_READ_ONLY_REFUSED_READS,
  ADMIN_API_READ_ONLY_SETUP_ENROLMENT_WRITES,
  isReadOnlySetupEnrolmentEnabled,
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

describe('setup enrolment on a read-only deployment', () => {
  const SETUP_ROUTES = [
    '/api/admin/setup-token/verify',
    '/api/admin/setup-token/passkey/options',
    '/api/admin/setup-token/passkey/complete',
  ];
  const ENROLMENT = {
    ADMIN_API_MODE: 'read_only',
    ADMIN_API_READ_ONLY_SETUP_ENROLMENT: 'enabled',
  } as Env;

  it('lists exactly the three setup-token enrolment requests', () => {
    expect([...ADMIN_API_READ_ONLY_SETUP_ENROLMENT_WRITES].sort()).toEqual(
      SETUP_ROUTES.map((path) => `POST ${path}`).sort()
    );
  });

  it.each([undefined, '', 'Enabled', 'ENABLED', ' enabled', 'enabled ', 'true', '1', 'on', 'yes'])(
    'is off unless the setting is exactly "enabled" (%j)',
    (value) => {
      expect(isReadOnlySetupEnrolmentEnabled({ ADMIN_API_READ_ONLY_SETUP_ENROLMENT: value })).toBe(
        false
      );
    }
  );

  it('is off when the setting is not a string', () => {
    for (const value of [true, 1, null, { toString: () => 'enabled' }]) {
      expect(
        isReadOnlySetupEnrolmentEnabled({
          ADMIN_API_READ_ONLY_SETUP_ENROLMENT: value as unknown as string,
        })
      ).toBe(false);
    }
  });

  it.each(SETUP_ROUTES)('refuses POST %s by default', async (path) => {
    const { instance, reached } = app();
    for (const env of [
      READ_ONLY,
      { ...READ_ONLY, ADMIN_API_READ_ONLY_SETUP_ENROLMENT: 'Enabled' },
      { ...READ_ONLY, ADMIN_API_READ_ONLY_SETUP_ENROLMENT: 'true' },
    ]) {
      expect((await instance.request(path, { method: 'POST' }, env)).status).toBe(403);
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it.each(SETUP_ROUTES)('takes POST %s when enabled', async (path) => {
    const { instance, reached } = app();
    expect((await instance.request(path, { method: 'POST' }, ENROLMENT)).status).toBe(200);
    expect(reached).toHaveBeenCalledWith('POST', path);
  });

  it('still refuses issuing a token and every other change when enabled', async () => {
    const { instance, reached } = app();
    for (const [method, path] of [
      ['POST', '/api/admin/setup-token/generate'],
      ['POST', '/api/admin/setup-token'],
      ['POST', '/api/admin/setup-token/passkey'],
      ['POST', '/api/admin/setup-token/passkey/register'],
      ['POST', '/api/admin/invitations/redeem'],
      ['POST', '/api/admin/users'],
      ['PUT', '/api/admin/settings'],
      ['DELETE', '/api/admin/sessions/s1'],
      ['POST', '/api/admin/auth/wallet-login/start'],
      ...SETUP_ROUTES.flatMap((path) => [
        ['PUT', path],
        ['PATCH', path],
        ['DELETE', path],
      ]),
    ]) {
      expect((await instance.request(path, { method }, ENROLMENT)).status).toBe(403);
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it('refuses near spellings of the setup routes when enabled', async () => {
    const { instance, reached } = app();
    for (const path of SETUP_ROUTES) {
      for (const near of [
        `${path}/`,
        `${path}/x`,
        `${path}%2F`,
        `${path}%2Fx`,
        `${path}%00`,
        path.toUpperCase(),
        path.replace('setup-token', 'Setup-Token'),
        `/x${path}`,
        path.replace('/api/admin/', '/api/admin//'),
      ]) {
        expect(isAllowedOnReadOnlyAdminApi('POST', near, { setupEnrolment: true })).toBe(false);
        // `/x…` is outside the mounted prefix (404); every other spelling is refused by the gate.
        expect([403, 404]).toContain(
          (await instance.request(near, { method: 'POST' }, ENROLMENT)).status
        );
      }
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it('decides on the routed path: a raw encoded spelling is not matched as a string', () => {
    // The gate compares `c.req.path`, which the router has already decoded; the raw text of an
    // encoded URL never matches by itself.
    expect(
      isAllowedOnReadOnlyAdminApi('POST', '/api/admin/setup-token/%76erify', {
        setupEnrolment: true,
      })
    ).toBe(false);
  });

  it('does not widen the standing list', () => {
    expect(ADMIN_API_READ_ONLY_ALLOWED_WRITES.size).toBe(3);
    for (const entry of ADMIN_API_READ_ONLY_SETUP_ENROLMENT_WRITES) {
      expect(ADMIN_API_READ_ONLY_ALLOWED_WRITES.has(entry)).toBe(false);
      const [method, path] = entry.split(' ');
      expect(isAllowedOnReadOnlyAdminApi(method, path)).toBe(false);
      expect(isAllowedOnReadOnlyAdminApi(method, path, { setupEnrolment: false })).toBe(false);
    }
  });

  it('applies under a mode fixed in code too, and changes nothing on a read-write deployment', async () => {
    const fixed = app({ mode: 'read_only' });
    const enabledOnly = { ADMIN_API_READ_ONLY_SETUP_ENROLMENT: 'enabled' } as Env;
    expect(
      (await fixed.instance.request(SETUP_ROUTES[0], { method: 'POST' }, enabledOnly)).status
    ).toBe(200);
    expect(
      (
        await fixed.instance.request(
          '/api/admin/setup-token/generate',
          { method: 'POST' },
          enabledOnly
        )
      ).status
    ).toBe(403);
    const open = app();
    expect(
      (
        await open.instance.request(
          '/api/admin/setup-token/generate',
          { method: 'POST' },
          enabledOnly
        )
      ).status
    ).toBe(200);
  });
});
