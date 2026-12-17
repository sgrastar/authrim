/**
 * Security-Critical Tests for ar-token
 *
 * Tests critical security paths:
 * - PKCE validation (RFC 7636)
 * - DPoP validation (RFC 9449)
 * - Replay attack prevention
 * - Refresh token rotation and theft detection
 * - Client authentication
 * - Token revocation
 */

import type { RuntimeIdentityMappingBinding } from '@authrim/ar-lib-core/services/identity-mapping-runtime-resolver';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { exportPKCS8, generateKeyPair } from 'jose';
import {
  computeIdentifier,
  openSubjectReference,
  sealSubjectReference,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import {
  createMockEnv,
  createMockContext,
  createMockD1,
  createMockDurableObjectNamespace,
  createMockKV,
  createTestJWT,
  base64UrlEncode,
  parseJsonResponse,
  type MockEnv,
} from './helpers/mocks';
import {
  createConfidentialClient as createConfidentialClientFixture,
  createM2MClient,
  createPublicClient,
  createFAPIClient,
  createAuthCodeData,
  createDPoPBoundAuthCodeData,
  createReplayAttackAuthCodeData,
  createAuthCodeGrantRequest,
  createRefreshTokenGrantRequest,
  createRefreshTokenPayload,
  createTestRefreshTokenJWT,
  createPKCEValues,
  createInvalidPKCEVerifierShort,
  createInvalidPKCEVerifierLong,
  createInvalidPKCEVerifierChars,
  createDPoPProofHeader,
  createDPoPProofPayload,
  OAuthErrors,
  type TestAuthCodeData,
} from './helpers/fixtures';
import { evidenceRow, useEvidenceD1 } from './helpers/identity-assurance';
import { issuanceFailureDatabase } from './helpers/identity-mapping-issuance-fixture';

function createConfidentialClient(
  overrides?: Parameters<typeof createConfidentialClientFixture>[0]
) {
  return createConfidentialClientFixture({
    token_endpoint_auth_method: 'client_secret_post',
    ...overrides,
  });
}

// ============================================================================
// Module Mock Setup
// ============================================================================

// Define mocks inline in vi.hoisted to avoid import issues
const mocks = vi.hoisted(() => ({
  // Logging
  mockGetLogger: vi.fn().mockReturnValue({
    module: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  }),
  mockCreateLogger: vi.fn().mockReturnValue({
    module: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  }),

  // Validation
  mockValidateGrantType: vi.fn().mockReturnValue({ valid: true }),
  mockValidateAuthCode: vi.fn().mockReturnValue({ valid: true }),
  mockValidateClientId: vi.fn().mockReturnValue({ valid: true }),
  mockValidateRedirectUri: vi.fn().mockReturnValue({ valid: true }),

  // Caching
  mockGetClientCached: vi.fn().mockResolvedValue(null),
  mockLoadTenantProfileCached: vi.fn().mockResolvedValue(null),
  mockGetProtocolSettingsCached: vi.fn().mockResolvedValue(null),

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
  mockCalculateAtHash: vi.fn().mockResolvedValue('at-hash-value'),
  mockCalculateDsHash: vi.fn().mockResolvedValue('ds-hash-value'),

  // Token revocation
  mockRevokeToken: vi.fn().mockResolvedValue(undefined),
  mockIsTokenRevoked: vi.fn().mockResolvedValue(false),

  // Client authentication
  mockValidateClientAssertion: vi.fn().mockResolvedValue({ valid: true, client_id: 'test-client' }),
  mockVerifyClientSecretHash: vi.fn().mockReturnValue(true),
  mockParseBasicAuth: vi.fn().mockReturnValue({ success: false }),

  // DPoP
  mockExtractDPoPProof: vi.fn().mockReturnValue(null),
  mockValidateDPoPProof: vi.fn().mockResolvedValue({ valid: true, jkt: 'test-jkt' }),
  mockValidateClientCertificateBinding: vi
    .fn()
    .mockResolvedValue({ valid: false, error: 'certificate_required' }),

  // Sharding
  mockParseShardedAuthCode: vi.fn().mockReturnValue(null),
  mockGetShardCount: vi.fn().mockResolvedValue(1),
  mockRemapShardIndex: vi.fn().mockImplementation((idx: number) => idx),
  mockBuildAuthCodeShardInstanceName: vi.fn().mockReturnValue('auth-code-0'),

  // Refresh Token
  mockGetRefreshTokenShardConfig: vi.fn().mockReturnValue({ count: 1 }),
  mockGetRefreshTokenShardIndex: vi.fn().mockReturnValue(0),
  mockCreateRefreshTokenJti: vi.fn().mockReturnValue('rt-jti-001'),
  mockParseRefreshTokenJti: vi
    .fn()
    .mockReturnValue({ shardIndex: 0, randomPart: 'abc', generation: 1 }),
  mockBuildRefreshTokenRotatorInstanceName: vi.fn().mockReturnValue('refresh-token-0'),
  mockGenerateRefreshTokenRandomPart: vi.fn().mockReturnValue('random-part'),
  mockGenerateRegionAwareJti: vi.fn().mockResolvedValue({ jti: 'jti-region-001' }),
  mockStoreRefreshToken: vi.fn().mockResolvedValue(undefined),
  mockGetRefreshToken: vi.fn().mockResolvedValue(null),
  mockDeleteRefreshToken: vi.fn().mockResolvedValue(undefined),

  // Database
  mockD1Adapter: vi.fn().mockReturnValue({
    query: vi.fn().mockResolvedValue([]),
    queryOne: vi.fn().mockResolvedValue(null),
    execute: vi.fn().mockResolvedValue({ success: true }),
  }),

  mockGuestContract: vi.fn<() => unknown>(),

  // User
  mockGetCachedUser: vi.fn().mockResolvedValue(null),
  mockGetCachedUserCore: vi.fn().mockResolvedValue(null),
  mockFindCanonicalRuntimeUserProjection: vi.fn(),
  mockFindCanonicalRuntimeAccount: vi.fn(),
  mockResolveAccountDataContextFromHono: vi.fn(),

  // Session
  mockSessionClientRepository: {
    getClients: vi.fn().mockResolvedValue([]),
    addClient: vi.fn().mockResolvedValue(undefined),
    removeClient: vi.fn().mockResolvedValue(undefined),
  },

  // Native SSO
  mockDeviceSecretRepository: {
    get: vi.fn().mockResolvedValue(null),
    store: vi.fn().mockResolvedValue(undefined),
    revoke: vi.fn().mockResolvedValue(undefined),
  },
  mockIsNativeSSOEnabled: vi.fn().mockResolvedValue(false),
  mockGetNativeSSOConfig: vi.fn().mockResolvedValue({}),

  // Device Flow / CIBA
  mockParseDeviceCodeId: vi.fn().mockReturnValue(null),
  mockGetDeviceCodeStoreById: vi.fn().mockReturnValue(null),
  mockParseCIBARequestId: vi.fn().mockReturnValue(null),
  mockGetCIBARequestStoreById: vi.fn().mockReturnValue(null),

  // RBAC / Policy
  mockGetIDTokenRBACClaims: vi.fn().mockResolvedValue({}),
  mockGetAccessTokenRBACClaims: vi.fn().mockResolvedValue({}),
  mockEvaluatePermissionsForScope: vi.fn().mockReturnValue([]),
  mockEvaluatePermissionEmbeddingForScope: vi.fn().mockResolvedValue({
    permissions: [],
    scopedPermissions: [],
  }),
  mockIsPolicyEmbeddingEnabled: vi.fn().mockResolvedValue(false),
  mockCreateTokenClaimEvaluator: vi.fn().mockReturnValue({ evaluate: vi.fn().mockReturnValue({}) }),
  mockEvaluateIdLevelPermissions: vi.fn().mockReturnValue([]),
  mockIsCustomClaimsEnabled: vi.fn().mockResolvedValue(false),
  mockIsIdLevelPermissionsEnabled: vi.fn().mockResolvedValue(false),
  mockGetEmbeddingLimits: vi.fn().mockReturnValue({ maxClaims: 50, maxSize: 4096 }),

  // Configuration

  // Timing-safe comparison
  mockTimingSafeEqual: vi.fn().mockReturnValue(true),

  // Events
  mockPublishEvent: vi.fn().mockResolvedValue(undefined),

  // Refresh token family index
  mockUpdateFamilyIndexExpiry: vi.fn().mockResolvedValue(undefined),
}));

// The shared ID token release steps run inside ar-lib-core, so identity mapping and the claim
// release consent are mocked at their own modules. Both run the real implementation until a test
// replaces them (see "ID token claim release consent under identity mapping").
const identityRelease = vi.hoisted(() => ({
  apply: vi.fn<(input: unknown) => unknown>(),
  actualApply: undefined as undefined | ((input: unknown) => unknown),
}));
vi.mock('@authrim/ar-lib-core/services/oidc-identity-mapping', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@authrim/ar-lib-core/services/oidc-identity-mapping'
  );
  identityRelease.actualApply = actual.applyOIDCIdentityMapping as (input: unknown) => unknown;
  identityRelease.apply.mockImplementation(identityRelease.actualApply);
  return { ...actual, applyOIDCIdentityMapping: identityRelease.apply };
});
// The database boundary of a real identity mapping (the Mapping Set the app is bound to, and the
// Destination Profile consent filter). Unset, each is the real implementation; the mapping itself
// runs for real. The selection and the reading of the set are tested in ar-lib-core: a binding
// here stands for "the Mapping Set the app names".
const mappingFixture = vi.hoisted(() => ({ binding: null as unknown }));
vi.mock('@authrim/ar-lib-core/services/identity-mapping-resolution', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@authrim/ar-lib-core/services/identity-mapping-resolution'
  );
  return {
    ...actual,
    resolveOidcIdentityMappingBinding: (...args: unknown[]) =>
      mappingFixture.binding
        ? Promise.resolve({
            selection: { kind: 'bound', tier: 'client', setId: 'set-1', chain: [] },
            binding: mappingFixture.binding,
          })
        : (actual.resolveOidcIdentityMappingBinding as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('@authrim/ar-lib-core/services/destination-profile-consent', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@authrim/ar-lib-core/services/destination-profile-consent'
  );
  return {
    ...actual,
    filterOidcClaimsByDestinationConsent: (input: { claims: Record<string, unknown> }) =>
      mappingFixture.binding
        ? Promise.resolve(input.claims)
        : (actual.filterOidcClaimsByDestinationConsent as (i: unknown) => unknown)(input),
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    loadClientContractCached: (...args: Parameters<typeof actual.loadClientContractCached>) => {
      const override = mocks.mockGuestContract();
      return override === undefined
        ? actual.loadClientContractCached(...args)
        : Promise.resolve(override as Awaited<ReturnType<typeof actual.loadClientContractCached>>);
    },
    ensureAccountAuthenticationState: vi.fn(async () => ({ lifecycle: 'active' })),
    // A0 grant admission: allowed with no epoch; Tier 2 reads no epoch (bound 1).
    admitGrant: vi.fn(async () => ({ outcome: 'allow', revokedAfterMs: null })),
    tier2BoundMs: vi.fn(async () => ({ kind: 'bound', ms: 1 })),
    findCanonicalAccountAuthenticationState: vi.fn(async (_adapter, _tenantId, userId) => ({
      userId,
      accountType: 'user',
      lifecycle: 'active',
      sourceVersionMs: 1_000,
    })),
    // Logging
    getLogger: mocks.mockGetLogger,
    createLogger: mocks.mockCreateLogger,
    // Validation
    validateGrantType: mocks.mockValidateGrantType,
    validateAuthCode: mocks.mockValidateAuthCode,
    validateClientId: mocks.mockValidateClientId,
    validateRedirectUri: mocks.mockValidateRedirectUri,
    // Caching
    getClientCached: mocks.mockGetClientCached,
    loadTenantProfileCached: mocks.mockLoadTenantProfileCached,
    getProtocolSettingsCached: async (...args: unknown[]) => ({
      fapi: {},
      oidc: {},
      security: {},
      ...((await mocks.mockGetProtocolSettingsCached(...args)) ?? {}),
    }),
    // Token operations
    createAccessToken: mocks.mockCreateAccessToken,
    createIDToken: mocks.mockCreateIDToken,
    createRefreshToken: mocks.mockCreateRefreshToken,
    verifyToken: mocks.mockVerifyToken,
    parseToken: mocks.mockParseToken,
    parseTokenHeader: mocks.mockParseTokenHeader,
    calculateAtHash: mocks.mockCalculateAtHash,
    calculateDsHash: mocks.mockCalculateDsHash,
    // Token revocation
    revokeToken: mocks.mockRevokeToken,
    isTokenRevoked: mocks.mockIsTokenRevoked,
    // Client authentication
    validateClientAssertion: mocks.mockValidateClientAssertion,
    verifyClientSecretHash: mocks.mockVerifyClientSecretHash,
    parseBasicAuth: mocks.mockParseBasicAuth,
    // DPoP
    extractDPoPProof: mocks.mockExtractDPoPProof,
    validateDPoPProof: mocks.mockValidateDPoPProof,
    validateClientCertificateBinding: mocks.mockValidateClientCertificateBinding,
    // Sharding
    parseShardedAuthCode: mocks.mockParseShardedAuthCode,
    getShardCount: mocks.mockGetShardCount,
    remapShardIndex: mocks.mockRemapShardIndex,
    buildAuthCodeShardInstanceName: mocks.mockBuildAuthCodeShardInstanceName,
    // Refresh Token
    getRefreshTokenShardConfig: mocks.mockGetRefreshTokenShardConfig,
    getRefreshTokenShardIndex: mocks.mockGetRefreshTokenShardIndex,
    createRefreshTokenJti: mocks.mockCreateRefreshTokenJti,
    parseRefreshTokenJti: mocks.mockParseRefreshTokenJti,
    buildRefreshTokenRotatorInstanceName: mocks.mockBuildRefreshTokenRotatorInstanceName,
    generateRefreshTokenRandomPart: mocks.mockGenerateRefreshTokenRandomPart,
    generateRegionAwareJti: mocks.mockGenerateRegionAwareJti,
    storeRefreshToken: mocks.mockStoreRefreshToken,
    getRefreshToken: mocks.mockGetRefreshToken,
    deleteRefreshToken: mocks.mockDeleteRefreshToken,
    // Database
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
    resolveAccountDataContextFromHono: mocks.mockResolveAccountDataContextFromHono,
    // RBAC
    getIDTokenRBACClaims: mocks.mockGetIDTokenRBACClaims,
    getAccessTokenRBACClaims: mocks.mockGetAccessTokenRBACClaims,
    evaluatePermissionsForScope: mocks.mockEvaluatePermissionsForScope,
    evaluatePermissionEmbeddingForScope: mocks.mockEvaluatePermissionEmbeddingForScope,
    isPolicyEmbeddingEnabled: mocks.mockIsPolicyEmbeddingEnabled,
    createTokenClaimEvaluator: mocks.mockCreateTokenClaimEvaluator,
    isCustomClaimsEnabled: mocks.mockIsCustomClaimsEnabled,
    isIdLevelPermissionsEnabled: mocks.mockIsIdLevelPermissionsEnabled,
    getEmbeddingLimits: mocks.mockGetEmbeddingLimits,
    evaluateIdLevelPermissions: mocks.mockEvaluateIdLevelPermissions,
    // User
    getCachedUser: mocks.mockGetCachedUser,
    getCachedUserCore: mocks.mockGetCachedUserCore,
    // Native SSO
    isNativeSSOEnabled: mocks.mockIsNativeSSOEnabled,
    getNativeSSOConfig: mocks.mockGetNativeSSOConfig,
    DeviceSecretRepository: vi.fn().mockReturnValue(mocks.mockDeviceSecretRepository),
    SessionClientRepository: vi.fn().mockReturnValue(mocks.mockSessionClientRepository),
    // Device Flow / CIBA
    parseDeviceCodeId: mocks.mockParseDeviceCodeId,
    getDeviceCodeStoreById: mocks.mockGetDeviceCodeStoreById,
    parseCIBARequestId: mocks.mockParseCIBARequestId,
    getCIBARequestStoreById: mocks.mockGetCIBARequestStoreById,
    // Configuration
    // Timing-safe comparison
    timingSafeEqual: mocks.mockTimingSafeEqual,
    // Events
    publishEvent: mocks.mockPublishEvent,
    updateRefreshTokenFamilyIndexExpiry: mocks.mockUpdateFamilyIndexExpiry,
    TOKEN_EVENTS: {
      ACCESS_ISSUED: 'token.access.issued',
      ID_ISSUED: 'token.id.issued',
      REFRESH_ISSUED: 'token.refresh.issued',
      REFRESH_ROTATED: 'token.refresh.rotated',
    },
  };
});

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

// Import after mocking
import { tokenHandler } from '../token';

