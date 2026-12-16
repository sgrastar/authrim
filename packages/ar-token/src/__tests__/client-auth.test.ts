import { directFlowFixtureRow } from './helpers/direct-flow-fixture';
/**
 * Client Authentication Tests
 *
 * Tests all client authentication methods:
 * - client_secret_basic (HTTP Basic authentication)
 * - client_secret_post (credentials in request body)
 * - private_key_jwt (JWT signed with client's private key)
 * - fail-closed handling for legacy client_secret_jwt registrations
 * - none (public clients)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  computeIdentifier,
  openSubjectReference,
  RELEASE_APPROVAL_CLAIM,
  sealSubjectReference,
  type Env,
} from '@authrim/ar-lib-core';
import { AuthorizationCodeStore } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import {
  createMockEnv,
  createMockContext,
  createTestJWT,
  base64UrlEncode,
  parseJsonResponse,
  type MockEnv,
} from './helpers/mocks';

import {
  createConfidentialClient,
  createPublicClient,
  createPrivateKeyJwtClient,
  createM2MClient,
  createCIBAClient,
  createAuthCodeData,
  createClientCredentialsGrantRequest,
  type TestClientMetadata,
} from './helpers/fixtures';
import { evidenceRow, useEvidenceAdapter } from './helpers/identity-assurance';
import { issuanceFailureDatabase } from './helpers/identity-mapping-issuance-fixture';

const securityRegressionIt =
  process.env.AUTHRIM_SECURITY_REGRESSION_SUITE === 'true' ? it : it.skip;

// ============================================================================
// Module Mock Setup
// ============================================================================

// Define mocks inline in vi.hoisted to avoid import issues
const mocks = vi.hoisted(() => {
  const mockLoggerMethods = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const mockLogger = {
    module: vi.fn().mockReturnValue(mockLoggerMethods),
  };

  return {
    // The jtis the replay guard (DPoPJTIStore check-and-store) has recorded.
    replayJtis: new Set<string>(),
    // The RATE_LIMITER Durable Object: fixed-window records per key.
    rateLimitRecords: new Map<string, { count: number; resetAt: number; firstRequestAt: number }>(),
    // The sub an app's identity mapping gives its ID tokens (unset: the mapping as configured).
    mappedIdTokenSub: { value: undefined as string | undefined },
    // Logging
    mockLoggerMethods,
    mockLogger,
    mockGetLogger: vi.fn().mockReturnValue(mockLogger),
    mockCreateLogger: vi.fn().mockReturnValue(mockLogger),

    // Validation
    mockValidateGrantType: vi.fn().mockReturnValue({ valid: true }),
    mockValidateAuthCode: vi.fn().mockReturnValue({ valid: true }),
    mockValidateClientId: vi.fn().mockReturnValue({ valid: true }),
    mockValidateRedirectUri: vi.fn().mockReturnValue({ valid: true }),

    // Caching
    mockGetClientCached: vi.fn().mockResolvedValue(null),
    mockLoadTenantProfileCached: vi.fn().mockResolvedValue(null),
    mockGetProtocolSettingsCached: vi.fn().mockResolvedValue(null),
    mockGetChallengeStoreByChallengeId: vi.fn().mockResolvedValue({
      consumeChallengeRpc: vi.fn().mockRejectedValue(new Error('Artifact not found')),
    }),

    // Token operations
    mockCreateAccessToken: vi
      .fn()
      .mockResolvedValue({ token: 'mock-access-token', jti: 'at-jti-001' }),
    mockCreateIDToken: vi.fn().mockResolvedValue('mock-id-token'),
    mockCreateRefreshToken: vi
      .fn()
      .mockResolvedValue({ token: 'mock-refresh-token', jti: 'rt-jti-001' }),
    mockVerifyToken: vi.fn().mockResolvedValue({ valid: true, payload: {} }),
    mockParseToken: vi.fn().mockReturnValue({}),
    mockParseTokenHeader: vi.fn().mockReturnValue({ alg: 'RS256', kid: 'test-kid' }),
    mockGetIssuedIDTokenKeys: vi.fn().mockResolvedValue([]),
    mockImportIssuedTokenKey: vi.fn(),
    mockCalculateAtHash: vi.fn().mockResolvedValue('at-hash-value'),
    mockCalculateDsHash: vi.fn().mockResolvedValue('presented-ds-hash'),

    mockGuestContract: vi.fn<() => unknown>(),

    // Client authentication
    mockValidateClientAssertion: vi
      .fn()
      .mockResolvedValue({ valid: true, client_id: 'test-client' }),
    mockValidateJWTBearerAssertion: vi.fn(),
    mockParseTrustedIssuers: vi.fn(),
    mockVerifyClientSecretHash: vi.fn().mockReturnValue(true),
    mockParseBasicAuth: vi.fn().mockReturnValue({ success: false }),

    // DPoP
    mockExtractDPoPProof: vi.fn().mockReturnValue(null),
    mockValidateDPoPProof: vi.fn().mockResolvedValue({ valid: true, jkt: 'test-jkt' }),

    // Sharding
    mockParseShardedAuthCode: vi.fn().mockReturnValue(null),
    mockGetShardCount: vi.fn().mockResolvedValue(1),
    mockRemapShardIndex: vi.fn().mockImplementation((idx: number) => idx),
    mockBuildAuthCodeShardInstanceName: vi.fn().mockReturnValue('auth-code-0'),
    mockGenerateRegionAwareJti: vi.fn().mockResolvedValue({ jti: 'jti-region-001' }),

    // Database
    mockD1Adapter: vi.fn().mockReturnValue({
      query: vi.fn().mockResolvedValue([]),
      queryOne: vi.fn().mockResolvedValue(null),
      execute: vi.fn().mockResolvedValue({ success: true, rowsAffected: 1 }),
      transaction: vi.fn(async (fn: (adapter: unknown) => unknown) => fn(mocks.mockD1Adapter())),
      batch: vi.fn().mockResolvedValue([]),
      isHealthy: vi.fn().mockResolvedValue({ healthy: true, latencyMs: 0, type: 'mock' }),
      getType: vi.fn().mockReturnValue('mock'),
      close: vi.fn().mockResolvedValue(undefined),
    }),
    mockAdminAdapter: {
      query: vi.fn().mockResolvedValue([]),
      queryOne: vi.fn().mockResolvedValue(null),
      execute: vi.fn().mockResolvedValue({ success: true, rowsAffected: 1 }),
      transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          query: vi.fn().mockResolvedValue([]),
          queryOne: vi.fn().mockResolvedValue(null),
          execute: vi.fn().mockResolvedValue({ success: true, rowsAffected: 1 }),
        })
      ),
      batch: vi.fn().mockResolvedValue([]),
      isHealthy: vi.fn().mockResolvedValue({ healthy: true, latencyMs: 0, type: 'mock' }),
      getType: vi.fn().mockReturnValue('mock'),
      close: vi.fn().mockResolvedValue(undefined),
    },
    mockRequireDedicatedAdminDatabaseAdapter: vi.fn(),

    // User
    mockGetCachedUserCore: vi.fn().mockResolvedValue(null),
    mockFindCanonicalRuntimeUserProjection: vi.fn(),
    mockFindCanonicalRuntimeAccount: vi.fn(),
    mockEnsureAccountAuthenticationState: vi.fn().mockResolvedValue({ lifecycle: 'active' }),

    // Native SSO
    mockDeviceSecretRepository: {
      validateAndUse: vi.fn().mockResolvedValue({ ok: false, reason: 'not_found' }),
      findByRawSecret: vi.fn().mockResolvedValue(null),
      createSecret: vi.fn().mockResolvedValue({ ok: false, reason: 'limit_exceeded' }),
      findByUserId: vi.fn().mockResolvedValue([]),
      revoke: vi.fn().mockResolvedValue(false),
    },
    mockDeviceInstallationRepository: {
      ensureForDeviceSecret: vi.fn().mockResolvedValue(null),
      ensureForNativeSSOTokenExchange: vi.fn().mockResolvedValue(null),
    },
    mockIsNativeSSOEnabled: vi.fn().mockResolvedValue(false),
    mockGetNativeSSOConfig: vi.fn().mockResolvedValue({
      enabled: true,
      deviceSecretTTLDays: 30,
      maxDeviceSecretsPerUser: 10,
      maxUseCountPerSecret: 10,
      maxSecretsBehavior: 'revoke_oldest',
      deviceSecretRotationPolicy: 'disabled',
      deviceSecretRotationOverlapSeconds: 0,
      rateLimit: {
        maxAttemptsPerMinute: 10,
        blockDurationMinutes: 1,
      },
      allowCrossClientNativeSSO: false,
    }),
    mockRecordDeviceSecretRouteHint: vi.fn().mockResolvedValue(undefined),
    mockResolveDeviceSecretRouteHint: vi.fn().mockResolvedValue(null),
    mockGetTenantMetadataContextFromHono: vi.fn().mockReturnValue(null),
    mockResolveAccountDataContextFromHono: vi.fn().mockResolvedValue(undefined),

    // RBAC / Policy
    mockGetIDTokenRBACClaims: vi.fn().mockResolvedValue({}),
    mockGetAccessTokenRBACClaims: vi.fn().mockResolvedValue({}),
    mockIsPolicyEmbeddingEnabled: vi.fn().mockResolvedValue(false),
    mockIsCustomClaimsEnabled: vi.fn().mockResolvedValue(false),
    mockIsIdLevelPermissionsEnabled: vi.fn().mockResolvedValue(false),
    mockGetEmbeddingLimits: vi.fn().mockReturnValue({ maxClaims: 50, maxSize: 4096 }),

    // Configuration
    mockResolveEffectiveSettings: vi.fn().mockResolvedValue({
      'oauth.access_token_expiry': 3600,
      'oauth.refresh_token_expiry': 86400 * 30,
    }),

    // Events
    mockPublishEvent: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    isReplayJtiRecorded: async (_env: unknown, input: { jti: string }) =>
      mocks.replayJtis.has(input.jti),
    recordReplayJti: async (_env: unknown, input: { jti: string }) => {
      if (mocks.replayJtis.has(input.jti)) return 'replayed';
      mocks.replayJtis.add(input.jti);
      return 'recorded';
    },
    loadClientContractCached: (...args: Parameters<typeof actual.loadClientContractCached>) => {
      const override = mocks.mockGuestContract();
      return override === undefined
        ? actual.loadClientContractCached(...args)
        : Promise.resolve(override as Awaited<ReturnType<typeof actual.loadClientContractCached>>);
    },
    mapIDTokenClaims: async (...args: Parameters<typeof actual.mapIDTokenClaims>) => {
      const mapped = await actual.mapIDTokenClaims(...args);
      const sub = mocks.mappedIdTokenSub.value;
      return sub && mapped.ok ? { ok: true as const, claims: { ...mapped.claims, sub } } : mapped;
    },
    ensureAccountAuthenticationState: mocks.mockEnsureAccountAuthenticationState,
    // A0 grant admission: allowed with no epoch; Tier 2 reads no epoch (bound 1).
    admitGrant: vi.fn(async () => ({ outcome: 'allow', revokedAfterMs: null })),
    tier2BoundMs: vi.fn(async () => ({ kind: 'bound', ms: 1 })),
    findCanonicalAccountAuthenticationState: vi.fn(async (_adapter, _tenantId, userId) => ({
      userId,
      accountType: 'user',
      lifecycle: 'active',
      sourceVersionMs: 1_000,
    })),
    getLogger: mocks.mockGetLogger,
    createLogger: mocks.mockCreateLogger,
    validateGrantType: mocks.mockValidateGrantType,
    validateAuthCode: mocks.mockValidateAuthCode,
    validateClientId: mocks.mockValidateClientId,
    validateRedirectUri: mocks.mockValidateRedirectUri,
    getClientCached: mocks.mockGetClientCached,
    loadTenantProfileCached: mocks.mockLoadTenantProfileCached,
    getProtocolSettingsCached: async (...args: unknown[]) => ({
      fapi: {},
      oidc: {},
      security: {},
      ...((await mocks.mockGetProtocolSettingsCached(...args)) ?? {}),
    }),
    getChallengeStoreByChallengeId: mocks.mockGetChallengeStoreByChallengeId,
    createAccessToken: mocks.mockCreateAccessToken,
    createIDToken: mocks.mockCreateIDToken,
    createRefreshToken: mocks.mockCreateRefreshToken,
    verifyToken: mocks.mockVerifyToken,
    parseToken: mocks.mockParseToken,
    parseTokenHeader: mocks.mockParseTokenHeader,
    getIssuedIDTokenKeys: mocks.mockGetIssuedIDTokenKeys,
    importIssuedTokenKey: mocks.mockImportIssuedTokenKey,
    calculateAtHash: mocks.mockCalculateAtHash,
    calculateDsHash: mocks.mockCalculateDsHash,
    validateJWTBearerAssertion: mocks.mockValidateJWTBearerAssertion,
    parseTrustedIssuers: mocks.mockParseTrustedIssuers,
    validateClientAssertion: mocks.mockValidateClientAssertion,
    verifyClientSecretHash: mocks.mockVerifyClientSecretHash,
    parseBasicAuth: mocks.mockParseBasicAuth,
    extractDPoPProof: mocks.mockExtractDPoPProof,
    validateDPoPProof: mocks.mockValidateDPoPProof,
    parseShardedAuthCode: mocks.mockParseShardedAuthCode,
    getShardCount: mocks.mockGetShardCount,
    remapShardIndex: mocks.mockRemapShardIndex,
    buildAuthCodeShardInstanceName: mocks.mockBuildAuthCodeShardInstanceName,
    generateRegionAwareJti: mocks.mockGenerateRegionAwareJti,
    D1Adapter: mocks.mockD1Adapter,
    CanonicalRuntimeUserProjectionRepository: vi.fn(
      function CanonicalRuntimeUserProjectionRepositoryMock() {
        return {
          findByLegacyUserId: mocks.mockFindCanonicalRuntimeUserProjection,
        };
      }
    ),
    CanonicalSensitiveValueResolver: vi.fn(function CanonicalSensitiveValueResolverMock() {
      return {};
    }),
    CanonicalIdentityRepository: vi.fn(function CanonicalIdentityRepositoryMock() {
      return {
        findAccountByLegacyUserId: mocks.mockFindCanonicalRuntimeAccount,
      };
    }),
    requireDedicatedAdminDatabaseAdapter: mocks.mockRequireDedicatedAdminDatabaseAdapter,
    getIDTokenRBACClaims: mocks.mockGetIDTokenRBACClaims,
    getAccessTokenRBACClaims: mocks.mockGetAccessTokenRBACClaims,
    isPolicyEmbeddingEnabled: mocks.mockIsPolicyEmbeddingEnabled,
    isCustomClaimsEnabled: mocks.mockIsCustomClaimsEnabled,
    isIdLevelPermissionsEnabled: mocks.mockIsIdLevelPermissionsEnabled,
    getEmbeddingLimits: mocks.mockGetEmbeddingLimits,
    getCachedUserCore: mocks.mockGetCachedUserCore,
    DeviceSecretRepository: vi.fn(function DeviceSecretRepositoryMock() {
      return mocks.mockDeviceSecretRepository;
    }),
    DeviceInstallationRepository: vi.fn(function DeviceInstallationRepositoryMock() {
      return mocks.mockDeviceInstallationRepository;
    }),
    isNativeSSOEnabled: mocks.mockIsNativeSSOEnabled,
    getNativeSSOConfig: mocks.mockGetNativeSSOConfig,
    recordDeviceSecretRouteHint: mocks.mockRecordDeviceSecretRouteHint,
    resolveDeviceSecretRouteHint: mocks.mockResolveDeviceSecretRouteHint,
    getTenantMetadataContextFromHono: mocks.mockGetTenantMetadataContextFromHono,
    resolveAccountDataContextFromHono: mocks.mockResolveAccountDataContextFromHono,
    resolveEffectiveSettings: mocks.mockResolveEffectiveSettings,
    publishEvent: mocks.mockPublishEvent,
    TOKEN_EVENTS: {
      ACCESS_ISSUED: 'token.access.issued',
      ID_ISSUED: 'token.id.issued',
      REFRESH_ISSUED: 'token.refresh.issued',
    },
  };
});

const CIBA_CLIENT_SECRET = 'ciba-secret';
const CIBA_CLIENT_SECRET_HASH = '3269ad7c6e3e2fe0a25f942328a6099e42978ee9c3d4f55bc222f7520a40d044';

// Mock jose library for key operations
vi.mock('jose', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    importPKCS8: vi.fn().mockResolvedValue({
      type: 'private',
      algorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    } as unknown as CryptoKey),
    importJWK: vi.fn().mockResolvedValue({
      type: 'public',
      algorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    } as unknown as CryptoKey),
  };
});

import { tokenHandler } from '../token';
import { settingsFromSystemSettings } from './helpers/effective-settings';

/** The older system settings the test describes, as both the document and the Settings API. */
let systemSettings: Record<string, unknown> | null = null;
function setSystemSettings(value: Record<string, unknown> | null): void {
  systemSettings = value;
  mocks.mockGetProtocolSettingsCached.mockResolvedValue(value);
}

/** Assurance settings the token endpoint reads, over the settings the test already describes. */
function setAssuranceSettings(values: Record<string, unknown>): void {
  const base = mocks.mockResolveEffectiveSettings.getMockImplementation()!;
  mocks.mockResolveEffectiveSettings.mockImplementation(
    async (env: unknown, category: string, ...rest: unknown[]) =>
      category === 'assurance'
        ? values
        : (base as (...args: unknown[]) => unknown)(env, category, ...rest)
  );
}

const IAL_SCOPE_MAP = JSON.stringify({ payment: 'IAL2', records: 'IAL3' });

const DIRECT_AUTH_GRANT_TYPE = 'urn:authrim:params:oauth:grant-type:direct-auth-finish';
const DIRECT_AUTH_REDIRECT_URI = 'https://authrim.local/direct-auth/callback';
const DEVICE_SECRET_TOKEN_TYPE = 'urn:openid:params:token-type:device-secret';

async function createPkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const bytes = Array.from(new Uint8Array(hash));
  const base64 = btoa(String.fromCharCode(...bytes));
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

class InMemoryAuthorizationCodeState implements Partial<DurableObjectState> {
  private readonly data = new Map<string, unknown>();
  readonly storage: DurableObjectStorage;

  constructor() {
    this.storage = {
      get: <T>(key: string): Promise<T | undefined> =>
        Promise.resolve(this.data.get(key) as T | undefined),
      put: (keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> => {
        if (typeof keyOrEntries === 'string') {
          this.data.set(keyOrEntries, value);
        } else {
          for (const [key, entry] of Object.entries(keyOrEntries)) {
            this.data.set(key, entry);
          }
        }
        return Promise.resolve();
      },
      delete: (keyOrKeys: string | string[]): Promise<boolean | number> => {
        if (typeof keyOrKeys === 'string') {
          return Promise.resolve(this.data.delete(keyOrKeys));
        }
        let deleted = 0;
        for (const key of keyOrKeys) {
          if (this.data.delete(key)) deleted++;
        }
        return Promise.resolve(deleted);
      },
      list: <T>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>> => {
        const entries = [...this.data.entries()].filter(
          ([key]) => !options?.prefix || key.startsWith(options.prefix)
        );
        const limitedEntries =
          options?.limit === undefined ? entries : entries.slice(0, options.limit);
        return Promise.resolve(new Map(limitedEntries) as Map<string, T>);
      },
    } as unknown as DurableObjectStorage;
  }

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }

  read<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }
}

function attachActualAuthorizationCodeStore(mockEnv: MockEnv) {
  const state = new InMemoryAuthorizationCodeState();
  const store = new AuthorizationCodeStore(
    state as unknown as DurableObjectState,
    mockEnv as unknown as Env
  );
  const consumeCodeRpc = vi.spyOn(store, 'consumeCodeRpc');
  const registerIssuedTokensRpc = vi.spyOn(store, 'registerIssuedTokensRpc');

  mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
    consumeCodeRpc: store.consumeCodeRpc.bind(store),
    registerIssuedTokensRpc: store.registerIssuedTokensRpc.bind(store),
  });

  return { state, store, consumeCodeRpc, registerIssuedTokensRpc };
}

function expectRefreshTokenExpiryMetadata(body: Record<string, unknown>, expiresIn = 86400 * 30) {
  expect(body.refresh_token_expires_in).toBe(expiresIn);
  expect(typeof body.refresh_token_expires_at).toBe('string');
  expect(typeof body.refresh_token_expires_at_unix).toBe('number');
  expect(Date.parse(body.refresh_token_expires_at as string)).toBe(
    (body.refresh_token_expires_at_unix as number) * 1000
  );
}

function expectNativeSSOInstallationMetadata(
  body: Record<string, unknown>,
  clientId: string,
  installationId = 'ds-001'
) {
  expect(body.installation_id).toBe(installationId);
  expect(body.client_id).toBe(clientId);
  expect(body.issued_token_type).toBe('urn:ietf:params:oauth:token-type:access_token');
  expect(body.token_type).toBe('DPoP');
  expect(body.platform).toBe('ios');
  expect(body.display_name).toBe('');
  expect(body.fallback_display_name).toBe('ios device');
  expect(typeof body.last_seen_at).toBe('string');
  expect(typeof body.last_seen_at_unix).toBe('number');
  expect(Date.parse(body.last_seen_at as string)).toBe((body.last_seen_at_unix as number) * 1000);
  expect(body.app_display_name).toBeUndefined();
  expect(body.source_client_id).toBeUndefined();
  expect(body.issued_client_id).toBeUndefined();
  expect(body.source_installation_id).toBeUndefined();
  expect(body.issued_installation_id).toBeUndefined();
  expect(body.trust_group_id).toBeUndefined();
  expect(body.effective_native_sso_scope).toBeUndefined();
  expect(body.current).toBeUndefined();
  expect(body.resource).toBeUndefined();
  expect(body.audience).toBeUndefined();
  expect(body.cnf).toBeUndefined();
  expect(body.jkt).toBeUndefined();
}

