/**
 * Authentication Methods API Tests
 *
 * Tests for the public authentication methods endpoint:
 * - GET /api/auth/authentication-methods
 *
 * Verifies:
 * - All methods enabled/disabled combinations
 * - External login provider fetching from EXTERNAL_IDP service binding
 * - UI config from settings-v2 (AUTHRIM_CONFIG KV) and legacy fallback
 * - 503 when no methods available
 * - Cache-Control header
 * - Error handling
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoist mock logger
const { mockLogger, mockResolveAuthCorePersistenceAdapterFromEnv } = vi.hoisted(() => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    module: vi.fn().mockReturnThis(),
  };
  return {
    mockLogger: logger,
    mockResolveAuthCorePersistenceAdapterFromEnv: vi.fn(),
  };
});

// The admin database the federation sources are read from: unset, the real lookup runs (and
// finds no binding); a test sets an implementation to serve source rows.
const mockRequireAdminAdapter = vi.hoisted(() => vi.fn());

// Mock getLogger from ar-lib-core
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    requireDedicatedAdminDatabaseAdapter: (
      ...args: Parameters<typeof actual.requireDedicatedAdminDatabaseAdapter>
    ) =>
      mockRequireAdminAdapter.getMockImplementation()
        ? (mockRequireAdminAdapter(...args) as ReturnType<
            typeof actual.requireDedicatedAdminDatabaseAdapter
          >)
        : actual.requireDedicatedAdminDatabaseAdapter(...args),
    getLogger: () => mockLogger,
    resolveAuthCorePersistenceAdapterFromEnv: mockResolveAuthCorePersistenceAdapterFromEnv,
    readAuthenticationMethodsCacheRevision: async (
      env: Pick<Env, 'SETTINGS'>,
      tenantId: string
    ) => {
      const settings = env.SETTINGS;
      if (!settings) return '0.0';
      const [globalRevision, tenantRevision] = await Promise.all([
        settings.get('cache:authentication-methods:v1:revision:global'),
        settings.get(`cache:authentication-methods:v1:revision:tenant:${tenantId}`),
      ]);
      return `${globalRevision || '0'}.${tenantRevision || '0'}`;
    },
  };
});

import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { deriveEncryptionKey, encryptSecretFields } from '@authrim/ar-lib-plugin';
import { externalSignupProviderIds, readEnvironmentBanner } from '@authrim/ar-lib-core';
import { getAuthenticationMethodsHandler } from '../authentication-methods';

/** The slice of the served `ui` object that the typed assertions below read. */
interface ServedLoginUi {
  theme: string;
  /** The deprecated pre-palette name, sent for older Login UI builds. */
  themeTemplate: string;
  themeFixed: boolean;
  branding: { headerName: string };
  pageTemplate: {
    template: string;
    palette: string;
    layout: string;
    formFrame: string;
    brandPanelLogoDisplay: string;
    topbarPosition: string;
    accentColor: string;
    backgroundColor: string;
    titleColor: string;
    textColor: string;
    copyColor: string;
    formAreaColor: string;
    loginPanelBackgroundGrayscale: boolean;
  };
  appearance: {
    backgroundImageUrl: string | null;
    loginPanelBackgroundImageUrl: string | null;
    darkImages: { logoUrl: string | null } | null;
    backgroundImageDarkDim: number;
    loginPanelBackgroundDarkDim: number;
    brandPanelImageDarkDim: number;
    backgroundImageGrayscale: boolean;
    brandPanelImageGrayscale: boolean;
    backgroundImageOpacity: number;
    brandPanelImageOpacity: number;
    brandPanelImageUrl: string | null;
  };
}

// =============================================================================
// Mock helpers
// =============================================================================

function createMockKV(data: Record<string, string> = {}): KVNamespace {
  const store = new Map<string, string>(Object.entries(data));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn(async () => ({
      keys: Array.from(store.keys()).map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    })),
    getWithMetadata: vi.fn(),
  } as unknown as KVNamespace;
}

interface MockExternalIdpOptions {
  providers?: Array<{
    id: string;
    name: string;
    slug?: string;
    providerType?: string;
    enabled?: boolean;
    iconUrl?: string;
    iconName?: string;
    buttonColor?: string;
    buttonText?: string;
  }>;
  shouldFail?: boolean;
}