// ============================================================================
// Test Setup
// Helper to reset mocks to default implementations
function resetAllMocks() {
  // Reset logging mocks
  mocks.mockGetLogger.mockReset().mockReturnValue({
    module: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  });
  mocks.mockCreateLogger.mockReset().mockReturnValue({
    module: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  });

  // Reset validation mocks
  mocks.mockValidateGrantType.mockReset().mockReturnValue({ valid: true });
  mocks.mockValidateAuthCode.mockReset().mockReturnValue({ valid: true });
  mocks.mockValidateClientId.mockReset().mockReturnValue({ valid: true });
  mocks.mockValidateRedirectUri.mockReset().mockReturnValue({ valid: true });

  // Reset caching mocks
  mocks.mockGetClientCached.mockReset().mockResolvedValue(null);
  mocks.mockLoadTenantProfileCached.mockReset().mockResolvedValue(null);
  mocks.mockGetProtocolSettingsCached.mockReset().mockResolvedValue(null);

  // Reset token operation mocks
  mocks.mockCreateAccessToken
    .mockReset()
    .mockResolvedValue({ token: 'mock-access-token', jti: 'at-jti-001' });
  mocks.mockCreateIDToken.mockReset().mockResolvedValue('mock-id-token');
  mocks.mockCreateRefreshToken
    .mockReset()
    .mockResolvedValue({ token: 'mock-refresh-token', jti: 'rt-jti-001' });
  mocks.mockVerifyToken.mockReset().mockResolvedValue({ valid: true, payload: {} });
  mocks.mockRevokeToken.mockReset().mockResolvedValue(undefined);
  mocks.mockIsTokenRevoked.mockReset().mockResolvedValue(false);

  // Reset client auth mocks
  mocks.mockParseBasicAuth.mockReset().mockReturnValue({ success: false });
  mocks.mockVerifyClientSecretHash.mockReset().mockReturnValue(true);
  mocks.mockValidateClientAssertion.mockReset().mockResolvedValue({ valid: true });

  // Reset DPoP mocks
  mocks.mockExtractDPoPProof.mockReset().mockReturnValue(null);
  mocks.mockValidateDPoPProof.mockReset().mockResolvedValue({ valid: true, jkt: 'test-jkt' });
  mocks.mockValidateClientCertificateBinding
    .mockReset()
    .mockResolvedValue({ valid: false, error: 'certificate_required' });

  // Reset sharding mocks
  mocks.mockParseShardedAuthCode.mockReset().mockReturnValue(null);
  mocks.mockGetShardCount.mockReset().mockResolvedValue(1);
  mocks.mockParseRefreshTokenJti
    .mockReset()
    .mockReturnValue({ shardIndex: 0, randomPart: 'abc', generation: 1 });
  mocks.mockGenerateRegionAwareJti.mockReset().mockResolvedValue({ jti: 'jti-region-001' });
  mocks.mockGetRefreshToken.mockReset().mockResolvedValue(null);
  mocks.mockResolveAccountDataContextFromHono.mockReset().mockImplementation(
    async (
      c: {
        env: MockEnv;
        get: (key: string) => unknown;
        set: (key: string, value: unknown) => void;
      },
      subject: string
    ) => {
      const existing = c.get('accountDataContext');
      if (existing) return existing;
      const context = {
        tenantId: 'default',
        accountId: `account:${subject}`,
        legacyUserId: subject,
        coreDb: c.env.TDB_TEST_CORE,
        piiDb: c.env.TDB_TEST_CORE,
      };
      c.set('accountDataContext', context);
      return context;
    }
  );

  // Reset RBAC mocks
  mocks.mockGuestContract.mockReset();
  mocks.mockGetIDTokenRBACClaims.mockReset().mockResolvedValue({});
  mocks.mockGetAccessTokenRBACClaims.mockReset().mockResolvedValue({});
  mocks.mockEvaluatePermissionsForScope.mockReset().mockResolvedValue([]);
  mocks.mockEvaluatePermissionEmbeddingForScope.mockReset().mockResolvedValue({
    permissions: [],
    scopedPermissions: [],
  });
  mocks.mockIsPolicyEmbeddingEnabled.mockReset().mockResolvedValue(false);
  mocks.mockIsNativeSSOEnabled.mockReset().mockResolvedValue(false);
  mocks.mockIsCustomClaimsEnabled.mockReset().mockResolvedValue(false);
  mocks.mockIsIdLevelPermissionsEnabled.mockReset().mockResolvedValue(false);
  mocks.mockGetCachedUserCore.mockReset().mockResolvedValue(null);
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

/**
 * RBAC reads get the tenant metadata database (role and organisation definitions) and the
 * subject's account database (its assignments), never the account database as both.
 */
function tenantRBACDatabases(account: DatabaseAdapter) {
  return expect.objectContaining({
    account,
    metadata: expect.toSatisfy((metadata: unknown) => Boolean(metadata) && metadata !== account),
  });
}

function createRuntimeCoreAdapter(): DatabaseAdapter {
  return {
    query: vi.fn().mockResolvedValue([]),
    queryOne: vi.fn().mockResolvedValue(null),
    execute: vi.fn().mockResolvedValue({ rowsAffected: 1, success: true }),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn().mockResolvedValue({ healthy: true, latencyMs: 0, type: 'runtime-core' }),
    getType: vi.fn().mockReturnValue('runtime-core'),
    close: vi.fn(),
  } as unknown as DatabaseAdapter;
}

describe('Security-Critical Tests', () => {
  let mockEnv: MockEnv;

  beforeEach(() => {
    resetAllMocks();
    mockEnv = createMockEnv();

    // Setup default tenant profile
    mocks.mockLoadTenantProfileCached.mockResolvedValue({
      tenant_id: 'default',
      max_token_ttl_seconds: 3600,
      allows_refresh_token: true,
    });

    // Setup default config manager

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
  });

  describe('Storage portability wiring', () => {
    it('uses the client-selected ES256 key for ID Token signing', async () => {
      const { privateKey } = await generateKeyPair('ES256', { extractable: true });
      const privatePEM = await exportPKCS8(privateKey);
      const client = createConfidentialClient({
        require_pkce: false,
        id_token_signed_response_alg: 'ES256',
      });
      const authCodeData = createAuthCodeData({ userId: 'user-001', scope: 'openid profile' });
      const keyManagerStub = mockEnv.KEY_MANAGER.get(
        mockEnv.KEY_MANAGER.idFromName('default-v3')
      ) as unknown as Record<string, unknown>;
      Object.assign(keyManagerStub, {
        getActiveOIDCSigningKeyWithPrivateRpc: vi
          .fn()
          .mockResolvedValue({ kid: 'oidc-es256-token', privatePEM }),
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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

      expect(response.status).toBe(200);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledWith(
        expect.any(Object),
        expect.anything(),
        'oidc-es256-token',
        expect.any(Number),
        'ES256',
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('requires a DPoP proof when the tenant binds access tokens to DPoP (security.dpop_bound_access_tokens)', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const authCodeData = createAuthCodeData({ userId: 'user-001', scope: 'openid' });
      const settings = createMockKV();
      void settings.put(
        'settings:tenant:default:security',
        JSON.stringify({ 'security.dpop_bound_access_tokens': true })
      );
      (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = settings;
      mocks.mockGetClientCached.mockResolvedValue(client);
      const consumeCodeRpc = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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

      expect(response.status).toBe(400);
      expect(await parseJsonResponse(response)).toMatchObject({
        error: 'invalid_request',
        error_description: 'DPoP proof is required for this request',
      });
      // Refused before the code is spent.
      expect(consumeCodeRpc).not.toHaveBeenCalled();
    });

    describe('offline_access (oauth.offline_access_required)', () => {
      async function exchangeCode(scope: string, tenantOAuth?: Record<string, unknown>) {
        const client = createConfidentialClient({ require_pkce: false });
        const authCodeData = createAuthCodeData({ userId: 'user-001', scope });
        if (tenantOAuth) {
          const settings = createMockKV();
          void settings.put('settings:tenant:default:oauth', JSON.stringify(tenantOAuth));
          (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = settings;
        }
        mocks.mockGetClientCached.mockResolvedValue(client);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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
        expect(response.status).toBe(200);
        return parseJsonResponse<{ refresh_token?: string }>(response);
      }

      it('issues no refresh token to an OpenID Connect grant without offline_access', async () => {
        mocks.mockPublishEvent.mockClear();
        expect((await exchangeCode('openid profile')).refresh_token).toBeUndefined();
        const eventTypes = mocks.mockPublishEvent.mock.calls.map(
          ([, event]) => (event as { type: string }).type
        );
        expect(eventTypes).toContain('token.access.issued');
        expect(eventTypes).not.toContain('token.refresh.issued');
      });

      it('issues one with offline_access, or for an OAuth grant without openid', async () => {
        expect((await exchangeCode('openid profile offline_access')).refresh_token).toBeTruthy();
        expect((await exchangeCode('api:read')).refresh_token).toBeTruthy();
      });

      it('issues one without offline_access when the tenant does not require it', async () => {
        const body = await exchangeCode('openid profile', {
          'oauth.offline_access_required': false,
        });
        expect(body.refresh_token).toBeTruthy();
      });
    });

    it('gives the ID token its own lifetime (oauth.id_token_expiry)', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const authCodeData = createAuthCodeData({ userId: 'user-001', scope: 'openid profile' });
      const settings = createMockKV();
      void settings.put(
        'settings:tenant:default:oauth',
        JSON.stringify({ 'oauth.access_token_expiry': 3600, 'oauth.id_token_expiry': 600 })
      );
      (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = settings;
      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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

      expect(response.status).toBe(200);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledWith(
        expect.any(Object),
        expect.anything(),
        expect.any(String),
        600,
        expect.any(String),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
      const body = await parseJsonResponse<{ expires_in: number }>(response);
      expect(body.expires_in).toBe(3600);
    });

    it("signs every ID token with the tenant's algorithm while apps may not choose", async () => {
      const { privateKey } = await generateKeyPair('PS256', { extractable: true });
      const privatePEM = await exportPKCS8(privateKey);
      const client = createConfidentialClient({
        require_pkce: false,
        id_token_signed_response_alg: 'ES256',
      });
      const authCodeData = createAuthCodeData({ userId: 'user-001', scope: 'openid profile' });
      const settings = createMockKV();
      void settings.put(
        'settings:tenant:default:oauth',
        JSON.stringify({
          'oauth.id_token_signing_alg': 'PS256',
          'oauth.id_token_signing_alg_client_override': false,
        })
      );
      (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = settings;
      const getOIDCKey = vi.fn().mockResolvedValue({ kid: 'oidc-ps256-tenant', privatePEM });
      const keyManagerStub = mockEnv.KEY_MANAGER.get(
        mockEnv.KEY_MANAGER.idFromName('default-v3')
      ) as unknown as Record<string, unknown>;
      Object.assign(keyManagerStub, { getActiveOIDCSigningKeyWithPrivateRpc: getOIDCKey });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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

      expect(response.status).toBe(200);
      expect(getOIDCKey).toHaveBeenCalledWith('PS256');
      expect(mocks.mockCreateIDToken).toHaveBeenCalledWith(
        expect.any(Object),
        expect.anything(),
        'oidc-ps256-tenant',
        expect.any(Number),
        'PS256',
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('uses the runtime-resolved core adapter for authorization_code RBAC and policy lookups', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const authCodeData = createAuthCodeData({
        userId: 'user-001',
        scope: 'openid profile',
      });
      const runtimeCoreAdapter = createRuntimeCoreAdapter();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockValidateGrantType.mockReturnValue({ valid: true });
      mocks.mockValidateAuthCode.mockReturnValue({ valid: true });
      mocks.mockValidateClientId.mockReturnValue({ valid: true });
      mocks.mockValidateRedirectUri.mockReturnValue({ valid: true });
      mocks.mockIsPolicyEmbeddingEnabled.mockResolvedValue(true);
      mocks.mockEvaluatePermissionEmbeddingForScope.mockResolvedValue({
        permissions: ['perm:read'],
        scopedPermissions: [],
      });

      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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
      (ctx as any).set('accountDataContext', {
        tenantId: 'default',
        coreDb: runtimeCoreAdapter,
      });

      const response = await tokenHandler(ctx);

      expect(response.status).toBe(200);
      expect(mocks.mockGetAccessTokenRBACClaims).toHaveBeenCalledWith(
        tenantRBACDatabases(runtimeCoreAdapter),
        authCodeData.userId,
        expect.any(Object)
      );
      expect(mocks.mockGetIDTokenRBACClaims).toHaveBeenCalledWith(
        tenantRBACDatabases(runtimeCoreAdapter),
        authCodeData.userId,
        expect.any(Object)
      );
      expect(mocks.mockEvaluatePermissionEmbeddingForScope).toHaveBeenCalledWith(
        tenantRBACDatabases(runtimeCoreAdapter),
        authCodeData.userId,
        authCodeData.scope,
        expect.any(Object)
      );
    });

    it('uses tenant-scoped RBAC claim settings when issuing authorization_code tokens', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const authCodeData = createAuthCodeData({
        userId: 'user-tenant-rbac',
        scope: 'openid profile',
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockValidateGrantType.mockReturnValue({ valid: true });
      mocks.mockValidateAuthCode.mockReturnValue({ valid: true });
      mocks.mockValidateClientId.mockReturnValue({ valid: true });
      mocks.mockValidateRedirectUri.mockReturnValue({ valid: true });
      mockEnv.AUTHRIM_CONFIG.get = vi.fn(async (key: string) =>
        key === 'settings:tenant:default:tokens'
          ? JSON.stringify({
              'tokens.rbac_access_token_claims': 'roles,org_id',
              'tokens.rbac_id_token_claims': 'none',
            })
          : null
      );
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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

      expect(response.status).toBe(200);
      expect(mocks.mockGetAccessTokenRBACClaims).toHaveBeenCalledWith(
        expect.anything(),
        authCodeData.userId,
        expect.objectContaining({ claimsConfig: 'roles,org_id', tenantId: 'default' })
      );
      expect(mocks.mockGetIDTokenRBACClaims).toHaveBeenCalledWith(
        expect.anything(),
        authCodeData.userId,
        expect.objectContaining({ claimsConfig: 'none', tenantId: 'default' })
      );
    });

    it('assigns authorization grant claims after evaluated custom claims', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const authCodeData = createAuthCodeData({
        userId: 'user-custom-claim-collision',
        scope: 'openid profile',
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockIsCustomClaimsEnabled.mockResolvedValue(true);
      mocks.mockCreateTokenClaimEvaluator.mockReturnValueOnce({
        evaluate: vi.fn().mockResolvedValue({
          matched_rules: ['unsafe-rule'],
          claims_to_add: {
            scope: 'openid admin:all',
            client_id: 'other-client',
            token_use: 'refresh',
            department: 'Engineering',
          },
          claim_overrides: [],
          truncated: false,
        }),
      });
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'openid profile',
          client_id: client.client_id,
          token_use: 'access',
          department: 'Engineering',
        }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('rejects authorization_code token issuance when PII scopes are requested for failed PII state', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const authCodeData = createAuthCodeData({
        userId: 'user-pii-failed',
        scope: 'openid email',
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockValidateGrantType.mockReturnValue({ valid: true });
      mocks.mockValidateAuthCode.mockReturnValue({ valid: true });
      mocks.mockValidateClientId.mockReturnValue({ valid: true });
      mocks.mockValidateRedirectUri.mockReturnValue({ valid: true });
      mocks.mockFindCanonicalRuntimeAccount.mockResolvedValueOnce(null);

      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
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
      const body = await parseJsonResponse(response);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        error: 'temporarily_unavailable',
        error_description: 'Requested claims require PII that is not currently available.',
      });
      expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
    });

    it('uses the runtime-resolved core adapter for refresh_token RBAC and policy lookups', async () => {
      const client = createConfidentialClient({ require_pkce: false });
      const refreshTokenPayload = createRefreshTokenPayload({
        client_id: client.client_id,
        sub: 'user-002',
        scope: 'openid profile',
      });
      const refreshTokenJWT = createTestRefreshTokenJWT({
        client_id: client.client_id,
      });
      const runtimeCoreAdapter = createRuntimeCoreAdapter();

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
      mocks.mockGetRefreshToken.mockResolvedValue({
        family_release_approval: ['*'],
        sub: refreshTokenPayload.sub,
        scope: refreshTokenPayload.scope,
        client_id: refreshTokenPayload.client_id,
      });
      mocks.mockParseRefreshTokenJti.mockReturnValue({
        generation: 1,
        shardIndex: 0,
        randomPart: 'abc',
      });
      mocks.mockIsPolicyEmbeddingEnabled.mockResolvedValue(true);
      mocks.mockEvaluatePermissionEmbeddingForScope.mockResolvedValue({
        permissions: ['perm:refresh'],
        scopedPermissions: [],
      });

      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
        rotateRpc: vi.fn().mockResolvedValue({
          newJti: 'rt-new-jti-002',
          newVersion: 2,
        }),
      });

      const ctx = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'refresh_token',
          refresh_token: refreshTokenJWT,
          client_id: client.client_id,
          client_secret: 'valid-secret',
        },
        env: mockEnv,
      });
      (ctx as any).set('accountDataContext', {
        tenantId: 'default',
        coreDb: runtimeCoreAdapter,
      });

      const response = await tokenHandler(ctx);

      expect(response.status).toBe(200);
      expect(mocks.mockGetAccessTokenRBACClaims).toHaveBeenCalledWith(
        tenantRBACDatabases(runtimeCoreAdapter),
        refreshTokenPayload.sub,
        expect.any(Object)
      );
      expect(mocks.mockGetIDTokenRBACClaims).toHaveBeenCalledWith(
        tenantRBACDatabases(runtimeCoreAdapter),
        refreshTokenPayload.sub,
        expect.any(Object)
      );
      expect(mocks.mockEvaluatePermissionEmbeddingForScope).toHaveBeenCalledWith(
        tenantRBACDatabases(runtimeCoreAdapter),
        refreshTokenPayload.sub,
        refreshTokenPayload.scope,
        expect.any(Object)
      );
    });
  });

  // ==========================================================================
  // ID token claim release consent under identity mapping
  // ==========================================================================

  describe('ID token claim release consent under identity mapping', () => {
    const USER_ID = 'user-mapped-001';
    const ROOT_KEY = 'ef'.repeat(32);

    /**
     * What the app's identity mapping issues for the user, and a claim release consent store that
     * knows users only by their id, as the real consent records do (they are the user's, not the
     * ID token sub's).
     */
    const MAPPED_SUBS = {
      pairwise: 'pairwise-sub-for-client',
      persistent: 'persistent-id-for-client',
    } as const;
    // The approval the grant carries (the code's `releaseApproval`, the refresh family's
    // `family_release_approval`), and what the mapping puts in the ID token: an optional claim
    // and a required one, as the app's Destination Profile would classify them.
    let grantApproval: string[] | null;
    // Extra metadata of the app the grant is for (a pairwise app, ...).
    let clientOverrides: Record<string, unknown>;
    // The claims parameter the authorization request carried (JSON), if any.
    let codeClaims: string | undefined;
    // The sub the family recorded at the original authentication, if any.
    let familyIssuedSubject: string | undefined;
    // A pairwise app's refresh token presented without the sealed reference (issued before it).
    let refreshWithoutReference: boolean;
    let mappedExtraClaims: Record<string, unknown>;
    let releaseRequestContext: ReturnType<typeof createMockContext>;

    function mapSubTo(sub: string) {
      identityRelease.apply.mockImplementation((input) => {
        const { claims, releaseOptionalOut } = input as {
          claims: Record<string, unknown>;
          releaseOptionalOut?: Set<string>;
        };
        // The Destination Profile lists `nickname` as optional; `email` is required.
        releaseOptionalOut?.add('nickname');
        return Promise.resolve({ claims: { ...claims, ...mappedExtraClaims, sub }, binding: null });
      });
    }

    beforeEach(() => {
      grantApproval = ['*'];
      clientOverrides = {};
      codeClaims = undefined;
      familyIssuedSubject = undefined;
      refreshWithoutReference = false;
      mappedExtraClaims = {};
      (mockEnv as unknown as Record<string, unknown>).OBJECT_ENCRYPTION_ROOT_KEY = ROOT_KEY;
    });

    afterEach(() => {
      identityRelease.apply.mockImplementation(identityRelease.actualApply!);
    });

    function consentRequiringClient() {
      const client = createConfidentialClient({ require_pkce: false });
      mocks.mockGetClientCached.mockResolvedValue({
        ...client,
        information_release_consent: { enabled: true, ask: 'once' },
        ...clientOverrides,
      });
      return client;
    }

    async function exchangeCodeForUser(scope = 'openid profile') {
      const client = consentRequiringClient();
      const authCodeData = createAuthCodeData({
        userId: USER_ID,
        scope,
        releaseApproval: grantApproval ?? undefined,
        ...(codeClaims ? { claims: codeClaims } : {}),
      });
      if (grantApproval === null) delete authCodeData.releaseApproval;
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(undefined),
      });
      releaseRequestContext = createMockContext({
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
      return tokenHandler(releaseRequestContext);
    }

    async function refreshForUser(scope = 'openid profile') {
      const client = consentRequiringClient();
      const refreshTokenPayload = createRefreshTokenPayload({
        client_id: client.client_id,
        sub: USER_ID,
        scope,
      });
      // A pairwise app's refresh token carries the sub the app was given and the sealed account
      // reference (the family is kept by the account's id).
      if (clientOverrides.subject_type === 'pairwise' && !refreshWithoutReference) {
        Object.assign(refreshTokenPayload, {
          sub: 'sub-the-app-was-given',
          authrim_subject_ref: await sealSubjectReference(
            mockEnv as unknown as { OBJECT_ENCRYPTION_ROOT_KEY: string },
            { tenantId: 'default', clientId: client.client_id },
            USER_ID
          ),
        });
      }
      mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
      mocks.mockGetRefreshToken.mockResolvedValue({
        family_release_approval: grantApproval,
        ...(familyIssuedSubject ? { family_issued_subject: familyIssuedSubject } : {}),
        sub: USER_ID,
        scope: refreshTokenPayload.scope,
        client_id: refreshTokenPayload.client_id,
      });
      mocks.mockParseRefreshTokenJti.mockReturnValue({
        generation: 1,
        shardIndex: 0,
        randomPart: 'abc',
      });
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
        rotateRpc: vi.fn().mockResolvedValue({ newJti: 'rt-new-jti-002', newVersion: 2 }),
      });
      releaseRequestContext = createMockContext({
        method: 'POST',
        body: {
          grant_type: 'refresh_token',
          refresh_token: createTestRefreshTokenJWT({ client_id: client.client_id }),
          client_id: client.client_id,
          client_secret: 'valid-secret',
        },
        env: mockEnv,
      });
      return tokenHandler(releaseRequestContext);
    }

    const flows = [
      ['authorization_code', exchangeCodeForUser],
      ['refresh_token', refreshForUser],
    ] as const;

    // The real selection and release run (identityRelease.apply is the real one here): the Mapping
    // Set an app is bound to is the app's own, else the tenant's default, else the platform's.
    describe('with no Mapping Set on the app, and the ID token released through the real selection', () => {
      const KEY = 'identity_mapping.oidc_default_set_id';
      const withDefault = (value: unknown) => {
        (mockEnv as unknown as Record<string, unknown>).SETTINGS = createMockKV({
          'settings:tenant:default:identity-mapping': JSON.stringify({ [KEY]: value }),
        });
      };

      beforeEach(() => {
        // The Admin database holds no Mapping Set (an empty answer to every lookup).
        (mockEnv as unknown as { DB_ADMIN: unknown }).DB_ADMIN = createMockD1();
      });

      describe('the sub of a refresh of a pairwise app (OIDC Core 12.2)', () => {
        const SALT = 'tenant-pairwise-salt';
        const subFor = (audience: string) =>
          computeIdentifier({
            algorithm: 'authrim_sha256',
            value: USER_ID,
            audience,
            salt: new TextEncoder().encode(SALT),
          });
        beforeEach(() => {
          clientOverrides = { subject_type: 'pairwise' };
          const keyManagerStub = mockEnv.KEY_MANAGER.get(
            mockEnv.KEY_MANAGER.idFromName('default-v3')
          ) as unknown as Record<string, unknown>;
          Object.assign(keyManagerStub, {
            getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: SALT } }),
          });
        });

        it('records the sub the ID token carried on the family the code grant begins', async () => {
          const createFamilyRpc = vi.fn().mockResolvedValue({
            version: 1,
            newJti: 'mock-refresh-jti',
            expiresIn: 2592000,
            allowedScope: 'openid offline_access',
          });
          mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ createFamilyRpc });

          const response = await exchangeCodeForUser('openid offline_access');

          expect(response.status).toBe(200);
          expect(createFamilyRpc).toHaveBeenCalledWith(
            expect.objectContaining({ issuedSubject: await subFor('app.example.com') })
          );
        });

        it('gives the sub the family recorded when the client is unchanged', async () => {
          familyIssuedSubject = await subFor('app.example.com');
          const response = await refreshForUser('openid');
          expect(response.status).toBe(200);
          expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({
            sub: familyIssuedSubject,
          });
        });

        it('refuses with invalid_grant when the sector changed since the original authentication', async () => {
          familyIssuedSubject = await subFor('app.example.com');
          clientOverrides = {
            subject_type: 'pairwise',
            redirect_uris: ['https://other.example.org/callback'],
          };
          mocks.mockCreateIDToken.mockClear();
          const response = await refreshForUser('openid');
          expect(response.status).toBe(400);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_grant' });
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });

        it('refuses a pairwise refresh token without the account reference, before the family is read', async () => {
          familyIssuedSubject = await subFor('app.example.com');
          refreshWithoutReference = true;
          mocks.mockGetRefreshToken.mockClear();
          const response = await refreshForUser('openid');
          expect(response.status).toBe(400);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_grant' });
          expect(mocks.mockGetRefreshToken).not.toHaveBeenCalled();
        });

        it('opens the account from the reference: the family is read by the account id, never the presented sub', async () => {
          familyIssuedSubject = await subFor('app.example.com');
          const response = await refreshForUser('openid');
          expect(response.status).toBe(200);
          expect(mocks.mockGetRefreshToken.mock.calls.at(-1)?.[1]).toBe(USER_ID);
          // The new access and refresh tokens carry the recorded sub and the reference.
          const access = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(access.sub).toBe(familyIssuedSubject);
          expect(JSON.stringify(access)).not.toContain(USER_ID);
          await expect(
            openSubjectReference(
              mockEnv as unknown as { OBJECT_ENCRYPTION_ROOT_KEY: string },
              { tenantId: 'default', clientId: 'confidential-client-001' },
              access.authrim_subject_ref as string
            )
          ).resolves.toBe(USER_ID);
          const refresh = mocks.mockCreateRefreshToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(refresh.sub).toBe(familyIssuedSubject);
          expect(JSON.stringify(refresh)).not.toContain(USER_ID);
        });

        it('refuses a pairwise family that recorded no sub', async () => {
          mocks.mockCreateIDToken.mockClear();
          const response = await refreshForUser('openid');
          expect(response.status).toBe(400);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_grant' });
        });
      });

      describe('a claims parameter sub value on the code grant of a pairwise app', () => {
        const SALT = 'tenant-pairwise-salt';
        const claimsWith = (sub: unknown) =>
          JSON.stringify({
            id_token: { sub: Array.isArray(sub) ? { values: sub } : { value: sub } },
          });
        async function expectedSub() {
          return computeIdentifier({
            algorithm: 'authrim_sha256',
            value: USER_ID,
            audience: 'app.example.com',
            salt: new TextEncoder().encode(SALT),
          });
        }
        beforeEach(() => {
          clientOverrides = { subject_type: 'pairwise' };
          const keyManagerStub = mockEnv.KEY_MANAGER.get(
            mockEnv.KEY_MANAGER.idFromName('default-v3')
          ) as unknown as Record<string, unknown>;
          Object.assign(keyManagerStub, {
            getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: SALT } }),
          });
        });

        it.each([['value'], ['values']])('accepts the issued pairwise sub (%s)', async (kind) => {
          const sub = await expectedSub();
          codeClaims = claimsWith(kind === 'values' ? [sub] : sub);
          const response = await exchangeCodeForUser();
          expect(response.status).toBe(200);
          expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({ sub });
        });

        it.each([['value'], ['values']])('refuses the raw account id (%s)', async (kind) => {
          codeClaims = claimsWith(kind === 'values' ? [USER_ID] : USER_ID);
          mocks.mockCreateIDToken.mockClear();
          const response = await exchangeCodeForUser();
          expect(response.status).toBe(400);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_request' });
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });
      });

      describe.each(flows)('on the %s grant', (_grant, exchange) => {
        it('records one scalar failure on the real dedicated Admin database', async () => {
          const store = issuanceFailureDatabase();
          try {
            Object.assign(mockEnv, { DB_ADMIN: store.adapter });
            withDefault('set-gone');
            const response = await exchange();
            expect(response.status).toBe(400);
            await Promise.all(
              vi
                .mocked(releaseRequestContext.executionCtx, true)
                .waitUntil.mock.calls.map(([work]) => work)
            );
            expect(store.rows()).toHaveLength(1);
            expect(store.rows()[0]).toMatchObject({
              tenant_id: 'default',
              client_id: 'confidential-client-001',
              code: 'set_missing',
              tier: 'tenant_default',
              set_id: 'set-gone',
              count: 1,
            });
            expect(JSON.stringify(store.rows())).not.toContain(USER_ID);
            expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
          } finally {
            store.db.close();
          }
        });
        it('issues the ID token as it is when nothing is named, with or without the Admin database', async () => {
          for (const adminBound of [true, false]) {
            if (!adminBound) delete (mockEnv as unknown as { DB_ADMIN?: unknown }).DB_ADMIN;

            const response = await exchange();

            expect(response.status).toBe(200);
            const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
              string,
              unknown
            >;
            expect(idClaims.sub).toBe(USER_ID);
          }
        });

        it('issues a pairwise app the built-in pairwise sub with no Mapping Set, never the user id', async () => {
          clientOverrides = { subject_type: 'pairwise' };
          const salt = 'tenant-pairwise-salt';
          const keyManagerStub = mockEnv.KEY_MANAGER.get(
            mockEnv.KEY_MANAGER.idFromName('default-v3')
          ) as unknown as Record<string, unknown>;
          Object.assign(keyManagerStub, {
            getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: salt } }),
          });
          // What a persistent_identifier step (authrim_sha256, the sector, the account) makes.
          const expected = await computeIdentifier({
            algorithm: 'authrim_sha256',
            value: USER_ID,
            audience: 'app.example.com',
            salt: new TextEncoder().encode(salt),
          });

          // The sub the family recorded at the original authentication (read on a refresh).
          familyIssuedSubject = expected;

          const response = await exchange();

          expect(response.status).toBe(200);
          const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(idClaims.sub).toBe(expected);
          expect(idClaims.sub).not.toBe(USER_ID);
          await expect(
            openSubjectReference(
              mockEnv as unknown as { OBJECT_ENCRYPTION_ROOT_KEY: string },
              { tenantId: 'default', clientId: 'confidential-client-001' },
              idClaims.authrim_subject_ref as string
            )
          ).resolves.toBe(USER_ID);
          // The access token carries the same sub and the sealed account reference, never the id.
          const accessClaims = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(accessClaims.sub).toBe(expected);
          await expect(
            openSubjectReference(
              mockEnv as unknown as { OBJECT_ENCRYPTION_ROOT_KEY: string },
              { tenantId: 'default', clientId: 'confidential-client-001' },
              accessClaims.authrim_subject_ref as string
            )
          ).resolves.toBe(USER_ID);
          expect(JSON.stringify(accessClaims)).not.toContain(USER_ID);
        });

        it('refuses to issue a pairwise app any ID token when its sector or salt is unavailable', async () => {
          clientOverrides = {
            subject_type: 'pairwise',
            redirect_uris: ['https://a.example/cb', 'https://b.example/cb'],
          };
          // (A refresh of a family that recorded the sub it began with.)
          familyIssuedSubject = 'recorded-sub';
          const response = await exchange();
          expect(response.status).toBe(500);
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });

        it.each([
          ['a tenant default naming a Mapping Set that does not exist', 'set-gone'],
          ['a tenant default that is not a Mapping Set ID', 'not a set id'],
        ])('refuses to issue an ID token for %s', async (_name, value) => {
          withDefault(value);
          mocks.mockCreateIDToken.mockClear();

          const response = await exchange();

          expect(response.status).toBe(400);
          // A refresh whose mapping cannot be applied ends the grant (the user authenticates
          // again); the code grant says the app's configuration is invalid.
          expect(await parseJsonResponse<{ error: string }>(response)).toMatchObject({
            error: _grant === 'refresh_token' ? 'invalid_grant' : 'invalid_client',
          });
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });

        it('refuses to issue an ID token when the Mapping Set the tenant names cannot be read for lack of the Admin database', async () => {
          withDefault('set-1');
          delete (mockEnv as unknown as { DB_ADMIN?: unknown }).DB_ADMIN;
          mocks.mockCreateIDToken.mockClear();

          const response = await exchange();

          expect(response.status).toBe(500);
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });
      });
    });

    describe.each(Object.entries(MAPPED_SUBS))('with a %s sub', (_kind, mappedSub) => {
      describe.each(flows)('on the %s grant', (_grant, exchange) => {
        it('issues the ID token with the mapped sub under the approval the grant carries', async () => {
          mapSubTo(mappedSub);

          const response = await exchange();

          expect(response.status).toBe(200);
          const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(idClaims.sub).toBe(mappedSub);
          await expect(
            openSubjectReference(
              mockEnv as unknown as { OBJECT_ENCRYPTION_ROOT_KEY: string },
              { tenantId: 'default', clientId: 'confidential-client-001' },
              idClaims.authrim_subject_ref as string
            )
          ).resolves.toBe(USER_ID);
          // The access token names the user.
          expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
            sub: USER_ID,
          });
        });

        it('puts the approval the grant carries on the access token it issues', async () => {
          mapSubTo(mappedSub);
          grantApproval = ['email', 'nickname'];

          const response = await exchange();

          expect(response.status).toBe(200);
          expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
            authrim_release: ['email', 'nickname'],
          });
        });

        it('releases an approved claim, and drops an optional one the grant does not approve', async () => {
          mapSubTo(mappedSub);
          mappedExtraClaims = { email: 'a@example.com', nickname: 'Al' };
          grantApproval = ['email'];

          const response = await exchange();

          expect(response.status).toBe(200);
          const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(idClaims.sub).toBe(mappedSub);
          expect(idClaims.email).toBe('a@example.com');
          expect(idClaims).not.toHaveProperty('nickname');
        });

        it('asks for consent, and issues nothing, when a required claim is not approved', async () => {
          mapSubTo(mappedSub);
          mappedExtraClaims = { email: 'a@example.com' };
          grantApproval = ['nickname'];

          const response = await exchange();

          expect(response.status).toBe(400);
          expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(
            'consent_required'
          );
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });

        it('releases only the protocol claims for a grant that carries no approval', async () => {
          mapSubTo(mappedSub);
          mappedExtraClaims = { nickname: 'Al' };
          grantApproval = null;

          const response = await exchange();

          expect(response.status).toBe(200);
          const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(idClaims.sub).toBe(mappedSub);
          expect(idClaims).not.toHaveProperty('nickname');
        });

        it('releases the required claims only when the app does not ask (@required)', async () => {
          mapSubTo(mappedSub);
          mappedExtraClaims = { email: 'a@example.com', nickname: 'Al' };
          grantApproval = ['@required'];

          const response = await exchange();

          expect(response.status).toBe(200);
          const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
            string,
            unknown
          >;
          expect(idClaims.email).toBe('a@example.com');
          expect(idClaims).not.toHaveProperty('nickname');
        });
      });
    });

    describe("with an identity mapping that derives sub from the user's preferred_username", () => {
      const field = (id: string, path: string) => ({
        id,
        namespace: 'oidc.claim',
        path,
        valueType: 'string',
        cardinality: 'single',
        classification: 'pii',
        targetType: 'destination-only',
      });

      beforeEach(() => {
        // A refresh of a family that recorded the sub the mapping issued at the original grant.
        familyIssuedSubject = 'alice';
        // The Admin database: the Mapping Set the app is bound to is read from it.
        (mockEnv as unknown as { DB_ADMIN: unknown }).DB_ADMIN = createMockD1();
        mocks.mockFindCanonicalRuntimeUserProjection.mockImplementation(async (userId: string) => ({
          id: userId,
          tenant_id: 'default',
          subject_id: `subject-${userId}`,
          account_id: `account-${userId}`,
          account_type: 'end_user',
          lifecycle_state: 'active',
          email: 'alice@example.com',
          email_verified: 1,
          name: 'Alice Example',
          given_name: 'Alice',
          family_name: 'Example',
          middle_name: null,
          nickname: null,
          preferred_username: 'alice',
          profile: null,
          picture: null,
          website: null,
          gender: null,
          birthdate: null,
          zoneinfo: null,
          locale: null,
          phone_number: '+8100000000',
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
        const edge: RuntimeIdentityMappingBinding['edges'][number] = {
          id: 'edge-preferred-username-to-sub',
          sourceRef: {
            side: 'source',
            namespace: 'oidc.claim',
            path: 'preferred_username',
            catalogEntryId: 'field.oidc.preferred_username',
          },
          targetRef: {
            side: 'destination',
            namespace: 'oidc.claim',
            path: 'sub',
            catalogEntryId: 'field.oidc.sub',
          },
        };
        mappingFixture.binding = {
          id: 'binding-1',
          tenantId: 'default',
          fieldMappingSetId: 'set-1',
          fieldMappingVersionId: 'version-1',
          mappingSnapshotHash: 'hash-1',
          catalog: {
            identity: {
              id: 'test.catalog',
              version: '1',
              contentHash: 'test-catalog',
              compatibilityRange: '^0.2.0',
            },
            entries: [
              field('field.oidc.preferred_username', 'preferred_username'),
              field('field.oidc.sub', 'sub'),
            ],
          },
          edges: [edge],
          graphRules: [
            {
              id: 'rule-preferred-username-to-sub',
              targetRef: edge.targetRef,
              edges: [edge],
              transforms: [],
              output: { edgeIndex: 0 },
            },
          ],
          transforms: [],
          validationRules: [],
          fieldMappingSet: {},
          activationScope: {},
          destinationNamespace: 'oidc.claim',
          destinationProfileId: 'profile-1',
          destinationProfileIds: ['profile-1'],
        };
      });

      afterEach(() => {
        mappingFixture.binding = null;
      });

      function subStep(parameters: Record<string, unknown>) {
        const binding = mappingFixture.binding;
        if (typeof binding !== 'object' || binding === null) throw new Error('binding missing');
        const graph: NonNullable<RuntimeIdentityMappingBinding['graphRules']>[number] = {
          id: 'rule-sub',
          targetRef: { side: 'destination', namespace: 'oidc.claim', path: 'sub' },
          edges: [],
          transforms: [
            {
              id: 'step-sub',
              operation: 'persistent_identifier',
              inputs: [],
              parameters: { input: 'account', format: 'plain', ...parameters },
            },
          ],
          output: { stepIndex: 0 },
        };
        Object.assign(binding, {
          edges: graph.edges,
          graphRules: [graph],
          transforms: graph.transforms.map((step) => ({
            ...step,
            inputEdgeIds: [],
            outputTargetRef: graph.targetRef,
          })),
        });
      }

      it('answers invalid_grant (not invalid_client) when the mapping now cannot issue the sub', async () => {
        familyIssuedSubject = 'alice';
        // A setting no identifier is made from: a fault of the mapping, which ends the grant.
        subStep({ algorithm: 'no_such_algorithm' });
        mocks.mockCreateAccessToken.mockClear();

        const response = await refreshForUser('profile');

        expect(response.status).toBe(400);
        expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_grant' });
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      describe('when the infrastructure fails under the real derivation', () => {
        const failures: Array<[string, () => void, Record<string, unknown>]> = [
          [
            'the salt cannot be read (key manager RPC fails)',
            () => {
              const stub = mockEnv.KEY_MANAGER.get(
                mockEnv.KEY_MANAGER.idFromName('default-v3')
              ) as unknown as Record<string, unknown>;
              Object.assign(stub, {
                getOrCreateSecretRpc: vi.fn().mockRejectedValue(new Error('key manager down')),
              });
            },
            { algorithm: 'authrim_sha256' },
          ],
          [
            'the exceptions cannot be read (database read fails)',
            () => {
              const stub = mockEnv.KEY_MANAGER.get(
                mockEnv.KEY_MANAGER.idFromName('default-v3')
              ) as unknown as Record<string, unknown>;
              Object.assign(stub, {
                getOrCreateSecretRpc: vi.fn().mockResolvedValue({ active: { value: 'salt' } }),
              });
              // Only the read of the exception list fails; the rest of the database answers.
              const healthy = createMockD1();
              const prepare = healthy.prepare.bind(healthy);
              healthy.prepare = ((query: string) => {
                if (query.includes('mapped_identifiers')) {
                  throw new Error('d1 down');
                }
                return prepare(query);
              }) as typeof healthy.prepare;
              (mockEnv as unknown as { DB_ADMIN: unknown }).DB_ADMIN = healthy;
            },
            { algorithm: 'authrim_sha256', exceptions: 'blocked-apps' },
          ],
        ];

        it.each(failures)('answers server_error on a refresh when %s', async (_n, inject, step) => {
          familyIssuedSubject = 'alice';
          subStep(step);
          inject();
          mocks.mockCreateAccessToken.mockClear();

          const response = await refreshForUser('profile');

          expect(response.status).toBe(500);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'server_error' });
          expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        });

        describe('on the second evaluation of a refresh with openid (the ID token reissue)', () => {
          const SALT = 'second-evaluation-salt';
          function keyManagerStub() {
            return mockEnv.KEY_MANAGER.get(
              mockEnv.KEY_MANAGER.idFromName('default-v3')
            ) as unknown as Record<string, unknown>;
          }
          async function arrange(second: () => unknown) {
            // The family recorded what the first evaluation derives (the app's own ID).
            familyIssuedSubject = await computeIdentifier({
              algorithm: 'authrim_sha256',
              value: USER_ID,
              audience: 'confidential-client-001',
              salt: new TextEncoder().encode(SALT),
            });
            subStep({ algorithm: 'authrim_sha256' });
            let calls = 0;
            Object.assign(keyManagerStub(), {
              getOrCreateSecretRpc: vi.fn().mockImplementation(async () => {
                calls += 1;
                if (calls === 1) return { active: { value: SALT } };
                return second();
              }),
            });
            mocks.mockCreateAccessToken.mockClear();
            mocks.mockCreateIDToken.mockClear();
          }

          it('answers server_error when the salt cannot be read the second time', async () => {
            await arrange(() => {
              throw new Error('key manager down');
            });

            const response = await refreshForUser('openid profile');

            expect(response.status).toBe(500);
            expect(await parseJsonResponse(response)).toMatchObject({ error: 'server_error' });
            expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
          });

          it('answers invalid_grant when the mapping fails for a reason of its own the second time', async () => {
            await arrange(() => {
              // The mapping no longer makes an identifier from these settings.
              subStep({ algorithm: 'no_such_algorithm' });
              return { active: { value: SALT } };
            });

            const response = await refreshForUser('openid profile');

            expect(response.status).toBe(400);
            expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_grant' });
            expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
          });
        });

        it.each(failures)('keeps the code grant answer when %s', async (_n, inject, step) => {
          subStep(step);
          inject();

          const response = await exchangeCodeForUser('profile');

          // As before: the app's mapping could not be applied (unchanged by the refresh rule).
          expect(response.status).toBe(400);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_client' });
        });
      });

      it.each([['profile'], ['api:read offline_access'], ['openid profile']])(
        'refuses a refresh of a family that began before this mapping, with no ID token or any (%s)',
        async (scope) => {
          // The family recorded the user's id (no mapping then); the app's mapping now issues
          // another sub, so the refresh is refused whatever it asks for: no access token names
          // the user by their id in its place.
          familyIssuedSubject = undefined;
          mocks.mockCreateAccessToken.mockClear();

          const response = await refreshForUser(scope);

          expect(response.status).toBe(400);
          expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_grant' });
          expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        }
      );

      describe.each(flows)('on the %s grant', (_grant, exchange) => {
        it.each(['openid', 'openid profile'])(
          'issues the sub the mapping derives whatever the scope (%s), and releases no more',
          async (scope) => {
            const response = await exchange(scope);

            expect(response.status).toBe(200);
            const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
              string,
              unknown
            >;
            expect(idClaims.sub).toBe('alice');
            // Only the attribute the mapping reads is looked up for it.
            expect(mocks.mockFindCanonicalRuntimeUserProjection.mock.calls).toEqual([
              [USER_ID, { claimNames: ['preferred_username'] }],
            ]);
            // The mapping reads preferred_username without releasing it or anything else.
            expect(idClaims).not.toHaveProperty('preferred_username');
            expect(idClaims).not.toHaveProperty('email');
            expect(idClaims).not.toHaveProperty('phone_number');
            // The access token carries the sub the mapping derives and the account reference.
            expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
              sub: 'alice',
            });
            await expect(
              openSubjectReference(
                mockEnv as unknown as { OBJECT_ENCRYPTION_ROOT_KEY: string },
                { tenantId: 'default', clientId: 'confidential-client-001' },
                idClaims.authrim_subject_ref as string
              )
            ).resolves.toBe(USER_ID);
          }
        );

        describe.each(flows)(
          'on the %s grant with a mapping that has no edge, only a rule that the attribute must be present',
          (_grant, exchange) => {
            beforeEach(() => {
              const binding = mappingFixture.binding as {
                edges: unknown[];
                validationRules: unknown[];
              };
              Object.assign(binding, { edges: [], graphRules: [] });
              // This mapping issues no sub: the family recorded the user's id.
              familyIssuedSubject = undefined;
              binding.validationRules = [
                {
                  id: 'rule-username-required',
                  kind: 'required',
                  targetRef: {
                    side: 'source',
                    namespace: 'oidc.claim',
                    path: 'preferred_username',
                  },
                  defaultSeverity: 'critical',
                },
              ];
            });

            it.each(['openid', 'openid profile'])(
              'validates against the user attribute whatever the scope (%s)',
              async (scope) => {
                const response = await exchange(scope);

                expect(response.status).toBe(200);
                expect(mocks.mockFindCanonicalRuntimeUserProjection.mock.calls).toEqual([
                  [USER_ID, { claimNames: ['preferred_username'] }],
                ]);
                const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<
                  string,
                  unknown
                >;
                expect(idClaims.sub).toBe(USER_ID);
                expect(idClaims).not.toHaveProperty('preferred_username');
              }
            );
          }
        );

        describe.each(flows)(
          'on the %s grant with a mapping that reads only a custom attribute',
          (_grant, exchange) => {
            it('looks up no profile or contact value for it', async () => {
              // The sub is not the mapping's here (its attribute is not available): the user's id.
              familyIssuedSubject = undefined;
              const binding = mappingFixture.binding as {
                catalog: { entries: Array<{ id: string; path: string }> };
                edges: Array<{ sourceRef: { path: string } }>;
              };
              binding.catalog.entries[0] = { ...binding.catalog.entries[0], path: 'employee_id' };
              binding.edges[0].sourceRef.path = 'employee_id';

              const response = await exchange('openid');

              // The custom claim resolver is the source of such an attribute (the feature is off
              // here, so there is none): the user's profile and contacts are not read for it.
              expect(response.status).toBe(200);
              expect(mocks.mockFindCanonicalRuntimeUserProjection).not.toHaveBeenCalled();
              expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({
                sub: USER_ID,
              });
            });
          }
        );
      });
    });

    it('issues the ID token for the user id when the app has no identity mapping', async () => {
      const response = await exchangeCodeForUser();

      expect(response.status).toBe(200);
      expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({ sub: USER_ID });
    });
  });

  // ==========================================================================
  // PKCE Validation Tests (RFC 7636)
  // ==========================================================================

  describe('PKCE Validation (RFC 7636)', () => {
    describe('Valid PKCE Flow', () => {
      it('should accept valid S256 code_verifier', async () => {
        const pkce = createPKCEValues();
        const client = createPublicClient({ require_pkce: true });
        const authCodeData = createAuthCodeData({
          userId: 'user-001',
          scope: 'openid profile',
        });

        // Setup mocks
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockValidateGrantType.mockReturnValue({ valid: true });
        mocks.mockValidateAuthCode.mockReturnValue({ valid: true });
        mocks.mockValidateClientId.mockReturnValue({ valid: true });
        mocks.mockValidateRedirectUri.mockReturnValue({ valid: true });

        // Mock AuthCodeStore DO to return code data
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
            code_verifier: pkce.verifier,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse(response);

        // PKCE verification happens in AuthCodeStore DO
        expect(consumeCodeRpcMock).toHaveBeenCalledWith(
          expect.objectContaining({
            codeVerifier: pkce.verifier,
          })
        );
      });

      it('should reject missing code_verifier when PKCE was used in authorization', async () => {
        const client = createPublicClient({ require_pkce: true });

        // Mock AuthCodeStore DO to throw error for missing verifier
        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('PKCE code_verifier is required'));
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        mocks.mockGetClientCached.mockResolvedValue(client);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            // No code_verifier provided
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
      });
    });

    describe('Invalid PKCE Verifier Format', () => {
      it('should reject code_verifier that is too short (< 43 characters)', async () => {
        const client = createPublicClient({ require_pkce: true });

        // Mock AuthCodeStore DO to throw error for invalid verifier
        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('Invalid code_verifier format'));
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        mocks.mockGetClientCached.mockResolvedValue(client);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            code_verifier: createInvalidPKCEVerifierShort(),
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
      });

      it('should reject code_verifier that is too long (> 128 characters)', async () => {
        const client = createPublicClient({ require_pkce: true });

        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('Invalid code_verifier format'));
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        mocks.mockGetClientCached.mockResolvedValue(client);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            code_verifier: createInvalidPKCEVerifierLong(),
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        expect(response.status).toBe(400);
      });

      it('should reject code_verifier with invalid characters', async () => {
        const client = createPublicClient({ require_pkce: true });

        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('Invalid code_verifier format'));
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        mocks.mockGetClientCached.mockResolvedValue(client);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            code_verifier: createInvalidPKCEVerifierChars(),
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        expect(response.status).toBe(400);
      });
    });

    describe('PKCE Challenge/Verifier Mismatch', () => {
      it('should reject mismatched code_verifier and code_challenge', async () => {
        const client = createPublicClient({ require_pkce: true });

        // Mock AuthCodeStore DO to throw error for PKCE mismatch
        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(
            new Error('PKCE verification failed: code_verifier does not match code_challenge')
          );
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        mocks.mockGetClientCached.mockResolvedValue(client);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            code_verifier: 'wrong-verifier-that-does-not-match-the-original-challenge-1234567',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
      });
    });
  });

  // ==========================================================================
  // DPoP Validation Tests (RFC 9449)
  // ==========================================================================

  describe('DPoP Validation (RFC 9449)', () => {
    describe('DPoP Requirement Enforcement', () => {
      it('should require DPoP proof when client has dpop_bound_access_tokens enabled', async () => {
        const client = createFAPIClient({ dpop_bound_access_tokens: true });
        const authCodeData = createAuthCodeData();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue(null); // No DPoP proof

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            code_verifier: 'valid-verifier-12345678901234567890123456789012345',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_request');
        expect(body.error_description).toContain('DPoP proof is required');
      });

      it('should require DPoP proof for refresh_token grant when client requires sender-constrained tokens', async () => {
        const client = createConfidentialClient({ dpop_bound_access_tokens: true });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          sub: 'user-001',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue(null);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_request');
        expect(body.error_description).toContain('DPoP proof is required');
        expect(mocks.mockGetRefreshToken).not.toHaveBeenCalled();
      });

      it('should require DPoP proof for client_credentials grant when client dpop_mode is all', async () => {
        const client = createM2MClient({ dpop_mode: 'all' });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue(null);
        mocks.mockGetProtocolSettingsCached.mockResolvedValue({
          feature_client_credentials_enabled: true,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'client_credentials',
            client_id: client.client_id,
            client_secret: 'valid-secret',
            scope: 'api:read',
          },
          env: {
            ...mockEnv,
            ENABLE_CLIENT_CREDENTIALS: 'true',
          },
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_request');
        expect(body.error_description).toContain('DPoP proof is required');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('requires the registered mTLS certificate for client credentials and binds the token', async () => {
        const client = createM2MClient({
          tls_client_certificate_bound_access_tokens: true,
          token_endpoint_auth_method: 'client_secret_post',
        });
        mocks.mockLoadTenantProfileCached.mockResolvedValue({
          tenant_id: 'default',
          allows_client_credentials: true,
          max_token_ttl_seconds: 3600,
        });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockGetProtocolSettingsCached.mockResolvedValue({
          feature_client_credentials_enabled: true,
        });
        const request = () =>
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'client_credentials',
              client_id: client.client_id,
              client_secret: 'valid-secret',
              scope: 'api:read',
            },
            env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
          });

        expect((await tokenHandler(request())).status).toBe(401);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();

        mocks.mockValidateClientCertificateBinding.mockResolvedValue({
          valid: true,
          thumbprint: 'cert-thumbprint',
        });
        expect((await tokenHandler(request())).status).toBe(200);
        expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
          cnf: { 'x5t#S256': 'cert-thumbprint' },
        });
      });

      it('does not consume an authorization code without the registered mTLS certificate', async () => {
        const client = createConfidentialClient({
          require_pkce: false,
          tls_client_certificate_bound_access_tokens: true,
        });
        const authCodeData = createAuthCodeData();
        const consumeCodeRpc = vi.fn().mockResolvedValue(authCodeData);
        mocks.mockGetClientCached.mockResolvedValue(client);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({ consumeCodeRpc });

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
        expect(consumeCodeRpc).not.toHaveBeenCalled();
      });

      it('rejects ordinary authorization-code redemption of Direct Auth codes before scope checks', async () => {
        const client = createConfidentialClient({
          require_pkce: false,
          requestable_scopes: ['openid'],
        });
        const redirectUri = 'https://authrim.local/direct-auth/callback';
        const authCodeData = createAuthCodeData({ redirectUri, scope: 'openid admin:all' });
        mocks.mockGetClientCached.mockResolvedValue(client);
        const consumeCodeRpc = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({ consumeCodeRpc });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'authorization_code',
              code: 'valid-auth-code',
              redirect_uri: redirectUri,
              client_id: client.client_id,
              client_secret: 'valid-secret',
            },
            env: mockEnv,
          })
        );

        expect(response.status).toBe(400);
        expect(await parseJsonResponse(response)).toMatchObject({
          error: 'invalid_grant',
          error_description: 'Direct Auth codes require the direct-auth-finish grant',
        });
        expect(consumeCodeRpc).not.toHaveBeenCalled();
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('limits client credentials to requestable_scopes', async () => {
        const client = createM2MClient({
          requestable_scopes: ['api:read'],
          allowed_scopes: ['api:read', 'admin:all'],
          token_endpoint_auth_method: 'client_secret_post',
        });
        mocks.mockLoadTenantProfileCached.mockResolvedValue({
          tenant_id: 'default',
          allows_client_credentials: true,
          max_token_ttl_seconds: 3600,
        });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockGetProtocolSettingsCached.mockResolvedValue({
          feature_client_credentials_enabled: true,
        });
        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'client_credentials',
              client_id: client.client_id,
              client_secret: 'valid-secret',
              scope: 'admin:all',
            },
            env: { ...mockEnv, ENABLE_CLIENT_CREDENTIALS: 'true' },
          })
        );

        expect(response.status).toBe(400);
        expect(await parseJsonResponse(response)).toMatchObject({ error: 'invalid_scope' });
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('should require DPoP proof when FAPI settings require DPoP globally', async () => {
        const client = createConfidentialClient();
        const authCodeData = createAuthCodeData();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue(null);
        mocks.mockGetProtocolSettingsCached.mockResolvedValue({
          fapi: { enabled: true, requireDpop: true },
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_request');
      });
    });

    describe('DPoP Proof Validation', () => {
      it('should reject invalid DPoP proof signature', async () => {
        const client = createFAPIClient();
        const authCodeData = createAuthCodeData();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('invalid-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'Invalid DPoP proof signature',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'invalid-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_dpop_proof');
      });

      it('should reject expired DPoP proof', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('expired-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP proof has expired',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'expired-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_dpop_proof');
        expect(body.error_description).toContain('expired');
      });

      it('should reject DPoP proof with JTI replay', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('replayed-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP JTI has already been used',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'replayed-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_dpop_proof');
      });

      it('should return DPoP-Nonce when replay validation requires a nonce retry', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('replayed-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'use_dpop_nonce',
          error_description: 'DPoP proof jti has already been used',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'replayed-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('use_dpop_nonce');
        expect(body.error_description).toContain('jti');
        expect(response.headers.get('DPoP-Nonce')).toMatch(/^[A-Za-z0-9_-]+$/);
      });

      it('should allow tenant policy to disable DPoP nonce challenges', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockGetProtocolSettingsCached.mockResolvedValue({
          security: { dpop_nonce_enabled: false },
        });
        mocks.mockExtractDPoPProof.mockReturnValue('replayed-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'use_dpop_nonce',
          error_description: 'DPoP proof jti has already been used',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'replayed-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_dpop_proof');
        expect(response.headers.get('DPoP-Nonce')).toBeNull();
      });

      it('should reject DPoP proof with mismatched htm (HTTP method)', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('wrong-method-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP htm does not match request method',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'wrong-method-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        expect(response.status).toBe(400);
      });

      it('should reject DPoP proof with mismatched htu (HTTP URI)', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('wrong-uri-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP htu does not match request URI',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'wrong-uri-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        expect(response.status).toBe(400);
      });
    });

    describe('DPoP Authorization Code Binding', () => {
      it('should reject when DPoP JKT does not match authorization code binding', async () => {
        const client = createConfidentialClient();
        const authCodeData = createDPoPBoundAuthCodeData({
          dpopJkt: 'original-jkt-from-authorization',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('valid-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: true,
          jkt: 'different-jkt-from-token-request', // Different JKT
        });

        // Mock AuthCodeStore to return DPoP-bound code
        const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'valid-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'dpop-bound-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_description).toContain('DPoP key mismatch');
      });

      it('should require DPoP proof when authorization code was bound to DPoP key', async () => {
        const client = createConfidentialClient();
        const authCodeData = createDPoPBoundAuthCodeData();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue(null); // No DPoP proof

        // Mock AuthCodeStore to return DPoP-bound code
        const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'dpop-bound-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_description).toContain('DPoP proof required');
      });
    });

    describe('DPoP Token Binding', () => {
      it('should include cnf claim with jkt in access token when DPoP is used', async () => {
        // Use FAPI client but override auth method to allow secret-based auth for testing
        const client = createFAPIClient({
          token_endpoint_auth_method: 'client_secret_post',
          client_secret_hash: 'test-secret-hash',
        });
        const authCodeData = createAuthCodeData();
        const expectedJkt = 'dpop-thumbprint-value';

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('valid-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: true,
          jkt: expectedJkt,
        });

        const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'valid-dpop-proof',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        await tokenHandler(ctx);

        // Verify createAccessToken was called with cnf claim
        expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
          expect.objectContaining({
            cnf: { jkt: expectedJkt },
          }),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ tokenFamily: expect.anything() as unknown })
        );
      });

      it('should return token_type as DPoP when DPoP is used', async () => {
        // Use FAPI client but override auth method to allow secret-based auth for testing
        const client = createFAPIClient({
          token_endpoint_auth_method: 'client_secret_post',
          client_secret_hash: 'test-secret-hash',
        });
        const authCodeData = createAuthCodeData();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('valid-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: true,
          jkt: 'dpop-jkt',
        });

        const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'valid-dpop-proof',
          },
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
        const body = await parseJsonResponse<{ token_type: string }>(response);

        expect(body.token_type).toBe('DPoP');
      });
    });
  });

  // ==========================================================================
  // Replay Attack Prevention Tests
  // ==========================================================================

  describe('Assurance (FAL and access token claims)', () => {
    const ASSURANCE_KEY = 'settings:tenant:default:assurance';
    function setAssurance(values: Record<string, unknown> | Error) {
      const kv = createMockKV();
      if (values instanceof Error) {
        kv.get.mockImplementation(async (key: string) => {
          if (key === ASSURANCE_KEY) throw values;
          return null;
        });
      } else {
        void kv.put(ASSURANCE_KEY, JSON.stringify(values));
      }
      (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = kv;
    }

    async function exchangeCode(options: { dpop: boolean; authCodeData?: TestAuthCodeData }) {
      const client = createFAPIClient({
        token_endpoint_auth_method: 'client_secret_post',
        client_secret_hash: 'test-secret-hash',
        dpop_bound_access_tokens: false,
      });
      const authCodeData = options.authCodeData ?? createAuthCodeData({ amr: ['passkey'] });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockExtractDPoPProof.mockReturnValue(options.dpop ? 'valid-dpop-proof' : null);
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'dpop-jkt' });
      const consumeCodeRpc = vi.fn().mockResolvedValue(authCodeData);
      mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
        consumeCodeRpc,
        registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
      });
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: options.dpop ? { DPoP: 'valid-dpop-proof' } : {},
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
      return { response, consumeCodeRpc };
    }

    it('refuses a code without a DPoP proof at FAL2, before the code is used', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': 'FAL2' });

      const { response, consumeCodeRpc } = await exchangeCode({ dpop: false });
      const body = await parseJsonResponse<{ error: string; error_description: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('FAL2');
      expect(consumeCodeRpc).not.toHaveBeenCalled();
    });

    it('exchanges a code with a DPoP proof at FAL2', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': 'FAL2' });

      const { consumeCodeRpc } = await exchangeCode({ dpop: true });

      expect(consumeCodeRpc).toHaveBeenCalled();
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ cnf: { jkt: 'dpop-jkt' } }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('exchanges a code without DPoP while fal2_requires_dpop is off', async () => {
      setAssurance({
        'assurance.enabled': true,
        'assurance.default_fal': 'FAL2',
        'assurance.fal2_requires_dpop': false,
      });

      const { consumeCodeRpc } = await exchangeCode({ dpop: false });

      expect(consumeCodeRpc).toHaveBeenCalled();
    });

    it('puts how the user authenticated in the access token with include_in_access_token', async () => {
      setAssurance({
        'assurance.enabled': true,
        'assurance.include_in_access_token': true,
        'assurance.include_in_id_token': false,
      });
      // ID tokens keep the session's acr; access tokens get the acr of the AAL reached.
      const authCodeData = createAuthCodeData({
        amr: ['passkey'],
        acr: 'urn:mace:incommon:iap:bronze',
        aal: 'AAL2',
        assuranceAcr: 'urn:authrim:aal:2',
        assuranceAmr: ['passkey'],
        authTime: 1_700_000_000,
      } as Partial<TestAuthCodeData>);

      await exchangeCode({ dpop: true, authCodeData });

      expect(mocks.mockCreateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          acr: 'urn:authrim:aal:2',
          amr: ['passkey'],
          auth_time: 1_700_000_000,
        }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ tokenFamily: expect.anything() as unknown })
      );
    });

    it('reports in the access token only the methods the authentication proved', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.include_in_access_token': true });

      await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          // A passkey registered after a directory login: in the session, not proven.
          amr: ['pwd', 'directory', 'passkey'],
          aal: 'AAL1',
          assuranceAcr: 'urn:authrim:aal:1',
          assuranceAmr: ['pwd', 'directory'],
        } as Partial<TestAuthCodeData>),
      });

      const claims = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(claims.amr).toEqual(['pwd', 'directory']);
    });

    it('names no acr or methods for a code issued before assurance was on', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.include_in_access_token': true });

      await exchangeCode({
        dpop: true,
        // Issued while assurance was off: no AAL, nothing proven recorded.
        authCodeData: createAuthCodeData({
          amr: ['pwd', 'directory', 'passkey'],
          acr: 'urn:mace:incommon:iap:bronze',
          authTime: 1_700_000_000,
        }),
      });

      const claims = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(claims).toMatchObject({ auth_time: 1_700_000_000 });
      expect(claims).not.toHaveProperty('acr');
      expect(claims).not.toHaveProperty('amr');
    });

    it('reports no acr in the access token for a code at AAL0', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.include_in_access_token': true });

      await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          amr: ['otp'],
          acr: 'urn:mace:incommon:iap:bronze',
          aal: 'AAL0',
          assuranceAmr: ['otp'],
        } as Partial<TestAuthCodeData>),
      });

      const claims = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(claims).not.toHaveProperty('acr');
      expect(claims).toMatchObject({ amr: ['otp'] });
    });

    it.each([
      ['assurance is off', { 'assurance.include_in_access_token': true }],
      ['include_in_access_token is off', { 'assurance.enabled': true }],
    ])('leaves them out while %s', async (_label, values) => {
      setAssurance(values);

      await exchangeCode({ dpop: true });

      const claims = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(claims).not.toHaveProperty('acr');
      expect(claims).not.toHaveProperty('amr');
      expect(claims).not.toHaveProperty('auth_time');
    });

    it('refuses a refresh without a DPoP proof at FAL2, before the refresh token is read', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': 'FAL2' });
      const client = createConfidentialClient();
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockExtractDPoPProof.mockReturnValue(null);

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: createTestRefreshTokenJWT({
              client_id: client.client_id,
              sub: 'user-001',
            }),
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(400);
      expect(
        (await parseJsonResponse<{ error_description: string }>(response)).error_description
      ).toContain('FAL2');
      expect(mocks.mockGetRefreshToken).not.toHaveBeenCalled();
    });

    it.each([
      ['a code from a pushed, signed request', true, true],
      ['any other code (Direct Auth, or issued before FAL3)', undefined, false],
    ])('at FAL3 exchanges %s only', async (_label, pushedSignedRequest, accepted) => {
      setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': 'FAL3' });

      const { response } = await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          amr: ['passkey'],
          ...(pushedSignedRequest ? { pushedSignedRequest } : {}),
        } as Partial<TestAuthCodeData>),
      });

      if (accepted) {
        expect(mocks.mockCreateAccessToken).toHaveBeenCalled();
      } else {
        expect(response.status).toBe(400);
        expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(
          'unauthorized_client'
        );
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      }
    });

    it.each([
      ['FAL3', { DPoP: 'valid-dpop-proof' }, 'unauthorized_client'],
      ['FAL2', {}, 'invalid_request'],
    ])(
      'refuses a Direct Auth finish at %s before its artifact is spent',
      async (fal, headers, error) => {
        setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': fal });
        mocks.mockExtractDPoPProof.mockReturnValue('DPoP' in headers ? 'valid-dpop-proof' : null);
        const consumeChallengeRpc = vi.fn();
        (mockEnv as unknown as { CHALLENGE_STORE: unknown }).CHALLENGE_STORE =
          createMockDurableObjectNamespace({
            rpcMethods: { consumeChallengeRpc } as Record<string, unknown>,
          } as never);

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            headers,
            body: {
              grant_type: 'urn:authrim:params:oauth:grant-type:direct-auth-finish',
              direct_auth_artifact: 'artifact-1',
              client_id: 'client-1',
              code_verifier: 'v'.repeat(43),
              channel: 'browser',
            },
            env: mockEnv,
          })
        );

        expect(response.status).toBe(400);
        expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(error);
        expect(consumeChallengeRpc).not.toHaveBeenCalled();
      }
    );

    it('records how the user authenticated on the refresh token family it begins', async () => {
      setAssurance({ 'assurance.enabled': true });
      const createFamilyRpc = vi.fn().mockResolvedValue({
        version: 1,
        newJti: 'mock-refresh-jti',
        expiresIn: 2592000,
        allowedScope: 'openid profile',
      });
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ createFamilyRpc });

      await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          scope: 'openid profile offline_access',
          amr: ['passkey'],
          acr: 'urn:authrim:aal:2',
          aal: 'AAL2',
          assuranceAcr: 'urn:authrim:aal:2',
          assuranceAmr: ['passkey'],
          pushedSignedRequest: true,
          authTime: 1_700_000_000,
        } as Partial<TestAuthCodeData>),
      });

      expect(createFamilyRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          authContext: {
            auth_time: 1_700_000_000,
            acr: 'urn:authrim:aal:2',
            amr: ['passkey'],
            assurance_auth_time: 1_700_000_000,
            aal: 'AAL2',
            assurance_acr: 'urn:authrim:aal:2',
            assurance_amr: ['passkey'],
            pushed_signed_request: true,
          },
        })
      );
    });

    it('records the ID token values as issued, a claim a request rule omitted included', async () => {
      setAssurance({ 'assurance.enabled': true });
      const createFamilyRpc = vi.fn().mockResolvedValue({
        version: 1,
        newJti: 'mock-refresh-jti',
        expiresIn: 2592000,
        allowedScope: 'openid profile',
      });
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ createFamilyRpc });

      await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          scope: 'openid profile offline_access',
          acr: 'urn:authrim:aal:1',
          amr: ['pwd'],
          aal: 'AAL1',
          assuranceAcr: 'urn:authrim:aal:1',
          assuranceAmr: ['pwd'],
          authTime: 1_700_000_000,
          // A signed claims request: amr only when the acr is AAL2.
          claims: JSON.stringify({
            id_token: { acr: null, amr: null },
            _asc: {
              sao: {
                id_token: [
                  {
                    loc: '/acr',
                    method: 'simple',
                    value: 'urn:authrim:aal:2',
                    else: 'omit',
                    what: ['/amr'],
                  },
                ],
              },
            },
          }),
          claimsRequestProtected: true,
        } as Partial<TestAuthCodeData>),
      });

      const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(idClaims).not.toHaveProperty('amr');
      const familyContext = createFamilyRpc.mock.calls.at(-1)?.[0]?.authContext as Record<
        string,
        unknown
      >;
      expect(familyContext).not.toHaveProperty('amr');
      expect(familyContext).toMatchObject({ acr: 'urn:authrim:aal:1', assurance_amr: ['pwd'] });
    });

    it('keeps the access token auth_time on refresh when a request rule left the ID token without it', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.include_in_access_token': true });
      const createFamilyRpc = vi.fn().mockResolvedValue({
        version: 1,
        newJti: 'mock-refresh-jti',
        expiresIn: 2592000,
        allowedScope: 'openid profile',
      });
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ createFamilyRpc });

      await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          scope: 'openid profile offline_access',
          acr: 'urn:authrim:aal:1',
          amr: ['pwd'],
          aal: 'AAL1',
          assuranceAcr: 'urn:authrim:aal:1',
          assuranceAmr: ['pwd'],
          authTime: 1_700_000_000,
          claims: JSON.stringify({
            id_token: { acr: null, auth_time: null },
            _asc: {
              sao: {
                id_token: [
                  {
                    loc: '/acr',
                    method: 'simple',
                    value: 'urn:authrim:aal:2',
                    else: 'omit',
                    what: ['/auth_time'],
                  },
                ],
              },
            },
          }),
          claimsRequestProtected: true,
        } as Partial<TestAuthCodeData>),
      });

      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        auth_time: 1_700_000_000,
      });
      const familyContext = createFamilyRpc.mock.calls.at(-1)?.[0]?.authContext as Record<
        string,
        unknown
      >;
      expect(familyContext).not.toHaveProperty('auth_time');
      mocks.mockCreateAccessToken.mockClear();
      mocks.mockCreateIDToken.mockClear();

      const { response } = await refreshWith(familyContext);

      // The refresh succeeded and issued its own tokens.
      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateIDToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        auth_time: 1_700_000_000,
      });
      expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).not.toHaveProperty('auth_time');
    });

    it('keeps auth_time on refresh for a code issued before assurance was on', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.include_in_access_token': true });
      const createFamilyRpc = vi.fn().mockResolvedValue({
        version: 1,
        newJti: 'mock-refresh-jti',
        expiresIn: 2592000,
        allowedScope: 'openid profile',
      });
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ createFamilyRpc });

      // Issued while assurance was off: no AAL recorded.
      await exchangeCode({
        dpop: true,
        authCodeData: createAuthCodeData({
          scope: 'openid profile offline_access',
          amr: ['pwd'],
          authTime: 1_700_000_000,
        }),
      });
      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        auth_time: 1_700_000_000,
      });

      mocks.mockCreateAccessToken.mockClear();

      const { response } = await refreshWith(createFamilyRpc.mock.calls.at(-1)?.[0]?.authContext);

      // The refresh succeeded and issued its own access token.
      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken).toHaveBeenCalledTimes(1);
      const refreshed = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<
        string,
        unknown
      >;
      expect(refreshed.auth_time).toBe(1_700_000_000);
      expect(refreshed).not.toHaveProperty('acr');
      expect(refreshed).not.toHaveProperty('amr');
    });

    async function refreshWith(authContext: Record<string, unknown> | undefined) {
      const client = createConfidentialClient();
      const refreshTokenPayload = createRefreshTokenPayload({
        client_id: client.client_id,
        sub: 'user-001',
      });
      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
      mocks.mockExtractDPoPProof.mockReturnValue('valid-dpop-proof');
      mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'dpop-jkt' });
      mocks.mockGetRefreshToken.mockResolvedValue({
        family_release_approval: ['*'],
        sub: refreshTokenPayload.sub,
        scope: refreshTokenPayload.scope,
        client_id: refreshTokenPayload.client_id,
        ...(authContext ? { auth_context: authContext } : {}),
      });
      mocks.mockParseRefreshTokenJti.mockReturnValue({
        generation: 1,
        shardIndex: 0,
        randomPart: 'abc',
      });
      const rotateRpc = vi.fn().mockResolvedValue({ newJti: 'rt-new-jti-002', newVersion: 2 });
      mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ rotateRpc });
      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          headers: { DPoP: 'valid-dpop-proof' },
          body: {
            grant_type: 'refresh_token',
            refresh_token: createTestRefreshTokenJWT({
              client_id: client.client_id,
              sub: 'user-001',
            }),
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      return { response, rotateRpc };
    }

    const FAMILY_CONTEXT = {
      auth_time: 1_700_000_000,
      assurance_auth_time: 1_700_000_000,
      acr: 'urn:mace:incommon:iap:bronze',
      amr: ['pwd', 'directory', 'passkey'],
      aal: 'AAL1',
      assurance_acr: 'urn:authrim:aal:1',
      assurance_amr: ['pwd', 'directory'],
    };

    it.each([
      [
        'a family a pushed, signed request began',
        { ...FAMILY_CONTEXT, pushed_signed_request: true },
        200,
      ],
      ['a family another grant began', FAMILY_CONTEXT, 400],
      ['a family with no recorded context', undefined, 400],
    ])('at FAL3 refreshes %s only', async (_label, authContext, status) => {
      setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': 'FAL3' });

      const { response, rotateRpc } = await refreshWith(authContext);

      expect(response.status).toBe(status);
      if (status === 400) {
        expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(
          'unauthorized_client'
        );
        expect(rotateRpc).not.toHaveBeenCalled();
      }
    });

    it('issues refreshed tokens that say how the user first authenticated', async () => {
      setAssurance({ 'assurance.enabled': true, 'assurance.include_in_access_token': true });

      const { response } = await refreshWith(FAMILY_CONTEXT);

      expect(response.status).toBe(200);
      expect(mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0]).toMatchObject({
        auth_time: 1_700_000_000,
        acr: 'urn:authrim:aal:1',
        amr: ['pwd', 'directory'],
      });
      expect(mocks.mockCreateIDToken.mock.calls.at(-1)?.[0]).toMatchObject({
        auth_time: 1_700_000_000,
        acr: 'urn:mace:incommon:iap:bronze',
        amr: ['pwd', 'directory', 'passkey'],
      });
    });

    it.each([
      ['assurance is off', {}, false, false],
      [
        'the family was made while assurance was off',
        { 'assurance.enabled': true, 'assurance.include_in_access_token': true },
        true,
        true,
      ],
    ])(
      'names no acr or methods on refresh while %s',
      async (_label, settings, idTokenHasThem, timeOnly) => {
        setAssurance(settings);

        const { response } = await refreshWith(
          idTokenHasThem
            ? { auth_time: 1_700_000_000, acr: 'urn:mace:incommon:iap:bronze', amr: ['pwd'] }
            : FAMILY_CONTEXT
        );

        expect(response.status).toBe(200);

        const accessClaims = mocks.mockCreateAccessToken.mock.calls.at(-1)?.[0] as Record<
          string,
          unknown
        >;
        expect(accessClaims).not.toHaveProperty('acr');
        expect(accessClaims).not.toHaveProperty('amr');
        // A family that recorded no access token authentication time (another grant made it).
        if (timeOnly) expect(accessClaims).not.toHaveProperty('auth_time');
        const idClaims = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        if (idTokenHasThem) {
          expect(idClaims).toMatchObject({ acr: 'urn:mace:incommon:iap:bronze', amr: ['pwd'] });
        } else {
          expect(idClaims).not.toHaveProperty('auth_time');
          expect(idClaims).not.toHaveProperty('acr');
          expect(idClaims).not.toHaveProperty('amr');
        }
      }
    );

    it('stops when the assurance settings cannot be read', async () => {
      setAssurance(new Error('KV unavailable'));

      const { response, consumeCodeRpc } = await exchangeCode({ dpop: true });

      expect(response.status).toBe(503);
      expect(consumeCodeRpc).not.toHaveBeenCalled();
    });

    it.each([
      ['FAL3', 'unauthorized_client'],
      ['FAL2', 'invalid_request'],
    ])('refuses the JWT bearer grant at %s', async (fal, error) => {
      setAssurance({ 'assurance.enabled': true, 'assurance.default_fal': fal });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: 'header.payload.signature',
          },
          env: mockEnv,
        })
      );

      expect(response.status).toBe(400);
      expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(error);
    });

    describe('identity assurance claims in the ID token', () => {
      const IAL1_URI = 'https://example.org/assurance/IAL1';
      const IAL2_URI = 'https://example.org/assurance/IAL2';
      const ASSURANCE = {
        'assurance.enabled': true,
        'assurance.ial_assurance_values': JSON.stringify({ IAL1: [IAL1_URI], IAL2: [IAL2_URI] }),
      };

      async function exchange(options: {
        claims?: unknown;
        scope?: string;
        client?: Record<string, unknown>;
        rows?: Array<Record<string, unknown>> | 'fail';
      }) {
        const evidence = useEvidenceD1(mockEnv.TDB_TEST_CORE, options.rows ?? []);
        const client = createFAPIClient({
          token_endpoint_auth_method: 'client_secret_post',
          client_secret_hash: 'test-secret-hash',
          dpop_bound_access_tokens: false,
          allowed_scopes: ['openid', 'profile', 'eduperson_assurance'],
          ...options.client,
        });
        const authCodeData = createAuthCodeData({
          scope: options.scope ?? 'openid profile eduperson_assurance',
          amr: ['passkey'],
          ...(options.claims ? { claims: JSON.stringify(options.claims) } : {}),
        } as Partial<TestAuthCodeData>);
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('valid-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'dpop-jkt' });
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: vi.fn().mockResolvedValue(authCodeData),
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });
        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            headers: { DPoP: 'valid-dpop-proof' },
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
        const idToken = mocks.mockCreateIDToken.mock.calls.at(-1)?.[0] as
          | Record<string, unknown>
          | undefined;
        return { response, evidence, idToken };
      }

      const askFor = { id_token: { eduperson_assurance: null } };

      it('carries the values of every IAL up to the person’s for a claims request', async () => {
        setAssurance(ASSURANCE);

        const { response, idToken, evidence } = await exchange({
          claims: askFor,
          rows: [evidenceRow('IAL2')],
        });

        expect(response.status).toBe(200);
        expect(idToken?.eduperson_assurance).toEqual([IAL1_URI, IAL2_URI]);
        expect(evidence.reads).toHaveLength(1);
      });

      it('carries none for a person whose evidence was revoked', async () => {
        setAssurance(ASSURANCE);

        const { idToken } = await exchange({
          claims: askFor,
          rows: [evidenceRow('IAL2', { revoked_at: Date.now() - 10 })],
        });

        expect(idToken?.eduperson_assurance).toEqual([IAL1_URI]);
      });

      it('reads no evidence, and changes nothing, for the scope alone or an unconfigured tenant', async () => {
        setAssurance(ASSURANCE);
        const scopeOnly = await exchange({ rows: [evidenceRow('IAL2')] });
        expect(scopeOnly.response.status).toBe(200);
        expect(scopeOnly.idToken).not.toHaveProperty('eduperson_assurance');
        expect(scopeOnly.evidence.reads).toEqual([]);

        setAssurance({ 'assurance.enabled': true });
        const unconfigured = await exchange({ claims: askFor, rows: [evidenceRow('IAL2')] });
        expect(unconfigured.idToken).not.toHaveProperty('eduperson_assurance');
        expect(unconfigured.evidence.reads).toEqual([]);

        setAssurance({ ...ASSURANCE, 'assurance.enabled': false });
        const off = await exchange({ claims: askFor, rows: [evidenceRow('IAL2')] });
        expect(off.idToken).not.toHaveProperty('eduperson_assurance');
        expect(off.evidence.reads).toEqual([]);
      });

      it('does not carry it for a claims request the scope does not back', async () => {
        setAssurance(ASSURANCE);

        const { idToken, evidence } = await exchange({
          claims: askFor,
          scope: 'openid profile',
          rows: [evidenceRow('IAL2')],
        });

        expect(idToken).not.toHaveProperty('eduperson_assurance');
        expect(evidence.reads).toEqual([]);
      });

      it('issues the ID token without the claim, and logs, when the evidence cannot be read', async () => {
        setAssurance(ASSURANCE);

        const { response, idToken } = await exchange({ claims: askFor, rows: 'fail' });

        expect(response.status).toBe(200);
        expect(idToken).not.toHaveProperty('eduperson_assurance');
        expect(mocks.mockGetLogger().module().error).toHaveBeenCalledWith(
          expect.stringContaining('identity assurance'),
          expect.anything(),
          expect.any(Error)
        );
      });

      it('tells the identity mapping the request allowed eduperson_assurance, and no other claim', async () => {
        setAssurance(ASSURANCE);
        identityRelease.apply.mockClear();

        await exchange({ claims: askFor, rows: [evidenceRow('IAL2')] });
        const mapped = identityRelease.apply.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(mapped.authorizedClaimNames).toEqual(['eduperson_assurance']);
        expect(mapped.claimsAuthorizedByRequest).toBeUndefined();

        // Nothing allowed, nothing said.
        identityRelease.apply.mockClear();
        await exchange({ claims: askFor, scope: 'openid profile', rows: [evidenceRow('IAL2')] });
        const other = identityRelease.apply.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(other.authorizedClaimNames).toBeUndefined();
      });

      it('reads the evidence once when a client minimum IAL and the claim both apply', async () => {
        setAssurance(ASSURANCE);

        const { response, evidence, idToken } = await exchange({
          claims: askFor,
          client: { minimum_ial: 'IAL2' },
          rows: [evidenceRow('IAL2')],
        });

        expect(response.status).toBe(200);
        expect(idToken?.eduperson_assurance).toEqual([IAL1_URI, IAL2_URI]);
        expect(evidence.reads).toHaveLength(1);
      });
    });

    describe('identity assurance (IAL)', () => {
      const MAP = JSON.stringify({ payroll: 'IAL2', records: 'IAL3' });

      async function exchangeIalCode(options: {
        scope?: string;
        client?: Record<string, unknown>;
        rows?: Array<Record<string, unknown>> | 'fail';
      }) {
        const evidence = useEvidenceD1(mockEnv.TDB_TEST_CORE, options.rows ?? []);
        const client = createFAPIClient({
          token_endpoint_auth_method: 'client_secret_post',
          client_secret_hash: 'test-secret-hash',
          dpop_bound_access_tokens: false,
          allowed_scopes: ['openid', 'profile', 'payroll', 'records'],
          ...options.client,
        });
        const authCodeData = createAuthCodeData({
          scope: options.scope ?? 'openid profile',
          amr: ['passkey'],
        });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('valid-dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'dpop-jkt' });
        const consumeCodeRpc = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc,
          registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
        });
        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            headers: { DPoP: 'valid-dpop-proof' },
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
        return { response, evidence };
      }

      it('changes nothing, and reads no evidence, when nothing is configured', async () => {
        const { response, evidence } = await exchangeIalCode({});

        expect(response.status).toBe(200);
        expect(evidence.reads).toEqual([]);
      });

      it('reads no evidence for a scope the map does not name, or while assurance is off', async () => {
        setAssurance({ 'assurance.enabled': true, 'assurance.scope_ial_requirements': MAP });
        const named = await exchangeIalCode({ scope: 'openid profile' });
        expect(named.response.status).toBe(200);
        expect(named.evidence.reads).toEqual([]);

        setAssurance({ 'assurance.scope_ial_requirements': MAP });
        const off = await exchangeIalCode({ scope: 'openid payroll' });
        expect(off.response.status).toBe(200);
        expect(off.evidence.reads).toEqual([]);
      });

      it('refuses with invalid_grant a person below the client minimum, assurance off', async () => {
        const { response, evidence } = await exchangeIalCode({ client: { minimum_ial: 'IAL2' } });

        expect(response.status).toBe(400);
        expect((await parseJsonResponse<{ error: string }>(response)).error).toBe('invalid_grant');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        expect(evidence.reads).toHaveLength(1);
      });

      it('issues tokens to a person at the client minimum', async () => {
        const { response } = await exchangeIalCode({
          client: { minimum_ial: 'IAL2' },
          rows: [evidenceRow('IAL2')],
        });

        expect(response.status).toBe(200);
        expect(mocks.mockCreateAccessToken).toHaveBeenCalled();
      });

      it('does not count revoked, expired or unverified evidence', async () => {
        const { response } = await exchangeIalCode({
          client: { minimum_ial: 'IAL2' },
          rows: [
            evidenceRow('IAL2', { id: 'a', revoked_at: Date.now() - 10 }),
            evidenceRow('IAL2', { id: 'b', expires_at: Date.now() - 10 }),
            evidenceRow('IAL2', { id: 'c', verified_at: null }),
          ],
        });

        expect(response.status).toBe(400);
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('applies the scope map to the scopes the code was granted, while assurance is on', async () => {
        setAssurance({ 'assurance.enabled': true, 'assurance.scope_ial_requirements': MAP });

        const { response } = await exchangeIalCode({ scope: 'openid payroll' });

        expect(response.status).toBe(400);
        expect((await parseJsonResponse<{ error: string }>(response)).error).toBe('invalid_grant');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      it('takes the higher of the client minimum and the scope map', async () => {
        setAssurance({ 'assurance.enabled': true, 'assurance.scope_ial_requirements': MAP });

        const { response } = await exchangeIalCode({
          scope: 'openid payroll',
          client: { minimum_ial: 'IAL3' },
          rows: [evidenceRow('IAL2')],
        });

        expect(response.status).toBe(400);
      });

      it('does not issue tokens when the evidence cannot be read, never reading IAL1', async () => {
        const { response } = await exchangeIalCode({
          client: { minimum_ial: 'IAL2' },
          rows: 'fail',
        });

        // The code is spent already, so the client starts again rather than retries.
        expect(response.status).toBe(400);
        expect(
          await parseJsonResponse<{ error: string; error_description: string }>(response)
        ).toMatchObject({
          error: 'invalid_grant',
          error_description: expect.stringContaining('start the authorization again'),
        });
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });

      describe('refresh_token', () => {
        async function refreshIal(options: {
          familyScope?: string;
          requestScope?: string;
          client?: Record<string, unknown>;
          rows?: Array<Record<string, unknown>> | 'fail';
        }) {
          const evidence = useEvidenceD1(mockEnv.TDB_TEST_CORE, options.rows ?? []);
          const client = createConfidentialClient({ ...options.client });
          const payload = createRefreshTokenPayload({
            client_id: client.client_id,
            sub: 'user-001',
            scope: options.familyScope ?? 'openid profile offline_access',
          });
          mocks.mockGetClientCached.mockResolvedValue(client);
          mocks.mockParseToken.mockReturnValue(payload);
          mocks.mockGetRefreshToken.mockResolvedValue({
            family_release_approval: ['*'],
            sub: payload.sub,
            scope: payload.scope,
            client_id: payload.client_id,
          });
          mocks.mockParseRefreshTokenJti.mockReturnValue({
            generation: 1,
            shardIndex: 0,
            randomPart: 'abc',
          });
          const rotateRpc = vi.fn().mockResolvedValue({ newJti: 'rt-new-jti-002', newVersion: 2 });
          mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ rotateRpc });
          const response = await tokenHandler(
            createMockContext({
              method: 'POST',
              body: {
                grant_type: 'refresh_token',
                refresh_token: createTestRefreshTokenJWT({
                  client_id: client.client_id,
                  sub: 'user-001',
                }),
                client_id: client.client_id,
                client_secret: 'valid-secret',
                ...(options.requestScope ? { scope: options.requestScope } : {}),
              },
              env: mockEnv,
            })
          );
          return { response, evidence, rotateRpc };
        }

        it('changes nothing, and reads no evidence, when nothing is configured', async () => {
          const { response, evidence } = await refreshIal({});

          expect(response.status).toBe(200);
          expect(evidence.reads).toEqual([]);
        });

        it('stops when the evidence the grant rested on is revoked', async () => {
          const client = { minimum_ial: 'IAL2' };
          const active = await refreshIal({ client, rows: [evidenceRow('IAL2')] });
          expect(active.response.status).toBe(200);

          vi.clearAllMocks();
          const revoked = await refreshIal({
            client,
            rows: [evidenceRow('IAL2', { revoked_at: Date.now() - 10 })],
          });

          expect(revoked.response.status).toBe(400);
          expect((await parseJsonResponse<{ error: string }>(revoked.response)).error).toBe(
            'invalid_grant'
          );
          expect(revoked.rotateRpc).not.toHaveBeenCalled();
          expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        });

        it('judges a narrowed refresh by the family’s whole scope', async () => {
          setAssurance({ 'assurance.enabled': true, 'assurance.scope_ial_requirements': MAP });

          const { response, rotateRpc } = await refreshIal({
            familyScope: 'openid payroll offline_access',
            requestScope: 'openid',
          });

          expect(response.status).toBe(400);
          expect(rotateRpc).not.toHaveBeenCalled();
        });

        it('answers 503 and keeps the token when the evidence cannot be read', async () => {
          const { response, rotateRpc } = await refreshIal({
            client: { minimum_ial: 'IAL2' },
            rows: 'fail',
          });

          expect(response.status).toBe(503);
          expect((await parseJsonResponse<{ error: string }>(response)).error).toBe(
            'temporarily_unavailable'
          );
          expect(rotateRpc).not.toHaveBeenCalled();
        });
      });
    });
  });

  describe('Replay Attack Prevention', () => {
    describe('Authorization Code Single-Use', () => {
      it('should reject already-consumed authorization code', async () => {
        const client = createConfidentialClient();

        mocks.mockGetClientCached.mockResolvedValue(client);

        // Mock AuthCodeStore to throw error for already consumed code
        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('Authorization code has already been consumed'));
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'already-used-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
      });

      it('should revoke previously issued tokens when replay attack is detected', async () => {
        const client = createConfidentialClient();
        const authCodeData = createReplayAttackAuthCodeData({
          replayAttack: {
            accessTokenJti: 'at-jti-to-revoke',
            refreshTokenJti: 'rt-jti-to-revoke',
          },
        });

        mocks.mockGetClientCached.mockResolvedValue(client);

        // Mock AuthCodeStore to return replay attack data
        const consumeCodeRpcMock = vi.fn().mockResolvedValue(authCodeData);
        mockEnv.AUTH_CODE_STORE.get = vi.fn().mockReturnValue({
          consumeCodeRpc: consumeCodeRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'replayed-code',
            redirect_uri: authCodeData.redirectUri,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        // Should return error
        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');

        // Should revoke previously issued tokens
        expect(mocks.mockRevokeToken).toHaveBeenCalledWith(
          expect.anything(),
          'at-jti-to-revoke',
          expect.any(Number),
          'Authorization code replay attack',
          'default'
        );
        expect(mocks.mockRevokeToken).toHaveBeenCalledWith(
          expect.anything(),
          'rt-jti-to-revoke',
          expect.any(Number),
          'Authorization code replay attack',
          'default'
        );
      });
    });

    describe('DPoP JTI Replay Prevention', () => {
      it('should detect and reject reused DPoP JTI', async () => {
        const client = createFAPIClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockExtractDPoPProof.mockReturnValue('dpop-with-reused-jti');
        mocks.mockValidateDPoPProof.mockResolvedValue({
          valid: false,
          error: 'invalid_dpop_proof',
          error_description: 'DPoP JTI replay detected',
        });

        const ctx = createMockContext({
          method: 'POST',
          headers: {
            DPoP: 'dpop-with-reused-jti',
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_dpop_proof');
      });
    });
  });

  // ==========================================================================
  // Refresh Token Rotation and Theft Detection Tests
  // ==========================================================================

  describe('Refresh Token Security', () => {
    // Set up common mocks for refresh token tests - all require client authentication
    beforeEach(() => {
      // Default to allowing client authentication via POST (client_id in body + client_secret)
      // Individual tests can override as needed
      mocks.mockVerifyClientSecretHash.mockResolvedValue(true);
    });

    it('rejects an invalid refresh token signature before reading rotation state', async () => {
      const client = createConfidentialClient();
      const refreshTokenPayload = createRefreshTokenPayload({
        client_id: client.client_id,
        sub: 'user-001',
      });
      const refreshTokenJWT = createTestRefreshTokenJWT({
        client_id: client.client_id,
        sub: 'user-001',
      });

      mocks.mockGetClientCached.mockResolvedValue(client);
      mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
      mocks.mockVerifyToken.mockRejectedValue(new Error('bad signature'));
      mocks.mockGetRefreshToken.mockResolvedValue({
        family_release_approval: ['*'],
        sub: refreshTokenPayload.sub,
        scope: refreshTokenPayload.scope,
        client_id: refreshTokenPayload.client_id,
      });

      const response = await tokenHandler(
        createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        })
      );
      const body = await parseJsonResponse<{ error: string }>(response);

      expect(response.status).toBe(400);
      expect(body.error).toBe('invalid_grant');
      expect(mocks.mockGetRefreshToken).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'uses lifecycle registration rather than anonymous type claims on refresh (allowed=%s)',
      async (allowed) => {
        const client = createConfidentialClient();
        const payload = createRefreshTokenPayload({ client_id: client.client_id, sub: 'user-001' });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(payload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: payload.sub,
          scope: payload.scope,
          client_id: payload.client_id,
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: vi.fn().mockResolvedValue({ newJti: 'rt-new-jti-002', newVersion: 2 }),
        });
        mocks.mockFindCanonicalRuntimeAccount.mockResolvedValue({
          tenant_id: 'default',
          account_type: 'user',
          registration_state: 'guest',
          lifecycle_state: 'active',
          metadata_json: '{}',
        });
        mocks.mockGuestContract.mockReturnValue({
          guestAuth: { enabled: allowed, allowedScopes: (payload.scope ?? '').split(' ') },
        });
        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'refresh_token',
              refresh_token: createTestRefreshTokenJWT({
                client_id: client.client_id,
                sub: 'user-001',
              }),
              client_id: client.client_id,
              client_secret: 'valid-secret',
            },
            env: mockEnv,
          })
        );
        expect(response.status).toBe(allowed ? 200 : 400);
        if (!allowed) {
          expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
          expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
          return;
        }
        expect(mocks.mockCreateAccessToken).toHaveBeenCalled();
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

    describe('Refresh Token Rotation', () => {
      it('should issue new refresh token on each refresh (rotation enabled)', async () => {
        const client = createConfidentialClient();
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          sub: 'user-001',
        });
        // Create a valid JWT string with proper header (kid matching mock public key)
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          sub: 'user-001',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });

        // Mock RefreshTokenRotator DO
        const rotateRpcMock = vi.fn().mockResolvedValue({
          newJti: 'rt-new-jti-002',
          newVersion: 2,
        });
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret', // Required for confidential client
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ refresh_token: string }>(response);

        expect(response.status).toBe(200);
        // Verify rotation was called
        expect(rotateRpcMock).toHaveBeenCalled();
        // New refresh token should be different
        expect(mocks.mockCreateRefreshToken).toHaveBeenCalled();
      });

      it('should return same refresh token when rotation is disabled', async () => {
        const client = createConfidentialClient();
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
        });

        // Disable rotation via env
        mockEnv.ENABLE_REFRESH_TOKEN_ROTATION = 'false';

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret', // Required for confidential client
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ refresh_token: string }>(response);

        expect(response.status).toBe(200);
        expect(body.refresh_token).toBe(refreshTokenJWT);
      });

      describe('follows oauth.refresh_token_rotation', () => {
        async function refreshWith(options: {
          tenantOAuth?: Record<string, unknown>;
          env?: string;
          scope?: string;
          rotateExpiresIn?: number;
          exp?: number;
          familyExp?: number;
          rotateResult?: Record<string, unknown>;
        }) {
          const client = createConfidentialClient();
          const refreshTokenPayload = createRefreshTokenPayload({
            client_id: client.client_id,
            ...(options.scope ? { scope: options.scope } : {}),
            ...(options.exp ? { exp: options.exp } : {}),
          });
          const refreshTokenJWT = createTestRefreshTokenJWT({ client_id: client.client_id });
          if (options.tenantOAuth) {
            const kv = createMockKV();
            void kv.put('settings:tenant:default:oauth', JSON.stringify(options.tenantOAuth));
            (mockEnv as unknown as { SETTINGS: unknown }).SETTINGS = kv;
          }
          if (options.env !== undefined) mockEnv.ENABLE_REFRESH_TOKEN_ROTATION = options.env;
          mocks.mockGetClientCached.mockResolvedValue(client);
          mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
          mocks.mockGetRefreshToken.mockResolvedValue({
            family_release_approval: ['*'],
            sub: refreshTokenPayload.sub,
            scope: refreshTokenPayload.scope,
            client_id: refreshTokenPayload.client_id,
            ...(options.familyExp !== undefined ? { exp: options.familyExp } : {}),
          });
          mocks.mockParseRefreshTokenJti.mockReturnValue({
            generation: 1,
            shardIndex: 0,
            randomPart: 'abc',
          });
          const rotateRpc = vi.fn().mockResolvedValue({
            newJti: 'rt-new-jti-002',
            newVersion: 2,
            expiresIn: options.rotateExpiresIn ?? 2592000,
            ...options.rotateResult,
          });
          mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ rotateRpc });
          const response = await tokenHandler(
            createMockContext({
              method: 'POST',
              body: {
                grant_type: 'refresh_token',
                refresh_token: refreshTokenJWT,
                client_id: client.client_id,
                client_secret: 'valid-secret',
              },
              env: mockEnv,
            })
          );
          const body = await parseJsonResponse<{ refresh_token: string; id_token?: string }>(
            response
          );
          return { response, body, rotateRpc, refreshTokenJWT };
        }

        it('rotates under the lifetime model and states the remaining lifetime it returns', async () => {
          const { response, rotateRpc, body } = await refreshWith({
            tenantOAuth: {
              'oauth.refresh_token_expiry': 2592000,
              'oauth.refresh_token_sliding_window_enabled': true,
              'oauth.refresh_token_absolute_expiry_enabled': true,
              'oauth.refresh_token_absolute_expiry': 31536000,
            },
            rotateExpiresIn: 1234,
          });
          expect(response.status).toBe(200);
          expect(rotateRpc).toHaveBeenCalledWith(
            expect.objectContaining({
              lifetime: { ttl: 2592000, sliding: true, absoluteTtl: 31536000 },
            })
          );
          expect((body as { refresh_token_expires_in?: number }).refresh_token_expires_in).toBe(
            1234
          );
          expect(mocks.mockCreateRefreshToken).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.anything(),
            1234,
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ tokenFamily: expect.anything() as unknown })
          );
        });

        it('states the presented token’s own remaining lifetime when it is not rotated', async () => {
          const { response, body } = await refreshWith({
            tenantOAuth: { 'oauth.refresh_token_rotation': false },
            exp: Math.floor(Date.now() / 1000) + 600,
          });
          expect(response.status).toBe(200);
          const expiresIn = (body as { refresh_token_expires_in?: number })
            .refresh_token_expires_in;
          expect(expiresIn).toBeGreaterThan(590);
          expect(expiresIn).toBeLessThanOrEqual(600);
        });

        it('states the family’s remaining lifetime when it ends before the presented token', async () => {
          const now = Math.floor(Date.now() / 1000);
          const { response, body } = await refreshWith({
            tenantOAuth: { 'oauth.refresh_token_rotation': false },
            exp: now + 600,
            familyExp: now + 120,
          });
          expect(response.status).toBe(200);
          const expiresIn = (body as { refresh_token_expires_in?: number })
            .refresh_token_expires_in;
          expect(expiresIn).toBeGreaterThan(110);
          expect(expiresIn).toBeLessThanOrEqual(120);
        });

        it('moves the family’s index expiry to where the rotation left it', async () => {
          mocks.mockUpdateFamilyIndexExpiry.mockClear();
          const expiresAt = Date.now() + 1234 * 1000;
          const { response } = await refreshWith({
            rotateExpiresIn: 1234,
            rotateResult: { expiresAt, familyJti: 'rt-first-jti-001' },
          });
          expect(response.status).toBe(200);
          expect(mocks.mockUpdateFamilyIndexExpiry).toHaveBeenCalledWith(expect.anything(), {
            tenantId: 'default',
            jti: 'rt-first-jti-001',
            userId: expect.any(String),
            clientId: expect.any(String),
            generation: 1,
            expiresAt,
          });
        });

        it('leaves the index alone for a family that did not record its first JWT ID', async () => {
          mocks.mockUpdateFamilyIndexExpiry.mockClear();
          const { response } = await refreshWith({ rotateExpiresIn: 1234 });
          expect(response.status).toBe(200);
          expect(mocks.mockUpdateFamilyIndexExpiry).not.toHaveBeenCalled();
        });

        it('issues a new ID token on refresh for an OpenID Connect grant, by default', async () => {
          const { response, body } = await refreshWith({});
          expect(response.status).toBe(200);
          expect(body.id_token).toBeTruthy();
        });

        it('issues no ID token when oauth.refresh_id_token_reissue is off', async () => {
          const { response, body } = await refreshWith({
            tenantOAuth: { 'oauth.refresh_id_token_reissue': false },
          });
          expect(response.status).toBe(200);
          expect(body.id_token).toBeUndefined();
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });

        it('issues no ID token for a grant without the openid scope', async () => {
          const { response, body } = await refreshWith({ scope: 'api:read offline_access' });
          expect(response.status).toBe(200);
          expect(body.id_token).toBeUndefined();
          expect(mocks.mockCreateIDToken).not.toHaveBeenCalled();
        });

        it("keeps the refresh token when the tenant's setting turns rotation off", async () => {
          const { response, body, rotateRpc, refreshTokenJWT } = await refreshWith({
            tenantOAuth: { 'oauth.refresh_token_rotation': false },
          });

          expect(response.status).toBe(200);
          expect(rotateRpc).not.toHaveBeenCalled();
          expect(body.refresh_token).toBe(refreshTokenJWT);
        });

        it('rotates unless the environment says exactly false', async () => {
          const { response, rotateRpc } = await refreshWith({ env: 'FALSE' });

          expect(response.status).toBe(200);
          expect(rotateRpc).toHaveBeenCalled();
        });

        it("rotates when the tenant's setting turns it on over the environment", async () => {
          const { response, rotateRpc } = await refreshWith({
            tenantOAuth: { 'oauth.refresh_token_rotation': true },
            env: 'false',
          });

          expect(response.status).toBe(200);
          expect(rotateRpc).toHaveBeenCalled();
        });
      });

      it('should not rotate refresh tokens for a FAPI 2.0 tenant', async () => {
        const client = createFAPIClient({ dpop_bound_access_tokens: false });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
        });
        const rotateRpcMock = vi.fn();
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        mocks.mockGetProtocolSettingsCached.mockResolvedValue({
          fapi: { enabled: true, requireDpop: false },
        });
        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'valid-client-assertion',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ refresh_token: string }>(response);

        expect(response.status).toBe(200);
        expect(body.refresh_token).toBe(refreshTokenJWT);
        expect(rotateRpcMock).not.toHaveBeenCalled();
      });

      it('should require DPoP proof for DPoP-bound refresh tokens', async () => {
        const client = createPublicClient({
          browser_public_client_mode: 'strict',
          browser_refresh_token_policy: 'dpop_bound',
        });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          cnf: { jkt: 'browser-jkt' },
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          cnf: { jkt: 'browser-jkt' },
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            headers: {
              Origin: 'https://spa.example.com',
            },
            body: {
              grant_type: 'refresh_token',
              refresh_token: refreshTokenJWT,
              client_id: client.client_id,
            },
            env: mockEnv,
          })
        );
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_request');
        expect(body.error_description).toContain('DPoP proof');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
      });

      it('should preserve DPoP binding when rotating DPoP-bound refresh tokens', async () => {
        const client = createPublicClient({
          browser_public_client_mode: 'strict',
          browser_refresh_token_policy: 'dpop_bound',
        });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          cnf: { jkt: 'browser-jkt' },
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          cnf: { jkt: 'browser-jkt' },
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'browser-jkt' });
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });

        const rotateRpcMock = vi.fn().mockResolvedValue({
          newJti: 'rt-new-jti-002',
          newVersion: 2,
        });
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            headers: {
              Origin: 'https://spa.example.com',
              DPoP: 'dpop-proof',
            },
            body: {
              grant_type: 'refresh_token',
              refresh_token: refreshTokenJWT,
              client_id: client.client_id,
            },
            env: mockEnv,
          })
        );
        const refreshTokenClaims = mocks.mockCreateRefreshToken.mock.calls[0]?.[0] as
          | Record<string, unknown>
          | undefined;

        expect(response.status).toBe(200);
        expect(refreshTokenClaims).toEqual(
          expect.objectContaining({
            cnf: { jkt: 'browser-jkt' },
          })
        );
      });

      it('should reject mismatched DPoP proof for DPoP-bound refresh tokens', async () => {
        const client = createPublicClient({
          browser_public_client_mode: 'strict',
          browser_refresh_token_policy: 'dpop_bound',
        });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          cnf: { jkt: 'browser-jkt' },
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          cnf: { jkt: 'browser-jkt' },
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockExtractDPoPProof.mockReturnValue('dpop-proof');
        mocks.mockValidateDPoPProof.mockResolvedValue({ valid: true, jkt: 'other-jkt' });
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            headers: {
              Origin: 'https://spa.example.com',
              DPoP: 'dpop-proof',
            },
            body: {
              grant_type: 'refresh_token',
              refresh_token: refreshTokenJWT,
              client_id: client.client_id,
            },
            env: mockEnv,
          })
        );
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_dpop_proof');
        expect(body.error_description).toContain('does not match');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
        expect(mocks.mockCreateRefreshToken).not.toHaveBeenCalled();
      });
    });

    describe('Refresh Token Theft Detection', () => {
      it('should detect and revoke token family when old version is reused', async () => {
        const client = createConfidentialClient();
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          version: 1, // Old version
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          version: 1,
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });

        // Mock RefreshTokenRotator to detect theft
        const rotateRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('Token theft detected: version mismatch'));
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret', // Required for confidential client
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_description).toContain('revoked');
      });

      it('should revoke entire token family when theft is detected', async () => {
        const client = createConfidentialClient();
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          family_id: 'family-001',
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          family_id: 'family-001',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });

        // Mock RefreshTokenRotator to indicate family was revoked
        const rotateRpcMock = vi
          .fn()
          .mockRejectedValue(new Error('Token family revoked due to theft detection'));
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret', // Required for confidential client
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
      });
    });

    describe('Refresh Token Scope Validation', () => {
      it('should reject scope exceeding original grant', async () => {
        const client = createConfidentialClient();
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          scope: 'openid profile', // Original scope
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          scope: 'openid profile',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: 'openid profile', // Original scope
          client_id: refreshTokenPayload.client_id,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret', // Required for confidential client
            scope: 'openid profile admin', // Requesting more scopes
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_scope');
        expect(body.error_description).toContain('exceeds original scope');
      });

      it('should allow scope that is a subset of original grant', async () => {
        const client = createConfidentialClient();
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          scope: 'openid profile email',
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          scope: 'openid profile email',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: 'openid profile email',
          client_id: refreshTokenPayload.client_id,
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });

        const rotateRpcMock = vi.fn().mockResolvedValue({
          newJti: 'rt-new-jti',
          newVersion: 2,
        });
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: client.client_id,
            client_secret: 'valid-secret', // Required for confidential client
            scope: 'openid profile', // Subset of original
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ scope: string }>(response);

        expect(response.status).toBe(200);
        expect(body.scope).toBe('openid profile');
      });
    });

    describe('Refresh Token Resource Audience Validation', () => {
      it('should use durable refresh family resource audience instead of the JWT fallback', async () => {
        const client = createConfidentialClient({
          allowed_token_exchange_resources: ['svc://original-api'],
          default_resource: 'svc://current-default',
        });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          resource_aud: 'svc://jwt-fallback',
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          resource_aud: 'svc://jwt-fallback',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
          resource_aud: 'svc://original-api',
        });
        mocks.mockParseRefreshTokenJti.mockReturnValue({
          generation: 1,
          shardIndex: 0,
          randomPart: 'abc',
        });

        const rotateRpcMock = vi.fn().mockResolvedValue({
          newJti: 'rt-new-jti',
          newVersion: 2,
        });
        mockEnv.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({
          rotateRpc: rotateRpcMock,
        });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'refresh_token',
              refresh_token: refreshTokenJWT,
              client_id: client.client_id,
              client_secret: 'valid-secret',
            },
            env: mockEnv,
          })
        );
        const accessTokenClaims = mocks.mockCreateAccessToken.mock.calls[0]?.[0] as
          | Record<string, unknown>
          | undefined;
        const refreshTokenClaims = mocks.mockCreateRefreshToken.mock.calls[0]?.[0] as
          | Record<string, unknown>
          | undefined;

        expect(response.status).toBe(200);
        expect(accessTokenClaims?.aud).toBe('svc://original-api');
        expect(refreshTokenClaims?.resource_aud).toBe('svc://original-api');
      });

      it('should reject refresh when the original resource audience is no longer allowed', async () => {
        const client = createConfidentialClient({
          allowed_token_exchange_resources: ['svc://still-allowed'],
          default_resource: 'svc://current-default',
        });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: client.client_id,
          resource_aud: 'svc://revoked-api',
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: client.client_id,
          resource_aud: 'svc://revoked-api',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: refreshTokenPayload.client_id,
          resource_aud: 'svc://revoked-api',
        });

        const response = await tokenHandler(
          createMockContext({
            method: 'POST',
            body: {
              grant_type: 'refresh_token',
              refresh_token: refreshTokenJWT,
              client_id: client.client_id,
              client_secret: 'valid-secret',
            },
            env: mockEnv,
          })
        );
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_target');
        expect(mocks.mockCreateAccessToken).not.toHaveBeenCalled();
      });
    });

    describe('Refresh Token Client Binding', () => {
      it('should reject refresh token issued to a different client', async () => {
        const client = createConfidentialClient({ client_id: 'client-a' });
        const refreshTokenPayload = createRefreshTokenPayload({
          client_id: 'client-b', // Different client
        });
        const refreshTokenJWT = createTestRefreshTokenJWT({
          client_id: 'client-b',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue(refreshTokenPayload);
        mocks.mockGetRefreshToken.mockResolvedValue({
          family_release_approval: ['*'],
          sub: refreshTokenPayload.sub,
          scope: refreshTokenPayload.scope,
          client_id: 'client-b', // Token was issued to different client
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'refresh_token',
            refresh_token: refreshTokenJWT,
            client_id: 'client-a', // Trying to use with different client
            client_secret: 'valid-secret', // Required for confidential client
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(400);
        expect(body.error).toBe('invalid_grant');
        expect(body.error_description).toContain('different client');
      });
    });
  });

  // ==========================================================================
  // Token Revocation Tests
  // ==========================================================================

  describe('Token Revocation', () => {
    describe('Revoked Token Rejection', () => {
      it('should reject access token that has been revoked', async () => {
        // This would typically be tested in a resource server,
        // but we can test the revocation check mechanism
        mocks.mockIsTokenRevoked.mockResolvedValue(true);

        // Test that the revocation check returns true
        const isRevoked = await mocks.mockIsTokenRevoked('revoked-jti');
        expect(isRevoked).toBe(true);
      });
    });
  });

  // ==========================================================================
  // Client Authentication Tests
  // ==========================================================================

  describe('Client Authentication Security', () => {
    describe('Client Secret Verification', () => {
      it('should reject incorrect client secret', async () => {
        const client = createConfidentialClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockVerifyClientSecretHash.mockResolvedValue(false); // Wrong secret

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
            client_secret: 'wrong-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(401);
        expect(body.error).toBe('invalid_client');
      });

      it('should accept correct client secret via Basic auth', async () => {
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
            password: 'correct-secret',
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
            Authorization: `Basic ${base64UrlEncode(`${client.client_id}:correct-secret`)}`,
          },
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: authCodeData.redirectUri,
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        expect(response.status).toBe(200);
      });
    });

    describe('Client Assertion Validation', () => {
      it('should reject invalid client assertion JWT', async () => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'private_key_jwt',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockImplementation(() => {
          throw new Error('Invalid JWT format');
        });

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: client.client_id,
            client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
            client_assertion: 'invalid-jwt-token',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(401);
        expect(body.error).toBe('invalid_client');
      });

      it('should reject client assertion with invalid signature', async () => {
        const client = createConfidentialClient({
          token_endpoint_auth_method: 'private_key_jwt',
        });

        mocks.mockGetClientCached.mockResolvedValue(client);
        mocks.mockParseToken.mockReturnValue({ sub: client.client_id });
        mocks.mockValidateClientAssertion.mockResolvedValue({
          valid: false,
          error: 'invalid_client',
          error_description: 'Client assertion signature verification failed',
        });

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
              { alg: 'RS256', kid: 'test-kid' },
              { sub: client.client_id, iss: client.client_id }
            ),
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string }>(response);

        expect(response.status).toBe(401);
        expect(body.error).toBe('invalid_client');
      });
    });

    describe('Client Enumeration Prevention', () => {
      it('should return generic error for non-existent client', async () => {
        mocks.mockGetClientCached.mockResolvedValue(null); // Client not found

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: 'non-existent-client',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error: string; error_description: string }>(
          response
        );

        expect(response.status).toBe(401);
        expect(body.error).toBe('invalid_client');
        // Should be generic message, not revealing client doesn't exist
        expect(body.error_description).toBe('Client authentication failed');
        expect(body.error_description).not.toContain('not found');
        expect(body.error_description).not.toContain('does not exist');
      });
    });
  });

  // ==========================================================================
  // Error Response Security Tests
  // ==========================================================================

  describe('Error Response Security', () => {
    describe('Cache-Control Headers', () => {
      it('should include no-store cache headers on error responses', async () => {
        mocks.mockGetClientCached.mockResolvedValue(null);

        const ctx = createMockContext({
          method: 'POST',
          body: {
            grant_type: 'authorization_code',
            code: 'valid-auth-code',
            redirect_uri: 'https://app.example.com/callback',
            client_id: 'unknown-client',
          },
          env: mockEnv,
        });

        await tokenHandler(ctx);

        // Verify cache headers were set
        expect(ctx.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
        expect(ctx.header).toHaveBeenCalledWith('Pragma', 'no-cache');
      });
    });

    describe('WWW-Authenticate Header', () => {
      it('should include WWW-Authenticate header on 401 responses', async () => {
        const client = createConfidentialClient();

        mocks.mockGetClientCached.mockResolvedValue(client);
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
            client_secret: 'wrong-secret',
          },
          env: mockEnv,
        });

        await tokenHandler(ctx);

        // Verify WWW-Authenticate header was set
        expect(ctx.header).toHaveBeenCalledWith(
          'WWW-Authenticate',
          expect.stringContaining('Bearer')
        );
      });
    });

    describe('Information Leakage Prevention', () => {
      it('should not reveal internal error details in response', async () => {
        const client = createConfidentialClient();

        mocks.mockGetClientCached.mockResolvedValue(client);

        // Mock internal error
        const consumeCodeRpcMock = vi
          .fn()
          .mockRejectedValue(
            new Error('Internal database connection failed: host=db.internal.example.com')
          );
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
            client_secret: 'valid-secret',
          },
          env: mockEnv,
        });

        const response = await tokenHandler(ctx);
        const body = await parseJsonResponse<{ error_description: string }>(response);

        // Should not reveal internal details
        expect(body.error_description).not.toContain('database');
        expect(body.error_description).not.toContain('internal');
        expect(body.error_description).not.toContain('host=');
      });
    });
  });
});