// Helper to reset mocks to default implementations
function resetAllMocks() {
  // Reset logging mocks
  mocks.mockLoggerMethods.info.mockReset();
  mocks.mockLoggerMethods.warn.mockReset();
  mocks.mockLoggerMethods.error.mockReset();
  mocks.mockLoggerMethods.debug.mockReset();
  mocks.mockLogger.module.mockClear();
  mocks.mockGetLogger.mockReset().mockReturnValue(mocks.mockLogger);
  mocks.mockCreateLogger.mockReset().mockReturnValue(mocks.mockLogger);

  // Reset validation mocks
  mocks.mockValidateGrantType.mockReset().mockReturnValue({ valid: true });
  mocks.mockValidateAuthCode.mockReset().mockReturnValue({ valid: true });
  mocks.mockValidateClientId.mockReset().mockReturnValue({ valid: true });
  mocks.mockValidateRedirectUri.mockReset().mockReturnValue({ valid: true });

  // Reset caching mocks
  mocks.mockGetClientCached.mockReset().mockResolvedValue(null);
  mocks.mockLoadTenantProfileCached.mockReset().mockResolvedValue(null);
  mocks.mockGetProtocolSettingsCached.mockReset().mockResolvedValue(null);
  mocks.mockGetChallengeStoreByChallengeId.mockReset().mockResolvedValue({
    consumeChallengeRpc: vi.fn().mockRejectedValue(new Error('Artifact not found')),
  });

  // Reset token operation mocks
  mocks.mockCreateAccessToken
    .mockReset()
    .mockResolvedValue({ token: 'mock-access-token', jti: 'at-jti-001' });
  mocks.mockCreateIDToken.mockReset().mockResolvedValue('mock-id-token');
  mocks.mockCreateRefreshToken
    .mockReset()
    .mockResolvedValue({ token: 'mock-refresh-token', jti: 'rt-jti-001' });
  mocks.mockVerifyToken.mockReset().mockResolvedValue({ valid: true, payload: {} });
  mocks.mockParseToken.mockReset().mockReturnValue({});
  mocks.mockParseTokenHeader.mockReset().mockReturnValue({ alg: 'RS256', kid: 'test-kid' });
  mocks.mockGetIssuedIDTokenKeys.mockReset().mockResolvedValue([]);
  mocks.mockImportIssuedTokenKey.mockReset();
  mocks.mockCalculateAtHash.mockReset().mockResolvedValue('at-hash-value');
  mocks.mockCalculateDsHash.mockReset().mockResolvedValue('presented-ds-hash');

  // Reset client auth mocks
  mocks.mockParseBasicAuth.mockReset().mockReturnValue({ success: false });
  mocks.mockVerifyClientSecretHash.mockReset().mockReturnValue(true);
  mocks.mockValidateClientAssertion.mockReset().mockResolvedValue({ valid: true });
  mocks.mockValidateJWTBearerAssertion.mockReset().mockResolvedValue({
    valid: true,
    claims: {
      iss: 'https://service.example.com',
      sub: 'service-account',
      aud: 'https://auth.example.com/token',
      scope: 'api:read',
      resource: 'svc://service-api',
      exp: Math.floor(Date.now() / 1000) + 300,
      iat: Math.floor(Date.now() / 1000),
    },
  });
  mocks.mockParseTrustedIssuers.mockReset().mockReturnValue(
    new Map([
      [
        'https://service.example.com',
        {
          issuer: 'https://service.example.com',
          jwks_uri: 'https://service.example.com/jwks',
          default_resource: 'svc://service-api',
          allowed_resources: ['svc://service-api', 'svc://service-admin-api'],
        },
      ],
    ])
  );
  mocks.mockAdminAdapter.query.mockReset().mockResolvedValue([]);
  mocks.mockAdminAdapter.queryOne.mockReset().mockResolvedValue(null);
  mocks.mockAdminAdapter.execute.mockReset().mockResolvedValue({ success: true, rowsAffected: 1 });
  mocks.mockAdminAdapter.transaction
    .mockReset()
    .mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn({
        query: vi.fn().mockResolvedValue([]),
        queryOne: vi.fn().mockResolvedValue(null),
        execute: vi.fn().mockResolvedValue({ success: true, rowsAffected: 1 }),
      })
    );
  mocks.mockAdminAdapter.batch.mockReset().mockResolvedValue([]);
  mocks.mockAdminAdapter.isHealthy
    .mockReset()
    .mockResolvedValue({ healthy: true, latencyMs: 0, type: 'mock' });
  mocks.mockAdminAdapter.getType.mockReset().mockReturnValue('mock');
  mocks.mockAdminAdapter.close.mockReset().mockResolvedValue(undefined);
  mocks.mockRequireDedicatedAdminDatabaseAdapter
    .mockReset()
    .mockReturnValue(mocks.mockAdminAdapter);

  // Reset DPoP mocks
  mocks.mockExtractDPoPProof.mockReset().mockReturnValue(null);
  mocks.mockValidateDPoPProof.mockReset().mockResolvedValue({ valid: true, jkt: 'test-jkt' });

  // Reset sharding mocks
  mocks.mockParseShardedAuthCode.mockReset().mockReturnValue(null);
  mocks.mockGetShardCount.mockReset().mockResolvedValue(1);
  mocks.mockGenerateRegionAwareJti.mockReset().mockResolvedValue({ jti: 'jti-region-001' });

  // Reset RBAC mocks
  mocks.mockGuestContract.mockReset();
  mocks.mockGetIDTokenRBACClaims.mockReset().mockResolvedValue({});
  mocks.mockGetAccessTokenRBACClaims.mockReset().mockResolvedValue({});
  mocks.mockIsPolicyEmbeddingEnabled.mockReset().mockResolvedValue(false);
  mocks.mockDeviceSecretRepository.validateAndUse
    .mockReset()
    .mockResolvedValue({ ok: false, reason: 'not_found' });
  mocks.mockDeviceSecretRepository.createSecret
    .mockReset()
    .mockResolvedValue({ ok: false, reason: 'limit_exceeded' });
  mocks.mockDeviceSecretRepository.findByUserId.mockReset().mockResolvedValue([]);
  mocks.mockDeviceSecretRepository.revoke.mockReset().mockResolvedValue(false);
  mocks.mockDeviceInstallationRepository.ensureForDeviceSecret.mockReset().mockResolvedValue(null);
  mocks.mockDeviceInstallationRepository.ensureForNativeSSOTokenExchange
    .mockReset()
    .mockResolvedValue(null);
  mocks.mockIsNativeSSOEnabled.mockReset().mockResolvedValue(false);
  mocks.mockGetNativeSSOConfig.mockReset().mockResolvedValue({
    enabled: true,
    deviceSecretTTLDays: 30,
    maxDeviceSecretsPerUser: 10,
    maxUseCountPerSecret: 10,
    maxSecretsBehavior: 'revoke_oldest',
    deviceSecretRotationPolicy: 'disabled',
    deviceSecretRotationOverlapSeconds: 0,
    rateLimit: {
      maxAttemptsPerMinute: 10,
      blockDurationMinutes: 1,
    },
    allowCrossClientNativeSSO: false,
  });
  mocks.mockRecordDeviceSecretRouteHint.mockReset().mockResolvedValue(undefined);
  mocks.mockResolveDeviceSecretRouteHint.mockReset().mockResolvedValue({
    tenantId: 'default',
    accountId: 'account:user-001',
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_702_592_000_000,
  });
  mocks.mockGetTenantMetadataContextFromHono.mockReset().mockReturnValue(null);
  mocks.mockResolveAccountDataContextFromHono
    .mockReset()
    .mockImplementation(async (c: { set(key: string, value: unknown): void }, subject: string) => {
      const legacyUserId = subject.startsWith('account:')
        ? subject.slice('account:'.length)
        : subject;
      const accountId = subject.startsWith('account:') ? subject : `account:${subject}`;
      const coreDb = mocks.mockD1Adapter();
      const tenantMetadataContext = { tenantId: 'default', coreDb };
      const accountDataContext = {
        tenantId: 'default',
        accountId,
        legacyUserId,
        membership: {},
        coreDb,
        piiDb: coreDb,
        coreBindingRef: 'D1_USERS_001',
        piiBindingRef: 'D1_PII_001',
        coreResidencyPartition: 'global',
        piiResidencyPartition: 'global',
        accountRouteGeneration: 1,
        userCacheScope: `default:${accountId}:1`,
        piiCacheMode: 'disabled',
      };
      c.set('tenantMetadataContext', tenantMetadataContext);
      c.set('accountDataContext', accountDataContext);
      return accountDataContext;
    });
  mocks.mockIsCustomClaimsEnabled.mockReset().mockResolvedValue(false);
  mocks.mockIsIdLevelPermissionsEnabled.mockReset().mockResolvedValue(false);
  mocks.mockGetCachedUserCore.mockReset().mockResolvedValue(null);
  mocks.mockEnsureAccountAuthenticationState.mockReset().mockResolvedValue({ lifecycle: 'active' });
  mocks.mockFindCanonicalRuntimeUserProjection
    .mockReset()
    .mockImplementation(async (userId: string) => ({
      id: userId,
      tenant_id: 'default',
      subject_id: `subject-${userId}`,
      account_id: `account-${userId}`,
      account_type: 'end_user',
      lifecycle_state: 'active',
      email: 'user@example.com',
      email_verified: 1,
      name: 'Test User',
      given_name: 'Test',
      family_name: 'User',
      middle_name: null,
      nickname: null,
      preferred_username: null,
      profile: null,
      picture: null,
      website: null,
      gender: null,
      birthdate: null,
      zoneinfo: null,
      locale: null,
      phone_number: null,
      phone_number_verified: 0,
      address_json: null,
      password_hash: null,
      external_id: null,
      last_login_at: null,
      active: 1,
      custom_attributes_json: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }));
  mocks.mockFindCanonicalRuntimeAccount.mockReset().mockImplementation(async (userId: string) => ({
    id: `account-${userId}`,
    tenant_id: 'default',
    subject_id: `subject-${userId}`,
    user_id: userId,
    account_type: 'end_user',
    lifecycle_state: 'active',
    display_label: null,
    metadata_json: '{}',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }));
}

// ============================================================================
// Test Setup
// ============================================================================