function createMockExternalIdp(options: MockExternalIdpOptions = {}) {
  const { providers = [], shouldFail = false } = options;
  return {
    fetch: vi.fn(async () => {
      if (shouldFail) {
        return new Response('Internal Server Error', { status: 500 });
      }
      return new Response(JSON.stringify({ providers }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  };
}

function createMockEdgeCache() {
  const store = new Map<string, Response>();
  return {
    match: vi.fn(async (request: Request) => store.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      store.set(request.url, response.clone());
    }),
  };
}

interface CreateTestAppOptions {
  settingsKV?: KVNamespace;
  configKV?: KVNamespace;
  externalIdp?: ReturnType<typeof createMockExternalIdp> | null;
}

function createTestApp(options: CreateTestAppOptions = {}) {
  const settingsKV = options.settingsKV ?? createMockKV();
  const configKV = options.configKV ?? createMockKV();
  const externalIdp = options.externalIdp !== undefined ? options.externalIdp : null;

  const app = new Hono<{ Bindings: Env }>();
  app.get('/api/auth/authentication-methods', getAuthenticationMethodsHandler);

  const mockEnv = {
    SETTINGS: settingsKV,
    AUTHRIM_CONFIG: configKV,
    EXTERNAL_IDP: externalIdp,
  } as unknown as Env;

  return { app, mockEnv, settingsKV, configKV };
}

// =============================================================================
// Tests
// =============================================================================

describe('Authentication Methods API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveAuthCorePersistenceAdapterFromEnv.mockResolvedValue({
      query: vi.fn(async () => []),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as { caches?: unknown }).caches;
  });

  // ===========================================================================
  // Default behavior
  // ===========================================================================

  describe('GET /api/auth/authentication-methods (defaults)', () => {
    it('should return passkey-only built-in methods by default', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.methods.passkey.enabled).toBe(true);
      expect(body.methods.passkey.capabilities).toEqual(['conditional', 'discoverable']);
      expect(body.methods.emailCode.enabled).toBe(false);
      expect(body.methods.emailCode.steps).toEqual([]);
      expect(body.methods.totp).toMatchObject({
        enabled: false,
        loginEnabled: false,
        signupEnabled: false,
        reauthEnabled: false,
        accountLinkEnabled: false,
        preset: 'compatible',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        window: 1,
        defaultAcr: 'urn:authrim:aal:2',
        requirement: { mode: 'optional' },
        steps: [],
      });
      expect(body.methods.directoryPassword.enabled).toBe(false);
      expect(body.methods.directoryPassword.label).toBe('Organization ID');
      expect(body.methods.directoryPassword.steps).toEqual([]);
      // No EXTERNAL_IDP → external login disabled
      expect(body.methods.external.enabled).toBe(false);
      expect(body.methods.external.providers).toEqual([]);
    });

    it('should return default UI config', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.ui.theme).toBe('auto');
      expect((body as { ui: ServedLoginUi }).ui.themeFixed).toBe(false);
      // The colour variants are gone: a value stored before is not served.
      expect(body.ui).not.toHaveProperty('variant');
      expect(body.ui.branding.brandName).toBe('Authrim');
      expect((body as { ui: ServedLoginUi }).ui.branding.headerName).toBe('');
      expect(body.ui.branding.logoUrl).toBeNull();
      expect(body.ui.branding.faviconUrl).toBeNull();
      expect(body.ui.themeTemplate).toBe('clean');
      expect(body.ui.pageTemplate).toMatchObject({
        template: 'standard',
        palette: 'clean',
        layout: 'centered_card',
        formAreaColor: '',
        formFrame: 'full',
        brandPanelLogoDisplay: 'inherit',
        logoLayout: 'stack',
        topbarPosition: 'below_card',
        themeToggleEnabled: true,
        languageSelectEnabled: true,
        headerStyle: 'center',
        footerStyle: 'simple',
        splitFrame: 'full',
        splitPanelSide: 'left',
        splitPanelWidth: 'narrow',
        splitBackgroundMode: 'shared',
        loginPanelBackgroundColor: '',
        loginPanelBackgroundGradientColor: '',
        loginPanelBackgroundOpacity: 70,
        brandContentMode: 'logo_copy',
        brandPosition: 'center',
        brandAlign: 'left',
      });
      expect(body.ui.supportedLocales).toEqual([
        'en',
        'ja',
        'zh-CN',
        'zh-TW',
        'es',
        'pt',
        'fr',
        'de',
        'ko',
        'ru',
        'id',
        'ar',
        'it',
        'th',
        'vi',
        'hi',
        'bn',
        'tr',
        'sw',
        'am',
        'pl',
      ]);
      expect(body.ui.selfService).toEqual({
        accountPageEnabled: true,
        accountPagePath: '/account',
      });
    });

    it('should expose configured Account Page path in UI config', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:self-service': JSON.stringify({
          'self-service.account_page_enabled': true,
          'self-service.account_page_path': '/mypage',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.ui.selfService).toEqual({
        accountPageEnabled: true,
        accountPagePath: '/mypage',
      });
    });

    it('should return default appearance config', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.ui.appearance.backgroundImageUrl).toBeNull();
      expect(body.ui.appearance.loginPanelBackgroundImageUrl).toBeNull();
      expect((body as { ui: ServedLoginUi }).ui.appearance.darkImages).toBeNull();
      expect(body.ui.appearance.thumbnailUrl).toBeNull();
      expect(body.ui.appearance.customCss).toBeNull();
      expect(body.ui.appearance.headerText).toBeNull();
      expect(body.ui.appearance.textLocalizations).toEqual({});
      expect(body.ui.appearance.footerText).toBeNull();
      expect(body.ui.appearance.footerLinks).toEqual([]);
      expect(body.ui.appearance.customBlocks).toEqual([]);
    });

    it('serves the dark logo alone, and each shared picture’s dark-mode dimming', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.logo_url': 'https://example.com/light-logo.png',
          'login-ui.background_image_url': 'https://example.com/light-bg.png',
          'login-ui.login_panel_background_image_url': 'https://example.com/light-form.png',
          // An older theme's dark page and form-area pictures are no longer apart.
          'login-ui.dark_images': JSON.stringify({
            logo: 'https://example.com/dark-logo.png',
            background: 'https://example.com/dark-bg.png',
            form_area: 'https://example.com/dark-form.png',
          }),
          'login-ui.background_image_dark_dim': 45,
          'login-ui.login_panel_background_dark_dim': 20,
          'login-ui.brand_panel_image_dark_dim': '60',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = await res.json<{ ui: ServedLoginUi }>();
      expect(body.ui.appearance.darkImages).toEqual({
        logoUrl: 'https://example.com/dark-logo.png',
      });
      expect(body.ui.appearance.backgroundImageDarkDim).toBe(45);
      expect(body.ui.appearance.loginPanelBackgroundDarkDim).toBe(20);
      expect(body.ui.appearance.brandPanelImageDarkDim).toBe(60);
      expect(body.ui.appearance.backgroundImageUrl).toBe('https://example.com/light-bg.png');
    });

    it('serves the form-area and brand panel filters, with an older grayscale switch folded in', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.login_panel_background_filters': 'blur:2;invert:100',
          'login-ui.login_panel_background_grayscale': true,
          'login-ui.brand_panel_image_filters': 'grayscale:40;nope:1',
          'login-ui.brand_panel_image_grayscale': true,
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = await res.json<{
        ui: { appearance: Record<string, unknown> };
      }>();
      // The switch is a full grayscale first; a grayscale of its own wins; unknown entries drop.
      expect(body.ui.appearance.loginPanelBackgroundImageFilters).toEqual([
        { name: 'grayscale', value: 100 },
        { name: 'blur', value: 2 },
        { name: 'invert', value: 100 },
      ]);
      expect(body.ui.appearance.brandPanelImageFilters).toEqual([{ name: 'grayscale', value: 40 }]);
    });

    it('takes no unsafe dark logo, and bounds the dimming', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.dark_images': JSON.stringify({ logo: 'http://example.com/unsafe.png' }),
          'login-ui.background_image_dark_dim': 250,
          'login-ui.login_panel_background_dark_dim': 'lots',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = await res.json<{ ui: ServedLoginUi }>();
      expect(body.ui.appearance.darkImages).toEqual({ logoUrl: null });
      expect(body.ui.appearance.backgroundImageDarkDim).toBe(100);
      expect(body.ui.appearance.loginPanelBackgroundDarkDim).toBe(0);
      expect(body.ui.appearance.brandPanelImageDarkDim).toBe(0);
    });

    it('should include meta with cacheTTL and revision', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.meta.cacheTTL).toBe(60);
      expect(body.meta.revision).toBeDefined();
      // revision should be a valid ISO date string
      expect(new Date(body.meta.revision).toISOString()).toBe(body.meta.revision);
    });

    it('should set no-store Cache-Control header', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(res.headers.get('Server-Timing')).toBeNull();
    });

    it('should reuse edge cache entries while the authentication methods revision is unchanged', async () => {
      const edgeCache = createMockEdgeCache();
      const globalWithCaches = globalThis as unknown as {
        caches: { default: ReturnType<typeof createMockEdgeCache> };
      };
      globalWithCaches.caches = { default: edgeCache };
      const externalIdp = createMockExternalIdp({
        providers: [{ id: 'ggl-123', name: 'Google', slug: 'google', enabled: true }],
      });
      const settingsKV = createMockKV({
        'cache:authentication-methods:v1:revision:tenant:default': 'tenant-rev-1',
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const first = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        { method: 'GET' },
        mockEnv
      );
      const second = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        { method: 'GET' },
        mockEnv
      );

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe('miss');
      expect(second.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe('hit');
      expect(second.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(second.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, max-age=86400');
      expect(edgeCache.match).toHaveBeenCalledTimes(2);
      expect(edgeCache.put).toHaveBeenCalledTimes(1);
      expect(externalIdp.fetch).toHaveBeenCalledTimes(1);
      await expect(second.json()).resolves.toMatchObject({
        methods: {
          external: {
            enabled: true,
          },
        },
      });
    });

    it('keeps only an answer whose lite mode was read from the store', async () => {
      const liteStore = (snapshotFails: boolean) => ({
        idFromName: (name: string) => name,
        get: (name: string) =>
          name.startsWith('lite-policy-marker:')
            ? { isEverLiteRpc: async () => true }
            : {
                getSnapshotRpc: async (tenantId: string) => {
                  if (snapshotFails) throw new Error('down');
                  return {
                    tenantId,
                    liteMode: 'always',
                    humanVerificationRequired: { login: true, signup: false, reauth: false },
                    policyRevision: 'rev-1',
                    generation: 1,
                    updatedAt: 1,
                  };
                },
              },
      });
      const run = async (snapshotFails: boolean) => {
        const edgeCache = createMockEdgeCache();
        (globalThis as unknown as { caches: unknown }).caches = { default: edgeCache };
        const settingsKV = createMockKV({
          'cache:authentication-methods:v1:revision:tenant:default': 'tenant-rev-1',
        });
        const { app, mockEnv } = createTestApp({ settingsKV });
        const res = await app.request(
          'https://first.test.authrim.com/api/auth/authentication-methods',
          { method: 'GET' },
          { ...mockEnv, LITE_POLICY_STORE: liteStore(snapshotFails) }
        );
        return { res, edgeCache };
      };

      const read = await run(false);
      await expect(read.res.json()).resolves.toMatchObject({ ui: { lite: { mode: 'always' } } });
      expect(read.edgeCache.put).toHaveBeenCalledTimes(1);

      // The policy cannot be read: the runtimes' answer (unknown, for an ever-lite tenant) is
      // served, but not kept.
      const unread = await run(true);
      await expect(unread.res.json()).resolves.toMatchObject({ ui: { lite: { mode: 'unknown' } } });
      expect(unread.edgeCache.put).not.toHaveBeenCalled();
    });

    it('should emit diagnostic timing when diagnostics are enabled and a session header is present', async () => {
      const edgeCache = createMockEdgeCache();
      const globalWithCaches = globalThis as unknown as {
        caches: { default: ReturnType<typeof createMockEdgeCache> };
      };
      globalWithCaches.caches = { default: edgeCache };
      const settingsKV = createMockKV({
        'cache:authentication-methods:v1:revision:tenant:default': 'tenant-rev-1',
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      mockEnv.AUTHRIM_DIAGNOSTIC_TIMING_ENABLED = 'true';

      const res = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        {
          method: 'GET',
          headers: { 'X-Diagnostic-Session-Id': 'diag-session-1' },
        },
        mockEnv
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Authrim-Diagnostic-Session-Id')).toBe('diag-session-1');
      expect(res.headers.get('Server-Timing')).toContain('revision_read;dur=');
      expect(res.headers.get('Server-Timing')).toContain('cache_match;dur=');
      expect(res.headers.get('Server-Timing')).toContain('handler_total;dur=');
      expect(mockLogger.info).toHaveBeenCalledWith(
        'Authentication methods diagnostics',
        expect.objectContaining({
          diagnosticSessionId: 'diag-session-1',
          cacheStatus: 'miss',
          edgeCacheEnabled: true,
          clientScoped: false,
        })
      );
    });

    it('should isolate edge cache entries by client_id', async () => {
      const edgeCache = createMockEdgeCache();
      const globalWithCaches = globalThis as unknown as {
        caches: { default: ReturnType<typeof createMockEdgeCache> };
      };
      globalWithCaches.caches = { default: edgeCache };
      let providerCounter = 0;
      const externalIdp = {
        fetch: vi.fn(async () => {
          providerCounter += 1;
          return new Response(
            JSON.stringify({
              providers: [
                {
                  id: `provider-${providerCounter}`,
                  name: `Provider ${providerCounter}`,
                  slug: `provider-${providerCounter}`,
                  enabled: true,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }),
      };
      const settingsKV = createMockKV({
        'cache:authentication-methods:v1:revision:tenant:default': 'tenant-rev-1',
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const firstClient = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods?client_id=client-a',
        { method: 'GET' },
        mockEnv
      );
      const secondClient = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods?client_id=client-b',
        { method: 'GET' },
        mockEnv
      );
      const firstClientAgain = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods?client_id=client-a',
        { method: 'GET' },
        mockEnv
      );

      expect(firstClient.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe('miss');
      expect(secondClient.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe('miss');
      expect(firstClientAgain.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe('hit');
      expect(externalIdp.fetch).toHaveBeenCalledTimes(2);
      await expect(firstClientAgain.json()).resolves.toMatchObject({
        methods: {
          external: {
            providers: [expect.objectContaining({ id: 'provider-1' })],
          },
        },
      });
    });

    it('should miss the edge cache after the authentication methods revision changes', async () => {
      const edgeCache = createMockEdgeCache();
      const globalWithCaches = globalThis as unknown as {
        caches: { default: ReturnType<typeof createMockEdgeCache> };
      };
      globalWithCaches.caches = { default: edgeCache };
      let providerCounter = 0;
      const externalIdp = {
        fetch: vi.fn(async () => {
          providerCounter += 1;
          return new Response(
            JSON.stringify({
              providers: [
                {
                  id: `provider-${providerCounter}`,
                  name: `Provider ${providerCounter}`,
                  slug: `provider-${providerCounter}`,
                  enabled: true,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }),
      };
      const settingsKV = createMockKV({
        'cache:authentication-methods:v1:revision:tenant:default': 'tenant-rev-1',
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const beforeRevisionChange = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        { method: 'GET' },
        mockEnv
      );
      await settingsKV.put(
        'cache:authentication-methods:v1:revision:tenant:default',
        'tenant-rev-2'
      );
      const afterRevisionChange = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        { method: 'GET' },
        mockEnv
      );
      const afterRevisionChangeAgain = await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        { method: 'GET' },
        mockEnv
      );

      expect(beforeRevisionChange.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe(
        'miss'
      );
      expect(afterRevisionChange.headers.get('X-Authrim-Authentication-Methods-Cache')).toBe(
        'miss'
      );
      const afterRevisionChangeAgainCacheStatus = afterRevisionChangeAgain.headers.get(
        'X-Authrim-Authentication-Methods-Cache'
      );
      expect(afterRevisionChangeAgainCacheStatus).toBe('hit');
      expect(externalIdp.fetch).toHaveBeenCalledTimes(2);
      await expect(afterRevisionChangeAgain.json()).resolves.toMatchObject({
        methods: {
          external: {
            providers: [expect.objectContaining({ id: 'provider-2' })],
          },
        },
      });
    });
  });

  // ===========================================================================
  // Method enable/disable via the tenant's settings
  // ===========================================================================

  describe('environment banner (platform setting)', () => {
    const get = async (kv: Record<string, string>, extraEnv: Record<string, unknown> = {}) => {
      const { app, mockEnv } = createTestApp({ settingsKV: createMockKV(kv) });
      const res = await app.request(
        '/api/auth/authentication-methods',
        { method: 'GET' },
        Object.assign(mockEnv, extraEnv)
      );
      expect(res.status).toBe(200);
      const body: { environmentBanner?: unknown } = await res.json();
      return body;
    };
    const PLATFORM = 'settings:platform:environment-banner';

    it('carries nothing while the banner is off', async () => {
      const body = await get({});
      expect(body).not.toHaveProperty('environmentBanner');
    });

    it('carries the text and its languages only while enabled', async () => {
      const body = await get({
        [PLATFORM]: JSON.stringify({
          'environment_banner.enabled': true,
          'environment_banner.text': 'This is the staging environment.',
          'environment_banner.text_localizations': '{"ja":"ステージング環境です"}',
        }),
      });
      expect(body.environmentBanner).toEqual({
        text: 'This is the staging environment.',
        textLocalizations: { ja: 'ステージング環境です' },
        noindex: false,
      });
      const off = await get({
        [PLATFORM]: JSON.stringify({
          'environment_banner.enabled': false,
          'environment_banner.text': 'This is the staging environment.',
        }),
      });
      expect(off).not.toHaveProperty('environmentBanner');
    });

    it('carries noindex alone, without a notice', async () => {
      const body = await get({}, { ENVIRONMENT_BANNER_NOINDEX: 'true' });
      expect(body.environmentBanner).toEqual({ noindex: true });
    });

    it('is built from a fresh read: an isolate holding the old setting does not store it under the new revision', async () => {
      const kv = createMockKV({
        [PLATFORM]: JSON.stringify({
          'environment_banner.enabled': true,
          'environment_banner.text': 'Old text',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV: kv });
      // The isolate has read the old document (its ~60 s settings cache now holds it).
      expect((await readEnvironmentBanner(mockEnv)).text).toBe('Old text');
      // A save writes the new document; the cached read would still say Old text.
      await kv.put(
        PLATFORM,
        JSON.stringify({
          'environment_banner.enabled': true,
          'environment_banner.text': 'New text',
        })
      );
      expect((await readEnvironmentBanner(mockEnv)).text).toBe('Old text');
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body: { environmentBanner?: { text?: string } } = await res.json();
      expect(body.environmentBanner?.text).toBe('New text');
    });

    it('is not taken from a tenant document', async () => {
      const body = await get({
        'settings:tenant:default:environment-banner': JSON.stringify({
          'environment_banner.enabled': true,
          'environment_banner.text': 'Tenant text',
        }),
      });
      expect(body).not.toHaveProperty('environmentBanner');
    });
  });

  describe('method toggling via SETTINGS KV', () => {
    it('should disable passkey when the tenant turns it off', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.enabled': false,
          'authentication-methods.email_otp.enabled': true,
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.passkey.enabled).toBe(false);
      expect(body.methods.passkey.capabilities).toEqual([]);
      expect(body.methods.emailCode.enabled).toBe(true);
    });

    it('should disable emailCode when the tenant turns it off', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.enabled': true,
          'authentication-methods.email_otp.enabled': false,
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.passkey.enabled).toBe(true);
      expect(body.methods.emailCode.enabled).toBe(false);
      expect(body.methods.emailCode.steps).toEqual([]);
    });

    it('should expose per-usage built-in method switches from authentication-methods settings', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.login_enabled': true,
          'authentication-methods.passkey.signup_enabled': true,
          'authentication-methods.passkey.reauth_enabled': true,
          'authentication-methods.passkey.account_link_enabled': true,
          'authentication-methods.email_otp.login_enabled': false,
          'authentication-methods.email_otp.signup_enabled': false,
          'authentication-methods.email_otp.reauth_enabled': true,
          'authentication-methods.email_otp.account_link_enabled': true,
          'authentication-methods.totp.login_enabled': true,
          'authentication-methods.totp.signup_enabled': false,
          'authentication-methods.totp.reauth_enabled': true,
          'authentication-methods.totp.account_link_enabled': true,
          'authentication-methods.totp.preset': 'strong',
          'authentication-methods.totp.default_acr': 'urn:authrim:aal:3',
          'authentication-methods.totp.requirement_policy': JSON.stringify({ mode: 'required' }),
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.emailCode).toMatchObject({
        enabled: true,
        loginEnabled: false,
        signupEnabled: false,
        reauthEnabled: true,
        accountLinkEnabled: true,
      });
      expect(body.methods.totp).toMatchObject({
        enabled: true,
        loginEnabled: true,
        signupEnabled: false,
        reauthEnabled: true,
        accountLinkEnabled: true,
        preset: 'strong',
        algorithm: 'SHA256',
        digits: 8,
        period: 30,
        window: 1,
        defaultAcr: 'urn:authrim:aal:3',
        requirement: { mode: 'required' },
        steps: ['identifier', 'code'],
      });
    });

    it('should enable directory password from directory connector settings without exposing connector secrets', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.enabled': false,
          'authentication-methods.email_otp.enabled': false,
        }),
        'settings:tenant:default:directory-connectors': JSON.stringify({
          enabled: true,
          default_connector_id: 'campus',
          auto_provision: false,
          connectors: [
            {
              id: 'campus',
              endpoint_url: 'https://wordwarden.example.com',
              auth_mode: 'hmac',
              connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
              key_id: 'kid-active',
              secret_ref: 'env:WORDWARDEN_SECRET',
              timeouts: { request_ms: 2500 },
              attribute_names: ['mail'],
            },
          ],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp: null });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.passkey.enabled).toBe(false);
      expect(body.methods.emailCode.enabled).toBe(false);
      expect(body.methods.directoryPassword).toEqual({
        enabled: true,
        label: 'Organization ID',
        steps: ['username', 'password'],
      });
      expect(JSON.stringify(body)).not.toContain('secret');
      expect(JSON.stringify(body)).not.toContain('endpoint');
      expect(JSON.stringify(body)).not.toContain('connector_id');
    });

    it('should enable directory password from outbound relay directory connector settings', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.enabled': false,
          'authentication-methods.email_otp.enabled': false,
        }),
        'settings:tenant:default:directory-connectors': JSON.stringify({
          enabled: true,
          default_connector_id: 'campus',
          auto_provision: false,
          connectors: [
            {
              id: 'campus',
              transport: 'relay',
              endpoint_url: '',
              auth_mode: 'hmac',
              connector_id: 'wwcon_8K4M2Q9F7D3H6P1X',
              key_id: 'kid-active',
              secret_ref: 'env:WORDWARDEN_SECRET',
              timeouts: { request_ms: 2500 },
              attribute_names: ['mail'],
            },
          ],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp: null });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.passkey.enabled).toBe(false);
      expect(body.methods.emailCode.enabled).toBe(false);
      expect(body.methods.directoryPassword).toEqual({
        enabled: true,
        label: 'Organization ID',
        steps: ['username', 'password'],
      });
      expect(JSON.stringify(body)).not.toContain('secret');
      expect(JSON.stringify(body)).not.toContain('endpoint');
      expect(JSON.stringify(body)).not.toContain('connector_id');
    });

    it('should not enable directory password from legacy authentication-methods keys', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.directory_password.enabled': true,
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp: null });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.directoryPassword).toEqual({
        enabled: false,
        label: 'Organization ID',
        steps: [],
      });
    });

    it('should not expose directory password when the configured connector is incomplete', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:directory-connectors': JSON.stringify({
          enabled: true,
          default_connector_id: 'campus',
          auto_provision: false,
          connectors: [{ id: 'campus' }],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp: null });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.directoryPassword).toEqual({
        enabled: false,
        label: 'Organization ID',
        steps: [],
      });
    });

    it('should expose Turnstile site key but never the secret key', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.human_verification.provider':
            'human-verification-cloudflare-turnstile',
          'authentication-methods.human_verification.login_enabled': true,
        }),
        'plugins:enabled:human-verification-cloudflare-turnstile:tenant:default': 'true',
        'plugins:config:human-verification-cloudflare-turnstile:tenant:default': JSON.stringify({
          siteKey: '0x4AAAAAA_site_key',
          secretKey: '0x4AAAAAA_secret_key',
          failurePolicy: 'fail_closed',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.humanVerification).toMatchObject({
        enabled: true,
        provider: 'turnstile',
        siteKey: '0x4AAAAAA_site_key',
        loginEnabled: true,
        signupEnabled: false,
        reauthEnabled: false,
        failurePolicy: 'fail_closed',
        required: true,
        requiredFor: { login: true, signup: false, reauth: false },
        available: true,
        reason: null,
      });
      expect(JSON.stringify(body)).not.toContain('0x4AAAAAA_secret_key');
    });

    describe('a flow that requires human verification when the provider cannot serve it', () => {
      const TURNSTILE = 'human-verification-cloudflare-turnstile';
      const config = JSON.stringify({ siteKey: 'site-key', secretKey: 'secret-key' });

      async function fetchMethods(values: Record<string, string>) {
        const { app, mockEnv } = createTestApp({ settingsKV: createMockKV(values) });
        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        expect(res.status).toBe(200);
        return ((await res.json()) as any).methods.humanVerification;
      }

      const loginRequired = JSON.stringify({
        'authentication-methods.human_verification.login_enabled': true,
      });

      it('says the provider is disabled when its plugin was disabled', async () => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': loginRequired,
          [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'false',
          [`plugins:config:${TURNSTILE}:tenant:default`]: config,
        });
        expect(hv).toMatchObject({
          enabled: false,
          loginEnabled: false,
          siteKey: null,
          required: true,
          requiredFor: { login: true, signup: false, reauth: false },
          available: false,
          reason: 'provider_disabled',
        });
      });

      it('says the provider is disabled when its plugin was never enabled (unset is off, as in the plugin admin API)', async () => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': loginRequired,
          [`plugins:config:${TURNSTILE}:tenant:default`]: config,
        });
        expect(hv).toMatchObject({
          siteKey: null,
          required: true,
          available: false,
          reason: 'provider_disabled',
        });
      });

      it('says the provider is unconfigured when it is enabled but has no credentials', async () => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': loginRequired,
          [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'true',
        });
        expect(hv).toMatchObject({
          enabled: true,
          loginEnabled: true,
          siteKey: null,
          required: true,
          available: false,
          reason: 'provider_unconfigured',
        });
      });

      it('honours a global enable, and a tenant disable over it', async () => {
        const base = {
          'settings:tenant:default:authentication-methods': loginRequired,
          [`plugins:config:${TURNSTILE}:tenant:default`]: config,
        };
        await expect(
          fetchMethods({ ...base, [`plugins:enabled:${TURNSTILE}`]: 'true' })
        ).resolves.toMatchObject({ available: true, siteKey: 'site-key' });
        await expect(
          fetchMethods({
            ...base,
            [`plugins:enabled:${TURNSTILE}`]: 'true',
            [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'false',
          })
        ).resolves.toMatchObject({ available: false, reason: 'provider_disabled' });
      });

      it.each(['{bad', '[]', 'null', '"text"'])(
        'says the settings are unreadable when the document is %s, as the servers refuse then',
        async (document) => {
          const { app, mockEnv } = createTestApp({
            settingsKV: createMockKV({
              'settings:tenant:default:authentication-methods': document,
              [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'true',
              [`plugins:config:${TURNSTILE}:tenant:default`]: config,
            }),
          });
          const res = await app.request(
            '/api/auth/authentication-methods',
            { method: 'GET' },
            mockEnv
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as any;
          expect(body.methods.humanVerification).toMatchObject({
            enabled: false,
            siteKey: null,
            required: true,
            requiredFor: { login: true, signup: true, reauth: true },
            available: false,
            reason: 'settings_unreadable',
          });
          // The rest of the response is still there.
          expect(body.methods.passkey).toBeDefined();
          expect(body.methods.external).toBeDefined();
        }
      );

      it('says the settings are unreadable when the KV read throws', async () => {
        const settingsKV = createMockKV({});
        const get = settingsKV.get as unknown as ReturnType<typeof vi.fn>;
        const original = get.getMockImplementation() as
          | ((key: string, ...rest: unknown[]) => Promise<unknown>)
          | undefined;
        get.mockImplementation(async (key: string, ...rest: unknown[]) => {
          if (key === 'settings:tenant:default:authentication-methods') throw new Error('kv down');
          return original ? original(key, ...rest) : null;
        });
        const { app, mockEnv } = createTestApp({ settingsKV });
        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        const body = (await res.json()) as any;
        expect(body.methods.humanVerification).toMatchObject({
          available: false,
          reason: 'settings_unreadable',
        });
      });

      it.each([
        ['a secret key of spaces', { siteKey: 'site-key', secretKey: '   ' }],
        ['a site key of spaces', { siteKey: ' \t', secretKey: 'secret-key' }],
        ['no secret key', { siteKey: 'site-key' }],
        [
          'a fail_open policy (the runner never takes one)',
          { siteKey: 'site-key', secretKey: 'secret-key', failurePolicy: 'fail_open' },
        ],
        [
          'a site key past the runner limit',
          { siteKey: 'a'.repeat(2_049), secretKey: 'secret-key' },
        ],
        [
          'a secret key past the runner limit',
          { siteKey: 'site-key', secretKey: 'a'.repeat(8_193) },
        ],
        [
          'a hostname the runner refuses',
          { siteKey: 'site-key', secretKey: 'secret-key', expectedHostname: 'not a host' },
        ],
        [
          'a widget mode Turnstile does not support',
          { siteKey: 'site-key', secretKey: 'secret-key', widgetMode: 'checkbox' },
        ],
      ])('says the provider is unconfigured with %s', async (_name, credentials) => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': loginRequired,
          [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'true',
          [`plugins:config:${TURNSTILE}:tenant:default`]: JSON.stringify(credentials),
        });
        expect(hv).toMatchObject({
          siteKey: null,
          available: false,
          reason: 'provider_unconfigured',
        });
      });

      it('returns the site key without surrounding spaces', async () => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': loginRequired,
          [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'true',
          [`plugins:config:${TURNSTILE}:tenant:default`]: JSON.stringify({
            siteKey: '  site-key ',
            secretKey: 'secret-key',
          }),
        });
        expect(hv).toMatchObject({ siteKey: 'site-key', available: true });
      });

      it('reports requiredFor per flow, whatever the provider state', async () => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': JSON.stringify({
            'authentication-methods.human_verification.signup_enabled': 'true',
            'authentication-methods.human_verification.reauth_enabled': true,
          }),
        });
        expect(hv.requiredFor).toEqual({ login: false, signup: true, reauth: true });
        expect(hv.required).toBe(true);
      });

      it('requires nothing, and reports a usable provider as available, by default', async () => {
        const hv = await fetchMethods({
          [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'true',
          [`plugins:config:${TURNSTILE}:tenant:default`]: config,
        });
        expect(hv).toMatchObject({
          enabled: false,
          required: false,
          requiredFor: { login: false, signup: false, reauth: false },
          available: true,
          reason: null,
        });
      });

      it('picks the provider the same way the server does (trimmed, default when blank)', async () => {
        const hv = await fetchMethods({
          'settings:tenant:default:authentication-methods': JSON.stringify({
            'authentication-methods.human_verification.provider': '   ',
            'authentication-methods.human_verification.login_enabled': true,
          }),
          [`plugins:enabled:${TURNSTILE}:tenant:default`]: 'true',
          [`plugins:config:${TURNSTILE}:tenant:default`]: config,
        });
        expect(hv).toMatchObject({ provider: 'turnstile', available: true, siteKey: 'site-key' });
      });
    });

    it('should expose selected reCAPTCHA provider metadata without the secret key', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.human_verification.provider':
            'human-verification-google-recaptcha',
          'authentication-methods.human_verification.login_enabled': true,
        }),
        'plugins:enabled:human-verification-google-recaptcha:tenant:default': 'true',
        'plugins:config:human-verification-google-recaptcha:tenant:default': JSON.stringify({
          siteKey: 'recaptcha-site-key',
          secretKey: 'recaptcha-secret-key',
          widgetMode: 'score',
          scoreThreshold: 0.7,
          failurePolicy: 'fail_closed',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.humanVerification).toMatchObject({
        enabled: true,
        provider: 'recaptcha',
        siteKey: 'recaptcha-site-key',
        loginEnabled: true,
        failurePolicy: 'fail_closed',
        widget: {
          mode: 'score',
        },
      });
      expect(JSON.stringify(body)).not.toContain('recaptcha-secret-key');
      expect(JSON.stringify(body)).not.toContain('scoreThreshold');
    });

    it('should expose selected hCaptcha provider metadata without the secret key', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.human_verification.provider': 'human-verification-hcaptcha',
          'authentication-methods.human_verification.signup_enabled': true,
        }),
        'plugins:enabled:human-verification-hcaptcha:tenant:default': 'true',
        'plugins:config:human-verification-hcaptcha:tenant:default': JSON.stringify({
          siteKey: 'hcaptcha-site-key',
          secretKey: 'hcaptcha-secret-key',
          widgetMode: 'invisible',
          failurePolicy: 'fail_closed',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.humanVerification).toMatchObject({
        enabled: true,
        provider: 'hcaptcha',
        siteKey: 'hcaptcha-site-key',
        loginEnabled: false,
        signupEnabled: true,
        failurePolicy: 'fail_closed',
        widget: {
          mode: 'invisible',
        },
      });
      expect(JSON.stringify(body)).not.toContain('hcaptcha-secret-key');
    });

    it('should not expose hCaptcha as configured when the encrypted secret cannot be decrypted', async () => {
      const encryptionKey = await deriveEncryptionKey('a'.repeat(32));
      const encryptedConfig = await encryptSecretFields(
        {
          siteKey: 'hcaptcha-site-key',
          secretKey: 'hcaptcha-secret-key',
        },
        ['secretKey'],
        encryptionKey
      );
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.human_verification.provider': 'human-verification-hcaptcha',
          'authentication-methods.human_verification.signup_enabled': true,
        }),
        'plugins:enabled:human-verification-hcaptcha:tenant:default': 'true',
        'plugins:config:human-verification-hcaptcha:tenant:default':
          JSON.stringify(encryptedConfig),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.humanVerification).toMatchObject({
        enabled: true,
        provider: 'hcaptcha',
        siteKey: null,
        signupEnabled: true,
      });
      expect(JSON.stringify(body)).not.toContain('hcaptcha-secret-key');
      expect(JSON.stringify(body)).not.toContain('enc:v1');
    });
  });

  // ===========================================================================
  // External login providers
  // ===========================================================================

  describe('external login providers via EXTERNAL_IDP', () => {
    it('should return external login providers when EXTERNAL_IDP is available', async () => {
      const externalIdp = createMockExternalIdp({
        providers: [
          {
            id: 'ggl-123',
            name: 'Google',
            slug: 'google',
            providerType: 'oidc',
            enabled: true,
            iconName: 'globe',
          },
          { id: 'ghb-456', name: 'GitHub', slug: 'github', providerType: 'oauth2', enabled: true },
        ],
      });
      const { app, mockEnv } = createTestApp({ externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.enabled).toBe(true);
      expect(body.methods.external.providers).toHaveLength(2);
      expect(body.methods.external.providers[0]).toMatchObject({
        id: 'google',
        name: 'Google',
        type: 'oidc',
        startMode: 'oauth_redirect',
        startUrl: '/api/external/google/start',
        iconName: 'globe',
        reauthEnabled: true,
      });
      expect(body.methods.external.providers[1]).toMatchObject({
        id: 'github',
        type: 'oauth2',
        startMode: 'oauth_redirect',
        // No ID token dates a new login, so it cannot answer a re-authentication.
        reauthEnabled: false,
      });
    });

    it.each([
      // Every use turned off: not offered at all.
      [false, 0],
      [true, 1],
    ])(
      "applies a configured provider's saved usage named by its full id (login %s)",
      async (loginEnabled, count) => {
        const id = `p-${'x'.repeat(300)}`;
        const settingsKV = createMockKV({
          'settings:tenant:default:authentication-methods': JSON.stringify({
            'authentication-methods.external_providers': JSON.stringify([
              { id, name: 'Configured', type: 'vc', enabled: true, startUrl: '/vp/login' },
            ]),
            'authentication-methods.external_provider_usage': JSON.stringify([
              {
                id: 'corp',
                providerId: id,
                loginEnabled,
                signupEnabled: false,
                reauthEnabled: false,
                accountLinkEnabled: false,
              },
            ]),
          }),
        });
        const { app, mockEnv } = createTestApp({ settingsKV });

        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        const body = (await res.json()) as any;

        expect(body.methods.external.providers).toHaveLength(count);
      }
    );

    it("never applies another provider's saved usage that once had the same slug", async () => {
      const externalIdp = createMockExternalIdp({
        providers: [
          { id: 'ggl-123', name: 'Google', slug: 'google', providerType: 'oidc', enabled: true },
        ],
      });
      // Saved for an earlier provider that was then called "google".
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.external_provider_usage': JSON.stringify([
            {
              id: 'google',
              providerId: 'old-provider',
              loginEnabled: false,
              signupEnabled: false,
              reauthEnabled: false,
            },
          ]),
        }),
      });
      const { app, mockEnv } = createTestApp({ externalIdp, settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.providers).toHaveLength(1);
      expect(body.methods.external.providers[0]).toMatchObject({
        id: 'google',
        loginEnabled: true,
        reauthEnabled: true,
      });
      // The stable id used for matching stays internal.
      expect(body.methods.external.providers[0]).not.toHaveProperty('stableId');
    });

    it('should include enabled SAML IdP providers as external login providers', async () => {
      mockResolveAuthCorePersistenceAdapterFromEnv.mockResolvedValue({
        query: vi.fn(async () => [
          {
            id: 'saml-idp-1',
            name: 'Campus SAML',
            config_json: JSON.stringify({
              logoUrl: 'https://campus.example/logo.png',
              iconName: 'graduation-cap',
            }),
          },
        ]),
      });
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.enabled).toBe(true);
      expect(body.methods.external.providers).toContainEqual(
        expect.objectContaining({
          id: 'saml:saml-idp-1',
          name: 'Campus SAML',
          type: 'saml',
          startMode: 'saml_sp',
          iconUrl: 'https://campus.example/logo.png',
          iconName: 'graduation-cap',
          startUrl: '/saml/sp/login?idp=saml-idp-1',
        })
      );
    });

    describe('federation sources as sign-in options', () => {
      const automaticIdp = JSON.stringify({
        runtimeResolution: {
          mode: 'automatic',
          roles: ['saml_idp'],
          idpFieldMappingSetId: 'set-1',
        },
      });
      const validSnapshotMeta = {
        active_metadata_document_id: 'doc_1',
        metadata_documents_json: JSON.stringify([
          {
            id: 'doc_1',
            document_type: 'saml_aggregate_runtime_snapshot',
            validation_state: 'valid',
          },
        ]),
      };
      const serve = (rows: Array<Record<string, unknown>>) => {
        mockResolveAuthCorePersistenceAdapterFromEnv.mockResolvedValue({
          query: vi.fn(async () => []),
        });
        const query = vi.fn(async () => rows.map((row) => ({ ...validSnapshotMeta, ...row })));
        mockRequireAdminAdapter.mockImplementation(() => ({ query }));
        return query;
      };
      const providersOf = async (settingsKV?: KVNamespace) => {
        const { app, mockEnv } = createTestApp({ settingsKV });
        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        const body = await res.json<{
          methods?: { external?: { providers?: Array<Record<string, unknown>> } };
        }>();
        return body.methods?.external?.providers ?? [];
      };

      afterEach(() => {
        mockRequireAdminAdapter.mockReset();
      });

      it('offers "sign in through this federation" for a source that can serve IdPs', async () => {
        const query = serve([
          { id: 'fed_1', display_name: 'Research Federation', protocol_payload_json: automaticIdp },
        ]);
        const providers = await providersOf();
        expect(providers).toContainEqual(
          expect.objectContaining({
            id: 'saml-federation:fed_1',
            name: 'Research Federation',
            type: 'saml',
            startMode: 'saml_sp',
            startUrl: '/saml/sp/login?federation=fed_1',
            loginEnabled: true,
            signupEnabled: true,
            // A re-authentication asks one known IdP; a federation start has not chosen one.
            reauthEnabled: false,
          })
        );
        // The stable id used for matching the saved switches stays internal.
        expect(providers.find((p) => p.id === 'saml-federation:fed_1')).not.toHaveProperty(
          'stableId'
        );
        const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
        expect(sql).toContain("lifecycle_state = 'active'");
        // Only a verified runtime snapshot: what runtime resolution itself requires.
        expect(sql).toContain('s.active_metadata_document_id IS NOT NULL');
        expect(sql).toContain('s.metadata_documents_json');
        expect(params[0]).toBe('default');
      });

      it('leaves out sources that cannot serve IdPs: inventory only, SP only, no mapping set, expired', async () => {
        serve([
          {
            id: 'inv',
            display_name: 'Inventory',
            protocol_payload_json: JSON.stringify({
              runtimeResolution: { mode: 'inventory_only', roles: [] },
            }),
          },
          {
            id: 'sp',
            display_name: 'SP only',
            protocol_payload_json: JSON.stringify({
              runtimeResolution: {
                mode: 'automatic',
                roles: ['saml_sp'],
                spFieldMappingSetId: 's',
              },
            }),
          },
          {
            id: 'nomap',
            display_name: 'No mapping',
            protocol_payload_json: JSON.stringify({
              runtimeResolution: { mode: 'automatic', roles: ['saml_idp'] },
            }),
          },
          {
            id: 'old',
            display_name: 'Expired',
            protocol_payload_json: JSON.stringify({
              ...JSON.parse(automaticIdp),
              polling: { acceptedValidUntil: '2001-01-01T00:00:00Z' },
            }),
          },
        ]);
        expect(
          (await providersOf()).filter((p) => String(p.id).startsWith('saml-federation:'))
        ).toEqual([]);
      });

      it('applies the saved sign-in and sign-up switches filed under the source', async () => {
        serve([
          { id: 'fed_1', display_name: 'Research Federation', protocol_payload_json: automaticIdp },
        ]);
        const kv = createMockKV({
          'settings:tenant:default:authentication-methods': JSON.stringify({
            'authentication-methods.external_provider_usage': JSON.stringify([
              {
                id: 'saml-federation:fed_1',
                providerId: 'fed_1',
                loginEnabled: false,
                signupEnabled: true,
                reauthEnabled: false,
              },
            ]),
          }),
        });
        const entry = (await providersOf(kv)).find((p) => p.id === 'saml-federation:fed_1');
        expect(entry).toMatchObject({ loginEnabled: false, signupEnabled: true });
      });

      it('offers no federation while SAML is off, and no entry when the read fails', async () => {
        serve([
          { id: 'fed_1', display_name: 'Research Federation', protocol_payload_json: automaticIdp },
        ]);
        const off = createMockKV({
          'settings:tenant:default:federation': JSON.stringify({
            'federation.saml_enabled': false,
          }),
        });
        expect(
          (await providersOf(off)).some((p) => String(p.id).startsWith('saml-federation:'))
        ).toBe(false);

        mockRequireAdminAdapter.mockImplementation(() => ({
          query: vi.fn(async () => {
            throw new Error('database unavailable');
          }),
        }));
        expect((await providersOf()).some((p) => String(p.id).startsWith('saml-federation:'))).toBe(
          false
        );
      });
    });

    describe('the tenant SAML switch', () => {
      const samlRows = () =>
        mockResolveAuthCorePersistenceAdapterFromEnv.mockResolvedValue({
          query: vi.fn(async () => [{ id: 'saml-idp-1', name: 'Campus SAML', config_json: '{}' }]),
        });
      const federationKV = (federation: Record<string, unknown>) =>
        createMockKV({ 'settings:tenant:default:federation': JSON.stringify(federation) });
      const providersOf = async (settingsKV?: KVNamespace) => {
        const { app, mockEnv } = createTestApp({ settingsKV });
        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        const body = await res.json<{
          methods?: { external?: { providers?: Array<{ id: string }> } };
        }>();
        return {
          res,
          body,
          providers: body.methods?.external?.providers ?? [],
        };
      };

      it('lists SAML providers while SAML is on, set or by default', async () => {
        samlRows();
        expect((await providersOf()).providers.map((p) => p.id)).toContain('saml:saml-idp-1');
        expect(
          (await providersOf(federationKV({ 'federation.saml_enabled': true }))).providers.map(
            (p) => p.id
          )
        ).toContain('saml:saml-idp-1');
      });

      it('lists no SAML provider (name, id or icon) while SAML is off', async () => {
        samlRows();
        const { body, providers } = await providersOf(
          federationKV({ 'federation.saml_enabled': false })
        );
        expect(providers.map((p) => p.id)).not.toContain('saml:saml-idp-1');
        expect(JSON.stringify(body)).not.toContain('Campus SAML');
      });

      it('lists no SAML provider configured as an external login either while SAML is off', async () => {
        samlRows();
        const settings = {
          'federation.saml_enabled': false,
        };
        const kv = createMockKV({
          'settings:tenant:default:federation': JSON.stringify(settings),
          'settings:tenant:default:authentication-methods': JSON.stringify({
            'authentication-methods.external_providers': [
              {
                id: 'configured-saml',
                name: 'Configured SAML',
                type: 'saml',
                startMode: 'saml_sp',
                startUrl: '/saml/sp/login?idp=configured',
                enabled: true,
              },
              {
                id: 'wallet-vp',
                name: 'Wallet',
                type: 'vc',
                startMode: 'url',
                startUrl: '/vp/login',
                enabled: true,
              },
            ],
          }),
        });
        const { providers } = await providersOf(kv);
        expect(providers.map((p) => p.id)).toEqual(['wallet-vp']);
      });

      it('follows a change of the switch made on the same KV without waiting for the settings cache', async () => {
        samlRows();
        const kv = createMockKV();
        const first = await providersOf(kv);
        expect(first.providers.map((p) => p.id)).toContain('saml:saml-idp-1');

        // The admin turns SAML off (the Settings API writes this document).
        await kv.put(
          'settings:tenant:default:federation',
          JSON.stringify({ 'federation.saml_enabled': false })
        );
        expect((await providersOf(kv)).providers.map((p) => p.id)).not.toContain('saml:saml-idp-1');

        await kv.put(
          'settings:tenant:default:federation',
          JSON.stringify({ 'federation.saml_enabled': true })
        );
        expect((await providersOf(kv)).providers.map((p) => p.id)).toContain('saml:saml-idp-1');
      });

      it('answers a degraded response with no-store for the browser, the CDN and the router', async () => {
        samlRows();
        const base = createMockKV();
        const kv = {
          ...base,
          get: vi.fn(async (key: string) => {
            if (key === 'settings:tenant:default:federation') throw new Error('KV unavailable');
            return base.get(key);
          }),
        } as unknown as KVNamespace;
        const { res } = await providersOf(kv);
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        expect(res.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store');
        expect(res.headers.get('Cache-Tag')).toBeNull();
        expect(res.headers.get('X-Authrim-Authentication-Methods-Client-TTL')).toBe('0');
      });

      it('still answers a complete response with the normal cache headers', async () => {
        samlRows();
        const { res } = await providersOf();
        expect(res.headers.get('Cache-Control')).toMatch(/^public, max-age=\d+$/);
      });

      it('lists no SAML provider, and does not cache that answer, when the switch cannot be read', async () => {
        samlRows();
        const edgeCache = createMockEdgeCache();
        (globalThis as unknown as { caches: unknown }).caches = { default: edgeCache };
        const base = createMockKV();
        const kv = {
          ...base,
          get: vi.fn(async (key: string) => {
            if (key === 'settings:tenant:default:federation') throw new Error('KV unavailable');
            return base.get(key);
          }),
        } as unknown as KVNamespace;
        const { res, providers } = await providersOf(kv);
        expect(res.status).toBe(200);
        expect(providers.map((p) => p.id)).not.toContain('saml:saml-idp-1');
        expect(edgeCache.put).not.toHaveBeenCalled();
      });
    });

    it('should normalize legacy URL providers to managed OAuth redirect mode', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.external_providers': [
            {
              id: 'wallet-vp',
              name: 'Wallet Presentation',
              type: 'vc',
              startMode: 'url',
              startUrl: '/vp/login',
              iconName: 'none',
              enabled: true,
            },
          ],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.enabled).toBe(true);
      expect(body.methods.external.providers).toContainEqual(
        expect.objectContaining({
          id: 'wallet-vp',
          name: 'Wallet Presentation',
          type: 'vc',
          startMode: 'oauth_redirect',
          startUrl: '/vp/login',
          iconName: 'none',
        })
      );
    });

    it('should keep managed external providers available for human-verification protected usages', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.human_verification.provider':
            'human-verification-cloudflare-turnstile',
          'authentication-methods.human_verification.login_enabled': true,
          'authentication-methods.human_verification.signup_enabled': true,
          'authentication-methods.human_verification.reauth_enabled': true,
          'authentication-methods.external_providers': [
            {
              id: 'wallet-vp',
              name: 'Wallet Presentation',
              type: 'vc',
              startMode: 'url',
              startUrl: '/vp/login',
              enabled: true,
            },
          ],
        }),
        'plugins:enabled:human-verification-cloudflare-turnstile:tenant:default': 'true',
        'plugins:config:human-verification-cloudflare-turnstile:tenant:default': JSON.stringify({
          siteKey: '0x4AAAAAA_site_key',
          secretKey: '0x4AAAAAA_secret_key',
          failurePolicy: 'fail_closed',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.methods.humanVerification.enabled).toBe(true);
      expect(body.methods.external.providers).toContainEqual(
        expect.objectContaining({
          id: 'wallet-vp',
          startMode: 'oauth_redirect',
        })
      );
    });

    it('should filter out disabled providers', async () => {
      const externalIdp = createMockExternalIdp({
        providers: [
          { id: 'ggl-123', name: 'Google', slug: 'google', enabled: true },
          { id: 'msft-789', name: 'Microsoft', slug: 'microsoft', enabled: false },
        ],
      });
      const { app, mockEnv } = createTestApp({ externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.providers).toHaveLength(1);
      expect(body.methods.external.providers[0].name).toBe('Google');
    });

    it('should return external login disabled when EXTERNAL_IDP fetch fails', async () => {
      const externalIdp = createMockExternalIdp({ shouldFail: true });
      const { app, mockEnv } = createTestApp({ externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.enabled).toBe(false);
      expect(body.methods.external.providers).toEqual([]);
    });

    it('should call EXTERNAL_IDP with tenant and forwarded request host', async () => {
      const externalIdp = createMockExternalIdp({
        providers: [{ id: 'ggl-123', name: 'Google', slug: 'google', enabled: true }],
      });
      const { app, mockEnv } = createTestApp({ externalIdp });

      await app.request(
        'https://first.test.authrim.com/api/auth/authentication-methods',
        { method: 'GET' },
        mockEnv
      );

      expect(externalIdp.fetch).toHaveBeenCalledWith(
        'https://external-idp/api/external/providers',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Accept: 'application/json',
            'X-Tenant-Id': 'default',
            'X-Authrim-Forwarded-Host': 'first.test.authrim.com',
            'X-Forwarded-Host': 'first.test.authrim.com',
            'X-Forwarded-Proto': 'https',
          }),
        })
      );
    });

    it('should use the public external-provider discovery surface', async () => {
      const externalIdp = createMockExternalIdp({
        providers: [{ id: 'ggl-123', name: 'Google', slug: 'google', enabled: true }],
      });
      const { app, mockEnv } = createTestApp({ externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.methods.external.enabled).toBe(true);
      expect(body.methods.external.providers).toHaveLength(1);
    });

    it('should skip bridge provider discovery when external provider usage is explicitly empty', async () => {
      const externalIdp = createMockExternalIdp({
        providers: [{ id: 'ggl-123', name: 'Google', slug: 'google', enabled: true }],
      });
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.external_provider_usage': [],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(externalIdp.fetch).not.toHaveBeenCalled();
      expect(body.methods.external.enabled).toBe(false);
      expect(body.methods.external.providers).toEqual([]);
    });
  });

  // ===========================================================================
  // The sign-up page and the prompt=create prediction
  // ===========================================================================

  describe('providers offered for sign-up match the prompt=create prediction', () => {
    type Bridge = { id: string; slug?: string; enabled?: boolean };
    const named = (id: string, slug?: string, enabled = true): Bridge => ({ id, slug, enabled });
    const usageOf = (...entries: Array<Record<string, unknown>>) => entries;
    const allOff = {
      loginEnabled: false,
      signupEnabled: false,
      reauthEnabled: false,
      accountLinkEnabled: false,
    };

    const many = Array.from({ length: 22 }, (_, i) => named(`prov-${i}`, `slug-${i}`));
    const cases: Array<[string, Bridge[], unknown]> = [
      ['no saved usage', [named('a', 'alpha'), named('b', 'beta')], undefined],
      ['no saved usage, providers without a slug', [named('a'), named('b')], undefined],
      ['an empty list', [named('a', 'alpha')], []],
      ['an empty text', [named('a', 'alpha')], ''],
      ['a text that is not JSON', [named('a', 'alpha')], 'not json'],
      [
        'a text holding a list',
        [named('a', 'alpha')],
        JSON.stringify(usageOf({ providerId: 'a', signupEnabled: true })),
      ],
      [
        'a value that is not a list',
        [named('a', 'alpha')],
        { providerId: 'a', signupEnabled: false },
      ],
      [
        'sign-up off by provider id',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf({ providerId: 'a', loginEnabled: true, signupEnabled: false }),
      ],
      [
        'sign-up off by provider id, on for the other',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf(
          { providerId: 'a', loginEnabled: true, signupEnabled: false },
          { providerId: 'b', loginEnabled: false, signupEnabled: true }
        ),
      ],
      [
        'sign-up off by an older entry naming the slug',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf({ id: 'alpha', loginEnabled: true, signupEnabled: 'false' }),
      ],
      [
        'sign-up off by an older entry naming the id of a provider without a slug',
        [named('a'), named('b')],
        usageOf({ id: 'a', loginEnabled: true, signupEnabled: false }),
      ],
      [
        "another provider's entry that once had the slug",
        [named('a', 'alpha')],
        usageOf({ id: 'alpha', providerId: 'old', ...allOff }),
      ],
      [
        'every use of the only entry off',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf({ providerId: 'a', ...allOff }),
      ],
      [
        'sign-up on in an entry whose other uses are off',
        [named('a', 'alpha')],
        usageOf({ providerId: 'a', ...allOff, signupEnabled: true }),
      ],
      [
        'only a SAML entry',
        [named('a', 'alpha')],
        usageOf({ id: 'saml:x', loginEnabled: true, signupEnabled: true }),
      ],
      [
        'two entries for one provider, on then off (the page keeps the last)',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf(
          { providerId: 'a', loginEnabled: true, signupEnabled: true },
          { providerId: 'a', loginEnabled: true, signupEnabled: false }
        ),
      ],
      [
        'two entries for one provider, both on',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf(
          { providerId: 'a', loginEnabled: true, signupEnabled: true },
          { providerId: 'a', loginEnabled: false, signupEnabled: true }
        ),
      ],
      [
        'two entries for one provider, both off',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf(
          { providerId: 'a', loginEnabled: true, signupEnabled: false },
          { providerId: 'a', loginEnabled: true, signupEnabled: false }
        ),
      ],
      [
        'two older entries for one slug, on then off',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf(
          { id: 'alpha', loginEnabled: true, signupEnabled: true },
          { id: 'alpha', loginEnabled: true, signupEnabled: false }
        ),
      ],
      [
        'an entry by provider id off, an older entry by slug on',
        [named('a', 'alpha'), named('b', 'beta')],
        usageOf(
          { providerId: 'a', loginEnabled: true, signupEnabled: false },
          { id: 'alpha', loginEnabled: true, signupEnabled: true }
        ),
      ],
      ['a disabled provider', [named('a', 'alpha', false), named('b', 'beta')], undefined],
      ['more providers than the page lists', many, undefined],
      [
        'more providers than the page lists, the last one named',
        many,
        usageOf({ providerId: 'prov-21', loginEnabled: true, signupEnabled: true }),
      ],
    ];

    it.each(cases)('%s', async (_label, bridge, usage) => {
      const externalIdp = createMockExternalIdp({
        providers: bridge.map((p) => ({
          id: p.id,
          name: `Provider ${p.id}`,
          slug: p.slug,
          providerType: 'oidc',
          enabled: p.enabled,
        })),
      });
      const document: Record<string, unknown> = {};
      if (usage !== undefined) {
        document['authentication-methods.external_provider_usage'] = usage;
      }
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify(document),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;
      // What the sign-up page lists: the screen's own filter (ar-login-ui signup page).
      const shown: string[] = body.methods.external.providers
        .filter((p: any) => p.signupEnabled ?? p.enabled !== false)
        .map((p: any) => p.id);
      const screenOffersExternal = body.methods.external.enabled && shown.length > 0;

      // The prediction for the same tenant, with every provider able to create accounts, so it
      // answers only "does the page offer it".
      const predict = () =>
        externalSignupProviderIds({
          authenticationMethods: document,
          providers: bridge.map((p) => ({
            id: p.id,
            slug: p.slug ?? null,
            enabled: p.enabled !== false,
            jitProvisioning: true,
          })),
          jit: { enabled: true, allowedProviderIds: null },
        }).map((id) => bridge.find((p) => p.id === id)?.slug ?? id);

      if (!Array.isArray(usage) && typeof usage === 'object' && usage !== null) {
        // Saved usage that is neither a list nor text: the page still lists the providers, but
        // the prediction cannot understand it and refuses (prompt=create is then ignored).
        expect(predict).toThrow();
        return;
      }
      const predicted = predict();
      expect(predicted).toEqual(shown);
      expect(predicted.length > 0).toBe(screenOffersExternal);
    });
  });

  describe('contradicting entries for one provider', () => {
    // The bridge takes the first entry that applies, the page the last one saved for the same
    // key. The prediction cannot tell which the page shows, so it counts neither provider: it
    // may be stricter than the page, never looser.
    it.each([
      [
        'off then on (by provider id)',
        [
          { providerId: 'a', loginEnabled: true, signupEnabled: false },
          { providerId: 'a', loginEnabled: true, signupEnabled: true },
        ],
      ],
      [
        'on by provider id, off by an older entry naming the slug',
        [
          { providerId: 'a', loginEnabled: true, signupEnabled: true },
          { id: 'alpha', loginEnabled: true, signupEnabled: false },
        ],
      ],
      [
        'on by an older entry naming the slug, off by one naming the id of a provider with a slug',
        [
          { id: 'alpha', loginEnabled: true, signupEnabled: true },
          { id: 'a', loginEnabled: true, signupEnabled: false },
        ],
      ],
    ])('the prediction counts nothing the page might hide: %s', async (_label, usage) => {
      const externalIdp = createMockExternalIdp({
        providers: [{ id: 'a', name: 'A', slug: 'alpha', providerType: 'oidc' }],
      });
      const document = { 'authentication-methods.external_provider_usage': usage };
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify(document),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;
      const shown: string[] = body.methods.external.providers
        .filter((p: any) => p.signupEnabled ?? p.enabled !== false)
        .map((p: any) => p.id);
      const predicted = externalSignupProviderIds({
        authenticationMethods: document,
        providers: [{ id: 'a', slug: 'alpha', enabled: true, jitProvisioning: true }],
        jit: { enabled: true, allowedProviderIds: null },
      });

      // Contradicting entries: not counted, whichever the page shows.
      expect(predicted).toEqual([]);
      // And never the other way round: nothing predicted that the page hides.
      for (const id of predicted) expect(shown).toContain(id === 'a' ? 'alpha' : id);
    });
  });

  describe('where the page and the bridge read a saved usage entry differently', () => {
    it('the prediction refuses a provider the page still lists (the safe side)', async () => {
      // An older entry naming the provider's id while the provider has a slug: the page matches
      // it by slug only and keeps the provider; the bridge (and the prediction) match both ids,
      // so the bridge would refuse the sign-up.
      const externalIdp = createMockExternalIdp({
        providers: [{ id: 'uuid-1', name: 'Corp', slug: 'corp', providerType: 'oidc' }],
      });
      const document = {
        'authentication-methods.external_provider_usage': [
          { id: 'uuid-1', loginEnabled: true, signupEnabled: false },
        ],
      };
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify(document),
      });
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;
      const shown = body.methods.external.providers.map((p: any) => p.id);
      const predicted = externalSignupProviderIds({
        authenticationMethods: document,
        providers: [{ id: 'uuid-1', slug: 'corp', enabled: true, jitProvisioning: true }],
        jit: { enabled: true, allowedProviderIds: null },
      });

      expect(shown).toEqual(['corp']);
      expect(predicted).toEqual([]);
    });
  });

  // ===========================================================================
  // All methods disabled → 503
  // ===========================================================================

  describe('no methods available', () => {
    it('should return 503 when all methods are disabled', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.enabled': false,
          'authentication-methods.email_otp.enabled': false,
        }),
      });
      // No EXTERNAL_IDP → no external login
      const { app, mockEnv } = createTestApp({ settingsKV, externalIdp: null });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      expect(res.status).toBe(503);
      const body = (await res.json()) as any;

      expect(body.error.code).toBe('NO_AUTHENTICATION_METHOD_AVAILABLE');
      expect(body.error.message).toBeDefined();
    });

    it('should log a warning when no methods are available', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:authentication-methods': JSON.stringify({
          'authentication-methods.passkey.enabled': false,
          'authentication-methods.email_otp.enabled': false,
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      expect(mockLogger.warn).toHaveBeenCalledWith('No authentication method available', {});
    });
  });

  // ===========================================================================
  // UI config from settings-v2 (AUTHRIM_CONFIG KV)
  // ===========================================================================

  describe('UI config from settings-v2', () => {
    it('expands the legacy default locale set to include newly supported locales', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.supported_locales': 'en,ja,zh-CN,zh-TW,es,pt,fr,de,ko,ru,id',
          'login-ui.default_locale': 'en',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.ui.supportedLocales).toEqual([
        'am',
        'ar',
        'bn',
        'zh-CN',
        'zh-TW',
        'en',
        'fr',
        'de',
        'hi',
        'id',
        'it',
        'ja',
        'ko',
        'pl',
        'pt',
        'ru',
        'es',
        'sw',
        'th',
        'tr',
        'vi',
      ]);
      expect(body.ui.defaultLocale).toBe('en');
      expect(body.ui.primaryLocales).toEqual(['en', 'zh-CN', 'hi', 'es', 'ar', 'fr']);
      expect(body.ui.showEnglishLanguageNames).toBe(false);
    });

    it('inherits platform language settings when tenant settings are absent', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.supported_locales': 'en,de',
          'login-ui.default_locale': 'de',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.ui.supportedLocales).toEqual(['en', 'de']);
      expect(body.ui.defaultLocale).toBe('de');
      expect(body.ui.primaryLocales).toEqual([]);
    });

    it.each(['hsl(220 80% 50%)', '#a1b2c3d4', 'yellow', 'rgb(300, 0, 0)', 'rgb(10%, 0%, 0%)'])(
      'falls back to the platform accent when the tenant accent %s is not one the pages apply',
      async (tenantAccent) => {
        const settingsKV = createMockKV({
          'settings:platform:login-ui': JSON.stringify({ 'login-ui.accent_color': '#2563eb' }),
          'settings:tenant:default:login-ui': JSON.stringify({
            'login-ui.accent_color': tenantAccent,
          }),
        });
        const { app, mockEnv } = createTestApp({ settingsKV });

        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        const body = (await res.json()) as any;

        expect(res.status).toBe(200);
        expect(body.ui.pageTemplate.accentColor).toBe('#2563eb');
      }
    );

    it('serves the bars, link and dark colours, dropping colours the pages would not apply', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.theme': 'auto',
          'login-ui.link_color': 'rgb(100%, 0%, 0%)',
          'login-ui.brand_panel_background_color': '#090d1e61',
          'login-ui.theme_toggle_background_color': '#111111',
          'login-ui.language_select_background_color': 'url(x)',
          'login-ui.header_background_color': '#1f2a44',
          'login-ui.footer_text_color': 'rgba(10, 20, 30, 0.5)',
          'login-ui.header_align': 'center',
          'login-ui.footer_align': 'nowhere',
          'login-ui.topbar_position': 'header_right',
          'login-ui.dark_colors': JSON.stringify({
            accent: '#93aef2',
            brand_panel_background: '#01020380',
            theme_toggle_background: '#eeeeee',
            language_select_background: '#222222',
            link: 'red',
          }),
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = await res.json<{ ui: { pageTemplate: Record<string, unknown> } }>();

      expect(res.status).toBe(200);
      expect(body.ui.pageTemplate).toMatchObject({
        linkColor: '',
        brandPanelBackgroundColor: '#090d1e61',
        themeToggleBackgroundColor: '#111111',
        languageSelectBackgroundColor: '',
        headerBackgroundColor: '#1f2a44',
        footerTextColor: 'rgba(10, 20, 30, 0.5)',
        headerAlign: 'center',
        footerAlign: 'center',
        topbarPosition: 'header_right',
        darkColors: {
          accent: '#93aef2',
          brand_panel_background: '#01020380',
          theme_toggle_background: '#eeeeee',
          language_select_background: '#222222',
        },
      });
    });

    it('serves the light colours of a tenant fixed to dark mode as its dark ones until it has a dark set', async () => {
      const request = async (settings: Record<string, string>) => {
        const settingsKV = createMockKV({
          'settings:tenant:default:login-ui': JSON.stringify({
            'login-ui.theme': 'dark',
            'login-ui.background_color': '#101820',
            'login-ui.accent_color': '#ff8800',
            'login-ui.title_color': 'white',
            ...settings,
          }),
        });
        const { app, mockEnv } = createTestApp({ settingsKV });
        const res = await app.request(
          '/api/auth/authentication-methods',
          { method: 'GET' },
          mockEnv
        );
        const body = await res.json<{ ui: { pageTemplate: { darkColors: unknown } } }>();
        return body.ui.pageTemplate.darkColors;
      };
      // No dark set yet: the colours it set, as they are served, are its dark ones.
      expect(await request({})).toEqual({
        background: '#101820',
        accent: '#ff8800',
        title: 'white',
      });
      // A dark set of its own, even an empty one: the light colours stay light.
      expect(await request({ 'login-ui.dark_colors': '' })).toEqual({});
      expect(await request({ 'login-ui.theme': 'auto' })).toEqual({});
    });

    it('carries the light colours over once, from the scope that sets them', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.theme': 'dark',
          'login-ui.background_color': '#111111',
        }),
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.background_color': '#222222',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = await res.json<{ ui: { pageTemplate: { darkColors: unknown } } }>();
      expect(body.ui.pageTemplate.darkColors).toEqual({ background: '#222222' });
    });

    it('keeps a dark set written at the platform, even an empty one', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.theme': 'dark',
          'login-ui.dark_colors': '',
        }),
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.background_color': '#222222',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = await res.json<{ ui: { pageTemplate: { darkColors: unknown } } }>();
      expect(body.ui.pageTemplate.darkColors).toEqual({});
    });

    it('keeps a tenant accent the pages apply over the platform accent', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({ 'login-ui.accent_color': '#2563eb' }),
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.accent_color': 'rgba(22, 163, 74, 0.5)',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.ui.pageTemplate.accentColor).toBe('rgba(22, 163, 74, 0.5)');
    });

    it('preserves manually configured primary languages instead of recalculating them', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.primary_locales': ['pl', 'ja'],
          'login-ui.show_english_language_names': true,
        }),
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.brand_name': 'Tenant Brand',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.ui.primaryLocales).toEqual(['ja', 'pl']);
      expect(body.ui.showEnglishLanguageNames).toBe(true);
    });

    it('preserves an explicit zero-primary-language selection', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.primary_locales': [],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.ui.primaryLocales).toEqual([]);
    });

    it('does not expose disabled configured languages as primary languages', async () => {
      const settingsKV = createMockKV({
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.supported_locales': 'en,ja,zh-CN,zh-TW,es,pt,fr,de,ko,ru,ar',
          'login-ui.primary_locales': ['pl', 'en'],
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.ui.primaryLocales).toEqual(['en']);
    });

    it('applies client Login UI overrides for DCR-generated client identifiers', async () => {
      const clientId = `client_${'a'.repeat(128)}`;
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.brand_name': 'Tenant App',
        }),
        [`settings:client:default:${clientId}:login-ui`]: JSON.stringify({
          'login-ui.brand_name': 'DCR Client App',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request(
        `/api/auth/authentication-methods?client_id=${encodeURIComponent(clientId)}`,
        { method: 'GET' },
        mockEnv
      );
      const body = (await res.json()) as any;

      expect(res.status).toBe(200);
      expect(body.ui.branding.brandName).toBe('DCR Client App');
    });

    it('should use settings-v2 KV values when available', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.theme': 'dark',
          'login-ui.variant': 'navy',
          'login-ui.template': 'split',
          'login-ui.palette': 'swiss-grid',
          'login-ui.theme_fixed': true,
          'login-ui.form_area_color': '#ffffff80',
          'login-ui.form_frame': 'card',
          'login-ui.header_name': 'My App Console',
          'login-ui.brand_panel_logo_display': 'text',
          'login-ui.background_image_opacity': 35,
          'login-ui.brand_panel_image_url': 'https://example.com/brand.jpg',
          'login-ui.brand_panel_image_opacity': 55,
          'login-ui.font_family': 'mono',
          'login-ui.font_scale': 'spacious',
          'login-ui.background_color': '#0b1220',
          'login-ui.accent_color': '#336699',
          'login-ui.title_color': '#111827',
          'login-ui.text_color': '#1f2937',
          'login-ui.copy_color': '#4b5563',
          'login-ui.logo_layout': 'row',
          'login-ui.logo_display': 'image',
          'login-ui.brand_panel_title': 'Secure access',
          'login-ui.brand_panel_text': 'Use your organization account.',
          'login-ui.header_enabled': false,
          'login-ui.subtitle_enabled': false,
          'login-ui.footer_enabled': false,
          'login-ui.powered_by_enabled': false,
          'login-ui.auth_switch_link_enabled': false,
          'login-ui.topbar_position': 'bottom_right',
          'login-ui.theme_toggle_enabled': false,
          'login-ui.language_select_enabled': true,
          'login-ui.language_switcher_position': 'top_right',
          'login-ui.header_style': 'bar',
          'login-ui.footer_style': 'bar',
          'login-ui.split_frame': 'card',
          'login-ui.split_panel_side': 'right',
          'login-ui.split_panel_width': 'narrow',
          'login-ui.split_background_mode': 'panel',
          'login-ui.login_panel_background_color': '#223344',
          'login-ui.login_panel_background_gradient_color': '#445566',
          'login-ui.login_panel_background_opacity': 42,
          'login-ui.brand_content_mode': 'logo',
          'login-ui.brand_position': 'bottom',
          'login-ui.brand_align': 'center',
          'login-ui.brand_name': 'My App',
          'login-ui.logo_url': 'https://example.com/logo.png',
          'login-ui.favicon_url': 'https://example.com/favicon.ico',
          'login-ui.thumbnail_url': 'https://example.com/thumb.webp',
          'login-ui.supported_locales': 'en,ja,fr',
          'login-ui.default_locale': 'fr',
          'login-ui.background_image_url': 'https://example.com/bg.jpg',
          'login-ui.login_panel_background_image_url': 'https://example.com/panel.jpg',
          'login-ui.custom_css': '.auth-page { background: #fff; }',
          'login-ui.header_text': 'Welcome',
          'login-ui.text_localizations': JSON.stringify({
            en: {
              tagline: '  Identity at every edge  ',
              loginTitle: '  Sign in to Example  ',
              registrationTitle: 'Create an Example account',
              accountTitle: 'Your Example account',
              brandPanelTitle: 'Welcome back',
              brandPanelText: '   ',
              unsupportedField: 'Ignored',
            },
            ja: { tagline: 'あらゆる場所のアイデンティティ', footerText: 'Authrim提供' },
            fr: { tagline: '   ' },
            unsupported: { tagline: 'Ignored' },
          }),
          'login-ui.footer_text': '© 2025 My App',
          'login-ui.footer_links': JSON.stringify([
            { label: 'Privacy', url: 'https://example.com/privacy' },
          ]),
          'login-ui.custom_blocks': JSON.stringify([
            { position: 'above-form', type: 'text', content: 'Hello' },
          ]),
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.ui.theme).toBe('dark');
      // The colour variants are gone: a value stored before is not served.
      expect(body.ui).not.toHaveProperty('variant');
      expect(body.ui.branding.brandName).toBe('My App');
      expect(body.ui.branding.logoUrl).toBe('https://example.com/logo.png');
      expect(body.ui.branding.faviconUrl).toBe('https://example.com/favicon.ico');
      expect((body as { ui: ServedLoginUi }).ui.themeFixed).toBe(true);
      expect((body as { ui: ServedLoginUi }).ui.branding.headerName).toBe('My App Console');
      expect(body.ui.themeTemplate).toBe('fullbleed-glass');
      expect(body.ui.pageTemplate).toMatchObject({
        template: 'split',
        palette: 'swiss-grid',
        layout: 'split_panel',
        formAreaColor: '#ffffff80',
        formFrame: 'card',
        brandPanelLogoDisplay: 'text',
        fontFamily: 'mono',
        fontScale: 'spacious',
        backgroundColor: '#0b1220',
        accentColor: '#336699',
        titleColor: '#111827',
        textColor: '#1f2937',
        copyColor: '#4b5563',
        logoLayout: 'row',
        logoDisplay: 'image',
        brandPanelTitle: 'Secure access',
        brandPanelText: 'Use your organization account.',
        headerEnabled: false,
        subtitleEnabled: false,
        footerEnabled: false,
        poweredByEnabled: false,
        authSwitchLinkEnabled: false,
        topbarPosition: 'bottom_right',
        themeToggleEnabled: false,
        languageSelectEnabled: true,
        languageSwitcherPosition: 'top_right',
        headerStyle: 'bar',
        footerStyle: 'bar',
        splitFrame: 'card',
        splitPanelSide: 'right',
        splitPanelWidth: 'narrow',
        splitBackgroundMode: 'panel',
        loginPanelBackgroundColor: '#223344',
        loginPanelBackgroundGradientColor: '#445566',
        loginPanelBackgroundOpacity: 42,
        brandContentMode: 'logo',
        brandPosition: 'bottom',
        brandAlign: 'center',
      });
      expect(body.ui.supportedLocales).toEqual(['en', 'ja', 'fr']);
      expect(body.ui.defaultLocale).toBe('fr');
      expect(body.ui.appearance.backgroundImageUrl).toBe('https://example.com/bg.jpg');
      expect((body as { ui: ServedLoginUi }).ui.appearance.backgroundImageOpacity).toBe(35);
      expect((body as { ui: ServedLoginUi }).ui.appearance.brandPanelImageUrl).toBe(
        'https://example.com/brand.jpg'
      );
      expect((body as { ui: ServedLoginUi }).ui.appearance.brandPanelImageOpacity).toBe(55);
      expect(body.ui.appearance.loginPanelBackgroundImageUrl).toBe('https://example.com/panel.jpg');
      expect(body.ui.appearance.thumbnailUrl).toBe('https://example.com/thumb.webp');
      expect(body.ui.appearance.customCss).toBe('.auth-page { background: #fff; }');
      expect(body.ui.appearance.headerText).toBe('Welcome');
      expect(body.ui.appearance.textLocalizations).toEqual({
        en: {
          tagline: 'Identity at every edge',
          loginTitle: 'Sign in to Example',
          registrationTitle: 'Create an Example account',
          accountTitle: 'Your Example account',
          brandPanelTitle: 'Welcome back',
          brandPanelText: '',
        },
        ja: { tagline: 'あらゆる場所のアイデンティティ', footerText: 'Authrim提供' },
        fr: { tagline: '' },
      });
      expect(body.ui.appearance.footerText).toBe('© 2025 My App');
      expect(body.ui.appearance.footerLinks).toEqual([
        { label: 'Privacy', url: 'https://example.com/privacy' },
      ]);
      expect(body.ui.appearance.customBlocks).toEqual([
        { position: 'above-form', type: 'text', content: 'Hello' },
      ]);
    });

    it('no longer reads the older system_settings.loginUI', async () => {
      const settingsKV = createMockKV({
        system_settings: JSON.stringify({
          general: { siteName: 'Legacy App', logoUrl: 'https://legacy.com/logo.png' },
          loginUI: { theme: 'dark', variant: 'slate', supportedLocales: ['en'] },
          advanced: { passkeyEnabled: false, magicLinkEnabled: true },
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      // The older values are imported (and reported for each tenant to set), not read here.
      expect(body.ui.branding.brandName).not.toBe('Legacy App');
      expect(body.ui.branding.logoUrl).not.toBe('https://legacy.com/logo.png');
      expect(body.ui.supportedLocales).not.toEqual(['en']);
      expect(body.methods.passkey.enabled).toBe(true);
      expect(body.methods.emailCode.enabled).toBe(false);
    });

    it("uses the tenant's Login UI settings", async () => {
      const settingsKV = createMockKV({
        system_settings: JSON.stringify({
          general: { siteName: 'Legacy App' },
          loginUI: { theme: 'light', variant: 'beige' },
        }),
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.theme': 'dark',
          'login-ui.variant': 'navy',
          'login-ui.brand_name': 'Settings V2 App',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      const body = (await res.json()) as any;

      expect(body.ui.theme).toBe('dark');
      // The colour variants are gone: a value stored before is not served.
      expect(body.ui).not.toHaveProperty('variant');
      expect(body.ui.branding.brandName).toBe('Settings V2 App');
    });
  });

  // ===========================================================================
  // Template / palette / theme parity fields
  // ===========================================================================

  describe('Login UI template, palette and theme parity', () => {
    async function getUi(
      tenantLoginUi: Record<string, unknown>,
      extra: Record<string, string> = {}
    ): Promise<ServedLoginUi> {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify(tenantLoginUi),
        ...extra,
      });
      const { app, mockEnv } = createTestApp({ settingsKV });
      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);
      expect(res.status).toBe(200);
      return (await res.json<{ ui: ServedLoginUi }>()).ui;
    }

    it.each(['standard', 'split', 'minimal'])('serves the template %s', async (template) => {
      const ui = await getUi({ 'login-ui.template': template });
      expect(ui.pageTemplate.template).toBe(template);
      expect(ui.pageTemplate.layout).toBe(template === 'split' ? 'split_panel' : 'centered_card');
    });

    it.each(['clean', 'classic', 'swiss-grid', 'glass', 'clear-glass'])(
      'serves the palette %s',
      async (palette) => {
        const ui = await getUi({ 'login-ui.palette': palette });
        expect(ui.pageTemplate.palette).toBe(palette);
      }
    );

    it.each([
      // An older Login UI build knows only the four old names: it gets the nearest one it has.
      ['classic', 'standard', 'classic'],
      ['clean', 'standard', 'clean'],
      ['clean', 'split', 'split-brand-panel'],
      ['swiss-grid', 'standard', 'fullbleed-glass'],
      ['glass', 'standard', 'clean'],
      ['glass', 'split', 'split-brand-panel'],
      ['clear-glass', 'standard', 'clean'],
      ['clear-glass', 'split', 'split-brand-panel'],
    ])(
      'sends the palette %s on the %s template as the old name %s',
      async (palette, template, legacy) => {
        const ui = await getUi({ 'login-ui.palette': palette, 'login-ui.template': template });
        expect(ui.themeTemplate).toBe(legacy);
      }
    );

    it.each(['neon', 'meridian', 'flat'])(
      'falls back to Clean for unsupported palette %s',
      async (palette) => {
        const ui = await getUi({ 'login-ui.template': 'fullbleed', 'login-ui.palette': palette });
        expect(ui.pageTemplate.template).toBe('standard');
        expect(ui.pageTemplate.palette).toBe('clean');
      }
    );

    it('never returns fullbleed_card as the layout', async () => {
      const ui = await getUi({ 'login-ui.page_layout': 'fullbleed_card' });
      expect(ui.pageTemplate.layout).toBe('centered_card');
      expect(ui.pageTemplate.template).toBe('standard');
    });

    it('derives the template from the deprecated page_layout only when template was never set', async () => {
      expect((await getUi({ 'login-ui.page_layout': 'split_panel' })).pageTemplate.template).toBe(
        'split'
      );
      expect((await getUi({ 'login-ui.page_layout': 'centered_card' })).pageTemplate.template).toBe(
        'standard'
      );
      const both = await getUi({
        'login-ui.page_layout': 'split_panel',
        'login-ui.template': 'minimal',
      });
      expect(both.pageTemplate.template).toBe('minimal');
    });

    it.each([
      ['classic', 'classic'],
      ['clean', 'clean'],
      ['split-brand-panel', 'clean'],
      // The old Full-bleed glass is Swiss Grid now; `glass` is a new palette.
      ['fullbleed-glass', 'swiss-grid'],
    ])(
      'derives the palette from the deprecated theme_template %s as %s',
      async (legacy, palette) => {
        expect((await getUi({ 'login-ui.theme_template': legacy })).pageTemplate.palette).toBe(
          palette
        );
      }
    );

    it('prefers the palette over the deprecated theme_template', async () => {
      const ui = await getUi({
        'login-ui.theme_template': 'classic',
        'login-ui.palette': 'clean',
      });
      expect(ui.pageTemplate.palette).toBe('clean');
    });

    it('inherits a platform template when the tenant sets nothing', async () => {
      const ui = await getUi(
        {},
        {
          'settings:platform:login-ui': JSON.stringify({
            'login-ui.template': 'minimal',
            'login-ui.palette': 'clean',
          }),
        }
      );
      expect(ui.pageTemplate.template).toBe('minimal');
      expect(ui.pageTemplate.palette).toBe('clean');
    });

    it('serves auto, light and dark as the theme mode and rejects other values', async () => {
      for (const mode of ['auto', 'light', 'dark']) {
        expect((await getUi({ 'login-ui.theme': mode })).theme).toBe(mode);
      }
      expect((await getUi({ 'login-ui.theme': 'sepia' })).theme).toBe('auto');
    });

    it('serves theme_fixed as a boolean and falls back for junk', async () => {
      const dark = { 'login-ui.theme': 'dark' };
      expect((await getUi({ ...dark, 'login-ui.theme_fixed': true })).themeFixed).toBe(true);
      expect((await getUi({ ...dark, 'login-ui.theme_fixed': 'true' })).themeFixed).toBe(true);
      expect((await getUi({ ...dark, 'login-ui.theme_fixed': 'yes' })).themeFixed).toBe(false);
    });

    it('fixes only a light or dark mode: theme_fixed is ignored while the theme is auto', async () => {
      expect((await getUi({ 'login-ui.theme_fixed': true })).themeFixed).toBe(false);
      expect(
        (await getUi({ 'login-ui.theme': 'auto', 'login-ui.theme_fixed': true })).themeFixed
      ).toBe(false);
      expect(
        (await getUi({ 'login-ui.theme': 'light', 'login-ui.theme_fixed': true })).themeFixed
      ).toBe(true);
    });

    it('serves form_frame, full unless the card is chosen, and full for junk', async () => {
      expect((await getUi({})).pageTemplate.formFrame).toBe('full');
      expect((await getUi({ 'login-ui.form_frame': 'card' })).pageTemplate.formFrame).toBe('card');
      expect((await getUi({ 'login-ui.form_frame': 'full' })).pageTemplate.formFrame).toBe('full');
      expect((await getUi({ 'login-ui.form_frame': 'floating' })).pageTemplate.formFrame).toBe(
        'full'
      );
    });

    it('serves header_name and brand_panel_logo_display', async () => {
      const ui = await getUi({
        'login-ui.header_name': '  Console  ',
        'login-ui.brand_panel_logo_display': 'hidden',
      });
      expect(ui.branding.headerName).toBe('Console');
      expect(ui.pageTemplate.brandPanelLogoDisplay).toBe('hidden');
      const junk = await getUi({ 'login-ui.brand_panel_logo_display': 'sideways' });
      expect(junk.pageTemplate.brandPanelLogoDisplay).toBe('inherit');
    });

    it.each(['form_bottom_left', 'form_bottom_center', 'form_bottom_right'])(
      'serves the topbar position %s',
      async (position) => {
        expect(
          (await getUi({ 'login-ui.topbar_position': position })).pageTemplate.topbarPosition
        ).toBe(position);
      }
    );

    it('bounds the image opacities to 0-100 and falls back for junk', async () => {
      const high = await getUi({
        'login-ui.background_image_opacity': 250,
        'login-ui.brand_panel_image_opacity': -5,
      });
      expect(high.appearance.backgroundImageOpacity).toBe(100);
      expect(high.appearance.brandPanelImageOpacity).toBe(0);
      const text = await getUi({ 'login-ui.background_image_opacity': '40' });
      expect(text.appearance.backgroundImageOpacity).toBe(40);
      const junk = await getUi({
        'login-ui.background_image_opacity': 'lots',
        'login-ui.brand_panel_image_opacity': null,
      });
      expect(junk.appearance.backgroundImageOpacity).toBe(100);
      expect(junk.appearance.brandPanelImageOpacity).toBe(100);
    });

    it('ignores an inherited property name as the deprecated theme_template', async () => {
      for (const legacy of ['constructor', 'toString', '__proto__']) {
        const ui = await getUi({ 'login-ui.theme_template': legacy });
        expect(ui.pageTemplate.palette, legacy).toBe('clean');
      }
    });

    it('treats an empty or blank opacity as unset and keeps the inherited value', async () => {
      const inherited = {
        'settings:platform:login-ui': JSON.stringify({
          'login-ui.background_image_opacity': 80,
          'login-ui.brand_panel_image_opacity': 70,
        }),
      };
      for (const blank of ['', '   ']) {
        const ui = await getUi(
          {
            'login-ui.background_image_opacity': blank,
            'login-ui.brand_panel_image_opacity': blank,
          },
          inherited
        );
        expect(ui.appearance.backgroundImageOpacity, JSON.stringify(blank)).toBe(80);
        expect(ui.appearance.brandPanelImageOpacity, JSON.stringify(blank)).toBe(70);
      }
    });

    it('validates the brand panel image URL like the other image URLs', async () => {
      const valid = await getUi({ 'login-ui.brand_panel_image_url': 'https://example.com/a.png' });
      expect(valid.appearance.brandPanelImageUrl).toBe('https://example.com/a.png');
      const asset = '/api/assets/tenant_1/login-ui/panel-background/abc.webp';
      expect(
        (await getUi({ 'login-ui.brand_panel_image_url': asset })).appearance.brandPanelImageUrl
      ).toBe(asset);
      for (const bad of ['http://example.com/a.png', 'javascript:alert(1)', '/api/assets/x/../y']) {
        expect(
          (await getUi({ 'login-ui.brand_panel_image_url': bad })).appearance.brandPanelImageUrl
        ).toBeNull();
      }
    });

    it('accepts a shared background preset path for the images, and serves the grayscale flags', async () => {
      const preset = '/api/assets/presets/login-ui/backgrounds/nature/hatenohama-day.webp';
      const ui = await getUi({
        'login-ui.background_image_url': preset,
        'login-ui.brand_panel_image_url': preset,
        'login-ui.login_panel_background_image_url': preset,
        'login-ui.background_image_grayscale': true,
        'login-ui.brand_panel_image_grayscale': 'true',
      });
      expect(ui.appearance.backgroundImageUrl).toBe(preset);
      expect(ui.appearance.brandPanelImageUrl).toBe(preset);
      expect(ui.appearance.loginPanelBackgroundImageUrl).toBe(preset);
      expect(ui.appearance.backgroundImageGrayscale).toBe(true);
      expect(ui.appearance.brandPanelImageGrayscale).toBe(true);
      expect(ui.pageTemplate.loginPanelBackgroundGrayscale).toBe(false);
      expect(
        (
          await getUi({
            'login-ui.background_image_url': '/api/assets/presets/login-ui/backgrounds/x/../a.webp',
          })
        ).appearance.backgroundImageUrl
      ).toBeNull();
    });

    it('accepts 8-digit hex for the page colours and the form area colour', async () => {
      const ui = await getUi({
        'login-ui.background_color': '#0b122080',
        'login-ui.title_color': '#111827cc',
        'login-ui.text_color': '#1f2937FF',
        'login-ui.copy_color': '#4b556380',
        'login-ui.form_area_color': '#ffffff99',
      });
      expect(ui.pageTemplate).toMatchObject({
        backgroundColor: '#0b122080',
        titleColor: '#111827cc',
        textColor: '#1f2937FF',
        copyColor: '#4b556380',
        formAreaColor: '#ffffff99',
      });
    });

    it('drops malformed hex colours (5, 7 and 9 digits) and non-colours', async () => {
      const ui = await getUi({
        'login-ui.background_color': '#12345',
        'login-ui.title_color': '#1234567',
        'login-ui.text_color': '#123456789',
        'login-ui.form_area_color': 'url(x)',
      });
      expect(ui.pageTemplate).toMatchObject({
        backgroundColor: '',
        titleColor: '',
        textColor: '',
        formAreaColor: '',
      });
    });

    it('keeps the accent colour opaque-only', async () => {
      expect((await getUi({ 'login-ui.accent_color': '#336699' })).pageTemplate.accentColor).toBe(
        '#336699'
      );
      expect((await getUi({ 'login-ui.accent_color': '#abc' })).pageTemplate.accentColor).toBe(
        '#abc'
      );
      expect((await getUi({ 'login-ui.accent_color': '#336699cc' })).pageTemplate.accentColor).toBe(
        ''
      );
    });
  });

  // ===========================================================================
  // Error handling
  // ===========================================================================

  describe('error handling', () => {
    it('should gracefully handle KV read failure and return defaults', async () => {
      const settingsKV = {
        get: vi.fn(async () => {
          throw new Error('KV read failed');
        }),
      } as unknown as KVNamespace;
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      // Handler is resilient — KV failure falls back to defaults
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.methods.guest.enabled).toBe(false);
      expect(body.methods.passkey.enabled).toBe(true);
      expect(body.methods.emailCode.enabled).toBe(false);
    });

    it('should handle invalid JSON in system_settings gracefully', async () => {
      const settingsKV = createMockKV({
        system_settings: '{invalid json}',
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      // Should not crash — falls back to empty settings → defaults
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.methods.passkey.enabled).toBe(true);
      expect(body.methods.emailCode.enabled).toBe(false);
    });

    it('should handle invalid JSON in settings-v2 gracefully', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': '{bad json}',
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      // Should fall through to legacy → defaults
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.ui.theme).toBe('auto');
      // The colour variants are gone: a value stored before is not served.
      expect(body.ui).not.toHaveProperty('variant');
      expect(body.ui.appearance.footerLinks).toEqual([]);
      expect(body.ui.appearance.customBlocks).toEqual([]);
    });

    it('should handle invalid JSON in footer_links and custom_blocks gracefully', async () => {
      const settingsKV = createMockKV({
        'settings:tenant:default:login-ui': JSON.stringify({
          'login-ui.theme': 'dark',
          'login-ui.footer_links': '{not an array}',
          'login-ui.custom_blocks': 'invalid',
        }),
      });
      const { app, mockEnv } = createTestApp({ settingsKV });

      const res = await app.request('/api/auth/authentication-methods', { method: 'GET' }, mockEnv);

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.ui.theme).toBe('dark');
      expect(body.ui.appearance.footerLinks).toEqual([]);
      expect(body.ui.appearance.customBlocks).toEqual([]);
    });
  });
});
