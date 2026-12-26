import { describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import {
  adminTenantInfoHandler,
  buildTenantBaseUrl,
  getComponentAvailability,
  getConfiguredUiUrls,
  usesNakedDomainIssuer,
} from '../admin-info';

describe('admin-info tenant base URL resolution', () => {
  it('uses ISSUER_URL directly in single-tenant mode', () => {
    const env = {
      ISSUER_URL: 'https://login.example.com',
    } as unknown as Env;

    expect(usesNakedDomainIssuer(env, 'default')).toBe(false);
    expect(buildTenantBaseUrl(env, 'default')).toBe('https://login.example.com');
  });

  it('uses the naked domain for the default tenant when configured', () => {
    const env = {
      BASE_DOMAIN: 'auth.example.com',
      DEFAULT_TENANT_ID: 'default',
      NAKED_DOMAIN_AS_ISSUER: 'true',
      ISSUER_URL: 'https://fallback.example.workers.dev',
    } as unknown as Env;

    expect(usesNakedDomainIssuer(env, 'default')).toBe(true);
    expect(buildTenantBaseUrl(env, 'default')).toBe('https://auth.example.com');
  });

  it('uses the naked domain for PRIMARY_TENANT_ID when configured', () => {
    const env = {
      BASE_DOMAIN: 'auth.example.com',
      DEFAULT_TENANT_ID: 'default',
      PRIMARY_TENANT_ID: 'acme',
      NAKED_DOMAIN_AS_ISSUER: 'true',
      ISSUER_URL: 'https://fallback.example.workers.dev',
    } as unknown as Env;

    expect(usesNakedDomainIssuer(env, 'acme')).toBe(true);
    expect(buildTenantBaseUrl(env, 'acme')).toBe('https://auth.example.com');
  });

  it('keeps subdomain URLs for non-primary tenants', () => {
    const env = {
      BASE_DOMAIN: 'auth.example.com',
      DEFAULT_TENANT_ID: 'default',
      PRIMARY_TENANT_ID: 'primary',
      NAKED_DOMAIN_AS_ISSUER: 'true',
      ISSUER_URL: 'https://fallback.example.workers.dev',
    } as Env;

    expect(usesNakedDomainIssuer(env, 'other-tenant')).toBe(false);
    expect(buildTenantBaseUrl(env, 'other-tenant')).toBe('https://other-tenant.auth.example.com');
  });

  it('keeps subdomain URLs when naked-domain issuer mode is disabled', () => {
    const env = {
      BASE_DOMAIN: 'auth.example.com',
      DEFAULT_TENANT_ID: 'default',
      PRIMARY_TENANT_ID: 'primary',
      ISSUER_URL: 'https://fallback.example.workers.dev',
    } as Env;

    expect(usesNakedDomainIssuer(env, 'default')).toBe(false);
    expect(buildTenantBaseUrl(env, 'default')).toBe('https://default.auth.example.com');
    expect(usesNakedDomainIssuer(env, 'primary')).toBe(false);
    expect(buildTenantBaseUrl(env, 'primary')).toBe('https://primary.auth.example.com');
  });

  it('returns configured Login/Admin UI URLs when present', async () => {
    const env = {
      UI_URL: 'https://nodomain-ar-login-ui.pages.dev',
      ADMIN_UI_URL: 'https://nodomain-ar-admin-ui.pages.dev',
    } as Env;

    await expect(getConfiguredUiUrls(env)).resolves.toEqual({
      loginUiUrl: 'https://nodomain-ar-login-ui.pages.dev',
      adminUiUrl: 'https://nodomain-ar-admin-ui.pages.dev',
    });
  });

  it('normalizes short workers.dev UI URLs to the issuer account subdomain', async () => {
    const env = {
      UI_URL: 'https://single-ar-login-ui.workers.dev',
      ADMIN_UI_URL: 'https://single-ar-admin-ui.workers.dev',
    } as Env;

    await expect(
      getConfiguredUiUrls(env, 'https://single-ar-router.sgrastar.workers.dev')
    ).resolves.toEqual({
      loginUiUrl: 'https://single-ar-login-ui.sgrastar.workers.dev',
      adminUiUrl: 'https://single-ar-admin-ui.sgrastar.workers.dev',
    });
  });

  it('keeps custom UI domains unchanged when issuer uses workers.dev', async () => {
    const env = {
      UI_URL: 'https://login.example.com',
      ADMIN_UI_URL: 'https://admin.example.com',
    } as Env;

    await expect(
      getConfiguredUiUrls(env, 'https://single-ar-router.sgrastar.workers.dev')
    ).resolves.toEqual({
      loginUiUrl: 'https://login.example.com',
      adminUiUrl: 'https://admin.example.com',
    });
  });

  it('prefers UI config from SETTINGS over env UI_URL', async () => {
    const env = {
      UI_URL: 'https://nodomain-ar-login-ui.pages.dev',
      ADMIN_UI_URL: 'https://nodomain-ar-admin-ui.pages.dev',
      ALLOWED_ORIGINS: 'https://configured-login.example.com',
      SETTINGS: {
        get: async (key: string) =>
          key === 'settings:platform:tenant'
            ? JSON.stringify({ 'tenant.ui_base_url': 'https://configured-login.example.com' })
            : null,
      },
    } as unknown as Env;

    await expect(getConfiguredUiUrls(env)).resolves.toEqual({
      loginUiUrl: 'https://configured-login.example.com',
      adminUiUrl: 'https://nodomain-ar-admin-ui.pages.dev',
    });
  });

  it("returns the tenant's own UI as the login redirects use it, not one they would skip", async () => {
    const documents: Record<string, unknown> = {
      'settings:tenant:acme:tenant': { 'tenant.ui_base_url': 'https://login.acme.example' },
      'settings:tenant:other:tenant': { 'tenant.ui_base_url': 'https://evil.example.net' },
    };
    const env = {
      UI_URL: 'https://login.example.com',
      ISSUER_URL: 'https://id.example.com',
      ALLOWED_ORIGINS: 'https://login.acme.example',
      SETTINGS: {
        get: async (key: string) => (key in documents ? JSON.stringify(documents[key]) : null),
      },
    } as unknown as Env;

    await expect(getConfiguredUiUrls(env, null, 'acme')).resolves.toMatchObject({
      loginUiUrl: 'https://login.acme.example',
    });
    // Not an allowed UI origin: the platform's UI, as the redirects fall back to it.
    await expect(getConfiguredUiUrls(env, null, 'other')).resolves.toMatchObject({
      loginUiUrl: 'https://login.example.com',
    });
  });

  it('keeps global Login UI URL available even when built-in Login UI is disabled', async () => {
    const env = {
      UI_URL: 'https://nodomain-ar-login-ui.pages.dev',
      ADMIN_UI_URL: 'https://nodomain-ar-admin-ui.pages.dev',
      LOGIN_UI_ENABLED: 'false',
    } as unknown as Env;

    await expect(getConfiguredUiUrls(env)).resolves.toEqual({
      loginUiUrl: 'https://nodomain-ar-login-ui.pages.dev',
      adminUiUrl: 'https://nodomain-ar-admin-ui.pages.dev',
    });
  });

  it("returns the tenant's sign-in UI apart from the platform's entry URLs", async () => {
    const documents: Record<string, unknown> = {
      'settings:tenant:default:tenant': { 'tenant.ui_base_url': 'https://login.acme.example' },
    };
    const env = {
      UI_URL: 'https://nodomain-ar-login-ui.pages.dev',
      BASE_DOMAIN: 'auth.example.com',
      ISSUER_URL: 'https://auth.example.com',
      ALLOWED_ORIGINS: 'https://login.acme.example',
      SETTINGS: {
        get: async (key: string) => (key in documents ? JSON.stringify(documents[key]) : null),
      },
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({ id: 'default', name: 'Default Tenant' }),
          }),
        }),
      },
    } as unknown as Env;

    const response = await adminTenantInfoHandler({
      req: { param: () => 'default' },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) =>
        key === 'adminAuth' ? { roles: ['ar_super_admin'], tenantScope: ['*'] } : undefined
      ),
    } as any);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.login_ui_base_url).toBe('https://login.acme.example');
    expect(body.global_login_ui_url).toBe('https://nodomain-ar-login-ui.pages.dev/login');
  });

  it('answers 503 while the UI settings cannot be read, rather than showing no UI', async () => {
    const env = {
      BASE_DOMAIN: 'auth.example.com',
      SETTINGS: {
        get: async (key: string) => {
          if (key === 'settings:platform:tenant') throw new Error('kv unavailable');
          return null;
        },
      },
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({ id: 'default', name: 'Default Tenant' }),
          }),
        }),
      },
    } as unknown as Env;

    const response = await adminTenantInfoHandler({
      req: { param: () => 'default' },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) =>
        key === 'adminAuth' ? { roles: ['ar_super_admin'], tenantScope: ['*'] } : undefined
      ),
    } as any);

    expect(response.status).toBe(503);
  });

  it('reads tenant inventory without requiring request-scoped tenant metadata', async () => {
    const env = {
      UI_URL: 'https://nodomain-ar-login-ui.pages.dev',
      ADMIN_UI_URL: 'https://nodomain-ar-admin-ui.pages.dev',
      BASE_DOMAIN: 'auth.example.com',
      PROFILE_REGISTRY_BACKEND: 'database',
      DEFAULT_AUDIT_PROFILE_ID: 'builtin:audit:standard',
      DEFAULT_RESIDENCY_PROFILE_ID: 'builtin:residency:default',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              id: 'default',
              name: 'Default Tenant',
            }),
          }),
        }),
      },
    } as unknown as Env;

    const response = await adminTenantInfoHandler({
      req: {
        param: () => 'default',
      },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) => {
        if (key === 'adminAuth') return { roles: ['ar_super_admin'], tenantScope: ['*'] };
        return undefined;
      }),
    } as any);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      login_ui_url: string | null;
      global_login_ui_url: string | null;
      discover_url: string | null;
      saml: {
        idp_metadata: string;
        sp_metadata: string;
        metadata: string;
      };
      runtime_profiles: {
        registry_backend: string;
        effective: {
          audit: { id: string };
          residency: { id: string };
        };
      } | null;
      runtime_profiles_error: string | null;
    };
    expect(body.login_ui_url).toBe('https://default.auth.example.com/login');
    expect(body.global_login_ui_url).toBe('https://nodomain-ar-login-ui.pages.dev/login');
    expect(body.discover_url).toBe('https://nodomain-ar-login-ui.pages.dev/discover');
    expect(body.saml.idp_metadata).toBe('https://default.auth.example.com/saml/idp/metadata');
    expect(body.saml.sp_metadata).toBe('https://default.auth.example.com/saml/sp/metadata');
    expect(body.saml.metadata).toBe(body.saml.sp_metadata);
    expect(body.runtime_profiles?.registry_backend).toBe('database');
    expect(body.runtime_profiles?.effective.audit.id).toBe('builtin:audit:standard');
    expect(body.runtime_profiles?.effective.residency.id).toBe('builtin:residency:default');
    expect(body.runtime_profiles?.effective).not.toHaveProperty('storage');
    expect(body.runtime_profiles_error).toBeNull();
  });

  describe('runtime-supplied database adapter', () => {
    const invoke = async (db: unknown) => {
      const response = await adminTenantInfoHandler({
        req: { param: () => 'default' },
        env: {
          UI_URL: 'https://nodomain-ar-login-ui.pages.dev',
          BASE_DOMAIN: 'auth.example.com',
          DB: db,
        } as unknown as Env,
        json: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
        get: vi.fn((key: string) => {
          if (key === 'adminAuth') return { roles: ['ar_super_admin'], tenantScope: ['*'] };
          return undefined;
        }),
      } as unknown as Parameters<typeof adminTenantInfoHandler>[0]);
      return { status: response.status, body: await response.json() };
    };

    it('uses the adapter directly (no prepare) and does not wrap it', async () => {
      const queryOne = vi.fn().mockResolvedValue({ id: 'default', name: 'Default Tenant' });
      const adapter = { query: vi.fn(), queryOne, execute: vi.fn() };

      const { status, body } = await invoke(adapter);

      expect(status).toBe(200);
      expect(queryOne).toHaveBeenCalledWith('SELECT id, name FROM tenants WHERE id = ?', [
        'default',
      ]);
      expect((body as { tenant_name: string }).tenant_name).toBe('Default Tenant');
    });

    it('answers 404 when the adapter finds no tenant', async () => {
      const adapter = {
        query: vi.fn(),
        queryOne: vi.fn().mockResolvedValue(null),
        execute: vi.fn(),
      };
      const { status } = await invoke(adapter);
      expect(status).toBe(404);
    });

    it('gives the same body for a PostgreSQL-shaped row as for a D1 row', async () => {
      const d1 = {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({ id: 'default', name: 'Default Tenant' }),
          }),
        }),
      };
      // Columns the handler does not select may come back as BIGINT strings / booleans.
      const pgRow = {
        id: 'default',
        name: 'Default Tenant',
        is_default: true,
        created_at: '1700000000000',
      };
      const pg = { query: vi.fn(), queryOne: vi.fn().mockResolvedValue(pgRow), execute: vi.fn() };

      const fromD1 = await invoke(d1);
      const fromPg = await invoke(pg);

      expect(fromPg.status).toBe(200);
      expect(fromPg.body).toEqual(fromD1.body);
      expect(d1.prepare).toHaveBeenCalledTimes(1);
    });
  });

  it('uses naked-domain issuer login URL for the primary tenant', async () => {
    const env = {
      UI_URL: 'https://login.example.pages.dev',
      BASE_DOMAIN: 'auth.example.com',
      DEFAULT_TENANT_ID: 'default',
      NAKED_DOMAIN_AS_ISSUER: 'true',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              id: 'default',
              name: 'Default Tenant',
            }),
          }),
        }),
      },
    } as unknown as Env;

    const response = await adminTenantInfoHandler({
      req: {
        param: () => 'default',
      },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) => {
        if (key === 'adminAuth') return { roles: ['ar_super_admin'], tenantScope: ['*'] };
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'default', coreDb: env.DB, route: {} };
        }
        return undefined;
      }),
    } as any);

    const body = (await response.json()) as { login_ui_url: string | null };
    expect(body.login_ui_url).toBe('https://auth.example.com/login');
  });

  it('omits common-entry URLs in single-tenant mode', async () => {
    const env = {
      UI_URL: 'https://login.example.com',
      ISSUER_URL: 'https://login.example.com',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              id: 'default',
              name: 'Default Tenant',
            }),
          }),
        }),
      },
    } as unknown as Env;

    const response = await adminTenantInfoHandler({
      req: {
        param: () => 'default',
      },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) => {
        if (key === 'adminAuth') return { roles: ['ar_super_admin'], tenantScope: ['*'] };
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'default', coreDb: env.DB, route: {} };
        }
        return undefined;
      }),
    } as any);

    const body = (await response.json()) as {
      login_ui_url: string | null;
      global_login_ui_url: string | null;
      discover_url: string | null;
    };
    expect(body.login_ui_url).toBe('https://login.example.com/login');
    expect(body.global_login_ui_url).toBeNull();
    expect(body.discover_url).toBeNull();
  });

  it('uses the configured Login UI URL in single-tenant mode when it differs from issuer', async () => {
    const env = {
      UI_URL: 'https://single-ar-login-ui.pages.dev',
      ISSUER_URL: 'https://single-ar-router.sgrastar.workers.dev',
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              id: 'default',
              name: 'Default Tenant',
            }),
          }),
        }),
      },
    } as unknown as Env;

    const response = await adminTenantInfoHandler({
      req: {
        param: () => 'default',
      },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) => {
        if (key === 'adminAuth') return { roles: ['ar_super_admin'], tenantScope: ['*'] };
        if (key === 'tenantMetadataContext') {
          return { tenantId: 'default', coreDb: env.DB, route: {} };
        }
        return undefined;
      }),
    } as any);

    const body = (await response.json()) as {
      login_ui_url: string | null;
      global_login_ui_url: string | null;
      discover_url: string | null;
    };
    expect(body.login_ui_url).toBe('https://single-ar-login-ui.pages.dev/login');
    expect(body.global_login_ui_url).toBeNull();
    expect(body.discover_url).toBeNull();
  });

  it('derives component availability from env flags', () => {
    const env = {
      LOGIN_UI_ENABLED: 'false',
      ADMIN_UI_ENABLED: 'true',
      SAML_ENABLED: 'false',
      ASYNC_ENABLED: 'false',
      VC_ENABLED: 'false',
    } as unknown as Env;

    expect(getComponentAvailability(env)).toEqual({
      login_ui: false,
      admin_ui: true,
      saml: false,
      async: false,
      vc: false,
    });
  });

  it.each([
    ['refused', (path: string) => path !== '/discover', null],
    ['served', () => true, 'https://login.example.test/discover'],
    ['not declared', undefined, 'https://login.example.test/discover'],
  ])(
    'gives the tenant finder address only where its page is served: %s',
    async (_name, servesLoginUiPath, expected) => {
      const env = {
        BASE_DOMAIN: 'id.example.test',
        UI_URL: 'https://login.example.test',
        TENANT_INFO_ISSUER: {
          issuerOriginOf: () => 'https://id.example.test',
          ...(servesLoginUiPath ? { servesLoginUiPath } : {}),
        },
        SETTINGS: { get: async () => null },
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({ id: 'default', name: 'Default Tenant' }),
            }),
          }),
        },
      } as unknown as Env;
      const response = await adminTenantInfoHandler({
        req: { param: () => 'default' },
        env,
        json: (body: unknown, status = 200) => Response.json(body, { status }),
        get: vi.fn((key: string) =>
          key === 'adminAuth' ? { roles: ['ar_super_admin'], tenantScope: ['*'] } : undefined
        ),
      } as unknown as Parameters<typeof adminTenantInfoHandler>[0]);

      expect(response.status).toBe(200);
      const body = await response.json<{
        global_login_ui_url: string | null;
        discover_url: string | null;
      }>();
      expect(body.discover_url).toBe(expected);
      expect(body.global_login_ui_url).toBe('https://login.example.test/login');
    }
  );

  it('uses TENANT_INFO_ISSUER when ISSUER_URL and BASE_DOMAIN are absent on a separate admin host', async () => {
    const env = {
      ADMIN_UI_URL: 'https://console.example.test',
      UI_URL: 'https://login.example.test',
      LOGIN_UI_ENABLED: 'true',
      LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
      TENANT_INFO_ISSUER: {
        issuerOriginOf: (tenantId: string) =>
          tenantId === 'default' ? 'https://id.example.test' : undefined,
      },
      SETTINGS: {
        get: async () => null,
      },
      DB: {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              id: 'default',
              name: 'Default Tenant',
            }),
          }),
        }),
      },
    } as unknown as Env;

    expect(buildTenantBaseUrl(env, 'default')).toBe('https://id.example.test');
    expect(buildTenantBaseUrl(env, 'other')).toBe('');

    const response = await adminTenantInfoHandler({
      req: { param: () => 'default' },
      env,
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      get: vi.fn((key: string) =>
        key === 'adminAuth' ? { roles: ['ar_super_admin'], tenantScope: ['*'] } : undefined
      ),
    } as unknown as Parameters<typeof adminTenantInfoHandler>[0]);

    expect(response.status).toBe(200);
    const body = await response.json<{
      issuer: string;
      api_url: string;
      login_ui_url: string;
      login_ui_base_url: string;
      admin_ui_url: string;
      components: { login_ui: boolean; admin_ui: boolean };
      well_known: { openid_configuration: string };
      oidc: { authorization: string; token: string };
      scim: { base: string };
      admin_api: { base: string };
    }>();
    expect(body.issuer).toBe('https://id.example.test');
    expect(body.api_url).toBe('https://id.example.test');
    expect(body.login_ui_url).toBe('https://login.example.test/login');
    expect(body.login_ui_base_url).toBe('https://login.example.test');
    expect(body.admin_ui_url).toBe('https://console.example.test');
    expect(body.components.login_ui).toBe(true);
    expect(body.components.admin_ui).toBe(true);
    expect(body.well_known.openid_configuration).toBe(
      'https://id.example.test/.well-known/openid-configuration'
    );
    expect(body.oidc.authorization).toBe('https://id.example.test/authorize');
    expect(body.oidc.token).toBe('https://id.example.test/token');
    expect(body.scim.base).toBe('https://id.example.test/scim/v2');
    expect(body.admin_api.base).toBe('https://id.example.test/api/admin');
  });

  describe('endpoints the deployment serves', () => {
    const endpointsOf = async (
      servesPath?: (tenantId: string, path: string) => boolean,
      variables: Record<string, string> = {}
    ) => {
      const env = {
        ...variables,
        TENANT_INFO_ISSUER: {
          issuerOriginOf: () => 'https://id.example.test',
          ...(servesPath ? { servesPath } : {}),
        },
        SETTINGS: { get: async () => null },
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({ id: 'default', name: 'Default Tenant' }),
            }),
          }),
        },
      } as unknown as Env;
      const response = await adminTenantInfoHandler({
        req: { param: () => 'default' },
        env,
        json: (body: unknown, status = 200) => Response.json(body, { status }),
        get: vi.fn((key: string) =>
          key === 'adminAuth' ? { roles: ['ar_super_admin'], tenantScope: ['*'] } : undefined
        ),
      } as unknown as Parameters<typeof adminTenantInfoHandler>[0]);
      expect(response.status).toBe(200);
      return response.text();
    };

    it('lists every endpoint when the deployment does not say, as when it serves them all', async () => {
      const all = await endpointsOf();
      expect(await endpointsOf(() => true)).toBe(all);
      const body = JSON.parse(all) as Record<string, Record<string, string>>;
      expect(
        ['well_known', 'oidc', 'oauth_extensions', 'saml', 'vc', 'ciba', 'scim', 'admin_api'].map(
          (group) => Object.keys(body[group] ?? {}).length
        )
      ).toEqual([4, 6, 3, 6, 5, 1, 4, 10]);
    });

    it('leaves out what is not served and keeps the group, asking by tenant and path', async () => {
      const asked: string[] = [];
      const body = JSON.parse(
        await endpointsOf((tenantId, path) => {
          asked.push(`${tenantId} ${path}`);
          return path === '/token' || path.startsWith('/scim/v2/');
        })
      ) as Record<string, unknown>;
      expect(body.oidc).toEqual({ token: 'https://id.example.test/token' });
      expect(body.saml).toEqual({});
      expect(body.admin_api).toEqual({});
      // The base of a group is kept for the paths below it.
      expect(body.scim).toEqual({
        base: 'https://id.example.test/scim/v2',
        users: 'https://id.example.test/scim/v2/Users',
        groups: 'https://id.example.test/scim/v2/Groups',
        service_provider_config: 'https://id.example.test/scim/v2/ServiceProviderConfig',
      });
      expect(asked).toContain('default /scim/v2/');
      expect(asked).toContain('default /.well-known/jwks.json');
    });

    it('calls a component available only when one of its endpoints is served', async () => {
      const componentsOf = async (...served: string[]) => {
        const body = JSON.parse(await endpointsOf((_tenant, path) => served.includes(path))) as {
          components: Record<string, boolean>;
        };
        return body.components;
      };
      const none = { login_ui: true, admin_ui: true, saml: false, async: false, vc: false };
      expect(await componentsOf('/token')).toEqual(none);
      expect(await componentsOf('/par', '/register')).toEqual(none);
      expect(await componentsOf('/saml/idp/metadata')).toEqual({ ...none, saml: true });
      expect(await componentsOf('/vci/credential')).toEqual({ ...none, vc: true });
      expect(await componentsOf('/bc-authorize')).toEqual({ ...none, async: true });
      expect(await componentsOf('/device_authorization')).toEqual({ ...none, async: true });
    });

    it('keeps a component that is switched off unavailable, whatever is served', async () => {
      const off = { SAML_ENABLED: 'false', ASYNC_ENABLED: 'false', VC_ENABLED: 'false' };
      const body = JSON.parse(await endpointsOf(() => true, off)) as Record<string, unknown>;
      expect(body.components).toMatchObject({ saml: false, async: false, vc: false });
    });
  });
});
