import { beforeEach, describe, expect, it, vi } from 'vitest';

const vanity = vi.hoisted(() => ({ primary: vi.fn() }));
vi.mock('../../services/tenant-vanity-domain-resolver', () => ({
  getPrimaryTenantVanityDomain: vanity.primary,
  buildCanonicalTenantIssuerUrl: async (_env: unknown, tenantId: string, fallback: string) => {
    const primary = (await vanity.primary(_env, tenantId)) as { hostname: string } | null;
    return primary ? `https://${primary.hostname}` : fallback;
  },
}));
import type { Env } from '../../types/env';
import { resolveTenantLoginOrigin, resolveTenantLoginUrl } from '../tenant-login-origin';

function kv(values: Record<string, unknown>): KVNamespace {
  return {
    get: async (key: string) => {
      const value = values[key];
      return value === undefined ? null : JSON.stringify(value);
    },
  } as unknown as KVNamespace;
}

const asEnv = (env: Record<string, unknown>) => env as unknown as Env;

describe("a tenant's login origin", () => {
  beforeEach(() => {
    vanity.primary.mockReset().mockResolvedValue(null);
  });

  it('takes a UI base URL the tenant set, before its host and the deployment-wide UI_URL', async () => {
    const env = asEnv({
      BASE_DOMAIN: 'auth.example.com',
      UI_URL: 'https://login.example.com',
      ALLOWED_ORIGINS: 'https://login.example.com,https://signin.acme.example',
      SETTINGS: kv({
        'settings:tenant:acme:tenant': { 'tenant.ui_base_url': 'https://signin.acme.example' },
      }),
    });
    await expect(resolveTenantLoginOrigin(env, 'acme')).resolves.toBe(
      'https://signin.acme.example'
    );
    // Another tenant without its own UI base URL signs in on its own host.
    await expect(resolveTenantLoginOrigin(env, 'beta')).resolves.toBe(
      'https://beta.auth.example.com'
    );
  });

  it("uses the tenant's host in a multi-tenant deployment, never the deployment-wide UI_URL", async () => {
    const env = asEnv({
      BASE_DOMAIN: 'auth.example.com',
      UI_URL: 'https://login.example.com',
      LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
    });
    await expect(resolveTenantLoginOrigin(env, 'acme')).resolves.toBe(
      'https://acme.auth.example.com'
    );
    // The tenant's primary custom domain goes before its subdomain.
    vanity.primary.mockResolvedValue({ hostname: 'id.acme.example' });
    await expect(resolveTenantLoginOrigin(env, 'acme')).resolves.toBe('https://id.acme.example');
  });

  it('uses UI_URL in single-tenant mode with the login UI on its own host', async () => {
    const env = asEnv({
      ISSUER_URL: 'https://auth.example.com',
      UI_URL: 'https://login.example.com/',
      LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
    });
    await expect(resolveTenantLoginOrigin(env, 'default')).resolves.toBe(
      'https://login.example.com'
    );
    await expect(resolveTenantLoginUrl(env, 'default')).resolves.toBe(
      'https://login.example.com/login'
    );
  });

  it('uses the issuer host in single-tenant mode with the login UI on that host', async () => {
    const env = asEnv({
      ISSUER_URL: 'https://auth.example.com',
      UI_URL: 'https://login.example.com',
    });
    await expect(resolveTenantLoginOrigin(env, 'default')).resolves.toBe(
      'https://auth.example.com'
    );
  });

  it('throws when no usable origin is configured', async () => {
    await expect(resolveTenantLoginOrigin(asEnv({}), 'default')).rejects.toThrow(
      'tenant_login_origin_unavailable'
    );
    await expect(
      resolveTenantLoginOrigin(
        asEnv({
          ISSUER_URL: 'https://auth.example.com',
          UI_URL: 'ftp://login.example.com',
          LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
        }),
        'default'
      )
    ).rejects.toThrow('tenant_login_origin_unavailable');
  });
});