describe('Client Authentication Tests', () => {
  let mockEnv: MockEnv;
  const failureStores: Array<ReturnType<typeof issuanceFailureDatabase>> = [];
  function failureStore() {
    const store = issuanceFailureDatabase();
    failureStores.push(store);
    Object.assign(mockEnv, { DB_ADMIN: store.adapter });
    return store;
  }
  async function expectOneMappingFailure(
    ctx: ReturnType<typeof createMockContext>,
    store: ReturnType<typeof issuanceFailureDatabase>,
    clientId: string
  ) {
    await Promise.all(vi.mocked(ctx.executionCtx, true).waitUntil.mock.calls.map(([work]) => work));
    expect(store.rows()).toHaveLength(1);
    expect(store.rows()[0]).toMatchObject({
      tenant_id: 'default',
      client_id: clientId,
      code: 'set_missing',
      tier: 'client',
      set_id: 'set-gone',
      count: 1,
    });
    expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
    expect(Object.keys(store.rows()[0]).sort()).toEqual(
      [
        'id',
        'tenant_id',
        'client_id',
        'code',
        'tier',
        'set_id',
        'first_at',
        'last_at',
        'count',
      ].sort()
    );
  }

  beforeEach(() => {
    resetAllMocks();
    mockEnv = createMockEnv();
    mocks.replayJtis.clear();
    mocks.rateLimitRecords.clear();
    const rateLimiterStub = {
      getStatusRpc: async (key: string) => mocks.rateLimitRecords.get(key) ?? null,
      incrementRpc: async (key: string, config: { windowSeconds: number; maxRequests: number }) => {
        const now = Math.floor(Date.now() / 1000);
        const existing = mocks.rateLimitRecords.get(key);
        const record =
          existing && now < existing.resetAt
            ? { ...existing, count: existing.count + 1 }
            : { count: 1, resetAt: now + config.windowSeconds, firstRequestAt: now };
        mocks.rateLimitRecords.set(key, record);
        const allowed = record.count <= config.maxRequests;
        return {
          allowed,
          current: record.count,
          limit: config.maxRequests,
          resetAt: record.resetAt,
          retryAfter: allowed ? 0 : record.resetAt - now,
        };
      },
    };
    (mockEnv as unknown as { RATE_LIMITER: unknown }).RATE_LIMITER = {
      idFromName: (name: string) => name,
      get: () => rateLimiterStub,
    };

    // Setup default tenant profile
    mocks.mockLoadTenantProfileCached.mockResolvedValue({
      tenant_id: 'default',
      max_token_ttl_seconds: 3600,
      allows_refresh_token: true,
    });

    // Token lifetimes from the effective settings; other categories as the older system settings
    // the test describes resolve them. These tests are about client authentication and the
    // grants' state: refresh tokens without offline_access (oauth.offline_access_required) are
    // covered in security-critical.test.ts.
    setSystemSettings(null);
    mocks.mockResolveEffectiveSettings.mockImplementation(async (env: unknown, category: string) =>
      category === 'oauth'
        ? {
            'oauth.access_token_expiry': 3600,
            'oauth.refresh_token_expiry': 86400 * 30,
            'oauth.offline_access_required': false,
          }
        : settingsFromSystemSettings(env, systemSettings, category)
    );

    // Setup token creation mocks
    mocks.mockCreateAccessToken.mockResolvedValue({
      token: 'mock-access-token',
      jti: 'at-jti-001',
    });
    mocks.mockCreateIDToken.mockResolvedValue('mock-id-token');
    mocks.mockCreateRefreshToken.mockResolvedValue({
      token: 'mock-refresh-token',
      jti: 'rt-jti-001',
    });
    mocks.mockGenerateRegionAwareJti.mockResolvedValue({ jti: 'jti-region-001' });
    mocks.mockCalculateAtHash.mockResolvedValue('at-hash-value');
  });

  afterEach(() => {
    vi.clearAllMocks();
    for (const store of failureStores.splice(0)) store.db.close();
  });

  describe('Authorization code post-consumption binding security regressions', () => {
    const codeVerifier = 'v'.repeat(43);
    const redirectUri = 'https://app.example.com/callback';
    const attackerRedirectUri = 'https://attacker.example.com/callback';

    async function storeCode(
      store: AuthorizationCodeStore,
      clientId: string,
      code: string,
      dpopJkt?: string,
      resource = 'svc://confidential-api'
    ) {
      await store.storeCodeRpc({
        code,
        tenantId: 'default',
        clientId,
        redirectUri,
        userId: 'victim-user',
        scope: 'openid profile',
        codeChallenge: await createPkceChallenge(codeVerifier),
        codeChallengeMethod: 'S256',
        dpopJkt,
        resource,
      });
    }

    async function exchangeCode(options: {
      clientId: string;
      code: string;
      redirectUri?: string;
      clientSecret?: string;
      dpopProof?: string;
      resource?: string;
    }) {
      const response = await tokenHandler(
        createMockContext({
          headers: options.dpopProof ? { DPoP: options.dpopProof } : undefined,
          body: {
            grant_type: 'authorization_code',
            code: options.code,
            redirect_uri: options.redirectUri ?? redirectUri,
            client_id: options.clientId,
            client_secret: options.clientSecret ?? 'valid-secret',
            code_verifier: codeVerifier,
            ...(options.resource ? { resource: options.resource } : {}),
          },
          env: mockEnv,
        })
      );
      return {
        response,
        body: await parseJsonResponse<Record<string, unknown>>(response),
      };
    }

    it.each([true, false])(
      'keeps guest scope checks while removing duplicate registration claims (allowed=%s)',
      async (allowed) => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'client_secret_post',
        });
        const code = 'guest-registration-claims';
        const { store } = attachActualAuthorizationCodeStore(mockEnv);
        mocks.mockGetClientCached.mockResolvedValue(client);
        setSystemSettings({ fapi: { enabled: false } });
        mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
        mocks.mockFindCanonicalRuntimeAccount.mockResolvedValue({
          tenant_id: 'default',
          user_id: 'victim-user',
          account_type: 'user',
          registration_state: 'guest',
          lifecycle_state: 'active',
          metadata_json: '{}',
        });
        mocks.mockGuestContract.mockReturnValue({
          guestAuth: { enabled: allowed, allowedScopes: ['openid', 'profile'] },
        });
        await storeCode(store, client.client_id, code);
        const { response, body } = await exchangeCode({ clientId: client.client_id, code });
        if (!allowed) {
          expect(response.status).toBe(400);
          expect(body.error).toBe('invalid_scope');
          expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
          return;
        }
        expect(response.status).toBe(200);
        expect(mocks.mockCreateAccessToken).toHaveBeenCalled();
        expect(mocks.mockCreateIDToken).toHaveBeenCalled();
        for (const call of [
          ...mocks.mockCreateAccessToken.mock.calls,
          ...mocks.mockCreateIDToken.mock.calls,
        ]) {
          for (const argument of call) {
            if (argument && typeof argument === 'object') {
              expect(argument).not.toHaveProperty('user_type', 'anonymous');
              expect(argument).not.toHaveProperty('authrim_account_lifecycle');
            }
          }
        }
      }
    );

    securityRegressionIt(
      '[security regression][AO-08] preserves a code after rejecting a redirect_uri mismatch',
      async () => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'client_secret_post',
        });
        const code = 'redirect-binding-burn-code';
        const { state, store, consumeCodeRpc, registerIssuedTokensRpc } =
          attachActualAuthorizationCodeStore(mockEnv);

        mocks.mockGetClientCached.mockResolvedValue(client);
        setSystemSettings({ fapi: { enabled: false } });
        mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
        await storeCode(store, client.client_id, code);

        const attacker = await exchangeCode({
          clientId: client.client_id,
          code,
          redirectUri: attackerRedirectUri,
        });

        expect(attacker.response.status).toBe(400);
        expect(attacker.body).toMatchObject({
          error: 'invalid_grant',
          error_description: 'redirect_uri does not match the one used in authorization request',
        });
        expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(false);
        expect(consumeCodeRpc).toHaveBeenCalledTimes(1);
        expect(registerIssuedTokensRpc).not.toHaveBeenCalled();
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();

        const victim = await exchangeCode({ clientId: client.client_id, code });

        expect(victim.response.status).toBe(200);
        expect(victim.body).toMatchObject({
          access_token: 'mock-access-token',
          token_type: 'Bearer',
        });
        expect(consumeCodeRpc).toHaveBeenCalledTimes(2);
        expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      }
    );

    it('exchanges a pinned authorization resource without a client default and preserves the code on retargeting', async () => {
      const resource = 'https://issuer.example.com';
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        default_resource: undefined,
      });
      const code = 'explicit-authorization-resource';
      const { state, store } = attachActualAuthorizationCodeStore(mockEnv);
      mocks.mockGetClientCached.mockResolvedValue(client);
      setSystemSettings({ fapi: { enabled: false } });
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      await storeCode(store, client.client_id, code, undefined, resource);

      const wrong = await exchangeCode({
        clientId: client.client_id,
        code,
        resource: 'https://other.example.com',
      });
      expect(wrong.response.status).toBe(400);
      expect(wrong.body.error).toBe('invalid_target');
      expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(false);
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();

      const correct = await exchangeCode({ clientId: client.client_id, code, resource });
      expect(correct.response.status).toBe(200);
      expect(correct.body.access_token).toBe('mock-access-token');
      expect(mocks.mockCreateAccessToken.mock.calls[0][0]).toMatchObject({ aud: resource });
    });

    securityRegressionIt(
      '[security regression] prevents an authorization code from being retargeted to another resource',
      async () => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'client_secret_post',
          allowed_token_exchange_resources: ['svc://confidential-api', 'svc://different-api'],
        });
        const code = 'authorization-code-resource-binding';
        const { state, store, consumeCodeRpc } = attachActualAuthorizationCodeStore(mockEnv);

        mocks.mockGetClientCached.mockResolvedValue(client);
        setSystemSettings({ fapi: { enabled: false } });
        mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
        await storeCode(store, client.client_id, code);

        const retargeted = await exchangeCode({
          clientId: client.client_id,
          code,
          resource: 'svc://different-api',
        });

        expect(retargeted.response.status).toBe(400);
        expect(retargeted.body).toMatchObject({
          error: 'invalid_target',
          error_description: 'Requested resource does not match the authorization grant',
        });
        expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(false);
        expect(consumeCodeRpc).toHaveBeenCalledWith(
          expect.objectContaining({ expectedResource: 'svc://different-api' })
        );

        const originalTarget = await exchangeCode({ clientId: client.client_id, code });
        expect(originalTarget.response.status).toBe(200);
      }
    );

    it('does not burn a code when client authentication fails before redirect checking', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
      });
      const code = 'redirect-binding-client-auth-control';
      const { state, store, consumeCodeRpc, registerIssuedTokensRpc } =
        attachActualAuthorizationCodeStore(mockEnv);

      mocks.mockGetClientCached.mockResolvedValue(client);
      setSystemSettings({ fapi: { enabled: false } });
      mocks.mockVerifyClientSecretHash.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await storeCode(store, client.client_id, code);

      const unauthenticated = await exchangeCode({
        clientId: client.client_id,
        code,
        redirectUri: attackerRedirectUri,
        clientSecret: 'wrong-secret',
      });

      expect(unauthenticated.response.status).toBe(401);
      expect(unauthenticated.body.error).toBe('invalid_client');
      expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(false);
      expect(consumeCodeRpc).not.toHaveBeenCalled();

      const victim = await exchangeCode({ clientId: client.client_id, code });

      expect(victim.response.status).toBe(200);
      expect(victim.body.access_token).toBe('mock-access-token');
      expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(true);
      expect(consumeCodeRpc).toHaveBeenCalledTimes(1);
      expect(registerIssuedTokensRpc).toHaveBeenCalledTimes(1);
    });

    securityRegressionIt(
      '[security regression][AO-09] preserves a DPoP-bound code after a JKT mismatch',
      async () => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'client_secret_post',
          dpop_bound_access_tokens: true,
        });
        const code = 'dpop-binding-burn-code';
        const { state, store, consumeCodeRpc, registerIssuedTokensRpc } =
          attachActualAuthorizationCodeStore(mockEnv);

        mocks.mockGetClientCached.mockResolvedValue(client);
        setSystemSettings({ fapi: { enabled: false } });
        mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
        mocks.mockExtractDPoPProof.mockReturnValue('valid-attacker-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'attacker-jkt' });
        await storeCode(store, client.client_id, code, 'victim-jkt');

        const attacker = await exchangeCode({
          clientId: client.client_id,
          code,
          dpopProof: 'valid-attacker-proof',
        });

        expect(attacker.response.status).toBe(400);
        expect(attacker.body).toMatchObject({
          error: 'invalid_grant',
          error_description: 'DPoP key mismatch (authorization code is bound to different key)',
        });
        expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(false);
        expect(consumeCodeRpc).toHaveBeenCalledTimes(1);
        expect(registerIssuedTokensRpc).not.toHaveBeenCalled();
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();

        mocks.mockExtractDPoPProof.mockReturnValue('valid-victim-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'victim-jkt' });
        const victim = await exchangeCode({
          clientId: client.client_id,
          code,
          dpopProof: 'valid-victim-proof',
        });

        expect(victim.response.status).toBe(200);
        expect(victim.body).toMatchObject({
          access_token: 'mock-access-token',
          token_type: 'DPoP',
        });
        expect(consumeCodeRpc).toHaveBeenCalledTimes(2);
        expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      }
    );

    it('does not burn a DPoP-bound code when proof validation fails before consumption', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        dpop_bound_access_tokens: true,
      });
      const code = 'dpop-binding-proof-validation-control';
      const { state, store, consumeCodeRpc, registerIssuedTokensRpc } =
        attachActualAuthorizationCodeStore(mockEnv);

      mocks.mockGetClientCached.mockResolvedValue(client);
      setSystemSettings({ fapi: { enabled: false } });
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockExtractDPoPProof.mockReturnValue('presented-proof');
      mocks.mockValidateDPoPProof
        .mockResolvedValueOnce({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'invalid DPoP signature',
        })
        .mockResolvedValueOnce({ valid: true, jkt: 'victim-jkt' });
      await storeCode(store, client.client_id, code, 'victim-jkt');

      const invalidProof = await exchangeCode({
        clientId: client.client_id,
        code,
        dpopProof: 'invalid-proof',
      });

      expect(invalidProof.response.status).toBe(400);
      expect(invalidProof.body.error).toBe('invalid_dpop_proof');
      expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(false);
      expect(consumeCodeRpc).not.toHaveBeenCalled();

      const victim = await exchangeCode({
        clientId: client.client_id,
        code,
        dpopProof: 'valid-victim-proof',
      });

      expect(victim.response.status).toBe(200);
      expect(victim.body).toMatchObject({
        access_token: 'mock-access-token',
        token_type: 'DPoP',
      });
      expect(state.read<{ used: boolean }>(`code:${code}`)?.used).toBe(true);
      expect(consumeCodeRpc).toHaveBeenCalledTimes(1);
      expect(registerIssuedTokensRpc).toHaveBeenCalledTimes(1);
    });

    securityRegressionIt(
      '[security regression][AO-10] withholds tokens when replay races JTI registration',
      async () => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'client_secret_post',
        });
        const code = 'token-registration-race-code';
        const { store, registerIssuedTokensRpc } = attachActualAuthorizationCodeStore(mockEnv);

        mocks.mockGetClientCached.mockResolvedValue(client);
        setSystemSettings({ fapi: { enabled: false } });
        mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
        await storeCode(store, client.client_id, code);
        registerIssuedTokensRpc.mockResolvedValueOnce(false);

        const result = await exchangeCode({ clientId: client.client_id, code });

        expect(result.response.status).toBe(400);
        expect(result.body).toMatchObject({
          error: 'invalid_grant',
          error_description: 'The provided authorization grant is invalid, expired, or revoked',
        });
        expect(registerIssuedTokensRpc).toHaveBeenCalledTimes(1);
      }
    );
  });

  // ==========================================================================
  // Token endpoint request validation
  // ==========================================================================

  describe('Token endpoint request validation', () => {
    it('rejects authorization-code redemption when redirect_uri is omitted', async () => {
      const ctx = createMockContext({
        body: {
          grant_type: 'authorization_code',
          code: 'authorization-code-with-bound-redirect',
          client_id: 'confidential-client',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'redirect_uri is required',
      });
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
    });

    it('rejects non-form requests before parsing or authenticating clients', async () => {
      const ctx = createMockContext({
        headers: { 'Content-Type': 'application/json' },
        body: { grant_type: 'authorization_code', client_id: 'confidential-client' },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'Content-Type must be application/x-www-form-urlencoded',
      });
      expect(ctx.req.parseBody).not.toHaveBeenCalled();
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('returns invalid_request when form parsing fails and avoids token issuance', async () => {
      const ctx = createMockContext({
        body: { grant_type: 'authorization_code', client_id: 'confidential-client' },
        env: mockEnv,
      });
      vi.mocked(ctx.req.parseBody).mockRejectedValueOnce(new Error('malformed form body'));

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'Failed to parse request body',
      });
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects unsupported grant types without client lookup or token issuance', async () => {
      const ctx = createMockContext({
        body: {
          grant_type: 'urn:example:params:oauth:grant-type:unknown',
          client_id: 'confidential-client',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'unsupported_grant_type',
        error_description:
          "Grant type 'urn:example:params:oauth:grant-type:unknown' is not supported",
      });
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('Grant-specific required parameter validation', () => {
    it('rejects device_code grant requests without a device_code before polling storage', async () => {
      const ctx = createMockContext({
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: 'device-client',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'device_code is required',
      });
      expect(mockEnv.DEVICE_CODE_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects device_code grant requests without client_id before polling storage', async () => {
      const ctx = createMockContext({
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: 'device-code-123',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'client_id is required',
      });
      expect(mockEnv.DEVICE_CODE_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects CIBA grant requests without auth_req_id before polling storage', async () => {
      const ctx = createMockContext({
        body: {
          grant_type: 'urn:openid:params:grant-type:ciba',
          client_id: 'ciba-client',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'auth_req_id is required',
      });
      expect(mockEnv.CIBA_REQUEST_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects CIBA grant requests without client_id before polling storage', async () => {
      const ctx = createMockContext({
        body: {
          grant_type: 'urn:openid:params:grant-type:ciba',
          auth_req_id: 'auth-req-123',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_request',
        error_description: 'client_id is required',
      });
      expect(mockEnv.CIBA_REQUEST_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects CIBA grant requests without client authentication before polling storage', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      mocks.mockGetClientCached.mockResolvedValue(client);

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:openid:params:grant-type:ciba',
          auth_req_id: 'auth-req-123',
          client_id: client.client_id,
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(401);
      expect(body).toEqual({
        error: 'invalid_client',
        error_description: 'Client authentication failed',
      });
      expect(mockEnv.CIBA_REQUEST_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects CIBA grant requests with an invalid client secret before polling storage', async () => {
      const client = createCIBAClient({
        client_secret_hash: CIBA_CLIENT_SECRET_HASH,
        token_endpoint_auth_method: 'client_secret_post',
      });
      mocks.mockGetClientCached.mockResolvedValue(client);

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:openid:params:grant-type:ciba',
          auth_req_id: 'auth-req-123',
          client_id: client.client_id,
          client_secret: 'wrong-secret',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(401);
      expect(body).toEqual({
        error: 'invalid_client',
        error_description: 'Client authentication failed',
      });
      expect(mockEnv.CIBA_REQUEST_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('authenticates CIBA grant requests before polling CIBA storage', async () => {
      const client = createCIBAClient({
        client_secret_hash: CIBA_CLIENT_SECRET_HASH,
        token_endpoint_auth_method: 'client_secret_post',
      });
      mocks.mockGetClientCached.mockResolvedValue(client);

      const cibaStoreFetch = vi.fn().mockImplementation(async (request: Request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/poll') {
          return Response.json({
            result: 'ok',
            too_fast: false,
            metadata: {
              auth_req_id: 'auth-req-123',
              client_id: client.client_id,
              scope: 'openid profile',
              status: 'pending',
              delivery_mode: 'poll',
              interval: 5,
              created_at: Date.now() - 1000,
              expires_at: Date.now() + 60000,
              token_issued: false,
            },
          });
        }
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      });
      mockEnv.CIBA_REQUEST_STORE.get = vi.fn().mockReturnValue({ fetch: cibaStoreFetch });

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:openid:params:grant-type:ciba',
          auth_req_id: 'auth-req-123',
          client_id: client.client_id,
          client_secret: CIBA_CLIENT_SECRET,
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'authorization_pending',
        error_description: 'User has not yet authorized the authentication request',
      });
      expect(mockEnv.CIBA_REQUEST_STORE.get).toHaveBeenCalled();
      expect(cibaStoreFetch).toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('CIBA grant state and client binding', () => {
    const authReqId = 'auth-req-state-matrix';

    function configureCIBARequest(
      client: TestClientMetadata,
      metadata: Record<string, unknown>,
      options: {
        markIssuedResponse?: Response;
        pollError?: Error;
        pollResponse?: Response;
        tooFast?: boolean;
      } = {}
    ) {
      const fetch = vi.fn().mockImplementation(async (request: Request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/poll') {
          if (options.pollError) {
            throw options.pollError;
          }
          if (options.pollResponse) return options.pollResponse.clone();
          // Like the real store: ownership first, then the evaluated and recorded poll
          const { client_id } = (await request.json()) as { client_id: string };
          if (!metadata.auth_req_id) return Response.json({ result: 'not_found' });
          if (metadata.client_id !== client_id) return Response.json({ result: 'client_mismatch' });
          return Response.json({ result: 'ok', too_fast: options.tooFast === true, metadata });
        }
        if (pathname === '/mark-token-issued') {
          return options.markIssuedResponse ?? Response.json({ success: true });
        }
        if (pathname === '/delete') {
          return Response.json({ success: true });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      });
      mockEnv.CIBA_REQUEST_STORE.get = vi.fn().mockReturnValue({ fetch });
      mocks.mockGetClientCached.mockResolvedValue(client);
      return fetch;
    }

    async function requestCIBAToken(client: TestClientMetadata) {
      const usesBasic = client.token_endpoint_auth_method === 'client_secret_basic';
      if (usesBasic) {
        mocks.mockParseBasicAuth.mockReturnValue({
          success: true,
          credentials: { username: client.client_id, password: CIBA_CLIENT_SECRET },
        });
      }
      const ctx = createMockContext({
        headers: usesBasic
          ? {
              Authorization: `Basic ${base64UrlEncode(
                `${client.client_id}:${CIBA_CLIENT_SECRET}`
              )}`,
            }
          : undefined,
        body: {
          grant_type: 'urn:openid:params:grant-type:ciba',
          auth_req_id: authReqId,
          client_id: client.client_id,
          ...(usesBasic ? {} : { client_secret: CIBA_CLIENT_SECRET }),
        },
        env: mockEnv,
      });
      const response = await tokenHandler(ctx);
      return {
        ctx,
        response,
        body: await parseJsonResponse<Record<string, unknown>>(response),
      };
    }

    function baseCIBAMetadata(client: TestClientMetadata, overrides = {}) {
      return {
        auth_req_id: authReqId,
        client_id: client.client_id,
        scope: 'openid profile',
        status: 'pending',
        delivery_mode: 'ping',
        interval: 5,
        created_at: Date.now() - 1_000,
        expires_at: Date.now() + 60_000,
        token_issued: false,
        ...overrides,
      };
    }

    it('records exactly one mapping failure after the CIBA grant is consumed', async () => {
      const store = failureStore();
      const client = createCIBAClient({
        client_secret_hash: CIBA_CLIENT_SECRET_HASH,
        identity_mapping: { fieldMappingSetId: 'set-gone' },
      });
      configureCIBARequest(
        client,
        baseCIBAMetadata(client, { status: 'approved', sub: 'user-123' })
      );
      const { ctx, response, body } = await requestCIBAToken(client);
      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'invalid_client' });
      await expectOneMappingFailure(ctx, store, client.client_id);
    });

    securityRegressionIt(
      '[security regression][AO-17] rejects a residual client secret for a private_key_jwt client before polling CIBA state',
      async () => {
        const client = createCIBAClient({
          client_secret_hash: CIBA_CLIENT_SECRET_HASH,
          token_endpoint_auth_method: 'private_key_jwt',
          jwks: { keys: [] },
        });
        mocks.mockGetClientCached.mockResolvedValue(client);

        const { response, body } = await requestCIBAToken(client);

        expect(response.status).toBe(401);
        expect(body).toMatchObject({ error: 'invalid_client' });
        expect(mockEnv.CIBA_REQUEST_STORE.get).not.toHaveBeenCalled();
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      }
    );

    it('rejects clients that are not authorized for the CIBA grant before storage access', async () => {
      const client = createCIBAClient({
        client_secret_hash: CIBA_CLIENT_SECRET_HASH,
        grant_types: ['authorization_code'],
      });
      mocks.mockGetClientCached.mockResolvedValue(client);

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'unauthorized_client',
        error_description: 'Client is not authorized for CIBA grant',
      });
      expect(mockEnv.CIBA_REQUEST_STORE.get).not.toHaveBeenCalled();
    });

    it('fails closed when CIBA storage returns missing request metadata', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, {});

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'expired_token',
        error_description: 'CIBA request has expired or is invalid',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects cross-client auth_req_id redemption', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client, { client_id: 'other-client' }));

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'auth_req_id does not belong to this client',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects replay after tokens were already issued', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client, { token_issued: true }));

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Tokens have already been issued for this auth_req_id',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('fails closed when the atomic mark-issued operation returns a generic failure', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(
        client,
        baseCIBAMetadata(client, { status: 'approved', sub: 'user-123' }),
        {
          markIssuedResponse: Response.json(
            {
              error: 'server_error',
              error_description: 'reservation unavailable',
            },
            { status: 500 }
          ),
        }
      );

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_grant',
        error_description: 'CIBA request has already been used or is not approved',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('deletes denied requests and returns access_denied', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      const fetch = configureCIBARequest(client, baseCIBAMetadata(client, { status: 'denied' }));

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'access_denied',
        error_description: 'User denied the authentication request',
      });
      expect(
        fetch.mock.calls.some(
          ([request]) => new URL((request as Request).url).pathname === '/delete'
        )
      ).toBe(true);
    });

    it('returns expired_token for an expired request without issuing tokens', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client, { status: 'expired' }));

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'expired_token',
        error_description: 'CIBA request has expired',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects an approved request without a bound subject', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client, { status: 'approved' }));

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'CIBA request is not approved',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('answers 503 when the store cannot evaluate the poll', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client), {
        pollError: new Error('poll metadata unavailable'),
      });

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(503);
      expect(body).toMatchObject({ error: 'temporarily_unavailable' });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('answers 503 from a store that has no /poll route (not yet deployed)', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client), {
        pollResponse: new Response('Not found', { status: 404 }),
      });

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(503);
      expect(body).toMatchObject({ error: 'temporarily_unavailable' });
    });

    it('answers slow_down when the store reports a poll before the interval', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client, { delivery_mode: 'poll' }), {
        tooFast: true,
      });

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'slow_down' });
    });

    it('answers authorization_pending for a poll the store does not report as too fast', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client, { delivery_mode: 'poll' }));

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'authorization_pending' });
    });

    it('answers expired_token for a request the store dropped for polling past the cap', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(client, baseCIBAMetadata(client), {
        pollResponse: Response.json({ result: 'poll_limit_exceeded' }),
      });

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'expired_token' });
    });

    it('rejects a concurrent replay reported by the atomic mark-issued operation', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(
        client,
        baseCIBAMetadata(client, { status: 'approved', sub: 'user-123' }),
        {
          markIssuedResponse: Response.json(
            { error_description: 'tokens already issued by another request' },
            { status: 409 }
          ),
        }
      );

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'CIBA request has already been used or is not approved',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('fails without leaking user existence when the approved subject is missing', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      configureCIBARequest(
        client,
        baseCIBAMetadata(client, { status: 'approved', sub: 'missing-user' })
      );
      mocks.mockFindCanonicalRuntimeAccount.mockResolvedValueOnce(null);

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(500);
      expect(body).toEqual({
        error: 'server_error',
        error_description: 'An unexpected error occurred',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('issues tokens once, records authenticated ACR, and retains a replay tombstone', async () => {
      const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
      const fetch = configureCIBARequest(
        client,
        baseCIBAMetadata(client, {
          status: 'approved',
          sub: 'user-123',
          nonce: 'nonce-123',
          authenticated_acr: 'urn:mace:incommon:iap:silver',
        })
      );

      const { response, body } = await requestCIBAToken(client);

      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        access_token: 'mock-access-token',
        id_token: 'mock-id-token',
        refresh_token: 'mock-refresh-token',
        token_type: 'Bearer',
        scope: 'openid profile',
      });
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateRefreshToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledWith(
        expect.objectContaining({ acr: 'urn:mace:incommon:iap:silver' }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        'RS256',
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
      const paths = fetch.mock.calls.map(([request]) => new URL((request as Request).url).pathname);
      expect(paths).toContain('/mark-token-issued');
      expect(paths).not.toContain('/delete');
    });

    it('gives a pairwise app the same pairwise sub in the access and refresh tokens, with the account reference', async () => {
      const rootKey = 'ab'.repeat(32);
      const salt = 'tenant-pairwise-salt';
      (mockEnv as unknown as Record<string, unknown>).OBJECT_ENCRYPTION_ROOT_KEY = rootKey;
      Object.assign(
        mockEnv.KEY_MANAGER.get(mockEnv.KEY_MANAGER.idFromName('default-v3')) as unknown as Record<
          string,
          unknown
        >,
        { getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: salt } }) }
      );
      const client = createCIBAClient({
        client_secret_hash: CIBA_CLIENT_SECRET_HASH,
        subject_type: 'pairwise',
        redirect_uris: ['https://app.example.com/callback'],
      });
      configureCIBARequest(
        client,
        baseCIBAMetadata(client, {
          status: 'approved',
          sub: 'user-123',
          scope: 'openid offline_access',
        })
      );

      const { response } = await requestCIBAToken(client);

      expect(response.status).toBe(200);
      const expected = await computeIdentifier({
        algorithm: 'authrim_sha256',
        value: 'user-123',
        audience: 'app.example.com',
        salt: new TextEncoder().encode(salt),
      });
      const access = mocks.mockCreateAccessToken.mock.calls[0][0] as Record<string, unknown>;
      const refresh = mocks.mockCreateRefreshToken.mock.calls[0][0] as Record<string, unknown>;
      for (const claims of [access, refresh]) {
        expect(claims.sub).toBe(expected);
        expect(JSON.stringify(claims)).not.toContain('user-123');
        await expect(
          openSubjectReference(
            { OBJECT_ENCRYPTION_ROOT_KEY: rootKey },
            { tenantId: 'default', clientId: client.client_id },
            claims.authrim_subject_ref as string
          )
        ).resolves.toBe('user-123');
      }
    });

    describe('identity assurance (IAL)', () => {
      const approved = (client: TestClientMetadata, scope = 'openid profile') =>
        baseCIBAMetadata(client, { status: 'approved', sub: 'user-123', scope });
      const reservedRequests = (fetch: ReturnType<typeof vi.fn>) =>
        fetch.mock.calls.filter(
          ([request]) => new URL((request as Request).url).pathname === '/mark-token-issued'
        );

      it('changes nothing, and reads no evidence, when nothing is configured', async () => {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
        configureCIBARequest(client, approved(client));

        const { response } = await requestCIBAToken(client);

        expect(response.status).toBe(200);
        expect(evidence.reads).toEqual([]);
      });

      it('refuses with access_denied a user below the client minimum, before the request is reserved', async () => {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        const client = createCIBAClient({
          client_secret_hash: CIBA_CLIENT_SECRET_HASH,
          minimum_ial: 'IAL2',
        });
        const fetch = configureCIBARequest(client, approved(client));

        const { response, body } = await requestCIBAToken(client);

        expect(response.status).toBe(400);
        expect(body).toMatchObject({ error: 'access_denied' });
        expect(evidence.reads).toHaveLength(1);
        expect(reservedRequests(fetch)).toHaveLength(0);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('issues tokens to a user at the client minimum', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), [evidenceRow('IAL2')]);
        const client = createCIBAClient({
          client_secret_hash: CIBA_CLIENT_SECRET_HASH,
          minimum_ial: 'IAL2',
        });
        configureCIBARequest(client, approved(client));

        const { response } = await requestCIBAToken(client);

        expect(response.status).toBe(200);
      });

      it('applies the scope map to the requested scopes while assurance is on', async () => {
        setAssuranceSettings({
          'assurance.enabled': true,
          'assurance.scope_ial_requirements': IAL_SCOPE_MAP,
        });
        useEvidenceAdapter(mocks.mockD1Adapter(), [evidenceRow('IAL1')]);
        const client = createCIBAClient({ client_secret_hash: CIBA_CLIENT_SECRET_HASH });
        configureCIBARequest(client, approved(client, 'openid payment'));

        const { response, body } = await requestCIBAToken(client);

        expect(response.status).toBe(400);
        expect(body).toMatchObject({ error: 'access_denied' });
      });

      it('answers 503 and leaves the request unreserved when the evidence cannot be read', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), 'fail');
        const client = createCIBAClient({
          client_secret_hash: CIBA_CLIENT_SECRET_HASH,
          minimum_ial: 'IAL2',
        });
        const fetch = configureCIBARequest(client, approved(client));

        const { response, body } = await requestCIBAToken(client);

        expect(response.status).toBe(503);
        expect(body).toMatchObject({ error: 'temporarily_unavailable' });
        expect(reservedRequests(fetch)).toHaveLength(0);
      });
    });
  });

  describe('Device code grant state transitions', () => {
    const deviceCode = 'device-code-state-matrix';
    const clientId = 'device-client-001';

    function configureDeviceCode(
      metadata: Record<string, unknown>,
      options: {
        consumeStatus?: number;
        pollError?: Error;
        pollResponse?: Response;
        tooFast?: boolean;
      } = {}
    ) {
      const fetch = vi.fn().mockImplementation(async (request: Request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/poll') {
          if (options.pollError) throw options.pollError;
          if (options.pollResponse) return options.pollResponse.clone();
          // Like the real store: ownership first, then the evaluated and recorded poll
          const { client_id } = (await request.json()) as { client_id: string };
          if (!metadata.device_code) return Response.json({ result: 'not_found' });
          if (metadata.client_id !== client_id) return Response.json({ result: 'client_mismatch' });
          return Response.json({ result: 'ok', too_fast: options.tooFast === true, metadata });
        }
        if (pathname === '/mark-token-issued') {
          return Response.json(
            { success: options.consumeStatus === undefined },
            { status: options.consumeStatus ?? 200 }
          );
        }
        if (pathname === '/delete') return Response.json({ success: true });
        return Response.json({ error: 'not_found' }, { status: 404 });
      });
      mockEnv.DEVICE_CODE_STORE.get = vi.fn().mockReturnValue({ fetch });
      return fetch;
    }

    function baseDeviceMetadata(overrides = {}) {
      return {
        device_code: deviceCode,
        user_code: 'ABCD-EFGH',
        client_id: clientId,
        scope: 'openid profile',
        status: 'pending',
        created_at: Date.now() - 10_000,
        expires_at: Date.now() + 60_000,
        ...overrides,
      };
    }

    beforeEach(() => {
      mocks.mockGetClientCached.mockResolvedValue(
        createPublicClient({
          client_id: clientId,
          default_resource: 'https://api.example.com',
        })
      );
    });

    async function requestDeviceToken(
      options: {
        headers?: Record<string, string>;
        body?: Record<string, string>;
      } = {}
    ) {
      const ctx = createMockContext({
        headers: options.headers,
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
          client_id: clientId,
          ...options.body,
        },
        env: mockEnv,
      });
      const response = await tokenHandler(ctx);
      return {
        ctx,
        response,
        body: await parseJsonResponse<Record<string, unknown>>(response),
      };
    }

    it('records exactly one mapping failure for an approved device code', async () => {
      const store = failureStore();
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValue(
        createPublicClient({
          client_id: clientId,
          grant_types: ['urn:ietf:params:oauth:grant-type:device_code'],
          identity_mapping: { fieldMappingSetId: 'set-gone' },
        })
      );
      const { ctx, response, body } = await requestDeviceToken();
      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'invalid_client' });
      await expectOneMappingFailure(ctx, store, clientId);
    });

    it('fails closed when device storage returns no metadata', async () => {
      configureDeviceCode({});

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'expired_token',
        error_description: 'Device code has expired or is invalid',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects a device code bound to another client', async () => {
      configureDeviceCode(baseDeviceMetadata({ client_id: 'other-client' }));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Device code does not belong to this client',
      });
    });

    it('deletes denied device codes before returning access_denied', async () => {
      const fetch = configureDeviceCode(baseDeviceMetadata({ status: 'denied' }));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(403);
      expect(body).toMatchObject({ error: 'access_denied' });
      expect(
        fetch.mock.calls.some(
          ([request]) => new URL((request as Request).url).pathname === '/delete'
        )
      ).toBe(true);
    });

    it('returns expired_token for an expired device code', async () => {
      configureDeviceCode(baseDeviceMetadata({ status: 'expired' }));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'expired_token' });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects approved metadata without a bound subject', async () => {
      configureDeviceCode(baseDeviceMetadata({ status: 'approved' }));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Device code is not approved',
      });
    });

    it('rejects an approved device code when the client was removed', async () => {
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValueOnce(null);

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(401);
      expect(body).toMatchObject({ error: 'invalid_client' });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    securityRegressionIt(
      '[security regression][AO-18] rejects an unauthenticated confidential client before consuming an approved device code',
      async () => {
        const fetch = configureDeviceCode(
          baseDeviceMetadata({ status: 'approved', sub: 'user-123' })
        );
        mocks.mockGetClientCached.mockResolvedValue(
          createConfidentialClient({
            client_id: clientId,
            grant_types: ['urn:ietf:params:oauth:grant-type:device_code'],
            default_resource: 'https://api.example.com',
          })
        );

        const { response, body } = await requestDeviceToken();

        expect(response.status).toBe(401);
        expect(body).toMatchObject({ error: 'invalid_client' });
        expect(mockEnv.DEVICE_CODE_STORE.get).not.toHaveBeenCalled();
        expect(
          fetch.mock.calls.some(
            ([request]) => new URL((request as Request).url).pathname === '/mark-token-issued'
          )
        ).toBe(false);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      }
    );

    it('authenticates a confidential device client with its registered Basic method', async () => {
      const fetch = configureDeviceCode(
        baseDeviceMetadata({ status: 'approved', sub: 'user-123' })
      );
      mocks.mockGetClientCached.mockResolvedValue(
        createConfidentialClient({
          client_id: clientId,
          grant_types: ['urn:ietf:params:oauth:grant-type:device_code'],
          default_resource: 'https://api.example.com',
          client_secret_hash: CIBA_CLIENT_SECRET_HASH,
        })
      );
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: { username: clientId, password: CIBA_CLIENT_SECRET },
      });

      const { response, body } = await requestDeviceToken({
        headers: {
          Authorization: `Basic ${base64UrlEncode(`${clientId}:${CIBA_CLIENT_SECRET}`)}`,
        },
      });

      expect(response.status).toBe(200);
      expect(body).toMatchObject({ access_token: 'mock-access-token', token_type: 'Bearer' });
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      expect(
        fetch.mock.calls.some(
          ([request]) => new URL((request as Request).url).pathname === '/mark-token-issued'
        )
      ).toBe(true);
    });

    // The device authorization endpoint (packages/ar-async) issues a code to a client with only its
    // client_id exactly when this table says "public". The same table is in ar-async's
    // device-authorization-client-auth test, driven through that endpoint.
    describe.each([
      ['none', { token_endpoint_auth_method: 'none' }, true],
      [
        'none with a leftover secret',
        { token_endpoint_auth_method: 'none', client_secret_hash: 'a-secret-hash' },
        true,
      ],
      [
        'client_secret_basic',
        { token_endpoint_auth_method: 'client_secret_basic', client_secret_hash: 'a-secret-hash' },
        false,
      ],
      [
        'client_secret_post',
        { token_endpoint_auth_method: 'client_secret_post', client_secret_hash: 'a-secret-hash' },
        false,
      ],
      [
        'private_key_jwt',
        { token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [] } },
        false,
      ],
      ['legacy: no method, no secret', {}, false],
      ['legacy: no method, with a secret', { client_secret_hash: 'a-secret-hash' }, false],
    ] as Array<[string, Record<string, unknown>, boolean]>)(
      'a %s client presenting its client_id only',
      (_label, metadata, isPublic) => {
        it(`${isPublic ? 'redeems' : 'cannot redeem'} an approved device code`, async () => {
          const fetch = configureDeviceCode(
            baseDeviceMetadata({ status: 'approved', sub: 'user-123' })
          );
          mocks.mockGetClientCached.mockResolvedValue({
            client_id: clientId,
            tenant_id: 'default',
            grant_types: ['urn:ietf:params:oauth:grant-type:device_code'],
            default_resource: 'https://api.example.com',
            ...metadata,
          });

          const { response } = await requestDeviceToken();

          expect(response.status).toBe(isPublic ? 200 : 401);
          expect(
            fetch.mock.calls.some(
              ([request]) => new URL((request as Request).url).pathname === '/mark-token-issued'
            )
          ).toBe(isPublic);
        });
      }
    );

    it('rejects a concurrent redemption before signing any tokens', async () => {
      const client = createPublicClient({
        client_id: clientId,
        default_resource: 'https://api.example.com',
      });
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }), {
        consumeStatus: 409,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Device code has already been used or is not approved',
      });
      expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
    });

    it('answers 503 when the store cannot evaluate the poll', async () => {
      configureDeviceCode(baseDeviceMetadata(), {
        pollError: new Error('poll write unavailable'),
      });

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(503);
      expect(body).toMatchObject({ error: 'temporarily_unavailable' });
    });

    it('answers 503 from a store that has no /poll route (not yet deployed)', async () => {
      configureDeviceCode(baseDeviceMetadata(), {
        pollResponse: new Response('Not found', { status: 404 }),
      });

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(503);
      expect(body).toMatchObject({ error: 'temporarily_unavailable' });
    });

    it('answers slow_down when the store reports a poll before the interval', async () => {
      configureDeviceCode(baseDeviceMetadata(), { tooFast: true });

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'slow_down' });
    });

    it('answers authorization_pending for a poll the store does not report as too fast', async () => {
      configureDeviceCode(baseDeviceMetadata());

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'authorization_pending' });
    });

    it('answers expired_token for a code the store dropped for polling past the cap', async () => {
      configureDeviceCode(baseDeviceMetadata(), {
        pollResponse: Response.json({ result: 'poll_limit_exceeded' }),
      });

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ error: 'expired_token' });
    });

    it('does not let a too-fast report hide an approved code', async () => {
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }), {
        tooFast: true,
      });

      const { response } = await requestDeviceToken();

      expect(response.status).toBe(200);
    });

    it('does not return a partial response when ID token signing fails', async () => {
      const client = createPublicClient({
        client_id: clientId,
        default_resource: 'https://api.example.com',
      });
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockCreateIDToken.mockRejectedValueOnce(new Error('signing failed'));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(500);
      expect(body).toMatchObject({
        error: 'server_error',
        error_description: 'Failed to create ID token',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('does not return a partial response when access token creation fails', async () => {
      const client = createPublicClient({
        client_id: clientId,
        default_resource: 'https://api.example.com',
      });
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockCreateAccessToken.mockRejectedValueOnce(new Error('access signing failed'));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(500);
      expect(body).toMatchObject({
        error: 'server_error',
        error_description: 'Failed to create access token',
      });
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('does not return a partial response when refresh token creation fails', async () => {
      const client = createPublicClient({
        client_id: clientId,
        default_resource: 'https://api.example.com',
      });
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockCreateRefreshToken.mockRejectedValueOnce(new Error('refresh signing failed'));

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(500);
      expect(body).toMatchObject({
        error: 'server_error',
        error_description: 'Failed to create refresh token',
      });
    });

    it('issues all tokens once for an approved device code', async () => {
      const client = createPublicClient({
        client_id: clientId,
        default_resource: 'https://api.example.com',
      });
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValue(client);

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        access_token: 'mock-access-token',
        id_token: 'mock-id-token',
        refresh_token: 'mock-refresh-token',
        token_type: 'Bearer',
        scope: 'openid profile',
      });
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateRefreshToken).toHaveBeenCalledTimes(1);
    });

    it('gives a pairwise app the same pairwise sub in the ID, access and refresh tokens, with the account reference', async () => {
      const rootKey = 'ab'.repeat(32);
      const salt = 'tenant-pairwise-salt';
      (mockEnv as unknown as Record<string, unknown>).OBJECT_ENCRYPTION_ROOT_KEY = rootKey;
      Object.assign(
        mockEnv.KEY_MANAGER.get(mockEnv.KEY_MANAGER.idFromName('default-v3')) as unknown as Record<
          string,
          unknown
        >,
        { getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: salt } }) }
      );
      const createFamilyRpc = vi.fn(async () => ({
        version: 1,
        newJti: 'rt-jti-001',
        expiresIn: 2592000,
        allowedScope: 'openid offline_access',
      }));
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ createFamilyRpc });
      mocks.mockGetClientCached.mockResolvedValue(
        createPublicClient({
          client_id: clientId,
          default_resource: 'https://api.example.com',
          subject_type: 'pairwise',
          redirect_uris: ['https://app.example.com/callback'],
        })
      );
      configureDeviceCode(
        baseDeviceMetadata({
          status: 'approved',
          sub: 'user-123',
          scope: 'openid offline_access',
        })
      );

      const { response } = await requestDeviceToken();

      expect(response.status).toBe(200);
      const expected = await computeIdentifier({
        algorithm: 'authrim_sha256',
        value: 'user-123',
        audience: 'app.example.com',
        salt: new TextEncoder().encode(salt),
      });
      const access = mocks.mockCreateAccessToken.mock.calls[0][0] as Record<string, unknown>;
      const refresh = mocks.mockCreateRefreshToken.mock.calls[0][0] as Record<string, unknown>;
      for (const claims of [access, refresh]) {
        expect(claims.sub).toBe(expected);
        expect(JSON.stringify(claims)).not.toContain('user-123');
        await expect(
          openSubjectReference(
            { OBJECT_ENCRYPTION_ROOT_KEY: rootKey },
            { tenantId: 'default', clientId },
            claims.authrim_subject_ref as string
          )
        ).resolves.toBe('user-123');
      }
      // The refresh token verifies on refresh as the other grants' do: issuer and audience.
      expect(typeof refresh.iss).toBe('string');
      expect(refresh.aud).toBe(clientId);
      // The family is kept by the account id, and records the sub the app was given.
      expect(createFamilyRpc).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-123', issuedSubject: expected })
      );
    });

    describe('the target of an app registered without one of its own', () => {
      // A registration (POST /register) without the authorization code grant copies the tenant's
      // dcr.default_audience / dcr.default_resource into the app's columns. The token endpoint
      // reads only those columns.
      it('names the tenant default the app was given, without a resource in the request', async () => {
        configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
        mocks.mockGetClientCached.mockResolvedValue(
          createPublicClient({
            client_id: clientId,
            default_resource: 'https://api.example.com/v1',
            default_audience: 'urn:example:api',
          })
        );

        const { response } = await requestDeviceToken();

        expect(response.status).toBe(200);
        expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
          expect.objectContaining({ aud: 'https://api.example.com/v1' }),
          expect.anything(),
          expect.any(String),
          expect.any(Number),
          expect.any(String),
          expect.objectContaining({ tokenFamily: expect.anything() as unknown })
        );
      });

      it('uses the audience when the tenant default has no resource', async () => {
        configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
        mocks.mockGetClientCached.mockResolvedValue(
          createPublicClient({
            client_id: clientId,
            default_resource: undefined,
            default_audience: 'urn:example:api',
          })
        );

        const { response } = await requestDeviceToken();

        expect(response.status).toBe(200);
        expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
          expect.objectContaining({ aud: 'urn:example:api' }),
          expect.anything(),
          expect.any(String),
          expect.any(Number),
          expect.any(String),
          expect.objectContaining({ tokenFamily: expect.anything() as unknown })
        );
      });

      it('has no target without a default: invalid_target, no token', async () => {
        configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
        mocks.mockGetClientCached.mockResolvedValue(
          createPublicClient({
            client_id: clientId,
            default_resource: undefined,
            default_audience: undefined,
          })
        );

        const { response, body } = await requestDeviceToken();

        expect(response.status).toBe(400);
        expect(body).toMatchObject({
          error: 'invalid_target',
          error_description: 'No target resource is configured for this access token',
        });
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });
    });

    it("caps the access token at the tenant profile's lifetime, as every grant does", async () => {
      configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
      mocks.mockGetClientCached.mockResolvedValue(createPublicClient({ client_id: clientId }));
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 900,
        allows_refresh_token: true,
      });

      const { response, body } = await requestDeviceToken();

      expect(response.status).toBe(200);
      expect((body as { expires_in: number }).expires_in).toBe(900);
    });

    describe('identity assurance (IAL)', () => {
      const publicClient = (overrides: Record<string, unknown> = {}) =>
        createPublicClient({
          client_id: clientId,
          default_resource: 'https://api.example.com',
          ...overrides,
        });
      const reserved = (fetch: ReturnType<typeof vi.fn>) =>
        fetch.mock.calls.filter(
          ([request]) => new URL((request as Request).url).pathname === '/mark-token-issued'
        );

      it('changes nothing, and reads no evidence, when nothing is configured', async () => {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
        mocks.mockGetClientCached.mockResolvedValue(publicClient());

        const { response } = await requestDeviceToken();

        expect(response.status).toBe(200);
        expect(evidence.reads).toEqual([]);
      });

      it('refuses with access_denied a user below the client minimum, before the code is reserved', async () => {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        const fetch = configureDeviceCode(
          baseDeviceMetadata({ status: 'approved', sub: 'user-123' })
        );
        mocks.mockGetClientCached.mockResolvedValue(publicClient({ minimum_ial: 'IAL2' }));

        const { response, body } = await requestDeviceToken();

        expect(response.status).toBe(403);
        expect(body).toMatchObject({ error: 'access_denied' });
        expect(evidence.reads).toHaveLength(1);
        expect(reserved(fetch)).toHaveLength(0);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('stops an approval whose evidence has been revoked since', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), [
          evidenceRow('IAL2', { revoked_at: Date.now() - 10 }),
        ]);
        configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
        mocks.mockGetClientCached.mockResolvedValue(publicClient({ minimum_ial: 'IAL2' }));

        const { response, body } = await requestDeviceToken();

        expect(response.status).toBe(403);
        expect(body).toMatchObject({ error: 'access_denied' });
      });

      it('issues tokens to a user at the client minimum', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), [evidenceRow('IAL3')]);
        configureDeviceCode(baseDeviceMetadata({ status: 'approved', sub: 'user-123' }));
        mocks.mockGetClientCached.mockResolvedValue(publicClient({ minimum_ial: 'IAL2' }));

        const { response } = await requestDeviceToken();

        expect(response.status).toBe(200);
      });

      it('applies the scope map to the requested scopes while assurance is on', async () => {
        setAssuranceSettings({
          'assurance.enabled': true,
          'assurance.scope_ial_requirements': IAL_SCOPE_MAP,
        });
        useEvidenceAdapter(mocks.mockD1Adapter(), []);
        configureDeviceCode(
          baseDeviceMetadata({ status: 'approved', sub: 'user-123', scope: 'openid payment' })
        );
        mocks.mockGetClientCached.mockResolvedValue(publicClient());

        const { response, body } = await requestDeviceToken();

        expect(response.status).toBe(403);
        expect(body).toMatchObject({ error: 'access_denied' });
      });

      it('answers 503 and leaves the code unreserved when the evidence cannot be read', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), 'fail');
        const fetch = configureDeviceCode(
          baseDeviceMetadata({ status: 'approved', sub: 'user-123' })
        );
        mocks.mockGetClientCached.mockResolvedValue(publicClient({ minimum_ial: 'IAL2' }));

        const { response, body } = await requestDeviceToken();

        expect(response.status).toBe(503);
        expect(body).toMatchObject({ error: 'temporarily_unavailable' });
        expect(reserved(fetch)).toHaveLength(0);
      });
    });
  });

  // ==========================================================================
  // Direct Auth custom grant
  // ==========================================================================

  describe('Direct Auth custom grant', () => {
    beforeEach(() => {
      const prepare = mockEnv.TDB_TEST_CORE.prepare.getMockImplementation();
      if (!prepare) throw new Error('The core DB fixture must provide prepared statements');
      mockEnv.TDB_TEST_CORE.prepare.mockImplementation((sql: string) => {
        const statement = prepare(sql);
        const row = directFlowFixtureRow(sql);
        if (row) statement.first.mockResolvedValue(row);
        return statement;
      });
    });
    it('records exactly one mapping failure for a redeemed Direct Auth artifact', async () => {
      const store = failureStore();
      const client = createPublicClient({ identity_mapping: { fieldMappingSetId: 'set-gone' } });
      const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const data = createAuthCodeData({ redirectUri: DIRECT_AUTH_REDIRECT_URI, sid: undefined });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: vi.fn().mockResolvedValue({
          challenge: await createPkceChallenge(verifier),
          userId: data.userId,
          metadata: {
            runtime_interaction_id: 'direct-flow',
            flow_final_artifact: true,
            flow_session_id: 'flow-session',
            client_id: client.client_id,
            channel: 'browser',
            transaction_id: 'txn-b6',
          },
        }),
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(data),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });
      const ctx = createMockContext({
        headers: { DPoP: 'dpop-proof' },
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'artifact-b6',
          client_id: client.client_id,
          code_verifier: verifier,
          channel: 'browser',
        },
        env: mockEnv,
      });
      const response = await tokenHandler(ctx);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_client' });
      await expectOneMappingFailure(ctx, store, client.client_id);
    });
    describe('identity assurance (IAL)', () => {
      async function finishDirectAuth(
        clientOverrides: Partial<TestClientMetadata>,
        rows: Array<Record<string, unknown>> | 'fail'
      ) {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), rows);
        const client = createPublicClient(clientOverrides);
        const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
        const authCodeData = createAuthCodeData({
          redirectUri: DIRECT_AUTH_REDIRECT_URI,
          sid: undefined,
        });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
          consumeChallengeRpc: vi.fn().mockResolvedValue({
            challenge: await createPkceChallenge(codeVerifier),
            userId: authCodeData.userId,
            metadata: {
              runtime_interaction_id: 'direct-flow',
              flow_final_artifact: true,
              flow_session_id: 'flow-session',
              client_id: client.client_id,
              channel: 'browser',
              transaction_id: 'txn-1',
            },
          }),
        });
        mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });
        const response = await tokenHandler(
          createMockContext({
            headers: { DPoP: 'dpop-proof' },
            body: {
              grant_type: DIRECT_AUTH_GRANT_TYPE,
              direct_auth_artifact: 'direct-artifact-001',
              client_id: client.client_id,
              code_verifier: codeVerifier,
              channel: 'browser',
            },
            env: mockEnv,
          })
        );
        return { response, evidence };
      }

      it('reads no evidence when nothing is configured', async () => {
        const { response, evidence } = await finishDirectAuth({}, []);

        expect(response.status).toBe(200);
        expect(evidence.reads).toEqual([]);
      });

      it('refuses a user below the client minimum', async () => {
        const { response } = await finishDirectAuth({ minimum_ial: 'IAL2' }, []);

        expect(response.status).toBe(400);
        expect((await parseJsonResponse<{ error: string }>(response)).error).toBe('invalid_grant');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('issues tokens to a user at the client minimum', async () => {
        const { response } = await finishDirectAuth({ minimum_ial: 'IAL2' }, [evidenceRow('IAL2')]);

        expect(response.status).toBe(200);
      });
    });

    it('refuses an artifact made for the browser session alone (a SAML re-authentication)', async () => {
      const client = createPublicClient();
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const authCodeData = createAuthCodeData({
        redirectUri: DIRECT_AUTH_REDIRECT_URI,
        sid: undefined,
      });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: vi.fn().mockResolvedValue({
          challenge: await createPkceChallenge(codeVerifier),
          userId: authCodeData.userId,
          metadata: {
            runtime_interaction_id: 'direct-flow',
            flow_final_artifact: true,
            flow_session_id: 'flow-session',
            client_id: client.client_id,
            channel: 'browser',
            transaction_id: 'txn-saml',
            browser_session_only: true,
          },
        }),
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          headers: { DPoP: 'dpop-proof' },
          body: {
            grant_type: DIRECT_AUTH_GRANT_TYPE,
            direct_auth_artifact: 'direct-artifact-saml',
            client_id: client.client_id,
            code_verifier: codeVerifier,
            channel: 'browser',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(400);
      expect((await parseJsonResponse<{ error: string }>(response)).error).toBe('invalid_grant');
      expect(consumeCodeRpcMock).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should redeem a bound Direct Auth artifact via the canonical token endpoint', async () => {
      const client = createPublicClient();
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const codeChallenge = await createPkceChallenge(codeVerifier);
      const authCodeData = createAuthCodeData({
        redirectUri: DIRECT_AUTH_REDIRECT_URI,
        sid: undefined,
      });
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: codeChallenge,
        userId: authCodeData.userId,
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: client.client_id,
          channel: 'browser',
          transaction_id: 'txn-001',
        },
      });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        headers: {
          DPoP: 'dpop-proof',
        },
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: codeVerifier,
          channel: 'browser',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ access_token: string; session?: unknown }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBe('mock-access-token');
      expect(body.session).toBeUndefined();
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ cnf: { jkt: 'browser-jkt' } }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
      expect(consumeArtifactRpcMock).toHaveBeenCalledWith({
        id: 'direct_auth:direct-artifact-001',
        tenantId: 'default',
        type: 'direct_auth_code',
      });
      expect(consumeCodeRpcMock).toHaveBeenCalledWith({
        code: 'direct-artifact-001',
        tenantId: 'default',
        clientId: client.client_id,
        codeVerifier,
        expectedRedirectUri: DIRECT_AUTH_REDIRECT_URI,
        enforceDpopBinding: true,
        expectedDpopJkt: 'browser-jkt',
        expectedAuthorizationServer: 'default',
        expectedSubjectType: 'end_user',
      });
    });

    it('reads the assurance settings once, so nothing fails after the artifact is spent', async () => {
      const client = createPublicClient();
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const authCodeData = createAuthCodeData({ redirectUri: DIRECT_AUTH_REDIRECT_URI });
      // The settings store fails after the first read (as when the cache expires meanwhile).
      const resolveSettings = mocks.mockResolveEffectiveSettings.getMockImplementation()!;
      let assuranceReads = 0;
      mocks.mockResolveEffectiveSettings.mockImplementation(
        async (...args: Parameters<typeof resolveSettings>) => {
          if (args[1] !== 'assurance') return resolveSettings(...args);
          assuranceReads += 1;
          if (assuranceReads > 1) throw new Error('KV unavailable');
          return { 'assurance.enabled': true };
        }
      );
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: await createPkceChallenge(codeVerifier),
        userId: authCodeData.userId,
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: client.client_id,
          channel: 'browser',
        },
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          headers: { DPoP: 'dpop-proof' },
          body: {
            grant_type: DIRECT_AUTH_GRANT_TYPE,
            direct_auth_artifact: 'direct-artifact-assurance',
            client_id: client.client_id,
            code_verifier: codeVerifier,
            channel: 'browser',
          },
          env: mockEnv,
        })
      );

      expect(consumeArtifactRpcMock).toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(assuranceReads).toBe(1);
    });

    it.each([
      ['an AAL below the default', { aal: 'AAL1' }, 400],
      ['no AAL recorded', {}, 400],
      ['the default AAL', { aal: 'AAL2' }, 200],
    ])(
      'issues Direct Auth tokens for %s only when it meets the default',
      async (_label, extra, status) => {
        const client = createPublicClient();
        const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
        const authCodeData = createAuthCodeData({
          redirectUri: DIRECT_AUTH_REDIRECT_URI,
          ...extra,
        } as Parameters<typeof createAuthCodeData>[0]);
        const resolveSettings = mocks.mockResolveEffectiveSettings.getMockImplementation()!;
        mocks.mockResolveEffectiveSettings.mockImplementation(
          async (...args: Parameters<typeof resolveSettings>) =>
            args[1] === 'assurance'
              ? { 'assurance.enabled': true, 'assurance.default_aal': 'AAL2' }
              : resolveSettings(...args)
        );
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
          consumeChallengeRpc: vi.fn().mockResolvedValue({
            challenge: await createPkceChallenge(codeVerifier),
            userId: authCodeData.userId,
            metadata: {
              runtime_interaction_id: 'direct-flow',
              flow_final_artifact: true,
              flow_session_id: 'flow-session',
              client_id: client.client_id,
              channel: 'browser',
            },
          }),
        });
        mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });

        const response = await tokenHandler(
          createMockContext({
            headers: { DPoP: 'dpop-proof' },
            body: {
              grant_type: DIRECT_AUTH_GRANT_TYPE,
              direct_auth_artifact: 'direct-artifact-aal',
              client_id: client.client_id,
              code_verifier: codeVerifier,
              channel: 'browser',
            },
            env: mockEnv,
          })
        );

        expect(response.status).toBe(status);
        if (status === 400) {
          expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(
            'invalid_grant'
          );
        }
      }
    );

    it('should use client default_resource as the Direct Auth access token audience', async () => {
      const client = createPublicClient({ default_resource: 'svc://browser-api' });
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const codeChallenge = await createPkceChallenge(codeVerifier);
      const authCodeData = createAuthCodeData({
        redirectUri: DIRECT_AUTH_REDIRECT_URI,
        sid: undefined,
      });
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: codeChallenge,
        userId: authCodeData.userId,
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: client.client_id,
          channel: 'browser',
          transaction_id: 'txn-001',
        },
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          headers: {
            DPoP: 'dpop-proof',
          },
          body: {
            grant_type: DIRECT_AUTH_GRANT_TYPE,
            direct_auth_artifact: 'direct-artifact-001',
            client_id: client.client_id,
            code_verifier: codeVerifier,
            channel: 'browser',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ aud: 'svc://browser-api', cnf: { jkt: 'browser-jkt' } }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should reject a Direct Auth artifact when channel binding mismatches', async () => {
      const client = createPublicClient();
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const codeChallenge = await createPkceChallenge(codeVerifier);
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: codeChallenge,
        userId: 'user-001',
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: client.client_id,
          channel: 'native',
          transaction_id: 'txn-001',
        },
      });

      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });

      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: codeVerifier,
          channel: 'browser',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });

    it('should reject a Direct Auth artifact redeem request when channel is missing', async () => {
      const client = createPublicClient();
      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('channel');
      expect(mocks.mockGetChallengeStoreByChallengeId).not.toHaveBeenCalled();
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });

    it('should reject a Direct Auth artifact redeem request when channel is unsupported', async () => {
      const client = createPublicClient();
      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
          channel: 'desktop',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('channel must be browser, native, or server');
      expect(mocks.mockGetChallengeStoreByChallengeId).not.toHaveBeenCalled();
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });

    it('should reject a Direct Auth artifact when client binding mismatches', async () => {
      const client = createPublicClient();
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const codeChallenge = await createPkceChallenge(codeVerifier);
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: codeChallenge,
        userId: 'user-001',
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: 'other-client',
          channel: 'browser',
          transaction_id: 'txn-001',
        },
      });

      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });

      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: codeVerifier,
          channel: 'browser',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_description).toContain('client binding mismatch');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });

    it('should reject a Direct Auth artifact when provider binding mismatches', async () => {
      const client = createPublicClient();
      const codeVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const codeChallenge = await createPkceChallenge(codeVerifier);
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: codeChallenge,
        userId: 'user-001',
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: client.client_id,
          channel: 'browser',
          provider_slug: 'google',
        },
      });

      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });

      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: codeVerifier,
          channel: 'browser',
          provider_id: 'github',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_description).toContain('provider binding mismatch');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });

    it('should reject a Direct Auth artifact when PKCE verification fails', async () => {
      const client = createPublicClient();
      const originalVerifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
      const codeChallenge = await createPkceChallenge(originalVerifier);
      const consumeArtifactRpcMock = vi.fn().mockResolvedValue({
        challenge: codeChallenge,
        userId: 'user-001',
        metadata: {
          runtime_interaction_id: 'direct-flow',
          flow_final_artifact: true,
          flow_session_id: 'flow-session',
          client_id: client.client_id,
          channel: 'browser',
          transaction_id: 'txn-001',
        },
      });

      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });

      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: 'differentabcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
          channel: 'browser',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_description).toContain('PKCE verification failed');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });

    it('should reject a replayed or expired Direct Auth artifact before token issuance', async () => {
      const client = createPublicClient();
      const consumeArtifactRpcMock = vi.fn().mockRejectedValue(new Error('Challenge not found'));

      mocks.mockGetChallengeStoreByChallengeId.mockResolvedValue({
        consumeChallengeRpc: consumeArtifactRpcMock,
      });

      const ctx = createMockContext({
        body: {
          grant_type: DIRECT_AUTH_GRANT_TYPE,
          direct_auth_artifact: 'direct-artifact-001',
          client_id: client.client_id,
          code_verifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
          channel: 'browser',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_description).toContain('invalid or expired');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
    });
  });

  describe('Authorization code ID token claims', () => {
    function configureAuthorizationCodeExchange() {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
      });
      const authCodeData = createAuthCodeData();
      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });
      return { client, authCodeData };
    }

    async function exchangeAuthorizationCode() {
      const { client, authCodeData } = configureAuthorizationCodeExchange();
      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      return {
        response,
        body: await parseJsonResponse<{ error: string; error_description: string }>(response),
      };
    }

    it('should preserve OIDC auth_time, acr, and amr from the authorization code', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
      });
      const authCodeData = createAuthCodeData({
        authTime: 1700000123,
        acr: 'urn:mace:incommon:iap:silver',
        amr: ['passkey', 'webauthn'],
      });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledWith(
        expect.objectContaining({
          auth_time: 1700000123,
          acr: 'urn:mace:incommon:iap:silver',
          amr: ['passkey', 'webauthn'],
        }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        'RS256',
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    describe('the session-client the logout token is sent from', () => {
      afterEach(() => {
        mocks.mappedIdTokenSub.value = undefined;
      });

      async function exchangeWithinSession() {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'client_secret_post',
        });
        const authCodeData = createAuthCodeData({ sid: 'oidc-sid-001', sessionId: 'session-001' });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });
        const registerClientRpc = vi.fn(async (input: Record<string, unknown>) => ({
          id: 'sc-1',
          tenant_id: input.tenantId,
          session_id: input.sessionId,
          client_id: input.clientId,
          first_token_at: 1,
          last_token_at: 1,
          last_seen_at: null,
        }));
        mockEnv.SESSION_CLIENT_STORE.get = vi.fn().mockReturnValue({
          registerClientRpc,
          registerOidcSidAliasRpc: vi.fn().mockResolvedValue(undefined),
        });
        const ctx = createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });
        const response = await tokenHandler(ctx);
        const waitUntil = ctx.executionCtx.waitUntil as ReturnType<typeof vi.fn>;
        await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
        return { response, registerClientRpc, client };
      }

      it("records the sub the app's ID token carries when its identity mapping issues one", async () => {
        mocks.mappedIdTokenSub.value = 'pairwise-sub-for-app';
        (mockEnv as unknown as Record<string, unknown>).OBJECT_ENCRYPTION_ROOT_KEY = 'ab'.repeat(
          32
        );

        const { response, registerClientRpc, client } = await exchangeWithinSession();

        expect(response.status).toBe(200);
        expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({
          sub: 'pairwise-sub-for-app',
        });
        expect(registerClientRpc).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'session-001',
            clientId: client.client_id,
            oidcSid: 'oidc-sid-001',
            oidcSub: 'pairwise-sub-for-app',
          })
        );
      });

      securityRegressionIt(
        'refuses to issue an ID token with a mapped sub it cannot seal an account reference for',
        async () => {
          // The mapped sub equals another user's id: without the reference it would name them.
          mocks.mappedIdTokenSub.value = 'user-002';

          const { response } = await exchangeWithinSession();
          const body = await parseJsonResponse<Record<string, unknown>>(response);

          expect(response.status).toBe(500);
          expect(body).toEqual({
            error: 'server_error',
            error_description: 'Failed to create ID token',
          });
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        }
      );

      it("records the user's id when the app's ID token carries it", async () => {
        const { response, registerClientRpc } = await exchangeWithinSession();

        expect(response.status).toBe(200);
        expect(registerClientRpc).toHaveBeenCalledWith(
          expect.objectContaining({ oidcSub: 'user-001' })
        );
      });
    });

    it('rejects token issuance when the account is no longer allowed to authenticate', async () => {
      mocks.mockEnsureAccountAuthenticationState.mockRejectedValueOnce(
        new Error('account_authentication_not_allowed')
      );

      const { response, body } = await exchangeAuthorizationCode();

      expect(response.status).toBe(400);
      expect(body).toEqual({
        error: 'invalid_grant',
        error_description: 'The provided authorization grant is invalid, expired, or revoked',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('returns temporarily_unavailable when account authentication state cannot be loaded', async () => {
      mocks.mockEnsureAccountAuthenticationState.mockRejectedValueOnce(
        new Error('session revocation store unavailable')
      );

      const { response, body } = await exchangeAuthorizationCode();

      expect(response.status).toBe(503);
      expect(body).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'Authentication state is unavailable',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Native SSO token exchange
  // ==========================================================================

  describe('Native SSO token exchange', () => {
    it('records exactly one mapping failure for Native SSO', async () => {
      const store = failureStore();
      const client = setupNativeSSOValidationTest(
        {},
        { identity_mapping: { fieldMappingSetId: 'set-gone' } }
      );
      const ctx = createNativeSSOTokenExchangeContext(client.client_id);
      const response = await tokenHandler(ctx);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_client' });
      await expectOneMappingFailure(ctx, store, client.client_id);
    });
    function setupNativeSSOValidationTest(
      payloadOverrides: Record<string, unknown> = {},
      clientOverrides: Partial<TestClientMetadata> = {}
    ) {
      const client = createConfidentialClient({
        client_id: 'native-client-001',
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        token_exchange_allowed: true,
        native_sso_enabled: true,
        allowed_scopes: ['openid', 'profile'],
        ...clientOverrides,
      });
      const now = Math.floor(Date.now() / 1000);

      setSystemSettings({
        oidc: {
          tokenExchange: {
            enabled: true,
            allowedSubjectTokenTypes: ['id_token'],
          },
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        allows_token_exchange: true,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
        ok: true,
        entity: {
          id: 'ds-001',
          user_id: 'user-001',
          session_id: 'sid-001',
          device_platform: 'ios',
          last_used_at: now * 1000,
          use_count: 0,
        },
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'https://auth.example.com',
        sub: 'user-001',
        aud: client.client_id,
        exp: now + 3600,
        ds_hash: 'presented-ds-hash',
        authrim_subject_account: true,
        scope: 'openid profile',
        ...payloadOverrides,
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'RS256', kid: 'test-kid-001' });
      mocks.mockCalculateDsHash.mockResolvedValue('presented-ds-hash');
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });

      return client;
    }

    function createNativeSSOTokenExchangeContext(
      clientId: string,
      overrides: Record<string, string | undefined> = {}
    ) {
      const body: Record<string, string> = {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        client_id: clientId,
        client_secret: 'valid-secret',
        subject_token: 'subject-id-token',
        subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
        actor_token: 'presented-device-secret',
        actor_token_type: DEVICE_SECRET_TOKEN_TYPE,
        scope: 'openid profile',
      };
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
          delete body[key];
        } else {
          body[key] = value;
        }
      }

      return createMockContext({
        body,
        env: mockEnv,
      });
    }

    function setupRoutedNativeSSORoute(accountId = 'account:user-001') {
      const coreDb = mocks.mockD1Adapter();
      const tenantMetadataContext = {
        tenantId: 'default',
        coreDb,
      };
      mocks.mockGetTenantMetadataContextFromHono.mockReturnValue(tenantMetadataContext);
      mocks.mockResolveDeviceSecretRouteHint.mockResolvedValue({
        tenantId: 'default',
        accountId,
        issuedAt: 1_700_000_000_000,
        expiresAt: 1_702_592_000_000,
      });
      mocks.mockResolveAccountDataContextFromHono.mockImplementation(
        async (c: { set(key: string, value: unknown): void }, requestedAccountId: string) => {
          const accountDataContext = {
            tenantId: 'default',
            accountId: requestedAccountId,
            legacyUserId: requestedAccountId.slice('account:'.length),
            membership: {},
            coreDb,
            piiDb: coreDb,
            coreBindingRef: 'D1_USERS_001',
            piiBindingRef: 'D1_PII_001',
            coreResidencyPartition: 'global',
            piiResidencyPartition: 'global',
            accountRouteGeneration: 1,
            userCacheScope: 'tenant-account',
            piiCacheMode: 'disabled',
          };
          c.set('tenantMetadataContext', tenantMetadataContext);
          c.set('accountDataContext', accountDataContext);
          return accountDataContext;
        }
      );
    }

    function setupNativeSSOPublicClientTest(payloadOverrides: Record<string, unknown> = {}) {
      const client = createPublicClient({
        client_id: 'native-public-client-001',
        grant_types: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        token_exchange_allowed: true,
        native_sso_enabled: true,
        application_type: 'native',
        allowed_scopes: ['openid', 'profile'],
      });
      const now = Math.floor(Date.now() / 1000);

      setSystemSettings({
        oidc: {
          tokenExchange: {
            enabled: true,
            allowedSubjectTokenTypes: ['id_token'],
          },
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        allows_token_exchange: true,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
        ok: true,
        entity: {
          id: 'ds-001',
          user_id: 'user-001',
          session_id: 'sid-001',
          device_platform: 'ios',
          last_used_at: now * 1000,
          use_count: 0,
        },
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'https://auth.example.com',
        sub: 'user-001',
        aud: client.client_id,
        exp: now + 3600,
        ds_hash: 'presented-ds-hash',
        authrim_subject_account: true,
        scope: 'openid profile',
        ...payloadOverrides,
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'RS256', kid: 'test-kid-001' });
      mocks.mockCalculateDsHash.mockResolvedValue('presented-ds-hash');

      return client;
    }

    function createNativeSSOPublicClientContext(
      clientId: string,
      overrides: Record<string, string | undefined> = {}
    ) {
      const body: Record<string, string> = {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        client_id: clientId,
        subject_token: 'subject-id-token',
        subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
        actor_token: 'presented-device-secret',
        actor_token_type: DEVICE_SECRET_TOKEN_TYPE,
        scope: 'openid profile',
        channel: 'native',
      };
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
          delete body[key];
        } else {
          body[key] = value;
        }
      }

      return createMockContext({
        body,
        env: mockEnv,
      });
    }

    it('should require a DPoP proof before accepting a device_secret', async () => {
      const client = createConfidentialClient({
        client_id: 'native-client-001',
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        token_exchange_allowed: true,
        native_sso_enabled: true,
        allowed_scopes: ['openid', 'profile'],
      });

      setSystemSettings({
        oidc: {
          tokenExchange: {
            enabled: true,
            allowedSubjectTokenTypes: ['id_token'],
          },
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        allows_token_exchange: true,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          client_id: client.client_id,
          client_secret: 'valid-secret',
          subject_token: 'subject-id-token',
          subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
          actor_token: 'presented-device-secret',
          actor_token_type: DEVICE_SECRET_TOKEN_TYPE,
          scope: 'openid profile',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{
        error: string;
        error_description: string;
        error_details?: { code?: string };
      }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('required');
      expect(body.error_details?.code).toBe('dpop_proof_missing');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should reject an invalid DPoP proof before accepting a device_secret', async () => {
      const client = createConfidentialClient({
        client_id: 'native-client-001',
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        token_exchange_allowed: true,
        native_sso_enabled: true,
        allowed_scopes: ['openid', 'profile'],
      });

      setSystemSettings({
        oidc: {
          tokenExchange: {
            enabled: true,
            allowedSubjectTokenTypes: ['id_token'],
          },
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        allows_token_exchange: true,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({
        valid: false,
        error_description: 'DPoP proof signature is invalid',
      });

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          client_id: client.client_id,
          client_secret: 'valid-secret',
          subject_token: 'subject-id-token',
          subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
          actor_token: 'presented-device-secret',
          actor_token_type: DEVICE_SECRET_TOKEN_TYPE,
          scope: 'openid profile',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{
        error: string;
        error_details?: { code?: string };
      }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_details?.code).toBe('dpop_proof_invalid');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should allow an eligible native public client with channel=native and DPoP', async () => {
      const client = setupNativeSSOPublicClientTest();
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });

      const response = await tokenHandler(createNativeSSOPublicClientContext(client.client_id));
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBe('mock-access-token');
      expect(body.token_type).toBe('DPoP');
      expectNativeSSOInstallationMetadata(body, client.client_id);
      expect(mocks.mockVerifyClientSecretHash).not.toHaveBeenCalled();
    });

    it('verifies a subject ID Token signed with ES256 with the tenant OIDC key of that algorithm', async () => {
      const client = setupNativeSSOPublicClientTest();
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'oidc-es256' });
      const es256Key = { type: 'public' } as unknown as CryptoKey;
      mocks.mockImportIssuedTokenKey.mockResolvedValue({ key: es256Key, algorithm: 'ES256' });

      const response = await tokenHandler(createNativeSSOPublicClientContext(client.client_id));

      expect(response.status).toBe(200);
      expect(mocks.mockImportIssuedTokenKey).toHaveBeenCalledWith([], 'subject-id-token');
      expect(mocks.mockVerifyToken).toHaveBeenCalledWith(
        'subject-id-token',
        es256Key,
        expect.any(String),
        expect.objectContaining({ algorithms: ['ES256'] })
      );
    });

    describe("with an ID token whose sub is an identity mapping's pairwise or persistent identifier", () => {
      const ROOT_KEY = 'ab'.repeat(32);

      async function referenceFor(userId: string, clientId = 'native-client-001') {
        return sealSubjectReference(
          { OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY },
          { tenantId: 'default', clientId },
          userId
        );
      }

      function useRootKey(key: string | undefined) {
        (mockEnv as unknown as Record<string, unknown>).OBJECT_ENCRYPTION_ROOT_KEY = key;
      }

      it('exchanges it for the user the sealed reference names, and issues tokens for that user', async () => {
        const client = setupNativeSSOValidationTest({
          sub: 'alice',
          authrim_subject_ref: await referenceFor('user-001'),
        });
        useRootKey(ROOT_KEY);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(response.status).toBe(200);
        // The access token and the new ID token's claims start from the user, not the public sub.
        expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
          sub: 'user-001',
        });
        expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({ sub: 'user-001' });
      });

      it('refuses it when the reference names a user other than the device secret owner', async () => {
        const client = setupNativeSSOValidationTest({
          sub: 'alice',
          authrim_subject_ref: await referenceFor('someone-else'),
        });
        useRootKey(ROOT_KEY);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        const body = await parseJsonResponse<Record<string, unknown>>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        // Refused before the device secret's use is consumed.
        expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
      });

      it('refuses it when the reference was sealed for another client', async () => {
        const client = setupNativeSSOValidationTest({
          sub: 'alice',
          authrim_subject_ref: await referenceFor('user-001', 'another-client'),
        });
        useRootKey(ROOT_KEY);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        const body = await parseJsonResponse<Record<string, unknown>>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        // Refused before the device secret's use is consumed.
        expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
      });

      it('refuses it when it carries no reference, as a sub that is not the owner', async () => {
        const client = setupNativeSSOValidationTest({ sub: 'alice' });
        useRootKey(ROOT_KEY);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        const body = await parseJsonResponse<Record<string, unknown>>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        // Refused before the device secret's use is consumed.
        expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
      });

      it('is retryable (503) without consuming a use of the device secret while the key is unavailable', async () => {
        const client = setupNativeSSOValidationTest({
          sub: 'alice',
          authrim_subject_ref: await referenceFor('user-001'),
        });
        useRootKey(undefined);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        const body = await parseJsonResponse<Record<string, unknown>>(response);

        expect(response.status).toBe(503);
        expect(body.error).toBe('temporarily_unavailable');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
      });

      it('succeeds on a retry once the key is back, consuming the secret only then', async () => {
        const client = setupNativeSSOValidationTest({
          sub: 'alice',
          authrim_subject_ref: await referenceFor('user-001'),
          jti: 'id-token-jti-1',
        });
        useRootKey(undefined);
        const first = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        expect(first.status).toBe(503);
        expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
        // The ID token was not marked used by the failed attempt.
        expect(mocks.replayJtis.has('native-sso-id-token:id-token-jti-1')).toBe(false);

        useRootKey(ROOT_KEY);
        const retry = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(retry.status).toBe(200);
        expect(mocks.mockDeviceSecretRepository.validateAndUse).toHaveBeenCalledTimes(1);
        expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
          sub: 'user-001',
        });
      });

      securityRegressionIt(
        'refuses an ID token with neither a reference nor the mark that its sub is the user id',
        async () => {
          // Issued without the key to seal a reference (or before ID tokens marked their sub):
          // its mapped sub happens to equal the device secret owner's id.
          const client = setupNativeSSOValidationTest({
            sub: 'user-001',
            authrim_subject_account: undefined,
          });
          useRootKey(ROOT_KEY);

          const response = await tokenHandler(
            createNativeSSOTokenExchangeContext(client.client_id)
          );
          const body = await parseJsonResponse<Record<string, unknown>>(response);

          expect(response.status).toBe(400);
          expect(body.error).toBe('invalid_grant');
          expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
          expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
        }
      );

      it('gives a pairwise app its own pairwise sub in the access and refresh tokens, with the account reference', async () => {
        const salt = 'tenant-pairwise-salt';
        Object.assign(
          mockEnv.KEY_MANAGER.get(
            mockEnv.KEY_MANAGER.idFromName('default-v3')
          ) as unknown as Record<string, unknown>,
          { getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: salt } }) }
        );
        const client = setupNativeSSOValidationTest(
          { sub: 'user-001' },
          { subject_type: 'pairwise', redirect_uris: ['https://native.example.com/callback'] }
        );
        useRootKey(ROOT_KEY);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(response.status).toBe(200);
        const expected = await computeIdentifier({
          algorithm: 'authrim_sha256',
          value: 'user-001',
          audience: 'native.example.com',
          salt: new TextEncoder().encode(salt),
        });
        const access = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<
          string,
          unknown
        >;
        expect(access.sub).toBe(expected);
        expect(JSON.stringify(access)).not.toContain('user-001');
        await expect(
          openSubjectReference(
            { OBJECT_ENCRYPTION_ROOT_KEY: ROOT_KEY },
            { tenantId: 'default', clientId: client.client_id },
            access.authrim_subject_ref as string
          )
        ).resolves.toBe('user-001');
        const refresh = mocks.mockCreateRefreshToken.mock.calls.at(-1)?.[0] as
          | Record<string, unknown>
          | undefined;
        if (refresh) {
          expect(refresh.sub).toBe(expected);
          expect(JSON.stringify(refresh)).not.toContain('user-001');
        }
      });

      it('still exchanges an ID token whose sub is the user, with no reference', async () => {
        const client = setupNativeSSOValidationTest({ sub: 'user-001' });
        useRootKey(undefined);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(response.status).toBe(200);
        expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
          sub: 'user-001',
        });
      });
    });

    it('should return resolved app display name and omit fallback for user-named devices', async () => {
      const client = setupNativeSSOValidationTest({}, { client_name: 'Authrim Wallet' });
      const now = Math.floor(Date.now() / 1000);
      mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
        ok: true,
        entity: {
          id: 'ds-001',
          user_id: 'user-001',
          session_id: 'sid-001',
          device_platform: 'ios',
          device_name: 'Yuta iPhone',
          last_used_at: now * 1000,
          use_count: 0,
        },
      });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.app_display_name).toBe('Authrim Wallet');
      expect(body.display_name).toBe('Yuta iPhone');
      expect(body.fallback_display_name).toBeUndefined();
    });

    describe('after the user withdrew the client consent', () => {
      const withdrawnAt = 2_000_000;
      let core: ReturnType<typeof mocks.mockD1Adapter>;

      beforeEach(() => {
        // The account database records when the user withdrew this client's consent.
        core = mocks.mockD1Adapter();
        core.queryOne.mockImplementation(async (sql: string, params: unknown[]) =>
          sql.includes('SELECT revocation_generation, revoked_at FROM protocol_release_consents') &&
          params[2] === 'native-client-001'
            ? { revocation_generation: 1, revoked_at: withdrawnAt }
            : null
        );
      });

      afterEach(() => {
        core.queryOne.mockReset().mockResolvedValue(null);
      });

      function useDeviceSecretIssuedAt(createdAt: number) {
        mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
          ok: true,
          entity: {
            id: 'ds-001',
            user_id: 'user-001',
            session_id: 'sid-001',
            device_platform: 'ios',
            created_at: createdAt,
            last_used_at: createdAt,
            use_count: 0,
          },
        });
      }

      it('refuses a device secret issued before the withdrawal', async () => {
        const client = setupNativeSSOValidationTest();
        useDeviceSecretIssuedAt(withdrawnAt - 1);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        const body = await parseJsonResponse<{
          error?: string;
          access_token?: string;
          error_details?: { code?: string };
        }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_details?.code).toBe('device_secret_inactive');
        expect(body.access_token).toBeUndefined();
        expect(core.queryOne).toHaveBeenCalledWith(
          expect.stringContaining('FROM protocol_release_consents'),
          ['default', 'user-001', 'native-client-001']
        );
      });

      it('reads the withdrawals before using the device secret, so a failed read can be retried', async () => {
        const client = setupNativeSSOValidationTest();
        useDeviceSecretIssuedAt(withdrawnAt + 1);
        core.queryOne.mockRejectedValueOnce(new Error('account database unavailable'));

        const failed = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(failed.status).toBe(503);
        expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();

        const retried = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(retried.status).toBe(200);
        expect(mocks.mockDeviceSecretRepository.validateAndUse).toHaveBeenCalledTimes(1);
      });

      it('refuses without offering a retry when the new family cannot be confirmed', async () => {
        const client = setupNativeSSOValidationTest();
        useDeviceSecretIssuedAt(withdrawnAt + 1);
        // The read before the exchange succeeds; the one confirming the new family fails, after
        // the device secret use and the ID token were consumed.
        let withdrawalReads = 0;
        core.queryOne.mockImplementation(async (sql: string) => {
          if (
            !sql.includes('SELECT revocation_generation, revoked_at FROM protocol_release_consents')
          )
            return null;
          withdrawalReads += 1;
          if (withdrawalReads > 1) throw new Error('account database unavailable');
          return { revocation_generation: 1, revoked_at: withdrawnAt };
        });
        const createFamilyRpc = vi.fn(async (request: { jti: string; scope: string }) => ({
          version: 1,
          newJti: request.jti,
          expiresIn: 3600,
          allowedScope: request.scope,
        }));
        const revokeFamilyIfFirstJtiRpc = vi.fn(async () => true);
        const c = createNativeSSOTokenExchangeContext(client.client_id);
        c.env = {
          ...c.env,
          REFRESH_TOKEN_ROTATOR: {
            idFromName: vi.fn((name: string) => name),
            get: vi.fn(() => ({ createFamilyRpc, revokeFamilyIfFirstJtiRpc })),
          } as unknown as Env['REFRESH_TOKEN_ROTATOR'],
        };

        const response = await tokenHandler(c);
        const body = await parseJsonResponse<{
          error?: string;
          access_token?: string;
          error_details?: { retryable?: boolean; user_action?: string };
        }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.access_token).toBeUndefined();
        expect(body.error_details?.retryable).toBe(false);
        expect(createFamilyRpc).toHaveBeenCalledTimes(1);
        // Exactly the family just created, by the JWT ID it was issued with.
        const familyJti = (createFamilyRpc.mock.calls[0][0] as { jti: string }).jti;
        expect(revokeFamilyIfFirstJtiRpc).toHaveBeenCalledWith(
          'user-001',
          familyJti,
          'consent_revoked'
        );
      });

      it('refuses a secret whose issuing client consent was withdrawn, when another client presents it', async () => {
        const client = setupNativeSSOValidationTest();
        // Issued to another app of the trust group, whose consent the user withdrew afterwards;
        // this client's own consent was withdrawn before the secret was issued.
        const issued = {
          id: 'ds-001',
          user_id: 'user-001',
          client_id: 'origin-client',
          session_id: 'sid-001',
          device_platform: 'ios',
          created_at: withdrawnAt + 1,
          last_used_at: withdrawnAt + 1,
          use_count: 0,
        };
        mocks.mockDeviceSecretRepository.findByRawSecret.mockResolvedValue(issued);
        mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
          ok: true,
          entity: issued,
        });
        core.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
          if (
            !sql.includes('SELECT revocation_generation, revoked_at FROM protocol_release_consents')
          )
            return null;
          if (params[2] === 'native-client-001')
            return { revocation_generation: 1, revoked_at: withdrawnAt };
          if (params[2] === 'origin-client') {
            return { revocation_generation: 1, revoked_at: withdrawnAt + 10 };
          }
          return null;
        });

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
        const body = await parseJsonResponse<{
          error?: string;
          access_token?: string;
          error_details?: { code?: string };
        }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_details?.code).toBe('device_secret_inactive');
        expect(body.access_token).toBeUndefined();
        expect(core.queryOne).toHaveBeenCalledWith(
          expect.stringContaining('FROM protocol_release_consents'),
          ['default', 'user-001', 'origin-client']
        );
      });

      it('accepts a device secret issued after the withdrawal', async () => {
        const client = setupNativeSSOValidationTest();
        useDeviceSecretIssuedAt(withdrawnAt + 1);

        const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

        expect(response.status).toBe(200);
      });
    });

    describe('identity assurance (IAL)', () => {
      const exchange = (clientId: string) =>
        tokenHandler(createNativeSSOTokenExchangeContext(clientId));

      it('changes nothing, and reads no evidence, when nothing is configured', async () => {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        const client = setupNativeSSOValidationTest();

        const response = await exchange(client.client_id);

        expect(response.status).toBe(200);
        expect(evidence.reads).toEqual([]);
      });

      it('refuses with invalid_grant a user below the client minimum', async () => {
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        const client = setupNativeSSOValidationTest({}, { minimum_ial: 'IAL2' });

        const response = await exchange(client.client_id);
        const body = await parseJsonResponse<{ error?: string; access_token?: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.access_token).toBeUndefined();
        expect(evidence.reads).toHaveLength(1);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('issues tokens to a user at the client minimum', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), [evidenceRow('IAL2')]);
        const client = setupNativeSSOValidationTest({}, { minimum_ial: 'IAL2' });

        const response = await exchange(client.client_id);

        expect(response.status).toBe(200);
      });

      it('applies the scope map to the scopes granted while assurance is on', async () => {
        setAssuranceSettings({
          'assurance.enabled': true,
          'assurance.scope_ial_requirements': JSON.stringify({ profile: 'IAL2' }),
        });
        useEvidenceAdapter(mocks.mockD1Adapter(), []);
        const client = setupNativeSSOValidationTest();

        const response = await exchange(client.client_id);

        expect(response.status).toBe(400);
        expect((await parseJsonResponse<{ error?: string }>(response)).error).toBe('invalid_grant');
      });

      it('does not issue tokens when the evidence cannot be read, never reading IAL1', async () => {
        useEvidenceAdapter(mocks.mockD1Adapter(), 'fail');
        const client = setupNativeSSOValidationTest({}, { minimum_ial: 'IAL2' });

        const response = await exchange(client.client_id);
        const body = await parseJsonResponse<{ error?: string; error_description?: string }>(
          response
        );

        // The ID token and a use of the device secret are spent: the client authenticates again.
        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_description).toContain('start the authorization again');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });
    });

    it('should reject native public client Native SSO when channel is missing', async () => {
      const client = setupNativeSSOPublicClientTest();
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });

      const response = await tokenHandler(
        createNativeSSOPublicClientContext(client.client_id, { channel: undefined })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('channel=native');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should reject native public client Native SSO when channel=browser', async () => {
      const client = setupNativeSSOPublicClientTest();
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });

      const response = await tokenHandler(
        createNativeSSOPublicClientContext(client.client_id, { channel: 'browser' })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('channel=native');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should reject native public client Native SSO when DPoP is missing', async () => {
      const client = setupNativeSSOPublicClientTest();

      const response = await tokenHandler(createNativeSSOPublicClientContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_details?.code).toBe('dpop_proof_missing');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should return device_secret_missing when Native SSO actor_token is missing', async () => {
      const client = setupNativeSSOValidationTest();

      const response = await tokenHandler(
        createNativeSSOTokenExchangeContext(client.client_id, { actor_token: undefined })
      );
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_details?.code).toBe('device_secret_missing');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should return native_sso_disabled when the feature is disabled', async () => {
      const client = setupNativeSSOValidationTest();
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(false);

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('unsupported_grant_type');
      expect(body.error_details?.code).toBe('native_sso_disabled');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should return native_sso_client_disabled when the client explicitly disables Native SSO', async () => {
      const client = setupNativeSSOValidationTest();
      client.native_sso_enabled = false;

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(403);
      expect(body.error).toBe('unauthorized_client');
      expect(body.error_details?.code).toBe('native_sso_client_disabled');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should return native_sso_rate_limited with retry metadata when blocked', async () => {
      const client = setupNativeSSOValidationTest();
      // The client is blocked for another 20 seconds.
      const now = Math.floor(Date.now() / 1000);
      mocks.rateLimitRecords.set(`native-sso:default:${client.client_id}:unknown:blocked`, {
        count: 1,
        resetAt: now + 20,
        firstRequestAt: now,
      });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{
        error: string;
        error_details?: { code?: string; retryable?: boolean; severity?: string };
      }>(response);

      expect(response.status).toBe(429);
      expect(body.error).toBe('slow_down');
      expect(body.error_details?.code).toBe('native_sso_rate_limited');
      expect(body.error_details?.retryable).toBe(true);
      expect(body.error_details?.severity).toBe('warning');
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should issue device_secret by default for an eligible native client authorization code exchange', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData();
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.findByUserId.mockResolvedValue([]);
      mocks.mockDeviceSecretRepository.createSecret.mockResolvedValue({
        secret: 'raw-device-secret-001',
        entity: {
          id: 'ds-001',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
          created_at: 1_700_000_000_000,
          expires_at: 1_702_592_000_000,
        },
      });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.refresh_token).toBe('mock-refresh-token');
      expectRefreshTokenExpiryMetadata(body);
      expect(body.device_secret).toBe('raw-device-secret-001');
      expect(mocks.mockRecordDeviceSecretRouteHint).toHaveBeenCalledWith(mockEnv, {
        secret: 'raw-device-secret-001',
        tenantId: 'default',
        accountId: `account:${authCodeData.userId}`,
        issuedAt: 1_700_000_000_000,
        expiresAt: 1_702_592_000_000,
      });
    });

    it('revokes and withholds a device_secret when its route hint cannot be persisted', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.findByUserId.mockResolvedValue([]);
      mocks.mockDeviceSecretRepository.createSecret.mockResolvedValue({
        secret: 'unroutable-device-secret',
        entity: {
          id: 'ds-unroutable',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
          created_at: 1_700_000_000_000,
          expires_at: 1_702_592_000_000,
        },
      });
      mocks.mockRecordDeviceSecretRouteHint.mockRejectedValue(new Error('route store unavailable'));
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBeUndefined();
      expect(mocks.mockDeviceSecretRepository.revoke).toHaveBeenCalledWith(
        'ds-unroutable',
        'route_hint_write_failed',
        'default'
      );
    });

    it('should not rotate existing device_secret during authorization code exchange when rotation is disabled', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData({ sid: 'session-rotation-disabled' });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.findByUserId.mockResolvedValue([
        {
          id: 'ds-existing-same-session',
          tenant_id: 'default',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
          secret_hash: 'existing-hash',
          created_at: Date.now() - 1000,
          updated_at: Date.now() - 1000,
          expires_at: Date.now() + 86_400_000,
          use_count: 0,
          is_active: 1,
        },
      ]);
      mocks.mockDeviceSecretRepository.createSecret.mockResolvedValue({
        secret: 'raw-device-secret-rotation-disabled',
        entity: {
          id: 'ds-new-rotation-disabled',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
        },
      });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBe('raw-device-secret-rotation-disabled');
      expect(mocks.mockDeviceSecretRepository.revoke).not.toHaveBeenCalled();
    });

    it('should revoke the old same-session device_secret with rotation reason when explicit rotation is enabled', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData({ sid: 'session-rotation-enabled' });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockGetNativeSSOConfig.mockResolvedValue({
        enabled: true,
        deviceSecretTTLDays: 30,
        maxDeviceSecretsPerUser: 10,
        maxUseCountPerSecret: 10,
        maxSecretsBehavior: 'revoke_oldest',
        deviceSecretRotationPolicy: 'explicit',
        deviceSecretRotationOverlapSeconds: 0,
        rateLimit: {
          maxAttemptsPerMinute: 10,
          blockDurationMinutes: 1,
        },
        allowCrossClientNativeSSO: false,
      });
      mocks.mockDeviceSecretRepository.findByUserId.mockResolvedValue([
        {
          id: 'ds-old-same-session',
          tenant_id: 'default',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
          secret_hash: 'old-same-session-hash',
          created_at: Date.now() - 2000,
          updated_at: Date.now() - 2000,
          expires_at: Date.now() + 86_400_000,
          use_count: 0,
          is_active: 1,
        },
        {
          id: 'ds-other-session',
          tenant_id: 'default',
          user_id: authCodeData.userId,
          session_id: 'session-other-device',
          secret_hash: 'other-session-hash',
          created_at: Date.now() - 1000,
          updated_at: Date.now() - 1000,
          expires_at: Date.now() + 86_400_000,
          use_count: 0,
          is_active: 1,
        },
      ]);
      mocks.mockDeviceSecretRepository.createSecret.mockResolvedValue({
        secret: 'raw-device-secret-rotation-enabled',
        entity: {
          id: 'ds-new-rotation-enabled',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
        },
      });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBe('raw-device-secret-rotation-enabled');
      expect(mocks.mockDeviceSecretRepository.revoke).toHaveBeenCalledTimes(1);
      expect(mocks.mockDeviceSecretRepository.revoke).toHaveBeenCalledWith(
        'ds-old-same-session',
        'rotation',
        'default'
      );
    });

    it('should persist Native SSO device metadata during authorization code issuance', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData();
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.findByUserId.mockResolvedValue([]);
      mocks.mockDeviceSecretRepository.createSecret.mockResolvedValue({
        secret: 'raw-device-secret-001',
        entity: {
          id: 'ds-001',
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
          device_name: 'Yuta iPhone',
          device_platform: 'ios',
        },
      });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
            channel: 'native',
            device_name: '  Yuta   iPhone  ',
            device_platform: 'ios',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBe('raw-device-secret-001');
      expect(mocks.mockDeviceSecretRepository.createSecret).toHaveBeenCalledWith(
        expect.objectContaining({
          user_id: authCodeData.userId,
          session_id: authCodeData.sid,
          device_name: 'Yuta iPhone',
          device_platform: 'ios',
        })
      );
    });

    it('withholds the device_secret when the grant gets no refresh token (no offline_access)', async () => {
      mocks.mockResolveEffectiveSettings.mockImplementation(
        async (env: unknown, category: string) =>
          category === 'oauth'
            ? {
                'oauth.access_token_expiry': 3600,
                'oauth.refresh_token_expiry': 86400 * 30,
                'oauth.offline_access_required': true,
              }
            : settingsFromSystemSettings(env, systemSettings, category)
      );
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData({ scope: 'openid profile' });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.refresh_token).toBeUndefined();
      expect(body.device_secret).toBeUndefined();
      expect(mocks.mockDeviceSecretRepository.createSecret).not.toHaveBeenCalled();
    });

    it('should suppress default device_secret issuance when native_sso_enabled is explicitly false', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
        native_sso_enabled: false,
      });
      const authCodeData = createAuthCodeData();
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBeUndefined();
      expect(mocks.mockDeviceSecretRepository.createSecret).not.toHaveBeenCalled();
    });

    it('should suppress default device_secret issuance for a web client even when enabled', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'web',
        native_sso_enabled: true,
      });
      const authCodeData = createAuthCodeData();
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBeUndefined();
      expect(mocks.mockDeviceSecretRepository.createSecret).not.toHaveBeenCalled();
    });

    it('should suppress default device_secret issuance when native channel is not allowed', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
        application_type: 'native',
        allowed_channels: ['browser'],
      });
      const authCodeData = createAuthCodeData();
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
            channel: 'native',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.device_secret).toBeUndefined();
      expect(mocks.mockDeviceSecretRepository.createSecret).not.toHaveBeenCalled();
    });

    it('should reject a malformed Native SSO subject ID Token with a machine-readable code', async () => {
      const client = setupNativeSSOValidationTest();
      mocks.mockParseToken.mockImplementation(() => {
        throw new Error('bad token');
      });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_malformed');
    });

    it('should reject a subject ID Token with invalid issuer', async () => {
      const client = setupNativeSSOValidationTest({ iss: 'https://issuer.example.invalid' });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_issuer_invalid');
    });

    it('should reject a subject ID Token with invalid audience shape', async () => {
      const client = setupNativeSSOValidationTest({ aud: [] });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_audience_invalid');
    });

    it('should reject a subject ID Token whose client_id claim is not present in audience', async () => {
      const client = setupNativeSSOValidationTest({
        client_id: 'source-client-001',
        aud: 'different-client-001',
      });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_audience_invalid');
    });

    it('should reject a subject ID Token with issuer-only audience', async () => {
      const client = setupNativeSSOValidationTest({ aud: 'https://auth.example.com' });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_audience_invalid');
    });

    it('should reject a subject ID Token whose signature verification fails', async () => {
      const client = setupNativeSSOValidationTest();
      mocks.mockVerifyToken.mockRejectedValue(new Error('bad signature'));

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_signature_invalid');
    });

    it.each([
      {
        name: 'the explicit scope omits openid',
        requestedScope: 'profile',
        clientOverrides: {},
      },
      {
        name: 'the client scope policy excludes openid',
        requestedScope: 'openid profile',
        clientOverrides: { allowed_scopes: ['profile'] },
      },
    ])(
      'should reject Native SSO token exchange when $name',
      async ({ requestedScope, clientOverrides }) => {
        const client = setupNativeSSOValidationTest({}, clientOverrides);

        const response = await tokenHandler(
          createNativeSSOTokenExchangeContext(client.client_id, { scope: requestedScope })
        );
        const body = await parseJsonResponse<{
          error: string;
          error_details?: { code?: string };
        }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_scope');
        expect(body.error_details?.code).toBe('native_sso_scope_invalid');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      }
    );

    it('should reject a subject ID Token expired beyond the 60 second clock-skew window', async () => {
      const now = Math.floor(Date.now() / 1000);
      const client = setupNativeSSOValidationTest({ exp: now - 61 });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_expired');
    });

    it('should accept a subject ID Token within the 60 second clock-skew window', async () => {
      const now = Math.floor(Date.now() / 1000);
      const client = setupNativeSSOValidationTest({ exp: now - 30 });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.token_type).toBe('DPoP');
      expectNativeSSOInstallationMetadata(body, client.client_id);
    });

    it('records the subject ID Token jti once, so presenting it again is a replay', async () => {
      const client = setupNativeSSOValidationTest({ jti: 'once-jti-001' });

      const first = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      expect(first.status).toBe(200);
      expect(mocks.replayJtis.has('native-sso-id-token:once-jti-001')).toBe(true);

      const second = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        second
      );
      expect(second.status).toBe(400);
      expect(body.error_details?.code).toBe('id_token_replayed');
    });

    it('should return id_token_replayed when a subject ID Token jti was already used', async () => {
      const client = setupNativeSSOValidationTest({ jti: 'replayed-jti-001' });
      mocks.replayJtis.add('native-sso-id-token:replayed-jti-001');

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('id_token_replayed');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should return device_secret_inactive when device_secret validation fails', async () => {
      const client = setupNativeSSOValidationTest();
      mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
        ok: false,
        reason: 'revoked',
      });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('device_secret_inactive');
    });

    it('routes routed Native SSO through the device-secret hint before validation', async () => {
      const client = setupNativeSSOValidationTest();
      setupRoutedNativeSSORoute();

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));

      expect(response.status).toBe(200);
      expect(mocks.mockResolveDeviceSecretRouteHint).toHaveBeenCalledWith(mockEnv, {
        secret: 'presented-device-secret',
        tenantId: 'default',
      });
      expect(mocks.mockResolveAccountDataContextFromHono).toHaveBeenCalledWith(
        expect.anything(),
        'account:user-001'
      );
      expect(mocks.mockResolveAccountDataContextFromHono.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.mockDeviceSecretRepository.validateAndUse.mock.invocationCallOrder[0]
      );
    });

    it('rejects routed Native SSO before users D1 access when the route hint is missing', async () => {
      const client = setupNativeSSOValidationTest();
      setupRoutedNativeSSORoute();
      mocks.mockResolveDeviceSecretRouteHint.mockResolvedValue(null);

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('device_secret_inactive');
      expect(mocks.mockResolveAccountDataContextFromHono).not.toHaveBeenCalled();
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('rejects a routed device secret whose authoritative owner differs from the hint', async () => {
      const client = setupNativeSSOValidationTest();
      setupRoutedNativeSSORoute('account:other-user');

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('device_secret_binding_failed');
    });

    it('returns retryable 503 when routed account routing is unavailable', async () => {
      const client = setupNativeSSOValidationTest();
      setupRoutedNativeSSORoute();
      mocks.mockResolveAccountDataContextFromHono.mockRejectedValue(
        new Error('account_data_runtime_registry_unavailable')
      );

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{
        error: string;
        error_details?: { code?: string; retryable?: boolean };
      }>(response);

      expect(response.status).toBe(503);
      expect(body.error).toBe('temporarily_unavailable');
      expect(body.error_details?.code).toBe('native_sso_server_error');
      expect(body.error_details?.retryable).toBe(true);
      expect(mocks.mockDeviceSecretRepository.validateAndUse).not.toHaveBeenCalled();
    });

    it('should return device_secret_binding_failed when subject does not own the device_secret', async () => {
      const client = setupNativeSSOValidationTest({ sub: 'other-user-001' });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('device_secret_binding_failed');
    });

    it('should return trust_group_not_allowed when cross-client Native SSO is denied', async () => {
      const client = setupNativeSSOValidationTest({ aud: 'source-client-001' });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{ error: string; error_details?: { code?: string } }>(
        response
      );

      expect(response.status).toBe(403);
      expect(body.error).toBe('access_denied');
      expect(body.error_details?.code).toBe('trust_group_not_allowed');
      expect(mocks.mockLoggerMethods.warn).toHaveBeenCalledWith(
        'NativeSSO Token Exchange Failure',
        expect.objectContaining({
          action: 'NativeSSO',
          outcome: 'denied',
          clientId: client.client_id,
          subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
          actorTokenType: DEVICE_SECRET_TOKEN_TYPE,
          error: 'access_denied',
          errorDetailsCode: 'trust_group_not_allowed',
          requestedAudiences: [],
          requestedResources: [],
        })
      );
    });

    it('should allow cross-client Native SSO when both clients share a trust_group', async () => {
      const client = setupNativeSSOValidationTest({ aud: 'source-client-001' });
      client.trust_group = 'tg-wallet';
      const originalClient = createConfidentialClient({
        client_id: 'source-client-001',
        trust_group: 'tg-wallet',
      });
      mocks.mockDeviceInstallationRepository.ensureForNativeSSOTokenExchange.mockResolvedValue({
        id: 'inst-target-001',
        tenant_id: 'default',
        user_id: 'user-001',
        client_id: client.client_id,
        trust_group_id: 'tg-wallet',
        source_installation_id: 'ds-001',
        source_client_id: originalClient.client_id,
        session_id: 'sid-001',
        device_platform: 'ios',
        created_at: Date.now(),
        updated_at: Date.now(),
        last_seen_at: Date.now(),
        is_active: 1,
      });
      mocks.mockGetClientCached.mockImplementation(async (_c, _env, clientId: string) => {
        if (clientId === client.client_id) {
          return client;
        }
        if (clientId === originalClient.client_id) {
          return originalClient;
        }
        return null;
      });

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<Record<string, unknown>>(response);
      const accessTokenClaims = mocks.mockCreateAccessToken.mock.calls[0]?.[0] as
        | Record<string, unknown>
        | undefined;

      expect(response.status).toBe(200);
      expect(body.token_type).toBe('DPoP');
      expectNativeSSOInstallationMetadata(body, client.client_id, 'inst-target-001');
      expect(accessTokenClaims?.authrim_installation_id).toBe('inst-target-001');
      expect(body.trust_group).toBeUndefined();
      expect(body.trust_group_id).toBeUndefined();
      expect(body.effective_native_sso_scope).toBeUndefined();
      expect(
        mocks.mockDeviceInstallationRepository.ensureForNativeSSOTokenExchange
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          targetClientId: client.client_id,
          targetTrustGroupId: 'tg-wallet',
          sourceClientId: originalClient.client_id,
          sameClient: false,
        })
      );
      expect(mocks.mockLoggerMethods.info).toHaveBeenCalledWith(
        'NativeSSO Token Exchange Success',
        expect.objectContaining({
          action: 'NativeSSO',
          sourceClientId: originalClient.client_id,
          issuedClientId: client.client_id,
          exchangeMode: 'cross_client',
          dpopJkt: 'native-jkt',
          trustGroupId: 'tg-wallet',
          originalTrustGroupId: 'tg-wallet',
          sourceInstallationId: 'ds-001',
          issuedInstallationId: 'inst-target-001',
        })
      );
    });

    it('should return native_sso_server_error when token issuance fails', async () => {
      const client = setupNativeSSOValidationTest();
      mocks.mockCreateAccessToken.mockRejectedValue(new Error('signing failed'));

      const response = await tokenHandler(createNativeSSOTokenExchangeContext(client.client_id));
      const body = await parseJsonResponse<{
        error: string;
        error_details?: { code?: string; retryable?: boolean };
      }>(response);

      expect(response.status).toBe(500);
      expect(body.error).toBe('server_error');
      expect(body.error_details?.code).toBe('native_sso_server_error');
      expect(body.error_details?.retryable).toBe(true);
    });

    it('should reject an ID Token whose ds_hash does not bind to the presented device_secret', async () => {
      const client = createConfidentialClient({
        client_id: 'native-client-001',
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        token_exchange_allowed: true,
        native_sso_enabled: true,
        allowed_scopes: ['openid', 'profile'],
      });
      const now = Math.floor(Date.now() / 1000);

      setSystemSettings({
        oidc: {
          tokenExchange: {
            enabled: true,
            allowedSubjectTokenTypes: ['id_token'],
          },
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        allows_token_exchange: true,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
        ok: true,
        entity: {
          id: 'ds-001',
          user_id: 'user-001',
          session_id: 'sid-001',
          device_platform: 'ios',
          last_used_at: now * 1000,
          use_count: 0,
        },
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'https://auth.example.com',
        sub: 'user-001',
        aud: client.client_id,
        exp: now + 3600,
        ds_hash: 'subject-ds-hash',
        authrim_subject_account: true,
        scope: 'openid profile',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'RS256', kid: 'test-kid-001' });
      mocks.mockCalculateDsHash.mockResolvedValue('presented-ds-hash');
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          client_id: client.client_id,
          client_secret: 'valid-secret',
          subject_token: 'subject-id-token',
          subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
          actor_token: 'presented-device-secret',
          actor_token_type: DEVICE_SECRET_TOKEN_TYPE,
          scope: 'openid profile',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{
        error: string;
        error_details?: { code?: string; retryable?: boolean };
      }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(body.error_details?.code).toBe('device_secret_binding_failed');
      expect(body.error_details?.retryable).toBe(false);
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should issue DPoP-bound tokens when the proof and ds_hash are valid', async () => {
      const client = createConfidentialClient({
        client_id: 'native-client-001',
        token_endpoint_auth_method: 'client_secret_post',
        grant_types: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        token_exchange_allowed: true,
        native_sso_enabled: true,
        allowed_scopes: ['openid', 'profile'],
      });
      const now = Math.floor(Date.now() / 1000);

      setSystemSettings({
        oidc: {
          tokenExchange: {
            enabled: true,
            allowedSubjectTokenTypes: ['id_token'],
          },
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        allows_token_exchange: true,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsNativeSSOEnabled.mockResolvedValue(true);
      mocks.mockDeviceSecretRepository.validateAndUse.mockResolvedValue({
        ok: true,
        entity: {
          id: 'ds-001',
          user_id: 'user-001',
          session_id: 'sid-001',
          device_platform: 'ios',
          last_used_at: now * 1000,
          use_count: 0,
        },
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'https://auth.example.com',
        sub: 'user-001',
        aud: client.client_id,
        exp: now + 3600,
        ds_hash: 'presented-ds-hash',
        authrim_subject_account: true,
        scope: 'openid profile',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'RS256', kid: 'test-kid-001' });
      mocks.mockCalculateDsHash.mockResolvedValue('presented-ds-hash');
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'native-jkt' });

      const ctx = createMockContext({
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          client_id: client.client_id,
          client_secret: 'valid-secret',
          subject_token: 'subject-id-token',
          subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
          actor_token: 'presented-device-secret',
          actor_token_type: DEVICE_SECRET_TOKEN_TYPE,
          scope: 'openid profile',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<Record<string, unknown>>(response);
      const accessTokenClaims = mocks.mockCreateAccessToken.mock.calls[0]?.[0] as
        | Record<string, unknown>
        | undefined;

      expect(response.status).toBe(200);
      expect(body.access_token).toBe('mock-access-token');
      expect(body.token_type).toBe('DPoP');
      expect(body.refresh_token).toBe('mock-refresh-token');
      expectRefreshTokenExpiryMetadata(body);
      expectNativeSSOInstallationMetadata(body, client.client_id);
      expect(body.cnf).toBeUndefined();
      expect(body.jkt).toBeUndefined();
      expect(accessTokenClaims?.cnf).toEqual({ jkt: 'native-jkt' });
      expect(accessTokenClaims?.authrim_installation_id).toBe('ds-001');
      expect(mocks.mockLoggerMethods.info).toHaveBeenCalledWith(
        'NativeSSO Token Exchange Success',
        expect.objectContaining({
          action: 'NativeSSO',
          sourceClientId: client.client_id,
          issuedClientId: client.client_id,
          exchangeMode: 'same_client',
          subjectUserId: 'user-001',
          sourceInstallationId: 'ds-001',
          issuedInstallationId: 'ds-001',
          refreshTokenIssued: true,
          dpopJkt: 'native-jkt',
        })
      );
    });

    it('should apply allowed Native SSO audience to the access token without echoing it', async () => {
      const targetAudience = 'https://api.example.com';
      const client = setupNativeSSOValidationTest(
        {},
        { allowed_token_exchange_resources: [targetAudience] }
      );

      const response = await tokenHandler(
        createNativeSSOTokenExchangeContext(client.client_id, { audience: targetAudience })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);
      const accessTokenClaims = mocks.mockCreateAccessToken.mock.calls[0]?.[0] as
        | Record<string, unknown>
        | undefined;

      expect(response.status).toBe(200);
      expect(accessTokenClaims?.aud).toBe(targetAudience);
      expect(body.audience).toBeUndefined();
      expect(body.resource).toBeUndefined();
    });

    it('should reject disallowed Native SSO resource targets', async () => {
      const client = setupNativeSSOValidationTest(
        {},
        { allowed_token_exchange_resources: ['https://allowed.example.com'] }
      );

      const response = await tokenHandler(
        createNativeSSOTokenExchangeContext(client.client_id, {
          resource: 'https://api.example.com',
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_target');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // client_secret_basic (HTTP Basic Authentication)
  // ==========================================================================

  describe('client_secret_basic Authentication', () => {
    it('should authenticate with valid Basic auth header', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_basic',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'valid-secret',
        },
      });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: `Basic ${base64UrlEncode(`${client.client_id}:valid-secret`)}`,
        },
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ access_token: string }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBeDefined();
      expect(mocks.mockVerifyClientSecretHash).toHaveBeenCalledWith(
        'valid-secret',
        client.client_secret_hash
      );
    });

    it('should reject invalid Basic auth credentials', async () => {
      const client = createConfidentialClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(false);
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'wrong-secret',
        },
      });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(createAuthCodeData());
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: `Basic ${base64UrlEncode(`${client.client_id}:wrong-secret`)}`,
        },
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(consumeCodeRpcMock).not.toHaveBeenCalled();
    });

    it('applies FAPI set only for this client to client authentication', async () => {
      // Registered for client_secret_post, which only FAPI refuses.
      const client = createConfidentialClient({ token_endpoint_auth_method: 'client_secret_post' });
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      const authCodeData = createAuthCodeData();
      mocks.mockGetClientCached.mockResolvedValue(client);
      // FAPI is off for the tenant and on for this client (Settings API, client scope).
      mocks.mockGetProtocolSettingsCached.mockImplementation(
        async (_c: unknown, _env: unknown, options?: { clientId?: string }) =>
          options?.clientId === client.client_id
            ? { fapi: { enabled: true, requireDpop: true } }
            : { fapi: { enabled: false } }
      );
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'test-jkt' });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(401);
      await expect(parseJsonResponse(response)).resolves.toMatchObject({
        error: 'invalid_client',
        error_description: expect.stringContaining('private_key_jwt'),
      });
      expect(consumeCodeRpcMock).not.toHaveBeenCalled();
      // The client's own settings were asked for.
      expect(mocks.mockGetProtocolSettingsCached).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ clientId: client.client_id })
      );
    });

    it('rejects client-secret downgrade before consuming a code in FAPI mode', async () => {
      const client = createPrivateKeyJwtClient();
      const authCodeData = createAuthCodeData();
      mocks.mockGetClientCached.mockResolvedValue(client);
      setSystemSettings({
        fapi: { enabled: true, requireDpop: true },
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'test-jkt' });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });
      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(401);
      await expect(parseJsonResponse(response)).resolves.toMatchObject({
        error: 'invalid_client',
        error_description: expect.stringContaining('private_key_jwt'),
      });
      expect(mocks.mockVerifyClientSecretHash).not.toHaveBeenCalled();
      expect(consumeCodeRpcMock).not.toHaveBeenCalled();
    });

    it('should reject malformed Basic auth header', async () => {
      mocks.mockParseBasicAuth.mockReturnValue({
        success: false,
        error: 'malformed_credentials',
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: 'Basic not-valid-base64!!!',
        },
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: 'some-client',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(body.error_description).toContain('Authorization header');
    });

    it('should reject Basic auth with decode error', async () => {
      mocks.mockParseBasicAuth.mockReturnValue({
        success: false,
        error: 'decode_error',
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: 'Basic !!!invalid!!!',
        },
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: 'some-client',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
    });

    it('should handle URL-encoded credentials in Basic auth (RFC 7617)', async () => {
      const client = createConfidentialClient({
        client_id: 'client+with+special%chars',
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      // RFC 7617: client_id and client_secret are URL-encoded before Base64
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: 'client+with+special%chars', // URL-decoded by parseBasicAuth
          password: 'secret@123!',
        },
      });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(createAuthCodeData());
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: 'Basic Y2xpZW50JTJCd2l0aCUyQnNwZWNpYWwlMjVjaGFyczpzZWNyZXQlNDAxMjMh',
        },
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(200);
    });
  });

  // ==========================================================================
  // client_secret_post Authentication
  // ==========================================================================

  describe('client_secret_post Authentication', () => {
    it('should authenticate with credentials in request body', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_post',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false }); // No Basic auth

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          client_id: client.client_id,
          client_secret: 'valid-secret',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ access_token: string }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBeDefined();
      expect(mocks.mockVerifyClientSecretHash).toHaveBeenCalledWith(
        'valid-secret',
        client.client_secret_hash
      );
    });

    it('should reject missing client_secret for confidential client', async () => {
      const client = createConfidentialClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });
      mocks.mockVerifyClientSecretHash.mockResolvedValue(false);

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(createAuthCodeData());
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: client.client_id,
          // Missing client_secret
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
    });

    it('should reject simultaneous Basic and post credentials', async () => {
      const client = createConfidentialClient();
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      // Basic auth credentials (will be used as fallback only)
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'basic-secret',
        },
      });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: `Basic ${base64UrlEncode(`${client.client_id}:basic-secret`)}`,
        },
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          client_id: client.client_id,
          client_secret: 'post-secret', // Different secret in body
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(401);
      await expect(parseJsonResponse(response)).resolves.toMatchObject({
        error: 'invalid_client',
      });
      expect(mocks.mockVerifyClientSecretHash).not.toHaveBeenCalled();
      expect(consumeCodeRpcMock).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // private_key_jwt Authentication
  // ==========================================================================

  describe('private_key_jwt Authentication', () => {
    it('should authenticate with valid JWT signed with client private key', async () => {
      const client = createPrivateKeyJwtClient();
      const authCodeData = createAuthCodeData();

      // Create a mock client assertion JWT
      const clientAssertion = createTestJWT(
        { alg: 'RS256', kid: 'client-key-001' },
        {
          iss: client.client_id,
          sub: client.client_id,
          aud: 'https://auth.example.com/token',
          exp: Math.floor(Date.now() / 1000) + 300,
          iat: Math.floor(Date.now() / 1000),
          jti: 'assertion-jti-001',
        }
      );

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue({
        iss: client.client_id,
        sub: client.client_id,
      });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: client.client_id,
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          client_id: client.client_id,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: clientAssertion,
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ access_token: string }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBeDefined();
      expect(mocks.mockValidateClientAssertion).toHaveBeenCalledWith(
        clientAssertion,
        expect.stringContaining('/token'),
        expect.anything(),
        expect.objectContaining({
          replayProtection: expect.objectContaining({ tenantId: 'default' }),
        })
      );
    });

    it('should apply issuer-only audience and non-RS FAPI algorithms at the token endpoint', async () => {
      const client = createPrivateKeyJwtClient();
      const authCodeData = createAuthCodeData();
      const clientAssertion = createTestJWT(
        { alg: 'ES256', kid: 'client-key-001' },
        {
          iss: client.client_id,
          sub: client.client_id,
          aud: 'https://auth.example.com',
          exp: Math.floor(Date.now() / 1000) + 300,
        }
      );

      mocks.mockGetClientCached.mockResolvedValue(client);
      setSystemSettings({
        fapi: { enabled: true, requireDpop: true },
      });
      mocks.mockParseToken.mockReturnValue({ iss: client.client_id, sub: client.client_id });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: client.client_id,
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'test-jkt' });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: clientAssertion,
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockValidateClientAssertion).toHaveBeenCalledWith(
        clientAssertion,
        'https://auth.example.com/token',
        expect.anything(),
        expect.objectContaining({
          audiencePolicy: 'issuer-only',
          issuer: 'https://auth.example.com',
          allowedAlgorithms: ['ES256', 'PS256', 'EdDSA'],
          clockSkewSeconds: 60,
          replayProtection: expect.objectContaining({ tenantId: 'default' }),
        })
      );
    });

    it('should accept endpoint or issuer audience for a registered CIBA client', async () => {
      const client = createPrivateKeyJwtClient();
      client.grant_types = ['authorization_code', 'urn:openid:params:grant-type:ciba'];
      const authCodeData = createAuthCodeData();
      const clientAssertion = createTestJWT(
        { alg: 'ES256', kid: 'client-key-001' },
        {
          iss: client.client_id,
          sub: client.client_id,
          aud: 'https://auth.example.com/token',
          exp: Math.floor(Date.now() / 1000) + 300,
        }
      );

      mocks.mockGetClientCached.mockResolvedValue(client);
      setSystemSettings({
        fapi: { enabled: true, requireDpop: true },
      });
      mocks.mockParseToken.mockReturnValue({ iss: client.client_id, sub: client.client_id });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: client.client_id,
      });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'test-jkt' });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: clientAssertion,
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockValidateClientAssertion).toHaveBeenCalledWith(
        clientAssertion,
        'https://auth.example.com/token',
        expect.anything(),
        expect.objectContaining({ audiencePolicy: 'endpoint-or-issuer' })
      );
    });

    it('should reject JWT with invalid signature', async () => {
      const client = createPrivateKeyJwtClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue({
        sub: client.client_id,
      });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: false,
        error: 'invalid_client',
        error_description: 'JWT signature verification failed',
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(createAuthCodeData());
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: client.client_id,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: 'invalid-signature-jwt',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
    });

    it('should reject JWT with invalid aud claim', async () => {
      const client = createPrivateKeyJwtClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue({ sub: client.client_id });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: false,
        error: 'invalid_client',
        error_description: 'JWT audience does not match token endpoint',
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(createAuthCodeData());
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: client.client_id,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: createTestJWT(
            { alg: 'RS256' },
            { sub: client.client_id, aud: 'https://wrong-audience.com' }
          ),
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(401);
    });

    it('should reject expired JWT', async () => {
      const client = createPrivateKeyJwtClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue({ sub: client.client_id });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: false,
        error: 'invalid_client',
        error_description: 'JWT has expired',
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(createAuthCodeData());
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: client.client_id,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: createTestJWT(
            { alg: 'RS256' },
            {
              sub: client.client_id,
              exp: Math.floor(Date.now() / 1000) - 3600, // Expired 1 hour ago
            }
          ),
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(401);
    });

    it('should extract client_id from JWT sub claim when not in body', async () => {
      const client = createPrivateKeyJwtClient();
      const authCodeData = createAuthCodeData();

      mocks.mockParseToken.mockReturnValue({
        sub: client.client_id, // client_id extracted from sub
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          // No client_id in body
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: createTestJWT({ alg: 'RS256' }, { sub: client.client_id }),
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(200);
    });

    it('should extract client_id from JWT iss claim as fallback', async () => {
      const client = createPrivateKeyJwtClient();
      const authCodeData = createAuthCodeData();

      mocks.mockParseToken.mockReturnValue({
        iss: client.client_id, // client_id extracted from iss
        // No sub claim
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: createTestJWT({ alg: 'RS256' }, { iss: client.client_id }),
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(200);
    });

    it('should reject invalid client_assertion JWT format', async () => {
      mocks.mockParseToken.mockImplementation(() => {
        throw new Error('Invalid JWT format');
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: 'some-client',
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: 'not.a.valid.jwt',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(body.error_description).toContain('client_assertion');
    });
  });

  // ==========================================================================
  // client_secret_jwt Authentication
  // ==========================================================================

  describe('client_secret_jwt Authentication', () => {
    it('should reject a legacy registration without attempting assertion validation', async () => {
      const client = createConfidentialClient({
        token_endpoint_auth_method: 'client_secret_jwt',
      });
      const authCodeData = createAuthCodeData();

      const clientAssertion = createTestJWT(
        { alg: 'HS256' }, // HMAC signature
        {
          iss: client.client_id,
          sub: client.client_id,
          aud: 'https://auth.example.com/token',
          exp: Math.floor(Date.now() / 1000) + 300,
          iat: Math.floor(Date.now() / 1000),
        }
      );

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue({
        sub: client.client_id,
      });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: client.client_id,
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          client_id: client.client_id,
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: clientAssertion,
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(mocks.mockValidateClientAssertion).not.toHaveBeenCalled();
      expect(consumeCodeRpcMock).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Public Client (none) Authentication
  // ==========================================================================

  describe('Public Client (none) Authentication', () => {
    it('should allow public client without credentials', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined, // No secret
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: consumeCodeRpcMock,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: authCodeData.redirectUri,
          client_id: client.client_id,
          code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      expect(response.status).toBe(200);

      // Should NOT call verifyClientSecretHash for public clients
      expect(mocks.mockVerifyClientSecretHash).not.toHaveBeenCalled();
    });

    it('should reject explicit cookie-fallback browser public token requests without DPoP', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
        browser_public_client_mode: 'cookie_fallback',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Origin: 'https://spa.example.com',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toEqual(
        expect.stringContaining('hosted cookie-session finalize path')
      );
      expect(body.refresh_token).toBeUndefined();
      expect(body.refresh_token_expires_in).toBeUndefined();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should reject browser public token requests without DPoP even without Origin', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
        browser_public_client_mode: 'strict',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('DPoP proof');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should reject browser public token requests without DPoP by default', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Origin: 'https://spa.example.com',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('DPoP proof');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should reject legacy browser public token mode', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
      });
      (client as unknown as Record<string, unknown>).browser_public_client_mode = 'legacy';
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Origin: 'https://spa.example.com',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('Legacy browser public token mode');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should issue a browser public refresh token only for explicit DPoP-bound opt-in', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
        browser_refresh_token_policy: 'dpop_bound',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Origin: 'https://spa.example.com',
            DPoP: 'dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<Record<string, unknown>>(response);

      expect(response.status).toBe(200);
      expect(body.token_type).toBe('DPoP');
      expect(body.refresh_token).toBe('mock-refresh-token');
      expectRefreshTokenExpiryMetadata(body);
      expect(mocks.mockCreateRefreshToken.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          cnf: { jkt: 'browser-jkt' },
        })
      );
      expect(mocks.mockCreateRefreshToken).toHaveBeenCalledWith(
        expect.any(Object),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.any(Number),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('should reject a strict browser public client token request without DPoP', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
        browser_public_client_mode: 'strict',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Origin: 'https://spa.example.com',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('DPoP proof');
      expect(mockEnv.AUTH_CODE_STORE.get).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should reject native public authorization code token requests without DPoP', async () => {
      const client = createPublicClient({
        token_endpoint_auth_method: 'none',
        client_secret_hash: undefined,
        application_type: 'native',
      });
      const authCodeData = createAuthCodeData();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-pkce-verifier-12345678901234567890123456789012345',
            channel: 'native',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('native public clients');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
    });

    it('should reject public client attempting client_credentials grant', async () => {
      const client = createPublicClient({
        grant_types: ['client_credentials'], // Incorrectly configured
        client_secret_hash: undefined,
        client_credentials_allowed: false,
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });
      // Enable client_credentials feature flag so we get to the authorization check
      setSystemSettings({
        feature_client_credentials_enabled: true,
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 3600,
        allows_client_credentials: true,
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'client_credentials',
          client_id: client.client_id,
          scope: 'api:read',
        },
        env: {
          ...mockEnv,
          ENABLE_CLIENT_CREDENTIALS: 'true',
        },
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      // Client credentials grant requires authentication - public clients fail with invalid_client (401)
      // because they have no client_secret_hash and no credentials are provided
      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
    });
  });

  // ==========================================================================
  // Authentication Method Enforcement
  // ==========================================================================

  describe('Authentication Method Enforcement', () => {
    securityRegressionIt(
      '[security regression][AO-04] enforces private_key_jwt outside FAPI despite a residual secret',
      async () => {
        const client = createPrivateKeyJwtClient({
          token_endpoint_auth_method: 'private_key_jwt',
          client_secret_hash: 'hashed-secret', // Has a secret configured
        });
        const authCodeData = createAuthCodeData();

        mocks.mockGetClientCached.mockResolvedValue(client);
        setSystemSettings({ fapi: { enabled: false } });
        mocks.mockVerifyClientSecretHash.mockResolvedValue(true); // Secret matches
        mocks.mockParseBasicAuth.mockReturnValue({
          success: true,
          credentials: {
            username: client.client_id,
            password: 'some-secret',
          },
        });

        const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            Authorization: `Basic ${base64UrlEncode(`${client.client_id}:some-secret`)}`,
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            code_verifier: 'A'.repeat(43),
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{
          access_token?: string;
          id_token?: string;
          token_type?: string;
        }>(response);

        expect(client.token_endpoint_auth_method).toBe('private_key_jwt');
        expect(client.jwks_uri).toBeTruthy();
        expect(response.status).toBe(401);
        expect(body).toMatchObject({
          error: 'invalid_client',
        });
        expect(mocks.mockValidateClientAssertion).not.toHaveBeenCalled();
        expect(mocks.mockVerifyClientSecretHash).not.toHaveBeenCalled();
        expect(consumeCodeRpcMock).not.toHaveBeenCalled();
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
      }
    );
  });

  // ==========================================================================
  // JWT Bearer Grant Audience
  // ==========================================================================

  describe('JWT Bearer Grant Audience', () => {
    async function requestJWTBearer(overrides: Record<string, string | undefined> = {}) {
      const body: Record<string, string> = {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: 'valid-assertion',
      };
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete body[key];
        else body[key] = value;
      }
      const response = await tokenHandler(
        createMockContext({ method: 'POST', body, env: mockEnv })
      );
      return {
        response,
        body: await parseJsonResponse<Record<string, unknown>>(response),
      };
    }

    it('refuses the grant while the tenant, or the issuer as an app, requires DPoP-bound tokens', async () => {
      // A binding of its own per case: settings are cached per binding.
      const settings = (documents: Record<string, unknown>) => {
        (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = {
          get: async (key: string) => (key in documents ? JSON.stringify(documents[key]) : null),
        };
      };

      // The issuer acts as the app: its own requirement applies, the tenant's being off.
      settings({
        'settings:tenant:default:security': { 'security.dpop_bound_access_tokens': false },
        'settings:client:default:service-a:security': {
          'security.dpop_bound_access_tokens': true,
        },
      });
      mocks.mockParseTrustedIssuers.mockReturnValueOnce(
        new Map([['service-a', { issuer: 'service-a' }]])
      );
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: { iss: 'service-a', sub: 'service-account', scope: 'api:read' },
      });
      const app = await requestJWTBearer();
      expect(app.response.status).toBe(400);
      expect(app.body).toMatchObject({
        error: 'invalid_request',
        error_description: 'DPoP-bound access tokens are required, which this grant cannot issue',
      });

      settings({
        'settings:tenant:default:security': { 'security.dpop_bound_access_tokens': true },
      });
      const tenantWide = await requestJWTBearer();
      expect(tenantWide.response.status).toBe(400);
      expect(tenantWide.body).toMatchObject({ error: 'invalid_request' });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    describe('identity assurance (IAL)', () => {
      it('issues a scope the map holds to a level when assurance is off, reading no evidence', async () => {
        mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
          valid: true,
          claims: { iss: 'https://service.example.com', sub: 'service-account', scope: 'openid' },
        });
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), []);
        setAssuranceSettings({
          'assurance.scope_ial_requirements': JSON.stringify({ openid: 'IAL2' }),
        });

        const { response } = await requestJWTBearer({ scope: 'openid' });

        expect(response.status).toBe(200);
        expect(evidence.reads).toEqual([]);
      });

      it('does not issue a scope the map holds to a level: the subject has no evidence here', async () => {
        mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
          valid: true,
          claims: { iss: 'https://service.example.com', sub: 'service-account', scope: 'openid' },
        });
        const evidence = useEvidenceAdapter(mocks.mockD1Adapter(), [evidenceRow('IAL3')]);
        setAssuranceSettings({
          'assurance.enabled': true,
          'assurance.scope_ial_requirements': JSON.stringify({ openid: 'IAL2' }),
        });

        const { response, body } = await requestJWTBearer({ scope: 'openid' });

        expect(response.status).toBe(400);
        expect(body).toMatchObject({ error: 'invalid_grant' });
        expect(evidence.reads).toEqual([]);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });
    });

    it('requires an assertion and at least one configured trusted issuer', async () => {
      const missing = await requestJWTBearer({ assertion: undefined });
      expect(missing.response.status).toBe(400);
      expect(missing.body).toMatchObject({
        error: 'invalid_request',
        error_description: 'Missing required parameter: assertion',
      });

      mocks.mockParseTrustedIssuers.mockReturnValueOnce(new Map());
      const unconfigured = await requestJWTBearer();
      expect(unconfigured.response.status).toBe(500);
      expect(unconfigured.body).toMatchObject({
        error: 'server_error',
        error_description: 'JWT Bearer grant is not configured (no trusted issuers)',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('returns validator errors and rejects a claim from an untrusted issuer', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: false,
        error: 'invalid_grant',
        error_description: 'assertion expired',
      });
      const invalid = await requestJWTBearer();
      expect(invalid.response.status).toBe(400);
      expect(invalid.body).toEqual({
        error: 'invalid_grant',
        error_description: 'assertion expired',
      });

      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: { iss: 'https://unknown.example.com', sub: 'service-account', scope: 'api:read' },
      });
      const unknown = await requestJWTBearer();
      expect(unknown.response.status).toBe(400);
      expect(unknown.body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'JWT assertion issuer is not trusted',
      });
    });

    it('rejects scopes outside the trusted issuer policy', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: { iss: 'https://service.example.com', sub: 'service-account', scope: 'api:write' },
      });
      mocks.mockParseTrustedIssuers.mockReturnValueOnce(
        new Map([
          [
            'https://service.example.com',
            {
              issuer: 'https://service.example.com',
              jwks_uri: 'https://service.example.com/jwks',
              default_resource: 'svc://service-api',
              allowed_scopes: ['api:read'],
            },
          ],
        ])
      );
      const result = await requestJWTBearer({ scope: 'api:write' });
      expect(result.response.status).toBe(400);
      expect(result.body).toMatchObject({
        error: 'invalid_scope',
        error_description: 'Requested scope is not allowed for this issuer',
      });
    });

    it('uses assertion scope when request scope is omitted', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: {
          iss: 'https://service.example.com',
          sub: 'service-account',
          scope: 'api:read',
        },
      });
      const result = await requestJWTBearer();
      expect(result.response.status).toBe(200);
      expect(result.body.scope).toBe('api:read');
      // Token lifetimes are read for the trusted issuer, which acts as the client.
      expect(mocks.mockResolveEffectiveSettings).toHaveBeenCalledWith(
        expect.anything(),
        'oauth',
        expect.objectContaining({ clientId: 'https://service.example.com' })
      );
    });

    it('rejects an assertion without a signed scope', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: {
          iss: 'https://service.example.com',
          sub: 'service-account',
          resource: 'svc://service-api',
        },
      });
      const result = await requestJWTBearer();
      expect(result.response.status).toBe(400);
      expect(result.body).toMatchObject({ error: 'invalid_scope' });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects a requested resource absent from the signed assertion', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: { iss: 'https://service.example.com', sub: 'service-account', scope: 'api:read' },
      });
      const result = await requestJWTBearer({ resource: 'svc://service-admin-api' });
      expect(result.response.status).toBe(400);
      expect(result.body).toMatchObject({ error: 'invalid_target' });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('fails closed when JWT bearer access token creation fails', async () => {
      mocks.mockCreateAccessToken.mockRejectedValueOnce(new Error('signing failed'));
      const result = await requestJWTBearer({ scope: 'api:read' });
      expect(result.response.status).toBe(500);
      expect(result.body).toMatchObject({
        error: 'server_error',
        error_description: 'Failed to create access token',
      });
    });

    it('should issue JWT bearer access token for an explicit resource target', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: {
          iss: 'https://service.example.com',
          sub: 'service-account',
          scope: 'api:read',
          resource: 'svc://service-admin-api',
        },
      });
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: 'valid-assertion',
            scope: 'api:read',
            resource: 'svc://service-admin-api',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ access_token?: string }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBeDefined();
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          aud: 'svc://service-admin-api',
          client_id: 'https://service.example.com',
        }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('should use trusted issuer default_resource for JWT bearer access token aud', async () => {
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: 'valid-assertion',
            scope: 'api:read',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ aud: 'svc://service-api' }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('should reject JWT bearer when no request or trusted issuer target is configured', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: { iss: 'https://service.example.com', sub: 'service-account', scope: 'api:read' },
      });
      mocks.mockParseTrustedIssuers.mockReturnValue(
        new Map([
          [
            'https://service.example.com',
            {
              issuer: 'https://service.example.com',
              jwks_uri: 'https://service.example.com/jwks',
            },
          ],
        ])
      );

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: 'valid-assertion',
            scope: 'api:read',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_target');
      expect(body.error_description).toBe('No target resource is configured for this access token');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should reject JWT bearer resource outside trusted issuer allowed_resources', async () => {
      mocks.mockValidateJWTBearerAssertion.mockResolvedValueOnce({
        valid: true,
        claims: {
          iss: 'https://service.example.com',
          sub: 'service-account',
          scope: 'api:read',
          resource: 'svc://other-api',
        },
      });
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: 'valid-assertion',
            scope: 'api:read',
            resource: 'svc://other-api',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_target');
      expect(body.error_description).toBe(
        'Requested audience/resource not allowed: svc://other-api'
      );
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Security Edge Cases
  // ==========================================================================

  describe('Security Edge Cases', () => {
    it('should not reveal whether client exists via timing', async () => {
      // Test that error responses take similar time regardless of whether client exists
      // This is a conceptual test - actual timing tests would need performance measurements

      // Non-existent client
      mocks.mockGetClientCached.mockResolvedValue(null);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const ctx1 = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: 'non-existent-client',
        },
        env: mockEnv,
      });

      const response1 = await tokenHandler(ctx1);
      const body1 = await parseJsonResponse<{ error: string; error_description: string }>(
        response1
      );

      // Both should return the same generic error
      expect(body1.error).toBe('invalid_client');
      expect(body1.error_description).toBe('Client authentication failed');
    });

    it('should handle empty client_id', async () => {
      mocks.mockValidateClientId.mockReturnValue({
        valid: false,
        error: 'client_id is required',
      });
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: '',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
    });

    it('should reject client_assertion with wrong assertion_type', async () => {
      const client = createConfidentialClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'authorization_code',
          code: 'valid-auth-code',
          redirect_uri: 'https://app.example.com/callback',
          client_id: client.client_id,
          client_assertion_type: 'urn:wrong:assertion:type', // Wrong type
          client_assertion: 'some-jwt',
        },
        env: mockEnv,
      });

      const response = await tokenHandler(ctx);
      // Should fall back to other auth methods, not use JWT assertion
      expect(mocks.mockValidateClientAssertion).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Client Credentials Grant Authentication
  // ==========================================================================

  describe('Client Credentials Grant Authentication', () => {
    function setupM2MClient(overrides: Partial<TestClientMetadata> = {}) {
      const client = createM2MClient({
        default_resource: 'svc://m2m-api',
        allowed_scopes: ['api:read', 'api:write'],
        token_endpoint_auth_method: 'client_secret_post',
        ...overrides,
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 1800,
        allows_client_credentials: true,
      });
      return client;
    }

    async function requestM2M(
      client: TestClientMetadata,
      overrides: Record<string, string | undefined> = {},
      envOverrides: Partial<MockEnv> & { ENABLE_CLIENT_CREDENTIALS?: string } = {}
    ) {
      const body: Record<string, string> = {
        grant_type: 'client_credentials',
        client_id: client.client_id,
        client_secret: 'valid-m2m-secret',
        scope: 'api:read',
      };
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete body[key];
        else body[key] = value;
      }
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body,
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
            ...envOverrides,
          },
        })
      );
      return {
        response,
        body: await parseJsonResponse<Record<string, unknown>>(response),
      };
    }

    it('honors settings overrides and fails closed when profile state is unavailable', async () => {
      const client = setupM2MClient();
      setSystemSettings({
        oidc: { clientCredentials: { enabled: false } },
      });
      const disabled = await requestM2M(client);
      expect(disabled.response.status).toBe(400);
      expect(disabled.body).toMatchObject({
        error: 'unsupported_grant_type',
        error_description: 'Client Credentials grant is not enabled',
      });

      mocks.mockGetProtocolSettingsCached.mockRejectedValue(new Error('settings unavailable'));
      const fallback = await requestM2M(client);
      expect(fallback.response.status).toBe(503);
      expect(fallback.body).toMatchObject({
        error: 'temporarily_unavailable',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('refuses the grant when its settings cannot be read, even if env enables it', async () => {
      const client = setupM2MClient();
      mocks.mockGetProtocolSettingsCached.mockRejectedValue(new Error('settings unavailable'));

      const refused = await requestM2M(client);

      expect(refused.response.status).toBe(503);
      expect(refused.body).toMatchObject({
        error: 'temporarily_unavailable',
        error_description: 'Client Credentials settings are unavailable; try again later',
      });
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
    });

    it('rejects malformed assertions and Authorization headers before client lookup', async () => {
      const client = setupM2MClient();
      mocks.mockParseToken.mockImplementationOnce(() => {
        throw new Error('malformed assertion');
      });
      const assertion = await requestM2M(client, {
        client_id: undefined,
        client_secret: undefined,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: 'malformed',
      });
      expect(assertion.response.status).toBe(401);
      expect(assertion.body).toMatchObject({
        error: 'invalid_client',
        error_description: 'Invalid client_assertion format',
      });

      mocks.mockParseBasicAuth.mockReturnValueOnce({ success: false, error: 'decode_error' });
      const basic = await requestM2M(client);
      expect(basic.response.status).toBe(401);
      expect(basic.body).toMatchObject({
        error: 'invalid_client',
        error_description: 'Invalid Authorization header format',
      });
    });

    it('rejects invalid, unknown, and tenant-disallowed M2M clients', async () => {
      const client = setupM2MClient();
      mocks.mockValidateClientId.mockReturnValueOnce({ valid: false, error: 'invalid client id' });
      const invalid = await requestM2M(client);
      expect(invalid.response.status).toBe(401);
      expect(invalid.body).toMatchObject({ error_description: 'invalid client id' });

      mocks.mockGetClientCached.mockResolvedValueOnce(null);
      const unknown = await requestM2M(client);
      expect(unknown.response.status).toBe(401);
      expect(unknown.body).toMatchObject({ error_description: 'Client authentication failed' });

      mocks.mockLoadTenantProfileCached.mockResolvedValueOnce({
        tenant_id: 'default',
        max_token_ttl_seconds: 1800,
        allows_client_credentials: false,
      });
      const disallowed = await requestM2M(client);
      expect(disallowed.response.status).toBe(403);
      expect(disallowed.body).toMatchObject({
        error: 'unauthorized_client',
        error_description: 'client_credentials grant is not allowed for this tenant profile',
      });
    });

    it('rejects failed private_key_jwt authentication without leaking validator details', async () => {
      const client = setupM2MClient({ token_endpoint_auth_method: 'private_key_jwt' });
      mocks.mockParseToken.mockReturnValueOnce({ sub: client.client_id });
      mocks.mockValidateClientAssertion.mockResolvedValueOnce({
        valid: false,
        error_description: 'signature mismatch for credential key',
      });
      const result = await requestM2M(client, {
        client_secret: undefined,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: 'header.payload.signature',
      });
      expect(result.response.status).toBe(401);
      expect(result.body).toMatchObject({
        error: 'invalid_client',
        error_description: 'Client assertion validation failed',
      });
    });

    it('enforces per-client authorization and requested scope intersection', async () => {
      const unauthorized = setupM2MClient({ client_credentials_allowed: false });
      const denied = await requestM2M(unauthorized);
      expect(denied.response.status).toBe(403);
      expect(denied.body).toMatchObject({
        error: 'unauthorized_client',
        error_description: 'Client is not authorized for Client Credentials grant',
      });

      const scoped = setupM2MClient({ allowed_scopes: ['api:read'] });
      const invalidScope = await requestM2M(scoped, { scope: 'api:delete' });
      expect(invalidScope.response.status).toBe(400);
      expect(invalidScope.body).toMatchObject({
        error: 'invalid_scope',
        error_description: 'None of the requested scopes are allowed for this client',
      });
    });

    it('rejects invalid DPoP and binds a valid proof to the M2M token', async () => {
      const client = setupM2MClient();
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValueOnce({
        valid: false,
        error_description: 'invalid DPoP signature',
      });
      const invalid = await requestM2M(client, { resource: 'svc://m2m-api' });
      expect(invalid.response.status).toBe(400);
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();

      mocks.mockValidateDPoPProof.mockResolvedValueOnce({ valid: true, jkt: 'm2m-jkt' });
      const valid = await requestM2M(client, { resource: 'svc://m2m-api' });
      expect(valid.response.status).toBe(200);
      expect(valid.body.token_type).toBe('DPoP');
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: `client:${client.client_id}`,
          cnf: { jkt: 'm2m-jkt' },
        }),
        expect.anything(),
        expect.any(String),
        1800,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('returns no partial M2M response when access token signing fails', async () => {
      const client = setupM2MClient();
      mocks.mockCreateAccessToken.mockRejectedValueOnce(new Error('signing failed'));
      const result = await requestM2M(client);
      expect(result.response.status).toBe(500);
      expect(result.body).toMatchObject({
        error: 'server_error',
        error_description: 'Failed to create access token',
      });
    });

    function mockAdminMachineAccess(
      overrides: {
        principalStatus?: string;
        credentialStatus?: string;
        credentialAlg?: string;
        principalType?:
          | 'setup_tool'
          | 'admin_ui_bff'
          | 'automation'
          | 'ci'
          | 'mcp_server'
          | 'ai_agent'
          | 'internal_service'
          | 'integration';
        principalId?: string;
        clientId?: string;
        credentialId?: string;
        credentialKid?: string;
        credentialExpiresAt?: number | null;
        displayName?: string;
        principalPermissions?: string[];
        credentialPermissions?: string[];
        principalTenantScopes?: Array<{ scope_mode: string; tenant_id: string | null }>;
        credentialTenantScopes?: Array<{ scope_mode: string; tenant_id: string | null }>;
      } = {}
    ) {
      const principalType = overrides.principalType ?? 'setup_tool';
      const principalId = overrides.principalId ?? 'amp_setup';
      const clientId = overrides.clientId ?? 'setup-tool';
      const credentialId = overrides.credentialId ?? 'amk_setup';
      const credentialKid = overrides.credentialKid ?? 'setup-2026-05';
      const displayName = overrides.displayName ?? 'Authrim Setup Tool';
      const principalPermissions = overrides.principalPermissions ?? [
        'admin:tenants.read',
        'admin:clients.create',
      ];
      const credentialPermissions = overrides.credentialPermissions ?? [];
      const principalTenantScopes = overrides.principalTenantScopes ?? [
        { scope_mode: 'allow', tenant_id: 'default' },
      ];
      const credentialTenantScopes = overrides.credentialTenantScopes ?? [];

      mocks.mockAdminAdapter.queryOne.mockImplementation(async (sql: string) => {
        if (sql.includes('JOIN admin_machine_credentials')) {
          return {
            id: principalId,
            client_id: clientId,
            display_name: displayName,
            description: null,
            principal_type: principalType,
            status: overrides.principalStatus ?? 'active',
            default_audience: 'authrim:admin-api',
            token_ttl_seconds: 600,
            created_by_actor_type: 'bootstrap',
            created_by_actor_id: 'setup',
            created_at: 1,
            updated_at: 1,
            disabled_at: null,
            disabled_by_actor_type: null,
            disabled_by_actor_id: null,
            credential_id: credentialId,
            credential_principal_id: principalId,
            credential_kid: credentialKid,
            credential_public_jwk_json: '{"kty":"EC","crv":"P-256","x":"x","y":"y"}',
            credential_alg: overrides.credentialAlg ?? 'ES256',
            credential_display_name: 'Setup key',
            credential_description: null,
            credential_status: overrides.credentialStatus ?? 'active',
            credential_not_before: null,
            credential_expires_at: overrides.credentialExpiresAt ?? null,
            credential_last_used_at: null,
            credential_last_used_ip: null,
            credential_last_used_user_agent: null,
            credential_created_by_actor_type: 'bootstrap',
            credential_created_by_actor_id: 'setup',
            credential_created_at: 1,
            credential_updated_at: 1,
            credential_revoked_at: null,
            credential_revoked_by_actor_type: null,
            credential_revoked_by_actor_id: null,
            credential_revoke_reason: null,
            permissions_json: JSON.stringify(principalPermissions),
            tenant_scopes_json: JSON.stringify(principalTenantScopes),
            resource_scopes_json: '[]',
            // The same row read as one snapshot, with the permissions and tenant scopes of both.
            principal_permissions_json: JSON.stringify(principalPermissions),
            credential_permissions_json: JSON.stringify(credentialPermissions),
            principal_scopes_json: JSON.stringify(principalTenantScopes),
            credential_scopes_json: JSON.stringify(credentialTenantScopes),
          };
        }
        return null;
      });
      mocks.mockAdminAdapter.query.mockResolvedValue([]);
    }

    it('issues Admin API machine token from DB_ADMIN machine principal', async () => {
      mockAdminMachineAccess();
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-1',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read admin:clients.create',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ access_token?: string; token_type?: string }>(
        response
      );

      expect(response.status).toBe(200);
      expect(body.access_token).toBe('mock-access-token');
      expect(body.token_type).toBe('Bearer');
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
      expect(mocks.mockValidateClientAssertion).toHaveBeenCalledWith(
        'header.payload.signature',
        'https://auth.example.com/token',
        expect.objectContaining({
          client_id: 'setup-tool',
          token_endpoint_auth_method: 'private_key_jwt',
        }),
        { acceptIssuerIdAsAudience: false }
      );
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          aud: 'authrim:admin-api',
          sub: 'machine:amp_setup',
          actor_type: 'machine',
          actor_id: 'amp_setup',
          credential_id: 'amk_setup',
          client_auth_method: 'private_key_jwt',
          scope: 'admin:tenants.read admin:clients.create',
          tenant_scope: ['default'],
          signing_tenant_id: 'default',
        }),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('puts the exact requested name in the scope of a token for a stored wildcard', async () => {
      // The token endpoint expands what the principal holds by a wildcard into the name asked for:
      // the token's scope is not "what the principal holds by exact name" (the Admin API
      // authentication reads the stored grant for that).
      mockAdminMachineAccess({
        principalType: 'automation',
        principalId: 'amp_auto',
        clientId: 'auto-client',
        credentialId: 'amk_auto',
        credentialKid: 'auto-kid',
        principalPermissions: ['*'],
        principalTenantScopes: [{ scope_mode: 'all', tenant_id: null }],
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'auto-client',
        sub: 'auto-client',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-wild',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'auto-kid' });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: 'auto-client',
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'auto-client',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:control_plane:read',
          },
          env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
        })
      );
      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          actor_id: 'amp_auto',
          scope: 'admin:control_plane:read',
          tenant_scope: ['*'],
        }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('signs a token from one consistent state when the principal changes while it is read', async () => {
      // L: the wildcard for one tenant. G: a global scope with only a narrow permission. Each is a
      // state the Admin could have stored; the pair "L's permissions with G's scope" never was.
      const L = {
        permissions: ['*'],
        scopes: [{ scope_mode: 'allow', tenant_id: 'tenant-a' }],
      };
      const G = {
        permissions: ['admin:machine_access:write'],
        scopes: [{ scope_mode: 'all', tenant_id: null }],
      };
      mockAdminMachineAccess({
        principalPermissions: L.permissions,
        principalTenantScopes: L.scopes,
        credentialTenantScopes: [{ scope_mode: 'all', tenant_id: null }],
      });
      let state: {
        permissions: string[];
        scopes: Array<{ scope_mode: string; tenant_id: string | null }>;
      } = L;
      const baseQueryOne = mocks.mockAdminAdapter.queryOne.getMockImplementation()!;
      mocks.mockAdminAdapter.queryOne.mockImplementation(
        async (sql: string, ...rest: unknown[]) => {
          const row = (await baseQueryOne(sql, ...rest)) as Record<string, unknown> | null;
          if (row && sql.includes('principal_permissions_json')) {
            const snapshot = {
              ...row,
              permissions_json: JSON.stringify(state.permissions),
              tenant_scopes_json: JSON.stringify(state.scopes),
              principal_permissions_json: JSON.stringify(state.permissions),
              principal_scopes_json: JSON.stringify(state.scopes),
            };
            // The change lands right after the snapshot.
            state = G;
            return snapshot;
          }
          return row;
        }
      );
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-torn',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:machine_access:write admin:settings:write',
          },
          env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
        })
      );

      expect(response.status).toBe(200);
      const claims = mocks.mockCreateAccessToken.mock.calls[0][0] as {
        scope: string;
        tenant_scope: string[];
      };
      // Whatever it signs is one of the two stored states: a global scope never carries the
      // permission only L held.
      expect(
        claims.tenant_scope.includes('*') &&
          claims.scope.split(' ').includes('admin:settings:write')
      ).toBe(false);
      expect(claims.tenant_scope).toEqual(['tenant-a']);
    });

    it.each([
      ['the principal token lifetime', () => ({ token_ttl_seconds: 20 }), 20],
      ['the credential expiry', () => ({ credential_expires_at: Date.now() + 30_000 }), 29],
    ])(
      'limits the lifetime by %s as the snapshot read it, not the first lookup',
      async (_name, changed, limit) => {
        mockAdminMachineAccess();
        const baseQueryOne = mocks.mockAdminAdapter.queryOne.getMockImplementation()!;
        let lookups = 0;
        mocks.mockAdminAdapter.queryOne.mockImplementation(
          async (sql: string, ...rest: unknown[]) => {
            const row = (await baseQueryOne(sql, ...rest)) as Record<string, unknown> | null;
            if (!row || !sql.includes('JOIN admin_machine_credentials')) return row;
            lookups += 1;
            // The first lookup is from before a rotation that gave the credential a short life and
            // a shorter token lifetime to the principal; the snapshot is after it.
            return lookups === 1
              ? row
              : { ...row, credential_expires_at: Date.now() + 30_000, token_ttl_seconds: 20 };
          }
        );
        mocks.mockParseToken.mockReturnValue({
          iss: 'setup-tool',
          sub: 'setup-tool',
          aud: 'https://test.example.com/token',
          exp: Math.floor(Date.now() / 1000) + 60,
          iat: Math.floor(Date.now() / 1000),
          jti: 'assertion-lifetime',
        });
        mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
        mocks.mockValidateClientAssertion.mockResolvedValue({
          valid: true,
          client_id: 'setup-tool',
        });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'client_credentials',
              client_id: 'setup-tool',
              client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
              client_assertion: 'header.payload.signature',
              audience: 'authrim:admin-api',
              scope: 'admin:tenants.read',
            },
            env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
          })
        );

        expect(response.status).toBe(200);
        expect(lookups).toBe(2);
        expect(mocks.mockCreateAccessToken.mock.calls[0][3]).toBeLessThanOrEqual(limit);
      }
    );

    it('optionally sender-constrains an Admin machine token for Mode B use', async () => {
      mockAdminMachineAccess();
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-mode-b',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });
      mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'mode-b-jkt' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:clients.create',
          },
          env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
        })
      );
      const body = await parseJsonResponse<{ token_type?: string }>(response);

      expect(response.status).toBe(200);
      expect(body.token_type).toBe('DPoP');
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          sender_constrained: true,
          cnf: { jkt: 'mode-b-jkt' },
        }),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('rejects an expired Admin machine credential before token issuance', async () => {
      mockAdminMachineAccess({ credentialExpiresAt: Date.now() - 1 });
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-expired-credential',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
        })
      );

      expect(response.status).toBe(401);
      expect(mocks.mockValidateClientAssertion).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('caps an Admin machine access token inside the credential hard expiry', async () => {
      mockAdminMachineAccess({ credentialExpiresAt: Date.now() + 120_000 });
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-bounded-credential',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
        })
      );

      expect(response.status).toBe(200);
      const body = await parseJsonResponse<{ expires_in?: number }>(response);
      expect(body.expires_in).toBeGreaterThanOrEqual(117);
      expect(body.expires_in).toBeLessThanOrEqual(119);
    });

    it('limits Admin API machine token scope to the principal and credential permission intersection', async () => {
      mockAdminMachineAccess({
        principalPermissions: ['admin:agent_grants:*', 'admin:sessions:read'],
        credentialPermissions: ['admin:agent_grants:write', 'admin:sessions:*'],
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-permission-intersection',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope:
              'admin:agent_grants:write admin:agent_grants:revoke admin:sessions:read admin:sessions:revoke',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ access_token?: string; scope?: string }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBe('mock-access-token');
      expect(body.scope).toBe('admin:agent_grants:write admin:sessions:read');
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          aud: 'authrim:admin-api',
          sub: 'machine:amp_setup',
          scope: 'admin:agent_grants:write admin:sessions:read',
          tenant_scope: ['default'],
        }),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('rejects Admin API machine token requests outside the intersected permissions', async () => {
      mockAdminMachineAccess({
        principalPermissions: ['admin:clients:*'],
        credentialPermissions: ['admin:tenants:*'],
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-permission-empty-intersection',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:clients.read admin:tenants.read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_scope');
      expect(body.error_description).toBe(
        'None of the requested scopes are allowed for this machine client'
      );
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('allows Admin API machine access even when general client_credentials is disabled', async () => {
      mockAdminMachineAccess();
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-client-credentials-disabled',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({ valid: true, client_id: 'setup-tool' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'false',
          },
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockGetProtocolSettingsCached).not.toHaveBeenCalled();
      expect(mocks.mockGetClientCached).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          aud: 'authrim:admin-api',
          sub: 'machine:amp_setup',
          scope: 'admin:tenants.read',
        }),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('issues Admin API machine tokens for MCP principals', async () => {
      mockAdminMachineAccess({
        principalType: 'mcp_server',
        principalId: 'amp_mcp_admin',
        clientId: 'mcp-admin-server',
        credentialId: 'amk_mcp_admin',
        credentialKid: 'mcp-admin-2026-05',
        displayName: 'MCP Admin Server',
        principalPermissions: ['admin:agent_grants:*'],
        principalTenantScopes: [{ scope_mode: 'allow', tenant_id: '*' }],
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'mcp-admin-server',
        sub: 'mcp-admin-server',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'mcp-admin-assertion-1',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'mcp-admin-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: 'mcp-admin-server',
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'mcp-admin-server',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:agent_grants:write admin:agent_grants:read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          aud: 'authrim:admin-api',
          sub: 'machine:amp_mcp_admin',
          actor_type: 'machine',
          actor_id: 'amp_mcp_admin',
          credential_id: 'amk_mcp_admin',
          client_id: 'mcp-admin-server',
          client_auth_method: 'private_key_jwt',
          scope: 'admin:agent_grants:write admin:agent_grants:read',
          tenant_scope: ['*'],
        }),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('issues Admin API machine tokens for AI agent principals', async () => {
      mockAdminMachineAccess({
        principalType: 'ai_agent',
        principalId: 'amp_ai_admin_agent',
        clientId: 'ai-admin-agent',
        credentialId: 'amk_ai_admin_agent',
        credentialKid: 'ai-admin-agent-2026-05',
        displayName: 'AI Admin Agent',
        principalPermissions: ['admin:agent_grants:*'],
      });
      mocks.mockParseToken.mockReturnValue({
        iss: 'ai-admin-agent',
        sub: 'ai-admin-agent',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'ai-admin-agent-assertion-1',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'ai-admin-agent-2026-05' });
      mocks.mockValidateClientAssertion.mockResolvedValue({
        valid: true,
        client_id: 'ai-admin-agent',
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'ai-admin-agent',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:agent_grants:write',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          aud: 'authrim:admin-api',
          sub: 'machine:amp_ai_admin_agent',
          actor_type: 'machine',
          actor_id: 'amp_ai_admin_agent',
          credential_id: 'amk_ai_admin_agent',
          client_id: 'ai-admin-agent',
          client_auth_method: 'private_key_jwt',
          scope: 'admin:agent_grants:write',
          tenant_scope: ['default'],
        }),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('rejects Admin API machine access without private_key_jwt', async () => {
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects Admin API machine assertions without iat', async () => {
      mockAdminMachineAccess();
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        jti: 'assertion-missing-iat',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(body.error_description).toBe('Admin machine client_assertion must include iat');
      expect(mocks.mockValidateClientAssertion).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects Admin API machine assertions with credential alg mismatch', async () => {
      mockAdminMachineAccess({ credentialAlg: 'RS256' });
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-alg-mismatch',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );

      expect(response.status).toBe(401);
      expect(mocks.mockValidateClientAssertion).not.toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('rejects replayed Admin API machine client assertions', async () => {
      mockAdminMachineAccess();
      mocks.mockParseToken.mockReturnValue({
        iss: 'setup-tool',
        sub: 'setup-tool',
        aud: 'https://test.example.com/token',
        exp: Math.floor(Date.now() / 1000) + 60,
        iat: Math.floor(Date.now() / 1000),
        jti: 'assertion-1',
      });
      mocks.mockParseTokenHeader.mockReturnValue({ alg: 'ES256', kid: 'setup-2026-05' });
      mocks.mockAdminAdapter.execute.mockRejectedValueOnce(new Error('unique constraint'));

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: 'setup-tool',
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'header.payload.signature',
            audience: 'authrim:admin-api',
            scope: 'admin:tenants.read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
      expect(body.error_description).toBe('Client assertion replay detected');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should authenticate M2M client for client_credentials grant', async () => {
      const client = createM2MClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'valid-m2m-secret',
        },
      });
      // Mock tenant profile to allow client_credentials
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 3600,
        allows_client_credentials: true,
        allows_refresh_token: true,
      });
      // Mock system settings to enable client_credentials feature flag
      setSystemSettings({
        feature_client_credentials_enabled: true,
      });

      const ctx = createMockContext({
        method: 'POST',
        headers: {
          Authorization: `Basic ${base64UrlEncode(`${client.client_id}:valid-m2m-secret`)}`,
        },
        body: {
          grant_type: 'client_credentials',
          scope: 'api:read api:write',
        },
        env: {
          ...mockEnv,
          ENABLE_CLIENT_CREDENTIALS: 'true',
        },
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{
        access_token?: string;
        token_type?: string;
        error?: string;
        error_description?: string;
      }>(response);

      expect(response.status).toBe(200);
      expect(body.access_token).toBeDefined();
      expect(body.token_type).toBe('Bearer');
    });

    it('should use default_resource before legacy default_audience for client_credentials aud', async () => {
      const client = createM2MClient({
        default_resource: 'svc://m2m-api',
        default_audience: 'https://legacy-audience.example.com',
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'valid-m2m-secret',
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 3600,
        allows_client_credentials: true,
      });
      setSystemSettings({
        feature_client_credentials_enabled: true,
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Authorization: `Basic ${base64UrlEncode(`${client.client_id}:valid-m2m-secret`)}`,
          },
          body: {
            grant_type: 'client_credentials',
            scope: 'api:read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ aud: 'svc://m2m-api' }),
        expect.anything(),
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('should reject mismatched resource and audience in client_credentials', async () => {
      const client = createM2MClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'valid-m2m-secret',
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 3600,
        allows_client_credentials: true,
      });
      setSystemSettings({
        feature_client_credentials_enabled: true,
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Authorization: `Basic ${base64UrlEncode(`${client.client_id}:valid-m2m-secret`)}`,
          },
          body: {
            grant_type: 'client_credentials',
            scope: 'api:read',
            resource: 'svc://resource-api',
            audience: 'svc://different-api',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_target');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should reject client_credentials when no request or client default target is configured', async () => {
      const client = createM2MClient({
        default_resource: undefined,
        default_audience: undefined,
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
      mocks.mockParseBasicAuth.mockReturnValue({
        success: true,
        credentials: {
          username: client.client_id,
          password: 'valid-m2m-secret',
        },
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 3600,
        allows_client_credentials: true,
      });
      setSystemSettings({
        feature_client_credentials_enabled: true,
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: {
            Authorization: `Basic ${base64UrlEncode(`${client.client_id}:valid-m2m-secret`)}`,
          },
          body: {
            grant_type: 'client_credentials',
            scope: 'api:read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        })
      );
      const body = await parseJsonResponse<{
        error: string;
        error_description: string;
      }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_target');
      expect(body.error_description).toBe('No target resource is configured for this access token');
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('should require authentication for client_credentials grant', async () => {
      const client = createM2MClient();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseBasicAuth.mockReturnValue({ success: false }); // No auth provided
      mocks.mockVerifyClientSecretHash.mockResolvedValue(false);
      // Enable client_credentials feature flag
      setSystemSettings({
        feature_client_credentials_enabled: true,
      });
      mocks.mockLoadTenantProfileCached.mockResolvedValue({
        tenant_id: 'default',
        max_token_ttl_seconds: 3600,
        allows_client_credentials: true,
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'client_credentials',
          client_id: client.client_id,
          // No client_secret
        },
        env: {
          ...mockEnv,
          ENABLE_CLIENT_CREDENTIALS: 'true',
        },
      });

      const response = await tokenHandler(ctx);
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(401);
      expect(body.error).toBe('invalid_client');
    });
  });

  describe('Information release approval travels with the authorization code grant', () => {
    async function exchange(approval: string[] | undefined) {
      const client = createConfidentialClient({ token_endpoint_auth_method: 'client_secret_post' });
      const authCodeData = createAuthCodeData({ scope: 'openid profile offline_access' });
      if (approval === undefined) delete authCodeData.releaseApproval;
      else authCodeData.releaseApproval = approval;
      const createFamilyRpc = vi.fn(async (request: { jti: string; scope: string }) => ({
        version: 1,
        newJti: request.jti,
        expiresIn: 3600,
        allowedScope: request.scope,
      }));
      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });
      const env = {
        ...mockEnv,
        REFRESH_TOKEN_ROTATOR: {
          idFromName: vi.fn((name: string) => name),
          get: vi.fn(() => ({ createFamilyRpc, revokeFamilyIfFirstJtiRpc: vi.fn() })),
        },
      } as unknown as typeof mockEnv;
      const response = await tokenHandler(
        createMockContext({
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env,
        })
      );
      return { response, createFamilyRpc };
    }

    it("puts the code's approval on the access token and in the refresh family", async () => {
      const { response, createFamilyRpc } = await exchange(['email', 'name']);

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        [RELEASE_APPROVAL_CLAIM]: ['email', 'name'],
      });
      expect(createFamilyRpc).toHaveBeenCalledWith(
        expect.objectContaining({ releaseApproval: ['email', 'name'] })
      );
    });

    it('carries the trusted approval marker through unchanged', async () => {
      const { response, createFamilyRpc } = await exchange(['*']);

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        [RELEASE_APPROVAL_CLAIM]: ['*'],
      });
      expect(createFamilyRpc).toHaveBeenCalledWith(
        expect.objectContaining({ releaseApproval: ['*'] })
      );
    });

    it('carries an empty approval (not an absent one) when the code has none', async () => {
      const { response, createFamilyRpc } = await exchange(undefined);

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        [RELEASE_APPROVAL_CLAIM]: [],
      });
      expect(createFamilyRpc).toHaveBeenCalledWith(
        expect.objectContaining({ releaseApproval: [] })
      );
    });
  });
});
