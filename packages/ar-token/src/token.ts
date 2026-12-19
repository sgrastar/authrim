import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { directAuthFlowAllowsMethod } from '@authrim/ar-lib-core/services/direct-auth-flow-policy';
import type { Context } from 'hono';
import type {
  DatabaseAdapter,
  DatabaseSource,
  Env,
  PollRpcResult,
  RefreshTokenLifetimePolicy,
  TenantRBACDatabases,
} from '@authrim/ar-lib-core';
import {
  CanonicalRuntimeUserProjectionRepository,
  areGuestScopesAllowed,
  assertGuestSessionAuthenticationAllowed,
  loadClientContractCached,
  CanonicalSensitiveValueResolver,
  CanonicalIdentityRepository,
  createAccountAuthContextFromHono,
  createAuthContextFromHono,
  createPIIContextFromHono,
  ensureAccountAuthenticationState,
  findCanonicalAccountAuthenticationState,
  registerSessionClientInStore,
  createRefreshTokenFamily,
  refreshFamilyRpcByJti,
  parseRefreshTokenJti,
  resolveAppSecurityRequirements,
  // Logging
  getLogger,
  getWaitUntilFromContext,
  createLogger,
  // Validation
  validateGrantType,
  validateAuthCode,
  validateClientId,
  validateRedirectUri,
  parseShardedAuthCode,
  buildDOInstanceName,
  resolveAuthCodeStoreForCode,
  hasRefreshStore,
  issuesRefreshTokens,
  authorizationCodeAuthorityPort,
  reportedEffect,
  requiredEffect,
  RefreshFamilyOutcomeUnknownError,
  RuntimePortUnavailableError,
  DisclosedServerClaimsUnavailableError,
  getShardCount,
  getChallengeStoreByChallengeId,
  // Token Revocation Sharding (Region-aware)
  generateRegionAwareJti,
  storeRefreshToken,
  getRefreshToken,
  // Configuration Manager (KV > env > default)
  resolveEffectiveSettings,
  requiredAAL,
  parseScopeAALRequirements,
  isAssuranceLevel,
  meetsAAL,
  type AAL,
  falRequiresDpop,
  falRequiresSignedPushedRequest,
  recordRefreshTokenFamilyIndex,
  findOAuthClientConsentRevocation,
  evaluateUserIAL,
  resolveRequiredIAL,
  resolveAssuranceClaims,
  type IAL,
  isOAuthClientConsentGrantWithdrawn,
  predatesOAuthClientConsentRevocation,
  type OAuthClientConsentRevocationState,
  accessTokenConsentClaims,
  accessTokenConsentGrant,
  isAccessTokenConsentWithdrawn,
  ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM,
  externalSubjectIssuer,
  tokenNamesAccountSubject,
  nonAccountPrincipalKind,
  SUBJECT_PRINCIPAL_CLAIM,
  SUBJECT_REFERENCE_CLAIM,
  resolvePresentedTokenAccount,
  tokenSubjectAccountSource,
  readAccountAuthenticationState,
  updateRefreshTokenFamilyIndexExpiry,
  // Request-level caching (P0 KV Cache Optimization)
  getClientCached,
  getClientAllowedScopes,
  parseScopeList,
  loadTenantProfileCached,
  getProtocolSettingsCached,
  requireDedicatedAdminDatabaseAdapter,
  resolveElevationGrantSubjectToken,
  ELEVATION_GRANT_SUBJECT_TOKEN_TYPE,
  ELEVATION_GRANT_SUBJECT_TOKEN_USE,
  getTenantSettingsDocument,
  TENANT_DEFAULTS,
  getDeviceSecretInstallationId,
  AdminMachineAccessRepository,
  hasAdminPermission,
  parseClaimsRequest,
  evaluateClaimsForTarget,
  claimsRequestRestrictsSub,
  deriveIDTokenSubject,
  readAttributesOncePerRequest,
  deriveIssuedSubject as deriveIssuedSubjectCore,
  issuedSubjectClaims,
  IDTokenSubjectReferenceUnavailableError,
  resolveIssuedTokenAccount,
  buildStandardUserClaims,
  standardUserAttributeNames,
  canonicalProjectionToOIDCClaimsUser,
  hasSAORulesForTarget,
  canIssueTokenWithPIIStatus,
  resolveOIDCPIIRequirement,
  mapIDTokenClaims,
  enforceIDTokenAttributeRelease,
  idTokenGrantClaims,
  readInformationReleaseConsentSetting,
  resolveClientTrustPolicy,
  findReleaseConsentRecord,
  releaseApprovalWithoutScreen,
  readReleaseApproval,
  RELEASE_APPROVAL_CLAIM,
  type IDTokenGrant,
  type IDTokenReleaseContext,
  type IDTokenReleaseFailure,
  type IDTokenClaimsCarried,
  FAPI2_MESSAGE_SIGNING_ALGS,
  validateClientCertificateBinding,
  getPresentedClientCertificateThumbprint,
  setBoundedMapEntry,
  createSigningKeyCache,
  getRs256VerificationKeyFromPorts,
  getTenantSigningKey,
  resolveAccountDataContext,
  resolveAccountDataContextFromHono,
  recordDeviceSecretRouteHint,
  resolveDeviceSecretRouteHint,
  resolvePolicyFlags,
  resolveIDTokenSigningPolicy,
  getIssuedIDTokenKeys,
  importIssuedTokenKey,
} from '@authrim/ar-lib-core';
import {
  resolveIDTokenSigningAlgorithm,
  type OIDCSigningAlgorithm,
} from '@authrim/ar-lib-core/utils/oidc-signing';
import {
  revokeToken,
  getCachedUser,
  // Native SSO (OIDC Native SSO 1.0)
  DeviceInstallationRepository,
  DeviceSecretRepository,
  isNativeSSOEnabled,
  getNativeSSOConfig,
  DEVICE_SECRET_TOKEN_TYPE,
  tokenExchangeCeilingRefusal,
  mintBoundOptions,
  parseStoredFamilyBound,
  tier2BoundMs,
  type GrantBoundInput,
  type MintBoundDecision,
  type RegisterIssuedTokensV2Request,
} from '@authrim/ar-lib-core';
import {
  admitCodeBound,
  admitFamilyBound,
  codeBoundPlan,
  familyBoundPlan,
  persistLegacyFamilyClamp,
  readCodeAuthorityMode,
  handOffCodeObligations,
  recheckBound,
  registerCodeTokens,
  revokeExactRefreshFamily,
  settleCode,
  sourceTokenBoundPlan,
  admitExchangeSource,
  type ExchangeSource,
  tier2FamilyGrantDecision,
} from './grant-bound';
import {
  OWN_ASSERTION_REFUSED_DESCRIPTION,
  ownAssertionRule,
  ownAssertionRuleForToken,
  reportOwnIssuerTrustEntries,
} from './own-assertion-entry';
import {
  createIDToken,
  createAccessToken,
  calculateAtHash,
  calculateDsHash,
  createRefreshToken,
  parseToken,
  parseTokenHeader,
  verifyToken,
  createSDJWTIDTokenFromClaims,
} from '@authrim/ar-lib-core';
import {
  encryptJWT,
  isIDTokenEncryptionRequired,
  getClientPublicKey,
  validateJWEOptions,
  validateJWTBearerAssertion,
  validateClientAssertion,
  clientAuthenticationSurfaceRefusal,
  parseOAuthClientAuthenticationParams,
  authenticateWalletClient,
  hasWalletAttestationHeaders,
  isWalletClient,
  walletScopeAllowed,
  enabledWalletGrants,
  type ExpectedWalletGrant,
  type WalletGrantPurpose,
  effectiveCodePurpose,
  walletGrantMatches,
  includesWalletOnlyScope,
  authenticateConfidentialOAuthClient,
  isDeviceCodePublicClient,
  validateRegisteredClientAuthenticationMethod,
  parseTrustedIssuers,
  getIDTokenRBACClaims,
  resolveDisclosedServerClaims,
  RESERVED_CLAIMS,
  getAccessTokenRBACClaims,
  evaluatePermissionEmbeddingForScope,
  isPolicyEmbeddingEnabled,
  isTokenRevoked,
  timingSafeEqual,
  verifyClientSecretHash,
  // Phase 8.2: Token Embedding Model
  createTokenClaimEvaluator,
  evaluateIdLevelPermissions,
  isCustomClaimsEnabled,
  isIdLevelPermissionsEnabled,
  getEmbeddingLimits,
  // Shared utilities
  parseBasicAuth,
  type TokenClaimEvaluationContext,
  type JWEAlgorithm,
  type JWEEncryption,
  type IDTokenClaims,
  type TokenTypeURN,
  type ActClaim,
  type ClientMetadata,
  type DeviceInstallation,
  type DeviceSecret,
  type NativeSSOErrorDetailCode,
  type ClientAssertionValidationOptions,
  type Phase1ErrorDetailSeverity,
  type Phase1ErrorDetailUserAction,
} from '@authrim/ar-lib-core';
import { importPKCS8, importJWK, type CryptoKey } from 'jose';
import { verifyExternalIdJagSubjectToken } from './external-id-jag-verifier';
import {
  extractDPoPProof,
  validateDPoPProof,
  isDPoPRequiredForRequest,
  hasMalformedPercentEscape,
  type DPoPMode,
} from '@authrim/ar-lib-core';
import { parseDeviceCodeId, getDeviceCodeStoreById } from '@authrim/ar-lib-core';
import { isReplayJtiRecorded, recordReplayJti } from '@authrim/ar-lib-core';
import { parseCIBARequestId, getCIBARequestStoreById } from '@authrim/ar-lib-core';
import { timeTokenRequestDiagnosticOperation } from './request-diagnostics';
// Custom Claim Schema Resolver
import {} from '@authrim/ar-lib-core';
// Tenant context
import { getTenantIdFromContext } from '@authrim/ar-lib-core';
import { getDefaultTenantId } from '@authrim/ar-lib-core/utils/issuer';
// Event System
import { publishEvent, TOKEN_EVENTS, type TokenEventData } from '@authrim/ar-lib-core';
// ID-JAG (Identity Assertion Authorization Grant)
import {
  TOKEN_TYPE_ID_JAG,
  isValidIdJagSubjectTokenType,
  isIdJagRequest,
  type IdJagConfig,
  DEFAULT_ID_JAG_CONFIG,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';
import { issueWalletCredentialGrantToken } from './wallet-credential-grant';
import {
  NATIVE_SSO_ID_TOKEN_CLOCK_SKEW_SECONDS,
  buildNativeSSOInstallationMetadata,
  buildNativeSSOInstallationMetadataForIssuedInstallation,
  buildNativeSSOTokenExchangeSuccessResponse,
  isNativeSSOClientEnabled,
  isNativeSSOIssuanceEligible,
  nativeSSOError,
  nativeSSOInvalidGrant,
  normalizeDeviceSecretName,
  normalizeDeviceSecretPlatform,
  normalizeNativeSSOAudience,
  validateNativeSSODeviceSecretBinding,
  type NativeSSOFailureAuditContext,
  type RefreshTokenExpiryMetadata,
} from './native-sso-token-exchange';

export { validateNativeSSODeviceSecretBinding } from './native-sso-token-exchange';

const ADMIN_API_AUDIENCE = 'authrim:admin-api';
const DIRECT_AUTH_FINISH_GRANT_TYPE = 'urn:authrim:params:oauth:grant-type:direct-auth-finish';
const DIRECT_AUTH_GRANT_REDIRECT_URI = 'https://authrim.local/direct-auth/callback';
type DirectAuthChannel = 'browser' | 'native' | 'server';
type BrowserPublicClientMode = 'strict' | 'cookie_fallback' | 'legacy';
type BrowserRefreshTokenPolicy = 'disabled' | 'dpop_bound';

/** The FAPI settings the token endpoint reads (one read per request and client). */
const FAPI_TOKEN_SETTINGS = ['security.fapi_enabled', 'security.dpop_required'];

class SecurityProfileSettingsUnavailableError extends Error {
  constructor() {
    super('Security profile settings are temporarily unavailable');
    this.name = 'SecurityProfileSettingsUnavailableError';
  }
}

/**
 * The lifetimes of the tokens a grant issues, and whether a refresh rotates the refresh token:
 * the client's, else the tenant's settings. An access token never outlives the tenant profile's
 * max_token_ttl_seconds (Human Auth / AI Ephemeral Auth two-layer model; RFC 6749 §4.2.2: the
 * authorization server controls access token lifetime), whatever the grant.
 */
function tokenLifetimes(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId?: string
): {
  access(): Promise<number>;
  idToken(): Promise<number>;
  refresh(): Promise<number>;
  refreshLifetime(): Promise<RefreshTokenLifetimePolicy>;
  refreshRotation(): Promise<boolean>;
  refreshIdTokenReissue(): Promise<boolean>;
  issuesRefreshTokenFor(scope: string | undefined): Promise<boolean>;
} {
  let values: Promise<Record<string, unknown>> | undefined;
  const read = async (key: string) => {
    values ??= resolveEffectiveSettings(c.env, 'oauth', { tenantId, clientId });
    return Number((await values)[key]);
  };
  // The refresh token lifetime model: sliding (on by default) and an absolute limit (on by
  // default), each settable on its own.
  const refreshLifetime = async (): Promise<RefreshTokenLifetimePolicy> => {
    values ??= resolveEffectiveSettings(c.env, 'oauth', { tenantId, clientId });
    const settings = await values;
    const absoluteTtl = Number(settings['oauth.refresh_token_absolute_expiry']);
    return {
      ttl: Number(settings['oauth.refresh_token_expiry']),
      sliding: settings['oauth.refresh_token_sliding_window_enabled'] !== false,
      absoluteTtl:
        settings['oauth.refresh_token_absolute_expiry_enabled'] !== false &&
        Number.isFinite(absoluteTtl) &&
        absoluteTtl > 0
          ? absoluteTtl
          : null,
    };
  };
  return {
    access: async () => {
      const [configured, profile] = await Promise.all([
        read('oauth.access_token_expiry'),
        loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId),
      ]);
      return Math.min(configured, profile.max_token_ttl_seconds);
    },
    // An ID token has its own lifetime (oauth.id_token_expiry), under the same profile cap.
    idToken: async () => {
      const [configured, profile] = await Promise.all([
        read('oauth.id_token_expiry'),
        loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId),
      ]);
      return Math.min(configured, profile.max_token_ttl_seconds);
    },
    // A new refresh token's lifetime: refresh_token_expiry, never past the absolute limit.
    refresh: async () => {
      const policy = await refreshLifetime();
      return policy.absoluteTtl === null ? policy.ttl : Math.min(policy.ttl, policy.absoluteTtl);
    },
    refreshLifetime: () => refreshLifetime(),
    // Only an explicit false turns rotation off: anything else keeps the protection.
    refreshRotation: async () => {
      values ??= resolveEffectiveSettings(c.env, 'oauth', { tenantId, clientId });
      return (await values)['oauth.refresh_token_rotation'] !== false;
    },
    // Whether a refresh issues a new ID token (oauth.refresh_id_token_reissue, on by default).
    refreshIdTokenReissue: async () => {
      values ??= resolveEffectiveSettings(c.env, 'oauth', { tenantId, clientId });
      return (await values)['oauth.refresh_id_token_reissue'] !== false;
    },
    // OIDC Core 11: an OpenID Connect grant (scope openid) gets a refresh token only with
    // offline_access while oauth.offline_access_required is on (the default). Other grants are
    // OAuth grants and keep their refresh tokens.
    issuesRefreshTokenFor: async (scope) => {
      const scopes = splitScope(scope);
      if (!scopes.includes('openid') || scopes.includes('offline_access')) return true;
      values ??= resolveEffectiveSettings(c.env, 'oauth', { tenantId, clientId });
      return (await values)['oauth.offline_access_required'] === false;
    },
  };
}

async function loadOIDCClaimsUser(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string,
  piiCtx: ReturnType<typeof createPIIContextFromHono>,
  claimNames?: readonly string[]
): Promise<
  Awaited<ReturnType<typeof getCachedUser>> | ReturnType<typeof canonicalProjectionToOIDCClaimsUser>
> {
  const canonicalProjectionRepository = new CanonicalRuntimeUserProjectionRepository(
    piiCtx.coreAdapter,
    tenantId,
    new CanonicalSensitiveValueResolver(piiCtx.defaultPiiAdapter)
  );
  const projection = await canonicalProjectionRepository.findByLegacyUserId(
    userId,
    claimNames ? { claimNames } : undefined
  );
  return projection ? canonicalProjectionToOIDCClaimsUser(projection) : null;
}

async function findCanonicalRuntimeAccount(
  coreAdapter: DatabaseAdapter,
  tenantId: string,
  userId: string,
  options?: { includeInactive?: boolean }
) {
  return new CanonicalIdentityRepository(coreAdapter, tenantId).findAccountByLegacyUserId(
    userId,
    options
  );
}

function isDirectAuthChannel(channel: unknown): channel is DirectAuthChannel {
  return channel === 'browser' || channel === 'native' || channel === 'server';
}

function getClientTrustGroup(
  clientMetadata: ClientMetadata | null | undefined
): string | undefined {
  if (!clientMetadata) {
    return undefined;
  }

  const metadata = clientMetadata as ClientMetadata & {
    trust_group?: unknown;
    trust_group_id?: unknown;
  };
  const trustGroup = metadata.trust_group ?? metadata.trust_group_id;
  return typeof trustGroup === 'string' && trustGroup.length > 0 ? trustGroup : undefined;
}

type AccessTokenAudience = string | string[];
type AccessTokenAudienceSource =
  | 'resource_param'
  | 'audience_param'
  | 'both'
  | 'client_default_resource'
  | 'client_default_audience';

function normalizeTargetParameter(value: unknown): string[] {
  if (typeof value === 'string' && value.trim().length > 0) {
    return [value.trim()];
  }
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item): item is string => typeof item === 'string' && item.trim().length > 0)
  ) {
    return value.map((item) => item.trim());
  }
  return [];
}

function getClientDefaultResource(clientMetadata: ClientMetadata): {
  value?: string;
  source?: 'client_default_resource' | 'client_default_audience';
} {
  const metadata = clientMetadata as ClientMetadata & {
    default_resource?: unknown;
    default_audience?: unknown;
  };

  if (typeof metadata.default_resource === 'string' && metadata.default_resource.length > 0) {
    return { value: metadata.default_resource, source: 'client_default_resource' };
  }

  if (typeof metadata.default_audience === 'string' && metadata.default_audience.length > 0) {
    return { value: metadata.default_audience, source: 'client_default_audience' };
  }

  return {};
}

function splitScope(scope: string | undefined): string[] {
  return (scope ?? '')
    .split(/\s+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function intersectScopes(requestedScopes: string[], allowedScopes: string[]): string[] {
  return requestedScopes.filter((scope) => hasAdminPermission(allowedScopes, scope));
}

function toAccessTokenAudience(targets: string[]): AccessTokenAudience {
  return targets.length === 1 ? targets[0] : targets;
}

function normalizeStoredAccessTokenAudience(value: unknown): AccessTokenAudience | undefined {
  const normalized = normalizeTargetParameter(value);
  return normalized.length > 0 ? toAccessTokenAudience(normalized) : undefined;
}

function resolveAccessTokenAudience(
  c: Context<{ Bindings: Env }>,
  clientMetadata: ClientMetadata,
  input: {
    resource?: unknown;
    audience?: unknown;
    rejectResourceAudienceMismatch?: boolean;
  } = {}
):
  | {
      ok: true;
      audience: AccessTokenAudience;
      targets: string[];
      source: AccessTokenAudienceSource;
    }
  | { ok: false; description: string } {
  const resources = normalizeTargetParameter(input.resource);
  const audiences = normalizeTargetParameter(input.audience);

  if (
    input.rejectResourceAudienceMismatch &&
    resources.length > 0 &&
    audiences.length > 0 &&
    resources.join('\u0000') !== audiences.join('\u0000')
  ) {
    return {
      ok: false,
      description: 'resource and audience identify different access token targets',
    };
  }

  let targets: string[] = [];
  let source: AccessTokenAudienceSource;

  if (audiences.length > 0 && resources.length > 0) {
    targets = [...audiences, ...resources];
    source = 'both';
  } else if (audiences.length > 0) {
    targets = audiences;
    source = 'audience_param';
  } else if (resources.length > 0) {
    targets = resources;
    source = 'resource_param';
  } else {
    const clientDefault = getClientDefaultResource(clientMetadata);
    if (clientDefault.value && clientDefault.source) {
      targets = [clientDefault.value];
      source = clientDefault.source;
    } else {
      return {
        ok: false,
        description: 'No target resource is configured for this access token',
      };
    }
  }

  const allowedTargets = clientMetadata.allowed_token_exchange_resources || [];
  if (allowedTargets.length > 0) {
    const disallowedTargets = targets.filter((target) => !allowedTargets.includes(target));
    if (disallowedTargets.length > 0) {
      return {
        ok: false,
        description: `Requested audience/resource not allowed: ${disallowedTargets.join(', ')}`,
      };
    }
  }

  return {
    ok: true,
    audience: toAccessTokenAudience(targets),
    targets,
    source,
  };
}

function buildRefreshTokenExpiryMetadata(
  issuedAtEpochSeconds: number,
  expiresInSeconds: number | null | undefined
): RefreshTokenExpiryMetadata | undefined {
  if (
    expiresInSeconds === undefined ||
    expiresInSeconds === null ||
    !Number.isFinite(expiresInSeconds) ||
    expiresInSeconds <= 0
  ) {
    return undefined;
  }

  const refreshTokenExpiresAtUnix = issuedAtEpochSeconds + expiresInSeconds;
  const refreshTokenExpiresAt = formatEpochSecondsAsRfc3339(refreshTokenExpiresAtUnix);

  return {
    refresh_token_expires_in: expiresInSeconds,
    refresh_token_expires_at: refreshTokenExpiresAt,
    refresh_token_expires_at_unix: refreshTokenExpiresAtUnix,
  };
}

function isValidBrowserPublicClientMode(value: unknown): value is BrowserPublicClientMode {
  return value === 'strict' || value === 'cookie_fallback' || value === 'legacy';
}

function isPublicClientMetadata(clientMetadata: ClientMetadata): boolean {
  return (
    clientMetadata.token_endpoint_auth_method === 'none' ||
    (!clientMetadata.client_secret_hash &&
      clientMetadata.token_endpoint_auth_method !== 'client_secret_basic' &&
      clientMetadata.token_endpoint_auth_method !== 'client_secret_post' &&
      clientMetadata.token_endpoint_auth_method !== 'client_secret_jwt' &&
      clientMetadata.token_endpoint_auth_method !== 'private_key_jwt')
  );
}

function isBrowserPublicTokenRequest(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>,
  clientMetadata: ClientMetadata
): boolean {
  if (!isPublicClientMetadata(clientMetadata)) {
    return false;
  }

  if (formData.channel === 'native') {
    return false;
  }

  if (formData.channel === 'browser') {
    return true;
  }

  if (
    clientMetadata.application_type === 'spa' ||
    isValidBrowserPublicClientMode(clientMetadata.browser_public_client_mode)
  ) {
    return true;
  }

  return Boolean(c.req.header('Origin'));
}

function isNativePublicTokenRequest(
  formData: Record<string, string>,
  clientMetadata: ClientMetadata
): boolean {
  if (!isPublicClientMetadata(clientMetadata)) {
    return false;
  }

  return formData.channel === 'native' || clientMetadata.application_type === 'native';
}

function getDPoPJktFromCnfClaim(payload: Record<string, unknown>): string | undefined {
  const cnf = payload.cnf;
  if (!cnf || typeof cnf !== 'object') {
    return undefined;
  }

  const jkt = (cnf as { jkt?: unknown }).jkt;
  return typeof jkt === 'string' && jkt.length > 0 ? jkt : undefined;
}

function getMTLSCertificateThumbprintFromCnfClaim(
  payload: Record<string, unknown>
): string | undefined {
  const cnf = payload.cnf;
  if (!cnf || typeof cnf !== 'object' || Array.isArray(cnf)) return undefined;
  const thumbprint = (cnf as Record<string, unknown>)['x5t#S256'];
  return typeof thumbprint === 'string' && thumbprint.length > 0 ? thumbprint : undefined;
}

function tokenExchangeSenderBindingMatches(
  payload: Record<string, unknown>,
  dpopJkt: string | undefined,
  certificateThumbprint: string | undefined
): boolean {
  if (payload.cnf === undefined) return true;
  if (!payload.cnf || typeof payload.cnf !== 'object' || Array.isArray(payload.cnf)) return false;
  const cnf = payload.cnf as Record<string, unknown>;
  const jkt = getDPoPJktFromCnfClaim(payload);
  const mtls = getMTLSCertificateThumbprintFromCnfClaim(payload);
  if (('jkt' in cnf && !jkt) || ('x5t#S256' in cnf && !mtls)) return false;
  if ((!jkt && !mtls) || Object.keys(cnf).some((key) => key !== 'jkt' && key !== 'x5t#S256')) {
    return false;
  }
  return (!jkt || jkt === dpopJkt) && (!mtls || mtls === certificateThumbprint);
}

async function resolveBrowserPublicClientMode(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientMetadata: ClientMetadata
): Promise<BrowserPublicClientMode> {
  if (isValidBrowserPublicClientMode(clientMetadata.browser_public_client_mode)) {
    return clientMetadata.browser_public_client_mode;
  }

  if (isPublicClientMetadata(clientMetadata)) {
    return 'strict';
  }

  const settings = await getTenantSettingsDocument(c.env, tenantId, 'tenant');
  const tenantMode = settings?.['tenant.browser_public_client_mode'];
  if (isValidBrowserPublicClientMode(tenantMode)) {
    return tenantMode;
  }

  return TENANT_DEFAULTS['tenant.browser_public_client_mode'];
}

interface TenantRBACClaimsConfig {
  accessToken: string | undefined;
  idToken: string | undefined;
}

async function resolveTenantRBACClaimsConfig(
  env: Env,
  tenantId: string
): Promise<TenantRBACClaimsConfig> {
  const settings = await getTenantSettingsDocument(env, tenantId, 'tokens');
  const accessToken = settings?.['tokens.rbac_access_token_claims'];
  const idToken = settings?.['tokens.rbac_id_token_claims'];

  return {
    accessToken: typeof accessToken === 'string' ? accessToken : env.RBAC_ACCESS_TOKEN_CLAIMS,
    idToken: typeof idToken === 'string' ? idToken : env.RBAC_ID_TOKEN_CLAIMS,
  };
}

function getBrowserRefreshTokenPolicy(clientMetadata: ClientMetadata): BrowserRefreshTokenPolicy {
  return clientMetadata.browser_refresh_token_policy === 'dpop_bound' ? 'dpop_bound' : 'disabled';
}

function formatEpochSecondsAsRfc3339(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ===== RFC 6750 Compliant Error Response Helpers =====
// RFC 6750 Section 3: WWW-Authenticate header MUST be included in 401 responses
// for Bearer token authentication errors

/**
 * Create OAuth error response with proper headers
 * RFC 6749 Section 5.2 + RFC 6750 Section 3 compliant
 *
 * @param c - Hono context
 * @param error - OAuth error code
 * @param errorDescription - Human-readable error description
 * @param status - HTTP status code (default 400)
 * @returns Response with proper headers
 */
/**
 * The tenant's assurance settings for a token issued to a user, and the FAL the grant must meet:
 * - FAL2 and above with fal2_requires_dpop (falRequiresDpop): every such token is bound to a DPoP
 *   key, so a request without a DPoP proof is refused.
 * - FAL3 with fal3_requires_par (falRequiresSignedPushedRequest): only a grant from a pushed,
 *   signed authorization request (the authorization code, which authorize checked, and refresh)
 *   meets it; any other grant is refused.
 * Settings that cannot be read stop the request.
 */
async function tokenAssurance(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  grant: { hasDpopProof: boolean; fromPushedSignedRequest: boolean },
  /** Settings this request already read, so a later step never fails to read them again. */
  readSettings?: Record<string, unknown>
): Promise<{ settings: Record<string, unknown> } | { error: Response }> {
  let settings: Record<string, unknown>;
  try {
    settings = readSettings ?? (await resolveEffectiveSettings(c.env, 'assurance', { tenantId }));
  } catch (error) {
    getLogger(c)
      .module('TOKEN')
      .error('Failed to load assurance settings', { action: 'assurance_settings' }, error as Error);
    return {
      error: oauthError(
        c,
        'temporarily_unavailable',
        'Assurance settings are temporarily unavailable',
        503
      ),
    };
  }
  if (falRequiresSignedPushedRequest(settings) && !grant.fromPushedSignedRequest) {
    return {
      error: oauthError(
        c,
        'unauthorized_client',
        'This grant does not meet the required federation assurance level (FAL3)',
        400
      ),
    };
  }
  if (falRequiresDpop(settings) && !grant.hasDpopProof) {
    return { error: oauthError(c, 'invalid_request', 'A DPoP proof is required (FAL2)', 400) };
  }
  return { settings };
}

/**
 * Identity assurance (IAL) for a grant that issues tokens for a person: the client's minimum IAL
 * (whenever it is set) and, while tenant-wide assurance is on, the scope-to-IAL map for the scopes
 * the tokens carry. A person below it is refused, and no step the client can take raises an IAL.
 * With nothing required the person's evidence is not read. The IAL is read from the evidence each
 * time (no cache), so evidence revoked since the grant was made ends it at the next request. A
 * read that fails is never taken for IAL1: `onUnavailable` 'retry' answers 503 for a credential
 * still unspent; 'restart' (the credential is spent, so a retry cannot succeed) tells the client
 * to start again, as the consent withdrawal read does.
 * Must run after the user's account data has been resolved (resolveTrustedSubjectAccountRoute).
 */
async function enforceTokenIdentityAssurance(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    /** The user (null: a subject with no account in the tenant, which has no evidence: IAL1). */
    userId: string | null;
    /** The scope the tokens carry (the code's, the refresh token family's, the one granted). */
    scope: string | undefined;
    clientMetadata: { minimum_ial?: IAL } | null | undefined;
    /** The `assurance` settings tokenAssurance returned for this request. */
    assuranceSettings: Record<string, unknown>;
    clientId: string;
    /** How a person below the requirement is refused. */
    refusal: { error: 'invalid_grant' | 'access_denied'; status: 400 | 403 };
    onUnavailable: 'retry' | 'restart';
  }
): Promise<Response | null> {
  const result = await evaluateUserIAL({
    required: resolveRequiredIAL({
      assuranceSettings: input.assuranceSettings,
      scope: input.scope,
      clientMinimumIAL: input.clientMetadata?.minimum_ial,
    }),
    tenantId: input.tenantId,
    userId: input.userId,
    getAdapter: () => createAccountAuthContextFromHono(c, input.tenantId).coreAdapter,
    // The ID token of this same request reads the evidence for eduperson_assurance: once.
    requestScope: c,
  });
  const log = getLogger(c).module('TOKEN');
  switch (result.outcome) {
    case 'not_required':
    case 'met':
      return null;
    case 'insufficient':
      log.info('Token request refused: identity assurance level not met', {
        action: 'identity_assurance_refused',
        clientId: input.clientId,
        required: result.required,
        actual: result.actual,
      });
      return oauthError(
        c,
        input.refusal.error,
        'The identity assurance level required for this request has not been met',
        input.refusal.status
      );
    case 'unavailable':
      log.error(
        'Failed to read identity assurance evidence',
        { action: 'identity_assurance_read', clientId: input.clientId },
        result.error instanceof Error ? result.error : new Error(String(result.error))
      );
      return input.onUnavailable === 'retry'
        ? oauthError(
            c,
            'temporarily_unavailable',
            'Identity assurance is temporarily unavailable',
            503
          )
        : oauthError(
            c,
            'invalid_grant',
            'The authorization grant could not be confirmed; start the authorization again',
            400
          );
  }
}

/** What a grant says when it refuses a wallet-only scope (only the wallet grant carries one). */
const WALLET_ONLY_SCOPE_REFUSAL = 'Scope not allowed for this client';

function oauthError(
  c: Context<{ Bindings: Env }>,
  error: string,
  errorDescription: string,
  status: 400 | 401 | 403 | 500 | 503 = 400
): Response {
  // Set cache control headers (RFC 6749 Section 5.2)
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  // RFC 6750 Section 3: Add WWW-Authenticate header for 401 responses
  // Include error_description for better diagnostics (RFC 6750 Section 3.1)
  if (status === 401) {
    // Escape backslashes and double quotes in error_description for header safety
    const escapedDescription = errorDescription.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    c.header(
      'WWW-Authenticate',
      `Bearer error="${error}", error_description="${escapedDescription}"`
    );
  }

  return c.json(
    {
      error,
      error_description: errorDescription,
    },
    status
  );
}

/**
 * The databases a subject's RBAC claims are read from: role and organisation definitions from the
 * tenant metadata database, the subject's assignments from its account database (resolved into
 * `authCtx` first).
 */
function tokenRBACDatabases(
  c: Context<{ Bindings: Env }>,
  authCtx: { tenantId: string; coreAdapter: DatabaseAdapter }
): TenantRBACDatabases {
  return {
    metadata: createAuthContextFromHono(c, authCtx.tenantId).coreAdapter,
    account: authCtx.coreAdapter,
  };
}

/**
 * The embedded permissions of a user's access token. While policy embedding applies, the claim is
 * the computed list only: an empty (or failed) evaluation removes the `authrim_permissions` the
 * RBAC claims put there (a role's own `*`, say) rather than leaving it in place.
 */
function applyEmbeddedPermissions(
  claims: {
    authrim_permissions?: string[];
    authrim_scoped_permissions?: unknown;
    [key: string]: unknown;
  },
  applies: boolean,
  permissions: string[],
  scopedPermissions: AccessTokenScopedPermission[]
): void {
  if (applies) {
    if (permissions.length > 0) claims.authrim_permissions = permissions;
    else delete claims.authrim_permissions;
    if (scopedPermissions.length > 0) claims.authrim_scoped_permissions = scopedPermissions;
    else delete claims.authrim_scoped_permissions;
    return;
  }
  if (permissions.length > 0) claims.authrim_permissions = permissions;
  if (scopedPermissions.length > 0) claims.authrim_scoped_permissions = scopedPermissions;
}

/**
 * The ID-level resource permissions a user's access token carries (`authrim_resource_permissions`)
 * when `feature.enable_id_level_permissions` is on: at most `limits.max_resource_permissions` of
 * them. Every grant that issues a user's access token (code, refresh, device, CIBA) reads them the
 * same way, from the database (no cache), so a refreshed token carries the grants as they are now.
 * None when the feature is off or they cannot be read (they are optional claims; the Check API is
 * the decision).
 */
async function embeddedResourcePermissions(
  c: Context<{ Bindings: Env }>,
  authCtx: { tenantId: string; coreAdapter: DatabaseAdapter },
  subject: string,
  grant: string,
  enabled?: boolean
): Promise<string[]> {
  const log = getLogger(c).module('TOKEN');
  try {
    const tenantId = authCtx.tenantId;
    if (!(enabled ?? (await isIdLevelPermissionsEnabled(c.env, tenantId)))) return [];
    const limits = await getEmbeddingLimits(c.env, tenantId);
    // Read from the database, never the cache: a grant revoked while the cache generation could
    // not be bumped must not come back in a new token (one query per issued token).
    const permissions = await evaluateIdLevelPermissions(
      tokenRBACDatabases(c, authCtx),
      subject,
      tenantId,
      { env: c.env }
    );
    // Apply limits to prevent token bloat
    if (permissions.length > limits.max_resource_permissions) {
      log.warn('ID-level permissions truncated', {
        original: permissions.length,
        truncated: limits.max_resource_permissions,
        grant,
        action: 'TOKEN_BLOAT',
      });
      return permissions.slice(0, limits.max_resource_permissions);
    }
    return permissions;
  } catch (error) {
    // Log but don't fail - ID-level permissions are optional
    log.error('Failed to evaluate ID-level permissions', { grant }, error as Error);
    return [];
  }
}

async function resolveTrustedSubjectAccountRoute(
  c: Context<{ Bindings: Env }>,
  subject: string
): Promise<Response | null> {
  try {
    await resolveAccountDataContextFromHono(c, subject);
    return null;
  } catch (error) {
    const code = error instanceof Error ? error.message : 'account_data_route_unavailable';
    getLogger(c).module('TOKEN').warn('Token subject account route resolution failed', {
      error: code,
    });
    if (code === 'account_data_route_not_found') {
      return oauthError(
        c,
        'invalid_grant',
        'The provided authorization grant is invalid, expired, or revoked',
        400
      );
    }
    return oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503);
  }
}

const CONSENT_WITHDRAWN_DESCRIPTION =
  'The provided authorization grant is invalid, expired, or revoked';

/**
 * The user's consent withdrawals for the client (generation and time), read from the user's
 * account database `core` with one keyed query. Read before a one-time credential is consumed, so
 * a failed read leaves the request retryable. A read failure throws.
 */
function readConsentWithdrawal(
  core: DatabaseAdapter,
  input: { tenantId: string; userId: string; clientId: string }
): Promise<OAuthClientConsentRevocationState> {
  return findOAuthClientConsentRevocation(core, input);
}

/**
 * Tokens of a code grant that this request signed but will not return: revoked directly
 * (`revoke`, whose failure is logged) and, independently in authority mode, abandoned to the
 * code store (`abandonIssuedTokensRpc`), which keeps them as pending obligations its alarm
 * settles. An error is logged only when neither took them.
 */
async function abandonCodeIssuance(
  c: Context<{ Bindings: Env }>,
  input: {
    mode: 'authority' | 'legacy';
    codeStub: unknown;
    obligations: RegisterIssuedTokensV2Request;
    metric: string;
    reason: string;
    revoke: () => Promise<boolean>;
  }
): Promise<void> {
  const log = getLogger(c).module('TOKEN');
  let revoked = false;
  try {
    revoked = await input.revoke();
  } catch (error) {
    log.error('Failed to revoke tokens that will not be returned', {}, error as Error);
  }
  const handOff =
    input.mode === 'authority'
      ? await handOffCodeObligations(input.codeStub, input.obligations)
      : null;
  const fields = {
    metric: input.metric,
    reason: input.reason,
    revoked,
    ...(handOff ? { handOff } : {}),
  };
  if (!revoked && handOff !== 'held') {
    log.error('Tokens abandoned without a revocation or an obligation', fields);
  } else {
    log.warn('Tokens abandoned before issuance', fields);
  }
}

/**
 * Confirm a family just created under consent generation `generation` was not withdrawn while it
 * was being created: the withdrawal may have revoked the indexed families before this one existed.
 * When the generation has moved on, or cannot be read, exactly this family is revoked (by the JWT
 * ID it was issued with, so a family issued since is left alone).
 */
async function confirmFamilyConsentGeneration(
  c: Context<{ Bindings: Env }>,
  core: DatabaseAdapter,
  input: {
    tenantId: string;
    userId: string;
    clientId: string;
    generation: number;
    familyJti: string;
  }
): Promise<'confirmed' | 'withdrawn' | 'unavailable'> {
  const log = getLogger(c).module('TOKEN');
  let outcome: 'confirmed' | 'withdrawn' | 'unavailable';
  try {
    outcome =
      (await readConsentWithdrawal(core, input)).generation === input.generation
        ? 'confirmed'
        : 'withdrawn';
  } catch (error) {
    log.error('Failed to confirm the consent generation of a new family', {}, error as Error);
    outcome = 'unavailable';
  }
  if (outcome === 'confirmed') return outcome;
  try {
    await refreshFamilyRpcByJti(
      c.env,
      input.clientId,
      input.familyJti,
      input.tenantId
    ).revokeFamilyIfFirstJtiRpc(input.userId, input.familyJti, 'consent_revoked');
  } catch (error) {
    // Its recorded generation keeps the family refused; revoking it only ends it sooner.
    log.warn('Failed to revoke a refresh token family of a withdrawn consent', {
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
  }
  return outcome;
}

/**
 * The OAuth error for a family confirmFamilyConsentGeneration did not confirm, else null. The
 * grant behind it (a code, a reserved device code or CIBA request) is consumed by then, so a retry
 * cannot succeed: an unreadable generation is refused like a withdrawn one, not as retryable, and
 * the client starts the authorization again.
 */
function familyConsentGenerationError(
  c: Context<{ Bindings: Env }>,
  outcome: 'confirmed' | 'withdrawn' | 'unavailable'
): Response | null {
  if (outcome === 'confirmed') return null;
  return outcome === 'unavailable'
    ? oauthError(
        c,
        'invalid_grant',
        'The authorization grant could not be confirmed; start the authorization again',
        400
      )
    : oauthError(c, 'invalid_grant', CONSENT_WITHDRAWN_DESCRIPTION, 400);
}

/** The ID token release steps (identity mapping, claim release consent) as this endpoint runs them. */
function idTokenReleaseContext(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string,
  clientMetadata: ClientMetadata
): IDTokenReleaseContext {
  return {
    env: c.env,
    adapter: createAuthContextFromHono(c, tenantId).coreAdapter,
    tenantId,
    clientId,
    clientMetadata,
    waitUntil: getWaitUntilFromContext(c),
    // The user's attributes an identity mapping reads, the same whatever this grant's scope or
    // claims request puts in the ID token.
    loadUserAttributes: async (userId, names) => {
      const claimNames = standardUserAttributeNames(names);
      if (claimNames.length === 0) return null;
      return readAttributesOncePerRequest(
        c.req.raw,
        `${tenantId}\u0000${userId}\u0000${claimNames.join(',')}`,
        async () => {
          const user = await loadOIDCClaimsUser(
            c,
            tenantId,
            userId,
            createPIIContextFromHono(c, tenantId),
            claimNames
          );
          if (!user) return null;
          const claims = buildStandardUserClaims(user);
          return Object.fromEntries(claimNames.map((name) => [name, claims[name]]));
        }
      );
    },
    log: getLogger(c).module('TOKEN'),
  };
}

function idTokenReleaseFailureResponse(
  c: Context<{ Bindings: Env }>,
  failure: IDTokenReleaseFailure
): Response {
  return oauthError(c, failure.error, failure.description, failure.status);
}

/**
 * The answer to a refresh whose identity mapping failed: a mapping that now refuses to issue the
 * sub (a block, a setting, a mismatch) ends the grant (the user authenticates again), while a
 * failure of the infrastructure (a salt, key or lookup) stays the server's. Any other failure is
 * answered as it is.
 */
function refreshMappingFailureResponse(
  c: Context<{ Bindings: Env }>,
  failure: IDTokenReleaseFailure,
  response: Response
): Response {
  if (failure.kind !== 'invalid_mapping') return response;
  return failure.infrastructure
    ? oauthError(c, 'server_error', 'The subject of the tokens could not be derived', 500)
    : oauthError(
        c,
        'invalid_grant',
        'The subject of the tokens can no longer be issued; the user must authenticate again',
        400
      );
}

/**
 * The sub the app receives for the user in its ID, access and refresh tokens (a pairwise app's, or
 * what its identity mapping issues), with no openid scope needed. A failure (no sector, no salt,
 * an unusable mapping) is the server's: no token is issued with the user's id in its place.
 */
async function deriveIssuedSubject(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string,
  clientMetadata: ClientMetadata,
  accountUserId: string
): Promise<
  { ok: true; sub: string } | { ok: false; response: Response; failure: IDTokenReleaseFailure }
> {
  const derived = await deriveIssuedSubjectCore(
    idTokenReleaseContext(c, tenantId, clientId, clientMetadata),
    accountUserId
  );
  return derived.ok
    ? derived
    : {
        ok: false,
        response: idTokenReleaseFailureResponse(c, derived.failure),
        failure: derived.failure,
      };
}

/**
 * An access token issued before `token_use` existed (#381) to a client or admin principal:
 * a JWT ID, no `token_use`, and the claims the principal's issuance path signed then and still
 * signs (`client:<client_id>`; `machine:<actor_id>` with actor_type machine; `admin_user:<id>`
 * with its Agent Grant and actor mode). Its sub is in a non-account namespace, which no account
 * id can be (account ids are generated: nanoid alphabet or UUID, never a `:`), so it is not
 * resolved or admitted as an account.
 */
function legacyNonAccountPrincipal(payload: Record<string, unknown>): boolean {
  return (
    payload.token_use === undefined &&
    typeof payload.jti === 'string' &&
    payload.jti.length > 0 &&
    nonAccountPrincipalKind({ ...payload, token_use: 'access' }) !== null
  );
}

/**
 * Which account a Token Exchange source (subject or actor) names, given the user id it opened to;
 * the one rule for both, so they cannot diverge. A tenant account → `account`. An externally
 * asserted subject (no sealed reference) with no lookup entry and no authentication state was
 * never an account → `external_never_account`; one that was (deleted) is refused. Otherwise a
 * missing account is refused, and a failed read is `unavailable`. Only the subject's resolution
 * caches its account on the request; an actor's never replaces it.
 */
async function resolveExchangeSourceAccount(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  input: {
    userId: string;
    external: boolean;
    hasReference: boolean;
    role: 'subject' | 'actor';
    payload: Record<string, unknown>;
  }
): Promise<ExchangeSource | { kind: 'refused' } | { kind: 'unavailable' }> {
  if (legacyNonAccountPrincipal(input.payload)) return { kind: 'none' };
  const log = getLogger(c).module('TOKEN');
  try {
    if (input.role === 'subject') {
      // The subject is the request's account: cached on the request, as the handler reads it on.
      await resolveAccountDataContextFromHono(c, input.userId);
    } else {
      // The actor is another account: resolved by explicit arguments, never cached on the
      // request (the request's account stays the subject's).
      await resolveAccountDataContext(c.env, { tenantId, accountId: input.userId });
    }
    return { kind: 'account', userId: input.userId };
  } catch (error) {
    const code = error instanceof Error ? error.message : 'account_data_route_unavailable';
    log.warn(`Token exchange ${input.role} account route resolution failed`, { error: code });
    const noAccount =
      code === 'account_data_route_not_found' || code === 'account_data_account_id_invalid';
    if (noAccount && input.external && !input.hasReference) {
      let lifecycle: string | null = null;
      if (code === 'account_data_route_not_found') {
        try {
          lifecycle = (await readAccountAuthenticationState(c.env, tenantId, input.userId))
            .lifecycle;
        } catch (stateError) {
          if (
            !(stateError instanceof Error) ||
            stateError.message !== 'session_revocation_identity_invalid'
          ) {
            log.error(
              `Failed to read the authentication state of a token exchange ${input.role}`,
              {},
              stateError as Error
            );
            return { kind: 'unavailable' };
          }
        }
      }
      return lifecycle !== null
        ? { kind: 'refused' }
        : { kind: 'external_never_account', userId: input.userId };
    }
    if (noAccount || code === 'lookup_destination_revalidation_failed') return { kind: 'refused' };
    return { kind: 'unavailable' };
  }
}

/**
 * Whether a user token (a subject or actor token of a Token Exchange) is refused for the requesting
 * app, because exchanging it would hand over an identifier the requester must not have:
 * - a token issued to a pairwise app carries the sealed account reference, and one without (issued
 *   before it did) has the user's id as its sub: refused, whoever presents it;
 * - a token issued to another app is that app's identifier for the user (when it carries the
 *   reference), or the user's id: refused when the requester is pairwise, when the token carries
 *   a reference, or when the requester would be given a sub other than the user's id.
 * A token issued to another app that cannot be read (deleted) is refused: whether its tokens carried
 * a reference is not known.
 */
async function userTokenRefusedForRequester(
  c: Context<{ Bindings: Env }>,
  input: {
    requester: ClientMetadata;
    requesterId: string;
    issuerClientId: string | undefined;
    hasReference: boolean;
    accountUserId: string;
  }
): Promise<boolean> {
  const { requester, requesterId, hasReference, accountUserId } = input;
  const issuerClientId = input.issuerClientId ?? requesterId;
  const sameApp = issuerClientId === requesterId;
  const issuer = sameApp ? requester : await getClientCached(c, c.env, issuerClientId);
  // Another app that cannot be read (deleted): whether its tokens carry a reference is unknown.
  if (!issuer) return true;
  if (!hasReference && issuer.subject_type === 'pairwise') return true;
  if (sameApp) return false;
  if (hasReference || requester.subject_type === 'pairwise') return true;
  const requesterSub = await deriveIssuedSubject(
    c,
    getTenantIdFromContext(c),
    requesterId,
    requester,
    accountUserId
  );
  return !requesterSub.ok || requesterSub.sub !== accountUserId;
}

/**
 * The sub and sealed account reference an access or refresh token carries (issuedSubjectClaims).
 * The reference is bound to `consentClientId`, the client whose consent the token is granted under.
 */
async function sealedTokenSubject(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  consentClientId: string,
  issuedSub: string,
  accountUserId: string
): Promise<
  | { ok: true; claims: { sub: string; authrim_subject_ref?: string } }
  | { ok: false; response: Response }
> {
  try {
    return {
      ok: true,
      claims: await issuedSubjectClaims(
        c.env,
        { tenantId, clientId: consentClientId },
        issuedSub,
        accountUserId
      ),
    };
  } catch (error) {
    getLogger(c)
      .module('TOKEN')
      .error(
        error instanceof IDTokenSubjectReferenceUnavailableError
          ? 'The token subject is not the user id but its account reference cannot be sealed'
          : 'Failed to seal the token subject reference',
        { clientId: consentClientId },
        error as Error
      );
    return {
      ok: false,
      response: oauthError(c, 'server_error', 'Failed to issue the token', 500),
    };
  }
}

async function applyOIDCIdentityMappingToIDTokenClaims(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string,
  clientMetadata: ClientMetadata,
  claims: Record<string, unknown>,
  grantedScopes?: string[],
  carries?: IDTokenClaimsCarried
): Promise<
  | { ok: true; claims: Record<string, unknown>; optional: Set<string> }
  | { ok: false; response: Response; failure: IDTokenReleaseFailure }
> {
  const mapped = await mapIDTokenClaims(
    idTokenReleaseContext(c, tenantId, clientId, clientMetadata),
    claims,
    grantedScopes,
    carries
  );
  return mapped.ok
    ? { ok: true, claims: mapped.claims, optional: mapped.optional }
    : {
        ok: false,
        response: idTokenReleaseFailureResponse(c, mapped.failure),
        failure: mapped.failure,
      };
}

/**
 * Hold an ID token's claims to the information release approval its grant carries
 * (information-release-consent.ts). The claims returned are the ones to sign.
 */
function enforceOIDCAttributeReleaseConsentForIDTokenClaims(
  c: Context<{ Bindings: Env }>,
  clientMetadata: ClientMetadata,
  approval: readonly string[] | null,
  claims: Record<string, unknown>,
  optional: ReadonlySet<string>
): { ok: true; claims: Record<string, unknown> } | { ok: false; response: Response } {
  const released = enforceIDTokenAttributeRelease(
    { clientId: clientMetadata.client_id, log: getLogger(c).module('TOKEN') },
    approval,
    claims,
    optional
  );
  return released.ok
    ? { ok: true, claims: released.claims }
    : { ok: false, response: idTokenReleaseFailureResponse(c, released.failure) };
}

/**
 * The information release a grant that does not go through the consent screen carries (device
 * flow, CIBA, native SSO): the automatic approval (a trusted app, or one that does not ask), else
 * the person's last decision on the app unless it asks every time (information-release-consent.ts).
 * Throws when it cannot be read.
 */
async function releaseApprovalForGrantWithoutScreen(
  c: Context<{ Bindings: Env }>,
  account: DatabaseAdapter,
  clientMetadata: ClientMetadata,
  userId: string,
  consentGeneration: number
): Promise<string[] | null> {
  const tenantId = getTenantIdFromContext(c);
  const setting = readInformationReleaseConsentSetting(clientMetadata.information_release_consent);
  const trust = await resolveClientTrustPolicy(
    createAuthContextFromHono(c, tenantId).coreAdapter,
    tenantId,
    'oidc_client',
    clientMetadata.client_id
  );
  const trusted = trust !== null && (trust.trusted || trust.skip_authorization_consent);
  const record =
    trusted || !setting.enabled
      ? null
      : await findReleaseConsentRecord(account, {
          tenantId,
          userId,
          clientId: clientMetadata.client_id,
          consentGeneration,
        });
  return releaseApprovalWithoutScreen(setting, record, trusted);
}

type DPoPValidationResult = Awaited<ReturnType<typeof validateDPoPProof>>;

type DPoPNoncePolicy = {
  enabled: boolean;
  source: 'client' | 'resource' | 'tenant' | 'default';
};

function generateDPoPNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);

  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]/g, '');
}

function getBooleanSetting(record: unknown, key: string): boolean | undefined {
  if (!record || typeof record !== 'object') {
    return undefined;
  }

  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'boolean' ? value : undefined;
}

function getRecordSetting(record: unknown, key: string): Record<string, unknown> | undefined {
  if (!record || typeof record !== 'object') {
    return undefined;
  }

  const value = (record as Record<string, unknown>)[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function resolveDPoPNoncePolicy(
  c: Context<{ Bindings: Env }>,
  options: {
    clientMetadata?: ClientMetadata | null;
    resources?: string[];
  } = {}
): Promise<DPoPNoncePolicy> {
  const clientOverride =
    getBooleanSetting(options.clientMetadata, 'dpop_nonce_enabled') ??
    getBooleanSetting(options.clientMetadata, 'dpop_nonce_required');
  if (clientOverride !== undefined) {
    return { enabled: clientOverride, source: 'client' };
  }

  // Settings that cannot be read keep the nonce required (the default).
  let securitySettings: Record<string, unknown> | undefined;
  try {
    const settings = await getProtocolSettingsCached(c, c.env, {
      clientId: options.clientMetadata?.client_id,
      sections: ['security'],
    });
    securitySettings = settings.security as Record<string, unknown>;
  } catch {
    securitySettings = undefined;
  }

  const resourceOverrides = getRecordSetting(securitySettings, 'dpop_nonce_resource_overrides');
  if (resourceOverrides && options.resources) {
    for (const resource of options.resources) {
      const resourceOverride = getBooleanSetting(resourceOverrides, resource);
      if (resourceOverride !== undefined) {
        return { enabled: resourceOverride, source: 'resource' };
      }
    }
  }

  const tenantOverride = getBooleanSetting(securitySettings, 'dpop_nonce_enabled');
  if (tenantOverride !== undefined) {
    return { enabled: tenantOverride, source: 'tenant' };
  }

  return { enabled: true, source: 'default' };
}

async function dpopValidationErrorResponse(
  c: Context<{ Bindings: Env }>,
  dpopValidation: DPoPValidationResult,
  options: {
    fallbackError?: string;
    fallbackDescription?: string;
    clientMetadata?: ClientMetadata | null;
    resources?: string[];
  } = {}
): Promise<Response> {
  const error = dpopValidation.error || options.fallbackError || 'invalid_dpop_proof';
  const errorDescription =
    dpopValidation.error_description || options.fallbackDescription || 'DPoP validation failed';

  if (error !== 'use_dpop_nonce') {
    return oauthError(c, error, errorDescription, 400);
  }

  const policy = await resolveDPoPNoncePolicy(c, {
    clientMetadata: options.clientMetadata,
    resources: options.resources,
  });
  if (!policy.enabled) {
    return oauthError(c, options.fallbackError || 'invalid_dpop_proof', errorDescription, 400);
  }

  const response = oauthError(c, 'use_dpop_nonce', errorDescription, 400);
  response.headers.set('DPoP-Nonce', generateDPoPNonce());
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Pragma', 'no-cache');
  return response;
}

/**
 * The path DPoP `critical_only` is judged on: the one the router dispatched on, so an escaped
 * spelling (`/%74oken`) cannot look uncritical. A malformed percent escape is not repaired into a
 * path (see hasMalformedPercentEscape): it is judged as the token endpoint, the strictest case.
 */
function dpopRequestPath(c: Context<{ Bindings: Env }>): string {
  return hasMalformedPercentEscape(c.req.url) ? '/token' : c.req.path;
}

export async function isDPoPRequiredForTokenRequest(
  c: Context<{ Bindings: Env }>,
  clientMetadata: ClientMetadata
): Promise<boolean> {
  let fapiRequiresDpop = false;
  let tenantRequiresDpop = false;
  try {
    const [{ fapi }, requirements] = await Promise.all([
      getProtocolSettingsCached(c, c.env, {
        clientId: clientMetadata.client_id,
        keys: FAPI_TOKEN_SETTINGS,
      }),
      resolveAppSecurityRequirements(
        c.env,
        (clientMetadata.tenant_id as string) || getTenantIdFromContext(c),
        clientMetadata.client_id
      ),
    ]);
    fapiRequiresDpop = Boolean(fapi.requireDpop || (fapi.enabled && fapi.requireDpop !== false));
    // security.dpop_bound_access_tokens: the tenant (or app) binds every access token to DPoP.
    tenantRequiresDpop = requirements.dpopBoundAccessTokens;
  } catch (error) {
    getLogger(c)
      .module('TOKEN')
      .error('Failed to load FAPI settings for DPoP', {}, error as Error);
    throw new SecurityProfileSettingsUnavailableError();
  }

  const requestPath = dpopRequestPath(c);
  const clientRequiresDpop = isDPoPRequiredForRequest(
    (clientMetadata.dpop_mode as DPoPMode) || 'disabled',
    requestPath,
    Boolean(clientMetadata.dpop_bound_access_tokens)
  );

  return fapiRequiresDpop || tenantRequiresDpop || clientRequiresDpop;
}

async function resolveClientAssertionValidationOptions(
  c: Context<{ Bindings: Env }>,
  clientId: string
): Promise<ClientAssertionValidationOptions | undefined> {
  let fapiEnabled: boolean;
  try {
    // FAPI can be set per client, so read the settings as they apply to this client.
    const { fapi } = await getProtocolSettingsCached(c, c.env, {
      clientId,
      keys: FAPI_TOKEN_SETTINGS,
    });
    fapiEnabled = fapi.enabled === true;
  } catch {
    throw new SecurityProfileSettingsUnavailableError();
  }
  if (!fapiEnabled) {
    return undefined;
  }

  return {
    audiencePolicy: 'issuer-only',
    issuer: getRequestIssuer(c),
    allowedAlgorithms: [...FAPI2_MESSAGE_SIGNING_ALGS],
    clockSkewSeconds: 60,
  };
}

/**
 * A wallet's client attestation at the token endpoint (HAIP, attest_jwt_client_auth). When the
 * request carries attestation headers they are verified against the tenant's wallet allowlist for
 * the client the request names; otherwise nothing is presented and the client's registered method
 * decides (a wallet client then fails it, since only an attestation authenticates one).
 */
async function authenticateTokenWallet(
  c: Context<{ Bindings: Env }>,
  clientMetadata: ClientMetadata
): Promise<
  { presented: false } | { presented: true; response?: Response; instanceKeyThumbprint?: string }
> {
  const headers = { get: (name: string) => c.req.header(name) ?? null };
  if (!hasWalletAttestationHeaders(headers)) return { presented: false };
  const wallet = await authenticateWalletClient({
    env: c.env,
    tenantId: getTenantIdFromContext(c),
    headers,
    issuer: getRequestIssuer(c),
    clientId: clientMetadata.client_id,
  });
  if (wallet.ok) {
    // The attested instance key: an end-user wallet grant must be redeemed by the instance that
    // pushed the request. (Mocks and older verifiers may not return one.)
    const { instanceKeyThumbprint } = wallet as { instanceKeyThumbprint?: unknown };
    return {
      presented: true,
      ...(typeof instanceKeyThumbprint === 'string' && instanceKeyThumbprint !== ''
        ? { instanceKeyThumbprint }
        : {}),
    };
  }
  moduleLogger.warn('Wallet attestation refused', { reason: wallet.error });
  return {
    presented: true,
    response:
      wallet.error === 'wallet_allowlist_unavailable'
        ? oauthError(c, 'temporarily_unavailable', 'Client authentication is unavailable', 503)
        : oauthError(c, 'invalid_client', 'Client authentication failed', 401),
  };
}

/**
 * What the token endpoint asks the code store to check about a code's subject and wallet grant.
 * Ordinary clients: an end user's code, no grants. Wallets: the enabled grants, the presented
 * instance key, and the single subject type while the enabled grants share one.
 */
function walletConsumeExpectations(
  walletClient: boolean,
  presentedInstanceKeyThumbprint: string | undefined
): {
  expectedSubjectType?: 'end_user' | 'admin_user';
  expectedGrants?: ExpectedWalletGrant[];
  presentedWalletInstanceKeyThumbprint?: string;
} {
  if (!walletClient) return { expectedSubjectType: 'end_user' };
  const grants = enabledWalletGrants();
  const subjectTypes = new Set(grants.map((grant) => grant.subjectType));
  return {
    ...(subjectTypes.size === 1 ? { expectedSubjectType: [...subjectTypes][0] } : {}),
    expectedGrants: grants.map(({ scope, subjectType, purpose }) => ({
      scope,
      subjectType,
      purpose,
    })),
    ...(presentedInstanceKeyThumbprint !== undefined
      ? { presentedWalletInstanceKeyThumbprint: presentedInstanceKeyThumbprint }
      : {}),
  };
}

async function resolveTokenClientAuthenticationPolicy(
  c: Context<{ Bindings: Env }>,
  clientMetadata: ClientMetadata,
  clientAssertion: string | undefined,
  clientAssertionType: string | undefined,
  presentation: {
    basic: boolean;
    clientSecretPost: boolean;
    attestation?: boolean;
  }
): Promise<
  | { ok: true; assertionOptions: ClientAssertionValidationOptions | undefined }
  | { ok: false; response: Response }
> {
  const assertionOptions = await resolveClientAssertionValidationOptions(
    c,
    clientMetadata.client_id
  );
  if (!assertionOptions) {
    const methodValidation = validateRegisteredClientAuthenticationMethod(clientMetadata, {
      ...presentation,
      clientAssertion: Boolean(clientAssertion),
      clientAssertionType,
    });
    if (!methodValidation.valid) {
      return {
        ok: false,
        response: oauthError(c, 'invalid_client', methodValidation.errorDescription, 401),
      };
    }
    return { ok: true, assertionOptions };
  }

  const grantTypes = clientMetadata.grant_types;
  const isCIBAClient = Array.isArray(grantTypes)
    ? grantTypes.includes('urn:openid:params:grant-type:ciba')
    : grantTypes === 'urn:openid:params:grant-type:ciba';
  const effectiveAssertionOptions = isCIBAClient
    ? { ...assertionOptions, audiencePolicy: 'endpoint-or-issuer' as const }
    : assertionOptions;

  if (
    clientMetadata.token_endpoint_auth_method !== 'private_key_jwt' ||
    !clientAssertion ||
    clientAssertionType !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    return {
      ok: false,
      response: oauthError(
        c,
        'invalid_client',
        'The active FAPI profile requires private_key_jwt client authentication',
        401
      ),
    };
  }

  const methodValidation = validateRegisteredClientAuthenticationMethod(clientMetadata, {
    ...presentation,
    clientAssertion: Boolean(clientAssertion),
    clientAssertionType,
  });
  if (!methodValidation.valid) {
    return {
      ok: false,
      response: oauthError(c, 'invalid_client', methodValidation.errorDescription, 401),
    };
  }

  return { ok: true, assertionOptions: effectiveAssertionOptions };
}

// ===== Module-level Logger for Helper Functions =====
// Used by functions that don't have access to Hono Context
const moduleLogger = createLogger().module('TOKEN');

type AccessTokenScopedPermission = {
  permission: string;
  scope_type: 'tenant' | 'group' | 'resource';
  scope_target: string;
};

// ===== Key Caching for Performance Optimization =====
// Per-tenant Map cache for signing keys (avoids expensive RSA key import on every request)
// Security considerations:
// - Private key remains in Worker memory (same security boundary as DO)
// - TTL limits exposure window if key is rotated
// - KV version check detects cross-worker emergency rotations
const KEY_CACHE_TTL = 30 * 60 * 1000; // 30 minutes - safe with 24h rotation overlap
const MAX_TENANT_KEY_CACHE_ENTRIES = 128;
const signingKeyCache = createSigningKeyCache({
  ttlMs: KEY_CACHE_TTL,
  maxEntries: MAX_TENANT_KEY_CACHE_ENTRIES,
});

// ===== JWKS (Public Key) Caching for Refresh Token Verification =====
// Per-tenant Map cache for JWKS (avoids KeyManager DO hop on every refresh token request)
//
// ARCHITECTURE OPTIMIZATION (issue #DO-bottleneck):
// - Priority 1: Use PUBLIC_JWK_JSON env variable if available (DO access = 0)
// - Priority 2: Fall back to per-tenant KeyManager DO if env not set
//
// Security considerations:
// - Public keys only (no security risk if exposed)
// - Short TTL ensures timely rotation detection
// - kid mismatch triggers IMMEDIATE re-fetch (supports emergency rotation with overlap=0)
// - Normal rotation (overlap 5-10 min) keeps old keys in JWKS during overlap period
interface CachedJWKS {
  keys: Map<string, CryptoKey>; // kid → CryptoKey
  fetchedAt: number;
  source: 'env' | 'do'; // Track where keys came from
}
const cachedJWKSMap = new Map<string, CachedJWKS>(); // tenantId → CachedJWKS
const JWKS_CACHE_TTL = 0; // Verification keys must reflect emergency revocation immediately.

/**
 * The key that signed a token Authrim issued, by its parsed header: an RS256 token (access,
 * refresh, or an RS256 ID token) from the cached JWKS; with `idToken`, an ID token signed with
 * another algorithm Authrim signs ID tokens with, from the tenant's OIDC keys. The algorithm
 * returned is the only one the signature is then verified with.
 */
async function getIssuedTokenVerificationKey(
  env: Env,
  tenantId: string,
  token: string,
  header: { alg?: unknown; kid?: unknown },
  options: { idToken: boolean }
): Promise<{ key: CryptoKey; algorithm: OIDCSigningAlgorithm }> {
  if (header.alg === undefined || header.alg === 'RS256') {
    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    return { key: await getVerificationKeyFromJWKS(env, tenantId, kid), algorithm: 'RS256' };
  }
  if (!options.idToken) throw new Error('Unsupported token signing algorithm');
  return importIssuedTokenKey(await getIssuedIDTokenKeys(env, tenantId), token);
}

/**
 * Get verification key from JWKS with caching
 *
 * ARCHITECTURE OPTIMIZATION (DO Bottleneck Fix):
 * 1. Priority 1: Use PUBLIC_JWK_JSON env variable (zero DO access)
 * 2. Priority 2: Fall back to KeyManager DO only if env not configured
 *
 * Performance optimization: Caches imported CryptoKeys to avoid:
 * 1. KeyManager DO hop on every refresh token request (when using DO fallback)
 * 2. Expensive RSA key import (importJWK takes 5-7ms)
 *
 * Security considerations:
 * - Public keys only (no security risk if exposed)
 * - TTL aligned with signing key cache (5 minutes)
 * - kid mismatch triggers IMMEDIATE re-fetch (supports emergency rotation with overlap=0)
 * - Normal rotation (overlap 5-10 min) keeps old keys in JWKS during overlap period
 *
 * Emergency Rotation Support:
 * - When kid mismatch detected, cache is invalidated immediately
 * - If using env-based JWKS, rotation requires redeployment or env update
 * - If using DO-based JWKS, rotation is automatic via KeyManager
 *
 * @param env - Environment bindings
 * @param kid - Key ID from JWT header (optional, uses first key if not specified)
 * @returns CryptoKey for verification
 */
async function getVerificationKeyFromJWKS(
  env: Env,
  tenantId: string,
  kid?: string
): Promise<CryptoKey> {
  // The same source signing uses. Neither PUBLIC_JWK_JSON nor the KeyManager stands in for it.
  if (env.KEY_RUNTIME_PORTS) {
    return getRs256VerificationKeyFromPorts(env.KEY_RUNTIME_PORTS, tenantId, {
      kid,
      importPublicKey: async (jwk, algorithm) => (await importJWK(jwk, algorithm)) as CryptoKey,
    });
  }

  const now = Date.now();
  let cachedJWKS = cachedJWKSMap.get(tenantId) ?? null;

  // Check if cache is valid and contains the requested kid
  if (cachedJWKS && now - cachedJWKS.fetchedAt < JWKS_CACHE_TTL) {
    // If kid specified, look for it in cache
    if (kid) {
      const cachedKey = cachedJWKS.keys.get(kid);
      if (cachedKey) {
        return cachedKey;
      }
      // kid not in cache - EMERGENCY ROTATION detected!
      // Immediately invalidate cache and re-fetch
      moduleLogger.warn('kid not found in cache, forcing re-fetch (possible emergency rotation)', {
        kid,
        source: cachedJWKS.source,
        action: 'JWKS',
      });
      cachedJWKS = null; // Force cache invalidation
      cachedJWKSMap.delete(tenantId);
    } else {
      // No kid specified, return first cached key
      const firstKey = cachedJWKS.keys.values().next().value;
      if (firstKey) {
        return firstKey;
      }
    }
  }

  // ===== PRIORITY 1: Use PUBLIC_JWK_JSON environment variable (DO access = 0) =====
  // This eliminates the KeyManager DO bottleneck for verification
  if (env.PUBLIC_JWK_JSON) {
    try {
      const publicJwk = JSON.parse(env.PUBLIC_JWK_JSON) as { kid?: string; [key: string]: unknown };
      const keyKid = publicJwk.kid || 'default';
      const importedKey = (await importJWK(publicJwk, 'RS256')) as CryptoKey;

      // Build single-key cache from env
      const envKeys = new Map<string, CryptoKey>();
      envKeys.set(keyKid, importedKey);

      setBoundedMapEntry(
        cachedJWKSMap,
        tenantId,
        {
          keys: envKeys,
          fetchedAt: now,
          source: 'env',
        },
        MAX_TENANT_KEY_CACHE_ENTRIES
      );

      // If kid is specified and doesn't match env key, we have a problem
      // This means rotation happened but env wasn't updated
      if (kid && kid !== keyKid) {
        moduleLogger.warn(
          'Token kid does not match env PUBLIC_JWK_JSON kid - env needs update or falling back to DO',
          {
            tokenKid: kid,
            envKid: keyKid,
            action: 'JWKS',
          }
        );
        // Fall through to DO fallback below
      } else {
        moduleLogger.debug('Using PUBLIC_JWK_JSON (DO access=0)', { kid: keyKid, action: 'JWKS' });
        return importedKey;
      }
    } catch (err) {
      moduleLogger.error(
        'Failed to parse PUBLIC_JWK_JSON, falling back to KeyManager DO',
        { action: 'JWKS' },
        err as Error
      );
      // Fall through to DO fallback
    }
  }

  // ===== PRIORITY 2: Fall back to KeyManager DO =====
  // Only used when PUBLIC_JWK_JSON is not configured or doesn't match kid
  if (!env.KEY_MANAGER) {
    throw new Error('KEY_MANAGER binding not available and PUBLIC_JWK_JSON not configured');
  }

  moduleLogger.debug('Fetching from KeyManager DO', { kid: kid || 'any', action: 'JWKS' });

  const keyManagerId = env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
  const keyManager = env.KEY_MANAGER.get(keyManagerId);

  // Use RPC to get all public keys
  const keys = await keyManager.getAllPublicKeysRpc();

  // Import all keys and build cache
  const newKeys = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    const keyKid = (jwk as { kid?: string }).kid || 'default';
    try {
      const importedKey = (await importJWK(jwk, 'RS256')) as CryptoKey;
      newKeys.set(keyKid, importedKey);
    } catch (err) {
      moduleLogger.error('Failed to import key', { kid: keyKid, action: 'JWKS' }, err as Error);
    }
  }

  if (newKeys.size === 0) {
    throw new Error('No valid keys in JWKS');
  }

  // Update per-tenant cache
  setBoundedMapEntry(
    cachedJWKSMap,
    tenantId,
    {
      keys: newKeys,
      fetchedAt: now,
      source: 'do',
    },
    MAX_TENANT_KEY_CACHE_ENTRIES
  );

  // Return requested key or first key
  if (kid) {
    const requestedKey = newKeys.get(kid);
    if (requestedKey) {
      return requestedKey;
    }
    // After fetching from DO, kid still not found = token signed with revoked key
    // SECURITY: Do not expose kid value in error to prevent key enumeration
    throw new Error('Signing key not found or has been revoked');
  }

  // Return first key
  return newKeys.values().next().value as CryptoKey;
}

/**
 * Response from AuthCodeStore Durable Object
 */
interface AuthCodeStoreResponse {
  userId: string;
  scope: string;
  redirectUri: string;
  nonce?: string;
  state?: string;
  createdAt?: number;
  consentGeneration?: number; // The user's consent withdrawal generation when the code was granted
  releaseApproval?: unknown; // The claim names its information release was approved for
  claims?: string; // JSON string of claims parameter
  claimsRequestProtected?: boolean;
  authTime?: number;
  acr?: string;
  amr?: string[];
  pushedSignedRequest?: boolean; // Pushed (PAR) with a signed request object (FAL3)
  aal?: string; // The AAL the authentication reached (assurance enabled when issued)
  assuranceAcr?: string; // The acr of that AAL, for access tokens
  assuranceAmr?: string[]; // The methods proven (none merely registered), for access tokens
  cHash?: string; // OIDC c_hash for hybrid flows
  dpopJkt?: string; // DPoP JWK thumbprint (RFC 9449)
  sid?: string; // OIDC Session Management: Session ID for RP-Initiated Logout
  sessionId?: string; // Internal OP session storage key
  authorizationDetails?: string; // RFC 9396: Rich Authorization Requests (JSON string)
  subjectType?: 'end_user' | 'admin_user'; // Whose sign-in produced the code
  authorizationServer?: string;
  // Wallet grants (phase 1B): all absent on a code of any other kind.
  purpose?: WalletGrantPurpose;
  walletInstanceKeyThumbprint?: string;
  claimsDigest?: string;
  claimsDigestKeyGeneration?: number;
  policyRevision?: number;
  consentId?: string;
  // A0 authority: what the consume observed, and the code's stored bound (absent before A0).
  outcome?: 'consumed' | 'replay';
  bound?: unknown;
  // Present when replay attack is detected (RFC 6749 Section 4.1.2)
  replayAttack?: {
    accessTokenJti?: string;
    refreshTokenJti?: string;
  };
}

/**
 * Get signing key from KeyManager with caching
 * If no active key exists, generates a new one
 *
 * Performance optimization:
 * 1. Caches the imported CryptoKey to avoid expensive RSA key import (5-7ms)
 * 2. Uses kid mismatch trigger: Only fetches from DO when:
 *    - No cache exists (cold start)
 *    - TTL expired (safety refresh)
 *    - kid mismatch (key rotation detected from incoming token)
 *
 * This dramatically reduces DO access under high load where many isolates
 * start simultaneously - each isolate only needs ONE initial DO call,
 * then serves from cache until TTL expires or key rotates.
 *
 * @param env - Environment bindings
 * @param expectedKid - Optional kid from incoming token. If provided and matches cache, skip TTL check.
 */
function getSigningKeyFromKeyManager(
  env: Env,
  tenantId: string,
  expectedKid?: string,
  algorithm: OIDCSigningAlgorithm = 'RS256'
): Promise<{ privateKey: CryptoKey; kid: string }> {
  return getTenantSigningKey(env, tenantId, {
    cache: signingKeyCache,
    keyManagerRead: 'active-or-rotate',
    algorithm,
    expectedKid,
    importPrivateKey: importPKCS8,
    hooks: {
      beforeGenerate: () =>
        moduleLogger.info('No active signing key found, generating new key', {
          action: 'KeyManager',
          tenantId,
        }),
      afterGenerate: (kid) =>
        moduleLogger.info('Generated new signing key', { kid, action: 'KeyManager' }),
      afterCache: (kid) =>
        moduleLogger.debug('Signing key cached', {
          kid,
          ttlMs: KEY_CACHE_TTL,
          action: 'KeyManager',
        }),
    },
  });
}

async function createClientIDToken(
  env: Env,
  tenantId: string,
  clientMetadata: ClientMetadata,
  claims: Omit<IDTokenClaims, 'iat' | 'exp'>,
  expiresIn: number,
  grant: IDTokenGrant
): Promise<string> {
  claims = {
    ...claims,
    ...(await idTokenGrantClaims(env, tenantId, clientMetadata.client_id, claims, grant)),
  };
  const algorithm = resolveIDTokenSigningAlgorithm(
    clientMetadata,
    await resolveIDTokenSigningPolicy(env, tenantId)
  );
  const { privateKey, kid } = await getSigningKeyFromKeyManager(
    env,
    tenantId,
    undefined,
    algorithm
  );
  return createIDToken(claims, privateKey, kid, expiresIn, algorithm, { tokenFamily: env });
}

async function createClientSDJWTIDToken(
  env: Env,
  tenantId: string,
  clientMetadata: ClientMetadata,
  claims: Omit<IDTokenClaims, 'iat' | 'exp'>,
  expiresIn: number,
  selectiveClaims: string[],
  grant: IDTokenGrant
): Promise<string> {
  claims = {
    ...claims,
    ...(await idTokenGrantClaims(env, tenantId, clientMetadata.client_id, claims, grant)),
  };
  const algorithm = resolveIDTokenSigningAlgorithm(
    clientMetadata,
    await resolveIDTokenSigningPolicy(env, tenantId)
  );
  const { privateKey, kid } = await getSigningKeyFromKeyManager(
    env,
    tenantId,
    undefined,
    algorithm
  );
  return createSDJWTIDTokenFromClaims(
    claims,
    privateKey,
    kid,
    expiresIn,
    selectiveClaims,
    algorithm,
    { tokenFamily: env }
  );
}

/**
 * Token Endpoint Handler
 * https://openid.net/specs/openid-connect-core-1_0.html#TokenEndpoint
 *
 * Exchanges authorization codes for ID tokens and access tokens
 * Also supports refresh token flow (RFC 6749 Section 6)
 */
export async function tokenHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('TOKEN');

  // Verify Content-Type is application/x-www-form-urlencoded
  const contentType = c.req.header('Content-Type');
  if (!contentType || !contentType.includes('application/x-www-form-urlencoded')) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Content-Type must be application/x-www-form-urlencoded',
      },
      400
    );
  }

  // Parse form data
  let formData: Record<string, string>;
  let parsedBody: Record<string, string | File | (string | File)[]>;
  try {
    parsedBody = await c.req.parseBody();
    formData = Object.fromEntries(
      Object.entries(parsedBody).map(([key, value]) => [
        key,
        typeof value === 'string' ? value : '',
      ])
    );
  } catch {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Failed to parse request body',
      },
      400
    );
  }

  const grant_type = formData.grant_type;

  try {
    // Route to appropriate handler based on grant_type
    if (grant_type === 'refresh_token') {
      return await handleRefreshTokenGrant(c, formData);
    } else if (grant_type === 'authorization_code') {
      return await handleAuthorizationCodeGrant(c, formData);
    } else if (grant_type === DIRECT_AUTH_FINISH_GRANT_TYPE) {
      return await handleDirectAuthFinishGrant(c, formData);
    } else if (grant_type === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      return await handleJWTBearerGrant(c, formData);
    } else if (grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      return await handleDeviceCodeGrant(c, formData);
    } else if (grant_type === 'urn:openid:params:grant-type:ciba') {
      return await handleCIBAGrant(c, formData);
    } else if (grant_type === 'urn:ietf:params:oauth:grant-type:token-exchange') {
      // RFC 8693: Token Exchange (Feature Flag controlled)
      // Reuse the initially parsed body so multi-value params are preserved.
      return await handleTokenExchangeGrant(c, formData, parsedBody);
    } else if (grant_type === 'client_credentials') {
      // RFC 6749 Section 4.4: Client Credentials Grant
      return await handleClientCredentialsGrant(c, formData);
    }
  } catch (error) {
    if (error instanceof SecurityProfileSettingsUnavailableError) {
      log.error('Security profile settings unavailable', { grantType: grant_type });
      return oauthError(
        c,
        'temporarily_unavailable',
        'Security profile settings are temporarily unavailable',
        503
      );
    }
    throw error;
  }

  // If grant_type is not supported
  return c.json(
    {
      error: 'unsupported_grant_type',
      error_description: `Grant type '${grant_type}' is not supported`,
    },
    400
  );
}

/**
 * Handle Direct Auth artifact redemption.
 *
 * Direct Auth is a headless authentication initiation layer; token issuance is
 * delegated to the canonical authorization-code issuance path after the
 * Direct Auth artifact binding is verified.
 */
async function handleDirectAuthFinishGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
) {
  const log = getLogger(c).module('TOKEN');
  const directAuthArtifact = formData.direct_auth_artifact;
  const client_id = formData.client_id;
  const code_verifier = formData.code_verifier;
  const channel = formData.channel;
  const provider_id = formData.provider_id;

  if (!directAuthArtifact || !client_id || !code_verifier || !channel) {
    return oauthError(
      c,
      'invalid_request',
      'direct_auth_artifact, client_id, code_verifier, and channel are required',
      400
    );
  }

  if (!isDirectAuthChannel(channel)) {
    return oauthError(c, 'invalid_request', 'channel must be browser, native, or server', 400);
  }

  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    return oauthError(c, 'invalid_client', clientIdValidation.error as string, 401);
  }

  // Decided before the one-time artifact is spent, so a corrected request still works: Direct Auth
  // has no pushed request (refused at FAL3), and needs a DPoP proof at FAL2 with DPoP.
  const assurance = await tokenAssurance(c, getTenantIdFromContext(c), {
    hasDpopProof: Boolean(extractDPoPProof(c.req.raw.headers)),
    fromPushedSignedRequest: false,
  });
  if ('error' in assurance) return assurance.error;

  const challengeStore = await getChallengeStoreByChallengeId(
    c.env,
    directAuthArtifact,
    getTenantIdFromContext(c)
  );
  let artifactData: {
    challenge: string;
    userId: string;
    metadata?: Record<string, unknown>;
  };

  try {
    artifactData = (await challengeStore.consumeChallengeRpc({
      id: `direct_auth:${directAuthArtifact}`,
      tenantId: getTenantIdFromContext(c),
      type: 'direct_auth_code',
    })) as typeof artifactData;
  } catch (error) {
    log.warn('Direct Auth artifact consume failed', {
      action: 'direct_auth_finish',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return oauthError(c, 'invalid_grant', 'Direct Auth artifact is invalid or expired', 400);
  }

  const metadata = artifactData.metadata || {};
  if (metadata.client_id !== client_id) {
    return oauthError(c, 'invalid_grant', 'Direct Auth artifact client binding mismatch', 400);
  }

  if (metadata.channel !== channel) {
    return oauthError(c, 'invalid_grant', 'Direct Auth artifact channel binding mismatch', 400);
  }

  // An artifact made for the browser session alone (the re-authentication challenge of a SAML
  // request) is never exchanged for tokens.
  if (metadata.browser_session_only === true) {
    return oauthError(
      c,
      'invalid_grant',
      'Direct Auth artifact cannot be exchanged for tokens',
      400
    );
  }

  const allowedProviders = new Set<string>();
  for (const key of ['provider_id', 'provider_slug', 'provider']) {
    const value = metadata[key];
    if (typeof value === 'string' && value) {
      allowedProviders.add(value);
    }
  }
  if (allowedProviders.size > 0 && (!provider_id || !allowedProviders.has(provider_id))) {
    return oauthError(c, 'invalid_grant', 'Direct Auth artifact provider binding mismatch', 400);
  }

  const pkceValid = await verifyPKCE(code_verifier, artifactData.challenge);
  if (!pkceValid) {
    return oauthError(c, 'invalid_grant', 'Direct Auth artifact PKCE verification failed', 400);
  }

  if (metadata.flow_final_artifact !== true)
    return oauthError(
      c,
      'access_denied',
      'Complete the service Flow before exchanging its final credential',
      403
    );

  try {
    const tenantId = getTenantIdFromContext(c);
    if (
      !(await directAuthFlowAllowsMethod(
        c.env,
        createAuthContextFromHono(c, tenantId).coreAdapter,
        tenantId,
        client_id,
        metadata,
        {
          requireCompleted: true,
          completedSession: {
            id: typeof metadata.flow_session_id === 'string' ? metadata.flow_session_id : '',
            userId: artifactData.userId,
          },
        }
      ))
    ) {
      return oauthError(
        c,
        'access_denied',
        'The service Flow does not allow this authentication method',
        403
      );
    }
  } catch {
    return oauthError(
      c,
      'temporarily_unavailable',
      'Authentication Flow settings are unavailable',
      503
    );
  }

  return await handleAuthorizationCodeGrant(
    c,
    {
      ...formData,
      grant_type: 'authorization_code',
      code: directAuthArtifact,
      redirect_uri: DIRECT_AUTH_GRANT_REDIRECT_URI,
      client_id,
      code_verifier,
    },
    assurance.settings
  );
}

/**
 * Handle Authorization Code Grant
 * https://openid.net/specs/openid-connect-core-1_0.html#TokenEndpoint
 */
async function handleAuthorizationCodeGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>,
  /** The assurance settings Direct Auth finish read before spending its artifact. */
  readAssuranceSettings?: Record<string, unknown>
) {
  const log = getLogger(c).module('TOKEN');
  const grant_type = formData.grant_type;
  const code = formData.code;
  const redirect_uri = formData.redirect_uri;
  const code_verifier = formData.code_verifier;
  // Direct Auth's artifact/provider/Flow checks must precede code consumption. The internal
  // finish call supplies the assurance settings it read before spending that artifact.
  if (redirect_uri === DIRECT_AUTH_GRANT_REDIRECT_URI && !readAssuranceSettings)
    return oauthError(
      c,
      'invalid_grant',
      'Direct Auth codes require the direct-auth-finish grant',
      400
    );

  // Extract client credentials from either form data or Authorization header
  // Supports client_secret_post, client_secret_basic, client_secret_jwt, and private_key_jwt
  let client_id = formData.client_id;
  let client_secret = formData.client_secret;

  // Check for JWT-based client authentication (private_key_jwt or client_secret_jwt)
  const client_assertion = formData.client_assertion;
  const client_assertion_type = formData.client_assertion_type;

  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    // Extract client_id from JWT assertion (from 'sub' or 'iss' claim)
    try {
      const assertionPayload = parseToken(client_assertion);

      // Per RFC 7523, the 'sub' claim should contain the client_id
      // If not present, fall back to 'iss' which also commonly contains the client_id
      if (!client_id && assertionPayload.sub) {
        client_id = assertionPayload.sub;
      } else if (!client_id && assertionPayload.iss) {
        client_id = assertionPayload.iss;
      }

      // JWT assertion will be validated later against the client's registered public key
      // For now, we just extract the client_id to proceed with the flow
    } catch {
      return oauthError(c, 'invalid_client', 'Invalid client_assertion JWT format', 401);
    }
  }

  // Check for HTTP Basic authentication (client_secret_basic)
  // RFC 7617: client_id and client_secret are URL-encoded before Base64 encoding
  const authHeader = c.req.header('Authorization');
  const basicAuth = parseBasicAuth(authHeader);
  if (basicAuth.success) {
    // Use Basic auth credentials if form data doesn't provide them
    if (!client_id) client_id = basicAuth.credentials.username;
    if (!client_secret) client_secret = basicAuth.credentials.password;
  } else if (basicAuth.error === 'malformed_credentials' || basicAuth.error === 'decode_error') {
    // Basic auth was attempted but malformed
    return oauthError(c, 'invalid_client', 'Invalid Authorization header format', 401);
  }

  // Extract client_id from OAuth-Client-Attestation header (draft-ietf-oauth-attestation-based-client-auth)
  // when client_id is omitted from the form body. Full signature, x5c, allowlist, and PoP
  // verification happens in authenticateTokenWallet() below.
  if (!client_id) {
    const clientAttestationHeader = c.req.header('OAuth-Client-Attestation');
    if (clientAttestationHeader) {
      try {
        const attestationPayload = parseToken(clientAttestationHeader);
        if (typeof attestationPayload.sub === 'string' && attestationPayload.sub.length > 0) {
          client_id = attestationPayload.sub;
        }
      } catch {
        return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
      }
    }
  }

  // Validate grant_type
  const grantTypeValidation = validateGrantType(grant_type);
  if (!grantTypeValidation.valid) {
    return c.json(
      {
        error: 'unsupported_grant_type',
        error_description: grantTypeValidation.error,
      },
      400
    );
  }

  // Validate authorization code
  const codeValidation = validateAuthCode(code);
  if (!codeValidation.valid) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: codeValidation.error,
      },
      400
    );
  }

  // Type narrowing: code is guaranteed to be a string at this point
  const validCode: string = code;

  // Validate client_id
  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    // RFC 6749: invalid_client should return 401
    return oauthError(c, 'invalid_client', clientIdValidation.error as string, 401);
  }

  // Validate redirect_uri
  if (!redirect_uri) {
    return oauthError(c, 'invalid_request', 'redirect_uri is required', 400);
  }
  // Well formed, and http only on a loopback host: whether this app may use http there was
  // decided at authorize (security.https_redirect_only), and the code is bound to that URI.
  const redirectUriValidation = validateRedirectUri(redirect_uri, true);
  if (!redirectUriValidation.valid) {
    return oauthError(c, 'invalid_request', redirectUriValidation.error as string, 400);
  }

  // Fetch client metadata early (needed for FAPI/DPoP checks) - request-level cached
  const clientMetadata = await timeTokenRequestDiagnosticOperation(c, 'token_client', () =>
    getClientCached(c, c.env, client_id)
  );
  if (!clientMetadata) {
    // Security: Generic message to prevent client_id enumeration
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }
  // A client whose authentication needs something this runtime's protocol surface does not mount
  // (mutual TLS, keys fetched from a jwks_uri) is told which, before any credential is checked.
  // Always null where no surface is declared.
  const surfaceRefusal = clientAuthenticationSurfaceRefusal(c.env, clientMetadata);
  if (surfaceRefusal) return oauthError(c, 'invalid_client', surfaceRefusal, 401);

  // Load TenantProfile for TTL limits (Human Auth / AI Ephemeral Auth two-layer model) - request-level cached
  const tenantId = (clientMetadata.tenant_id as string) || getTenantIdFromContext(c);
  const tenantProfile = await timeTokenRequestDiagnosticOperation(c, 'token_tenant_profile', () =>
    loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId)
  );

  // DPoP requirement (FAPI 2.0 / sender-constrained tokens) - request-level cached
  let fapiRequiresDpop = false;
  let tenantRequiresDpop = false;
  try {
    const [settings, requirements] = await timeTokenRequestDiagnosticOperation(
      c,
      'token_security_settings',
      () =>
        Promise.all([
          getProtocolSettingsCached(c, c.env, { clientId: client_id, keys: FAPI_TOKEN_SETTINGS }),
          resolveAppSecurityRequirements(c.env, tenantId, client_id),
        ])
    );
    const { fapi } = settings;
    // If FAPI is enabled, default to requiring DPoP unless explicitly disabled
    fapiRequiresDpop = Boolean(fapi.requireDpop || (fapi.enabled && fapi.requireDpop !== false));
    // security.dpop_bound_access_tokens: the tenant (or app) binds every access token to DPoP.
    tenantRequiresDpop = requirements.dpopBoundAccessTokens;
  } catch (error) {
    log.error('Failed to load FAPI settings for DPoP', {}, error as Error);
    throw new SecurityProfileSettingsUnavailableError();
  }

  // Client-level DPoP mode (disabled | critical_only | all)
  const clientDpopMode = (clientMetadata.dpop_mode as DPoPMode) || 'disabled';
  const clientDpopBoundTokens = Boolean(clientMetadata.dpop_bound_access_tokens);
  const requestPath = dpopRequestPath(c);

  // Determine if DPoP is required for this specific request
  const clientRequiresDpop = isDPoPRequiredForRequest(
    clientDpopMode,
    requestPath,
    clientDpopBoundTokens
  );
  const dpopProof = extractDPoPProof(c.req.raw.headers);
  const isBrowserPublicClientRequest = isBrowserPublicTokenRequest(c, formData, clientMetadata);
  const isNativePublicClientRequest = isNativePublicTokenRequest(formData, clientMetadata);
  const browserPublicClientMode = isBrowserPublicClientRequest
    ? await resolveBrowserPublicClientMode(c, tenantId, clientMetadata)
    : undefined;

  if (
    isBrowserPublicClientRequest &&
    (browserPublicClientMode === 'strict' || browserPublicClientMode === 'cookie_fallback') &&
    !dpopProof
  ) {
    return oauthError(
      c,
      'invalid_request',
      browserPublicClientMode === 'cookie_fallback'
        ? 'Browser public token requests require DPoP; use the hosted cookie-session finalize path for cookie fallback clients'
        : 'DPoP proof is required for strict browser clients',
      400
    );
  }

  if (isBrowserPublicClientRequest && browserPublicClientMode === 'legacy') {
    return oauthError(
      c,
      'invalid_request',
      'Legacy browser public token mode is no longer supported; use DPoP strict mode or the hosted cookie-session finalize path',
      400
    );
  }

  if (isNativePublicClientRequest && !dpopProof) {
    return oauthError(
      c,
      'invalid_request',
      'DPoP proof is required for native public clients',
      400
    );
  }

  if ((fapiRequiresDpop || tenantRequiresDpop || clientRequiresDpop) && !dpopProof) {
    return oauthError(c, 'invalid_request', 'DPoP proof is required for this request', 400);
  }

  // Whether the code meets FAL3 is in the code (authorize found the request pushed and signed):
  // checked once it is consumed, below.
  const assurance = await tokenAssurance(
    c,
    tenantId,
    { hasDpopProof: Boolean(dpopProof), fromPushedSignedRequest: true },
    readAssuranceSettings
  );
  if ('error' in assurance) return assurance.error;
  const assuranceSettings = assurance.settings;

  // Validate DPoP proof early to get jkt for authorization code binding verification
  let dpopJkt: string | undefined;
  if (dpopProof) {
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      c.req.method,
      c.req.url,
      undefined, // No access token yet
      c.env, // Pass full Env for region-aware sharding
      client_id,
      getTenantIdFromContext(c)
    );

    if (!dpopValidation.valid) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'Invalid DPoP proof',
        clientMetadata,
        resources: formData.resource ? [formData.resource] : undefined,
      });
    }

    dpopJkt = dpopValidation.jkt;
  }

  // Authenticate the client before atomically consuming the authorization code. Otherwise an
  // attacker with a leaked code could invalidate it using deliberately bad client credentials.
  const walletAuthentication = await authenticateTokenWallet(c, clientMetadata);
  if (walletAuthentication.presented && walletAuthentication.response) {
    return walletAuthentication.response;
  }
  const presentedWalletInstanceKeyThumbprint = walletAuthentication.presented
    ? walletAuthentication.instanceKeyThumbprint
    : undefined;
  const clientAuthenticationPolicy = await timeTokenRequestDiagnosticOperation(
    c,
    'token_client_auth_policy',
    () =>
      resolveTokenClientAuthenticationPolicy(
        c,
        clientMetadata,
        client_assertion,
        client_assertion_type,
        {
          basic: basicAuth.success,
          clientSecretPost: typeof formData.client_secret === 'string',
          attestation: walletAuthentication.presented,
        }
      )
  );
  if (!clientAuthenticationPolicy.ok) {
    return clientAuthenticationPolicy.response;
  }
  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    const assertionValidation = await validateClientAssertion(
      client_assertion,
      `${getRequestIssuer(c)}/token`,
      clientMetadata,
      {
        ...clientAuthenticationPolicy.assertionOptions,
        replayProtection: { env: c.env, tenantId: getTenantIdFromContext(c) },
      }
    );

    if (!assertionValidation.valid) {
      log.error('Client assertion validation failed', {
        errorDescription: assertionValidation.error_description,
      });
      return oauthError(
        c,
        assertionValidation.error || 'invalid_client',
        'Client assertion validation failed',
        401
      );
    }
  } else if (
    clientMetadata.token_endpoint_auth_method !== 'none' &&
    clientMetadata.client_secret_hash
  ) {
    const storedHash = clientMetadata.client_secret_hash ?? '';
    if (
      !client_secret ||
      !(await timeTokenRequestDiagnosticOperation(c, 'token_client_secret_verify', () =>
        verifyClientSecretHash(client_secret, storedHash)
      ))
    ) {
      return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
    }
  } else if (!isPublicClientMetadata(clientMetadata)) {
    return oauthError(c, 'invalid_client', 'Client authentication configuration is invalid', 401);
  }

  let authorizationCodeMTLSThumbprint: string | undefined;
  if (clientMetadata.tls_client_certificate_bound_access_tokens === true) {
    const certificateBinding = await validateClientCertificateBinding(c.req.raw, clientMetadata);
    if (!certificateBinding.valid || !certificateBinding.thumbprint) {
      return oauthError(c, 'invalid_client', 'Client certificate authentication failed', 401);
    }
    authorizationCodeMTLSThumbprint = certificateBinding.thumbprint;
  }

  // A hosted authorization grant pins its target in the code, not the client's mutable defaults.
  // The code store checks that target atomically before consuming it. Direct Auth is validated
  // separately against its completed Flow and the client's permitted token targets.
  const walletClient = isWalletClient(clientMetadata);
  const walletResource = walletClient ? getRequestIssuer(c) : undefined;
  if (
    walletClient &&
    ((formData.resource !== undefined && formData.resource !== walletResource) ||
      formData.audience !== undefined)
  ) {
    return oauthError(
      c,
      'invalid_target',
      'Requested resource does not match the authorization grant',
      400
    );
  }
  const audienceResolution = resolveAccessTokenAudience(c, clientMetadata, {
    resource: walletResource ?? formData.resource,
    audience: walletClient ? undefined : formData.audience,
    rejectResourceAudienceMismatch: true,
  });
  if (!audienceResolution.ok) {
    return oauthError(c, 'invalid_target', audienceResolution.description, 400);
  }
  const authorizationGrantResource = audienceResolution.targets[0];
  const requestedGrantResources = [...new Set(audienceResolution.targets)];
  if (!authorizationGrantResource || requestedGrantResources.length !== 1) {
    return oauthError(
      c,
      'invalid_target',
      'Requested resource does not match the authorization grant',
      400
    );
  }

  // Consume authorization code using AuthorizationCodeStore Durable Object
  // This replaces KV-based getAuthCode() with strong consistency guarantees
  // Parse shard index from code to route to the correct DO instance
  // A runtime's code authority port is one store for the tenant: no shard, no shard count.
  const shardInfo = authorizationCodeAuthorityPort(c.env) ? null : parseShardedAuthCode(validCode);
  let currentShardCount: number | undefined;

  if (shardInfo) {
    // Get current shard count (KV priority, with caching)
    currentShardCount = await timeTokenRequestDiagnosticOperation(
      c,
      'token_code_shard_config',
      () => getShardCount(c.env)
    );
  }

  // The shard remaps when the shard count was reduced since the code was issued.
  const {
    instanceName: authCodeStoreInstanceName,
    actualShardIndex,
    stub: authCodeStore,
  } = resolveAuthCodeStoreForCode(c.env, {
    tenantId: getTenantIdFromContext(c),
    code: validCode,
    currentShardCount,
  });
  if (shardInfo && actualShardIndex !== shardInfo.shardIndex) {
    // Log remapping for monitoring (only when remapped)
    log.debug('Remapped auth code shard', {
      originalShard: shardInfo.shardIndex,
      actualShard: actualShardIndex,
      currentShardCount,
      action: 'AuthCode',
    });
  }
  // A0: the code authority's semantics only when the store proves them; an older store keeps
  // today's sequence (legacy mode). An unreachable store is never treated as legacy.
  const codeAuthorityMode = await readCodeAuthorityMode(authCodeStore);
  // A runtime's code authority port has no older sequence to fall back to: anything but the proven
  // authority is a store that cannot redeem this code now.
  if (
    codeAuthorityMode === 'unavailable' ||
    (codeAuthorityMode === 'legacy' && authorizationCodeAuthorityPort(c.env) !== null)
  ) {
    return oauthError(c, 'temporarily_unavailable', 'Authorization code store is unavailable', 503);
  }
  if (codeAuthorityMode === 'legacy') {
    log.warn('Authorization code authority in legacy mode', {
      metric: 'auth_code_authority_legacy_mode',
    });
  }
  const redemptionId = codeAuthorityMode === 'authority' ? crypto.randomUUID() : undefined;
  log.info('Consuming authorization code', {
    action: 'AuthCode',
    tenantId: getTenantIdFromContext(c),
    clientId: client_id,
    requestedShard: shardInfo?.shardIndex,
    actualShard: actualShardIndex,
    currentShardCount,
    instanceName: authCodeStoreInstanceName,
    codePrefix: shardInfo ? String(shardInfo.shardIndex) : 'legacy',
  });

  let authCodeData;
  try {
    // Use RPC for auth code consumption (atomic single-use guarantee)
    const consumedData = (await timeTokenRequestDiagnosticOperation(c, 'token_code_consume', () =>
      authCodeStore.consumeCodeRpc({
        code: validCode,
        tenantId: getTenantIdFromContext(c),
        clientId: client_id,
        codeVerifier: code_verifier,
        expectedAuthorizationServer: 'default',
        // A wallet redeems only a code of one of the enabled wallet grants; every other client
        // only one an end user's sign-in produced. While the enabled grants share one subject
        // type (administrators only), it is also sent as the code store's older, single check, so
        // a code store that predates `expectedGrants` still holds the line during a rolling deploy.
        ...walletConsumeExpectations(walletClient, presentedWalletInstanceKeyThumbprint),
        ...(redirect_uri === DIRECT_AUTH_GRANT_REDIRECT_URI
          ? {}
          : { expectedResource: authorizationGrantResource }),
        expectedRedirectUri: redirect_uri,
        enforceDpopBinding: true,
        expectedDpopJkt: dpopJkt,
        ...(redemptionId ? { redemptionId } : {}),
      })
    )) as AuthCodeStoreResponse;

    // RFC 6749 Section 4.1.2: Handle replay attack detection
    // If authorization code was already used, revoke previously issued tokens
    if (consumedData.replayAttack) {
      log.warn('Authorization code replay attack detected, revoking previously issued tokens', {
        action: 'Security',
      });

      // Authority mode: the store holds the revocation obligations of every recorded JTI; the
      // answer waits for their settlement (or for the alarm to own them: `pending`).
      if (codeAuthorityMode === 'authority') {
        const settled = await settleCode(authCodeStore, {
          tenantId: getTenantIdFromContext(c),
          code: validCode,
        });
        if (settled === 'unavailable') {
          return oauthError(
            c,
            'temporarily_unavailable',
            'Authorization code store is unavailable',
            503
          );
        }
        return oauthError(
          c,
          'invalid_grant',
          'The provided authorization grant is invalid, expired, or revoked',
          400
        );
      }

      const { accessTokenJti, refreshTokenJti } = consumedData.replayAttack;

      // Revoke the access token that was issued when the code was first used
      if (accessTokenJti) {
        try {
          await revokeToken(
            c.env,
            accessTokenJti,
            3600,
            'Authorization code replay attack',
            getTenantIdFromContext(c)
          );
          log.info('Revoked access token', {
            jtiPrefix: accessTokenJti.substring(0, 8),
            action: 'Security',
          });
        } catch (revokeError) {
          log.error('Failed to revoke access token', { action: 'Security' }, revokeError as Error);
        }
      }

      // Revoke the refresh token that was issued when the code was first used
      if (refreshTokenJti) {
        try {
          await revokeToken(
            c.env,
            refreshTokenJti,
            86400 * 30, // 30 days
            'Authorization code replay attack',
            getTenantIdFromContext(c)
          );
          log.info('Revoked refresh token', {
            jtiPrefix: refreshTokenJti.substring(0, 8),
            action: 'Security',
          });
        } catch (revokeError) {
          log.error('Failed to revoke refresh token', { action: 'Security' }, revokeError as Error);
        }
      }

      // Return error to the attacker - use generic message to avoid confirming code existence
      return oauthError(
        c,
        'invalid_grant',
        'The provided authorization grant is invalid, expired, or revoked',
        400
      );
    }

    // FAL3: only a code from a request authorize found pushed and signed. A Direct Auth code, or
    // one issued before FAL3 was required, has no such evidence (and is spent either way).
    if (
      falRequiresSignedPushedRequest(assurance.settings) &&
      consumedData.pushedSignedRequest !== true
    ) {
      return oauthError(
        c,
        'unauthorized_client',
        'This grant does not meet the required federation assurance level (FAL3)',
        400
      );
    }

    // Direct Auth issues tokens without authorize: the AAL its authentication reached (recorded on
    // the code; none recorded is none reached) must meet what the tenant and the scopes require.
    if (
      redirect_uri === DIRECT_AUTH_GRANT_REDIRECT_URI &&
      assurance.settings['assurance.enabled'] === true
    ) {
      const { mandatory } = requiredAAL({
        defaultAAL: (assurance.settings['assurance.default_aal'] as AAL | undefined) ?? 'AAL1',
        scopes: consumedData.scope.split(' ').filter(Boolean),
        scopeRequirements: parseScopeAALRequirements(
          assurance.settings['assurance.scope_aal_requirements']
        ),
        acrValues: [],
        interactive: false,
      });
      const reached = isAssuranceLevel(consumedData.aal) ? consumedData.aal : 'AAL0';
      if (!meetsAAL(reached, mandatory)) {
        return oauthError(
          c,
          'invalid_grant',
          'The authentication does not meet the required assurance level',
          400
        );
      }
    }

    // Map AuthCodeStore DO response to expected format
    authCodeData = {
      sub: consumedData.userId, // Map userId to sub for JWT claims
      scope: consumedData.scope,
      redirect_uri: consumedData.redirectUri, // Keep for compatibility
      nonce: consumedData.nonce,
      state: consumedData.state,
      auth_time: consumedData.authTime || Math.floor(Date.now() / 1000), // OIDC Core: Time when End-User authentication occurred
      acr: consumedData.acr, // OIDC Core: Authentication Context Class Reference
      // With assurance on when the code was issued: the AAL reached, and its acr for access tokens.
      aal: consumedData.aal,
      assurance_acr: consumedData.assuranceAcr,
      pushed_signed_request: consumedData.pushedSignedRequest === true,
      assurance_amr: Array.isArray(consumedData.assuranceAmr)
        ? consumedData.assuranceAmr.filter((method): method is string => typeof method === 'string')
        : undefined,
      amr: Array.isArray(consumedData.amr)
        ? consumedData.amr.filter((method): method is string => typeof method === 'string')
        : undefined, // OIDC Core: Authentication Methods References
      claims: consumedData.claims,
      claimsRequestProtected: consumedData.claimsRequestProtected === true,
      dpopJkt: consumedData.dpopJkt, // DPoP JWK thumbprint for binding verification
      sid: consumedData.sid, // OIDC Session Management: Session ID for RP-Initiated Logout
      sessionId: consumedData.sessionId,
      authorizationDetails: consumedData.authorizationDetails, // RFC 9396: Rich Authorization Requests
      created_at: consumedData.createdAt, // When the code was issued (ms)
      consent_generation: consumedData.consentGeneration, // Its consent withdrawal generation
      // The claim names its information release was approved for.
      release_approval: readReleaseApproval(consumedData.releaseApproval),
      // Wallet grants: what the code is for and whose sign-in produced it (re-checked below).
      subject_type: consumedData.subjectType,
      authorization_server: consumedData.authorizationServer,
      purpose: consumedData.purpose,
      wallet_instance_key_thumbprint: consumedData.walletInstanceKeyThumbprint,
      claims_digest: consumedData.claimsDigest,
      claims_digest_key_generation: consumedData.claimsDigestKeyGeneration,
      policy_revision: consumedData.policyRevision,
      consent_id: consumedData.consentId,
      // A0: the stored bound, else the raw authTime / createdAt of a pre-A0 code (not auth_time above).
      grant_bound_plan: codeBoundPlan(consumedData),
    };
  } catch (error) {
    // RPC throws error for invalid codes (not found, already consumed, PKCE mismatch, client mismatch)
    log.error(
      'AuthCodeStore consume error',
      {
        action: 'AuthCode',
        tenantId: getTenantIdFromContext(c),
        clientId: client_id,
        requestedShard: shardInfo?.shardIndex,
        actualShard: actualShardIndex,
        currentShardCount,
        instanceName: authCodeStoreInstanceName,
      },
      error as Error
    );
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    // The store could not answer (its outcome may still be unknown): the client may retry, and the
    // code is not reported as invalid.
    if (errorMessage.startsWith('temporarily_unavailable:')) {
      return oauthError(
        c,
        'temporarily_unavailable',
        'Authorization code store is unavailable',
        503
      );
    }

    // A0: a redemption overlapping another one on the same code (no mark, no obligation).
    if (errorMessage.includes('already being consumed')) {
      log.warn('Authorization code redemption overlapped', {
        code: 'authorization_code_being_consumed',
      });
      return oauthError(c, 'invalid_grant', 'Authorization code is already being consumed', 400);
    }
    if (errorMessage.includes('grant bound malformed')) {
      log.warn('Authorization code grant bound malformed', { code: 'grant_bound_malformed' });
      return oauthError(c, 'invalid_grant', 'Authorization code is invalid or expired', 400);
    }

    // Determine appropriate error type based on error message
    // Security: Use generic message to avoid information leakage
    if (errorMessage.includes('already consumed') || errorMessage.includes('replay')) {
      return oauthError(
        c,
        'invalid_grant',
        'The provided authorization grant is invalid, expired, or revoked',
        400
      );
    }

    if (errorMessage.includes('Resource mismatch')) {
      return oauthError(
        c,
        'invalid_target',
        'Requested resource does not match the authorization grant',
        400
      );
    }

    if (errorMessage.includes('Redirect URI mismatch')) {
      return oauthError(
        c,
        'invalid_grant',
        'redirect_uri does not match the one used in authorization request',
        400
      );
    }

    if (errorMessage.includes('DPoP proof required')) {
      return oauthError(
        c,
        'invalid_grant',
        'DPoP proof required (authorization code is bound to DPoP key)',
        400
      );
    }

    if (errorMessage.includes('DPoP key mismatch')) {
      return oauthError(
        c,
        'invalid_grant',
        'DPoP key mismatch (authorization code is bound to different key)',
        400
      );
    }

    return oauthError(c, 'invalid_grant', 'Authorization code is invalid or expired', 400);
  }

  // Verify redirect_uri matches (additional safety check)
  if (authCodeData.redirect_uri !== redirect_uri) {
    return oauthError(
      c,
      'invalid_grant',
      'redirect_uri does not match the one used in authorization request',
      400
    );
  }

  // A Direct Auth code bypasses /authorize; enforce the same client scope ceiling at redemption.
  if (
    redirect_uri === DIRECT_AUTH_GRANT_REDIRECT_URI &&
    parseScopeList(authCodeData.scope).some(
      (requested) => !getClientAllowedScopes(clientMetadata).includes(requested)
    )
  ) {
    return oauthError(c, 'invalid_scope', 'Authorization grant scope is not allowed', 400);
  }

  // The credential scopes (every wallet scope, enabled or not) are the wallets' alone, whatever
  // else a stored client is registered for.
  if (!walletClient && includesWalletOnlyScope(authCodeData.scope)) {
    return oauthError(c, 'invalid_scope', 'Authorization grant scope is not allowed', 400);
  }

  // A wallet (attestation-authenticated client) only redeems a code from the pushed, DPoP-bound
  // code flow for credential scopes: never one from Direct Auth or one without a key binding.
  // The code's (scope, subject type, purpose) must be an enabled wallet grant, and for an
  // end-user grant the redeeming instance is the one that pushed the request. The code store
  // checked both before it spent the code; an older one does not, so they are checked again.
  const walletCodePurpose = effectiveCodePurpose({
    scope: authCodeData.scope,
    subjectType: authCodeData.subject_type,
    authorizationServer: authCodeData.authorization_server ?? 'default',
    purpose: authCodeData.purpose,
  });
  const walletCodeSubjectType = authCodeData.subject_type;
  const acceptedWalletGrant =
    walletCodePurpose !== undefined &&
    walletCodeSubjectType !== undefined &&
    walletGrantMatches(enabledWalletGrants(), {
      scope: authCodeData.scope,
      subjectType: walletCodeSubjectType,
      authorizationServer: authCodeData.authorization_server ?? 'default',
      purpose: authCodeData.purpose,
    }) &&
    (walletCodePurpose !== 'end_user_identity_credential' ||
      (authCodeData.wallet_instance_key_thumbprint !== undefined &&
        authCodeData.wallet_instance_key_thumbprint === presentedWalletInstanceKeyThumbprint))
      ? { purpose: walletCodePurpose, subjectType: walletCodeSubjectType }
      : undefined;
  if (
    walletClient &&
    (redirect_uri === DIRECT_AUTH_GRANT_REDIRECT_URI ||
      !dpopJkt ||
      !walletScopeAllowed(authCodeData.scope) ||
      !acceptedWalletGrant)
  ) {
    return oauthError(c, 'invalid_grant', 'Authorization code is not valid for this client', 400);
  }

  // DPoP Authorization Code Binding verification (RFC 9449)
  // If the authorization code was bound to a DPoP key, verify the same key is used
  if (authCodeData.dpopJkt) {
    // Authorization code is bound to a DPoP key, DPoP proof is required
    if (!dpopProof) {
      log.warn('Authorization code bound to DPoP key but no DPoP proof provided', {
        action: 'DPoP',
      });
      return oauthError(
        c,
        'invalid_grant',
        'DPoP proof required (authorization code is bound to DPoP key)',
        400
      );
    }

    // Verify the DPoP proof's jkt matches the stored jkt
    if (dpopJkt !== authCodeData.dpopJkt) {
      log.warn('DPoP key mismatch', {
        expected: authCodeData.dpopJkt,
        received: dpopJkt,
        action: 'DPoP',
      });
      return oauthError(
        c,
        'invalid_grant',
        'DPoP key mismatch (authorization code is bound to different key)',
        400
      );
    }

    log.debug('Authorization code binding verified successfully', { action: 'DPoP' });
  }

  // An administrator credential grant has no end-user account behind it: it leaves the end-user
  // token steps below and gets its own short-lived, DPoP-bound access token.
  if (walletClient) {
    if (!acceptedWalletGrant) {
      return oauthError(c, 'invalid_grant', 'Authorization code is not valid for this client', 400);
    }
    const [grantKeyResult, grantTtlResult] = await Promise.allSettled([
      getSigningKeyFromKeyManager(c.env, tenantId),
      tokenLifetimes(c, tenantId, client_id).access(),
    ] as const);
    if (grantKeyResult.status === 'rejected' || grantTtlResult.status === 'rejected') {
      log.error('Failed to load token configuration for the credential grant', {});
      return oauthError(c, 'server_error', 'Failed to load token configuration', 500);
    }
    const grantExpiresIn = Math.min(
      grantTtlResult.value,
      tenantProfile.max_token_ttl_seconds,
      // Used once, at the credential endpoint; its revocation record (an hour) must outlast it.
      600
    );
    // A0: an administrator is not an account subject (unmarked). An end user's credential needs
    // the bound its code stored: an A0 store keeps none for it without a Tier-1 producer, so such a
    // code is refused. A legacy-mode store's code is pre-A0 (the conservative fallback).
    let walletMintBound: MintBoundDecision = { kind: 'none_non_account' };
    let walletRecheck: (() => Promise<'allow' | 'deny' | 'unavailable'>) | undefined;
    if (acceptedWalletGrant.subjectType !== 'admin_user') {
      const plan = authCodeData.grant_bound_plan;
      if (plan.kind !== 'admit' || (plan.clamp && codeAuthorityMode !== 'legacy')) {
        return oauthError(
          c,
          'invalid_grant',
          'Authorization code is not valid for this client',
          400
        );
      }
      const subject = { tenantId, userId: authCodeData.sub };
      const admitted = await admitCodeBound(c.env, subject, plan);
      if (admitted.outcome === 'unavailable') {
        return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
      }
      if (admitted.outcome === 'deny') {
        return oauthError(
          c,
          'invalid_grant',
          'The provided authorization grant is invalid, expired, or revoked',
          400
        );
      }
      walletMintBound = admitted.decision;
      walletRecheck = () => recheckBound(c.env, subject, admitted.recheck);
    }
    const grant = await issueWalletCredentialGrantToken(c, {
      tenantId,
      clientId: client_id,
      audience: audienceResolution.audience,
      code: {
        userId: authCodeData.sub,
        scope: authCodeData.scope,
        dpopJkt: authCodeData.dpopJkt ?? dpopJkt,
      },
      privateKey: grantKeyResult.value.privateKey,
      keyId: grantKeyResult.value.kid,
      expiresIn: grantExpiresIn,
      tokenType: dpopProof ? 'DPoP' : 'Bearer',
      purpose: acceptedWalletGrant.purpose,
      subjectType: acceptedWalletGrant.subjectType,
      // The identity purpose carries what the user consented to (the code store checked at store
      // time that every field is there); an incomplete code is refused by the writer.
      ...(acceptedWalletGrant.purpose === 'end_user_identity_credential'
        ? {
            endUserGrant: {
              consentId: authCodeData.consent_id as string,
              claimsDigest: authCodeData.claims_digest as string,
              claimsDigestKeyGeneration: authCodeData.claims_digest_key_generation as number,
              policyRevision: authCodeData.policy_revision as number,
              walletInstanceKeyThumbprint: authCodeData.wallet_instance_key_thumbprint as string,
            },
          }
        : {}),
      mintBound: walletMintBound,
      recheck: walletRecheck,
      // Authority mode: V2, access only; legacy mode: the old RPC (`false` = replay).
      registerIssuedToken: async (jti, accessTokenExpiresAtMs) => {
        const registered = await registerCodeTokens(authCodeStore, codeAuthorityMode, {
          tenantId,
          code: validCode,
          redemptionId: redemptionId ?? '',
          accessTokenJti: jti,
          accessTokenExpiresAtMs,
        });
        if (registered === 'registered') return 'registered';
        return registered === 'unavailable' ? 'unavailable' : 'refused';
      },
      abandonIssuedToken: (jti, accessTokenExpiresAtMs, revoke) =>
        abandonCodeIssuance(c, {
          mode: codeAuthorityMode,
          codeStub: authCodeStore,
          obligations: {
            tenantId,
            code: validCode,
            redemptionId: redemptionId ?? '',
            accessTokenJti: jti,
            accessTokenExpiresAtMs,
          },
          metric: 'wallet_grant_access_abandoned',
          reason: 'Authorization code replay raced token issuance',
          revoke,
        }),
    });
    if (!grant.ok) return oauthError(c, grant.error, grant.description, grant.status);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(grant.body);
  }

  const parsedClaimsRequest = parseClaimsRequest(authCodeData.claims);
  if (!parsedClaimsRequest.ok) {
    return oauthError(c, parsedClaimsRequest.error, parsedClaimsRequest.error_description, 400);
  }
  const tokenPIIRequirement = resolveOIDCPIIRequirement({
    scopes: authCodeData.scope,
    claimsRequest: parsedClaimsRequest.request,
    targets: ['userinfo', 'id_token'],
  });

  const tokenType: 'Bearer' | 'DPoP' = dpopProof ? 'DPoP' : 'Bearer';
  const browserRefreshTokenPolicy = getBrowserRefreshTokenPolicy(clientMetadata);
  const lifetimes = tokenLifetimes(c, tenantId, client_id);
  const shouldIssueRefreshToken =
    !walletClient &&
    // A runtime with no refresh store issues none (a token nothing records is never minted).
    issuesRefreshTokens(c.env) &&
    (!isBrowserPublicClientRequest ||
      (browserRefreshTokenPolicy === 'dpop_bound' && tokenType === 'DPoP' && Boolean(dpopJkt))) &&
    (await lifetimes.issuesRefreshTokenFor(authCodeData.scope));
  const optionalFeatureStatePromise = timeTokenRequestDiagnosticOperation(
    c,
    'token_optional_features',
    () =>
      Promise.all([
        // Unreadable is null, not off: the claim is then the (empty) computed list (fail closed).
        isPolicyEmbeddingEnabled(c.env, getTenantIdFromContext(c)).catch(() => null),
        isIdLevelPermissionsEnabled(c.env, getTenantIdFromContext(c)),
        isCustomClaimsEnabled(c.env, getTenantIdFromContext(c)),
        isNativeSSOEnabled(c.env),
      ])
  ).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );

  const [signingKeyResult, accessTtlResult, accountRouteResult, refreshTtlResult] =
    await Promise.allSettled([
      timeTokenRequestDiagnosticOperation(c, 'token_signing_key', () =>
        getSigningKeyFromKeyManager(c.env, getTenantIdFromContext(c))
      ),
      timeTokenRequestDiagnosticOperation(c, 'token_access_ttl', () => lifetimes.access()),
      timeTokenRequestDiagnosticOperation(c, 'token_account_route', () =>
        resolveTrustedSubjectAccountRoute(c, authCodeData.sub)
      ),
      shouldIssueRefreshToken
        ? timeTokenRequestDiagnosticOperation(c, 'token_refresh_ttl', () => lifetimes.refresh())
        : Promise.resolve(undefined),
    ] as const);

  if (signingKeyResult.status === 'rejected') {
    log.error('Failed to get signing key from KeyManager', {}, signingKeyResult.reason as Error);
    return oauthError(c, 'server_error', 'Failed to load signing key', 500);
  }
  const privateKey = signingKeyResult.value.privateKey;
  const keyId = signingKeyResult.value.kid;

  if (accessTtlResult.status === 'rejected') {
    log.error('Failed to load access token lifetime', {}, accessTtlResult.reason as Error);
    return oauthError(c, 'server_error', 'Failed to load token configuration', 500);
  }
  const baseExpiresIn = accessTtlResult.value;
  // Apply Profile-based TTL limit (Human Auth / AI Ephemeral Auth two-layer model)
  // RFC 6749 §4.2.2: Access token lifetime is controlled by the authorization server
  // A wallet grant's token is short-lived: it is used once, at the credential endpoint, and its
  // revocation record (kept for an hour) must outlast it.
  const expiresIn = Math.min(
    baseExpiresIn,
    tenantProfile.max_token_ttl_seconds,
    isWalletClient(clientMetadata) ? 600 : Number.MAX_SAFE_INTEGER
  );

  if (accountRouteResult.status === 'rejected') {
    log.error(
      'Token subject account route resolution failed',
      {},
      accountRouteResult.reason as Error
    );
    return oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503);
  }
  if (accountRouteResult.value) return accountRouteResult.value;

  let configuredRefreshTokenExpiresIn: number | undefined;
  if (shouldIssueRefreshToken) {
    if (refreshTtlResult.status === 'rejected') {
      log.error('Failed to load refresh token lifetime', {}, refreshTtlResult.reason as Error);
      return oauthError(c, 'server_error', 'Failed to load token configuration', 500);
    }
    configuredRefreshTokenExpiresIn = refreshTtlResult.value;
  }

  // Note: For Authorization Code Flow (response_type=code), scope-based claims
  // (profile, email, etc.) should be returned from the UserInfo endpoint, NOT in the ID token.
  // Only response_type=id_token (Implicit Flow) should include these claims in the ID token.
  // See OpenID Connect Core 5.4: "The Claims requested by the profile, email, address, and
  // phone scope values are returned from the UserInfo Endpoint"
  const authCtx = createAccountAuthContextFromHono(c, tenantId);
  try {
    await timeTokenRequestDiagnosticOperation(c, 'token_account_state_assert', () =>
      ensureAccountAuthenticationState(c.env, tenantId, authCodeData.sub, () =>
        findCanonicalAccountAuthenticationState(authCtx.coreAdapter, tenantId, authCodeData.sub)
      )
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'account_authentication_not_allowed') {
      return oauthError(
        c,
        'invalid_grant',
        'The provided authorization grant is invalid, expired, or revoked',
        400
      );
    }
    return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
  }
  // A0: admit the code's bound (auth state, Core, auth state); minted with what is admitted. A
  // non-account code never reaches the end-user steps.
  const codeBoundSubject = { tenantId, userId: authCodeData.sub };
  const codePlan = authCodeData.grant_bound_plan;
  if (codePlan.kind === 'non_account') {
    return oauthError(c, 'invalid_grant', 'Authorization code is invalid or expired', 400);
  }
  const codeAdmission = await timeTokenRequestDiagnosticOperation(c, 'token_grant_admit', () =>
    admitCodeBound(c.env, codeBoundSubject, codePlan)
  );
  if (codeAdmission.outcome === 'unavailable') {
    return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
  }
  if (codeAdmission.outcome === 'deny') {
    log.warn('Authorization code grant refused at admission', { code: codeAdmission.reason });
    return oauthError(
      c,
      'invalid_grant',
      'The provided authorization grant is invalid, expired, or revoked',
      400
    );
  }
  let subjectAccount: Awaited<ReturnType<typeof findCanonicalRuntimeAccount>> = null;
  const [subjectAccountResult, tenantRBACClaimsConfigResult, consentWithdrawalResult] =
    await Promise.allSettled([
      timeTokenRequestDiagnosticOperation(c, 'token_subject_account', () =>
        findCanonicalRuntimeAccount(authCtx.coreAdapter, tenantId, authCodeData.sub)
      ),
      timeTokenRequestDiagnosticOperation(c, 'token_rbac_config', () =>
        resolveTenantRBACClaimsConfig(c.env, tenantId)
      ),
      timeTokenRequestDiagnosticOperation(c, 'token_consent_withdrawal', () =>
        readConsentWithdrawal(authCtx.coreAdapter, {
          tenantId,
          userId: authCodeData.sub,
          clientId: client_id,
        })
      ),
    ] as const);
  // A code granted under a consent the user has since withdrawn ends with it (no new family): it
  // recorded an earlier generation, or, one recorded before generations, was issued before.
  if (consentWithdrawalResult.status === 'rejected') {
    log.error(
      'Failed to read the consent withdrawal for token issuance',
      {},
      consentWithdrawalResult.reason as Error
    );
    // The code is consumed already: a retry cannot succeed, so the client starts again.
    return oauthError(
      c,
      'invalid_grant',
      'The authorization grant could not be confirmed; start the authorization again',
      400
    );
  }
  const consentWithdrawal = consentWithdrawalResult.value;
  if (
    isOAuthClientConsentGrantWithdrawn(consentWithdrawal, {
      generation: authCodeData.consent_generation,
      issuedAt: authCodeData.created_at,
    })
  ) {
    return oauthError(c, 'invalid_grant', CONSENT_WITHDRAWN_DESCRIPTION, 400);
  }
  // Identity assurance: the client's minimum IAL, and the scope map for the scopes the code was
  // granted (while assurance is on). The code is spent already, so a read that fails sends the
  // client back to start again. Direct Auth finishes here too.
  const authCodeIalError = await enforceTokenIdentityAssurance(c, {
    tenantId,
    userId: authCodeData.sub,
    scope: authCodeData.scope,
    clientMetadata: clientMetadata,
    assuranceSettings: assurance.settings,
    clientId: client_id,
    refusal: { error: 'invalid_grant', status: 400 },
    onUnavailable: 'restart',
  });
  if (authCodeIalError) return authCodeIalError;
  if (subjectAccountResult.status === 'fulfilled') {
    subjectAccount = subjectAccountResult.value;
    if (!subjectAccount && tokenPIIRequirement.requiresPII) {
      const piiAccess = canIssueTokenWithPIIStatus('failed', {
        requiresPII: tokenPIIRequirement.requiresPII,
      });
      if (!piiAccess.ok) {
        return oauthError(c, piiAccess.error, piiAccess.error_description, 400);
      }
    }
  } else {
    log.error(
      'Failed to evaluate subject PII status for token issuance',
      {},
      subjectAccountResult.reason as Error
    );
    if (tokenPIIRequirement.requiresPII) {
      return oauthError(
        c,
        'temporarily_unavailable',
        'Requested claims require PII that is not currently available',
        400
      );
    }
  }

  if (subjectAccountResult.status === 'rejected') {
    return oauthError(
      c,
      'temporarily_unavailable',
      'Account authorization state is unavailable',
      503
    );
  }
  if (subjectAccount?.registration_state === 'guest' || authCodeData.amr?.includes('anon')) {
    try {
      await assertGuestSessionAuthenticationAllowed(
        authCtx.coreAdapter,
        tenantId,
        authCodeData.sub
      );
    } catch (error) {
      return error instanceof Error && error.message === 'account_authentication_not_allowed'
        ? oauthError(c, 'invalid_grant', 'The account is no longer available', 400)
        : oauthError(c, 'temporarily_unavailable', 'Account state is unavailable', 503);
    }
    const guestClient = await loadClientContractCached(
      c,
      c.env.AUTHRIM_CONFIG,
      c.env,
      tenantId,
      client_id
    );
    if (!areGuestScopesAllowed(guestClient?.guestAuth, authCodeData.scope ?? '')) {
      return oauthError(
        c,
        'invalid_scope',
        'The client does not permit the requested guest scopes',
        400
      );
    }
  }

  if (tenantRBACClaimsConfigResult.status === 'rejected') {
    throw tenantRBACClaimsConfigResult.reason;
  }
  const tenantRBACClaimsConfig = tenantRBACClaimsConfigResult.value;
  const optionalFeatureState = await optionalFeatureStatePromise;
  if (!optionalFeatureState.ok) throw optionalFeatureState.error;
  const [
    policyEmbeddingEnabled,
    idLevelPermissionsEnabled,
    customClaimsEnabled,
    nativeSSOGloballyEnabled,
  ] = optionalFeatureState.value;

  // Phase 1 RBAC: Fetch RBAC claims for tokens
  let accessTokenRBACClaims: Awaited<ReturnType<typeof getAccessTokenRBACClaims>> = {};
  let idTokenRBACClaims: Awaited<ReturnType<typeof getIDTokenRBACClaims>> = {};
  try {
    [accessTokenRBACClaims, idTokenRBACClaims] = await timeTokenRequestDiagnosticOperation(
      c,
      'token_rbac_claims',
      () =>
        Promise.all([
          getAccessTokenRBACClaims(tokenRBACDatabases(c, authCtx), authCodeData.sub, {
            cache: c.env.REBAC_CACHE,
            env: c.env,
            claimsConfig: tenantRBACClaimsConfig.accessToken,
            tenantId,
          }),
          getIDTokenRBACClaims(tokenRBACDatabases(c, authCtx), authCodeData.sub, {
            cache: c.env.REBAC_CACHE,
            env: c.env,
            claimsConfig: tenantRBACClaimsConfig.idToken,
            tenantId,
          }),
        ])
    );
  } catch (rbacError) {
    // Log but don't fail - RBAC claims are optional for backward compatibility
    log.error('Failed to fetch RBAC claims', {}, rbacError as Error);
  }

  // Phase 2 Policy Embedding: Evaluate permissions from scope if enabled
  let policyEmbeddingPermissions: string[] = [];
  let policyEmbeddingScopedPermissions: AccessTokenScopedPermission[] = [];
  try {
    if (policyEmbeddingEnabled && authCodeData.scope) {
      const policyEmbedding = await evaluatePermissionEmbeddingForScope(
        tokenRBACDatabases(c, authCtx),
        authCodeData.sub,
        authCodeData.scope,
        {
          cache: c.env.REBAC_CACHE,
          env: c.env,
          tenantId,
          maxPermissions: (await getEmbeddingLimits(c.env, tenantId)).max_embedded_permissions,
        }
      );
      policyEmbeddingPermissions = policyEmbedding.permissions;
      policyEmbeddingScopedPermissions = policyEmbedding.scopedPermissions;
    }
  } catch (policyError) {
    // Log but don't fail - policy embedding is optional
    log.error('Failed to evaluate policy permissions', {}, policyError as Error);
  }

  // Phase 8.2: ID-level Resource Permissions
  const idLevelPermissions = await embeddedResourcePermissions(
    c,
    authCtx,
    authCodeData.sub,
    'authorization_code',
    idLevelPermissionsEnabled
  );

  // The sub the app receives in every token of this grant (an access token needs no openid scope
  // for it), derived before the access token is signed: the ID token below needs its at_hash.
  const issuedSubject = await deriveIssuedSubject(
    c,
    tenantId,
    client_id,
    clientMetadata,
    authCodeData.sub
  );
  if (!issuedSubject.ok) return issuedSubject.response;
  const issuedSub = issuedSubject.sub;

  // Phase 8.2: Custom Claims Evaluation
  let customClaims: Record<string, unknown> = {};
  try {
    if (customClaimsEnabled) {
      const limits = await getEmbeddingLimits(c.env, getTenantIdFromContext(c));
      const evaluator = createTokenClaimEvaluator(
        createAuthContextFromHono(c, authCtx.tenantId).coreAdapter,
        c.env.REBAC_CACHE,
        {
          maxCustomClaims: limits.max_custom_claims,
        }
      );

      // Build evaluation context
      const claimContext: TokenClaimEvaluationContext = {
        tenant_id: getTenantIdFromContext(c),
        subject_id: authCodeData.sub,
        // A template that outputs the subject gives the app's, never the account's id.
        issued_subject_id: issuedSub,
        client_id: client_id,
        scope: authCodeData.scope || '',
        roles: accessTokenRBACClaims.authrim_roles || [],
        permissions: policyEmbeddingPermissions,
      };

      // Evaluate for access token
      const result = await evaluator.evaluate(claimContext, 'access');
      // The evaluator already refuses reserved names; filter again so a rule can never carry a
      // server-computed authorization claim (authrim_roles, authrim_groups, ...) into the token.
      customClaims = Object.fromEntries(
        Object.entries(result.claims_to_add).filter(
          ([name]) => !(RESERVED_CLAIMS as readonly string[]).includes(name)
        )
      );

      // Log overrides for audit
      if (result.claim_overrides.length > 0) {
        log.info('Claim overrides occurred', {
          overrideCount: result.claim_overrides.length,
          userId: authCodeData.sub,
          action: 'CUSTOM_CLAIMS',
        });
      }
    }
  } catch (customClaimsError) {
    // Log but don't fail - custom claims are optional
    log.error('Failed to evaluate custom claims', {}, customClaimsError as Error);
  }

  // Generate Access Token FIRST (needed for at_hash in ID token)
  const accessTokenClaims: {
    iss: string;
    sub: string;
    aud: AccessTokenAudience;
    scope: string;
    client_id: string;
    claims?: string;
    claims_request_protected?: boolean;
    cnf?: { jkt?: string; 'x5t#S256'?: string };
    // Phase 1 RBAC claims
    authrim_roles?: string[];
    // Phase 2 Policy Embedding (type-level permissions)
    authrim_permissions?: string[];
    authrim_scoped_permissions?: AccessTokenScopedPermission[];
    // Phase 8.2: ID-level Resource Permissions
    authrim_resource_permissions?: string[];
    // Phase 8.2: Custom Claims (dynamic via [key: string]: unknown)
    [key: string]: unknown;
  } = {
    // Phase 8.2: Add custom claims from rule evaluation
    ...customClaims,
    // Phase 1 RBAC: the server-computed authorization claims are assigned after the custom claims,
    // so no rule can replace authrim_roles / authrim_groups / authrim_scoped_*.
    ...accessTokenRBACClaims,
    // Protocol claims are assigned last so no evaluated or derived claim can replace the grant.
    iss: getRequestIssuer(c),
    sub: authCodeData.sub,
    aud: audienceResolution.audience,
    scope: authCodeData.scope,
    client_id: client_id,
    token_use: 'access',
    // The consent generation the code was granted under (checked current above), so a withdrawal
    // ends this token too.
    ...accessTokenConsentClaims({
      generation: authCodeData.consent_generation ?? consentWithdrawal.generation,
      consentClientId: client_id,
      tokenClientId: client_id,
    }),
    // The information release the authorization was approved for (UserInfo holds to it).
    [RELEASE_APPROVAL_CLAIM]: authCodeData.release_approval ?? [],
  };

  // Phase 2 Policy Embedding: Add evaluated permissions
  applyEmbeddedPermissions(
    accessTokenClaims,
    policyEmbeddingEnabled !== false,
    policyEmbeddingPermissions,
    policyEmbeddingScopedPermissions
  );

  // Phase 8.2: Add ID-level resource permissions
  if (idLevelPermissions.length > 0) {
    accessTokenClaims.authrim_resource_permissions = idLevelPermissions;
  }

  // Add claims parameter if it was requested during authorization
  if (authCodeData.claims) {
    accessTokenClaims.claims = authCodeData.claims;
    accessTokenClaims.claims_request_protected = authCodeData.claimsRequestProtected === true;
  }

  // A token of a wallet that authenticated with its client attestation says so; the credential
  // endpoint accepts no other grant (a stored client of the same id gets no such token).
  // Set for a wallet and for nobody else, whatever a claim rule produced.
  if (walletClient) accessTokenClaims.attestation_authenticated = true;
  else delete accessTokenClaims.attestation_authenticated;

  // Add DPoP confirmation (cnf) claim if DPoP is used
  if (dpopJkt || authorizationCodeMTLSThumbprint) {
    accessTokenClaims.cnf = {
      ...(dpopJkt ? { jkt: dpopJkt } : {}),
      ...(authorizationCodeMTLSThumbprint ? { 'x5t#S256': authorizationCodeMTLSThumbprint } : {}),
    };
  }

  // Assurance (include_in_access_token): how the user authenticated, as RFC 9068 carries it.
  if (
    assurance.settings['assurance.enabled'] === true &&
    assurance.settings['assurance.include_in_access_token'] === true
  ) {
    accessTokenClaims.auth_time = authCodeData.auth_time;
    // The acr of the AAL reached and the methods proven (one only registered is not). A code from
    // before assurance was on records neither, so its access token names none.
    if (authCodeData.aal) {
      if (authCodeData.assurance_acr) accessTokenClaims.acr = authCodeData.assurance_acr;
      if (authCodeData.assurance_amr?.length) accessTokenClaims.amr = authCodeData.assurance_amr;
    }
  }

  // RFC 9396: Add authorization_details to access token if present
  if (authCodeData.authorizationDetails) {
    try {
      accessTokenClaims.authorization_details = JSON.parse(authCodeData.authorizationDetails);
    } catch {
      log.warn('Failed to parse authorization_details for access token', { action: 'RAR' });
    }
  }

  const accessTokenSubject = await sealedTokenSubject(
    c,
    tenantId,
    client_id,
    issuedSub,
    authCodeData.sub
  );
  if (!accessTokenSubject.ok) return accessTokenSubject.response;
  // After every other claim: the sub the app receives and, when it is not the user's id, the sealed
  // account reference (accessTokenConsentClaims leaves it unset).
  Object.assign(accessTokenClaims, accessTokenSubject.claims);

  let accessToken: string;
  let tokenJti: string;
  try {
    // Generate region-aware JTI for token revocation sharding
    const result = await timeTokenRequestDiagnosticOperation(c, 'token_access_create', async () => {
      const { jti: regionAwareJti } = await generateRegionAwareJti(
        c.env,
        getTenantIdFromContext(c)
      );
      return createAccessToken(accessTokenClaims, privateKey, keyId, expiresIn, regionAwareJti, {
        ...mintBoundOptions(codeAdmission.decision),
        tokenFamily: c.env,
      });
    });
    accessToken = result.token;
    tokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create access token', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create access token',
      },
      500
    );
  }

  // From here the access token is signed. `issued` is the request's ledger of what it minted;
  // leaving the region below without `published` (any early return or a thrown error) abandons
  // everything in it in one place, the `finally` at the end of the handler. Branches that already
  // abandoned set `settled`.
  const accessTokenExpiresAtMs = Date.now() + expiresIn * 1000;
  const issued: {
    family?: { jti: string; version: number };
    published: boolean;
    settled: boolean;
  } = { published: false, settled: false };
  // The ledger's tokens that will not be returned: the access JTI revoked directly when
  // `revokeAccess` (a caller may already have), the family exactly by its first JTI, and,
  // independently in authority mode, both handed to the code store as pending obligations.
  const abandonIssued = async (reason: string, options: { revokeAccess: boolean }) => {
    issued.settled = true;
    const family = issued.family;
    if (!options.revokeAccess && !family && codeAuthorityMode !== 'authority') return;
    const failed = (error: unknown) => {
      log.error('Failed to revoke tokens that will not be returned', {}, error as Error);
      return false;
    };
    await abandonCodeIssuance(c, {
      mode: codeAuthorityMode,
      codeStub: authCodeStore,
      obligations: {
        tenantId: getTenantIdFromContext(c),
        code: validCode,
        redemptionId: redemptionId ?? '',
        accessTokenJti: tokenJti,
        accessTokenExpiresAtMs,
        ...(family
          ? { refresh: { jti: family.jti, owner: authCodeData.sub, clientId: client_id } }
          : {}),
      },
      metric: family ? 'auth_code_family_abandoned' : 'auth_code_access_abandoned',
      reason,
      revoke: async () => {
        const results = await Promise.all([
          ...(options.revokeAccess
            ? [
                revokeToken(c.env, tokenJti, expiresIn, reason, getTenantIdFromContext(c)).then(
                  () => true,
                  failed
                ),
              ]
            : []),
          ...(family
            ? [
                revokeExactRefreshFamily(c.env, {
                  tenantId: getTenantIdFromContext(c),
                  clientId: client_id,
                  userId: authCodeData.sub,
                  locatorJti: family.jti,
                  firstJti: family.jti,
                  reason,
                }).then((outcome) => outcome !== 'skipped', failed),
              ]
            : []),
        ]);
        return results.every(Boolean);
      },
    });
  };

  try {
    // Calculate at_hash for ID Token
    // https://openid.net/specs/openid-connect-core-1_0.html#CodeIDToken
    let atHash: string;
    try {
      atHash = await calculateAtHash(accessToken);
    } catch (error) {
      log.error('Failed to calculate at_hash', {}, error as Error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to calculate token hash',
        },
        500
      );
    }

    // ===== OIDC Native SSO 1.0 (draft-07) =====
    // Generate device_secret for mobile/desktop SSO scenarios
    // The device_secret is returned only once and must be stored securely by the client
    // (e.g., iOS Keychain, Android Keystore)
    let deviceSecret: string | undefined;
    let dsHash: string | undefined;
    let issuedDeviceSecretEntity: DeviceSecret | undefined;

    // Check if Native SSO is enabled (feature flag + client configuration)
    const clientNativeSSOIssuanceEligible = isNativeSSOIssuanceEligible(
      clientMetadata,
      formData.channel
    );

    // A device_secret obtains tokens without the user, as a refresh token does: it is issued only
    // with a grant that gets a refresh token (for OpenID Connect, one with offline_access).
    if (
      nativeSSOGloballyEnabled &&
      clientNativeSSOIssuanceEligible &&
      authCodeData.sid &&
      shouldIssueRefreshToken
    ) {
      try {
        const nativeSSOConfig = await getNativeSSOConfig(c.env);
        const deviceSecretRepo = new DeviceSecretRepository(authCtx.coreAdapter, tenantId);
        const deviceInstallationRepo = new DeviceInstallationRepository(
          authCtx.coreAdapter,
          tenantId
        );

        // Check max device secrets per user (revoke oldest if exceeded)
        const userSecrets = await deviceSecretRepo.findByUserId(authCodeData.sub, tenantId);
        let activeSecrets = userSecrets.filter((s) => s.is_active === 1);

        if (
          nativeSSOConfig.deviceSecretRotationPolicy === 'explicit' &&
          nativeSSOConfig.deviceSecretRotationOverlapSeconds === 0
        ) {
          const rotationCandidates = activeSecrets.filter(
            (secret) => secret.session_id === authCodeData.sid && secret.revoked_at === undefined
          );

          for (const secret of rotationCandidates) {
            await deviceSecretRepo.revoke(secret.id, 'rotation', tenantId);
          }

          if (rotationCandidates.length > 0) {
            const rotatedSecretIds = new Set(rotationCandidates.map((secret) => secret.id));
            activeSecrets = activeSecrets.filter((secret) => !rotatedSecretIds.has(secret.id));
            log.info('Rotated existing device secrets', {
              count: rotationCandidates.length,
              userIdPrefix: authCodeData.sub.substring(0, 8),
              sessionIdPrefix: authCodeData.sid.substring(0, 8),
              action: 'NativeSSO',
            });
          }
        }

        if (activeSecrets.length >= nativeSSOConfig.maxDeviceSecretsPerUser) {
          if (nativeSSOConfig.maxSecretsBehavior === 'revoke_oldest') {
            // Revoke oldest secrets to make room
            const sortedByCreation = activeSecrets.sort((a, b) => a.created_at - b.created_at);
            const toRevoke = sortedByCreation.slice(
              0,
              activeSecrets.length - nativeSSOConfig.maxDeviceSecretsPerUser + 1
            );
            for (const secret of toRevoke) {
              await deviceSecretRepo.revoke(secret.id, 'max_secrets_exceeded', tenantId);
            }
            log.info('Revoked oldest device secrets', {
              count: toRevoke.length,
              userIdPrefix: authCodeData.sub.substring(0, 8),
              action: 'NativeSSO',
            });
          } else {
            // Reject mode: do not issue new device_secret
            log.warn('Max device secrets reached, rejecting new secret', {
              userIdPrefix: authCodeData.sub.substring(0, 8),
              action: 'NativeSSO',
            });
            // Continue without issuing device_secret (not a fatal error)
          }
        }

        // Only create if we have room (after potential revocation) or if revoke_oldest was used
        const canCreate =
          nativeSSOConfig.maxSecretsBehavior === 'revoke_oldest' ||
          activeSecrets.length < nativeSSOConfig.maxDeviceSecretsPerUser;

        if (canCreate) {
          // Create new device secret
          const deviceSecretTTLMs = nativeSSOConfig.deviceSecretTTLDays * 24 * 60 * 60 * 1000;
          const result = await deviceSecretRepo.createSecret({
            user_id: authCodeData.sub,
            session_id: authCodeData.sid,
            client_id,
            trust_group_id: getClientTrustGroup(clientMetadata),
            device_name: normalizeDeviceSecretName(formData.device_name),
            device_platform: normalizeDeviceSecretPlatform(formData.device_platform),
            ttl_ms: deviceSecretTTLMs,
          });

          // Check if creation was successful (result has 'secret' property)
          // CreateDeviceSecretResult has { secret, entity }
          // DeviceSecretValidationResult has { ok: false, reason: ... } or { ok: true, entity: ... }
          if ('secret' in result) {
            deviceSecret = result.secret;
            issuedDeviceSecretEntity = result.entity;

            // Calculate ds_hash (same algorithm as at_hash: SHA-256 left-half base64url)
            dsHash = await calculateDsHash(deviceSecret);
            await deviceInstallationRepo.ensureForDeviceSecret(result.entity);

            try {
              await recordDeviceSecretRouteHint(c.env, {
                secret: deviceSecret,
                tenantId,
                accountId: `account:${authCodeData.sub}`,
                issuedAt: result.entity.created_at,
                expiresAt: result.entity.expires_at,
              });
            } catch (error) {
              await deviceSecretRepo.revoke(result.entity.id, 'route_hint_write_failed', tenantId);
              deviceSecret = undefined;
              issuedDeviceSecretEntity = undefined;
              dsHash = undefined;
              log.error('Failed to create device secret route hint', {
                action: 'NativeSSO',
                errorType: error instanceof Error ? error.name : 'Unknown',
              });
            }

            if (deviceSecret) {
              log.info('Created device secret', {
                userIdPrefix: authCodeData.sub.substring(0, 8),
                sessionIdPrefix: authCodeData.sid.substring(0, 8),
                expiresInDays: nativeSSOConfig.deviceSecretTTLDays,
                action: 'NativeSSO',
              });
            }
          } else if ('ok' in result && result.ok === false) {
            // Creation failed (likely limit_exceeded)
            log.warn('Device secret creation returned failure', {
              reason: result.reason,
              action: 'NativeSSO',
            });
          }
        }
      } catch (error) {
        // Log error but don't fail the token request - Native SSO is a convenience feature
        log.error('Failed to create device secret', { action: 'NativeSSO' }, error as Error);
        // deviceSecret and dsHash remain undefined
      }
    }

    // Generate ID Token with at_hash and auth_time
    // Phase 1 RBAC: Include RBAC claims in ID Token
    // Note: sid is required for RP-Initiated Logout per OIDC Session Management 1.0
    // Note: ds_hash is included when Native SSO is enabled (OIDC Native SSO 1.0)
    let idTokenClaims: Record<string, unknown> = {
      iss: getRequestIssuer(c),
      sub: authCodeData.sub,
      aud: client_id,
      nonce: authCodeData.nonce,
      at_hash: atHash, // OIDC spec requirement for code flow
      auth_time: authCodeData.auth_time, // OIDC Core Section 2: Time when End-User authentication occurred
      ...(authCodeData.acr && { acr: authCodeData.acr }),
      ...(authCodeData.amr?.length && { amr: authCodeData.amr }),
      ...(authCodeData.sid && { sid: authCodeData.sid }), // OIDC Session Management: Session ID for RP-Initiated Logout
      ...(dsHash && { ds_hash: dsHash }), // OIDC Native SSO 1.0: Device Secret Hash
      // Phase 1 RBAC: Add RBAC claims to ID token
      ...idTokenRBACClaims,
    };

    // Whether the request allowed eduperson_assurance into this ID token (see below).
    let idTokenAssuranceReleased = false;
    const shouldEvaluateIdTokenClaims =
      parsedClaimsRequest.request &&
      (Object.keys(parsedClaimsRequest.request.id_token).length > 0 ||
        hasSAORulesForTarget(parsedClaimsRequest.request, 'id_token'));

    if (shouldEvaluateIdTokenClaims && parsedClaimsRequest.request) {
      try {
        const piiCtx = createPIIContextFromHono(c, tenantId);
        const user = await loadOIDCClaimsUser(c, tenantId, authCodeData.sub, piiCtx);
        const availableClaims: Record<string, unknown> = {
          ...(user ? buildStandardUserClaims(user) : {}),
          sub: authCodeData.sub,
          auth_time: authCodeData.auth_time,
          ...(authCodeData.acr ? { acr: authCodeData.acr } : {}),
          ...(authCodeData.amr?.length ? { amr: authCodeData.amr } : {}),
        };
        const grantedIdTokenScopes = (authCodeData.scope || '').split(' ').filter(Boolean);
        // eduperson_assurance comes from the person's evidence, read now and only when this ID
        // token's claims request asks for it and the tenant has values to release. A failed read
        // releases nothing (and is logged).
        const assuranceClaims = await resolveAssuranceClaims({
          target: 'id_token',
          tenantId,
          userId: authCodeData.sub,
          scopes: grantedIdTokenScopes,
          claimsRequest: parsedClaimsRequest.request,
          clientPolicy: clientMetadata,
          includeScopeClaims: false,
          requestScope: c,
          loadSettings: async () => assuranceSettings,
          getAdapter: () => piiCtx.coreAdapter,
          onError: (message, error) => log.error(message, { clientId: client_id }, error as Error),
        });
        // A `sub` value the claims request names is the sub the app receives (a pairwise app's),
        // never the account's id.
        const subjectValue = claimsRequestRestrictsSub(parsedClaimsRequest.request, 'id_token')
          ? await deriveIDTokenSubject(
              idTokenReleaseContext(c, tenantId, client_id, clientMetadata),
              authCodeData.sub
            )
          : undefined;
        // Only the server-computed claims the app's Destination Profile discloses for the ID token
        // (and the granted scopes allow) are handed to the SAO rules, as deep copies: an abort or an
        // omit cannot tell the app what its profile does not release. The others are left out of
        // this evaluation; the release below applies the profile to the claims as before.
        const saoInitialClaims: Record<string, unknown> = { ...idTokenClaims };
        for (const name of Object.keys(idTokenRBACClaims)) delete saoInitialClaims[name];
        Object.assign(
          saoInitialClaims,
          await resolveDisclosedServerClaims({
            env: c.env,
            tenantId,
            clientId: client_id,
            selector: clientMetadata.identity_mapping,
            surface: 'id_token',
            grantedScopes: grantedIdTokenScopes,
            claims: idTokenRBACClaims,
          })
        );
        const requestedIdTokenClaims = evaluateClaimsForTarget({
          target: 'id_token',
          ...(subjectValue !== undefined ? { subjectValue } : {}),
          claimsRequest: parsedClaimsRequest.request,
          initialClaims: saoInitialClaims,
          availableClaims: {
            ...availableClaims,
            ...(assuranceClaims.eduperson_assurance
              ? { eduperson_assurance: assuranceClaims.eduperson_assurance }
              : {}),
          },
          grantedScopes: grantedIdTokenScopes,
          clientPolicy: clientMetadata,
          includeScopeClaims: false,
          requestIntegrityProtected: authCodeData.claimsRequestProtected === true,
        });
        if (!requestedIdTokenClaims.ok) {
          return oauthError(
            c,
            requestedIdTokenClaims.error,
            requestedIdTokenClaims.error_description,
            400
          );
        }
        idTokenClaims = requestedIdTokenClaims.claims;
        idTokenAssuranceReleased = Boolean(assuranceClaims.eduperson_assurance);
      } catch (claimsError) {
        if (claimsError instanceof DisclosedServerClaimsUnavailableError) {
          // The identity mapping could not be read: retryable, and no claim is guessed.
          log.error('Identity mapping unavailable for ID token claims', {
            code: claimsError.code,
          });
          return oauthError(
            c,
            'temporarily_unavailable',
            'Identity mapping is temporarily unavailable',
            503
          );
        }
        log.error('Failed to evaluate requested ID token claims', {}, claimsError as Error);
        return oauthError(c, 'server_error', 'Failed to evaluate requested ID token claims', 500);
      }
    }

    const mappedIdTokenClaims = await timeTokenRequestDiagnosticOperation(
      c,
      'token_identity_mapping',
      () =>
        applyOIDCIdentityMappingToIDTokenClaims(
          c,
          tenantId,
          client_id,
          clientMetadata,
          idTokenClaims,
          splitScope(authCodeData.scope),
          // The claims request and the client's policy allowed eduperson_assurance already (as
          // authorize judges it for an ID token): a Destination Profile field naming no scope does
          // not ask for it again. Every other claim is held to the scopes as before.
          idTokenAssuranceReleased ? { authorizedClaimNames: ['eduperson_assurance'] } : undefined
        )
    );
    if (!mappedIdTokenClaims.ok) {
      return mappedIdTokenClaims.response;
    }
    idTokenClaims = mappedIdTokenClaims.claims;

    const idTokenConsent = await timeTokenRequestDiagnosticOperation(
      c,
      'token_attribute_consent',
      () =>
        Promise.resolve(
          enforceOIDCAttributeReleaseConsentForIDTokenClaims(
            c,
            clientMetadata,
            authCodeData.release_approval,
            idTokenClaims,
            mappedIdTokenClaims.optional
          )
        )
    );
    if (!idTokenConsent.ok) {
      return idTokenConsent.response;
    }
    idTokenClaims = idTokenConsent.claims;

    // A wallet asks for credentials, not an OIDC login: it gets no ID token.
    let idToken: string | undefined;
    if (!walletClient) {
      try {
        // Check if client requests SD-JWT ID Token (RFC 9901)
        // SD-JWT for a client that requests it, where the tenant enables it (feature.enable_sd_jwt).
        const useSDJWT =
          clientMetadata.id_token_signed_response_type === 'sd-jwt' &&
          (await resolvePolicyFlags(c.env, getTenantIdFromContext(c))).sdJwt;

        if (useSDJWT) {
          // Create SD-JWT ID Token with selective disclosure
          const rawSelectiveClaims = clientMetadata.sd_jwt_selective_claims;
          const selectiveClaims: string[] = Array.isArray(rawSelectiveClaims)
            ? rawSelectiveClaims
            : ['email', 'phone_number', 'address', 'birthdate'];
          idToken = await createClientSDJWTIDToken(
            c.env,
            tenantId,
            clientMetadata,
            idTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
            await lifetimes.idToken(),
            selectiveClaims,
            {
              userId: authCodeData.sub,
              consentGeneration: authCodeData.consent_generation ?? consentWithdrawal.generation,
              releaseApproval: authCodeData.release_approval,
            }
          );
          log.debug('Created SD-JWT ID Token', { clientId: client_id, action: 'SD-JWT' });
        } else {
          // For Authorization Code Flow, ID token should only contain standard claims
          // Scope-based claims (profile, email) are returned from UserInfo endpoint
          const idTokenExpiresIn = await lifetimes.idToken();
          idToken = await timeTokenRequestDiagnosticOperation(c, 'token_id_create', () =>
            createClientIDToken(
              c.env,
              tenantId,
              clientMetadata,
              idTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
              idTokenExpiresIn,
              {
                userId: authCodeData.sub,
                consentGeneration: authCodeData.consent_generation ?? consentWithdrawal.generation,
                releaseApproval: authCodeData.release_approval,
              }
            )
          );
        }

        // JWE: Check if client requires ID token encryption (RFC 7516)
        // Note: SD-JWT can also be encrypted (nested: SD-JWT inside JWE)
        // Note: clientMetadata was already fetched during client authentication above
        if (isIDTokenEncryptionRequired(clientMetadata)) {
          const alg = clientMetadata.id_token_encrypted_response_alg as string;
          const enc = clientMetadata.id_token_encrypted_response_enc as string;

          // Validate encryption algorithms
          try {
            validateJWEOptions(alg, enc);
          } catch (validationError) {
            // Security: Log internal details but return generic message to prevent information leakage
            log.error('Invalid JWE options', { validationError });
            return c.json(
              {
                error: 'invalid_client_metadata',
                error_description: 'Client encryption configuration is invalid',
              },
              400
            );
          }

          // Get client's public key for encryption
          const publicKey = await getClientPublicKey(
            clientMetadata,
            undefined,
            alg as JWEAlgorithm
          );
          if (!publicKey) {
            log.error('Client requires encryption but no public key available', {});
            return c.json(
              {
                error: 'invalid_client_metadata',
                error_description:
                  'Client requires ID token encryption but no public key (jwks or jwks_uri) is configured',
              },
              400
            );
          }

          // Encrypt the signed ID token (nested JWT: JWS inside JWE)
          try {
            idToken = await encryptJWT(idToken, publicKey, {
              alg: alg as JWEAlgorithm,
              enc: enc as JWEEncryption,
              cty: 'JWT', // Content type is JWT (the signed ID token)
              kid: publicKey.kid,
            });
          } catch (encryptError) {
            log.error('Failed to encrypt ID token', {}, encryptError as Error);
            return c.json(
              {
                error: 'server_error',
                error_description: 'Failed to encrypt ID token',
              },
              500
            );
          }
        }
      } catch (error) {
        log.error('Failed to create ID token', {}, error as Error);
        return c.json(
          {
            error: 'server_error',
            error_description: 'Failed to create ID token',
          },
          500
        );
      }
    }

    // A0: the admission again before a refresh token family is created (a transition may have
    // landed since the first one), so a refusal or an outage here leaves no family behind.
    const codeRecheck = await recheckBound(c.env, codeBoundSubject, codeAdmission.recheck).catch(
      () => 'unavailable' as const
    );
    if (codeRecheck !== 'allow') {
      await abandonIssued('Authorization grant revoked during token issuance', {
        revokeAccess: true,
      });
      return codeRecheck === 'deny'
        ? oauthError(
            c,
            'invalid_grant',
            'The provided authorization grant is invalid, expired, or revoked',
            400
          )
        : oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
    }

    // Generate Refresh Token
    // https://tools.ietf.org/html/rfc6749#section-6
    let refreshToken: string | undefined;
    let refreshTokenJti: string | undefined;
    let refreshTokenExpiresIn = configuredRefreshTokenExpiresIn;
    const codeObligations = (): RegisterIssuedTokensV2Request => ({
      tenantId: getTenantIdFromContext(c),
      code: validCode,
      redemptionId: redemptionId ?? '',
      accessTokenJti: tokenJti,
      accessTokenExpiresAtMs,
      ...(refreshTokenJti
        ? { refresh: { jti: refreshTokenJti, owner: authCodeData.sub, clientId: client_id } }
        : {}),
    });
    const revokeMintedTokens = (reason: string) =>
      Promise.allSettled([
        revokeToken(c.env, tokenJti, expiresIn, reason, getTenantIdFromContext(c)),
        ...(refreshTokenJti
          ? [
              revokeToken(
                c.env,
                refreshTokenJti,
                refreshTokenExpiresIn ?? 86400 * 30,
                reason,
                getTenantIdFromContext(c)
              ),
            ]
          : []),
      ]);

    if (shouldIssueRefreshToken) {
      if (refreshTokenExpiresIn === undefined) {
        return oauthError(c, 'server_error', 'Failed to load token configuration', 500);
      }
      const refreshTokenTtl = refreshTokenExpiresIn;
      const refreshTokenSubject = await sealedTokenSubject(
        c,
        tenantId,
        client_id,
        issuedSub,
        authCodeData.sub
      );
      if (!refreshTokenSubject.ok) return refreshTokenSubject.response;
      try {
        const refreshTokenClaims = {
          iss: getRequestIssuer(c),
          // The sub the app receives and the sealed account reference (the rotator below keeps the
          // account's id).
          ...refreshTokenSubject.claims,
          aud: client_id,
          scope: authCodeData.scope,
          client_id: client_id,
          resource_aud: audienceResolution.audience,
          ...(dpopJkt || authorizationCodeMTLSThumbprint
            ? {
                cnf: {
                  ...(dpopJkt ? { jkt: dpopJkt } : {}),
                  ...(authorizationCodeMTLSThumbprint
                    ? { 'x5t#S256': authorizationCodeMTLSThumbprint }
                    : {}),
                },
              }
            : {}),
        };

        // V2/V3: Register with RefreshTokenRotator first to get version
        // V3: Uses sharded DO instances for horizontal scaling
        let rtv: number = 1; // Default version for new family
        let familyResult: Awaited<ReturnType<typeof createRefreshTokenFamily>> | undefined;

        if (hasRefreshStore(c.env)) {
          try {
            // A refresh port refuses a family whose lifetime model it could never rotate under,
            // so the grant fails here rather than return a refresh token every refresh refuses.
            const refreshFamilyLifetime = c.env.AUTH_RUNTIME_PORTS?.refreshTokens
              ? await lifetimes.refreshLifetime()
              : undefined;
            familyResult = await timeTokenRequestDiagnosticOperation(
              c,
              'token_refresh_family',
              () =>
                createRefreshTokenFamily(c.env, {
                  userId: authCodeData.sub,
                  clientId: client_id,
                  scope: authCodeData.scope,
                  ttl: refreshTokenTtl,
                  tenantId: getTenantIdFromContext(c),
                  resourceAudience: audienceResolution.audience,
                  // How the user authenticated, so a refresh issues tokens that say the same and keeps
                  // to the assurance this grant met.
                  // The ID token's values as issued (after any claims-request rule omitted one), so a
                  // refreshed ID token says what this one said.
                  authContext: {
                    ...(typeof idTokenClaims.auth_time === 'number'
                      ? { auth_time: idTokenClaims.auth_time }
                      : {}),
                    ...(typeof idTokenClaims.acr === 'string' ? { acr: idTokenClaims.acr } : {}),
                    ...(Array.isArray(idTokenClaims.amr)
                      ? {
                          amr: idTokenClaims.amr.filter(
                            (method): method is string => typeof method === 'string'
                          ),
                        }
                      : {}),
                    // The access token's authentication time, as the first access token gets it
                    // whenever assurance claims are on (whatever the code recorded).
                    assurance_auth_time: authCodeData.auth_time,
                    ...(authCodeData.aal
                      ? {
                          aal: authCodeData.aal,
                          ...(authCodeData.assurance_acr
                            ? { assurance_acr: authCodeData.assurance_acr }
                            : {}),
                          ...(authCodeData.assurance_amr
                            ? { assurance_amr: authCodeData.assurance_amr }
                            : {}),
                        }
                      : {}),
                    ...(authCodeData.pushed_signed_request ? { pushed_signed_request: true } : {}),
                  },
                  consentGeneration: consentWithdrawal.generation,
                  // Kept by the family, so its refreshes release what the authorization approved.
                  releaseApproval: authCodeData.release_approval ?? [],
                  // The sub the ID token carries for this app, which every refresh must give again.
                  issuedSubject: issuedSub,
                  // A0: the family carries the code's admitted bound; an unbounded code's family takes
                  // the rotator's Tier-2 bound.
                  ...(codePlan.kind === 'admit' && codeAdmission.decision.kind === 'bound'
                    ? { bound: { kind: 'bound' as const, ms: codeAdmission.decision.ms } }
                    : {}),
                  // The browser session of the grant, so a refreshed ID token names it (sid) and
                  // logout can find the client again.
                  ...(authCodeData.sessionId ? { sessionId: authCodeData.sessionId } : {}),
                  ...(authCodeData.sid ? { sid: authCodeData.sid } : {}),
                  ...(refreshFamilyLifetime ? { lifetime: refreshFamilyLifetime } : {}),
                })
            );
            refreshTokenJti = familyResult.jti;
          } catch (error) {
            log.error('Failed to register refresh token family', {}, error as Error);
            if (c.env.AUTH_RUNTIME_PORTS) {
              // The code is consumed: the access token minted for it is never returned, so it is
              // revoked and given up at the code authority rather than left valid.
              await abandonIssued('initialization_failed', { revokeAccess: true });
            }
            return c.json(
              {
                error: 'server_error',
                error_description: 'Failed to register refresh token',
              },
              500
            );
          }
          rtv = familyResult.family.version;
          issued.family = { jti: familyResult.jti, version: rtv };

          // A0: the family must hold the admitted bound. A rotator that does not echo it (one that
          // predates A0 stores `created_at` instead), or echoes another bound, may have let a
          // revocation since the recheck through: the original bound is checked once more.
          const suppliedBoundMs =
            codePlan.kind === 'admit' && codeAdmission.decision.kind === 'bound'
              ? codeAdmission.decision.ms
              : undefined;
          const familyBound = parseStoredFamilyBound(familyResult.family.bound);
          const boundPersisted =
            suppliedBoundMs !== undefined
              ? familyBound?.kind === 'bound' && familyBound.ms === suppliedBoundMs
              : familyBound !== null;
          if (!boundPersisted) {
            const familyCheck = await recheckBound(
              c.env,
              codeBoundSubject,
              codeAdmission.recheck
            ).catch(() => 'unavailable' as const);
            if (familyCheck !== 'allow') {
              await revokeMintedTokens('Authorization grant revoked during token issuance');
              await abandonIssued('grant_revoked', { revokeAccess: false });
              return familyCheck === 'deny'
                ? oauthError(
                    c,
                    'invalid_grant',
                    'The provided authorization grant is invalid, expired, or revoked',
                    400
                  )
                : oauthError(
                    c,
                    'temporarily_unavailable',
                    'Authentication state is unavailable',
                    503
                  );
            }
          }

          const familyWithdrawn = familyConsentGenerationError(
            c,
            await confirmFamilyConsentGeneration(c, authCtx.coreAdapter, {
              tenantId: getTenantIdFromContext(c),
              userId: authCodeData.sub,
              clientId: client_id,
              generation: consentWithdrawal.generation,
              familyJti: familyResult.jti,
            })
          );
          if (familyWithdrawn) return familyWithdrawn;

          // Keep issuance non-blocking while extending the Worker event until the index write settles.
          c.executionCtx.waitUntil(
            recordTokenFamilyIndex(
              c.env,
              authCtx.coreAdapter,
              getTenantIdFromContext(c),
              refreshTokenJti,
              authCodeData.sub,
              client_id,
              familyResult.resolution.generation,
              refreshTokenTtl
            )
          );
        } else {
          refreshTokenJti = `rt_${crypto.randomUUID()}`;
        }

        // Create JWT with rtv (Refresh Token Version) claim; its family is the one it begins.
        const familyJti = refreshTokenJti;
        const result = await timeTokenRequestDiagnosticOperation(c, 'token_refresh_create', () =>
          createRefreshToken(
            { ...refreshTokenClaims, fid: familyJti },
            privateKey,
            keyId,
            refreshTokenTtl,
            refreshTokenJti,
            rtv, // V2: Include version for theft detection
            { tokenFamily: c.env }
          )
        );
        refreshToken = result.token;
        // V2: Family is already registered via RefreshTokenRotator DO above
        // No need to call storeRefreshToken() - it was a V1 artifact
      } catch (error) {
        log.error('Failed to create refresh token', {}, error as Error);
        await abandonIssued('initialization_failed', {
          revokeAccess: codeAuthorityMode === 'authority',
        });
        return c.json(
          {
            error: 'server_error',
            error_description: 'Failed to create refresh token',
          },
          500
        );
      }
    } else {
      log.debug('Skipped refresh token for browser public client policy', {
        clientId: client_id,
        browserPublicClientMode,
        browserRefreshTokenPolicy,
        tokenType,
        action: 'TokenIssuance',
      });
    }

    // Authorization code has been consumed and marked as used by AuthCodeStore DO
    // Per RFC 6749 Section 4.1.2: Authorization codes are single-use
    // The DO guarantees atomic consumption and replay attack detection
    //
    // RFC 6749 Section 4.1.2: Register issued token JTIs for replay attack revocation
    // "If an authorization code is used more than once, the authorization server
    //  MUST deny the request and SHOULD revoke (when possible) all tokens
    //  previously issued based on that authorization code."
    //
    // This registration enables token revocation when a replay attack is detected.
    // The additional DO hop is acceptable as it's required for OIDC Conformance.
    //
    // With ports the session-client registration (and the sid alias logout resolves) is required,
    // and it runs first: once the code's tokens are registered nothing may refuse the answer. The
    // code is already consumed here and a new request with it is a replay, so a failure is not
    // answered as retryable; the minted tokens are given up and the client starts a new
    // authorization. A session-client row left behind by a registration failure below only makes
    // logout notify a client that holds no token.
    if (authCodeData.sessionId && authCodeData.sid && c.env.AUTH_RUNTIME_PORTS) {
      const sessionId = authCodeData.sessionId;
      const oidcSid = authCodeData.sid;
      try {
        await requiredEffect(c.env, 'oidc_sid_alias', () =>
          registerSessionClientInStore(c.env, tenantId, {
            session_id: sessionId,
            client_id: client_id,
            oidc_sid: oidcSid,
            ...(typeof idTokenClaims.sub === 'string' ? { oidc_sub: idTokenClaims.sub } : {}),
          })
        );
      } catch (error) {
        const code =
          error instanceof RuntimePortUnavailableError ? error.code : 'oidc_sid_alias_unavailable';
        log.error('Failed to register the session client before token issuance', {
          code,
          action: 'Logout',
        });
        await revokeMintedTokens('Session client registration failed');
        await abandonIssued('session_client_registration_failed', { revokeAccess: false });
        return oauthError(c, 'server_error', code, 500);
      }
    }

    let registration = await timeTokenRequestDiagnosticOperation(c, 'token_code_register', () =>
      registerCodeTokens(authCodeStore, codeAuthorityMode, codeObligations())
    );
    if (registration === 'unavailable' && c.env.AUTH_RUNTIME_PORTS) {
      // The code is spent: a client retrying with it would only get invalid_grant. The registration
      // is idempotent for this redemption id, so it is tried once more here instead; if that fails
      // too, the answer below does not invite a retry.
      registration = await timeTokenRequestDiagnosticOperation(c, 'token_code_register', () =>
        registerCodeTokens(authCodeStore, codeAuthorityMode, codeObligations())
      );
    }
    if (registration !== 'registered') {
      if (registration === 'replayed' || registration === 'invalid') {
        // A replay raced the issuance. Authority mode: a replayed store already holds the obligations
        // of these JTIs (a durable attach); the revocations here are only the fast path.
        await revokeMintedTokens('Authorization code replay raced token issuance');
        await abandonIssued('code_replay', { revokeAccess: false });
        return oauthError(
          c,
          'invalid_grant',
          'The provided authorization grant is invalid, expired, or revoked',
          400
        );
      }
      log.error('Failed to register token JTIs for replay attack revocation', {
        action: 'RFC6749-4.1.2',
      });
      await revokeMintedTokens('Authorization code token registration failed');
      await abandonIssued('registration_failed', { revokeAccess: false });
      // With ports the code is spent and was already tried twice: not answered as retryable.
      return registration === 'unavailable' && !c.env.AUTH_RUNTIME_PORTS
        ? oauthError(c, 'temporarily_unavailable', 'Authorization code store is unavailable', 503)
        : oauthError(c, 'server_error', 'Failed to finalize token issuance', 500);
    }

    // OIDC Session Management: Register session-client association for logout
    // This enables frontchannel/backchannel logout to notify the correct RPs
    log.debug('Session-client check', {
      sidPresent: !!authCodeData.sid,
      dbPresent: !!authCtx.coreAdapter,
      action: 'Logout',
    });
    if (authCodeData.sessionId && authCodeData.sid && c.env.AUTH_RUNTIME_PORTS) {
      // Registered as a required effect before the code's tokens (above).
    } else if (authCodeData.sessionId && authCodeData.sid) {
      try {
        log.debug('Attempting to register session-client', {
          sid: authCodeData.sid,
          clientId: client_id,
          action: 'Logout',
        });
        const registrationInput = {
          session_id: authCodeData.sessionId,
          client_id: client_id,
          oidc_sid: authCodeData.sid,
          // The sub the ID token above carries for this app (after its identity mapping), so the
          // logout token names the user as the app knows them.
          ...(typeof idTokenClaims.sub === 'string' ? { oidc_sub: idTokenClaims.sub } : {}),
        };
        const storeRegistrationPromise = registerSessionClientInStore(
          c.env,
          tenantId,
          registrationInput
        )
          .then((result) => {
            if (!result) {
              return;
            }
            log.debug('Successfully registered session-client in DO', {
              id: result.id,
              sidPrefix: authCodeData.sid?.substring(0, 25),
              clientIdPrefix: client_id.substring(0, 25),
              action: 'Logout',
            });
          })
          .catch((error) => {
            log.error(
              'Failed to register session-client in DO',
              { action: 'Logout' },
              error as Error
            );
          });
        c.executionCtx?.waitUntil(storeRegistrationPromise);
      } catch (error) {
        // Log error but don't fail the token request - logout tracking is non-critical
        log.error('Failed to register session-client', { action: 'Logout' }, error as Error);
      }
    } else {
      log.warn('Skipped session-client registration', {
        sid: authCodeData.sid,
        dbAvailable: !!authCtx.coreAdapter,
        action: 'Logout',
      });
    }

    // Return token response
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    const nowEpoch = Math.floor(Date.now() / 1000);
    const refreshTokenExpiryMetadata = buildRefreshTokenExpiryMetadata(
      nowEpoch,
      refreshTokenExpiresIn
    );

    // Build response object
    // Note: device_secret is only included when Native SSO is enabled and successfully generated
    // The device_secret is returned only once and must be securely stored by the client
    const tokenResponse: Record<string, unknown> = {
      access_token: accessToken,
      token_type: tokenType, // 'Bearer' or 'DPoP' depending on DPoP usage
      expires_in: expiresIn,
      ...(idToken !== undefined && { id_token: idToken }),
      ...(refreshToken && { refresh_token: refreshToken }),
      ...refreshTokenExpiryMetadata,
      scope: authCodeData.scope, // OAuth 2.0 spec: include scope for clarity
    };

    // OIDC Native SSO 1.0: Include device_secret if generated
    if (deviceSecret) {
      tokenResponse.device_secret = deviceSecret;
      if (issuedDeviceSecretEntity) {
        Object.assign(
          tokenResponse,
          buildNativeSSOInstallationMetadata(
            issuedDeviceSecretEntity,
            client_id,
            clientMetadata,
            Date.now()
          )
        );
      }
    }

    // RFC 9396: Include authorization_details if present in the authorization request
    if (authCodeData.authorizationDetails) {
      try {
        tokenResponse.authorization_details = JSON.parse(authCodeData.authorizationDetails);
      } catch {
        // If parsing fails, include as-is (should not happen as it was validated)
        log.warn('Failed to parse authorization_details, including as string', { action: 'RAR' });
      }
    }

    // Publish token events (non-blocking, use waitUntil to ensure completion). Telemetry: never a
    // reason to fail the request; with ports a failure is counted as well as logged.
    reportedEffect(
      c.env,
      'token_events',
      () =>
        samlDrAll([
          publishEvent(c, {
            type: TOKEN_EVENTS.ACCESS_ISSUED,
            tenantId,
            data: {
              jti: tokenJti,
              clientId: client_id,
              userId: authCodeData.sub,
              scopes: authCodeData.scope.split(' '),
              expiresAt: nowEpoch + expiresIn,
              grantType: 'authorization_code',
            } satisfies TokenEventData,
          }).catch((err: unknown) => {
            log.error(
              'Failed to publish token.access.issued event',
              { action: 'Event' },
              err as Error
            );
          }),
          // Only for a refresh token actually issued (none without offline_access for OIDC).
          ...(refreshTokenJti
            ? [
                publishEvent(c, {
                  type: TOKEN_EVENTS.REFRESH_ISSUED,
                  tenantId,
                  data: {
                    jti: refreshTokenJti,
                    clientId: client_id,
                    userId: authCodeData.sub,
                    scopes: authCodeData.scope.split(' '),
                    grantType: 'authorization_code',
                  } satisfies TokenEventData,
                }).catch((err: unknown) => {
                  log.error(
                    'Failed to publish token.refresh.issued event',
                    { action: 'Event' },
                    err as Error
                  );
                }),
              ]
            : []),
          // ID Token issued event (OIDC flows always include ID token)
          publishEvent(c, {
            type: TOKEN_EVENTS.ID_ISSUED,
            tenantId,
            data: {
              clientId: client_id,
              userId: authCodeData.sub,
              grantType: 'authorization_code',
            } satisfies TokenEventData,
          }).catch((err: unknown) => {
            log.error('Failed to publish token.id.issued event', { action: 'Event' }, err as Error);
          }),
        ]),
      c.executionCtx
    );

    issued.published = true;
    return c.json(tokenResponse);
  } finally {
    // The one guarantee: tokens minted here and not published are abandoned (authority mode; a
    // legacy store keeps today's explicit revocations only).
    if (!issued.published && !issued.settled && codeAuthorityMode === 'authority') {
      await abandonIssued('token_issuance_failed', { revokeAccess: true }).catch(
        (error: unknown) => {
          log.error('Failed to abandon unpublished tokens', {}, error as Error);
        }
      );
    }
  }
}

/**
 * Handle Refresh Token Grant
 * https://tools.ietf.org/html/rfc6749#section-6
 */
async function handleRefreshTokenGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
) {
  const log = getLogger(c).module('TOKEN');
  const refreshTokenValue = formData.refresh_token;
  const scope = formData.scope; // Optional: requested scope (must be subset of original)

  // Extract client credentials from either form data or Authorization header
  let client_id = formData.client_id;
  let client_secret = formData.client_secret;

  // Check for JWT-based client authentication (private_key_jwt or client_secret_jwt)
  const client_assertion = formData.client_assertion;
  const client_assertion_type = formData.client_assertion_type;

  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    // Extract client_id from JWT assertion
    try {
      const assertionPayload = parseToken(client_assertion);
      if (!client_id && assertionPayload.sub) {
        client_id = assertionPayload.sub;
      } else if (!client_id && assertionPayload.iss) {
        client_id = assertionPayload.iss;
      }
    } catch {
      return oauthError(c, 'invalid_client', 'Invalid client_assertion JWT format', 401);
    }
  }

  // Check for HTTP Basic authentication (client_secret_basic)
  // RFC 7617: client_id and client_secret are URL-encoded before Base64 encoding
  const authHeader = c.req.header('Authorization');
  const basicAuth = parseBasicAuth(authHeader);
  if (basicAuth.success) {
    if (!client_id) client_id = basicAuth.credentials.username;
    if (!client_secret) client_secret = basicAuth.credentials.password;
  } else if (basicAuth.error === 'malformed_credentials' || basicAuth.error === 'decode_error') {
    // Basic auth was attempted but malformed
    return oauthError(c, 'invalid_client', 'Invalid Authorization header format', 401);
  }

  // Extract client_id from OAuth-Client-Attestation header (draft-ietf-oauth-attestation-based-client-auth)
  // when client_id is omitted from the form body. Full signature, x5c, allowlist, and PoP
  // verification happens in authenticateTokenWallet() below.
  if (!client_id) {
    const clientAttestationHeader = c.req.header('OAuth-Client-Attestation');
    if (clientAttestationHeader) {
      try {
        const attestationPayload = parseToken(clientAttestationHeader);
        if (typeof attestationPayload.sub === 'string' && attestationPayload.sub.length > 0) {
          client_id = attestationPayload.sub;
        }
      } catch {
        return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
      }
    }
  }

  // Validate refresh_token parameter
  if (!refreshTokenValue) {
    return oauthError(c, 'invalid_request', 'refresh_token is required', 400);
  }

  // Validate client_id
  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    // RFC 6749: invalid_client should return 401
    return oauthError(c, 'invalid_client', clientIdValidation.error as string, 401);
  }

  // Fetch client metadata to verify client authentication - request-level cached
  const clientMetadata = await getClientCached(c, c.env, client_id);
  if (!clientMetadata) {
    // Security: Generic message to prevent client_id enumeration
    // RFC 6749: invalid_client should return 401
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  // Cast to ClientMetadata for type safety
  const typedClient = clientMetadata;
  const dpopProof = extractDPoPProof(c.req.raw.headers);
  // A refresh token continues its family's grant: whether that met FAL3 is recorded on the family,
  // checked once it is read (below).
  const assurance = await tokenAssurance(c, getTenantIdFromContext(c), {
    hasDpopProof: Boolean(dpopProof),
    fromPushedSignedRequest: true,
  });
  if ('error' in assurance) return assurance.error;
  if (
    typedClient.tls_client_certificate_bound_access_tokens !== true &&
    (await isDPoPRequiredForTokenRequest(c, typedClient)) &&
    !dpopProof
  ) {
    return oauthError(c, 'invalid_request', 'DPoP proof is required for this request', 400);
  }

  // Profile-based grant_type validation (Human Auth / AI Ephemeral Auth two-layer model)
  // RFC 6749 §5.2: unauthorized_client - client not allowed to use this grant type
  const tenantId = (clientMetadata.tenant_id as string) || getTenantIdFromContext(c);
  const tenantProfile = await loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId);
  if (!tenantProfile.allows_refresh_token) {
    return oauthError(
      c,
      'unauthorized_client',
      'refresh_token grant is not allowed for this tenant profile',
      403
    );
  }

  // FAPI 2.0 Security Profile 5.3.2.1-9 prohibits routine refresh-token rotation.
  // Sender-constrained access tokens and confidential-client authentication provide the
  // required protections without making a client lose its session when the rotated response is
  // not received or persisted. Non-FAPI tenants keep Authrim's rotation default.
  let prohibitRefreshTokenRotation = false;
  try {
    const { fapi } = await getProtocolSettingsCached(c, c.env, {
      clientId: client_id,
      keys: FAPI_TOKEN_SETTINGS,
    });
    prohibitRefreshTokenRotation = fapi.enabled === true;
  } catch (error) {
    log.error('Failed to load FAPI refresh-token policy', {}, error as Error);
    throw new SecurityProfileSettingsUnavailableError();
  }

  // Client authentication verification
  // Supports: client_secret_basic, client_secret_post, client_secret_jwt, private_key_jwt
  const clientAuthenticationPolicy = await resolveTokenClientAuthenticationPolicy(
    c,
    typedClient,
    client_assertion,
    client_assertion_type,
    {
      basic: basicAuth.success,
      clientSecretPost: typeof formData.client_secret === 'string',
    }
  );
  if (!clientAuthenticationPolicy.ok) {
    return clientAuthenticationPolicy.response;
  }
  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    // private_key_jwt or client_secret_jwt authentication
    const assertionValidation = await validateClientAssertion(
      client_assertion,
      `${getRequestIssuer(c)}/token`,
      typedClient,
      {
        ...clientAuthenticationPolicy.assertionOptions,
        replayProtection: { env: c.env, tenantId: getTenantIdFromContext(c) },
      }
    );

    if (!assertionValidation.valid) {
      // Security: Log detailed error but return generic message to prevent information leakage
      log.error('Client assertion validation failed', {
        errorDescription: assertionValidation.error_description,
      });
      return oauthError(
        c,
        assertionValidation.error || 'invalid_client',
        'Client assertion validation failed',
        401
      );
    }
  } else if (typedClient.client_secret_hash) {
    // client_secret_basic or client_secret_post authentication
    // SV-015: Verify client secret against stored SHA-256 hash
    if (
      !client_secret ||
      !(await verifyClientSecretHash(client_secret, typedClient.client_secret_hash))
    ) {
      return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
    }
  } else if (!isPublicClientMetadata(typedClient)) {
    return oauthError(c, 'invalid_client', 'Client authentication configuration is invalid', 401);
  }
  // Public clients (no client_secret_hash and no client_assertion) are allowed

  let refreshMTLSThumbprint: string | undefined;
  if (typedClient.tls_client_certificate_bound_access_tokens === true) {
    const certificateBinding = await validateClientCertificateBinding(c.req.raw, typedClient);
    if (!certificateBinding.valid || !certificateBinding.thumbprint) {
      return oauthError(c, 'invalid_client', 'Client certificate authentication failed', 401);
    }
    refreshMTLSThumbprint = certificateBinding.thumbprint;
  }

  // Parse the refresh token only to obtain its header and candidate claims. Do not use claims for
  // binding checks or state lookups until the signature has been verified.
  let refreshTokenPayload;
  try {
    refreshTokenPayload = parseToken(refreshTokenValue);
  } catch {
    return oauthError(c, 'invalid_grant', 'Invalid refresh token format', 400);
  }

  // Load public key for verification using cached JWKS
  // Extract kid from JWT header for key lookup
  let publicKey: CryptoKey;
  let refreshTokenKid: string | undefined;
  try {
    const parts = refreshTokenValue.split('.');
    if (parts.length !== 3) {
      throw new Error('Invalid JWT format');
    }
    const headerBase64url = parts[0];
    const headerBase64 = headerBase64url.replace(/-/g, '+').replace(/_/g, '/');
    const headerJson = JSON.parse(atob(headerBase64)) as { kid?: string; alg?: string };
    refreshTokenKid = headerJson.kid;

    // Use cached JWKS for performance (avoids KeyManager DO hop + RSA import on every request)
    publicKey = await getVerificationKeyFromJWKS(c.env, getTenantIdFromContext(c), refreshTokenKid);
  } catch (err) {
    log.error('Failed to load verification key', {}, err as Error);
    return oauthError(c, 'server_error', 'Failed to load verification key', 500);
  }

  // Verify refresh token signature
  try {
    await verifyToken(refreshTokenValue, publicKey, getRequestIssuer(c), {
      audience: client_id,
    });
  } catch (error) {
    log.error('Refresh token verification failed', {}, error as Error);
    return oauthError(c, 'invalid_grant', 'Refresh token signature verification failed', 400);
  }

  if (
    refreshMTLSThumbprint &&
    getMTLSCertificateThumbprintFromCnfClaim(refreshTokenPayload) !== refreshMTLSThumbprint
  ) {
    return oauthError(c, 'invalid_grant', 'Refresh token certificate binding mismatch', 400);
  }

  const jti = refreshTokenPayload.jti as string;
  if (!jti) {
    return oauthError(c, 'invalid_grant', 'Refresh token missing JTI', 400);
  }

  // V2: Extract the account (from the verified JWT's sub, or its sealed account reference when the
  // sub is the one the app receives) and the version (rtv) for validation. The reference is opened
  // only now, after the signature, issuer, audience and client checks above; a pairwise app's
  // refresh token without one (issued before it carried one) is refused.
  const presentedSubject = await resolveIssuedTokenAccount(
    c.env,
    getTenantIdFromContext(c),
    client_id,
    refreshTokenPayload,
    typedClient.subject_type === 'pairwise'
  );
  if (!presentedSubject.ok) {
    return presentedSubject.reason === 'unavailable'
      ? oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503)
      : oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired', 400);
  }
  const userId = presentedSubject.userId;
  const version = typeof refreshTokenPayload.rtv === 'number' ? refreshTokenPayload.rtv : 1;
  // The runtime's refresh port (none on Cloudflare, where the rotator binding is used), and the
  // presented token's family (its `fid`; absent from tokens issued before it was signed in).
  const refreshPort = c.env.AUTH_RUNTIME_PORTS?.refreshTokens;
  const presentedFamilyJti =
    typeof refreshTokenPayload.fid === 'string' && refreshTokenPayload.fid.length > 0
      ? refreshTokenPayload.fid
      : undefined;

  // Retrieve refresh token metadata from RefreshTokenRotator DO (V2) only after verification.
  let refreshTokenData: Awaited<ReturnType<typeof getRefreshToken>>;
  try {
    refreshTokenData = await getRefreshToken(
      c.env,
      userId,
      version,
      client_id,
      jti,
      getTenantIdFromContext(c)
    );
  } catch {
    // The family could not be read: retryable, not proof the token is invalid
    return oauthError(c, 'temporarily_unavailable', 'Refresh token store is unavailable', 503);
  }
  if (!refreshTokenData) {
    if (refreshPort && presentedFamilyJti) {
      // Not the latest token of a live family. When its family is still the user's current one
      // for this client, it is a replayed (possibly stolen) token: the family ends, so neither
      // holder can go on. A token of a family a newer grant replaced matches no current family
      // and revokes nothing. Unknown whether the revocation happened: retryable.
      try {
        const revoked = await refreshFamilyRpcByJti(
          c.env,
          client_id,
          jti,
          getTenantIdFromContext(c)
        ).revokeFamilyIfFirstJtiRpc(userId, presentedFamilyJti, 'refresh_token_replay');
        if (revoked) {
          log.error('SECURITY: Refresh token replay detected and family revoked', {
            clientId: client_id,
            action: 'Security',
          });
        }
      } catch (error) {
        log.error('Failed to revoke the family of a replayed refresh token', {}, error as Error);
        return oauthError(c, 'temporarily_unavailable', 'Refresh token store is unavailable', 503);
      }
    }
    return oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired', 400);
  }

  // Verify client_id matches
  if (refreshTokenData.client_id !== client_id) {
    return oauthError(c, 'invalid_grant', 'Refresh token was issued to a different client', 400);
  }

  // A0: the family's bound (§3.7). A malformed one is refused and the family revoked, never a 503;
  // a refused admission revokes the exact current family (an old rotator: by the family's first
  // JTI, never by user, which could end a family issued since).
  const familySubject = { tenantId, userId: refreshTokenData.sub };
  const revokeCurrentFamily = (lastJti: string, familyVersion: number, reason: string) =>
    revokeExactRefreshFamily(c.env, {
      tenantId,
      clientId: client_id,
      userId: refreshTokenData.sub,
      locatorJti: lastJti,
      current: { lastJti, version: familyVersion },
      ...(refreshTokenData.family_first_jti ? { firstJti: refreshTokenData.family_first_jti } : {}),
      reason,
    })
      .then((outcome) => {
        if (outcome === 'skipped') {
          log.warn('Refresh token family left to its refused admission (no exact revocation)', {
            metric: 'refresh_family_exact_revocation_unavailable',
          });
        }
      })
      .catch((error: unknown) => {
        log.error('Failed to revoke the refresh token family', {}, error as Error);
      });
  const familyPlan = familyBoundPlan(refreshTokenData);
  let familyAdmission = await admitFamilyBound(c.env, familySubject, familyPlan);
  if (familyAdmission.outcome === 'unavailable') {
    return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
  }
  if (familyAdmission.outcome === 'deny') {
    log.warn('Refresh token family refused at admission', { code: familyAdmission.reason });
    await revokeCurrentFamily(jti, version, familyAdmission.reason);
    return oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired', 400);
  }
  let familyClampStale = false;
  if (familyAdmission.legacyClampMs !== undefined) {
    // A pre-A0 family: its admitted `created_at` is clamped and persisted at this first admission.
    const clamp = await persistLegacyFamilyClamp(c.env, {
      tenantId,
      clientId: client_id,
      userId: refreshTokenData.sub,
      lastJti: jti,
      version,
      boundMs: familyAdmission.legacyClampMs,
    });
    if (clamp.kind === 'unavailable') {
      return oauthError(c, 'temporarily_unavailable', 'Refresh token store is unavailable', 503);
    }
    if (clamp.kind === 'clamped') {
      familyAdmission = {
        ...familyAdmission,
        decision: { kind: 'bound', ms: clamp.ms },
        recheck: clamp.ms,
      };
    }
    // not_current: the rotation below decides (a stale token); unsupported: an old rotator.
    // Known roll-out limit: an old rotator leaves the clamp unpersisted, so until the rotator code
    // updates, a legacy family keeps being admitted by `created_at`; exact continuity starts once
    // the clamp is stored.
    familyClampStale = clamp.kind === 'not_current';
  }
  const familyMint = familyAdmission.decision;
  const familyRecheck = familyAdmission.recheck;

  // FAL3: only a family a pushed, signed authorization request began. One another grant began, or
  // one made before its grant recorded this, has no such evidence.
  const familyAuthContext = refreshTokenData.auth_context;
  if (
    falRequiresSignedPushedRequest(assurance.settings) &&
    familyAuthContext?.pushed_signed_request !== true
  ) {
    return oauthError(
      c,
      'unauthorized_client',
      'This grant does not meet the required federation assurance level (FAL3)',
      400
    );
  }
  const assuranceEnabled = assurance.settings['assurance.enabled'] === true;

  // A wallet-only scope is refused for every client of this grant, including one an older release
  // let a refresh token inherit; refused, not dropped, so the grant is never silently changed.
  if (includesWalletOnlyScope(refreshTokenData.scope) || includesWalletOnlyScope(scope)) {
    return oauthError(c, 'invalid_scope', WALLET_ONLY_SCOPE_REFUSAL, 400);
  }

  // If scope is requested, validate it's a subset of the original scope
  let grantedScope = refreshTokenData.scope;
  if (scope) {
    const requestedScopes = scope.split(' ');
    const originalScopes = refreshTokenData.scope.split(' ');

    // Check if all requested scopes are in the original scope
    const isSubset = requestedScopes.every((s) => originalScopes.includes(s));
    if (!isSubset) {
      return oauthError(c, 'invalid_scope', 'Requested scope exceeds original scope', 400);
    }
    grantedScope = scope;
  }

  // Load private key for signing new tokens from KeyManager
  // Pass the incoming token's kid as expectedKid for cache optimization:
  // If the cache has a key with matching kid, it can skip TTL check (kid mismatch trigger)
  let privateKey: CryptoKey;
  let keyId: string;

  try {
    const signingKey = await getSigningKeyFromKeyManager(
      c.env,
      getTenantIdFromContext(c),
      refreshTokenKid
    );
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key from KeyManager', {}, error as Error);
    return oauthError(c, 'server_error', 'Failed to load signing key', 500);
  }

  // Token expiration (KV > env > default priority)
  const lifetimes = tokenLifetimes(c, tenantId, client_id);
  // Capped by the tenant profile's max_token_ttl_seconds (tokenLifetimes).
  const expiresIn = await lifetimes.access();
  const accountRouteError = await resolveTrustedSubjectAccountRoute(c, refreshTokenData.sub);
  if (accountRouteError) return accountRouteError;
  const authCtx = createAccountAuthContextFromHono(c, tenantId);

  // A family granted under a consent the user has since withdrawn ends with it, including one the
  // family index never recorded (so the withdrawal could not revoke it): it recorded an earlier
  // generation, or, one recorded before generations, was created before the withdrawal. It is only
  // refused: revoking the user's family here could end one issued since in the same rotator.
  let familyConsentWithdrawn: boolean;
  let familyConsentState: OAuthClientConsentRevocationState;
  try {
    familyConsentState = await readConsentWithdrawal(authCtx.coreAdapter, {
      tenantId,
      userId: refreshTokenData.sub,
      clientId: client_id,
    });
    familyConsentWithdrawn = isOAuthClientConsentGrantWithdrawn(familyConsentState, {
      generation: refreshTokenData.family_consent_generation,
      issuedAt: refreshTokenData.family_created_at,
    });
  } catch (error) {
    log.error('Failed to read the consent withdrawal for token refresh', {}, error as Error);
    return oauthError(c, 'temporarily_unavailable', 'Consent state is unavailable', 503);
  }
  if (familyConsentWithdrawn) {
    return oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired', 400);
  }

  // Identity assurance: a family continues the grant it began with, so it needs what that grant
  // needed (its whole scope, however much of it this refresh asks for), and ends when the evidence
  // does. Read before the family is rotated, so a failed read leaves the token for a retry.
  const refreshIalError = await enforceTokenIdentityAssurance(c, {
    tenantId,
    userId: refreshTokenData.sub,
    scope: refreshTokenData.scope,
    clientMetadata: typedClient,
    assuranceSettings: assurance.settings,
    clientId: client_id,
    refusal: { error: 'invalid_grant', status: 400 },
    onUnavailable: 'retry',
  });
  if (refreshIalError) return refreshIalError;

  // The sub the app receives: the one the family recorded at the original authentication (OIDC
  // Core 12.2), which must still be the one the app's configuration derives (a pairwise app whose
  // sector changed is not served: the user authenticates again). A pairwise app's family without
  // one (issued before it was recorded) is refused.
  const storedIssuedSub = refreshTokenData.family_issued_subject;
  if (typedClient.subject_type === 'pairwise' && storedIssuedSub === undefined) {
    return oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired', 400);
  }
  const issuedSub = storedIssuedSub ?? refreshTokenData.sub;
  {
    // Always derived now (whatever the scope, and whether or not an ID token is issued): a mapping
    // bound since the family began, or an identifier an exception now suppresses, stops the refresh
    // rather than a new access token naming the user by their id.
    const derived = await deriveIssuedSubject(
      c,
      tenantId,
      client_id,
      typedClient,
      refreshTokenData.sub
    );
    if (!derived.ok) {
      return refreshMappingFailureResponse(c, derived.failure, derived.response);
    }
    if (derived.sub !== issuedSub) {
      return oauthError(
        c,
        'invalid_grant',
        'The subject of the tokens changed; the user must authenticate again',
        400
      );
    }
  }
  const refreshedTokenSubject = await sealedTokenSubject(
    c,
    tenantId,
    client_id,
    issuedSub,
    refreshTokenData.sub
  );
  if (!refreshedTokenSubject.ok) return refreshedTokenSubject.response;

  // Phase 2 RBAC: Fetch fresh RBAC claims for token refresh
  // User's roles/organization may have changed since the original token was issued
  let accessTokenRBACClaims: Awaited<ReturnType<typeof getAccessTokenRBACClaims>> = {};
  let idTokenRBACClaims: Awaited<ReturnType<typeof getIDTokenRBACClaims>> = {};
  const tenantRBACClaimsConfig = await resolveTenantRBACClaimsConfig(c.env, tenantId);
  try {
    [accessTokenRBACClaims, idTokenRBACClaims] = await Promise.all([
      getAccessTokenRBACClaims(tokenRBACDatabases(c, authCtx), refreshTokenData.sub, {
        cache: c.env.REBAC_CACHE,
        env: c.env,
        claimsConfig: tenantRBACClaimsConfig.accessToken,
        tenantId,
      }),
      getIDTokenRBACClaims(tokenRBACDatabases(c, authCtx), refreshTokenData.sub, {
        cache: c.env.REBAC_CACHE,
        env: c.env,
        claimsConfig: tenantRBACClaimsConfig.idToken,
        tenantId,
      }),
    ]);
  } catch (rbacError) {
    // Log but don't fail - RBAC claims are optional for backward compatibility
    log.error('Failed to fetch RBAC claims for refresh token', {}, rbacError as Error);
  }

  // Phase 2 Policy Embedding: Evaluate permissions from scope if enabled
  let policyEmbeddingPermissions: string[] = [];
  let policyEmbeddingScopedPermissions: AccessTokenScopedPermission[] = [];
  // Fail closed: until the flag reads off, the claim is the computed list only.
  let policyEmbeddingApplies = true;
  try {
    const policyEmbeddingEnabled = await isPolicyEmbeddingEnabled(c.env, getTenantIdFromContext(c));
    policyEmbeddingApplies = policyEmbeddingEnabled;
    if (policyEmbeddingEnabled && grantedScope) {
      const policyEmbedding = await evaluatePermissionEmbeddingForScope(
        tokenRBACDatabases(c, authCtx),
        refreshTokenData.sub,
        grantedScope,
        {
          cache: c.env.REBAC_CACHE,
          env: c.env,
          tenantId: authCtx.tenantId,
          maxPermissions: (await getEmbeddingLimits(c.env, authCtx.tenantId))
            .max_embedded_permissions,
        }
      );
      policyEmbeddingPermissions = policyEmbedding.permissions;
      policyEmbeddingScopedPermissions = policyEmbedding.scopedPermissions;
    }
  } catch (policyError) {
    // Log but don't fail - policy embedding is optional
    log.error('Failed to evaluate policy permissions for refresh token', {}, policyError as Error);
  }

  // Phase 8.2: ID-level Resource Permissions, read again as at the code exchange
  const idLevelPermissions = await embeddedResourcePermissions(
    c,
    authCtx,
    refreshTokenData.sub,
    'refresh_token'
  );

  // Revalidate guest authorization on refresh independently of public claim classification.
  try {
    const userAccount = await findCanonicalRuntimeAccount(
      authCtx.coreAdapter,
      tenantId,
      refreshTokenData.sub
    );
    if (userAccount?.registration_state === 'guest') {
      await assertGuestSessionAuthenticationAllowed(
        authCtx.coreAdapter,
        tenantId,
        refreshTokenData.sub
      );
      const guestClient = await loadClientContractCached(
        c,
        c.env.AUTHRIM_CONFIG,
        c.env,
        tenantId,
        client_id
      );
      if (!areGuestScopesAllowed(guestClient?.guestAuth, grantedScope ?? '')) {
        return oauthError(
          c,
          'invalid_scope',
          'The client does not permit the requested guest scopes',
          400
        );
      }
    }
  } catch (anonError) {
    if (anonError instanceof Error && anonError.message === 'account_authentication_not_allowed')
      return oauthError(c, 'invalid_grant', 'The account is no longer available', 400);
    log.error('Failed to fetch anonymous user claims for refresh token', {}, anonError as Error);
    return oauthError(
      c,
      'temporarily_unavailable',
      'Account authorization state is unavailable',
      503
    );
  }

  // DPoP support (RFC 9449)
  // Extract and validate DPoP proof if present
  const refreshTokenDpopJkt = getDPoPJktFromCnfClaim(refreshTokenPayload);
  const isBrowserPublicClientRequest = isBrowserPublicTokenRequest(c, formData, typedClient);
  const isNativePublicClientRequest = isNativePublicTokenRequest(formData, typedClient);
  let dpopJkt: string | undefined;
  let tokenType: 'Bearer' | 'DPoP' = 'Bearer';

  if ((isBrowserPublicClientRequest || isNativePublicClientRequest) && !refreshTokenDpopJkt) {
    return oauthError(c, 'invalid_grant', 'Public client refresh tokens must be DPoP-bound', 400);
  }

  if (refreshTokenDpopJkt && !dpopProof) {
    return oauthError(
      c,
      'invalid_request',
      'DPoP proof is required for DPoP-bound refresh tokens',
      400
    );
  }

  if (dpopProof) {
    // Validate DPoP proof (issue #12: DPoP JTI replay protection via DO)
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      'POST',
      c.req.url,
      undefined, // No access token yet (this is token refresh)
      c.env, // Pass full Env for region-aware sharding
      client_id, // Bind JTI to client_id for additional security
      getTenantIdFromContext(c)
    );

    if (!dpopValidation.valid) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP proof validation failed',
        clientMetadata,
      });
    }

    // DPoP proof is valid, bind access token to the public key
    dpopJkt = dpopValidation.jkt;
    tokenType = 'DPoP';

    // Public clients have no independent client authentication credential, so their refresh
    // token remains bound to the original DPoP key. Confidential clients are already bound by
    // their authenticated client identity and may rotate the DPoP key when refreshing; the new
    // access/refresh tokens are then bound to the newly proven key.
    if (
      isPublicClientMetadata(typedClient) &&
      refreshTokenDpopJkt &&
      dpopJkt !== refreshTokenDpopJkt
    ) {
      return oauthError(
        c,
        'invalid_dpop_proof',
        'DPoP proof JWK does not match refresh token binding',
        400
      );
    }
  }

  const storedRefreshAudience =
    normalizeStoredAccessTokenAudience(refreshTokenData.resource_aud) ??
    normalizeStoredAccessTokenAudience(refreshTokenPayload.resource_aud);
  const refreshAudienceResolution = storedRefreshAudience
    ? resolveAccessTokenAudience(c, clientMetadata, { resource: storedRefreshAudience })
    : resolveAccessTokenAudience(c, clientMetadata);
  if (!refreshAudienceResolution.ok) {
    return oauthError(c, 'invalid_target', refreshAudienceResolution.description, 400);
  }
  const refreshedAccessTokenAudience = refreshAudienceResolution.audience;

  // Generate new Access Token
  let accessToken: string;
  let accessTokenJti: string = '';
  try {
    const accessTokenClaims: {
      iss: string;
      sub: string;
      aud: AccessTokenAudience;
      scope: string;
      client_id: string;
      cnf?: { jkt: string } | { 'x5t#S256': string };
      authrim_permissions?: string[];
      authrim_scoped_permissions?: AccessTokenScopedPermission[];
      authrim_resource_permissions?: string[];
      [key: string]: unknown;
    } = {
      iss: getRequestIssuer(c),
      sub: refreshTokenData.sub,
      aud: refreshedAccessTokenAudience,
      scope: grantedScope,
      client_id: client_id,
      // Phase 2 RBAC: Add RBAC claims to access token
      ...accessTokenRBACClaims,
      // The consent generation the family was granted under (checked current above). A
      // withdrawal recorded while this token is minted moves the generation past it, so the token
      // ends with the withdrawal even though the check above passed.
      ...accessTokenConsentClaims({
        generation: refreshTokenData.family_consent_generation ?? familyConsentState.generation,
        consentClientId: client_id,
        tokenClientId: client_id,
      }),
      // The information release the family's authorization was approved for.
      [RELEASE_APPROVAL_CLAIM]: refreshTokenData.family_release_approval ?? [],
    };

    // Phase 2 Policy Embedding: Add evaluated permissions
    applyEmbeddedPermissions(
      accessTokenClaims,
      policyEmbeddingApplies,
      policyEmbeddingPermissions,
      policyEmbeddingScopedPermissions
    );
    if (idLevelPermissions.length > 0) {
      accessTokenClaims.authrim_resource_permissions = idLevelPermissions;
    }

    // Add DPoP confirmation (cnf) claim if DPoP is used
    if (dpopJkt) {
      accessTokenClaims.cnf = { jkt: dpopJkt };
    } else if (refreshMTLSThumbprint) {
      accessTokenClaims.cnf = { 'x5t#S256': refreshMTLSThumbprint };
    }

    // Assurance (include_in_access_token): the original authentication, as the first access token
    // had it. A family made while assurance was off records no AAL, so names no acr or methods.
    if (
      assuranceEnabled &&
      assurance.settings['assurance.include_in_access_token'] === true &&
      familyAuthContext
    ) {
      // The access token's own authentication time (an ID token rule may have left the ID token's
      // out); a family another grant made has none, as its first access token had none.
      if (familyAuthContext.assurance_auth_time) {
        accessTokenClaims.auth_time = familyAuthContext.assurance_auth_time;
      }
      if (familyAuthContext.aal) {
        if (familyAuthContext.assurance_acr)
          accessTokenClaims.acr = familyAuthContext.assurance_acr;
        if (familyAuthContext.assurance_amr?.length) {
          accessTokenClaims.amr = familyAuthContext.assurance_amr;
        }
      }
    }

    // The sub the app receives, and the sealed account reference when it is not the user's id.
    Object.assign(accessTokenClaims, refreshedTokenSubject.claims);

    // Generate region-aware JTI for token revocation sharding
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      expiresIn,
      regionAwareJti,
      { ...mintBoundOptions(familyMint), tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (err) {
    log.error('Failed to create access token', {}, err as Error);
    return oauthError(c, 'server_error', 'Failed to create access token', 500);
  }

  // A new ID Token (OIDC Core 12.2: optional on refresh): for OpenID Connect grants (scope openid)
  // while oauth.refresh_id_token_reissue is on.
  let idToken: string | undefined;
  if (splitScope(grantedScope).includes('openid') && (await lifetimes.refreshIdTokenReissue())) {
    try {
      const atHash = await calculateAtHash(accessToken);
      let idTokenClaims: Record<string, unknown> = {
        iss: getRequestIssuer(c),
        sub: refreshTokenData.sub,
        aud: client_id,
        at_hash: atHash,
        // The session the family was granted in, as the first ID token named it, so the refreshed
        // one can serve as a logout hint (absent for a family recorded before it was kept).
        ...(refreshTokenData.family_sid ? { sid: refreshTokenData.family_sid } : {}),
        // Phase 2 RBAC: Add RBAC claims to ID token
        ...idTokenRBACClaims,
        // With assurance on: the original authentication as the first ID token had it (OIDC Core
        // 12.2: auth_time is the time of the original authentication).
        ...(assuranceEnabled && familyAuthContext
          ? {
              ...(familyAuthContext.auth_time ? { auth_time: familyAuthContext.auth_time } : {}),
              ...(familyAuthContext.acr ? { acr: familyAuthContext.acr } : {}),
              ...(familyAuthContext.amr?.length ? { amr: familyAuthContext.amr } : {}),
            }
          : {}),
      };

      const mappedIdTokenClaims = await applyOIDCIdentityMappingToIDTokenClaims(
        c,
        tenantId,
        client_id,
        clientMetadata,
        idTokenClaims,
        splitScope(grantedScope)
      );
      if (!mappedIdTokenClaims.ok) {
        return refreshMappingFailureResponse(
          c,
          mappedIdTokenClaims.failure,
          mappedIdTokenClaims.response
        );
      }
      idTokenClaims = mappedIdTokenClaims.claims;

      // OIDC Core 12.2: the refreshed ID token names the same End-User as the first one: the sub
      // the grant's ID token carried. A sub the app's configuration now derives differently (a
      // pairwise app whose sector changed) is not issued: the user authenticates again. A pairwise
      // app's family must carry it.
      const storedSubject = refreshTokenData.family_issued_subject;
      if (
        storedSubject !== undefined
          ? idTokenClaims.sub !== storedSubject
          : clientMetadata.subject_type === 'pairwise'
      ) {
        return oauthError(
          c,
          'invalid_grant',
          'The subject of the ID token changed; the user must authenticate again',
          400
        );
      }

      const idTokenConsent = enforceOIDCAttributeReleaseConsentForIDTokenClaims(
        c,
        clientMetadata,
        refreshTokenData.family_release_approval ?? null,
        idTokenClaims,
        mappedIdTokenClaims.optional
      );
      if (!idTokenConsent.ok) {
        return idTokenConsent.response;
      }
      idTokenClaims = idTokenConsent.claims;

      // Check if client requests SD-JWT ID Token (RFC 9901)
      // SD-JWT for a client that requests it, where the tenant enables it (feature.enable_sd_jwt).
      const useSDJWT =
        clientMetadata.id_token_signed_response_type === 'sd-jwt' &&
        (await resolvePolicyFlags(c.env, getTenantIdFromContext(c))).sdJwt;

      if (useSDJWT) {
        const rawSelectiveClaims = clientMetadata.sd_jwt_selective_claims;
        const selectiveClaims: string[] = Array.isArray(rawSelectiveClaims)
          ? rawSelectiveClaims
          : ['email', 'phone_number', 'address', 'birthdate'];
        idToken = await createClientSDJWTIDToken(
          c.env,
          tenantId,
          clientMetadata,
          idTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
          await lifetimes.idToken(),
          selectiveClaims,
          {
            userId: refreshTokenData.sub,
            consentGeneration:
              refreshTokenData.family_consent_generation ?? familyConsentState.generation,
            releaseApproval: refreshTokenData.family_release_approval ?? null,
          }
        );
      } else {
        idToken = await createClientIDToken(
          c.env,
          tenantId,
          clientMetadata,
          idTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
          await lifetimes.idToken(),
          {
            userId: refreshTokenData.sub,
            consentGeneration:
              refreshTokenData.family_consent_generation ?? familyConsentState.generation,
            releaseApproval: refreshTokenData.family_release_approval ?? null,
          }
        );
      }
    } catch (error) {
      log.error('Failed to create ID token', {}, error as Error);
      return oauthError(c, 'server_error', 'Failed to create ID token', 500);
    }
  }

  // Rotation follows oauth.refresh_token_rotation (the client's, else the tenant's, else
  // ENABLE_REFRESH_TOKEN_ROTATION, else on), except for FAPI 2.0 tenants, where routine rotation
  // is explicitly prohibited by the security profile.
  const rotationEnabled = !prohibitRefreshTokenRotation && (await lifetimes.refreshRotation());

  const revokeMintedAccessToken = (reason: string) =>
    revokeToken(c.env, accessTokenJti, expiresIn, reason, tenantId).catch((error: unknown) => {
      log.error('Failed to revoke the minted access token', {}, error as Error);
    });

  // A0: the admission again, after the access token is minted and before the family is rotated
  // (admit -> mint -> recheck -> rotate -> publish). The bound is carried unchanged and consumers
  // refuse `bound <= epoch`, so a revoking transition after this recheck is caught by every consumer
  // exactly as one right after publication would be: a recheck after the commit adds no safety and
  // could only lose the grant (a committed successor never returned). Here a refusal or an outage
  // leaves the family untouched; the same refresh token works on a retry. A pre-A0 family whose
  // clamp found the token stale is refused when no rotation is left to decide. (The legacy clamp
  // write stays before the mint: it only lowers the bound and is idempotent.)
  const familyRecheckOutcome =
    familyClampStale && !rotationEnabled
      ? ('stale' as const)
      : await recheckBound(c.env, familySubject, familyRecheck).catch(() => 'unavailable' as const);
  if (familyRecheckOutcome !== 'allow') {
    await revokeMintedAccessToken('Refresh token grant revoked during token issuance');
    if (familyRecheckOutcome === 'unavailable') {
      return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
    }
    if (familyRecheckOutcome === 'deny') {
      await revokeCurrentFamily(jti, version, 'grant_revoked');
    }
    return oauthError(c, 'invalid_grant', 'Refresh token is invalid or expired', 400);
  }

  // With ports the client is recorded again for the family's session (and its sid alias), as the
  // code exchange did, so a logout started with a refreshed ID token reaches it. Done before the
  // family is rotated: a failure leaves the presented token usable for a retry.
  if (
    c.env.AUTH_RUNTIME_PORTS &&
    refreshTokenData.family_session_id &&
    refreshTokenData.family_sid
  ) {
    const sessionId = refreshTokenData.family_session_id;
    const oidcSid = refreshTokenData.family_sid;
    try {
      await requiredEffect(c.env, 'oidc_sid_alias', () =>
        registerSessionClientInStore(c.env, tenantId, {
          session_id: sessionId,
          client_id: client_id,
          oidc_sid: oidcSid,
          oidc_sub: issuedSub,
        })
      );
    } catch (error) {
      const code =
        error instanceof RuntimePortUnavailableError ? error.code : 'oidc_sid_alias_unavailable';
      log.error('Failed to register the session client before refresh', {
        code,
        action: 'Logout',
      });
      await revokeMintedAccessToken('Session client registration failed');
      return oauthError(c, 'temporarily_unavailable', code, 503);
    }
  }

  let newRefreshToken: string;
  // The refresh token's remaining lifetime: from the family after a rotation (it may slide), else
  // whichever ends first of the presented token and its family (a token that is not rotated
  // cannot slide, and a family can end before a token issued under an older lifetime).
  const presentedExpiry = Math.min(
    typeof refreshTokenPayload.exp === 'number' ? refreshTokenPayload.exp : Infinity,
    typeof refreshTokenData.exp === 'number' ? refreshTokenData.exp : Infinity
  );
  let refreshTokenExpiresIn = Number.isFinite(presentedExpiry)
    ? Math.max(0, presentedExpiry - Math.floor(Date.now() / 1000))
    : await lifetimes.refresh();

  if (rotationEnabled) {
    // V2: Implement refresh token rotation with version-based theft detection
    if (!hasRefreshStore(c.env)) {
      return oauthError(c, 'server_error', 'Refresh token rotation unavailable', 500);
    }

    const rotator = refreshFamilyRpcByJti(c.env, client_id, jti, getTenantIdFromContext(c));
    const tenantId = getTenantIdFromContext(c);

    // V2: Get incoming version from JWT (default to 1 for legacy tokens without rtv)
    const incomingVersion =
      typeof refreshTokenPayload.rtv === 'number' ? refreshTokenPayload.rtv : 1;

    let newRefreshTokenJti: string;
    let newVersion: number;
    // Once the family has rotated the presented token is spent: nothing after that is retryable.
    let rotated = false;

    try {
      // Use RPC for token rotation (V2/V3)
      const rotateResult = await rotator.rotateRpc({
        incomingVersion,
        incomingJti: jti, // V3: Send full JTI (DO stores and compares full JTIs)
        userId: refreshTokenData.sub,
        clientId: client_id,
        tenantId,
        requestedScope: scope || undefined, // Pass requested scope for validation
        lifetime: await lifetimes.refreshLifetime(),
        // The port tells a token of a replaced family (refused, nothing revoked) from a replay.
        ...(refreshPort && presentedFamilyJti ? { familyJti: presentedFamilyJti } : {}),
      });
      rotated = true;

      // V3: DO now returns full JTIs with generation/shard prefix
      // No wrapping needed - use the JTI directly from DO
      newRefreshTokenJti = rotateResult.newJti;
      newVersion = rotateResult.newVersion;
      refreshTokenExpiresIn = rotateResult.expiresIn;
      // The family's expiry may have moved: keep its index row (user-wide revocation) in step.
      if (rotateResult.familyJti) {
        c.executionCtx.waitUntil(
          updateTokenFamilyIndexExpiry(c.env, authCtx.coreAdapter, {
            tenantId,
            jti: rotateResult.familyJti,
            userId: refreshTokenData.sub,
            clientId: client_id,
            generation: parseRefreshTokenJti(rotateResult.familyJti).generation,
            expiresAt: rotateResult.expiresAt,
          })
        );
      }

      // Create JWT with new version (rtv claim) and the family it continues (fid).
      const familyJti =
        rotateResult.familyJti ?? refreshTokenData.family_first_jti ?? presentedFamilyJti;
      const refreshTokenClaims = {
        iss: getRequestIssuer(c),
        ...refreshedTokenSubject.claims,
        aud: client_id,
        scope: grantedScope,
        client_id: client_id,
        resource_aud: refreshedAccessTokenAudience,
        ...(dpopJkt
          ? { cnf: { jkt: dpopJkt } }
          : refreshMTLSThumbprint
            ? { cnf: { 'x5t#S256': refreshMTLSThumbprint } }
            : {}),
        ...(familyJti ? { fid: familyJti } : {}),
      };

      // V2: Include rtv (Refresh Token Version) for theft detection
      const result = await createRefreshToken(
        refreshTokenClaims,
        privateKey,
        keyId,
        refreshTokenExpiresIn,
        newRefreshTokenJti,
        newVersion, // V2: Include version in JWT
        { tokenFamily: c.env }
      );
      newRefreshToken = result.token;
    } catch (error) {
      log.error('Failed to rotate refresh token', {}, error as Error);
      // The access token minted for this request is never returned.
      await revokeMintedAccessToken('Refresh token rotation failed');
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');

      // A rotation the store may have applied without being able to read back whether it did:
      // the presented token may already be spent, and presenting it again would then be taken
      // for a replay and end the family. Not answered as retryable.
      if (refreshPort && !rotated && error instanceof RefreshFamilyOutcomeUnknownError) {
        return oauthError(
          c,
          'server_error',
          'Refresh token rotation could not be confirmed; the refresh token may no longer be usable',
          500
        );
      }
      // A refresh store that could not answer before the rotation: the family is as it was (or the
      // store settles its own write), so the same token may be presented again.
      if (refreshPort && !rotated && error instanceof RuntimePortUnavailableError) {
        return oauthError(c, 'temporarily_unavailable', 'Refresh token store is unavailable', 503);
      }
      // A refresh lifetime the store cannot keep is a configuration fault: a retry fails the same.
      if (
        refreshPort &&
        !rotated &&
        error instanceof Error &&
        error.message === REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE
      ) {
        return oauthError(c, 'server_error', 'Refresh token lifetime is not supported', 500);
      }

      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      // Check for theft detection or version mismatch
      if (
        errorMessage.includes('theft') ||
        errorMessage.includes('revoked') ||
        errorMessage.includes('version mismatch')
      ) {
        log.error('SECURITY: Token theft detected and family revoked', {
          clientId: client_id,
          userId: refreshTokenData.sub,
          incomingVersion,
          action: 'Security',
        });
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'Refresh token has been revoked',
          },
          400
        );
      }

      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Token rotation failed',
        },
        400
      );
    }
  } else {
    // A FAPI tenant uses stable refresh tokens by profile requirement. Other tenants reach this
    // branch only when the setting (or its environment variable) turns rotation off.
    newRefreshToken = refreshTokenValue;
    log.debug('Refresh token rotation disabled - returning same token', {
      fapiProfile: prohibitRefreshTokenRotation,
    });
  }

  // Publish token events (non-blocking, use waitUntil to ensure completion)
  const nowEpoch = Math.floor(Date.now() / 1000);
  const eventPromises: Promise<unknown>[] = [
    publishEvent(c, {
      type: TOKEN_EVENTS.ACCESS_ISSUED,
      tenantId,
      data: {
        jti: accessTokenJti,
        clientId: client_id,
        userId: refreshTokenData.sub,
        scopes: grantedScope.split(' '),
        expiresAt: nowEpoch + expiresIn,
        grantType: 'refresh_token',
      } satisfies TokenEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
    }),
  ];
  if (rotationEnabled) {
    eventPromises.push(
      publishEvent(c, {
        type: TOKEN_EVENTS.REFRESH_ROTATED,
        tenantId,
        data: {
          clientId: client_id,
          userId: refreshTokenData.sub,
          scopes: grantedScope.split(' '),
          grantType: 'refresh_token',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error(
          'Failed to publish token.refresh.rotated event',
          { action: 'Event' },
          err as Error
        );
      })
    );
  }

  // ID Token issued event (refresh grant can also issue new ID token)
  if (idToken) {
    eventPromises.push(
      publishEvent(c, {
        type: TOKEN_EVENTS.ID_ISSUED,
        tenantId,
        data: {
          clientId: client_id,
          userId: refreshTokenData.sub,
          grantType: 'refresh_token',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error('Failed to publish token.id.issued event', { action: 'Event' }, err as Error);
      })
    );
  }
  c.executionCtx.waitUntil(samlDrAll(eventPromises));

  // Return token response
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json({
    access_token: accessToken,
    token_type: tokenType, // 'Bearer' or 'DPoP' depending on DPoP usage
    expires_in: expiresIn,
    id_token: idToken,
    refresh_token: newRefreshToken,
    ...buildRefreshTokenExpiryMetadata(nowEpoch, refreshTokenExpiresIn),
    scope: grantedScope,
  });
}

/**
 * Verify PKCE code_verifier against code_challenge
 * https://tools.ietf.org/html/rfc7636#section-4.6
 *
 * @param codeVerifier - Code verifier from token request
 * @param codeChallenge - Code challenge from authorization request
 * @returns Promise<boolean> - True if verification succeeds
 */
async function verifyPKCE(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  // Validate code_verifier format (43-128 characters, unreserved characters per RFC 7636)
  // RFC 7636 Section 4.1: code_verifier = 43*128unreserved
  // unreserved = ALPHA / DIGIT / "-" / "." / "_" / "~"
  const codeVerifierPattern = /^[A-Za-z0-9\-._~]{43,128}$/;
  if (!codeVerifierPattern.test(codeVerifier)) {
    return false;
  }

  // Hash code_verifier with SHA-256
  const encoder = new TextEncoder();
  const data = encoder.encode(codeVerifier);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);

  // Convert to base64url
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const base64 = btoa(String.fromCharCode(...hashArray));
  const base64url = base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]/g, '');

  // Compare with code_challenge
  // SECURITY: Use timing-safe comparison to prevent timing attacks
  return timingSafeEqual(base64url, codeChallenge);
}

/**
 * Handle JWT Bearer Grant (RFC 7523)
 * https://datatracker.ietf.org/doc/html/rfc7523
 *
 * Service-to-service authentication using JWT assertions
 */
async function handleJWTBearerGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
) {
  const log = getLogger(c).module('TOKEN');
  const assertion = formData.assertion;
  const scope = formData.scope;
  const requestedAudience = formData.audience;
  const requestedResource = formData.resource;

  // This grant binds no token to a DPoP key and has no pushed request: refused at FAL2 and above
  // while assurance requires DPoP, and at FAL3.
  const assurance = await tokenAssurance(c, getTenantIdFromContext(c), {
    hasDpopProof: false,
    fromPushedSignedRequest: false,
  });
  if ('error' in assurance) return assurance.error;

  // Validate assertion parameter
  if (!assertion) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Missing required parameter: assertion',
      },
      400
    );
  }

  // D16: an own token is not an assertion (token exchange is its route). Refused from the
  // unverified header and payload, before any trust entry is looked up, even with none configured.
  if (ownAssertionRuleForToken(c, assertion)) {
    return oauthError(c, 'invalid_grant', OWN_ASSERTION_REFUSED_DESCRIPTION, 400);
  }

  // Parse trusted issuers from environment
  const trustedIssuers = parseTrustedIssuers(c.env.TRUSTED_JWT_ISSUERS);
  // D17: entries naming a known own issuer are reported, never removed.
  reportOwnIssuerTrustEntries(c, trustedIssuers.keys());

  if (trustedIssuers.size === 0) {
    return c.json(
      {
        error: 'server_error',
        error_description: 'JWT Bearer grant is not configured (no trusted issuers)',
      },
      500
    );
  }

  // Validate JWT assertion
  const validation = await validateJWTBearerAssertion(
    assertion,
    getRequestIssuer(c),
    trustedIssuers
  );

  if (!validation.valid || !validation.claims) {
    return c.json(
      {
        error: validation.error || 'invalid_grant',
        error_description: validation.error_description || 'JWT assertion validation failed',
      },
      400
    );
  }

  const claims = validation.claims;

  // The signed assertion is the authority; request parameters may only narrow it.
  const assertionScopes = parseScopeList(claims.scope);
  const requestedScopes = parseScopeList(scope);
  if (
    assertionScopes.length === 0 ||
    requestedScopes.some((requested) => !assertionScopes.includes(requested))
  ) {
    return oauthError(c, 'invalid_scope', 'Requested scope exceeds the JWT assertion', 400);
  }
  let grantedScope = requestedScopes.length ? requestedScopes.join(' ') : assertionScopes.join(' ');
  if (includesWalletOnlyScope(grantedScope)) {
    return oauthError(c, 'invalid_scope', WALLET_ONLY_SCOPE_REFUSAL, 400);
  }

  // Validate scope against allowed scopes for the issuer
  const trustedIssuer = trustedIssuers.get(claims.iss);
  if (!trustedIssuer) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'JWT assertion issuer is not trusted',
      },
      400
    );
  }
  // Nor while the tenant, or the issuer as the app it acts as, binds every access token to DPoP
  // (security.dpop_bound_access_tokens): this grant cannot bind one.
  try {
    if (
      (await resolveAppSecurityRequirements(c.env, getTenantIdFromContext(c), claims.iss))
        .dpopBoundAccessTokens
    ) {
      return oauthError(
        c,
        'invalid_request',
        'DPoP-bound access tokens are required, which this grant cannot issue',
        400
      );
    }
  } catch (error) {
    log.error('Security requirements could not be read', {}, error as Error);
    throw new SecurityProfileSettingsUnavailableError();
  }

  const trustedIssuerTargetPolicy = trustedIssuer as typeof trustedIssuer & {
    default_resource?: string;
    default_audience?: string;
    allowed_resources?: string[];
  };

  const assertionResources =
    typeof claims.resource === 'string'
      ? [claims.resource]
      : Array.isArray(claims.resource)
        ? claims.resource
        : [];
  if (
    (requestedResource && !assertionResources.includes(requestedResource)) ||
    (requestedAudience && !assertionResources.includes(requestedAudience))
  ) {
    return oauthError(c, 'invalid_target', 'Requested target exceeds the JWT assertion', 400);
  }

  if (trustedIssuer?.allowed_scopes) {
    const requestedScopes = grantedScope.split(' ');
    const hasDisallowedScope = requestedScopes.some(
      (s) => !trustedIssuer.allowed_scopes?.includes(s)
    );

    if (hasDisallowedScope) {
      return c.json(
        {
          error: 'invalid_scope',
          error_description: 'Requested scope is not allowed for this issuer',
        },
        400
      );
    }
  }

  // Identity assurance: the subject is vouched for by an external issuer and need not be an account
  // here, so there is no evidence of its IAL (IAL1). A scope the tenant's scope-to-IAL map holds to
  // a higher level (while assurance is on) is therefore not issued through this grant. There is no
  // client record, so no client minimum applies.
  const jwtBearerIalError = await enforceTokenIdentityAssurance(c, {
    tenantId: getTenantIdFromContext(c),
    userId: null,
    scope: grantedScope,
    clientMetadata: null,
    assuranceSettings: assurance.settings,
    clientId: claims.iss,
    refusal: { error: 'invalid_grant', status: 400 },
    onUnavailable: 'retry',
  });
  if (jwtBearerIalError) return jwtBearerIalError;

  const audienceResolution = resolveAccessTokenAudience(
    c,
    {
      client_id: claims.iss,
      tenant_id: getTenantIdFromContext(c),
      default_resource: trustedIssuerTargetPolicy.default_resource,
      default_audience: trustedIssuerTargetPolicy.default_audience,
      allowed_token_exchange_resources: trustedIssuerTargetPolicy.allowed_resources,
    } as ClientMetadata,
    {
      resource: requestedResource ?? claims.resource,
      audience: requestedAudience,
      rejectResourceAudienceMismatch: true,
    }
  );
  if (!audienceResolution.ok) {
    return c.json(
      {
        error: 'invalid_target',
        error_description: audienceResolution.description,
      },
      400
    );
  }

  // Load private key for signing tokens from KeyManager
  let privateKey: CryptoKey;
  let keyId: string;

  try {
    const signingKey = await getSigningKeyFromKeyManager(c.env, getTenantIdFromContext(c));
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key from KeyManager', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to load signing key',
      },
      500
    );
  }

  // Token expiration (KV > env > default priority)
  // The trusted issuer acts as the client (client_id = iss in the issued token).
  const lifetimes = tokenLifetimes(c, getTenantIdFromContext(c), claims.iss);
  const expiresIn = await lifetimes.access();

  // Generate Access Token
  // For JWT Bearer flow, the subject (sub) comes from the assertion
  const accessTokenClaims = {
    iss: getRequestIssuer(c),
    sub: claims.sub, // Subject from JWT assertion
    aud: audienceResolution.audience,
    scope: grantedScope,
    client_id: claims.iss, // Issuer acts as client_id for service accounts
    // The assertion issuer vouches for the subject, which need not be one of the tenant's accounts.
    [ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM]: claims.iss,
  };
  // Tier 2 (external issuer): the read-only epoch-relative bound, unmarked when it cannot be read;
  // no admission. The sub is the issuer's; whether it names an account is the consumers' question.
  const jwtBearerBound = await tier2BoundMs(c.env, {
    tenantId: getTenantIdFromContext(c),
    userId: claims.sub,
  });

  let accessToken: string;
  let accessTokenJti: string = '';
  try {
    // Generate region-aware JTI for token revocation sharding
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      expiresIn,
      regionAwareJti,
      { ...mintBoundOptions(jwtBearerBound), tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create access token', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create access token',
      },
      500
    );
  }

  // JWT Bearer flow typically does NOT issue ID tokens or refresh tokens
  // It's for service-to-service authentication, not user authentication
  // Only access token is returned

  // Publish token event (non-blocking, use waitUntil to ensure completion)
  const nowEpoch = Math.floor(Date.now() / 1000);
  c.executionCtx.waitUntil(
    publishEvent(c, {
      type: TOKEN_EVENTS.ACCESS_ISSUED,
      tenantId: getTenantIdFromContext(c),
      data: {
        jti: accessTokenJti,
        clientId: claims.iss, // Issuer acts as client_id for service accounts
        userId: claims.sub,
        scopes: grantedScope.split(' '),
        expiresAt: nowEpoch + expiresIn,
        grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      } satisfies TokenEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
    })
  );

  // Return token response
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresIn,
    scope: grantedScope,
  });
}

/** The device code record as the token endpoint reads it from the store's `/poll`. */
interface DeviceFlowPollMetadata {
  device_code: string;
  user_code: string;
  client_id: string;
  scope: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  sub?: string;
  user_id?: string;
  last_poll_at?: number;
  poll_count?: number;
  created_at: number;
  expires_at: number;
  consent_generation?: number;
}

/** The CIBA request record as the token endpoint reads it from the store's `/poll`. */
interface CIBAPollMetadata {
  auth_req_id: string;
  client_id: string;
  scope: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  delivery_mode: 'poll' | 'ping' | 'push';
  interval: number;
  sub?: string;
  user_id?: string;
  nonce?: string;
  authenticated_acr?: string;
  last_poll_at?: number;
  poll_count?: number;
  created_at: number;
  expires_at: number;
  token_issued?: boolean;
  consent_generation?: number;
}

/**
 * Ask a device code or CIBA request store to evaluate and record one poll. Null when the store
 * could not answer (unreachable, an error, or a store that predates `/poll`): the token endpoint
 * cannot tell whether the client may be answered, so it asks the client to retry.
 */
async function pollStore<M>(
  store: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> },
  path: '/poll',
  body: Record<string, string>,
  headers: Record<string, string>
): Promise<PollRpcResult<M> | null> {
  try {
    const response = await store.fetch(
      new Request(`https://internal${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      })
    );
    if (!response.ok) return null;
    const result = await response.json<PollRpcResult<M> | null>();
    return result && typeof result.result === 'string' ? result : null;
  } catch {
    return null;
  }
}

/**
 * Handle Device Code Grant
 * RFC 8628: OAuth 2.0 Device Authorization Grant
 * https://datatracker.ietf.org/doc/html/rfc8628#section-3.4
 */
async function handleDeviceCodeGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
) {
  const log = getLogger(c).module('TOKEN');
  const deviceCode = formData.device_code;
  const clientAuth = parseOAuthClientAuthenticationParams({
    clientId: formData.client_id,
    clientSecret: formData.client_secret,
    clientAssertion: formData.client_assertion,
    clientAssertionType: formData.client_assertion_type,
    authorizationHeader: c.req.header('Authorization') ?? undefined,
  });
  if (!clientAuth.ok) {
    return oauthError(c, clientAuth.error, clientAuth.errorDescription, 401);
  }
  const client_id = clientAuth.credentials.clientId;
  const tenantId = getTenantIdFromContext(c);
  const internalHeaders = {
    'Content-Type': 'application/json',
    'X-Authrim-Tenant-Id': tenantId,
  };

  // Validate required parameters
  if (!deviceCode) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'device_code is required',
      },
      400
    );
  }

  if (!client_id) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'client_id is required',
      },
      400
    );
  }

  const clientMetadata = await getClientCached(c, c.env, client_id);
  if (!clientMetadata) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  if (isDeviceCodePublicClient(clientMetadata)) {
    const methodValidation = validateRegisteredClientAuthenticationMethod(
      clientMetadata,
      clientAuth.credentials.presentation
    );
    if (!methodValidation.valid) {
      return oauthError(c, 'invalid_client', methodValidation.errorDescription, 401);
    }
  } else {
    const authenticated = await authenticateConfidentialOAuthClient(
      clientMetadata,
      `${getRequestIssuer(c)}/token`,
      clientAuth.credentials,
      { replayProtection: { env: c.env, tenantId: getTenantIdFromContext(c) } }
    );
    if (!authenticated.ok) {
      return oauthError(c, authenticated.error, authenticated.errorDescription, 401);
    }
  }

  let deviceMTLSThumbprint: string | undefined;
  if (clientMetadata.tls_client_certificate_bound_access_tokens === true) {
    const certificateBinding = await validateClientCertificateBinding(c.req.raw, clientMetadata);
    if (!certificateBinding.valid || !certificateBinding.thumbprint) {
      return oauthError(c, 'invalid_client', 'Client certificate authentication failed', 401);
    }
    deviceMTLSThumbprint = certificateBinding.thumbprint;
  }

  // Get device code metadata from DeviceCodeStore
  // Support both region-sharded and legacy global formats
  const parsedDeviceCode = parseDeviceCodeId(deviceCode);
  let deviceCodeStore: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  };

  if (parsedDeviceCode) {
    // New region-sharded format: route via embedded shard info
    const { stub } = getDeviceCodeStoreById(c.env, deviceCode, tenantId);
    deviceCodeStore = stub;
  } else {
    // Legacy format: use tenant-scoped global DO
    const deviceCodeStoreId = c.env.DEVICE_CODE_STORE.idFromName(
      buildDOInstanceName('device', tenantId)
    );
    deviceCodeStore = c.env.DEVICE_CODE_STORE.get(deviceCodeStoreId);
  }

  // One poll: the store checks ownership, evaluates the poll against the previous one, and
  // records it, in one state change. Evaluating after a separate "record the poll" call would
  // compare the request with the poll that was just made.
  const pollResult = await pollStore<DeviceFlowPollMetadata>(
    deviceCodeStore,
    '/poll',
    {
      device_code: deviceCode,
      client_id,
    },
    internalHeaders
  );
  if (!pollResult) {
    log.error('Device code poll could not be recorded', { action: 'device_poll' });
    return oauthError(c, 'temporarily_unavailable', 'Device code state is unavailable', 503);
  }

  if (pollResult.result === 'client_mismatch') {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Device code does not belong to this client',
      },
      400
    );
  }

  if (pollResult.result !== 'ok' || !pollResult.metadata?.device_code) {
    // Missing, expired, or cut off for polling past the cap (the store has dropped it)
    return c.json(
      {
        error: 'expired_token',
        error_description: 'Device code has expired or is invalid',
      },
      400
    );
  }
  const metadata = pollResult.metadata;

  // Check status and return appropriate response
  if (metadata.status === 'pending') {
    // User has not yet approved. RFC 8628 section 3.5: a poll before the interval ran out is
    // answered slow_down (the store has already raised the interval); otherwise keep waiting.
    if (pollResult.too_fast) {
      return c.json(
        {
          error: 'slow_down',
          error_description: 'You are polling too frequently. Please slow down.',
        },
        400
      );
    }

    return c.json(
      {
        error: 'authorization_pending',
        error_description: 'User has not yet authorized the device',
      },
      400
    );
  }

  if (metadata.status === 'denied') {
    // Delete the device code (it's been denied)
    await deviceCodeStore.fetch(
      new Request('https://internal/delete', {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify({ device_code: deviceCode }),
      })
    );

    return c.json(
      {
        error: 'access_denied',
        error_description: 'User denied the authorization request',
      },
      403
    );
  }

  if (metadata.status === 'expired') {
    return c.json(
      {
        error: 'expired_token',
        error_description: 'Device code has expired',
      },
      400
    );
  }

  // Status is 'approved' - issue tokens
  if (metadata.status !== 'approved' || !metadata.sub) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Device code is not approved',
      },
      400
    );
  }

  // Wallet-only scopes are never granted through this flow, whatever the client registered.
  if (includesWalletOnlyScope(metadata.scope)) {
    return oauthError(c, 'invalid_scope', WALLET_ONLY_SCOPE_REFUSAL, 400);
  }

  const dpopProof = extractDPoPProof(c.req.raw.headers);
  const assurance = await tokenAssurance(c, tenantId, {
    hasDpopProof: Boolean(dpopProof),
    fromPushedSignedRequest: false,
  });
  if ('error' in assurance) return assurance.error;
  if ((await isDPoPRequiredForTokenRequest(c, clientMetadata)) && !dpopProof) {
    return oauthError(c, 'invalid_request', 'DPoP proof is required for this request', 400);
  }

  let dpopJkt: string | undefined;
  if (dpopProof) {
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      'POST',
      c.req.url,
      undefined,
      c.env,
      metadata.client_id,
      getTenantIdFromContext(c)
    );

    if (!dpopValidation.valid) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP validation failed',
        clientMetadata,
      });
    }
    dpopJkt = dpopValidation.jkt;
  }

  const audienceResolution = resolveAccessTokenAudience(c, clientMetadata);
  if (!audienceResolution.ok) {
    return oauthError(c, 'invalid_target', audienceResolution.description, 400);
  }

  const accountRouteError = await resolveTrustedSubjectAccountRoute(c, metadata.sub);
  if (accountRouteError) return accountRouteError;
  const authCtx = createAccountAuthContextFromHono(c, getTenantIdFromContext(c));

  // A device code requested before the user withdrew the client's consent, or approved under a
  // generation the withdrawals have moved past, ends with it. Read before the code is reserved, so
  // a failed read leaves it for the next poll.
  let deviceConsentWithdrawal: OAuthClientConsentRevocationState;
  try {
    deviceConsentWithdrawal = await readConsentWithdrawal(authCtx.coreAdapter, {
      tenantId: getTenantIdFromContext(c),
      userId: metadata.sub,
      clientId: client_id,
    });
  } catch (error) {
    log.error('Failed to read the consent withdrawal for a device code', {}, error as Error);
    return oauthError(c, 'temporarily_unavailable', 'Consent state is unavailable', 503);
  }
  if (
    predatesOAuthClientConsentRevocation(metadata.created_at, deviceConsentWithdrawal.revokedAt) ||
    isOAuthClientConsentGrantWithdrawn(deviceConsentWithdrawal, {
      generation: metadata.consent_generation,
      issuedAt: metadata.created_at,
    })
  ) {
    return oauthError(c, 'invalid_grant', CONSENT_WITHDRAWN_DESCRIPTION, 400);
  }

  // Identity assurance: the approving user must meet the client's minimum IAL and the scope map for
  // the requested scopes, as of now (evidence revoked since the approval ends it). Read before the
  // code is reserved, so a failed read leaves it for the next poll.
  const deviceIalError = await enforceTokenIdentityAssurance(c, {
    tenantId,
    userId: metadata.sub,
    scope: metadata.scope,
    clientMetadata: clientMetadata,
    assuranceSettings: assurance.settings,
    clientId: client_id,
    refusal: { error: 'access_denied', status: 403 },
    onUnavailable: 'retry',
  });
  if (deviceIalError) return deviceIalError;

  // Atomically reserve the approved device code before issuing tokens. This closes
  // the get-then-delete race where concurrent polls could both observe approved.
  const consumeResponse = await deviceCodeStore.fetch(
    new Request('https://internal/mark-token-issued', {
      method: 'POST',
      headers: internalHeaders,
      body: JSON.stringify({ device_code: deviceCode }),
    })
  );
  if (!consumeResponse.ok) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Device code has already been used or is not approved',
      },
      400
    );
  }

  // Get private key for signing tokens
  let privateKey: CryptoKey;
  let keyId: string;
  try {
    const signingKey = await getSigningKeyFromKeyManager(c.env, tenantId);
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to load signing keys',
      },
      500
    );
  }

  // Token expiration (KV > env > default priority)
  const lifetimes = tokenLifetimes(c, tenantId, client_id);
  const expiresIn = await lifetimes.access();

  // Phase 2 RBAC: Fetch RBAC claims for device flow tokens
  let accessTokenRBACClaims: Awaited<ReturnType<typeof getAccessTokenRBACClaims>> = {};
  let idTokenRBACClaims: Awaited<ReturnType<typeof getIDTokenRBACClaims>> = {};
  const tenantRBACClaimsConfig = await resolveTenantRBACClaimsConfig(c.env, authCtx.tenantId);
  try {
    [accessTokenRBACClaims, idTokenRBACClaims] = await Promise.all([
      getAccessTokenRBACClaims(tokenRBACDatabases(c, authCtx), metadata.sub, {
        cache: c.env.REBAC_CACHE,
        env: c.env,
        claimsConfig: tenantRBACClaimsConfig.accessToken,
        tenantId: authCtx.tenantId,
      }),
      getIDTokenRBACClaims(tokenRBACDatabases(c, authCtx), metadata.sub, {
        cache: c.env.REBAC_CACHE,
        env: c.env,
        claimsConfig: tenantRBACClaimsConfig.idToken,
        tenantId: authCtx.tenantId,
      }),
    ]);
  } catch (rbacError) {
    // Log but don't fail - RBAC claims are optional for backward compatibility
    log.error('Failed to fetch RBAC claims for device flow', {}, rbacError as Error);
  }

  // Phase 2 Policy Embedding: Evaluate permissions from scope if enabled
  let policyEmbeddingPermissions: string[] = [];
  let policyEmbeddingScopedPermissions: AccessTokenScopedPermission[] = [];
  // Fail closed: until the flag reads off, the claim is the computed list only.
  let policyEmbeddingApplies = true;
  try {
    const policyEmbeddingEnabled = await isPolicyEmbeddingEnabled(c.env, getTenantIdFromContext(c));
    policyEmbeddingApplies = policyEmbeddingEnabled;
    if (policyEmbeddingEnabled && metadata.scope && metadata.sub) {
      const policyEmbedding = await evaluatePermissionEmbeddingForScope(
        tokenRBACDatabases(c, authCtx),
        metadata.sub,
        metadata.scope,
        {
          cache: c.env.REBAC_CACHE,
          env: c.env,
          tenantId: authCtx.tenantId,
          maxPermissions: (await getEmbeddingLimits(c.env, authCtx.tenantId))
            .max_embedded_permissions,
        }
      );
      policyEmbeddingPermissions = policyEmbedding.permissions;
      policyEmbeddingScopedPermissions = policyEmbedding.scopedPermissions;
    }
  } catch (policyError) {
    // Log but don't fail - policy embedding is optional
    log.error('Failed to evaluate policy permissions for device flow', {}, policyError as Error);
  }

  // Phase 8.2: ID-level Resource Permissions, as at the code exchange
  const idLevelPermissions = metadata.sub
    ? await embeddedResourcePermissions(c, authCtx, metadata.sub, 'device_code')
    : [];

  // The information release the device grant carries (it does not go through the consent screen).
  let deviceReleaseApproval: string[] | null;
  try {
    deviceReleaseApproval = await releaseApprovalForGrantWithoutScreen(
      c,
      authCtx.coreAdapter,
      clientMetadata,
      metadata.sub,
      metadata.consent_generation ?? deviceConsentWithdrawal.generation
    );
  } catch (error) {
    log.error('Failed to read the information release consent', {}, error as Error);
    return oauthError(c, 'temporarily_unavailable', 'Consent state is unavailable', 503);
  }

  // The sub the app receives in every token of this grant (no openid scope needed).
  const issuedSubject = await deriveIssuedSubject(
    c,
    getTenantIdFromContext(c),
    client_id,
    clientMetadata,
    metadata.sub
  );
  if (!issuedSubject.ok) return issuedSubject.response;
  const issuedSub = issuedSubject.sub;

  // Generate ID Token
  const deviceAuthTime = Math.floor(Date.now() / 1000);
  let idTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: metadata.sub,
    aud: client_id,
    nonce: undefined, // Device flow doesn't use nonce
    auth_time: deviceAuthTime,
    // Phase 2 RBAC: Add RBAC claims to ID token
    ...idTokenRBACClaims,
  };

  const mappedIdTokenClaims = await applyOIDCIdentityMappingToIDTokenClaims(
    c,
    getTenantIdFromContext(c),
    client_id,
    clientMetadata,
    idTokenClaims,
    splitScope(metadata.scope)
  );
  if (!mappedIdTokenClaims.ok) {
    return mappedIdTokenClaims.response;
  }
  idTokenClaims = mappedIdTokenClaims.claims;

  const idTokenConsent = enforceOIDCAttributeReleaseConsentForIDTokenClaims(
    c,
    clientMetadata,
    deviceReleaseApproval,
    idTokenClaims,
    mappedIdTokenClaims.optional
  );
  if (!idTokenConsent.ok) {
    return idTokenConsent.response;
  }
  idTokenClaims = idTokenConsent.claims;

  let idToken: string;
  try {
    idToken = await createClientIDToken(
      c.env,
      getTenantIdFromContext(c),
      clientMetadata,
      idTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
      await lifetimes.idToken(),
      {
        userId: metadata.sub,
        consentGeneration: metadata.consent_generation ?? deviceConsentWithdrawal.generation,
        releaseApproval: deviceReleaseApproval,
      }
    );
  } catch (error) {
    log.error('Failed to create ID token', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create ID token',
      },
      500
    );
  }

  // Generate Access Token
  const accessTokenClaims: {
    iss: string;
    sub: string | undefined;
    aud: AccessTokenAudience;
    scope: string | undefined;
    client_id: string;
    authrim_permissions?: string[];
    authrim_scoped_permissions?: AccessTokenScopedPermission[];
    authrim_resource_permissions?: string[];
    [key: string]: unknown;
  } = {
    iss: getRequestIssuer(c),
    sub: metadata.sub,
    aud: audienceResolution.audience,
    scope: metadata.scope,
    client_id,
    // Phase 2 RBAC: Add RBAC claims to access token
    ...accessTokenRBACClaims,
    ...(dpopJkt || deviceMTLSThumbprint
      ? {
          cnf: {
            ...(dpopJkt ? { jkt: dpopJkt } : {}),
            ...(deviceMTLSThumbprint ? { 'x5t#S256': deviceMTLSThumbprint } : {}),
          },
        }
      : {}),
    // The consent generation the device approval was granted under (checked current above).
    ...accessTokenConsentClaims({
      generation: metadata.consent_generation ?? deviceConsentWithdrawal.generation,
      consentClientId: client_id,
      tokenClientId: client_id,
    }),
    [RELEASE_APPROVAL_CLAIM]: deviceReleaseApproval ?? [],
  };
  // The sub the app receives, and the sealed account reference when it is not the user's id.
  const accessTokenSubject = await sealedTokenSubject(
    c,
    getTenantIdFromContext(c),
    client_id,
    issuedSub,
    metadata.sub
  );
  if (!accessTokenSubject.ok) return accessTokenSubject.response;
  Object.assign(accessTokenClaims, accessTokenSubject.claims);

  // Phase 2 Policy Embedding: Add evaluated permissions
  applyEmbeddedPermissions(
    accessTokenClaims,
    policyEmbeddingApplies,
    policyEmbeddingPermissions,
    policyEmbeddingScopedPermissions
  );
  if (idLevelPermissions.length > 0) {
    accessTokenClaims.authrim_resource_permissions = idLevelPermissions;
  }

  // Tier 2 (device approval): the read-only epoch-relative bound for the token and the family it
  // starts, unmarked when it cannot be read; no admission.
  const deviceBound = await tier2FamilyGrantDecision(c.env, {
    tenantId,
    userId: metadata.sub,
  });

  let accessToken: string;
  let accessTokenJti: string = '';
  try {
    // Generate region-aware JTI for token revocation sharding
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      expiresIn,
      regionAwareJti,
      { ...mintBoundOptions(deviceBound), tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create access token', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create access token',
      },
      500
    );
  }

  // Generate Refresh Token with V3 sharding support (OpenID Connect grants need offline_access)
  const refreshTokenExpiry = await lifetimes.refresh();
  let refreshToken: string | undefined;
  let refreshJti: string | undefined;
  if (await lifetimes.issuesRefreshTokenFor(metadata.scope)) {
    try {
      let familyResult: Awaited<ReturnType<typeof createRefreshTokenFamily>> | undefined;
      if (c.env.REFRESH_TOKEN_ROTATOR) {
        familyResult = await createRefreshTokenFamily(c.env, {
          userId: metadata.sub,
          clientId: client_id,
          scope: metadata.scope || '',
          ttl: refreshTokenExpiry,
          tenantId: getTenantIdFromContext(c),
          resourceAudience: audienceResolution.audience,
          // As the first ID token had it; no pushed request (a refresh is refused at FAL3).
          authContext: { auth_time: deviceAuthTime },
          consentGeneration: deviceConsentWithdrawal.generation,
          releaseApproval: deviceReleaseApproval ?? [],
          issuedSubject: issuedSub,
          // Without a bound (an unmarked decision) the rotator assigns its own Tier-2 bound.
          ...(deviceBound.kind === 'bound'
            ? { bound: { kind: 'bound' as const, ms: deviceBound.ms } }
            : {}),
        });
        refreshJti = familyResult.jti;
        const familyWithdrawn = familyConsentGenerationError(
          c,
          await confirmFamilyConsentGeneration(c, authCtx.coreAdapter, {
            tenantId: getTenantIdFromContext(c),
            userId: metadata.sub,
            clientId: client_id,
            generation: deviceConsentWithdrawal.generation,
            familyJti: familyResult.jti,
          })
        );
        if (familyWithdrawn) return familyWithdrawn;
        c.executionCtx.waitUntil(
          recordTokenFamilyIndex(
            c.env,
            authCtx.coreAdapter,
            getTenantIdFromContext(c),
            refreshJti,
            metadata.sub,
            client_id,
            familyResult.resolution.generation,
            refreshTokenExpiry
          )
        );
      } else {
        refreshJti = `rt_${crypto.randomUUID()}`;
      }

      const refreshTokenSubject = await sealedTokenSubject(
        c,
        getTenantIdFromContext(c),
        client_id,
        issuedSub,
        metadata.sub
      );
      if (!refreshTokenSubject.ok) return refreshTokenSubject.response;
      // iss and aud as every other grant's refresh token has them: a refresh verifies both.
      const refreshTokenClaims = {
        iss: getRequestIssuer(c),
        ...refreshTokenSubject.claims,
        aud: client_id,
        scope: metadata.scope,
        client_id,
        ...(dpopJkt || deviceMTLSThumbprint
          ? {
              cnf: {
                ...(dpopJkt ? { jkt: dpopJkt } : {}),
                ...(deviceMTLSThumbprint ? { 'x5t#S256': deviceMTLSThumbprint } : {}),
              },
            }
          : {}),
      };
      const result = await createRefreshToken(
        // The first token of its family: the family is named by this JWT ID.
        { ...refreshTokenClaims, fid: refreshJti },
        privateKey,
        keyId,
        refreshTokenExpiry,
        refreshJti, // V3: Pass pre-generated sharded JTI
        undefined,
        { tokenFamily: c.env }
      );
      refreshToken = result.token;

      if (!familyResult) {
        await storeRefreshToken(
          c.env,
          refreshJti,
          {
            jti: refreshJti,
            client_id,
            sub: metadata.sub,
            scope: metadata.scope,
            resource_aud: audienceResolution.audience,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + refreshTokenExpiry,
          },
          getTenantIdFromContext(c)
        );
      }
    } catch (error) {
      log.error('Failed to create refresh token', {}, error as Error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to create refresh token',
        },
        500
      );
    }
  }

  // Publish token events (non-blocking, use waitUntil to ensure completion)
  const nowEpoch = Math.floor(Date.now() / 1000);
  const deviceEventPromises: Promise<unknown>[] = [
    publishEvent(c, {
      type: TOKEN_EVENTS.ACCESS_ISSUED,
      tenantId: getTenantIdFromContext(c),
      data: {
        jti: accessTokenJti,
        clientId: client_id,
        userId: metadata.sub,
        scopes: metadata.scope?.split(' ') ?? [],
        expiresAt: nowEpoch + expiresIn,
        grantType: 'urn:ietf:params:oauth:grant-type:device_code',
      } satisfies TokenEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
    }),
  ];
  if (refreshJti) {
    deviceEventPromises.push(
      publishEvent(c, {
        type: TOKEN_EVENTS.REFRESH_ISSUED,
        tenantId: getTenantIdFromContext(c),
        data: {
          jti: refreshJti,
          clientId: client_id,
          userId: metadata.sub,
          scopes: metadata.scope?.split(' ') ?? [],
          grantType: 'urn:ietf:params:oauth:grant-type:device_code',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error(
          'Failed to publish token.refresh.issued event',
          { action: 'Event' },
          err as Error
        );
      })
    );
  }

  // ID Token issued event (device code grant)
  if (idToken) {
    deviceEventPromises.push(
      publishEvent(c, {
        type: TOKEN_EVENTS.ID_ISSUED,
        tenantId: getTenantIdFromContext(c),
        data: {
          clientId: client_id,
          userId: metadata.sub,
          grantType: 'urn:ietf:params:oauth:grant-type:device_code',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error('Failed to publish token.id.issued event', { action: 'Event' }, err as Error);
      })
    );
  }
  c.executionCtx.waitUntil(samlDrAll(deviceEventPromises));

  // Return token response
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json({
    access_token: accessToken,
    token_type: dpopJkt ? 'DPoP' : 'Bearer',
    expires_in: expiresIn,
    id_token: idToken,
    ...(refreshToken
      ? {
          refresh_token: refreshToken,
          ...buildRefreshTokenExpiryMetadata(nowEpoch, refreshTokenExpiry),
        }
      : {}),
    scope: metadata.scope,
  });
}

/**
 * Handle CIBA Grant
 * OpenID Connect CIBA Flow Core 1.0
 * https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#token_endpoint
 */
async function handleCIBAGrant(c: Context<{ Bindings: Env }>, formData: Record<string, string>) {
  const log = getLogger(c).module('TOKEN');
  const authReqId = formData.auth_req_id;
  const clientAuth = parseOAuthClientAuthenticationParams({
    clientId: formData.client_id,
    clientSecret: formData.client_secret,
    clientAssertion: formData.client_assertion,
    clientAssertionType: formData.client_assertion_type,
    authorizationHeader: c.req.header('Authorization') ?? undefined,
  });
  if (!clientAuth.ok) {
    return oauthError(c, clientAuth.error, clientAuth.errorDescription, 401);
  }

  const client_id = clientAuth.credentials.clientId;
  const tenantId = getTenantIdFromContext(c);
  const internalHeaders = {
    'Content-Type': 'application/json',
    'X-Authrim-Tenant-Id': tenantId,
  };

  // Validate required parameters
  if (!authReqId) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'auth_req_id is required',
      },
      400
    );
  }

  if (!client_id) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'client_id is required',
      },
      400
    );
  }

  const clientMetadata = await getClientCached(c, c.env, client_id);
  if (!clientMetadata) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  const clientAuthentication = await authenticateConfidentialOAuthClient(
    clientMetadata,
    `${getRequestIssuer(c)}/token`,
    clientAuth.credentials,
    { replayProtection: { env: c.env, tenantId: getTenantIdFromContext(c) } }
  );

  if (!clientAuthentication.ok) {
    return oauthError(c, clientAuthentication.error, clientAuthentication.errorDescription, 401);
  }

  let mtlsThumbprint: string | undefined;
  if (clientMetadata.tls_client_certificate_bound_access_tokens === true) {
    const certificateBinding = await validateClientCertificateBinding(c.req.raw, clientMetadata);
    if (!certificateBinding.valid || !certificateBinding.thumbprint) {
      log.warn('CIBA client certificate binding failed', {
        reason: certificateBinding.error ?? 'missing_thumbprint',
      });
      return oauthError(c, 'invalid_client', 'Client certificate authentication failed', 401);
    }
    mtlsThumbprint = certificateBinding.thumbprint;
  }

  const grantTypes = clientMetadata.grant_types as string[] | string | undefined;
  if (!grantTypes || !grantTypes.includes('urn:openid:params:grant-type:ciba')) {
    return oauthError(c, 'unauthorized_client', 'Client is not authorized for CIBA grant', 400);
  }

  // Get CIBA request metadata from CIBARequestStore
  // Support both region-sharded and legacy global formats
  const parsedCIBAId = parseCIBARequestId(authReqId);
  let cibaRequestStore: {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  };

  if (parsedCIBAId) {
    // New region-sharded format: route via embedded shard info
    const { stub } = getCIBARequestStoreById(c.env, authReqId, tenantId);
    cibaRequestStore = stub;
  } else {
    // Legacy format: use tenant-scoped global DO
    const cibaRequestStoreId = c.env.CIBA_REQUEST_STORE.idFromName(
      buildDOInstanceName('ciba', tenantId)
    );
    cibaRequestStore = c.env.CIBA_REQUEST_STORE.get(cibaRequestStoreId);
  }

  // One poll: the store checks ownership, evaluates the poll against the previous one (poll mode
  // only), and records it, in one state change. A poll by another client changes nothing.
  const pollResult = await pollStore<CIBAPollMetadata>(
    cibaRequestStore,
    '/poll',
    {
      auth_req_id: authReqId,
      client_id,
    },
    internalHeaders
  );
  if (!pollResult) {
    log.error('CIBA poll could not be recorded', { action: 'ciba_poll' });
    return oauthError(c, 'temporarily_unavailable', 'CIBA request state is unavailable', 503);
  }

  if (pollResult.result === 'client_mismatch') {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'auth_req_id does not belong to this client',
      },
      400
    );
  }

  if (pollResult.result !== 'ok' || !pollResult.metadata?.auth_req_id) {
    // Missing, expired, or cut off for polling past the cap (the store has dropped it)
    return c.json(
      {
        error: 'expired_token',
        error_description: 'CIBA request has expired or is invalid',
      },
      400
    );
  }
  const metadata = pollResult.metadata;

  // Check if tokens have already been issued (one-time use)
  if (metadata.token_issued) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Tokens have already been issued for this auth_req_id',
      },
      400
    );
  }

  // Check status and return appropriate response
  if (metadata.status === 'pending') {
    // User has not yet approved. CIBA Core section 11: a poll-mode client that polls before the
    // interval ran out is answered slow_down (the store has already raised the interval). Ping
    // and push clients are never rate-limited, so the store reports them as not too fast.
    if (pollResult.too_fast) {
      return c.json(
        {
          error: 'slow_down',
          error_description: 'You are polling too frequently. Please slow down.',
        },
        400
      );
    }

    return c.json(
      {
        error: 'authorization_pending',
        error_description: 'User has not yet authorized the authentication request',
      },
      400
    );
  }

  if (metadata.status === 'denied') {
    // Delete the CIBA request (it's been denied)
    await cibaRequestStore.fetch(
      new Request('https://internal/delete', {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify({ auth_req_id: authReqId }),
      })
    );

    return c.json(
      {
        error: 'access_denied',
        error_description: 'User denied the authentication request',
      },
      400
    );
  }

  if (metadata.status === 'expired') {
    return c.json(
      {
        error: 'expired_token',
        error_description: 'CIBA request has expired',
      },
      400
    );
  }

  // Status is 'approved' - issue tokens
  if (metadata.status !== 'approved' || !metadata.sub) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'CIBA request is not approved',
      },
      400
    );
  }

  // Wallet-only scopes are never granted through this flow, whatever the client registered.
  if (includesWalletOnlyScope(metadata.scope)) {
    return oauthError(c, 'invalid_scope', WALLET_ONLY_SCOPE_REFUSAL, 400);
  }

  const dpopProof = extractDPoPProof(c.req.raw.headers);
  const assurance = await tokenAssurance(c, tenantId, {
    hasDpopProof: Boolean(dpopProof),
    fromPushedSignedRequest: false,
  });
  if ('error' in assurance) return assurance.error;
  if (
    clientMetadata.tls_client_certificate_bound_access_tokens !== true &&
    (await isDPoPRequiredForTokenRequest(c, clientMetadata)) &&
    !dpopProof
  ) {
    return oauthError(c, 'invalid_request', 'DPoP proof is required for this request', 400);
  }

  let dpopJkt: string | undefined;
  if (dpopProof) {
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      'POST',
      getRequestIssuer(c) + '/token',
      undefined,
      c.env,
      metadata.client_id,
      getTenantIdFromContext(c)
    );

    if (dpopValidation.valid && dpopValidation.jkt) {
      dpopJkt = dpopValidation.jkt;
    } else if (!dpopValidation.valid) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP validation failed',
        clientMetadata,
      });
    }
  }

  const audienceResolution = resolveAccessTokenAudience(c, clientMetadata);
  if (!audienceResolution.ok) {
    return oauthError(c, 'invalid_target', audienceResolution.description, 400);
  }

  const accountRouteError = await resolveTrustedSubjectAccountRoute(c, metadata.sub);
  if (accountRouteError) return accountRouteError;
  const authCtx = createAccountAuthContextFromHono(c, getTenantIdFromContext(c));

  // A request made before the user withdrew the client's consent, or approved under a generation
  // the withdrawals have moved past, ends with it. Read before the request is reserved, so a failed
  // read leaves it for the next poll.
  let cibaConsentWithdrawal: OAuthClientConsentRevocationState;
  try {
    cibaConsentWithdrawal = await readConsentWithdrawal(authCtx.coreAdapter, {
      tenantId: getTenantIdFromContext(c),
      userId: metadata.sub,
      clientId: client_id,
    });
  } catch (error) {
    log.error('Failed to read the consent withdrawal for a CIBA request', {}, error as Error);
    return oauthError(c, 'temporarily_unavailable', 'Consent state is unavailable', 503);
  }

  // The information release the CIBA grant carries (it does not go through the consent screen).
  let cibaReleaseApproval: string[] | null;
  try {
    cibaReleaseApproval = await releaseApprovalForGrantWithoutScreen(
      c,
      authCtx.coreAdapter,
      clientMetadata,
      metadata.sub,
      metadata.consent_generation ?? cibaConsentWithdrawal.generation
    );
  } catch (error) {
    log.error('Failed to read the information release consent', {}, error as Error);
    return oauthError(c, 'temporarily_unavailable', 'Consent state is unavailable', 503);
  }
  if (
    predatesOAuthClientConsentRevocation(metadata.created_at, cibaConsentWithdrawal.revokedAt) ||
    isOAuthClientConsentGrantWithdrawn(cibaConsentWithdrawal, {
      generation: metadata.consent_generation,
      issuedAt: metadata.created_at,
    })
  ) {
    return oauthError(c, 'invalid_grant', CONSENT_WITHDRAWN_DESCRIPTION, 400);
  }

  // Identity assurance: the user must meet the client's minimum IAL and the scope map for the
  // requested scopes, as of now. Read before the request is reserved, so a failed read leaves it
  // for the next poll.
  const cibaIalError = await enforceTokenIdentityAssurance(c, {
    tenantId,
    userId: metadata.sub,
    scope: metadata.scope,
    clientMetadata: clientMetadata,
    assuranceSettings: assurance.settings,
    clientId: client_id,
    refusal: { error: 'access_denied', status: 400 },
    onUnavailable: 'retry',
  });
  if (cibaIalError) return cibaIalError;

  // Mark tokens as issued (one-time use enforcement)
  const markIssuedResponse = await cibaRequestStore.fetch(
    new Request('https://internal/mark-token-issued', {
      method: 'POST',
      headers: internalHeaders,
      body: JSON.stringify({ auth_req_id: authReqId }),
    })
  );

  if (!markIssuedResponse.ok) {
    // The reservation is the atomic one-time-use boundary. Never continue to signing when the
    // store cannot prove that this request exclusively reserved the auth_req_id. Do not depend on
    // the response body: the Durable Object intentionally hides internal errors, and other
    // failures might not contain JSON at all.
    log.error('Failed to reserve CIBA request for token issuance', {
      status: markIssuedResponse.status,
    });
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'CIBA request has already been used or is not approved',
      },
      400
    );
  }

  // Verify user exists in canonical runtime account tables without reading PII.
  const userAccount = await findCanonicalRuntimeAccount(
    authCtx.coreAdapter,
    getTenantIdFromContext(c),
    metadata.sub
  );

  if (!userAccount) {
    // Security: Internal error - don't leak user existence
    return c.json(
      {
        error: 'server_error',
        error_description: 'An unexpected error occurred',
      },
      500
    );
  }

  // Get signing key from KeyManager
  const { privateKey, kid } = await getSigningKeyFromKeyManager(c.env, getTenantIdFromContext(c));

  // Token expiration times (KV > env > default priority)
  const lifetimes = tokenLifetimes(c, tenantId, client_id);
  const expiresIn = await lifetimes.access();
  const refreshExpiresIn = await lifetimes.refresh();

  // Phase 2 RBAC: Fetch RBAC claims for CIBA flow tokens
  let accessTokenRBACClaims: Awaited<ReturnType<typeof getAccessTokenRBACClaims>> = {};
  let idTokenRBACClaims: Awaited<ReturnType<typeof getIDTokenRBACClaims>> = {};
  const tenantRBACClaimsConfig = await resolveTenantRBACClaimsConfig(c.env, authCtx.tenantId);
  try {
    [accessTokenRBACClaims, idTokenRBACClaims] = await Promise.all([
      getAccessTokenRBACClaims(tokenRBACDatabases(c, authCtx), metadata.sub, {
        cache: c.env.REBAC_CACHE,
        env: c.env,
        claimsConfig: tenantRBACClaimsConfig.accessToken,
        tenantId: authCtx.tenantId,
      }),
      getIDTokenRBACClaims(tokenRBACDatabases(c, authCtx), metadata.sub, {
        cache: c.env.REBAC_CACHE,
        env: c.env,
        claimsConfig: tenantRBACClaimsConfig.idToken,
        tenantId: authCtx.tenantId,
      }),
    ]);
  } catch (rbacError) {
    // Log but don't fail - RBAC claims are optional for backward compatibility
    log.error('Failed to fetch RBAC claims for CIBA flow', {}, rbacError as Error);
  }

  // Phase 2 Policy Embedding: Evaluate permissions from scope if enabled
  let policyEmbeddingPermissions: string[] = [];
  let policyEmbeddingScopedPermissions: AccessTokenScopedPermission[] = [];
  // Fail closed: until the flag reads off, the claim is the computed list only.
  let policyEmbeddingApplies = true;
  try {
    const policyEmbeddingEnabled = await isPolicyEmbeddingEnabled(c.env, getTenantIdFromContext(c));
    policyEmbeddingApplies = policyEmbeddingEnabled;
    if (policyEmbeddingEnabled && metadata.scope && metadata.sub) {
      const policyEmbedding = await evaluatePermissionEmbeddingForScope(
        tokenRBACDatabases(c, authCtx),
        metadata.sub,
        metadata.scope,
        {
          cache: c.env.REBAC_CACHE,
          env: c.env,
          tenantId: authCtx.tenantId,
          maxPermissions: (await getEmbeddingLimits(c.env, authCtx.tenantId))
            .max_embedded_permissions,
        }
      );
      policyEmbeddingPermissions = policyEmbedding.permissions;
      policyEmbeddingScopedPermissions = policyEmbedding.scopedPermissions;
    }
  } catch (policyError) {
    // Log but don't fail - policy embedding is optional
    log.error('Failed to evaluate policy permissions for CIBA flow', {}, policyError as Error);
  }

  // Phase 8.2: ID-level Resource Permissions, as at the code exchange
  const idLevelPermissions = metadata.sub
    ? await embeddedResourcePermissions(c, authCtx, metadata.sub, 'ciba')
    : [];

  // The sub the app receives in every token of this grant (no openid scope needed).
  const issuedSubject = await deriveIssuedSubject(
    c,
    tenantId,
    client_id,
    clientMetadata,
    metadata.sub
  );
  if (!issuedSubject.ok) return issuedSubject.response;
  const issuedSub = issuedSubject.sub;

  // Create Access Token FIRST (needed for at_hash in ID token)
  const accessTokenClaims: {
    iss: string;
    sub: string;
    aud: AccessTokenAudience;
    scope: string | undefined;
    client_id: string;
    cnf?: { jkt: string } | { 'x5t#S256': string };
    authrim_permissions?: string[];
    authrim_scoped_permissions?: AccessTokenScopedPermission[];
    authrim_resource_permissions?: string[];
    [key: string]: unknown;
  } = {
    iss: getRequestIssuer(c),
    sub: metadata.sub,
    aud: audienceResolution.audience,
    scope: metadata.scope,
    client_id: metadata.client_id,
    ...(dpopJkt
      ? { cnf: { jkt: dpopJkt } }
      : mtlsThumbprint
        ? { cnf: { 'x5t#S256': mtlsThumbprint } }
        : {}),
    // Phase 2 RBAC: Add RBAC claims to access token
    ...accessTokenRBACClaims,
    // The consent generation the CIBA approval was granted under (checked current above).
    ...accessTokenConsentClaims({
      generation: metadata.consent_generation ?? cibaConsentWithdrawal.generation,
      consentClientId: client_id,
      tokenClientId: metadata.client_id,
    }),
    [RELEASE_APPROVAL_CLAIM]: cibaReleaseApproval ?? [],
  };
  // The sub the app receives, and the sealed account reference when it is not the user's id.
  const accessTokenSubject = await sealedTokenSubject(
    c,
    tenantId,
    client_id,
    issuedSub,
    metadata.sub
  );
  if (!accessTokenSubject.ok) return accessTokenSubject.response;
  Object.assign(accessTokenClaims, accessTokenSubject.claims);

  // Phase 2 Policy Embedding: Add evaluated permissions
  applyEmbeddedPermissions(
    accessTokenClaims,
    policyEmbeddingApplies,
    policyEmbeddingPermissions,
    policyEmbeddingScopedPermissions
  );
  if (idLevelPermissions.length > 0) {
    accessTokenClaims.authrim_resource_permissions = idLevelPermissions;
  }

  // Tier 2 (CIBA approval): the read-only epoch-relative bound for the token and the family it
  // starts, unmarked when it cannot be read; no admission.
  const cibaBound = await tier2FamilyGrantDecision(c.env, { tenantId, userId: metadata.sub });

  // Generate region-aware JTI for token revocation sharding
  const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
  const { token: accessToken, jti: tokenJti } = await createAccessToken(
    accessTokenClaims,
    privateKey,
    kid,
    expiresIn,
    regionAwareJti,
    { ...mintBoundOptions(cibaBound), tokenFamily: c.env }
  );

  // Calculate at_hash for ID token
  const atHash = await calculateAtHash(accessToken);

  // Create ID token with at_hash
  let idTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: metadata.sub,
    aud: metadata.client_id,
    ...(metadata.nonce && { nonce: metadata.nonce }),
    ...(metadata.authenticated_acr && { acr: metadata.authenticated_acr }),
    at_hash: atHash,
    // Phase 2 RBAC: Add RBAC claims to ID token
    ...idTokenRBACClaims,
  };

  const mappedIdTokenClaims = await applyOIDCIdentityMappingToIDTokenClaims(
    c,
    getTenantIdFromContext(c),
    metadata.client_id,
    clientMetadata,
    idTokenClaims,
    splitScope(metadata.scope)
  );
  if (!mappedIdTokenClaims.ok) {
    return mappedIdTokenClaims.response;
  }
  idTokenClaims = mappedIdTokenClaims.claims;

  const idTokenConsent = enforceOIDCAttributeReleaseConsentForIDTokenClaims(
    c,
    clientMetadata,
    cibaReleaseApproval,
    idTokenClaims,
    mappedIdTokenClaims.optional
  );
  if (!idTokenConsent.ok) {
    return idTokenConsent.response;
  }
  idTokenClaims = idTokenConsent.claims;

  let idToken: string;
  try {
    idToken = await createClientIDToken(
      c.env,
      getTenantIdFromContext(c),
      clientMetadata,
      idTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
      await lifetimes.idToken(),
      {
        userId: metadata.sub,
        consentGeneration: metadata.consent_generation ?? cibaConsentWithdrawal.generation,
        releaseApproval: cibaReleaseApproval,
      }
    );
  } catch (error) {
    log.error('Failed to create ID token', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create ID token',
      },
      500
    );
  }

  // Encrypt ID token if required
  if (isIDTokenEncryptionRequired(clientMetadata)) {
    const alg = clientMetadata.id_token_encrypted_response_alg as JWEAlgorithm;
    const enc = clientMetadata.id_token_encrypted_response_enc as JWEEncryption;
    const clientPublicKey = await getClientPublicKey(clientMetadata, undefined, alg);

    if (!clientPublicKey) {
      return c.json(
        {
          error: 'server_error',
          error_description: 'Client encryption key not available',
        },
        500
      );
    }

    if (!validateJWEOptions(alg, enc)) {
      return c.json(
        {
          error: 'server_error',
          error_description: 'Invalid JWE algorithm or encryption method',
        },
        500
      );
    }

    idToken = await encryptJWT(idToken, clientPublicKey, { alg, enc });
  }

  // Create Refresh Token with canonical family registration (OpenID Connect grants need
  // offline_access)
  let refreshTokenJti: string | undefined;
  let refreshToken: string | undefined;
  if (await lifetimes.issuesRefreshTokenFor(metadata.scope)) {
    let cibaFamilyResult: Awaited<ReturnType<typeof createRefreshTokenFamily>> | undefined;
    if (c.env.REFRESH_TOKEN_ROTATOR) {
      cibaFamilyResult = await createRefreshTokenFamily(c.env, {
        userId: metadata.sub,
        clientId: metadata.client_id,
        scope: metadata.scope || '',
        ttl: refreshExpiresIn,
        tenantId: getTenantIdFromContext(c),
        resourceAudience: audienceResolution.audience,
        // As the first ID token had it; no pushed request (a refresh is refused at FAL3).
        ...(metadata.authenticated_acr ? { authContext: { acr: metadata.authenticated_acr } } : {}),
        consentGeneration: cibaConsentWithdrawal.generation,
        releaseApproval: cibaReleaseApproval ?? [],
        issuedSubject: issuedSub,
        // Without a bound (an unmarked decision) the rotator assigns its own Tier-2 bound.
        ...(cibaBound.kind === 'bound'
          ? { bound: { kind: 'bound' as const, ms: cibaBound.ms } }
          : {}),
      });
      refreshTokenJti = cibaFamilyResult.jti;
      const familyWithdrawn = familyConsentGenerationError(
        c,
        await confirmFamilyConsentGeneration(c, authCtx.coreAdapter, {
          tenantId: getTenantIdFromContext(c),
          userId: metadata.sub,
          clientId: metadata.client_id,
          generation: cibaConsentWithdrawal.generation,
          familyJti: cibaFamilyResult.jti,
        })
      );
      if (familyWithdrawn) return familyWithdrawn;
      c.executionCtx.waitUntil(
        recordTokenFamilyIndex(
          c.env,
          authCtx.coreAdapter,
          getTenantIdFromContext(c),
          refreshTokenJti,
          metadata.sub,
          metadata.client_id,
          cibaFamilyResult.resolution.generation,
          refreshExpiresIn
        )
      );
    } else {
      refreshTokenJti = `rt_${crypto.randomUUID()}`;
    }

    const refreshTokenSubject = await sealedTokenSubject(
      c,
      tenantId,
      client_id,
      issuedSub,
      metadata.sub
    );
    if (!refreshTokenSubject.ok) return refreshTokenSubject.response;
    const refreshTokenClaims = {
      iss: getRequestIssuer(c),
      ...refreshTokenSubject.claims,
      aud: metadata.client_id,
      client_id: metadata.client_id,
      scope: metadata.scope,
      resource_aud: audienceResolution.audience,
      ...(mtlsThumbprint ? { cnf: { 'x5t#S256': mtlsThumbprint } } : {}),
    };

    ({ token: refreshToken } = await createRefreshToken(
      // The first token of its family: the family is named by this JWT ID.
      { ...refreshTokenClaims, fid: refreshTokenJti },
      privateKey,
      kid,
      refreshExpiresIn,
      refreshTokenJti, // V3: Pass pre-generated sharded JTI
      undefined,
      { tokenFamily: c.env }
    ));

    if (!cibaFamilyResult) {
      await storeRefreshToken(
        c.env,
        refreshTokenJti,
        {
          client_id: metadata.client_id,
          sub: metadata.sub,
          scope: metadata.scope,
          resource_aud: audienceResolution.audience,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + refreshExpiresIn,
          jti: refreshTokenJti,
        },
        getTenantIdFromContext(c)
      );
    }
  }

  // Keep the issued request as a short-lived tombstone until its original expiry. This lets a
  // replay receive invalid_grant instead of being indistinguishable from an unknown/expired ID.

  // Publish token events (non-blocking, use waitUntil to ensure completion)
  const nowEpoch = Math.floor(Date.now() / 1000);
  const cibaEventPromises: Promise<unknown>[] = [
    publishEvent(c, {
      type: TOKEN_EVENTS.ACCESS_ISSUED,
      tenantId: getTenantIdFromContext(c),
      data: {
        jti: tokenJti,
        clientId: metadata.client_id,
        userId: metadata.sub,
        scopes: metadata.scope?.split(' ') ?? [],
        expiresAt: nowEpoch + expiresIn,
        grantType: 'urn:openid:params:grant-type:ciba',
      } satisfies TokenEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
    }),
  ];
  if (refreshTokenJti) {
    cibaEventPromises.push(
      publishEvent(c, {
        type: TOKEN_EVENTS.REFRESH_ISSUED,
        tenantId: getTenantIdFromContext(c),
        data: {
          jti: refreshTokenJti,
          clientId: metadata.client_id,
          userId: metadata.sub,
          scopes: metadata.scope?.split(' ') ?? [],
          grantType: 'urn:openid:params:grant-type:ciba',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error(
          'Failed to publish token.refresh.issued event',
          { action: 'Event' },
          err as Error
        );
      })
    );
  }

  // ID Token issued event (CIBA grant)
  if (idToken) {
    cibaEventPromises.push(
      publishEvent(c, {
        type: TOKEN_EVENTS.ID_ISSUED,
        tenantId: getTenantIdFromContext(c),
        data: {
          clientId: metadata.client_id,
          userId: metadata.sub,
          grantType: 'urn:openid:params:grant-type:ciba',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error('Failed to publish token.id.issued event', { action: 'Event' }, err as Error);
      })
    );
  }
  c.executionCtx.waitUntil(samlDrAll(cibaEventPromises));

  // Return token response
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json({
    access_token: accessToken,
    token_type: dpopJkt ? 'DPoP' : 'Bearer',
    expires_in: expiresIn,
    id_token: idToken,
    ...(refreshToken
      ? {
          refresh_token: refreshToken,
          ...buildRefreshTokenExpiryMetadata(nowEpoch, refreshExpiresIn),
        }
      : {}),
    scope: metadata.scope,
  });
}

/**
 * Record token family in the relational index for user-wide revocation support (V3 Sharding)
 *
 * This waitUntil-backed operation records the token family in the
 * user_token_families table. This enables efficient user-wide token revocation
 * by allowing the admin API to query all token families for a user.
 *
 * Failure does not affect
 * token issuance, but may impact user-wide revocation functionality.
 */
/**
 * Whether the relational family index is written: not with a refresh port, which holds each user's
 * families itself (user-wide revocation reads them there).
 */
function familyIndexedInCore(env: Pick<Env, 'AUTH_RUNTIME_PORTS'>): boolean {
  return !env.AUTH_RUNTIME_PORTS?.refreshTokens;
}

async function recordTokenFamilyIndex(
  env: Pick<Env, 'AUTH_RUNTIME_PORTS'>,
  db: DatabaseSource | null | undefined,
  tenantId: string,
  jti: string,
  userId: string,
  clientId: string,
  generation: number,
  ttlSeconds: number
): Promise<void> {
  if (!db || !familyIndexedInCore(env)) {
    return;
  }

  try {
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;

    await recordRefreshTokenFamilyIndex(db, {
      jti,
      tenantId,
      userId,
      clientId,
      generation,
      expiresAt,
    });
  } catch (error) {
    // Log but don't fail - this is a non-critical operation
    moduleLogger.error('Failed to record token family in index', {}, error as Error);
  }
}

/** Keep a family's index expiry in step with a rotation; like the record, failure is logged only. */
async function updateTokenFamilyIndexExpiry(
  env: Pick<Env, 'AUTH_RUNTIME_PORTS'>,
  db: DatabaseSource | null | undefined,
  input: Parameters<typeof updateRefreshTokenFamilyIndexExpiry>[1]
): Promise<void> {
  if (!db || !familyIndexedInCore(env)) return;
  try {
    await updateRefreshTokenFamilyIndexExpiry(db, input);
  } catch (error) {
    moduleLogger.error('Failed to update token family expiry in index', {}, error as Error);
  }
}

/** The refresh family store's refusal of a lifetime it cannot keep (over its 400-day ceiling). */
const REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE = 'refresh_family_lifetime_out_of_range';

// =============================================================================
// RFC 8693: OAuth 2.0 Token Exchange
// =============================================================================

/** Resource and audience parameters accepted per request, unless set (DoS prevention). */
const DEFAULT_TOKEN_EXCHANGE_PARAM_LIMIT = 10;

/** A comma-separated setting as a list. */
function settingList(value: unknown): string[] {
  return typeof value === 'string'
    ? value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
}

/** A list setting's strings (an issuer is matched exactly, so a list keeps commas intact). */
function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** A parameter limit runtime takes (a whole number within 1..100), else the default. */
function paramLimit(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100
    ? value
    : DEFAULT_TOKEN_EXCHANGE_PARAM_LIMIT;
}

/**
 * Handle Token Exchange Grant (RFC 8693)
 * https://datatracker.ietf.org/doc/html/rfc8693
 *
 * Token Exchange enables:
 * - Cross-domain SSO (WebKit ITP / Firefox ETP bypass)
 * - Service-to-service delegation
 * - Token scope downgrade
 * - Audience restriction
 */
async function handleTokenExchangeGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>,
  rawBody: Record<string, string | File | (string | File)[]>
): Promise<Response> {
  const log = getLogger(c).module('TOKEN');
  // Token Exchange and ID-JAG settings, as the Settings API resolves them for the tenant (its
  // values, else the platform's, else the older system settings, else env, else the defaults).
  // Read fail-closed: settings that cannot be read must not fall back to values that enable the
  // grant.
  const settingsTenantId = getTenantIdFromContext(c);
  let tokens: Record<string, unknown>;
  let limits: Record<string, unknown>;
  let flags: Record<string, unknown>;
  try {
    [tokens, limits, flags] = await Promise.all([
      resolveEffectiveSettings(c.env, 'tokens', {
        tenantId: settingsTenantId,
      }),
      resolveEffectiveSettings(c.env, 'limits', {
        tenantId: settingsTenantId,
      }),
      resolveEffectiveSettings(c.env, 'feature-flags', {
        tenantId: settingsTenantId,
      }),
    ]);
  } catch (error) {
    log.error('Token exchange settings could not be read', {}, error as Error);
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Token Exchange settings are unavailable; try again later',
      },
      503
    );
  }
  const tokenExchangeEnabled = tokens['tokens.exchange_enabled'] === true;
  const allowedSubjectTokenTypes = settingList(
    tokens['tokens.exchange_allowed_subject_token_types']
  );
  const maxResourceParams = paramLimit(limits['limits.token_exchange_max_resource_params']);
  const maxAudienceParams = paramLimit(limits['limits.token_exchange_max_audience_params']);
  // ID-JAG (Identity Assertion Authorization Grant)
  // draft-ietf-oauth-identity-assertion-authz-grant
  const idJagConfig: IdJagConfig = {
    enabled: flags['feature.enable_id_jag'] === true,
    allowedIssuers: stringArray(tokens['tokens.id_jag_allowed_issuers']),
    maxTokenLifetime:
      typeof tokens['tokens.id_jag_max_token_lifetime'] === 'number'
        ? tokens['tokens.id_jag_max_token_lifetime']
        : DEFAULT_ID_JAG_CONFIG.maxTokenLifetime,
    includeTenantClaim:
      typeof tokens['tokens.id_jag_include_tenant_claim'] === 'boolean'
        ? tokens['tokens.id_jag_include_tenant_claim']
        : DEFAULT_ID_JAG_CONFIG.includeTenantClaim,
    requireConfidentialClient:
      typeof tokens['tokens.id_jag_require_confidential_client'] === 'boolean'
        ? tokens['tokens.id_jag_require_confidential_client']
        : DEFAULT_ID_JAG_CONFIG.requireConfidentialClient,
  };

  if (!tokenExchangeEnabled) {
    return c.json(
      {
        error: 'unsupported_grant_type',
        error_description: 'Token Exchange is not enabled',
      },
      400
    );
  }

  // Extract parameters
  const subject_token = formData.subject_token;
  const subject_token_type = formData.subject_token_type as
    | TokenTypeURN
    | 'urn:ietf:params:oauth:token-type:jwt'
    | typeof ELEVATION_GRANT_SUBJECT_TOKEN_TYPE
    | undefined;
  const actor_token = formData.actor_token;
  const actor_token_type = formData.actor_token_type as TokenTypeURN | undefined;
  const requestedScope = formData.scope;
  const requested_token_type = formData.requested_token_type as TokenTypeURN | undefined;
  const isNativeSSORequest =
    subject_token_type === 'urn:ietf:params:oauth:token-type:id_token' &&
    (actor_token_type as string) === DEVICE_SECRET_TOKEN_TYPE;
  const nativeSSOChannel = formData.channel;

  // RFC 8693 §2.1: Multiple resource/audience parameters are allowed
  // Helper to extract string array from raw body (handles single value or array)
  const extractStringArray = (key: string): string[] => {
    const value = rawBody[key];
    if (!value) return [];
    if (Array.isArray(value)) {
      return value.filter((v): v is string => typeof v === 'string');
    }
    return typeof value === 'string' ? [value] : [];
  };

  const resources = extractStringArray('resource');
  const audiences = extractStringArray('audience');

  // DoS prevention: Limit the number of resource/audience parameters (configurable via Admin API)
  // RFC 8693 doesn't specify a limit, but unrestricted arrays could create oversized JWTs
  if (resources.length > maxResourceParams) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Too many resource parameters (max: ${maxResourceParams})`,
      },
      400
    );
  }

  if (audiences.length > maxAudienceParams) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Too many audience parameters (max: ${maxAudienceParams})`,
      },
      400
    );
  }

  // 1. Validate required parameters
  if (!subject_token) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'subject_token is required',
      },
      400
    );
  }

  if (!subject_token_type) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'subject_token_type is required',
      },
      400
    );
  }

  if (isNativeSSORequest && !actor_token) {
    return nativeSSOError(
      c,
      'invalid_request',
      'actor_token is required for Native SSO token exchange',
      'device_secret_missing',
      400,
      'reauthenticate',
      {
        audit: {
          logger: log,
          clientId: formData.client_id,
          subjectTokenType: subject_token_type,
          actorTokenType: actor_token_type as string | undefined,
          requestedAudiences: audiences,
          requestedResources: resources,
        },
      }
    );
  }

  // Validate subject_token_type against allowed types
  // Map short names to full URNs for comparison
  const tokenTypeMap: Record<string, string> = {
    access_token: 'urn:ietf:params:oauth:token-type:access_token',
    jwt: 'urn:ietf:params:oauth:token-type:jwt',
    id_token: 'urn:ietf:params:oauth:token-type:id_token',
    refresh_token: 'urn:ietf:params:oauth:token-type:refresh_token',
    elevation_grant: ELEVATION_GRANT_SUBJECT_TOKEN_TYPE,
  };

  // Build allowed URNs from settings
  const allowedURNs = allowedSubjectTokenTypes
    .map((t) => tokenTypeMap[t] || t)
    .filter((t) => t !== undefined);
  if (!allowedURNs.includes(ELEVATION_GRANT_SUBJECT_TOKEN_TYPE)) {
    allowedURNs.push(ELEVATION_GRANT_SUBJECT_TOKEN_TYPE);
  }

  // Check if subject_token_type is allowed
  if (!allowedURNs.includes(subject_token_type)) {
    const allowedTypes = allowedSubjectTokenTypes.join(', ');
    return c.json(
      {
        error: 'invalid_request',
        error_description: `subject_token_type '${subject_token_type}' is not allowed. Allowed types: ${allowedTypes}`,
      },
      400
    );
  }

  // Additional security check: refresh_token is never allowed (even if misconfigured)
  if (subject_token_type === 'urn:ietf:params:oauth:token-type:refresh_token') {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'refresh_token cannot be used as subject_token for security reasons',
      },
      400
    );
  }

  // 2. Client Authentication (supports 4 methods)
  let client_id = formData.client_id;
  let client_secret = formData.client_secret;

  // Check for JWT-based client authentication
  const client_assertion = formData.client_assertion;
  const client_assertion_type = formData.client_assertion_type;

  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    try {
      const assertionPayload = parseToken(client_assertion);
      if (!client_id && assertionPayload.sub) {
        client_id = assertionPayload.sub;
      }
    } catch {
      return oauthError(c, 'invalid_client', 'Invalid client_assertion format', 401);
    }
  }

  // Check HTTP Basic authentication
  // RFC 7617: client_id and client_secret are URL-encoded before Base64 encoding
  const authHeader = c.req.header('Authorization');
  const basicAuth = parseBasicAuth(authHeader);
  if (basicAuth.success) {
    if (!client_id) client_id = basicAuth.credentials.username;
    if (!client_secret) client_secret = basicAuth.credentials.password;
  } else if (basicAuth.error === 'malformed_credentials' || basicAuth.error === 'decode_error') {
    // Basic auth was attempted but malformed
    return oauthError(c, 'invalid_client', 'Invalid Authorization header format', 401);
  }

  // Extract client_id from OAuth-Client-Attestation header (draft-ietf-oauth-attestation-based-client-auth)
  // when client_id is omitted from the form body. Full signature, x5c, allowlist, and PoP
  // verification happens in authenticateTokenWallet() below.
  if (!client_id) {
    const clientAttestationHeader = c.req.header('OAuth-Client-Attestation');
    if (clientAttestationHeader) {
      try {
        const attestationPayload = parseToken(clientAttestationHeader);
        if (typeof attestationPayload.sub === 'string' && attestationPayload.sub.length > 0) {
          client_id = attestationPayload.sub;
        }
      } catch {
        return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
      }
    }
  }

  // Validate client_id
  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    return oauthError(c, 'invalid_client', clientIdValidation.error as string, 401);
  }

  // Fetch client metadata - request-level cached
  const clientMetadata = await getClientCached(c, c.env, client_id);
  if (!clientMetadata) {
    // Security: Generic message to prevent client_id enumeration
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  // Cast to ClientMetadata for type safety
  const typedClient = clientMetadata;
  const dpopProof = extractDPoPProof(c.req.raw.headers);
  const assurance = await tokenAssurance(c, getTenantIdFromContext(c), {
    hasDpopProof: Boolean(dpopProof),
    fromPushedSignedRequest: false,
  });
  if ('error' in assurance) return assurance.error;
  if ((await isDPoPRequiredForTokenRequest(c, typedClient)) && !dpopProof) {
    return oauthError(c, 'invalid_request', 'DPoP proof is required for this request', 400);
  }

  // Profile-based grant_type validation (Human Auth / AI Ephemeral Auth two-layer model)
  // RFC 6749 §5.2: unauthorized_client - client not allowed to use this grant type
  const tenantId = (clientMetadata.tenant_id as string) || getTenantIdFromContext(c);
  const tenantProfile = await loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId);
  if (!tenantProfile.allows_token_exchange) {
    return oauthError(
      c,
      'unauthorized_client',
      'token_exchange grant is not allowed for this tenant profile',
      403
    );
  }

  const isNativeSSOPublicClientAuthException =
    isNativeSSORequest &&
    !typedClient.client_secret_hash &&
    typedClient.token_endpoint_auth_method === 'none';

  // 3. Authenticate client
  const clientAuthenticationPolicy = await resolveTokenClientAuthenticationPolicy(
    c,
    typedClient,
    client_assertion,
    client_assertion_type,
    {
      basic: basicAuth.success,
      clientSecretPost: typeof formData.client_secret === 'string',
    }
  );
  if (!clientAuthenticationPolicy.ok) {
    return clientAuthenticationPolicy.response;
  }
  if (isNativeSSOPublicClientAuthException) {
    if (nativeSSOChannel !== 'native') {
      return oauthError(
        c,
        'invalid_request',
        'Native SSO public client token exchange requires channel=native',
        400
      );
    }

    if (typedClient.application_type !== 'native') {
      return oauthError(
        c,
        'unauthorized_client',
        'Client is not eligible for Native SSO public client token exchange',
        403
      );
    }

    if (!dpopProof) {
      return nativeSSOError(
        c,
        'invalid_request',
        'DPoP proof is required for Native SSO token exchange',
        'dpop_proof_missing',
        400,
        'reauthenticate',
        {
          audit: {
            logger: log,
            clientId: client_id,
            subjectTokenType: subject_token_type,
            actorTokenType: actor_token_type as string | undefined,
            requestedAudiences: audiences,
            requestedResources: resources,
          },
        }
      );
    }
  } else if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    const assertionValidation = await validateClientAssertion(
      client_assertion,
      `${getRequestIssuer(c)}/token`,
      typedClient,
      {
        ...clientAuthenticationPolicy.assertionOptions,
        replayProtection: { env: c.env, tenantId: getTenantIdFromContext(c) },
      }
    );
    if (!assertionValidation.valid) {
      // Security: Log detailed error but return generic message to prevent information leakage
      log.error('Client assertion validation failed', {
        errorDescription: assertionValidation.error_description,
      });
      return oauthError(c, 'invalid_client', 'Client assertion validation failed', 401);
    }
  } else if (typedClient.client_secret_hash) {
    // client_secret_basic or client_secret_post
    // Security: Verify client secret against stored SHA-256 hash
    if (
      !client_secret ||
      !(await verifyClientSecretHash(client_secret, typedClient.client_secret_hash))
    ) {
      return oauthError(c, 'invalid_client', 'Invalid client credentials', 401);
    }
  } else {
    // Public clients (no client_secret_hash, no client_assertion) are NOT allowed to use Token Exchange
    // RFC 8693 allows optional client auth, but for enterprise security, we require authentication.
    // This prevents unauthorized token exchange by public clients.
    return oauthError(
      c,
      'invalid_client',
      'Client authentication is required for Token Exchange',
      401
    );
  }

  // 4. Check if client is allowed to use Token Exchange
  if (!typedClient.token_exchange_allowed) {
    return oauthError(c, 'unauthorized_client', 'Client is not authorized for Token Exchange', 403);
  }

  let exchangeMTLSThumbprint: string | undefined;
  if (typedClient.tls_client_certificate_bound_access_tokens === true) {
    const certificateBinding = await validateClientCertificateBinding(c.req.raw, typedClient);
    if (!certificateBinding.valid || !certificateBinding.thumbprint) {
      return oauthError(c, 'invalid_client', 'Client certificate authentication failed', 401);
    }
    exchangeMTLSThumbprint = certificateBinding.thumbprint;
  }

  let dpopJkt: string | undefined;
  if (dpopProof && !isNativeSSORequest) {
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      c.req.method,
      c.req.url,
      undefined,
      c.env,
      client_id,
      tenantId
    );
    if (!dpopValidation.valid) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP validation failed',
        clientMetadata: typedClient,
        resources,
      });
    }
    dpopJkt = dpopValidation.jkt;
  }
  const presentedCertificateThumbprint =
    exchangeMTLSThumbprint ?? (await getPresentedClientCertificateThumbprint(c.req.raw));

  // Check delegation_mode. The tenant's ceiling comes first: an app's delegation_mode cannot
  // grant what the tenant has not allowed. (Native SSO swaps an ID token and a device secret,
  // issues no act claim and is not delegation or impersonation, so the ceilings do not apply.)
  const delegationMode = typedClient.delegation_mode || 'delegation';
  if (!isNativeSSORequest) {
    const ceilingRefusal = tokenExchangeCeilingRefusal(delegationMode, tokens);
    if (ceilingRefusal) {
      return oauthError(c, 'unauthorized_client', ceilingRefusal.message, 403);
    }
  }
  if (delegationMode === 'none') {
    return oauthError(c, 'unauthorized_client', 'Token Exchange is disabled for this client', 403);
  }

  // ===== OIDC Native SSO 1.0 (draft-07) Token Exchange Extension =====
  // Detect Native SSO pattern: id_token + device-secret
  // Note: actor_token_type is compared as string because DEVICE_SECRET_TOKEN_TYPE
  // is a custom URN not included in the standard TokenTypeURN union
  const isElevationGrantSubjectTokenRequest =
    subject_token_type === ELEVATION_GRANT_SUBJECT_TOKEN_TYPE;

  if (isNativeSSORequest) {
    return handleNativeSSOTokenExchange(
      c,
      subject_token,
      actor_token, // device_secret
      client_id,
      typedClient,
      requestedScope,
      resources,
      audiences
    );
  }

  // 5. Validate requested_token_type (RFC 8693 §2.2.1)
  // Supported token types: access_token (always), id-jag (when enabled)
  const isIdJagTokenRequest = isIdJagRequest(requested_token_type);

  if (requested_token_type) {
    const isValidAccessToken =
      requested_token_type === 'urn:ietf:params:oauth:token-type:access_token';

    // ID-JAG token type is only valid when ID-JAG is enabled
    if (isIdJagTokenRequest && !idJagConfig.enabled) {
      return oauthError(
        c,
        'invalid_request',
        'ID-JAG token type is not enabled. Enable it via Admin API.',
        400
      );
    }

    // Only access_token and id-jag (when enabled) are supported
    if (!isValidAccessToken && !isIdJagTokenRequest) {
      return oauthError(
        c,
        'invalid_request',
        'Only access_token and id-jag (when enabled) are supported as requested_token_type',
        400
      );
    }
  }

  // ID-JAG specific validations (draft-ietf-oauth-identity-assertion-authz-grant)
  if (isIdJagTokenRequest) {
    // The assertion's sub is chosen for the resource authorization server it is for, not for the
    // requesting app: a pairwise app's sub cannot be made from an external subject, so the input
    // cannot be bound to an Authrim account for it and is refused (deriving the target's sub is
    // for a later change).
    if (typedClient.subject_type === 'pairwise') {
      return oauthError(
        c,
        'invalid_request',
        'ID-JAG is not available to a client that uses pairwise subject identifiers',
        400
      );
    }
    // §3.1: subject_token_type MUST be id_token, jwt, or saml2
    if (!isValidIdJagSubjectTokenType(subject_token_type)) {
      return oauthError(
        c,
        'invalid_request',
        `ID-JAG requires subject_token_type to be id_token, jwt, or saml2. Got: ${subject_token_type}`,
        400
      );
    }

    // §3.2: SHOULD only be supported for confidential clients
    if (
      idJagConfig.requireConfidentialClient &&
      typedClient.token_endpoint_auth_method === 'none'
    ) {
      return oauthError(
        c,
        'invalid_client',
        'ID-JAG tokens can only be issued to confidential clients',
        400
      );
    }
  }

  // 6. Parse and validate subject_token
  let subjectTokenPayload: Record<string, unknown>;
  let subjectTokenHeader;
  try {
    subjectTokenPayload = parseToken(subject_token);
    subjectTokenHeader = parseTokenHeader(subject_token);
  } catch {
    return oauthError(c, 'invalid_request', 'Invalid subject_token format', 400);
  }

  // Get verification key from header (kid is in JWT header, NOT payload)
  const subjectTokenKid = subjectTokenHeader.kid;
  if (!subjectTokenKid) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Subject token is missing kid in header',
      },
      400
    );
  }

  // Performance optimization: Fetch public key and check revocation in parallel
  // These two DO calls are independent and can be executed concurrently
  const subjectJti = subjectTokenPayload.jti as string | undefined;
  const subjectIssuer = subjectTokenPayload.iss as string | undefined;

  // ID-JAG: subject_token comes from external IdP, verify against allowedIssuers
  let originalIssuer: string | undefined;
  if (isIdJagTokenRequest) {
    // D16: an own token is not an ID-JAG subject (exchange it as a first-party token instead).
    // Refused from the unverified header and payload, before the allowed issuers are consulted.
    if (ownAssertionRule(c, subjectTokenHeader, subjectTokenPayload)) {
      return oauthError(c, 'invalid_grant', OWN_ASSERTION_REFUSED_DESCRIPTION, 400);
    }

    // Validate subject_token issuer against allowed issuers
    if (!subjectIssuer) {
      return oauthError(c, 'invalid_grant', 'Subject token is missing issuer (iss) claim', 400);
    }

    // SECURITY: Require explicit allowedIssuers configuration for ID-JAG
    // Empty allowedIssuers means no external IdPs are trusted (fail-secure)
    if (idJagConfig.allowedIssuers.length === 0) {
      log.warn('ID-JAG: No allowed issuers configured - rejecting request', {
        subjectIssuer,
        action: 'TokenExchange',
      });
      return oauthError(
        c,
        'invalid_grant',
        'ID-JAG is enabled but no allowed issuers are configured. Configure allowedIssuers via Admin API.',
        400
      );
    }

    // Check if issuer is in the allowed list
    if (!idJagConfig.allowedIssuers.includes(subjectIssuer)) {
      log.warn('ID-JAG: Subject token issuer not in allowed list', {
        subjectIssuer,
        allowedIssuers: idJagConfig.allowedIssuers,
        action: 'TokenExchange',
      });
      return oauthError(
        c,
        'invalid_grant',
        `Subject token issuer '${subjectIssuer}' is not in the allowed issuers list`,
        400
      );
    }

    originalIssuer = subjectIssuer;

    const externalAudiences = [client_id, ...(typedClient.allowed_subject_token_clients || [])];
    try {
      subjectTokenPayload = await verifyExternalIdJagSubjectToken({
        token: subject_token,
        issuer: subjectIssuer,
        audiences: [...new Set(externalAudiences)],
      });
      log.info('ID-JAG: Verified external IdP subject token', {
        subjectIssuer,
        subjectTokenKid,
        action: 'TokenExchange',
      });
    } catch (error) {
      log.warn('ID-JAG: External subject token verification failed', {
        subjectIssuer,
        subjectTokenKid,
        reason: error instanceof Error ? error.message : 'unknown_error',
        action: 'TokenExchange',
      });
      return oauthError(c, 'invalid_grant', 'Subject token verification failed', 400);
    }
  }

  // For non-ID-JAG requests or when verifying our own tokens
  const [publicKey, revoked] = await Promise.all([
    // Only fetch our own JWKS for non-ID-JAG requests. A key that cannot be found (or a header
    // naming an algorithm Authrim does not sign this token type with) fails verification below.
    isIdJagTokenRequest
      ? Promise.resolve(null)
      : getIssuedTokenVerificationKey(
          c.env,
          getTenantIdFromContext(c),
          subject_token,
          subjectTokenHeader,
          { idToken: subject_token_type === 'urn:ietf:params:oauth:token-type:id_token' }
        ).then(
          (key) => ({ key }),
          (error: unknown) => ({ error })
        ),
    subjectJti
      ? isTokenRevoked(c.env, subjectJti, getTenantIdFromContext(c))
      : Promise.resolve(false),
  ]);

  // Verify first-party subject_token signature (aud validated separately).
  // ID-JAG external tokens were verified against the issuer's discovered JWKS above.
  if (!isIdJagTokenRequest) {
    try {
      if (!publicKey || 'error' in publicKey) throw publicKey?.error ?? new Error('No key');
      // Verify signature and issuer only; audience is validated in the authorization check below
      await verifyToken(subject_token, publicKey.key.key, getRequestIssuer(c), {
        skipAudienceCheck: true, // We validate audience ourselves in Token Exchange
        algorithms: [publicKey.key.algorithm],
      });
    } catch (error) {
      log.error('Subject token verification failed', {}, error as Error);
      return c.json(
        {
          error: 'invalid_grant',
          error_description: 'Subject token verification failed',
        },
        400
      );
    }
  }

  // Check subject_token expiration
  const now = Math.floor(Date.now() / 1000);
  const subjectExp = subjectTokenPayload.exp as number | undefined;
  if (subjectExp && subjectExp < now) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Subject token has expired',
      },
      400
    );
  }

  // Check if subject_token is revoked (result already fetched in parallel above)
  if (revoked) {
    return c.json(
      {
        error: 'invalid_grant',
        error_description: 'Subject token has been revoked',
      },
      400
    );
  }

  if (
    !tokenExchangeSenderBindingMatches(subjectTokenPayload, dpopJkt, presentedCertificateThumbprint)
  ) {
    return oauthError(c, 'invalid_grant', 'Subject token sender binding does not match', 400);
  }
  let inheritedMTLSThumbprint = getMTLSCertificateThumbprintFromCnfClaim(subjectTokenPayload);

  // The declared type must match the signed token purpose. Legacy access tokens without an
  // explicit purpose are accepted only when they carry an access scope and no ID-token markers.
  const legacyAccessToken =
    subjectTokenPayload.token_use === undefined &&
    typeof subjectTokenPayload.scope === 'string' &&
    subjectTokenPayload.scope.length > 0 &&
    subjectTokenPayload.nonce === undefined &&
    subjectTokenPayload.at_hash === undefined &&
    !(typeof subjectTokenPayload.jti === 'string' && subjectTokenPayload.jti.startsWith('rt_')) &&
    subjectTokenPayload.authrim_subject_principal !== 'id_token';
  if (
    !isIdJagTokenRequest &&
    subjectTokenPayload.token_use !== ELEVATION_GRANT_SUBJECT_TOKEN_USE &&
    (((subject_token_type === 'urn:ietf:params:oauth:token-type:access_token' ||
      subject_token_type === 'urn:ietf:params:oauth:token-type:jwt') &&
      subjectTokenPayload.token_use !== 'access' &&
      !legacyAccessToken) ||
      subjectTokenPayload.token_use === 'refresh' ||
      typeof subjectTokenPayload.rtv === 'number')
  ) {
    return oauthError(c, 'invalid_grant', 'Subject token type does not match token purpose', 400);
  }

  // An elevation grant subject token is exchanged only as one. Declared as another type it would
  // skip the grant checks below and be honoured as the target user's own token.
  if (
    subjectTokenPayload.token_use === ELEVATION_GRANT_SUBJECT_TOKEN_USE &&
    !isElevationGrantSubjectTokenRequest
  ) {
    return oauthError(
      c,
      'invalid_grant',
      'Elevation grant subject tokens must be exchanged as elevation grant tokens',
      400
    );
  }

  let elevationGrantContext: Awaited<ReturnType<typeof resolveElevationGrantSubjectToken>> | null =
    null;
  if (isElevationGrantSubjectTokenRequest) {
    try {
      const adminAdapter = requireDedicatedAdminDatabaseAdapter(
        c.env,
        'token-exchange-elevation-grant'
      );
      elevationGrantContext = await resolveElevationGrantSubjectToken({
        adapter: adminAdapter,
        tenantId,
        requestingClientId: client_id,
        tokenPayload: subjectTokenPayload,
      });
    } catch (error) {
      return oauthError(
        c,
        'invalid_grant',
        error instanceof Error ? error.message : 'Invalid elevation grant subject token',
        400
      );
    }
  }

  // 7. Audience validation (Cross-tenant escalation prevention)
  // This is CRITICAL for security - prevents stealing tokens meant for other clients
  if (!isIdJagTokenRequest && subjectTokenPayload.token_use !== ELEVATION_GRANT_SUBJECT_TOKEN_USE) {
    const recipient = subjectTokenPayload.client_id ?? subjectTokenPayload.azp;
    const recipientClient =
      typeof recipient === 'string'
        ? await getClientCached(c, c.env, recipient, { includeDisabled: true })
        : null;
    // JWT bearer issuers need not have an OAuth client registration.
    if (typeof recipient !== 'string' || recipientClient?.enabled === false)
      return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
  }
  const subjectAud = subjectTokenPayload.aud as string | string[] | undefined;
  const subjectClientId =
    (subjectTokenPayload.client_id as string | undefined) ??
    (subjectTokenPayload.azp as string | undefined);
  const allowedSubjectClients = typedClient.allowed_subject_token_clients || [];
  const subjectAudArray = Array.isArray(subjectAud) ? subjectAud : subjectAud ? [subjectAud] : [];

  // Check 1: Is the requesting client in the subject_token's audience?
  // (client_id must be explicitly in aud, NOT just issuer URL)
  const isClientInAudience = subjectAudArray.includes(client_id);

  // Check 2: Is the subject_token's issuing client in our allowed list?
  const isAllowedSubjectClient =
    allowedSubjectClients.length > 0 &&
    allowedSubjectClients.includes(subjectClientId || '') &&
    subjectAudArray.includes(subjectClientId || '');

  // SECURITY: Reject if neither condition is met
  // - Client must be explicitly authorized via audience or allowed_subject_token_clients
  // - Issuer URL in aud is NOT sufficient (prevents cross-client token theft)
  if (!isClientInAudience && !isAllowedSubjectClient) {
    return c.json(
      {
        error: 'invalid_target',
        error_description: 'Client is not authorized to exchange this token',
      },
      403
    );
  }

  // A subject asserted by an external issuer (an ID-JAG subject token, or an Authrim token issued
  // for one) need not be one of the tenant's accounts; the exchanged token carries the issuer on.
  const subjectExternalIssuer = isIdJagTokenRequest
    ? originalIssuer
    : externalSubjectIssuer(subjectTokenPayload);
  // An Authrim-signed user token (access or ID token) ends with a withdrawal of the consent it was
  // granted under, as the grants that issue it do: it recorded an earlier generation, or, one
  // recorded before generations, was issued at or before the withdrawal. The exchanged token
  // records the same consent (its client and generation), so the withdrawal ends it too. An
  // external IdP's ID-JAG token and an approval's elevation grant carry no consent.
  let subjectGrantClaims: Record<string, unknown> = {};
  // The tenant account a user subject token names (null: it names none, such as an external
  // issuer's subject or a client or admin principal), for the identity assurance check below.
  let subjectAccountUserId: string | null = null;
  // A client or admin principal's subject token (as its issuance path signed): the exchanged token
  // keeps its sub under another client_id, so it records which principal the sub names.
  const subjectPrincipalKind = isIdJagTokenRequest
    ? null
    : nonAccountPrincipalKind(subjectTokenPayload);
  const subjectUserId =
    typeof subjectTokenPayload.sub === 'string' ? subjectTokenPayload.sub : undefined;
  const subjectConsent = accessTokenConsentGrant(subjectTokenPayload);
  // A user subject token whose sub is not shown to be the user's id (an ID token issued with a
  // mapped sub and no sealed account reference, or before ID tokens said which they carry) names
  // no account: its sub may equal another user's id, and the exchanged token would act as them.
  // Nor does a sealed reference with no consent client to open it for.
  const subjectNamesAccount =
    !isIdJagTokenRequest &&
    !elevationGrantContext &&
    subjectUserId !== undefined &&
    // A user's grant (a consent generation or sealed account reference) names an account whatever
    // its public sub looks like; otherwise a client or admin principal sub names none.
    tokenNamesAccountSubject(subjectTokenPayload);
  const subjectAccountSource = tokenSubjectAccountSource(subjectTokenPayload);
  if (
    subjectNamesAccount &&
    (subjectAccountSource === 'unproven' ||
      (subjectAccountSource === 'reference' && !subjectConsent.clientId))
  ) {
    log.warn('Token exchange subject token does not show which account it names', {
      action: 'TokenExchange',
    });
    return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
  }
  if (subjectNamesAccount && subjectConsent.clientId) {
    // The account: the sealed reference when the sub is a pairwise or persistent identifier for
    // it, else the sub.
    const subjectReference = subjectTokenPayload[SUBJECT_REFERENCE_CLAIM];
    const presentedAccount = await resolvePresentedTokenAccount(
      c.env,
      tenantId,
      subjectTokenPayload
    );
    if (!presentedAccount.ok) {
      if (presentedAccount.reason === 'unavailable') {
        log.error('Failed to open the subject token account reference', {});
        return oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503);
      }
      return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
    }
    const accountUserId = presentedAccount.userId;
    // The sub an app is given is its own (pairwise, or what its identity mapping issues), so a user
    // token is exchanged only by the app it was issued to: another app would be handed this
    // app's identifier for the user, or the user's id for a pairwise one. An app that is
    // given a pairwise sub never accepts a user token without the reference its tokens carry.
    if (
      !subjectExternalIssuer &&
      (await userTokenRefusedForRequester(c, {
        requester: typedClient,
        requesterId: client_id,
        issuerClientId: subjectConsent.clientId,
        hasReference: typeof subjectReference === 'string',
        accountUserId,
      }))
    ) {
      log.warn('Token exchange of a user token across apps is refused', {
        action: 'TokenExchange',
      });
      return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
    }
    const subjectSource = await resolveExchangeSourceAccount(c, tenantId, {
      userId: accountUserId,
      external: Boolean(subjectExternalIssuer),
      hasReference: typeof subjectReference === 'string',
      role: 'subject',
      payload: subjectTokenPayload,
    });
    if (subjectSource.kind === 'refused') {
      return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
    }
    if (subjectSource.kind === 'unavailable') {
      return oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503);
    }
    const subjectHasAccount = subjectSource.kind === 'account';
    if (subjectHasAccount) {
      subjectAccountUserId = accountUserId;
      let subjectConsentState: OAuthClientConsentRevocationState;
      try {
        subjectConsentState = await readConsentWithdrawal(
          createAccountAuthContextFromHono(c, tenantId).coreAdapter,
          { tenantId, userId: accountUserId, clientId: subjectConsent.clientId }
        );
      } catch (error) {
        log.error('Failed to read the consent withdrawal for token exchange', {}, error as Error);
        return oauthError(c, 'temporarily_unavailable', 'Consent state is unavailable', 503);
      }
      if (isAccessTokenConsentWithdrawn(subjectConsentState, subjectTokenPayload)) {
        return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
      }
      subjectGrantClaims = {
        ...accessTokenConsentClaims({
          generation: subjectConsent.generation ?? subjectConsentState.generation,
          consentClientId: subjectConsent.clientId,
          tokenClientId: client_id,
        }),
        // The subject token's information release approval goes on only to the app it was
        // approved for; another app is given no information about the person this way.
        [RELEASE_APPROVAL_CLAIM]:
          subjectConsent.clientId === client_id
            ? (readReleaseApproval(subjectTokenPayload[RELEASE_APPROVAL_CLAIM]) ?? [])
            : [],
        // Bound to the consented client, which the exchanged token records.
        ...(typeof subjectReference === 'string' && {
          [SUBJECT_REFERENCE_CLAIM]: subjectReference,
        }),
      };
    }
  }

  // A0 (§4.5): the bound the exchanged token carries. A first-party source naming an account is
  // admitted against it with its own bound (marked) or its conservative iat bound (unmarked,
  // clamped), and rechecked before the response; a refused source mints nothing. An ID-JAG subject
  // is external (own ones were refused above): Tier 2. A subject that names no account: none.
  let subjectBound: MintBoundDecision;
  const exchangeRechecks: { userId: string; bound: GrantBoundInput; description: string }[] = [];
  const elevationUserTarget =
    elevationGrantContext?.request.target_subject_type === 'user'
      ? elevationGrantContext.request.target_subject_id
      : null;
  const admittedSubjectAccount =
    subjectAccountUserId ??
    elevationUserTarget ??
    (subjectNamesAccount &&
    !subjectExternalIssuer &&
    subjectAccountSource === 'sub' &&
    subjectUserId !== undefined
      ? subjectUserId
      : null);
  const subjectBoundPlan = () =>
    sourceTokenBoundPlan(subjectTokenHeader, subjectTokenPayload, {
      idToken:
        subject_token_type === 'urn:ietf:params:oauth:token-type:id_token' ||
        subjectTokenPayload.token_use === 'id',
    });
  if (isIdJagTokenRequest) {
    subjectBound =
      subjectUserId !== undefined
        ? await tier2BoundMs(c.env, { tenantId, userId: subjectUserId })
        : { kind: 'unmarked' };
  } else {
    // An Authrim token for an externally asserted subject not resolved to an account here is not
    // admitted (a never-account subject has no epoch); see admitExchangeSource.
    const source: ExchangeSource =
      admittedSubjectAccount !== null
        ? { kind: 'account', userId: admittedSubjectAccount }
        : subjectExternalIssuer && subjectUserId !== undefined
          ? { kind: 'external_never_account', userId: subjectUserId }
          : { kind: 'none' };
    const admission = await admitExchangeSource(c.env, tenantId, source, subjectBoundPlan);
    if (admission.outcome === 'unavailable') {
      return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
    }
    if (admission.outcome === 'deny') {
      log.warn('Token exchange subject refused at admission', {
        code: admission.reason === 'grant_bound_malformed' ? admission.reason : 'grant_revoked',
        reason: admission.reason,
        action: 'TokenExchange',
      });
      return oauthError(c, 'invalid_grant', 'Subject token is invalid or revoked', 400);
    }
    subjectBound = admission.decision;
    if (admission.recheck !== null && source.kind === 'account') {
      exchangeRechecks.push({
        userId: source.userId,
        bound: admission.recheck,
        description: 'Subject token is invalid or revoked',
      });
    }
  }

  // 7. Scope handling (RFC 8693 §2.1)
  // Options: inherit from subject_token, explicitly request subset, or let client.allowed_scopes limit
  const subjectScope = subjectTokenPayload.scope as string | undefined;
  const subjectScopes = subjectScope ? subjectScope.split(' ').filter(Boolean) : [];

  // Track scope source for audit logging
  const scopeSource: 'explicit' | 'inherited' = requestedScope ? 'explicit' : 'inherited';
  const requestedScopes = requestedScope
    ? requestedScope.split(' ').filter(Boolean)
    : subjectScopes.length > 0
      ? subjectScopes
      : ['openid'];
  const hasExplicitScopePolicy =
    Boolean(typedClient.requestable_scopes?.length) ||
    Boolean(typedClient.allowed_scopes?.length) ||
    Boolean(typedClient.scope);
  const allowedScopes = hasExplicitScopePolicy ? getClientAllowedScopes(typedClient) : [];

  // Intersection: requested ∩ subject ∩ client.allowed_scopes
  // This ensures scope can only be downgraded, never escalated
  let grantedScopes = requestedScopes;
  if (subjectScopes.length > 0) {
    grantedScopes = grantedScopes.filter((s) => subjectScopes.includes(s));
  }
  if (allowedScopes.length > 0) {
    grantedScopes = grantedScopes.filter((s) => allowedScopes.includes(s));
  }

  // An absent subject scope can be constrained by explicit client policy, but when both policy
  // bounds are absent there is no authority from which to grant caller-controlled scopes.
  if (
    (subjectScopes.length === 0 &&
      (subject_token_type === 'urn:ietf:params:oauth:token-type:id_token' ||
        (allowedScopes.length === 0 && !isElevationGrantSubjectTokenRequest))) ||
    grantedScopes.length === 0
  ) {
    return c.json(
      {
        error: 'invalid_scope',
        error_description: 'Requested scope is not permitted for this token exchange',
      },
      400
    );
  }

  const grantedScope = grantedScopes.join(' ');
  if (includesWalletOnlyScope(grantedScopes)) {
    return c.json({ error: 'invalid_scope', error_description: WALLET_ONLY_SCOPE_REFUSAL }, 400);
  }

  // Identity assurance: exchanging a user's token is issuing tokens for that user, so the user
  // must meet the requesting client's minimum IAL and the scope map for the scopes the new token
  // carries, as of now. A subject an external issuer vouches for has no account here, so no
  // evidence: IAL1. A subject that names no person (a client or admin principal, an approval's
  // elevation grant) is not held to a person's IAL.
  const exchangeIalSubject: string | null | undefined =
    subjectAccountUserId !== null ? subjectAccountUserId : subjectExternalIssuer ? null : undefined;
  if (exchangeIalSubject !== undefined) {
    const exchangeIalError = await enforceTokenIdentityAssurance(c, {
      tenantId,
      userId: exchangeIalSubject,
      scope: grantedScope,
      clientMetadata: typedClient,
      assuranceSettings: assurance.settings,
      clientId: client_id,
      refusal: { error: 'invalid_grant', status: 400 },
      onUnavailable: 'retry',
    });
    if (exchangeIalError) return exchangeIalError;
  }

  // Detect scope changes for security audit
  const scopeDowngraded = subjectScopes.length > 0 && grantedScopes.length < subjectScopes.length;
  const removedScopes = subjectScopes.filter((s) => !grantedScopes.includes(s));

  // 8. Resource/Audience validation (RFC 8693 §2.1)
  // RFC 8693 allows multiple resource and audience parameters
  // aud claim will be an array combining both
  let targetAudiences: string[] = [];
  let audienceSource:
    | 'audience_param'
    | 'resource_param'
    | 'both'
    | 'default'
    | 'client_default_resource'
    | 'client_default_audience';

  // RFC 8693 §2.1: Each resource MUST be an absolute URI without fragment
  for (const res of resources) {
    try {
      const resourceUrl = new URL(res);
      // Validate: must be absolute URI with http/https scheme
      if (!['http:', 'https:'].includes(resourceUrl.protocol)) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: `resource '${res}' must be an absolute URI with http or https scheme`,
          },
          400
        );
      }
      // RFC 8693: MUST NOT include a fragment component
      if (resourceUrl.hash) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: `resource '${res}' must not include a fragment component`,
          },
          400
        );
      }
    } catch {
      return c.json(
        {
          error: 'invalid_request',
          error_description: `resource '${res}' must be a valid absolute URI`,
        },
        400
      );
    }
  }

  // Build target audiences array (audiences first, then resources)
  // This follows RFC 8693's logical vs location-based identifier hierarchy
  if (audiences.length > 0 && resources.length > 0) {
    targetAudiences = [...audiences, ...resources];
    audienceSource = 'both';
  } else if (audiences.length > 0) {
    targetAudiences = audiences;
    audienceSource = 'audience_param';
  } else if (resources.length > 0) {
    targetAudiences = resources;
    audienceSource = 'resource_param';
  } else {
    const clientDefault = getClientDefaultResource(typedClient);
    if (!clientDefault.value || !clientDefault.source) {
      return c.json(
        {
          error: 'invalid_target',
          error_description: 'No target resource is configured for this access token',
        },
        400
      );
    }
    targetAudiences = [clientDefault.value];
    audienceSource = clientDefault.source;
  }

  // Validate against allowed resources (all targets must be allowed)
  const allowedResources = typedClient.allowed_token_exchange_resources || [];
  if (allowedResources.length > 0) {
    const disallowedTargets = targetAudiences.filter((t) => !allowedResources.includes(t));
    if (disallowedTargets.length > 0) {
      return c.json(
        {
          error: 'invalid_target',
          error_description: `Requested audience/resource not allowed: ${disallowedTargets.join(', ')}`,
        },
        403
      );
    }
  }

  // 9. Actor token validation (for delegation mode)
  let actClaim: ActClaim | undefined;

  if (delegationMode === 'delegation') {
    // SECURITY: If actor_token is provided, actor_token_type MUST also be provided
    // Otherwise, the actor_token is silently ignored and the client becomes the actor
    if (actor_token && !actor_token_type) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'actor_token_type is required when actor_token is provided',
        },
        400
      );
    }

    if (actor_token && actor_token_type) {
      // Validate actor_token_type (only access_token supported)
      if (actor_token_type !== 'urn:ietf:params:oauth:token-type:access_token') {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Only access_token is supported as actor_token_type',
          },
          400
        );
      }

      // Validate actor_token
      let actorTokenPayload: Record<string, unknown>;
      let actorTokenHeader;
      try {
        actorTokenPayload = parseToken(actor_token);
        actorTokenHeader = parseTokenHeader(actor_token);
      } catch {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Invalid actor_token format',
          },
          400
        );
      }

      // Get kid from header (NOT payload)
      const actorTokenKid = actorTokenHeader.kid;
      if (!actorTokenKid) {
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'Actor token is missing kid in header',
          },
          400
        );
      }

      try {
        const actorPublicKey = await getVerificationKeyFromJWKS(
          c.env,
          getTenantIdFromContext(c),
          actorTokenKid
        );
        // Verify signature and issuer only; audience is validated below
        await verifyToken(actor_token, actorPublicKey, getRequestIssuer(c), {
          skipAudienceCheck: true, // We validate audience ourselves after this
        });
      } catch (error) {
        log.error('Actor token signature verification failed', {}, error as Error);
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'Actor token verification failed',
          },
          400
        );
      }

      // Check actor_token expiration
      if (
        !tokenExchangeSenderBindingMatches(
          actorTokenPayload,
          dpopJkt,
          presentedCertificateThumbprint
        )
      ) {
        return oauthError(c, 'invalid_grant', 'Actor token sender binding does not match', 400);
      }
      if (actorTokenPayload.iss === getRequestIssuer(c)) {
        const recipient = actorTokenPayload.client_id ?? actorTokenPayload.azp;
        const recipientClient =
          typeof recipient === 'string'
            ? await getClientCached(c, c.env, recipient, { includeDisabled: true })
            : null;
        if (typeof recipient !== 'string' || recipientClient?.enabled === false)
          return oauthError(c, 'invalid_grant', 'Actor token is invalid or revoked', 400);
      }
      inheritedMTLSThumbprint ??= getMTLSCertificateThumbprintFromCnfClaim(actorTokenPayload);
      if (actorTokenPayload.token_use !== undefined && actorTokenPayload.token_use !== 'access') {
        return oauthError(c, 'invalid_grant', 'Actor token is not an access token', 400);
      }
      const actorExp = actorTokenPayload.exp as number | undefined;
      if (actorExp && actorExp < now) {
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'Actor token has expired',
          },
          400
        );
      }

      // Check if actor_token is revoked
      const actorJti = actorTokenPayload.jti as string | undefined;
      if (actorJti) {
        const actorRevoked = await isTokenRevoked(c.env, actorJti, getTenantIdFromContext(c));
        if (actorRevoked) {
          return c.json(
            {
              error: 'invalid_grant',
              error_description: 'Actor token has been revoked',
            },
            400
          );
        }
      }

      // Validate actor_token audience (security: prevent use of tokens meant for other resources)
      // Actor token MUST have an aud claim and it should contain the requesting client_id or the issuer URL
      const actorAud = actorTokenPayload.aud as string | string[] | undefined;
      const actorAudArray = Array.isArray(actorAud) ? actorAud : actorAud ? [actorAud] : [];

      // SECURITY: Reject actor tokens without aud claim
      // Tokens without aud could be used by any client, enabling token theft attacks
      if (actorAudArray.length === 0) {
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'Actor token must have an audience claim',
          },
          400
        );
      }

      const isActorAudValid =
        actorAudArray.includes(client_id) || actorAudArray.includes(getRequestIssuer(c));

      if (!isActorAudValid) {
        return c.json(
          {
            error: 'invalid_grant',
            error_description: 'Actor token audience does not match requesting client',
          },
          400
        );
      }

      // An actor token that is a user's token names the user by the sub its own app was given
      // (never the same for another app): it is the requesting app's, with the reference its
      // tokens carry when it is not the user's id. Another app's would put that app's identifier
      // for the user (or the user's id) in act.sub.
      // An actor asserted by an external issuer (an Authrim JWT-bearer or ID-JAG descendant) is
      // resolved by the same rule as a subject: admitted when it names a tenant account.
      const actorExternalIssuer = externalSubjectIssuer(actorTokenPayload);
      if (
        tokenNamesAccountSubject(actorTokenPayload) &&
        nonAccountPrincipalKind(actorTokenPayload) === null
      ) {
        const actorConsent = accessTokenConsentGrant(actorTokenPayload);
        const actorReference = actorTokenPayload[SUBJECT_REFERENCE_CLAIM];
        // The account is needed only for a token without a reference (its sub is the user's id);
        // one with a reference is refused across apps without opening it.
        const actorAccountUserId =
          typeof actorTokenPayload.sub === 'string' ? actorTokenPayload.sub : undefined;
        if (
          !actorConsent.clientId ||
          !actorAccountUserId ||
          (!actorExternalIssuer &&
            (await userTokenRefusedForRequester(c, {
              requester: typedClient,
              requesterId: client_id,
              issuerClientId: actorConsent.clientId,
              hasReference: actorReference !== undefined,
              accountUserId: actorAccountUserId,
            })))
        ) {
          return oauthError(c, 'invalid_grant', 'Actor token is invalid or revoked', 400);
        }
        // A0: an account-bearing actor is admitted against its own account (its own bound, or its
        // conservative iat bound when unmarked) and rechecked before the response.
        let actorUserId = actorAccountUserId;
        if (actorReference !== undefined) {
          const opened = await resolvePresentedTokenAccount(c.env, tenantId, actorTokenPayload);
          if (!opened.ok) {
            return opened.reason === 'unavailable'
              ? oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503)
              : oauthError(c, 'invalid_grant', 'Actor token is invalid or revoked', 400);
          }
          actorUserId = opened.userId;
        }
        const actorSource = await resolveExchangeSourceAccount(c, tenantId, {
          userId: actorUserId,
          external: actorExternalIssuer !== undefined,
          hasReference: actorReference !== undefined,
          role: 'actor',
          payload: actorTokenPayload,
        });
        if (actorSource.kind === 'refused') {
          return oauthError(c, 'invalid_grant', 'Actor token is invalid or revoked', 400);
        }
        if (actorSource.kind === 'unavailable') {
          return oauthError(c, 'temporarily_unavailable', 'Account data is unavailable', 503);
        }
        const actorAdmission = await admitExchangeSource(c.env, tenantId, actorSource, () =>
          sourceTokenBoundPlan(actorTokenHeader, actorTokenPayload, { idToken: false })
        );
        if (actorAdmission.outcome === 'unavailable') {
          return oauthError(
            c,
            'temporarily_unavailable',
            'Authentication state is unavailable',
            503
          );
        }
        if (actorAdmission.outcome === 'deny') {
          log.warn('Token exchange actor refused at admission', {
            code: 'actor_grant_revoked',
            reason: actorAdmission.reason,
            action: 'TokenExchange',
          });
          return oauthError(c, 'invalid_grant', 'Actor token is invalid or revoked', 400);
        }
        if (actorAdmission.recheck !== null && actorSource.kind === 'account') {
          exchangeRechecks.push({
            userId: actorSource.userId,
            bound: actorAdmission.recheck,
            description: 'Actor token is invalid or revoked',
          });
        }
      }

      // Build act claim with potential nesting (max 2 levels)
      const existingAct = subjectTokenPayload.act as ActClaim | undefined;

      actClaim = {
        sub: actorTokenPayload.sub as string,
        client_id: actorTokenPayload.client_id as string | undefined,
        // Only nest 1 level (prevent infinite chains)
        ...(existingAct && !existingAct.act ? { act: existingAct } : {}),
      };
    } else if (elevationGrantContext) {
      actClaim = elevationGrantContext.actClaim;
    } else {
      // No actor_token, use client as actor
      actClaim = {
        sub: `client:${client_id}`,
        client_id: client_id,
      };
    }
  }
  // impersonation mode: no act claim

  // 10. Generate new access token
  let privateKey: CryptoKey;
  let keyId: string;

  try {
    const signingKey = await getSigningKeyFromKeyManager(c.env, getTenantIdFromContext(c));
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key from KeyManager', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to load signing key',
      },
      500
    );
  }

  const lifetimes = tokenLifetimes(c, tenantId, client_id);
  // Capped by the tenant profile's max_token_ttl_seconds (tokenLifetimes).
  const expiresIn = await lifetimes.access();

  // Build access token claims
  const subjectSub = subjectTokenPayload.sub as string;
  // RFC 8693: aud can be a single string or array of strings
  // Use single string if only one audience, array otherwise (for JWT compactness)
  const audClaim = targetAudiences.length === 1 ? targetAudiences[0] : targetAudiences;

  // ID-JAG: Use configured token lifetime if it's shorter than default
  const idJagExpiresIn = isIdJagTokenRequest
    ? Math.min(expiresIn, idJagConfig.maxTokenLifetime)
    : expiresIn;

  const accessTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: subjectSub,
    aud: audClaim,
    scope: grantedScope,
    client_id: client_id,
    ...subjectGrantClaims,
    ...(subjectExternalIssuer && { [ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM]: subjectExternalIssuer }),
    ...(subjectPrincipalKind && { [SUBJECT_PRINCIPAL_CLAIM]: subjectPrincipalKind }),
    // Add act claim for delegation
    ...(actClaim ? { act: actClaim } : {}),
    ...(elevationGrantContext && {
      authorization_details: elevationGrantContext.authorizationDetails,
      authrim_elevation: {
        grant_id: elevationGrantContext.grant.public_grant_id,
        request_id: elevationGrantContext.request.public_request_id,
        investigation_id: elevationGrantContext.request.investigation_id,
        target_subject_type: elevationGrantContext.request.target_subject_type,
        target_subject_id: elevationGrantContext.request.target_subject_id,
        requester_subject_type: elevationGrantContext.request.requester_subject_type,
        requester_subject_id: elevationGrantContext.request.requester_subject_id,
        resource_class: elevationGrantContext.grant.resource_class,
        redaction_level: elevationGrantContext.grant.redaction_level,
      },
    }),
    // Add resource URIs if specified (RFC 8693 §2.2.1)
    ...(resources.length > 0
      ? { resource: resources.length === 1 ? resources[0] : resources }
      : {}),
    // Add DPoP confirmation
    ...(dpopJkt || exchangeMTLSThumbprint || inheritedMTLSThumbprint
      ? {
          cnf: {
            ...(dpopJkt ? { jkt: dpopJkt } : {}),
            ...(exchangeMTLSThumbprint || inheritedMTLSThumbprint
              ? { 'x5t#S256': exchangeMTLSThumbprint || inheritedMTLSThumbprint }
              : {}),
          },
        }
      : {}),
    // ID-JAG specific claims (draft-ietf-oauth-identity-assertion-authz-grant)
    // original_issuer: The IdP that originally issued the subject_token
    ...(isIdJagTokenRequest && originalIssuer ? { original_issuer: originalIssuer } : {}),
    // Include tenant claim for multi-tenant scenarios
    ...(isIdJagTokenRequest && idJagConfig.includeTenantClaim && tenantId
      ? { tenant: tenantId }
      : {}),
    // Preserve acr/amr from subject_token if present (authentication context)
    ...(isIdJagTokenRequest && subjectTokenPayload.acr ? { acr: subjectTokenPayload.acr } : {}),
    ...(isIdJagTokenRequest && subjectTokenPayload.amr ? { amr: subjectTokenPayload.amr } : {}),
  };

  // Use ID-JAG expires_in if this is an ID-JAG request
  const effectiveExpiresIn = isIdJagTokenRequest ? idJagExpiresIn : expiresIn;

  let accessToken: string;
  let accessTokenJti: string;
  try {
    // Generate region-aware JTI for token revocation sharding
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      effectiveExpiresIn,
      regionAwareJti,
      { ...mintBoundOptions(subjectBound), tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create access token', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create access token',
      },
      500
    );
  }

  // Token Exchange does NOT issue refresh tokens (stateless by design)

  // From here the access token is signed: any exit without `exchangePublished` revokes it (the
  // `finally` below), so a token that is not returned cannot be used.
  let exchangePublished = false;
  try {
    // A0: the same admissions again before the response (a transition may have landed since).
    for (const recheck of exchangeRechecks) {
      const verdict = await recheckBound(
        c.env,
        { tenantId, userId: recheck.userId },
        recheck.bound
      ).catch(() => 'unavailable' as const);
      if (verdict === 'deny') return oauthError(c, 'invalid_grant', recheck.description, 400);
      if (verdict === 'unavailable') {
        return oauthError(c, 'temporarily_unavailable', 'Authentication state is unavailable', 503);
      }
    }

    // Audit log for Token Exchange (helps with security monitoring and debugging)
    // Maps URN to short name for readability
    const tokenTypeShortName: Record<string, string> = {
      'urn:ietf:params:oauth:token-type:access_token': 'access_token',
      'urn:ietf:params:oauth:token-type:jwt': 'jwt',
      'urn:ietf:params:oauth:token-type:id_token': 'id_token',
      [TOKEN_TYPE_ID_JAG]: 'id-jag',
    };
    log.info('Token Exchange Success', {
      clientId: client_id,
      subjectTokenType: tokenTypeShortName[subject_token_type] || subject_token_type,
      subjectSub,
      // The account the subject token names (internal; never the sub an app was given).
      accountUserId: subjectAccountUserId ?? undefined,
      delegationMode,
      hasActorToken: !!actor_token,
      actorSub: actClaim?.sub,
      elevationGrantId: elevationGrantContext?.grant.public_grant_id,
      targetAudiences,
      audienceSource,
      resourceCount: resources.length,
      audienceCount: audiences.length,
      scopeSource,
      subjectScope: subjectScope || '(none)',
      grantedScope,
      scopeDowngraded,
      ...(removedScopes.length > 0 && { removedScopes }),
      tokenBinding: dpopProof ? 'DPoP' : 'Bearer',
      jti: accessTokenJti,
      // ID-JAG specific logging
      isIdJagRequest: isIdJagTokenRequest,
      ...(isIdJagTokenRequest && { originalIssuer }),
      action: 'TokenExchange',
    });

    // Publish token event (non-blocking, use waitUntil to ensure completion)
    const nowEpoch = Math.floor(Date.now() / 1000);
    c.executionCtx.waitUntil(
      publishEvent(c, {
        type: TOKEN_EVENTS.ACCESS_ISSUED,
        tenantId,
        data: {
          jti: accessTokenJti,
          clientId: client_id,
          // The account (opened from the token's reference), never the sub an app was given.
          userId: subjectAccountUserId ?? subjectSub,
          scopes: grantedScope.split(' '),
          expiresAt: nowEpoch + effectiveExpiresIn,
          grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
      })
    );

    // Set cache control headers
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    // Determine issued_token_type for response
    // For ID-JAG requests, return the id-jag token type
    const issuedTokenType: TokenTypeURN = isIdJagTokenRequest
      ? TOKEN_TYPE_ID_JAG
      : requested_token_type || 'urn:ietf:params:oauth:token-type:access_token';

    const exchangeResponse = c.json({
      access_token: accessToken,
      issued_token_type: issuedTokenType,
      token_type: dpopProof ? 'DPoP' : 'Bearer',
      expires_in: effectiveExpiresIn,
      scope: grantedScope,
    });
    exchangePublished = true;
    return exchangeResponse;
  } finally {
    if (!exchangePublished) {
      await revokeToken(
        c.env,
        accessTokenJti,
        effectiveExpiresIn,
        'token_exchange_not_issued',
        getTenantIdFromContext(c)
      ).catch((error: unknown) => {
        // Accepted limit: the token never left this process, and token exchange has no code
        // authority to hold an obligation for it; the error log is the only record.
        log.error(
          'Failed to revoke an exchanged token that was not returned',
          { metric: 'token_exchange_access_abandoned', reason: 'token_exchange_not_issued' },
          error as Error
        );
      });
    }
  }
}

// =============================================================================
// OIDC Native SSO 1.0 (draft-07): Native SSO Token Exchange
// =============================================================================

/**
 * Handle Native SSO Token Exchange (OIDC Native SSO 1.0)
 * https://openid.net/specs/openid-connect-native-sso-1_0.html
 *
 * Native SSO enables seamless SSO between mobile/desktop apps sharing a Keychain.
 * - App A authenticates and receives device_secret
 * - App B uses device_secret + ID Token to get tokens without user interaction
 *
 * Security:
 * - device_secret is validated using SHA-256 hash lookup
 * - ID Token is verified for signature, issuer, expiration
 * - Cross-client SSO requires explicit configuration
 * - Rate limiting protects against brute-force attacks
 */
async function handleNativeSSOTokenExchange(
  c: Context<{ Bindings: Env }>,
  idToken: string,
  deviceSecret: string,
  clientId: string,
  clientMetadata: ClientMetadata,
  requestedScope?: string,
  requestedResources: string[] = [],
  requestedAudiences: string[] = []
): Promise<Response> {
  const log = getLogger(c).module('TOKEN');
  const tenantId = getTenantIdFromContext(c);
  const failureAudit: NativeSSOFailureAuditContext = {
    logger: log,
    clientId,
    subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
    actorTokenType: DEVICE_SECRET_TOKEN_TYPE,
    requestedAudiences,
    requestedResources,
  };
  const exchangeError = (
    error: string,
    errorDescription: string,
    code: NativeSSOErrorDetailCode,
    status: 400 | 401 | 403 | 429 | 500 | 503 = 400,
    userAction: Phase1ErrorDetailUserAction = 'reauthenticate',
    options: {
      retryable?: boolean;
      severity?: Phase1ErrorDetailSeverity;
      retryAfterSeconds?: number;
    } = {}
  ) =>
    nativeSSOError(c, error, errorDescription, code, status, userAction, {
      ...options,
      audit: failureAudit,
    });
  const exchangeInvalidGrant = (errorDescription: string, code: NativeSSOErrorDetailCode) =>
    nativeSSOInvalidGrant(c, errorDescription, code, { audit: failureAudit });

  // 1. Check Native SSO feature flag
  const nativeSSOEnabled = await isNativeSSOEnabled(c.env);
  if (!nativeSSOEnabled) {
    return exchangeError(
      'unsupported_grant_type',
      'Native SSO is not enabled',
      'native_sso_disabled',
      400,
      'contact_support'
    );
  }

  // 2. Check if client supports Native SSO
  const clientNativeSSOEnabled = isNativeSSOClientEnabled(clientMetadata);
  if (!clientNativeSSOEnabled) {
    return exchangeError(
      'unauthorized_client',
      'Client is not configured for Native SSO',
      'native_sso_client_disabled',
      403,
      'contact_support'
    );
  }

  const explicitRequestedScopes = requestedScope
    ? requestedScope.split(' ').filter(Boolean)
    : undefined;
  // Native SSO draft-07 requires every explicit scope request to include openid.
  if (explicitRequestedScopes && !explicitRequestedScopes.includes('openid')) {
    return exchangeError(
      'invalid_scope',
      'Native SSO scope must include openid',
      'native_sso_scope_invalid',
      400,
      'contact_support'
    );
  }

  const nativeSSOConfig = await getNativeSSOConfig(c.env);

  const dpopProof = extractDPoPProof(c.req.raw.headers);
  if (!dpopProof) {
    return exchangeError(
      'invalid_request',
      'DPoP proof is required for Native SSO token exchange',
      'dpop_proof_missing'
    );
  }

  // Native SSO has no pushed request of its own: refused at FAL3.
  const assurance = await tokenAssurance(c, tenantId, {
    hasDpopProof: true,
    fromPushedSignedRequest: false,
  });
  if ('error' in assurance) return assurance.error;

  const dpopValidation = await validateDPoPProof(
    dpopProof,
    c.req.method,
    c.req.url,
    undefined,
    c.env,
    clientId,
    getTenantIdFromContext(c)
  );
  if (!dpopValidation.valid) {
    if (dpopValidation.error === 'use_dpop_nonce') {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP validation failed',
        clientMetadata,
        resources: requestedResources,
      });
    }

    return exchangeError(
      'invalid_request',
      dpopValidation.error_description || 'DPoP validation failed',
      'dpop_proof_invalid'
    );
  }
  const dpopJkt = dpopValidation.jkt;
  if (!dpopJkt) {
    return exchangeError(
      'invalid_request',
      'DPoP proof is missing key thumbprint',
      'dpop_proof_invalid'
    );
  }

  // 3b. Rate limiting for brute-force protection (checked BEFORE validation)
  // Use client_id + IP as key since we don't know user_id until validation. Counted in the
  // RateLimiter Durable Object (a KV read-modify-write lets parallel attempts read the same
  // count); without it the exchange is refused rather than left unlimited.
  {
    const clientIP =
      c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown';
    const rateLimitKey = `native-sso:${tenantId}:${clientId}:${clientIP}`;
    const blockKey = `${rateLimitKey}:blocked`;
    const { maxAttemptsPerMinute, blockDurationMinutes } = nativeSSOConfig.rateLimit;

    let blockedForSeconds = 0;
    try {
      const limiter = c.env.RATE_LIMITER.get(c.env.RATE_LIMITER.idFromName(rateLimitKey));
      const nowSeconds = Math.floor(Date.now() / 1000);
      const block = await limiter.getStatusRpc(blockKey);
      if (block && block.resetAt > nowSeconds) {
        blockedForSeconds = block.resetAt - nowSeconds;
      } else {
        const attempt = await limiter.incrementRpc(rateLimitKey, {
          windowSeconds: 60,
          maxRequests: maxAttemptsPerMinute,
        });
        if (!attempt.allowed) {
          // Block for the configured duration
          await limiter.incrementRpc(blockKey, {
            windowSeconds: blockDurationMinutes * 60,
            maxRequests: 1,
          });
          blockedForSeconds = blockDurationMinutes * 60;
          log.warn('Rate limit triggered', {
            clientId,
            clientIP,
            blockDurationMinutes,
            action: 'NativeSSO',
          });
        }
      }
    } catch (error) {
      log.error('Rate limit check error', { action: 'NativeSSO' }, error as Error);
      return exchangeError(
        'temporarily_unavailable',
        'The service is temporarily unavailable. Please try again later.',
        'native_sso_server_error',
        503,
        'retry',
        { retryable: true, severity: 'error' }
      );
    }

    if (blockedForSeconds > 0) {
      log.warn('Rate limit blocked', {
        clientId,
        clientIP,
        remainingSeconds: blockedForSeconds,
        action: 'NativeSSO',
      });
      return exchangeError(
        'slow_down',
        `Too many attempts. Please wait ${blockedForSeconds} seconds.`,
        'native_sso_rate_limited',
        429,
        'retry',
        {
          retryable: true,
          severity: 'warning',
          retryAfterSeconds: blockedForSeconds,
        }
      );
    }
  }

  // 4. Validate device_secret (this also marks it as used)
  // Pass maxUseCountPerSecret from config for replay attack prevention
  let deviceSecretRouteHint: Awaited<ReturnType<typeof resolveDeviceSecretRouteHint>> = null;
  {
    try {
      deviceSecretRouteHint = await resolveDeviceSecretRouteHint(c.env, {
        secret: deviceSecret,
        tenantId,
      });
      if (!deviceSecretRouteHint) {
        return exchangeInvalidGrant('Device secret not found or invalid', 'device_secret_inactive');
      }
      await resolveAccountDataContextFromHono(c, deviceSecretRouteHint.accountId);
    } catch (error) {
      if (error instanceof Error && error.message === 'account_data_route_not_found') {
        return exchangeInvalidGrant('Device secret not found or invalid', 'device_secret_inactive');
      }
      return exchangeError(
        'temporarily_unavailable',
        'Native SSO account data is unavailable',
        'native_sso_server_error',
        503,
        'retry',
        { retryable: true, severity: 'warning' }
      );
    }
  }
  const authCtx = createAccountAuthContextFromHono(c, tenantId);
  // The device secret owner's consent withdrawals for this client, read before the secret's use
  // and the ID token are consumed, so a failed read leaves the exchange retryable. The owner is
  // the account the secret routes to; validation below confirms the secret belongs to it.
  const deviceSecretAccountId = deviceSecretRouteHint.accountId;
  const deviceSecretOwnerId = deviceSecretAccountId.startsWith('account:')
    ? deviceSecretAccountId.slice('account:'.length)
    : deviceSecretAccountId;
  const deviceSecretRepo = new DeviceSecretRepository(authCtx.coreAdapter, tenantId);
  let nativeSSOConsentWithdrawal: OAuthClientConsentRevocationState;
  // The withdrawals of the consent of the client the secret was issued to, when another client
  // (of its trust group) presents it: a withdrawal of that consent ends the secret, as it ends the
  // secret's introspection. Its tokens already issued to this client are not affected.
  let issuingClientConsent: { clientId: string; state: OAuthClientConsentRevocationState } | null =
    null;
  try {
    const [withdrawal, presentedSecret] = await Promise.all([
      readConsentWithdrawal(authCtx.coreAdapter, {
        tenantId,
        userId: deviceSecretOwnerId,
        clientId,
      }),
      deviceSecretRepo.findByRawSecret(deviceSecret, tenantId),
    ]);
    nativeSSOConsentWithdrawal = withdrawal;
    if (presentedSecret?.client_id && presentedSecret.client_id !== clientId) {
      issuingClientConsent = {
        clientId: presentedSecret.client_id,
        state: await readConsentWithdrawal(authCtx.coreAdapter, {
          tenantId,
          userId: deviceSecretOwnerId,
          clientId: presentedSecret.client_id,
        }),
      };
    }
  } catch (error) {
    log.error('Failed to read the consent withdrawal for Native SSO', {}, error as Error);
    return exchangeError(
      'temporarily_unavailable',
      'Consent state is unavailable',
      'native_sso_server_error',
      503,
      'retry',
      { retryable: true, severity: 'warning' }
    );
  }
  // The information release this app's tokens carry: its own approval (the device secret's app
  // may be another, whose approval is not this one's).
  let nativeSSOReleaseApproval: string[] | null;
  try {
    nativeSSOReleaseApproval = await releaseApprovalForGrantWithoutScreen(
      c,
      authCtx.coreAdapter,
      clientMetadata,
      deviceSecretOwnerId,
      nativeSSOConsentWithdrawal.generation
    );
  } catch (error) {
    log.error('Failed to read the information release consent', {}, error as Error);
    return exchangeError(
      'temporarily_unavailable',
      'Consent state is unavailable',
      'native_sso_server_error',
      503,
      'retry',
      { retryable: true, severity: 'warning' }
    );
  }
  // 5. Parse and validate ID Token
  let idTokenPayload: Record<string, unknown>;
  let idTokenHeader;
  try {
    idTokenPayload = parseToken(idToken);
    idTokenHeader = parseTokenHeader(idToken);
  } catch {
    return exchangeInvalidGrant('Invalid ID token format', 'id_token_malformed');
  }

  // Get verification key from header
  const idTokenKid = idTokenHeader.kid;
  if (!idTokenKid) {
    return exchangeInvalidGrant('ID token is missing kid in header', 'id_token_signature_invalid');
  }

  const expectedIssuer = getRequestIssuer(c);
  const idTokenIssuer = idTokenPayload.iss;
  if (typeof idTokenIssuer !== 'string' || idTokenIssuer !== expectedIssuer) {
    return exchangeInvalidGrant('ID token issuer is invalid', 'id_token_issuer_invalid');
  }

  const idTokenAudArray = normalizeNativeSSOAudience(idTokenPayload.aud);
  if (!idTokenAudArray) {
    return exchangeInvalidGrant('ID token audience is invalid', 'id_token_audience_invalid');
  }
  const idTokenClientId =
    typeof idTokenPayload.client_id === 'string' ? idTokenPayload.client_id : undefined;
  if (idTokenClientId && !idTokenAudArray.includes(idTokenClientId)) {
    return exchangeInvalidGrant('ID token audience is invalid', 'id_token_audience_invalid');
  }
  if (!idTokenClientId && !idTokenAudArray.some((audience) => audience !== expectedIssuer)) {
    return exchangeInvalidGrant('ID token audience is invalid', 'id_token_audience_invalid');
  }

  // Verify ID Token signature
  try {
    const { key, algorithm } = await getIssuedTokenVerificationKey(
      c.env,
      tenantId,
      idToken,
      idTokenHeader,
      { idToken: true }
    );
    await verifyToken(idToken, key, expectedIssuer, {
      skipAudienceCheck: true, // We validate audience ourselves
      algorithms: [algorithm],
    });
  } catch (error) {
    log.error('ID token verification failed', { action: 'NativeSSO' }, error as Error);
    return exchangeInvalidGrant('ID token verification failed', 'id_token_signature_invalid');
  }

  // Check ID Token expiration
  const now = Math.floor(Date.now() / 1000);
  const idTokenExp = typeof idTokenPayload.exp === 'number' ? idTokenPayload.exp : undefined;
  if (!idTokenExp || idTokenExp + NATIVE_SSO_ID_TOKEN_CLOCK_SKEW_SECONDS < now) {
    return exchangeInvalidGrant('ID token has expired', 'id_token_expired');
  }

  if (!(await validateNativeSSODeviceSecretBinding(idTokenPayload, deviceSecret))) {
    log.warn('Device secret binding failed', { action: 'NativeSSO' });
    return exchangeInvalidGrant(
      'ID token device secret binding validation failed',
      'device_secret_binding_failed'
    );
  }

  // The user the ID token was issued for. Its sub is the user's id unless the app's identity
  // mapping issued another (pairwise or persistent): then the sealed account reference it carries
  // (opened for the client whose consent it was granted under, as a Token Exchange of it does)
  // names the user. An unopenable reference is refused, as is an ID token that shows neither (its
  // sub may be a mapped identifier equal to another user's id); a missing key is retryable.
  const presentedAccount = await resolvePresentedTokenAccount(c.env, tenantId, idTokenPayload);
  if (!presentedAccount.ok) {
    if (presentedAccount.reason === 'unavailable') {
      log.error('Failed to open the ID token account reference', { action: 'NativeSSO' });
      return exchangeError(
        'temporarily_unavailable',
        'Account data is unavailable',
        'native_sso_server_error',
        503,
        'retry',
        { retryable: true, severity: 'warning' }
      );
    }
    return exchangeInvalidGrant(
      typeof idTokenPayload.sub === 'string' && idTokenPayload.sub.length > 0
        ? 'ID token subject does not name an account'
        : 'ID token subject is missing',
      typeof idTokenPayload.sub === 'string' && idTokenPayload.sub.length > 0
        ? 'device_secret_binding_failed'
        : 'id_token_malformed'
    );
  }
  const idTokenUserId = presentedAccount.userId;

  // 5b. ID Token jti replay attack prevention
  // The jti is looked up here and recorded once the device secret's use is consumed below, so an
  // exchange refused before that leaves both the ID token and the secret's use count untouched.
  // The record is an atomic check-and-store: of two concurrent exchanges with one ID token, only
  // the first records it (a KV get and put would let both pass).
  const idTokenJti = idTokenPayload.jti as string | undefined;
  const replayJti = idTokenJti
    ? // Placed by the jti itself, so every client presenting the token reaches the same record.
      { tenantId, shardKey: idTokenJti, jti: `native-sso-id-token:${idTokenJti}` }
    : null;
  if (replayJti) {
    let recorded: boolean;
    try {
      recorded = await isReplayJtiRecorded(c.env, replayJti);
    } catch (error) {
      log.error('ID token replay check failed', { action: 'NativeSSO' }, error as Error);
      return exchangeError(
        'temporarily_unavailable',
        'The service is temporarily unavailable. Please try again later.',
        'native_sso_server_error',
        503,
        'retry',
        { retryable: true, severity: 'error' }
      );
    }

    if (recorded) {
      log.warn('ID Token replay detected', {
        jtiPrefix: (idTokenJti ?? '').substring(0, 8),
        action: 'NativeSSO',
      });
      return exchangeInvalidGrant('ID token has already been used', 'id_token_replayed');
    }
  }

  // 6. Verify user_id matches between ID Token and device_secret. The owner is the account the
  // secret routes to; the secret itself is validated, and its use consumed, only after the ID
  // token's signature, ds_hash binding, account reference and owner have all been confirmed.
  if (idTokenUserId !== deviceSecretOwnerId) {
    log.warn('User mismatch', {
      idTokenUserPrefix: idTokenUserId.substring(0, 8),
      deviceSecretUserPrefix: deviceSecretOwnerId.substring(0, 8),
      action: 'NativeSSO',
    });
    return exchangeInvalidGrant(
      'ID token subject does not match device secret owner',
      'device_secret_binding_failed'
    );
  }

  // 6b. Validate the device secret and consume one of its uses.
  const deviceInstallationRepo = new DeviceInstallationRepository(authCtx.coreAdapter, tenantId);
  const deviceSecretValidation = await deviceSecretRepo.validateAndUse(deviceSecret, {
    maxUseCount: nativeSSOConfig.maxUseCountPerSecret,
    tenantId,
  });
  if (!deviceSecretValidation.ok) {
    const errorMessages: Record<string, string> = {
      not_found: 'Device secret not found or invalid',
      expired: 'Device secret has expired',
      revoked: 'Device secret has been revoked',
      mismatch: 'Device secret validation failed',
      limit_exceeded: 'Device secret use count exceeded - please re-authenticate',
    };
    return exchangeInvalidGrant(
      errorMessages[deviceSecretValidation.reason] || 'Invalid device secret',
      'device_secret_inactive'
    );
  }

  const validatedDeviceSecret = deviceSecretValidation.entity;
  const deviceSecretUserId = validatedDeviceSecret.user_id;
  if (
    deviceSecretRouteHint &&
    deviceSecretRouteHint.accountId !== `account:${deviceSecretUserId}`
  ) {
    return exchangeInvalidGrant('Device secret validation failed', 'device_secret_binding_failed');
  }
  if (deviceSecretUserId !== idTokenUserId) {
    return exchangeInvalidGrant('Device secret validation failed', 'device_secret_binding_failed');
  }
  if (replayJti) {
    // Kept for the ID token's remaining lifetime + 60s buffer: replay is refused while the token
    // could still be presented, and nothing is stored after it expires.
    const ttlSeconds = idTokenExp ? Math.max(60, idTokenExp - now + 60) : 3600;
    let outcome: 'recorded' | 'replayed';
    try {
      outcome = await recordReplayJti(c.env, { ...replayJti, issuedAt: now, ttlSeconds });
    } catch (error) {
      log.error('ID token replay record failed', { action: 'NativeSSO' }, error as Error);
      return exchangeError(
        'temporarily_unavailable',
        'The service is temporarily unavailable. Please try again later.',
        'native_sso_server_error',
        503,
        'retry',
        { retryable: true, severity: 'error' }
      );
    }
    if (outcome === 'replayed') {
      log.warn('ID Token replay detected', {
        jtiPrefix: (idTokenJti ?? '').substring(0, 8),
        action: 'NativeSSO',
      });
      return exchangeInvalidGrant('ID token has already been used', 'id_token_replayed');
    }
  }

  // A device secret issued before the user withdrew this client's consent, or the consent of the
  // client it was issued to, ends with it.
  const issuingClientId = validatedDeviceSecret.client_id;
  if (
    issuingClientId &&
    issuingClientId !== clientId &&
    issuingClientConsent?.clientId !== issuingClientId
  ) {
    // The secret validated is not the one whose issuing client's consent was read.
    return exchangeInvalidGrant('Device secret validation failed', 'device_secret_binding_failed');
  }
  if (
    predatesOAuthClientConsentRevocation(
      validatedDeviceSecret.created_at,
      nativeSSOConsentWithdrawal.revokedAt
    ) ||
    (issuingClientConsent !== null &&
      predatesOAuthClientConsentRevocation(
        validatedDeviceSecret.created_at,
        issuingClientConsent.state.revokedAt
      ))
  ) {
    return exchangeInvalidGrant(
      'The device secret predates the withdrawal of consent for this client',
      'device_secret_inactive'
    );
  }

  // 7. Cross-client SSO check
  const originalClientId =
    idTokenClientId ||
    (idTokenAudArray[0] !== getRequestIssuer(c) ? idTokenAudArray[0] : undefined);

  const isSameClient = originalClientId === clientId || idTokenAudArray.includes(clientId);

  let requestingTrustGroup: string | undefined;
  let originalTrustGroup: string | undefined;
  if (!isSameClient) {
    requestingTrustGroup = getClientTrustGroup(clientMetadata);
    if (originalClientId) {
      try {
        const originalClientMetadata = await getClientCached(c, c.env, originalClientId);
        originalTrustGroup = getClientTrustGroup(originalClientMetadata);
      } catch {
        // If we can't verify original client, deny cross-client SSO for safety
        log.warn('Failed to verify original client', { originalClientId, action: 'NativeSSO' });
        originalTrustGroup = undefined;
      }
    }

    const crossClientAllowed =
      requestingTrustGroup !== undefined &&
      originalTrustGroup !== undefined &&
      timingSafeEqual(requestingTrustGroup, originalTrustGroup);

    if (!crossClientAllowed) {
      log.warn('Cross-client SSO denied', {
        originalClientId,
        requestingClientId: clientId,
        requestingTrustGroupPresent: requestingTrustGroup !== undefined,
        originalTrustGroupPresent: originalTrustGroup !== undefined,
        action: 'NativeSSO',
      });
      return exchangeError(
        'access_denied',
        'Cross-client Native SSO is not allowed',
        'trust_group_not_allowed',
        403,
        'contact_support'
      );
    }
  }

  let issuedInstallation: DeviceInstallation | null = null;
  try {
    issuedInstallation = await deviceInstallationRepo.ensureForNativeSSOTokenExchange({
      sourceDeviceSecret: validatedDeviceSecret,
      targetClientId: clientId,
      targetTrustGroupId: requestingTrustGroup ?? validatedDeviceSecret.trust_group_id,
      sourceClientId: originalClientId ?? validatedDeviceSecret.client_id,
      sameClient: isSameClient,
      lastSeenAt: now * 1000,
    });
  } catch (error) {
    log.error('Failed to resolve Native SSO installation', { action: 'NativeSSO' }, error as Error);
    return exchangeError(
      'server_error',
      'Failed to resolve Native SSO installation',
      'native_sso_server_error',
      500,
      'retry',
      { retryable: true }
    );
  }
  const issuedInstallationId =
    issuedInstallation?.id ?? getDeviceSecretInstallationId(validatedDeviceSecret);

  // 8. Scope handling
  // Native SSO inherits scope from original ID Token or uses requested scope
  const idTokenScope = idTokenPayload.scope as string | undefined;
  const originalScopes = idTokenScope ? idTokenScope.split(' ').filter(Boolean) : ['openid'];
  const requestedScopes = explicitRequestedScopes ?? originalScopes;
  const allowedScopes = clientMetadata.allowed_scopes || [];

  // Intersection: requested ∩ original ∩ client.allowed_scopes
  let grantedScopes = requestedScopes;
  if (originalScopes.length > 0) {
    grantedScopes = grantedScopes.filter((s) => originalScopes.includes(s));
  }
  if (allowedScopes.length > 0) {
    grantedScopes = grantedScopes.filter((s) => allowedScopes.includes(s));
  }

  // Do not add openid after applying policy: that would bypass the subject or client ceiling.
  if (!grantedScopes.includes('openid')) {
    return exchangeError(
      'invalid_scope',
      'openid scope is not permitted for this Native SSO token exchange',
      'native_sso_scope_invalid',
      400,
      'contact_support'
    );
  }

  const grantedScope = grantedScopes.join(' ');
  if (includesWalletOnlyScope(grantedScopes)) {
    return exchangeError(
      'invalid_scope',
      WALLET_ONLY_SCOPE_REFUSAL,
      'native_sso_scope_invalid',
      400,
      'contact_support'
    );
  }

  // Identity assurance: the user must meet the client's minimum IAL and the scope map for the
  // scopes granted, as of now. The ID token and a use of the device secret are spent by now, so a
  // read that fails sends the client back to authenticate again.
  const nativeSSOIalError = await enforceTokenIdentityAssurance(c, {
    tenantId,
    userId: idTokenUserId,
    scope: grantedScope,
    clientMetadata,
    assuranceSettings: assurance.settings,
    clientId,
    refusal: { error: 'invalid_grant', status: 400 },
    onUnavailable: 'restart',
  });
  if (nativeSSOIalError) return nativeSSOIalError;

  const audienceResolution = resolveAccessTokenAudience(c, clientMetadata, {
    resource: requestedResources,
    audience: requestedAudiences,
  });
  if (!audienceResolution.ok) {
    return oauthError(c, 'invalid_target', audienceResolution.description, 400);
  }
  const accessTokenAudience = audienceResolution.audience;
  const audienceSource = audienceResolution.source;

  // 9. Generate tokens
  let privateKey: CryptoKey;
  let keyId: string;
  try {
    const signingKey = await getSigningKeyFromKeyManager(c.env, tenantId);
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key', { action: 'NativeSSO' }, error as Error);
    return exchangeError(
      'server_error',
      'Failed to load signing key',
      'native_sso_server_error',
      500,
      'retry',
      { retryable: true }
    );
  }

  const lifetimes = tokenLifetimes(c, tenantId, clientId);
  const expiresIn = await lifetimes.access();
  const refreshTokenExpiresIn = await lifetimes.refresh();

  // The sub the requesting app receives in every token of this exchange (derived for this app: the
  // presented ID token's own sub is another app's, or the user's id).
  const issuedSubject = await deriveIssuedSubject(
    c,
    tenantId,
    clientId,
    clientMetadata,
    idTokenUserId
  );
  if (!issuedSubject.ok) return issuedSubject.response;
  const issuedSub = issuedSubject.sub;
  const accessTokenSubject = await sealedTokenSubject(
    c,
    tenantId,
    clientId,
    issuedSub,
    idTokenUserId
  );
  if (!accessTokenSubject.ok) return accessTokenSubject.response;

  // Build access token claims
  const accessTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: idTokenUserId,
    aud: accessTokenAudience,
    scope: grantedScope,
    client_id: clientId,
    // Include session_id if available from device_secret
    ...(validatedDeviceSecret.session_id && { sid: validatedDeviceSecret.session_id }),
    // Internal self-service device inventory binding.
    authrim_installation_id: issuedInstallationId,
    // Add DPoP confirmation
    cnf: { jkt: dpopJkt },
    // The consent generation the exchange was checked against above.
    ...accessTokenConsentClaims({
      generation: nativeSSOConsentWithdrawal.generation,
      consentClientId: clientId,
      tokenClientId: clientId,
    }),
    [RELEASE_APPROVAL_CLAIM]: nativeSSOReleaseApproval ?? [],
  };
  // The sub the app receives, and the sealed account reference when it is not the user's id.
  Object.assign(accessTokenClaims, accessTokenSubject.claims);

  // Tier 2 (Native SSO): the read-only epoch-relative bound for the token and the family it
  // starts, unmarked when it cannot be read; no admission. The device secret's created_at is not a
  // bound.
  const nativeSSOBound = await tier2FamilyGrantDecision(c.env, {
    tenantId,
    userId: idTokenUserId,
  });

  let accessToken: string;
  let accessTokenJti: string;
  try {
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      expiresIn,
      regionAwareJti,
      { ...mintBoundOptions(nativeSSOBound), tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create access token', { action: 'NativeSSO' }, error as Error);
    return exchangeError(
      'server_error',
      'Failed to create access token',
      'native_sso_server_error',
      500,
      'retry',
      { retryable: true }
    );
  }

  // Calculate at_hash for new ID Token
  let newAtHash: string;
  try {
    newAtHash = await calculateAtHash(accessToken);
  } catch (error) {
    log.error('Failed to calculate at_hash', { action: 'NativeSSO' }, error as Error);
    return exchangeError(
      'server_error',
      'Failed to calculate token hash',
      'native_sso_server_error',
      500,
      'retry',
      { retryable: true }
    );
  }

  // Build new ID Token claims
  // Extract values first to avoid spread type issues
  const authTime = idTokenPayload.auth_time as number | undefined;
  const acr = idTokenPayload.acr as string | undefined;
  const newIdTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: idTokenUserId,
    aud: clientId,
    at_hash: newAtHash,
  };
  // Preserve auth_time from original ID Token
  if (authTime !== undefined) {
    newIdTokenClaims.auth_time = authTime;
  }
  // Preserve acr from original ID Token
  if (acr !== undefined) {
    newIdTokenClaims.acr = acr;
  }
  // Include session_id
  if (validatedDeviceSecret.session_id) {
    newIdTokenClaims.sid = validatedDeviceSecret.session_id;
  }

  // The same release steps as every other ID token: the identity mapping (over the user's
  // attributes, not only this exchange's claims) and the claim release consent, which is the
  // user's (idTokenUserId is the device secret owner's id here).
  const releaseContext = idTokenReleaseContext(c, tenantId, clientId, clientMetadata);
  const mapped = await mapIDTokenClaims(releaseContext, newIdTokenClaims, grantedScopes);
  if (!mapped.ok) {
    return exchangeError(
      mapped.failure.error,
      mapped.failure.description,
      'native_sso_server_error',
      mapped.failure.status,
      'retry',
      { retryable: mapped.failure.kind !== 'invalid_mapping' }
    );
  }
  Object.keys(newIdTokenClaims).forEach((key) => {
    delete newIdTokenClaims[key];
  });
  Object.assign(newIdTokenClaims, mapped.claims);

  const released = enforceIDTokenAttributeRelease(
    releaseContext,
    nativeSSOReleaseApproval,
    newIdTokenClaims,
    mapped.optional
  );
  if (!released.ok) {
    return exchangeError(
      released.failure.error,
      released.failure.description,
      'native_sso_server_error',
      released.failure.status,
      'retry',
      { retryable: false }
    );
  }
  Object.keys(newIdTokenClaims).forEach((key) => {
    delete newIdTokenClaims[key];
  });
  Object.assign(newIdTokenClaims, released.claims);

  let newIdToken: string;
  try {
    newIdToken = await createClientIDToken(
      c.env,
      tenantId,
      clientMetadata,
      newIdTokenClaims as Omit<IDTokenClaims, 'iat' | 'exp'>,
      await lifetimes.idToken(),
      {
        userId: deviceSecretUserId,
        consentGeneration: nativeSSOConsentWithdrawal.generation,
        releaseApproval: nativeSSOReleaseApproval,
      }
    );
  } catch (error) {
    log.error('Failed to create ID token', { action: 'NativeSSO' }, error as Error);
    return exchangeError(
      'server_error',
      'Failed to create ID token',
      'native_sso_server_error',
      500,
      'retry',
      { retryable: true }
    );
  }

  let refreshToken: string | undefined;
  let refreshTokenJti: string | undefined;
  let refreshTokenExpiryMetadata: RefreshTokenExpiryMetadata | undefined;
  try {
    const tenantProfile = await loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId);

    // The device_secret was issued only with a grant that got a refresh token (offline_access for
    // OpenID Connect), so it stands for that offline grant here. Secrets from before
    // oauth.offline_access_required came with a refresh token as well, under the older rule.
    if (tenantProfile.allows_refresh_token !== false) {
      const refreshTokenClaims = {
        iss: getRequestIssuer(c),
        ...accessTokenSubject.claims,
        aud: clientId,
        scope: grantedScope,
        client_id: clientId,
        resource_aud: accessTokenAudience,
        cnf: { jkt: dpopJkt },
      };

      let rtv: number | undefined;
      let familyResult: Awaited<ReturnType<typeof createRefreshTokenFamily>> | undefined;

      if (c.env.REFRESH_TOKEN_ROTATOR) {
        familyResult = await createRefreshTokenFamily(c.env, {
          userId: idTokenUserId,
          clientId,
          scope: grantedScope,
          ttl: refreshTokenExpiresIn,
          tenantId,
          resourceAudience: accessTokenAudience,
          // As the new ID token has it; no pushed request (a refresh is refused at FAL3).
          authContext: {
            ...(typeof authTime === 'number' ? { auth_time: authTime } : {}),
            ...(typeof acr === 'string' ? { acr } : {}),
          },
          consentGeneration: nativeSSOConsentWithdrawal.generation,
          releaseApproval: nativeSSOReleaseApproval ?? [],
          issuedSubject: issuedSub,
          // Without a bound (an unmarked decision) the rotator assigns its own Tier-2 bound.
          ...(nativeSSOBound.kind === 'bound'
            ? { bound: { kind: 'bound' as const, ms: nativeSSOBound.ms } }
            : {}),
        });
        refreshTokenJti = familyResult.jti;
        rtv = familyResult.family.version;
        const familyConsent = await confirmFamilyConsentGeneration(c, authCtx.coreAdapter, {
          tenantId,
          userId: idTokenUserId,
          clientId,
          generation: nativeSSOConsentWithdrawal.generation,
          familyJti: familyResult.jti,
        });
        if (familyConsent === 'withdrawn') {
          return exchangeInvalidGrant(
            'Consent for this client was withdrawn during the exchange',
            'device_secret_inactive'
          );
        }
        if (familyConsent === 'unavailable') {
          // The device secret use and the ID token are consumed already (a retry would be refused
          // as a replay), and the family is revoked: not retryable, the user signs in again.
          return exchangeError(
            'invalid_grant',
            'Consent state could not be confirmed; sign in again',
            'native_sso_server_error',
            400,
            'reauthenticate',
            { retryable: false, severity: 'error' }
          );
        }
        c.executionCtx.waitUntil(
          recordTokenFamilyIndex(
            c.env,
            authCtx.coreAdapter,
            tenantId,
            refreshTokenJti,
            idTokenUserId,
            clientId,
            familyResult.resolution.generation,
            refreshTokenExpiresIn
          )
        );
      } else {
        refreshTokenJti = `rt_${crypto.randomUUID()}`;
      }

      const result = await createRefreshToken(
        // The first token of its family: the family is named by this JWT ID.
        { ...refreshTokenClaims, fid: refreshTokenJti },
        privateKey,
        keyId,
        refreshTokenExpiresIn,
        refreshTokenJti,
        rtv,
        { tokenFamily: c.env }
      );
      refreshToken = result.token;

      if (!familyResult) {
        await storeRefreshToken(
          c.env,
          refreshTokenJti,
          {
            jti: refreshTokenJti,
            client_id: clientId,
            sub: idTokenUserId,
            scope: grantedScope,
            resource_aud: accessTokenAudience,
            iat: now,
            exp: now + refreshTokenExpiresIn,
          },
          tenantId
        );
      }

      refreshTokenExpiryMetadata = buildRefreshTokenExpiryMetadata(now, refreshTokenExpiresIn);
    }
  } catch (error) {
    log.error('Failed to create refresh token', { action: 'NativeSSO' }, error as Error);
    return exchangeError(
      'server_error',
      'Failed to create refresh token',
      'native_sso_server_error',
      500,
      'retry',
      { retryable: true }
    );
  }

  const installationMetadata = buildNativeSSOInstallationMetadataForIssuedInstallation(
    issuedInstallation,
    validatedDeviceSecret,
    clientId,
    clientMetadata,
    now * 1000
  );

  // 10. Audit log
  log.info('NativeSSO Token Exchange Success', {
    clientId,
    subjectUserId: idTokenUserId,
    userIdPrefix: idTokenUserId.substring(0, 8),
    sessionIdPrefix: validatedDeviceSecret.session_id?.substring(0, 8),
    deviceSecretIdPrefix: validatedDeviceSecret.id.substring(0, 8),
    deviceSecretUseCount: validatedDeviceSecret.use_count + 1,
    isCrossClient: !isSameClient,
    sourceClientId: originalClientId,
    issuedClientId: clientId,
    originalClientId,
    exchangeMode: isSameClient ? 'same_client' : 'cross_client',
    grantedScope,
    tokenBinding: 'DPoP',
    dpopJkt,
    accessTokenJti: accessTokenJti,
    refreshTokenJti,
    refreshTokenIssued: refreshToken !== undefined,
    audienceSource,
    requestedAudiences,
    requestedResources,
    targetAudiences: accessTokenAudience,
    sourceInstallationId: getDeviceSecretInstallationId(validatedDeviceSecret),
    issuedInstallationId: installationMetadata.installation_id,
    ...(requestingTrustGroup && { trustGroupId: requestingTrustGroup }),
    ...(originalTrustGroup && { originalTrustGroupId: originalTrustGroup }),
    action: 'NativeSSO',
  });

  // Publish token events (non-blocking, use waitUntil to ensure completion)
  const nowEpoch = Math.floor(Date.now() / 1000);
  c.executionCtx.waitUntil(
    samlDrAll([
      publishEvent(c, {
        type: TOKEN_EVENTS.ACCESS_ISSUED,
        tenantId,
        data: {
          jti: accessTokenJti,
          clientId,
          userId: idTokenUserId,
          scopes: grantedScope.split(' '),
          expiresAt: nowEpoch + expiresIn,
          grantType: 'urn:ietf:params:oauth:grant-type:token-exchange', // Native SSO uses token-exchange
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
      }),
      // ID Token issued event (Native SSO token exchange)
      publishEvent(c, {
        type: TOKEN_EVENTS.ID_ISSUED,
        tenantId,
        data: {
          clientId,
          userId: idTokenUserId,
          grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
        } satisfies TokenEventData,
      }).catch((err: unknown) => {
        log.error('Failed to publish token.id.issued event', { action: 'Event' }, err as Error);
      }),
      ...(refreshToken && refreshTokenJti
        ? [
            publishEvent(c, {
              type: TOKEN_EVENTS.REFRESH_ISSUED,
              tenantId,
              data: {
                jti: refreshTokenJti,
                clientId,
                userId: idTokenUserId,
                scopes: grantedScope.split(' '),
                grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
              } satisfies TokenEventData,
            }).catch((err: unknown) => {
              log.error(
                'Failed to publish token.refresh.issued event',
                { action: 'Event' },
                err as Error
              );
            }),
          ]
        : []),
    ])
  );

  // Set cache control headers
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json(
    buildNativeSSOTokenExchangeSuccessResponse({
      accessToken,
      expiresIn,
      idToken: newIdToken,
      installationMetadata,
      refreshToken,
      refreshTokenExpiryMetadata,
      scope: grantedScope,
    })
  );
}

// =============================================================================
// RFC 6749 Section 4.4: Client Credentials Grant
// =============================================================================

/**
 * Handle Client Credentials Grant (RFC 6749 Section 4.4)
 * https://datatracker.ietf.org/doc/html/rfc6749#section-4.4
 *
 * Machine-to-Machine (M2M) authentication where the client is the resource owner.
 * No user authentication required.
 */
async function handleClientCredentialsGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
): Promise<Response> {
  const log = getLogger(c).module('TOKEN');
  const requestedAudience = formData.audience;
  const requestedResource = formData.resource;

  if (requestedAudience === ADMIN_API_AUDIENCE) {
    return handleAdminMachineClientCredentialsGrant(c, formData);
  }

  // Check Feature Flag (hybrid: KV > env) - request-level cached
  let clientCredentialsEnabled = c.env.ENABLE_CLIENT_CREDENTIALS === 'true';
  try {
    // Fail-closed: settings that cannot be read must not fall back to an enabling env value.
    const { oidc } = await getProtocolSettingsCached(c, c.env, {
      keys: ['feature.enable_client_credentials'],
    });
    if (oidc.clientCredentials?.enabled !== undefined) {
      clientCredentialsEnabled = oidc.clientCredentials.enabled === true;
    }
  } catch (error) {
    log.error('Client credentials settings could not be read', {}, error as Error);
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Client Credentials settings are unavailable; try again later',
      },
      503
    );
  }

  if (!clientCredentialsEnabled) {
    return c.json(
      {
        error: 'unsupported_grant_type',
        error_description: 'Client Credentials grant is not enabled',
      },
      400
    );
  }

  const requestedScope = formData.scope;

  // 1. Client Authentication (required for client_credentials)
  let client_id = formData.client_id;
  let client_secret = formData.client_secret;

  // Check for JWT-based client authentication
  const client_assertion = formData.client_assertion;
  const client_assertion_type = formData.client_assertion_type;

  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    try {
      const assertionPayload = parseToken(client_assertion);
      if (!client_id && assertionPayload.sub) {
        client_id = assertionPayload.sub;
      }
    } catch {
      return c.json(
        {
          error: 'invalid_client',
          error_description: 'Invalid client_assertion format',
        },
        401
      );
    }
  }

  // Check HTTP Basic authentication
  // RFC 7617: client_id and client_secret are URL-encoded before Base64 encoding
  const authHeader = c.req.header('Authorization');
  const basicAuth = parseBasicAuth(authHeader);
  if (basicAuth.success) {
    if (!client_id) client_id = basicAuth.credentials.username;
    if (!client_secret) client_secret = basicAuth.credentials.password;
  } else if (basicAuth.error === 'malformed_credentials' || basicAuth.error === 'decode_error') {
    // Basic auth was attempted but malformed
    return oauthError(c, 'invalid_client', 'Invalid Authorization header format', 401);
  }

  // Extract client_id from OAuth-Client-Attestation header (draft-ietf-oauth-attestation-based-client-auth)
  // when client_id is omitted from the form body. Full signature, x5c, allowlist, and PoP
  // verification happens in authenticateTokenWallet() below.
  if (!client_id) {
    const clientAttestationHeader = c.req.header('OAuth-Client-Attestation');
    if (clientAttestationHeader) {
      try {
        const attestationPayload = parseToken(clientAttestationHeader);
        if (typeof attestationPayload.sub === 'string' && attestationPayload.sub.length > 0) {
          client_id = attestationPayload.sub;
        }
      } catch {
        return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
      }
    }
  }

  // Validate client_id
  const clientIdValidation = validateClientId(client_id);
  if (!clientIdValidation.valid) {
    return oauthError(c, 'invalid_client', clientIdValidation.error as string, 401);
  }

  // Fetch client metadata - request-level cached
  const clientMetadata = await getClientCached(c, c.env, client_id);
  if (!clientMetadata) {
    // Security: Generic message to prevent client_id enumeration
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  // Cast to ClientMetadata for type safety
  const typedClient = clientMetadata;
  const dpopProof = extractDPoPProof(c.req.raw.headers);
  if ((await isDPoPRequiredForTokenRequest(c, typedClient)) && !dpopProof) {
    return oauthError(c, 'invalid_request', 'DPoP proof is required for this request', 400);
  }

  // Profile-based grant_type validation (Human Auth / AI Ephemeral Auth two-layer model)
  // RFC 6749 §5.2: unauthorized_client - client not allowed to use this grant type
  const tenantId = (clientMetadata.tenant_id as string) || getTenantIdFromContext(c);
  const tenantProfile = await loadTenantProfileCached(c, c.env.AUTHRIM_CONFIG, c.env, tenantId);
  if (!tenantProfile.allows_client_credentials) {
    return oauthError(
      c,
      'unauthorized_client',
      'client_credentials grant is not allowed for this tenant profile',
      403
    );
  }

  // 2. Authenticate client (client_credentials REQUIRES authentication)
  const clientAuthenticationPolicy = await resolveTokenClientAuthenticationPolicy(
    c,
    typedClient,
    client_assertion,
    client_assertion_type,
    {
      basic: basicAuth.success,
      clientSecretPost: typeof formData.client_secret === 'string',
    }
  );
  if (!clientAuthenticationPolicy.ok) {
    return clientAuthenticationPolicy.response;
  }
  if (
    client_assertion &&
    client_assertion_type === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    const assertionValidation = await validateClientAssertion(
      client_assertion,
      `${getRequestIssuer(c)}/token`,
      typedClient,
      {
        ...clientAuthenticationPolicy.assertionOptions,
        replayProtection: { env: c.env, tenantId: getTenantIdFromContext(c) },
      }
    );
    if (!assertionValidation.valid) {
      // Security: Log detailed error but return generic message to prevent information leakage
      log.error('Client assertion validation failed', {
        errorDescription: assertionValidation.error_description,
      });
      return oauthError(c, 'invalid_client', 'Client assertion validation failed', 401);
    }
  } else if (typedClient.client_secret_hash) {
    // client_secret_basic or client_secret_post
    // Security: Verify client secret against stored SHA-256 hash
    if (
      !client_secret ||
      !(await verifyClientSecretHash(client_secret, typedClient.client_secret_hash))
    ) {
      return oauthError(c, 'invalid_client', 'Invalid client credentials', 401);
    }
  } else {
    // Public clients are NOT allowed to use client_credentials
    return oauthError(c, 'invalid_client', 'Client credentials authentication is required', 401);
  }

  // 3. Check if client is allowed to use Client Credentials grant
  if (!typedClient.client_credentials_allowed) {
    return oauthError(
      c,
      'unauthorized_client',
      'Client is not authorized for Client Credentials grant',
      403
    );
  }

  let clientCredentialsMTLSThumbprint: string | undefined;
  if (typedClient.tls_client_certificate_bound_access_tokens === true) {
    const certificateBinding = await validateClientCertificateBinding(c.req.raw, typedClient);
    if (!certificateBinding.valid || !certificateBinding.thumbprint) {
      return oauthError(c, 'invalid_client', 'Client certificate authentication failed', 401);
    }
    clientCredentialsMTLSThumbprint = certificateBinding.thumbprint;
  }

  // 4. Scope validation
  const defaultScope = typedClient.default_scope || 'openid';
  const scopes = requestedScope ? requestedScope.split(' ') : defaultScope.split(' ');
  // Wallet-only scopes are refused outright, before any registration ceiling can allow them.
  if (includesWalletOnlyScope(requestedScope) || includesWalletOnlyScope(scopes)) {
    return oauthError(c, 'invalid_scope', WALLET_ONLY_SCOPE_REFUSAL, 400);
  }
  const hasScopePolicy =
    Boolean(typedClient.requestable_scopes?.length) ||
    Boolean(typedClient.allowed_scopes?.length) ||
    Boolean(typedClient.scope);

  // Apply the client's explicit registration ceiling, if it has one.
  let grantedScopes = scopes;
  if (hasScopePolicy) {
    const allowedScopes = getClientAllowedScopes(typedClient);
    grantedScopes = scopes.filter((s) => allowedScopes.includes(s));
    if (grantedScopes.length === 0) {
      return oauthError(
        c,
        'invalid_scope',
        'None of the requested scopes are allowed for this client',
        400
      );
    }
  }

  const grantedScope = grantedScopes.join(' ');

  // 5. Audience determination
  const audienceResolution = resolveAccessTokenAudience(c, typedClient, {
    resource: requestedResource,
    audience: requestedAudience,
    rejectResourceAudienceMismatch: true,
  });
  if (!audienceResolution.ok) {
    return oauthError(c, 'invalid_target', audienceResolution.description, 400);
  }
  const targetAudience = audienceResolution.audience;

  // 6. Generate access token
  let privateKey: CryptoKey;
  let keyId: string;

  try {
    const signingKey = await getSigningKeyFromKeyManager(c.env, getTenantIdFromContext(c));
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key from KeyManager', {}, error as Error);
    return oauthError(c, 'server_error', 'Failed to load signing key', 500);
  }

  const lifetimes = tokenLifetimes(c, tenantId, client_id);
  // Capped by the tenant profile's max_token_ttl_seconds (tokenLifetimes).
  const expiresIn = await lifetimes.access();

  // DPoP support
  let dpopJkt: string | undefined;
  if (dpopProof) {
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      c.req.method,
      c.req.url,
      undefined,
      c.env, // Pass full Env for region-aware sharding
      client_id,
      getTenantIdFromContext(c)
    );
    if (!dpopValidation.valid) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP validation failed',
        clientMetadata: typedClient,
        resources: requestedResource ? [requestedResource] : undefined,
      });
    }
    dpopJkt = dpopValidation.jkt;
  }

  // Build access token claims
  // For M2M, subject is the client itself with "client:" prefix for namespace separation
  const accessTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: `client:${client_id}`, // Namespace separation from user subjects
    aud: targetAudience,
    scope: grantedScope,
    client_id: client_id,
    // Add DPoP confirmation
    ...(dpopJkt || clientCredentialsMTLSThumbprint
      ? {
          cnf: {
            ...(dpopJkt ? { jkt: dpopJkt } : {}),
            ...(clientCredentialsMTLSThumbprint
              ? { 'x5t#S256': clientCredentialsMTLSThumbprint }
              : {}),
          },
        }
      : {}),
  };

  let accessToken: string;
  let accessTokenJti: string = '';
  try {
    // Generate region-aware JTI for token revocation sharding
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, getTenantIdFromContext(c));
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      expiresIn,
      regionAwareJti,
      { tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create access token', {}, error as Error);
    return oauthError(c, 'server_error', 'Failed to create access token', 500);
  }

  // Client Credentials does NOT issue refresh tokens (per RFC 6749)

  // Publish token event (non-blocking, use waitUntil to ensure completion)
  const nowEpoch = Math.floor(Date.now() / 1000);
  c.executionCtx.waitUntil(
    publishEvent(c, {
      type: TOKEN_EVENTS.ACCESS_ISSUED,
      tenantId,
      data: {
        jti: accessTokenJti,
        clientId: client_id,
        // Client Credentials is M2M - the client is the subject
        userId: `client:${client_id}`,
        scopes: grantedScope.split(' '),
        expiresAt: nowEpoch + expiresIn,
        grantType: 'client_credentials',
      } satisfies TokenEventData,
    }).catch((err: unknown) => {
      log.error('Failed to publish token.access.issued event', { action: 'Event' }, err as Error);
    })
  );

  // Set cache control headers
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json({
    access_token: accessToken,
    token_type: dpopProof ? 'DPoP' : 'Bearer',
    expires_in: expiresIn,
    scope: grantedScope,
  });
}

async function handleAdminMachineClientCredentialsGrant(
  c: Context<{ Bindings: Env }>,
  formData: Record<string, string>
): Promise<Response> {
  const log = getLogger(c).module('TOKEN');
  const clientAssertion = formData.client_assertion;
  const clientAssertionType = formData.client_assertion_type;

  if (
    !clientAssertion ||
    clientAssertionType !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
  ) {
    return oauthError(
      c,
      'invalid_client',
      'Admin API machine access requires private_key_jwt client authentication',
      401
    );
  }

  let assertionPayload: Record<string, unknown>;
  try {
    assertionPayload = parseToken(clientAssertion);
  } catch {
    return oauthError(c, 'invalid_client', 'Invalid client_assertion format', 401);
  }

  const clientId =
    formData.client_id ||
    (typeof assertionPayload.sub === 'string' ? assertionPayload.sub : undefined);
  const clientIdValidation = validateClientId(clientId);
  if (!clientIdValidation.valid) {
    return oauthError(c, 'invalid_client', clientIdValidation.error as string, 401);
  }

  const assertionHeader = parseTokenHeader(clientAssertion) as { kid?: unknown; alg?: unknown };
  if (typeof assertionHeader.kid !== 'string' || assertionHeader.kid.length === 0) {
    return oauthError(c, 'invalid_client', 'Admin machine client_assertion must include kid', 401);
  }

  const assertionJti = assertionPayload.jti;
  const assertionIat = assertionPayload.iat;
  const assertionExp = assertionPayload.exp;
  if (typeof assertionHeader.alg !== 'string' || assertionHeader.alg.length === 0) {
    return oauthError(c, 'invalid_client', 'Admin machine client_assertion must include alg', 401);
  }
  if (typeof assertionJti !== 'string' || assertionJti.length === 0) {
    return oauthError(c, 'invalid_client', 'Admin machine client_assertion must include jti', 401);
  }
  if (typeof assertionIat !== 'number') {
    return oauthError(c, 'invalid_client', 'Admin machine client_assertion must include iat', 401);
  }
  if (typeof assertionExp !== 'number') {
    return oauthError(c, 'invalid_client', 'Admin machine client_assertion must include exp', 401);
  }
  const assertionNowEpoch = Math.floor(Date.now() / 1000);
  if (assertionIat > assertionNowEpoch + 60 || assertionExp <= assertionIat) {
    return oauthError(c, 'invalid_client', 'Admin machine client_assertion timing is invalid', 401);
  }
  if (assertionExp - assertionNowEpoch > 300) {
    return oauthError(
      c,
      'invalid_client',
      'Admin machine client_assertion lifetime must be 5 minutes or less',
      401
    );
  }

  let adminAdapter: DatabaseAdapter;
  try {
    adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-machine-access');
  } catch (error) {
    log.error('Admin machine database is not configured', {}, error as Error);
    return oauthError(c, 'server_error', 'Admin machine access is not configured', 500);
  }

  const machineRepo = new AdminMachineAccessRepository(adminAdapter);
  const machineCredential = await machineRepo.findCredentialForClient(
    clientId!,
    assertionHeader.kid
  );
  if (!machineCredential) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  const { principal, credential } = machineCredential;
  const nowMs = Date.now();
  if (principal.status !== 'active') {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }
  if (credential.status !== 'active' && credential.status !== 'rotating') {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }
  if (assertionHeader.alg !== credential.alg) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }
  if (credential.notBefore !== null && credential.notBefore > nowMs) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }
  if (credential.expiresAt !== null && credential.expiresAt <= nowMs) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }

  let publicJwk: Record<string, unknown>;
  try {
    publicJwk = JSON.parse(credential.publicJwkJson) as Record<string, unknown>;
  } catch {
    log.error('Admin machine credential has invalid public JWK JSON', {
      credentialId: credential.id,
    });
    return oauthError(c, 'server_error', 'Admin machine credential is invalid', 500);
  }

  const assertionValidation = await validateClientAssertion(
    clientAssertion,
    `${getRequestIssuer(c)}/token`,
    {
      client_id: principal.clientId,
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: {
        keys: [
          {
            ...publicJwk,
            kid: credential.kid,
            alg: credential.alg,
          },
        ],
      },
    } as ClientMetadata,
    { acceptIssuerIdAsAudience: false }
  );
  if (!assertionValidation.valid) {
    log.error('Admin machine assertion validation failed', {
      credentialId: credential.id,
      errorDescription: assertionValidation.error_description,
    });
    return oauthError(c, 'invalid_client', 'Client assertion validation failed', 401);
  }

  const jtiRecorded = await machineRepo.recordAssertionJti({
    clientId: principal.clientId,
    credentialId: credential.id,
    jti: assertionJti,
    expiresAt: assertionExp,
  });
  if (!jtiRecorded) {
    return oauthError(c, 'invalid_client', 'Client assertion replay detected', 401);
  }

  const requestedScopes = splitScope(formData.scope);
  if (requestedScopes.length === 0) {
    return oauthError(c, 'invalid_scope', 'Admin API machine access requires scope', 400);
  }
  if (includesWalletOnlyScope(requestedScopes)) {
    return oauthError(c, 'invalid_scope', WALLET_ONLY_SCOPE_REFUSAL, 400);
  }

  // What the token carries is decided on one snapshot of the principal, the credential and their
  // permissions and tenant scopes. Read one by one, a change in between could give a combination
  // that was never stored (the permissions of one state with the scope of the next). Whether the
  // principal and the credential are still usable is taken from the same snapshot.
  const snapshot = await machineRepo.loadMachineGrantSnapshot(principal.id, credential.id);
  const snapshotNowMs = Date.now();
  if (
    !snapshot ||
    snapshot.principal.status !== 'active' ||
    (snapshot.credential.status !== 'active' && snapshot.credential.status !== 'rotating') ||
    (snapshot.credential.notBefore !== null && snapshot.credential.notBefore > snapshotNowMs) ||
    (snapshot.credential.expiresAt !== null && snapshot.credential.expiresAt <= snapshotNowMs)
  ) {
    return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
  }
  const grantedScopes = intersectScopes(requestedScopes, snapshot.permissions);
  if (grantedScopes.length === 0) {
    return oauthError(
      c,
      'invalid_scope',
      'None of the requested scopes are allowed for this machine client',
      400
    );
  }

  const tenantScope = snapshot.tenantScope;

  const adminSigningTenantId = getDefaultTenantId(c.env);
  let privateKey: CryptoKey;
  let keyId: string;
  try {
    const signingKey = await getSigningKeyFromKeyManager(c.env, adminSigningTenantId);
    privateKey = signingKey.privateKey;
    keyId = signingKey.kid;
  } catch (error) {
    log.error('Failed to get signing key from KeyManager', {}, error as Error);
    return oauthError(c, 'server_error', 'Failed to load signing key', 500);
  }

  // The lifetime comes from the snapshot, like everything else the token carries: the first
  // lookup may be from before a rotation or a change of the principal.
  let expiresIn = Math.min(snapshot.principal.tokenTtlSeconds, 900);
  const dpopProof = extractDPoPProof(c.req.raw.headers);
  let dpopJkt: string | undefined;
  if (dpopProof) {
    const dpopValidation = await validateDPoPProof(
      dpopProof,
      c.req.method,
      c.req.url,
      undefined,
      c.env,
      principal.clientId,
      getTenantIdFromContext(c)
    );
    if (!dpopValidation.valid || !dpopValidation.jkt) {
      return dpopValidationErrorResponse(c, dpopValidation, {
        fallbackDescription: 'DPoP validation failed',
      });
    }
    dpopJkt = dpopValidation.jkt;
  }
  const accessTokenClaims: Record<string, unknown> = {
    iss: getRequestIssuer(c),
    sub: `machine:${principal.id}`,
    aud: ADMIN_API_AUDIENCE,
    azp: principal.clientId,
    client_id: principal.clientId,
    actor_type: 'machine',
    actor_id: principal.id,
    credential_id: credential.id,
    client_auth_method: 'private_key_jwt',
    credential_strength: 'asymmetric_key',
    sender_constrained: dpopJkt !== undefined,
    scope: grantedScopes.join(' '),
    tenant_scope: tenantScope,
    signing_tenant_id: adminSigningTenantId,
    ...(dpopJkt ? { cnf: { jkt: dpopJkt } } : {}),
  };

  let accessToken: string;
  let accessTokenJti = '';
  try {
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, adminSigningTenantId);
    if (snapshot.credential.expiresAt !== null) {
      // Keep an issued bearer token strictly inside the credential's hard
      // lifetime. The one-second margin accounts for JWT NumericDate rounding
      // between this calculation and createAccessToken's own clock read.
      const remainingCredentialLifetimeSeconds =
        Math.floor((snapshot.credential.expiresAt - Date.now()) / 1000) - 1;
      if (remainingCredentialLifetimeSeconds < 1) {
        return oauthError(c, 'invalid_client', 'Client authentication failed', 401);
      }
      expiresIn = Math.min(expiresIn, remainingCredentialLifetimeSeconds);
    }
    const result = await createAccessToken(
      accessTokenClaims,
      privateKey,
      keyId,
      expiresIn,
      regionAwareJti,
      { tokenFamily: c.env }
    );
    accessToken = result.token;
    accessTokenJti = result.jti;
  } catch (error) {
    log.error('Failed to create Admin API machine access token', {}, error as Error);
    return oauthError(c, 'server_error', 'Failed to create access token', 500);
  }

  c.executionCtx.waitUntil(
    machineRepo
      .updateCredentialLastUsed({
        credentialId: credential.id,
        ipAddress: c.req.header('CF-Connecting-IP') ?? null,
        userAgent: c.req.header('User-Agent') ?? null,
      })
      .catch((error: unknown) => {
        log.warn('Failed to update Admin machine credential last-used metadata', {
          credentialId: credential.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
  );

  const nowEpoch = Math.floor(Date.now() / 1000);
  c.executionCtx.waitUntil(
    publishEvent(c, {
      type: TOKEN_EVENTS.ACCESS_ISSUED,
      tenantId: getTenantIdFromContext(c),
      data: {
        jti: accessTokenJti,
        clientId: principal.clientId,
        userId: `machine:${principal.id}`,
        scopes: grantedScopes,
        expiresAt: nowEpoch + expiresIn,
        grantType: 'client_credentials',
      } satisfies TokenEventData,
    }).catch((error: unknown) => {
      log.error('Failed to publish token.access.issued event', {}, error as Error);
    })
  );

  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');

  return c.json({
    access_token: accessToken,
    token_type: dpopJkt ? 'DPoP' : 'Bearer',
    expires_in: expiresIn,
    scope: grantedScopes.join(' '),
  });
}
