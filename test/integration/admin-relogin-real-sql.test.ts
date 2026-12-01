import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  AdminPasskeyRepository,
  AdminUserRepository,
  adminAuthMiddleware,
  type Env,
} from '@authrim/ar-lib-core';
import { adminSetupApiApp } from '../../packages/ar-auth/src/admin-setup-api';
import {
  adminLogoutHandler,
  adminSessionStatusHandler,
} from '../../packages/ar-management/src/admin-session';
import { adapterOver, migrate } from '../../packages/ar-auth/src/__tests__/helpers/real-sql';
import { adminPasskeyAssertion } from '../../packages/ar-auth/src/__tests__/helpers/admin-passkey-assertion';

// Only background delivery is replaced. WebAuthn verification, repositories, SQL,
// session middleware and the Management session/logout handlers are production code.
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  scheduleAdminAuthenticationAudit: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
}));

const origin = 'https://admin.example.com';
const databases: Array<{ close(): void }> = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

describe('Admin logout and re-login across Auth and Management with real SQL', () => {
  it.each(['default', 'demo-account'])(
    're-establishes the %s administrator session',
    async (homeTenant) => {
      const db = migrate('admin');
      databases.push(db as unknown as { close(): void });
      const adapter = adapterOver(db);
      await new AdminUserRepository(adapter).createAdminUser({
        id: 'test-admin',
        tenant_id: homeTenant,
        email: 'admin@example.com',
      });
      await adapter.execute(
        `INSERT INTO admin_role_assignments
       (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES (?, ?, ?, ?, 'tenant', ?, ?)`,
        ['grant', homeTenant, 'test-admin', 'role_ar_tenant_admin', homeTenant, Date.now()]
      );

      const values = new Map<string, string>();
      const kv = {
        async get(key: string, options?: string | { type?: string }) {
          const value = values.get(key) ?? null;
          const type = typeof options === 'string' ? options : options?.type;
          return value && type === 'json' ? (JSON.parse(value) as unknown) : value;
        },
        async put(key: string, value: string) {
          values.set(key, value);
        },
        async delete(key: string) {
          values.delete(key);
        },
      };
      const env = {
        DB_ADMIN: adapter,
        AUTHRIM_CONFIG: kv,
        SETTINGS: kv,
        DEFAULT_TENANT_ID: 'default',
        BASE_DOMAIN: 'example.com',
        ADMIN_UI_URL: origin,
        ALLOWED_ORIGINS: origin,
      } as unknown as Env;
      const app = new Hono<{ Bindings: Env }>();
      app.route('/', adminSetupApiApp);
      app.use('/api/admin/me/session', adminAuthMiddleware());
      app.get('/api/admin/me/session', adminSessionStatusHandler);
      app.use('/api/admin/logout', adminAuthMiddleware());
      app.post('/api/admin/logout', adminLogoutHandler);
      app.get('/api/admin/clients', adminAuthMiddleware(), (c) => c.json({ authorized: true }));

      const first = await adminPasskeyAssertion();
      await new AdminPasskeyRepository(adapter).createPasskey({
        admin_user_id: 'test-admin',
        credential_id: first.response.id,
        public_key: btoa(String.fromCharCode(...first.credential.publicKey)),
        counter: 0,
      });
      // Re-use the same passkey, including its real signature counter, after logout.
      for (let i = 0; i < 2; i++) {
        const optionsResponse = await app.request(
          '/api/admin/auth/passkey/options',
          {
            method: 'POST',
            headers: { origin },
          },
          env
        );
        expect(optionsResponse.status).toBe(200);
        const { options, challengeId } = await optionsResponse.json<{
          options: { challenge: string; rpId: string };
          challengeId: string;
        }>();
        expect(options.rpId).toBe('admin.example.com');
        const assertion = await adminPasskeyAssertion(i + 1, first.keys, options.challenge);
        const login = await app.request(
          '/api/admin/auth/passkey/verify',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin, 'x-tenant-id': 'other-account' },
            body: JSON.stringify({ challengeId, credential: assertion.response }),
          },
          env
        );
        expect(login.status).toBe(200);
        expect(await login.json()).toMatchObject({ verified: true });
        const setCookie = login.headers.get('set-cookie');
        if (!setCookie) throw new Error('Expected the Admin session cookie');
        const cookie = setCookie.split(';')[0];
        expect(cookie).toMatch(/^authrim_admin_session=.+/);
        const status = await app.request('/api/admin/me/session', { headers: { cookie } }, env);
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({
          active: true,
          tenant_id: homeTenant,
          user_id: 'test-admin',
          roles: ['ar_tenant_admin'],
          admin_scope: 'tenant',
          is_platform_admin: false,
        });

        const foreign = await app.request(
          '/api/admin/clients',
          {
            headers: { cookie, host: 'other-account.example.com' },
          },
          env
        );
        expect(foreign.status).toBe(401);

        // Logout uses the session's home tenant even with a stale browser tenant selection.
        const logout = await app.request(
          '/api/admin/logout',
          {
            method: 'POST',
            headers: { cookie, origin, 'x-tenant-id': 'other-account' },
          },
          env
        );
        expect(logout.status).toBe(200);
        expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
        expect(
          (await app.request('/api/admin/me/session', { headers: { cookie } }, env)).status
        ).toBe(401);
        expect(
          await adapter.queryOne('SELECT id FROM admin_sessions WHERE id = ?', [
            cookie.split('=')[1],
          ])
        ).toBeNull();

        const replay = await app.request(
          '/api/admin/auth/passkey/verify',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: JSON.stringify({ challengeId, credential: assertion.response }),
          },
          env
        );
        expect(replay.status).toBe(400);
        expect(replay.headers.get('set-cookie')).toBeNull();
      }
    }
  );
});
