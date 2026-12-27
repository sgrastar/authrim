import { readWebAuthnRelatedOrigins } from '@authrim/ar-lib-core/utils/webauthn-related-origins';
import {
  clientEnableBlockers,
  requiresClientConfigurationValidation,
} from './client-configuration';
import {
  classifyClientTrustTransition,
  clientApprovalSummary,
  clientTrustSettings,
  clientTrustDigest,
  clientTrustPolicy,
  requireClientTrustStepUp,
} from './client-trust';
import {
  adminClientAdvancedSchema,
  adminClientUpdateEnvelopeSchema,
  clientKeySettingsProblem,
  storedClientKeySettingsProblem,
} from './admin-client-advanced';
import { publicJwkSet } from './routes/policy/client-key-redaction';
import { runLiteGuardedWrite } from './lite-mode-guard';
import { validatePairwiseClientMetadata } from './pairwise-client-validation';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Context } from 'hono';
import type { AdminSignInRowChange, Env } from '@authrim/ar-lib-core';
import {
  getTenantIdFromContext,
  createAuthContextFromHono,
  createErrorResponse,
  createCompatibilityErrorResponse,
  AR_ERROR_CODES,
  validateAllowedOrigins,
  getLogger,
  hashClientSecret,
  publishEvent,
  CLIENT_EVENTS,
  type ClientEventData,
  invalidateClientCache,
  invalidateClientCacheOnDelete,
  putClient,
  buildKVKey,
  GRANT_TYPES,
  clientOriginReplacementStatements,
  getWebOriginRegistry,
  replaceWebOriginRegistry,
  validateWebOriginRegistryPayload,
  invalidateWebOriginRegistryCache,
  type WebOriginRegistryDocument,
  type WebOriginRegistryWritePayload,
  DEFAULT_ASC_ALLOWED_TRANSFORMED_CLAIMS,
  normalizeRegistryInput,
  type CreateClientInput,
  clientRowForCreate,
  type UpdateClientInput,
  requireAdminDatabaseAdapter,
  validateOidcMappingSetReference,
  type DatabaseAdapter,
  type InformationReleaseConsentSetting,
  parseInformationReleaseConsentSetting,
  readInformationReleaseConsentSetting,
  type ClaimReleasePolicy,
  buildContractKey,
  resolveTokenExchangeCeilingRefusal,
  IAL_LEVELS,
  type IAL,
  type AdminAuthContext,
  markIdempotentResponseRetryable,
} from '@authrim/ar-lib-core';
import {
  parseClientStringArray,
  isCharArrayLike,
  logSanitizedError,
  getErrorDetailsForResponse,
  scheduleAdminAuditLog,
  toMilliseconds,
} from './admin-shared';
import {
  disableTenantDiscoveryAliasDirectoryIfPublished,
  assertTenantDiscoveryAliasDirectoryWritable,
  ensureActiveTenantDiscoveryAliasDirectory,
  prepareTenantDiscoveryAliasDirectory,
  resolveTenantDiscoveryAliasDirectoryInput,
} from './tenant-alias-directory';
import { lookupRegistryPropagationError } from './account-directory-errors';
import { refuseIDTokenSigningAlgorithm } from './id-token-signing-policy';
import { OIDC_SIGNING_ALGORITHMS } from '@authrim/ar-lib-core/utils/oidc-signing';
import { REDIRECT_URI_POLICY_DESCRIPTION, redirectUriRefusedByPolicy } from './redirect-uri-policy';
import {
  abortIdentityMappingLevelHistory,
  finalizeIdentityMappingLevelHistoryFromReceipt,
  identityMappingLevelHistoryChoicesEqual,
  normalizeIdentityMappingLevelHistoryChoice,
  prepareIdentityMappingLevelHistory,
  type IdentityMappingLevelHistoryRow,
} from '@authrim/ar-lib-core/services/identity-mapping-level-history';
import {
  ackIdentityMappingClientHistoryReceipt,
  readIdentityMappingClientHistoryReceipt,
} from '@authrim/ar-lib-core/services/identity-mapping-client-history-receipt';
import { runTenantBackupCoveredMutation } from './tenant-backup-writer';
import { requireAdminStepUp } from './admin-step-up-gate';
import { isSystemManagedClient } from './system-managed-clients';
import { recordAdminOperationAudit } from './admin-operation-audit';
import {
  AdminDirectoryFenceLostError,
  adminDirectoryAuditCoCommitEnabled,
  runAdminDirectoryAuditedWrite,
  type AdminDirectoryMarker,
} from './admin-directory-audited-mutation';
import { changeWouldStopSignInBody, judgeSignInChange } from './aws-admin-settings-save-guard';

/** Another judged write was made at the same moment, so this one was not: it may be sent again. */
const SIGN_IN_CHANGE_CONFLICT = { error: 'conflict', reason: 'version_conflict' } as const;

/** The rows a tenant signs in with, as a client update changes them. */
function clientUpdateSignInChanges(input: {
  tenantId: string;
  clientId: string;
  update: UpdateClientInput;
  mappingChanged: boolean;
  origins: ReturnType<typeof normalizeRegistryInput> | undefined;
}): AdminSignInRowChange[] {
  const { update, origins } = input;
  const where = { tenant_id: input.tenantId, client_id: input.clientId };
  const json = (value: unknown) => (value ? JSON.stringify(value) : null);
  const set = {
    ...(update.enabled === undefined ? {} : { enabled: update.enabled ? 1 : 0 }),
    ...(update.application_type === undefined ? {} : { application_type: update.application_type }),
    ...(update.allowed_channels === undefined
      ? {}
      : { allowed_channels: json(update.allowed_channels) }),
    ...(input.mappingChanged ? { identity_mapping: json(update.identity_mapping) } : {}),
  };
  return [
    ...(Object.keys(set).length ? [{ table: 'oauth_clients' as const, where, set }] : []),
    ...(origins === undefined
      ? []
      : [
          { table: 'web_origin_registry' as const, where, delete: true as const },
          ...origins.map((entry) => ({
            table: 'web_origin_registry' as const,
            insert: {
              ...where,
              origin: entry.origin,
              handoff_allowed: entry.handoff_allowed === false ? 0 : 1,
              is_active: 1,
            },
          })),
        ]),
  ];
}

/** The adapter's answer when a batch statement's `expectedRowsAffected` did not hold (rolled back). */
const BATCH_ROWS_AFFECTED_MISMATCH = 'database_batch_rows_affected_mismatch';

/**
 * The client delete with its directory audit marker in one Core batch, and nothing else: the
 * client's configuration was checked before the intent (adminClientDeleteHandler), and the
 * discovery alias is disabled by the action's follow-up once the Core database has decided
 * (admin-directory-audited-mutation.ts), so a delete that fails leaves the client and its alias
 * as they were. The marker is selected from the client row before the DELETE removes it; each
 * statement must write exactly one row, or the batch rolls back:
 *
 * - SQLite (one writer): the two statements run with nothing in between, so the marker exists
 *   exactly when the row did, and the DELETE then removes it.
 * - PostgreSQL READ COMMITTED: the marker's INSERT ... SELECT reads the row as committed when it
 *   starts and does not lock it. A concurrent delete that commits after that leaves this DELETE
 *   (which waits for that row lock, then re-reads) with no row: one row expected, the batch fails
 *   and the marker rolls back with it. One that committed before leaves no marker row: the batch
 *   fails too. So a marker commits only with the DELETE that removed the row.
 *
 * A client gone before the batch is `applied: false` (answered 404 by the handler).
 */
async function deleteClientWithDirectoryMarker(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string,
  marker: AdminDirectoryMarker
): Promise<{ value: boolean; applied: boolean }> {
  const authCtx = createAuthContextFromHono(c, tenantId);
  const { statement } = marker({
    table: 'oauth_clients',
    where: 'tenant_id = ? AND client_id = ?',
    params: [tenantId, clientId],
  });
  try {
    await authCtx.coreAdapter.batch([
      { ...statement, expectedRowsAffected: 1 },
      {
        sql: 'DELETE FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
        params: [tenantId, clientId],
        expectedRowsAffected: 1,
      },
    ]);
  } catch (error) {
    if (error instanceof Error && error.message === BATCH_ROWS_AFFECTED_MISMATCH)
      return { value: false, applied: false };
    throw error;
  }
  return { value: true, applied: true };
}

type AdminClientApplicationType = 'web' | 'native' | 'spa' | 'service';
type AdminBrowserPublicClientMode = 'strict' | 'cookie_fallback';
type AdminBrowserRefreshTokenPolicy = 'disabled' | 'dpop_bound';
type AdminClientChannel = 'browser' | 'native' | 'server';
type AdminTokenEndpointAuthMethod =
  | 'none'
  | 'client_secret_basic'
  | 'client_secret_post'
  | 'private_key_jwt';

interface AdminOIDCIdentityMappingSelector {
  /** `none`: the app takes no mapping, whatever the tenant's and the platform's defaults say. */
  mode?: 'none';
  fieldMappingSetId?: string;
  fieldMappingVersionId?: string;
  destinationNamespace?: string;
  sourceProfileId?: string;
  destinationProfileId?: string;
}

const VALID_DELEGATION_MODES = new Set(['none', 'delegation', 'impersonation']);
const VALID_APPLICATION_TYPES = new Set<AdminClientApplicationType>([
  'web',
  'native',
  'spa',
  'service',
]);
const VALID_BROWSER_PUBLIC_CLIENT_MODES = new Set<AdminBrowserPublicClientMode>([
  'strict',
  'cookie_fallback',
]);
const VALID_BROWSER_REFRESH_TOKEN_POLICIES = new Set<AdminBrowserRefreshTokenPolicy>([
  'disabled',
  'dpop_bound',
]);
// The IALs of NIST SP 800-63A; the service's own list, so the API accepts what runtime enforces.
const VALID_MINIMUM_IALS = new Set<IAL>(IAL_LEVELS);
const VALID_CLIENT_CHANNELS = new Set<AdminClientChannel>(['browser', 'native', 'server']);
const VALID_CLAIM_RELEASE_POLICIES = new Set<ClaimReleasePolicy>([
  'scope_required',
  'claims_allowed',
  'forbidden',
]);
const VALID_ASC_TRANSFORMED_CLAIMS = new Set(DEFAULT_ASC_ALLOWED_TRANSFORMED_CLAIMS);
const VALID_GRANT_TYPES = new Set([
  GRANT_TYPES.AUTHORIZATION_CODE,
  GRANT_TYPES.REFRESH_TOKEN,
  GRANT_TYPES.CLIENT_CREDENTIALS,
  GRANT_TYPES.DEVICE_CODE,
  GRANT_TYPES.CIBA,
  GRANT_TYPES.TOKEN_EXCHANGE,
]);
const VALID_TOKEN_ENDPOINT_AUTH_METHODS = new Set<AdminTokenEndpointAuthMethod>([
  'none',
  'client_secret_basic',
  'client_secret_post',
  'private_key_jwt',
]);
const VALID_ID_TOKEN_SIGNING_ALGORITHMS = new Set<string>(OIDC_SIGNING_ALGORITHMS);
const VALID_USERINFO_SIGNING_ALGORITHMS = new Set<string>(['none', ...OIDC_SIGNING_ALGORITHMS]);
const UNSUPPORTED_LEGACY_CLIENT_FIELDS = new Set([
  'app_suite',
  'trust_group_id',
  'allow_cross_client_native_sso',
]);

async function deleteKvPrefix(kv: KVNamespace | undefined, prefix: string): Promise<void> {
  if (!kv) return;
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor, limit: 1000 });
    for (let offset = 0; offset < page.keys.length; offset += 25) {
      await samlDrAll(page.keys.slice(offset, offset + 25).map(({ name }) => kv.delete(name)));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

async function deleteClientOwnedConfiguration(
  env: Env,
  tenantId: string,
  clientId: string
): Promise<void> {
  // Where the deployment keeps a client's configuration elsewhere, its own port deletes it.
  if (env.CLIENT_OWNED_CONFIGURATION) {
    await env.CLIENT_OWNED_CONFIGURATION.deleteClientConfiguration(tenantId, clientId);
    return;
  }
  await samlDrAll([
    deleteKvPrefix(env.SETTINGS, `settings:client:${tenantId}:${clientId}:`),
    env.AUTHRIM_CONFIG?.delete(buildContractKey(env, 'client', tenantId, clientId)),
  ]);
}

async function deleteClientAndOwnedPolicy(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string
): Promise<boolean> {
  const authCtx = createAuthContextFromHono(c, tenantId);
  if (!(await authCtx.repositories.client.exists(clientId))) return false;

  await disableTenantDiscoveryAliasDirectoryIfPublished(
    c.env,
    await resolveTenantDiscoveryAliasDirectoryInput(c.env, {
      tenantId,
      aliasKind: 'client_id',
      aliasValue: clientId,
    })
  );

  // Delete remote configuration first so a transient failure leaves the client retriable.
  await deleteClientOwnedConfiguration(c.env, tenantId, clientId);
  const result = await authCtx.coreAdapter.execute(
    'DELETE FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
    [tenantId, clientId]
  );
  return result.rowsAffected > 0;
}

function validateOptionalStringArrayField(
  value: unknown,
  field: string
): { ok: true; value: string[] | null | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    return { ok: false, error: `${field} must be an array of strings` };
  }
  if (isCharArrayLike(value)) {
    return {
      ok: false,
      error: `${field} appears malformed. Send full values, not character arrays.`,
    };
  }
  return { ok: true, value };
}

function validateOptionalScopeArrayField(
  value: unknown,
  field: string
): { ok: true; value: string[] | null | undefined } | { ok: false; error: string } {
  const validation = validateOptionalStringArrayField(value, field);
  if (!validation.ok || validation.value === undefined || validation.value === null) {
    return validation;
  }
  if (validation.value.length > 100) {
    return { ok: false, error: `${field} must contain at most 100 scopes` };
  }
  const normalized = validation.value.map((scope) => scope.trim());
  if (normalized.some((scope) => scope.length === 0 || scope.length > 256 || /\s/u.test(scope))) {
    return {
      ok: false,
      error: `${field} must contain non-empty scope tokens without whitespace`,
    };
  }
  if (new Set(normalized).size !== normalized.length) {
    return { ok: false, error: `${field} must not contain duplicate scopes` };
  }
  return { ok: true, value: normalized };
}

function findUnsupportedLegacyClientField(body: Record<string, unknown>): string | null {
  for (const field of UNSUPPORTED_LEGACY_CLIENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      return field;
    }
  }
  return null;
}

function validateOptionalStringField(
  value: unknown,
  field: string
): { ok: true; value: string | null | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: `${field} must be a string or null` };
  }
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function validateOptionalEnumField<T extends string>(
  value: unknown,
  field: string,
  validValues: Set<T>
): { ok: true; value: T | null | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string' || !validValues.has(value as T)) {
    return {
      ok: false,
      error: `${field} must be one of ${Array.from(validValues).join(', ')}`,
    };
  }
  return { ok: true, value: value as T };
}

/**
 * minimum_ial: absent leaves it, null removes it, IAL1 to IAL3 sets it. An empty string is refused
 * rather than read as null, so a stray empty value can never remove a client's minimum.
 */
function validateMinimumIal(
  value: unknown
): { ok: true; value: IAL | null | undefined } | { ok: false; error: string } {
  if (value === '') {
    return {
      ok: false,
      error: `minimum_ial must be one of ${IAL_LEVELS.join(', ')}, or null to remove it`,
    };
  }
  return validateOptionalEnumField(value, 'minimum_ial', VALID_MINIMUM_IALS);
}

function validateOptionalBooleanField(
  value: unknown,
  field: string
): { ok: true; value: boolean | null | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'boolean') {
    return { ok: false, error: `${field} must be a boolean or null` };
  }
  return { ok: true, value };
}

function validateOptionalStrictBooleanField(
  value: unknown,
  field: string
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== 'boolean') {
    return { ok: false, error: `${field} must be a boolean` };
  }
  return { ok: true, value };
}

function isLoopbackRedirectHost(hostname: string): boolean {
  // URL.hostname writes an IPv6 address in brackets.
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

/**
 * A response refusing redirect URIs the tenant's policy does not allow (security.https_redirect_only,
 * as authorize applies it), or null.
 */
/**
 * An Agent Access connection (agent:* scopes): it signs in through the Admin Agent OAuth flow,
 * which takes a loopback redirect as a local MCP client's (RFC 8252), not through authorize.
 */
function isAgentAccessConnection(...scopeSources: unknown[]): boolean {
  return scopeSources.some((source) =>
    (Array.isArray(source) ? source : typeof source === 'string' ? source.split(/\s+/u) : []).some(
      // As the scope validation will read it (trimmed).
      (scope) => typeof scope === 'string' && scope.trim().startsWith('agent:')
    )
  );
}

async function redirectUriPolicyResponse(
  c: Context<{ Bindings: Env }>,
  input: {
    redirectUris: readonly string[] | undefined;
    applicationType: unknown;
    clientId?: string;
  }
): Promise<Response | null> {
  let refused: string | null;
  try {
    refused = await redirectUriRefusedByPolicy(c.env, getTenantIdFromContext(c), input);
  } catch (error) {
    getLogger(c)
      .module('ADMIN-CLIENT')
      .error('Redirect URI policy could not be read', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Redirect URI policy is unavailable' },
      503
    );
  }
  return refused
    ? c.json(
        {
          error: 'invalid_request',
          error_description: `${REDIRECT_URI_POLICY_DESCRIPTION}: ${refused}`,
        },
        400
      )
    : null;
}

export function validateRedirectUriList(
  value: unknown,
  field: string,
  required: boolean
): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (value === undefined && !required) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(value) || (required && value.length === 0)) {
    return {
      ok: false,
      error: required
        ? `${field} is required and must be a non-empty array`
        : `${field} must be an array`,
    };
  }
  if (value.some((uri) => typeof uri !== 'string')) {
    return { ok: false, error: `${field} must contain valid URI strings` };
  }
  if (isCharArrayLike(value)) {
    return { ok: false, error: `${field} appears malformed. Send full URI values.` };
  }

  for (const uri of value) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      return { ok: false, error: `Invalid redirect_uri: ${uri}` };
    }
    if (parsed.hash) {
      return { ok: false, error: `${field} must not contain fragment identifiers` };
    }
    if (
      parsed.protocol !== 'https:' &&
      !(parsed.protocol === 'http:' && isLoopbackRedirectHost(parsed.hostname))
    ) {
      return {
        ok: false,
        error: `${field} must use HTTPS except for loopback development callbacks`,
      };
    }
  }

  return { ok: true, value };
}

function validateGrantTypes(
  value: unknown,
  field: string,
  defaultValue?: string[]
): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: defaultValue };
  }
  if (!Array.isArray(value) || value.some((grantType) => typeof grantType !== 'string')) {
    return { ok: false, error: `${field} must be an array of strings` };
  }
  if (value.length === 0) {
    return { ok: false, error: `${field} must be a non-empty array` };
  }
  if (isCharArrayLike(value)) {
    return {
      ok: false,
      error: `${field} appears malformed. Send grant type values like authorization_code, not character arrays.`,
    };
  }

  for (const grantType of value) {
    if (!VALID_GRANT_TYPES.has(grantType)) {
      return { ok: false, error: `Unsupported grant_type: ${grantType}` };
    }
  }

  return { ok: true, value };
}

function validateTokenEndpointAuthMethod(
  value: unknown,
  field: string,
  defaultValue?: AdminTokenEndpointAuthMethod
): { ok: true; value: AdminTokenEndpointAuthMethod | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: defaultValue };
  }
  if (
    typeof value !== 'string' ||
    !VALID_TOKEN_ENDPOINT_AUTH_METHODS.has(value as AdminTokenEndpointAuthMethod)
  ) {
    return {
      ok: false,
      error: `${field} must be one of ${Array.from(VALID_TOKEN_ENDPOINT_AUTH_METHODS).join(', ')}`,
    };
  }
  return { ok: true, value: value as AdminTokenEndpointAuthMethod };
}

function validateOptionalChannelArrayField(
  value: unknown,
  field: string
): { ok: true; value: AdminClientChannel[] | null | undefined } | { ok: false; error: string } {
  const validation = validateOptionalStringArrayField(value, field);
  if (!validation.ok) {
    return validation;
  }
  if (validation.value === undefined || validation.value === null) {
    return { ok: true, value: validation.value };
  }
  const invalid = validation.value.find(
    (channel) => !VALID_CLIENT_CHANNELS.has(channel as AdminClientChannel)
  );
  if (invalid) {
    return {
      ok: false,
      error: `${field} must contain only browser, native, server`,
    };
  }
  return {
    ok: true,
    value: validation.value as AdminClientChannel[],
  };
}

function validateOptionalClaimsParameterPolicyField(
  value: unknown,
  field: string
):
  | { ok: true; value: Record<string, ClaimReleasePolicy> | null | undefined }
  | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `${field} must be an object or null` };
  }

  const policy: Record<string, ClaimReleasePolicy> = {};
  for (const [claim, policyValue] of Object.entries(value as Record<string, unknown>)) {
    const normalizedClaim = claim.trim();
    if (!normalizedClaim) {
      return { ok: false, error: `${field} claim names must be non-empty strings` };
    }
    if (
      typeof policyValue !== 'string' ||
      !VALID_CLAIM_RELEASE_POLICIES.has(policyValue as ClaimReleasePolicy)
    ) {
      return {
        ok: false,
        error: `${field}.${claim} must be one of scope_required, claims_allowed, forbidden`,
      };
    }
    policy[normalizedClaim] = policyValue as ClaimReleasePolicy;
  }

  return { ok: true, value: policy };
}

export function validateOptionalIdentityMappingSelectorField(
  value: unknown,
  field: string
):
  | { ok: true; value: AdminOIDCIdentityMappingSelector | null | undefined }
  | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `${field} must be an object or null` };
  }

  const source = value as Record<string, unknown>;
  const selector: AdminOIDCIdentityMappingSelector = {};
  if (source.mode !== undefined && source.mode !== null) {
    // The explicit opt-out: the whole choice. A Mapping Set beside it would be two answers.
    if (source.mode !== 'none') {
      return { ok: false, error: `${field}.mode must be "none"` };
    }
    const beside = [
      'fieldMappingSetId',
      'fieldMappingVersionId',
      'destinationNamespace',
      'sourceProfileId',
      'destinationProfileId',
      'policySetId',
      'policyVersionId',
    ].find((key) => {
      const raw = source[key];
      return raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '');
    });
    if (beside) {
      return {
        ok: false,
        error: `${field}.mode "none" cannot be combined with ${field}.${beside}`,
      };
    }
    return { ok: true, value: { mode: 'none' } };
  }
  // A selector of the older kind (a Destination Profile and no Mapping Set) is not a choice: the
  // release fails for an app that holds one, so it is not saved, whatever the spelling.
  if (source.destination_profile_id !== undefined && source.destination_profile_id !== null) {
    return {
      ok: false,
      error: `${field}.destination_profile_id is not accepted; name a Mapping Set (fieldMappingSetId) or use { "mode": "none" }`,
    };
  }
  for (const key of [
    'fieldMappingSetId',
    'fieldMappingVersionId',
    'destinationNamespace',
    'sourceProfileId',
    'destinationProfileId',
  ] as const) {
    const raw = source[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    if (typeof raw !== 'string') {
      return { ok: false, error: `${field}.${key} must be a string` };
    }
    const trimmed = raw.trim();
    if (trimmed) {
      selector[key] = trimmed;
    }
  }

  const legacyFieldMappingSetId = source.policySetId;
  const legacyFieldMappingVersionId = source.policyVersionId;
  if (legacyFieldMappingSetId !== undefined && typeof legacyFieldMappingSetId !== 'string') {
    return { ok: false, error: `${field}.policySetId must be a string` };
  }
  if (
    legacyFieldMappingVersionId !== undefined &&
    typeof legacyFieldMappingVersionId !== 'string'
  ) {
    return { ok: false, error: `${field}.policyVersionId must be a string` };
  }
  if (!selector.fieldMappingSetId && typeof legacyFieldMappingSetId === 'string') {
    selector.fieldMappingSetId = legacyFieldMappingSetId.trim() || undefined;
  }
  if (!selector.fieldMappingVersionId && typeof legacyFieldMappingVersionId === 'string') {
    selector.fieldMappingVersionId = legacyFieldMappingVersionId.trim() || undefined;
  }

  return { ok: true, value: Object.keys(selector).length > 0 ? selector : null };
}

function validateOptionalAscAllowedTransformedClaimsField(
  value: unknown,
  field: string
): { ok: true; value: string[] | null | undefined } | { ok: false; error: string } {
  const validation = validateOptionalStringArrayField(value, field);
  if (!validation.ok) {
    return validation;
  }
  if (validation.value === undefined || validation.value === null) {
    return { ok: true, value: validation.value };
  }

  const invalid = validation.value.find((claim) => !VALID_ASC_TRANSFORMED_CLAIMS.has(claim));
  if (invalid) {
    return {
      ok: false,
      error: `${field} contains unsupported transformed claim: ${invalid}`,
    };
  }

  return { ok: true, value: validation.value };
}

function parseClaimsParameterPolicyField(
  value: unknown
): Record<string, ClaimReleasePolicy> | null {
  let current = value;
  if (typeof current === 'string') {
    const trimmed = current.trim();
    if (!trimmed) {
      return null;
    }
    try {
      current = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (typeof current !== 'object' || current === null || Array.isArray(current)) {
    return null;
  }

  const policy: Record<string, ClaimReleasePolicy> = {};
  for (const [claim, policyValue] of Object.entries(current as Record<string, unknown>)) {
    if (
      typeof policyValue === 'string' &&
      VALID_CLAIM_RELEASE_POLICIES.has(policyValue as ClaimReleasePolicy)
    ) {
      policy[claim] = policyValue as ClaimReleasePolicy;
    }
  }
  return Object.keys(policy).length > 0 ? policy : null;
}

function parseIdentityMappingSelectorField(
  value: unknown
): AdminOIDCIdentityMappingSelector | null {
  let current = value;
  if (typeof current === 'string') {
    const trimmed = current.trim();
    if (!trimmed) {
      return null;
    }
    try {
      current = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const validation = validateOptionalIdentityMappingSelectorField(current, 'identity_mapping');
  return validation.ok ? (validation.value ?? null) : null;
}

/** Why an app's Mapping Set choice cannot be saved, as the response that says so. */
interface IdentityMappingSelectorProblem {
  status: 400 | 404 | 503;
  error: 'invalid_request' | 'not_found' | 'temporarily_unavailable';
  description: string;
}

async function validateOIDCIdentityMappingSelector(
  env: Env,
  tenantId: string,
  selector: AdminOIDCIdentityMappingSelector | null | undefined
): Promise<IdentityMappingSelectorProblem | null> {
  if (selector === undefined || selector === null) return null;
  // The opt-out names no Mapping Set, so there is nothing to check.
  if (selector.mode === 'none') return null;
  if (!selector.fieldMappingSetId) {
    return {
      status: 400,
      error: 'invalid_request',
      description: 'identity_mapping.fieldMappingSetId is required',
    };
  }

  let adminAdapter: DatabaseAdapter | null = null;
  try {
    adminAdapter = requireAdminDatabaseAdapter(env, 'oidc-client-identity-mapping');
  } catch {
    // Left null: the shared check answers `admin_database_unavailable`.
  }
  // The same check as the tenant's and the platform's default Mapping Set. The platform's own sets
  // may be chosen too: the release of claims reads a set under its owner.
  const result = await validateOidcMappingSetReference({
    adminAdapter,
    contextTenantId: tenantId,
    scope: 'client',
    setId: selector.fieldMappingSetId,
    versionId: selector.fieldMappingVersionId,
  });
  if (result.ok) return null;
  switch (result.code) {
    case 'set_missing':
      return {
        status: 404,
        error: 'not_found',
        description:
          'identity_mapping.fieldMappingSetId does not reference a Mapping Set available to this tenant',
      };
    case 'set_inactive':
      return {
        status: 400,
        error: 'invalid_request',
        description:
          'identity_mapping.fieldMappingSetId must reference an active compiled Mapping Set',
      };
    case 'destination_profile_invalid':
      return {
        status: 400,
        error: 'invalid_request',
        description:
          'The active Mapping Set must reference exactly one active OIDC Destination Profile',
      };
    case 'platform_set_unsafe':
      return { status: 400, error: 'invalid_request', description: result.message };
    default:
      return {
        status: 503,
        error: 'temporarily_unavailable',
        description:
          'Unable to validate identity_mapping against the active Mapping Set; try again',
      };
  }
}

function validateOptionalInformationReleaseConsentField(
  value: unknown
): { ok: true; value?: InformationReleaseConsentSetting } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  const parsed = parseInformationReleaseConsentSetting(value);
  return parsed.ok ? { ok: true, value: parsed.setting } : { ok: false, error: parsed.error };
}

function validateWebOriginRegistryField(
  value: unknown
): { ok: true; value: WebOriginRegistryWritePayload | undefined } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: { origins: [] } };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'web_origin_registry must be an object or null' };
  }

  const payload = value as { origins?: unknown };
  if (!Array.isArray(payload.origins)) {
    return { ok: false, error: 'web_origin_registry.origins must be an array' };
  }

  for (const originEntry of payload.origins) {
    if (typeof originEntry === 'string') {
      continue;
    }
    if (typeof originEntry !== 'object' || originEntry === null || Array.isArray(originEntry)) {
      return {
        ok: false,
        error: 'web_origin_registry.origins entries must be origin strings or objects',
      };
    }

    const entry = originEntry as {
      origin?: unknown;
      cors?: { allowed?: unknown };
      csp?: { frame_ancestors?: unknown };
      handoff_allowed?: unknown;
      iframe_allowed?: unknown;
      environment?: unknown;
    };
    if (typeof entry.origin !== 'string') {
      return { ok: false, error: 'web_origin_registry origin object requires origin string' };
    }
    if (entry.cors?.allowed !== undefined && typeof entry.cors.allowed !== 'boolean') {
      return { ok: false, error: 'web_origin_registry.cors.allowed must be boolean' };
    }
    if (
      entry.csp?.frame_ancestors !== undefined &&
      (!Array.isArray(entry.csp.frame_ancestors) ||
        entry.csp.frame_ancestors.some((ancestor) => typeof ancestor !== 'string'))
    ) {
      return { ok: false, error: 'web_origin_registry.csp.frame_ancestors must be string[]' };
    }
    if (entry.handoff_allowed !== undefined && typeof entry.handoff_allowed !== 'boolean') {
      return { ok: false, error: 'web_origin_registry.handoff_allowed must be boolean' };
    }
    if (entry.iframe_allowed !== undefined && typeof entry.iframe_allowed !== 'boolean') {
      return { ok: false, error: 'web_origin_registry.iframe_allowed must be boolean' };
    }
    if (
      entry.environment !== undefined &&
      entry.environment !== null &&
      typeof entry.environment !== 'string'
    ) {
      return { ok: false, error: 'web_origin_registry.environment must be string or null' };
    }
  }

  return { ok: true, value: payload as WebOriginRegistryWritePayload };
}

function webOriginRegistryFromAllowedOrigins(
  origins: string[] | undefined
): WebOriginRegistryWritePayload | undefined {
  return origins === undefined ? undefined : { origins };
}

/**
 * Create a new OAuth client.
 * POST /admin/clients
 */
/**
 * What the tenant's token exchange ceilings (tokens.exchange_delegation_enabled and
 * tokens.exchange_impersonation_enabled) mean for a client saved with token exchange on: its
 * delegation_mode cannot be used until the tenant allows it, and token exchange refuses it
 * meanwhile. This is a warning, not a validation error: clients and tenant settings are set in
 * any order (setup, tenant import), and the ceiling itself is enforced when tokens are exchanged.
 */
async function tokenExchangeCeilingWarnings(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  client: { token_exchange_allowed?: unknown; delegation_mode?: unknown }
): Promise<{ code: string; setting: string; message: string }[]> {
  if (client.token_exchange_allowed !== true && client.token_exchange_allowed !== 1) return [];
  const mode =
    typeof client.delegation_mode === 'string' && client.delegation_mode
      ? client.delegation_mode
      : 'delegation';
  const refusal = await resolveTokenExchangeCeilingRefusal(c.env, tenantId, mode);
  return refusal
    ? [
        {
          code: 'token_exchange_not_allowed_by_tenant',
          setting: refusal.setting,
          message: refusal.message,
        },
      ]
    : [];
}

export async function adminClientCreateHandler(c: Context<{ Bindings: Env }>) {
  // Until the client row is written, a failure leaves nothing behind and the request can be sent
  // again as it is.
  let clientStored = false;
  try {
    const body = await c.req.json<{
      jwks?: Record<string, unknown> | null;
      jwks_uri?: string | null;
      token_endpoint_auth_signing_alg?: string | null;
      post_logout_redirect_uris?: string[] | null;
      frontchannel_logout_uri?: string | null;
      backchannel_logout_uri?: string | null;
      frontchannel_logout_session_required?: boolean;
      backchannel_logout_session_required?: boolean;
      tls_client_certificate_bound_access_tokens?: boolean;
      enabled?: boolean;
      client_name: string;
      description?: string | null;
      redirect_uris?: string[];
      grant_types?: string[];
      response_types?: string[];
      scope?: string;
      logo_uri?: string;
      client_uri?: string;
      policy_uri?: string;
      tos_uri?: string;
      contacts?: string[];
      token_endpoint_auth_method?: string;
      subject_type?: string;
      sector_identifier_uri?: string;
      is_trusted?: boolean;
      skip_consent?: boolean;
      allow_claims_without_scope?: boolean;
      claims_parameter_policy?: Record<string, ClaimReleasePolicy> | null;
      identity_mapping?: AdminOIDCIdentityMappingSelector | null;
      information_release_consent?: InformationReleaseConsentSetting | null;
      asc_enabled?: boolean;
      asc_protected_request_required?: boolean;
      asc_sao_enabled?: boolean;
      asc_transformed_claims_enabled?: boolean;
      asc_allowed_transformed_claims?: string[] | null;
      // allowed_redirect_origins is retained for custom redirect URI compatibility.
      // web_origin_registry is the source of truth for browser handoff/CORS/iframe metadata.
      allowed_redirect_origins?: string[];
      webauthn_related_origins?: string[];
      web_origin_registry?: WebOriginRegistryWritePayload | null;
      require_pkce?: boolean;
      minimum_ial?: string | null;
      application_type?: string;
      // Admin/API "application_group" maps to the internal trust_group security boundary.
      trust_group?: string | null;
      browser_public_client_mode?: string | null;
      browser_refresh_token_policy?: string | null;
      native_sso_enabled?: boolean | null;
      native_channel_allowed?: boolean | null;
      allowed_channels?: string[] | null;
      device_secret_revoke_enabled?: boolean | null;
      device_secret_revoke_trust_groups?: string[] | null;
      device_secret_introspection_enabled?: boolean | null;
      device_secret_introspection_trust_groups?: string[] | null;
      token_exchange_allowed?: boolean;
      allowed_subject_token_clients?: string[] | null;
      allowed_token_exchange_resources?: string[] | null;
      delegation_mode?: 'none' | 'delegation' | 'impersonation';
      client_credentials_allowed?: boolean;
      allowed_scopes?: string[] | null;
      requestable_scopes?: string[] | null;
      default_scope?: string | null;
      default_audience?: string | null;
      default_resource?: string | null;
    }>();

    const envelope = adminClientUpdateEnvelopeSchema.safeParse(body);
    if (!envelope.success)
      return c.json(
        { error: 'invalid_request', error_description: envelope.error.issues[0]?.message },
        400
      );
    const advancedResult = adminClientAdvancedSchema.safeParse(body);
    if (!advancedResult.success)
      return c.json(
        { error: 'invalid_request', error_description: advancedResult.error.issues[0]?.message },
        400
      );
    const advanced = advancedResult.data;
    const unsupportedLegacyField = findUnsupportedLegacyClientField(body);
    if (unsupportedLegacyField) {
      if (unsupportedLegacyField === 'app_suite') {
        return createCompatibilityErrorResponse('legacy_app_suite_not_supported', 400);
      }

      return c.json(
        {
          error: 'invalid_request',
          error_description: `${unsupportedLegacyField} is not supported in Phase 1 runtime client configuration. Use trust_group for cross-client Native SSO.`,
        },
        400
      );
    }

    if (!body.client_name) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'client_name is required',
        },
        400
      );
    }

    const descriptionValidation = validateOptionalStringField(body.description, 'description');
    if (!descriptionValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: descriptionValidation.error,
        },
        400
      );
    }

    const redirectUrisValidation = validateRedirectUriList(
      body.redirect_uris,
      'redirect_uris',
      false
    );
    if (!redirectUrisValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: redirectUrisValidation.error,
        },
        400
      );
    }
    const createRedirectPolicy = isAgentAccessConnection(body.scope, body.requestable_scopes)
      ? null
      : await redirectUriPolicyResponse(c, {
          redirectUris: redirectUrisValidation.value,
          applicationType: body.application_type ?? 'web',
        });
    if (createRedirectPolicy) return createRedirectPolicy;

    const grantTypesValidation = validateGrantTypes(body.grant_types, 'grant_types', [
      GRANT_TYPES.AUTHORIZATION_CODE,
    ]);
    if (!grantTypesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: grantTypesValidation.error,
        },
        400
      );
    }

    const tokenEndpointAuthMethodValidation = validateTokenEndpointAuthMethod(
      body.token_endpoint_auth_method,
      'token_endpoint_auth_method',
      'client_secret_basic'
    );
    if (!tokenEndpointAuthMethodValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: tokenEndpointAuthMethodValidation.error,
        },
        400
      );
    }

    const requirePkceValidation = validateOptionalStrictBooleanField(
      body.require_pkce,
      'require_pkce'
    );
    if (!requirePkceValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: requirePkceValidation.error,
        },
        400
      );
    }

    const minimumIalValidation = validateMinimumIal(body.minimum_ial);
    if (!minimumIalValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: minimumIalValidation.error,
        },
        400
      );
    }

    const validatedRedirectUris = redirectUrisValidation.value ?? [];
    const validatedGrantTypes = grantTypesValidation.value ?? [GRANT_TYPES.AUTHORIZATION_CODE];
    const validatedTokenEndpointAuthMethod =
      tokenEndpointAuthMethodValidation.value ?? 'client_secret_basic';

    let validatedAllowedOrigins: string[] | undefined;
    if (body.allowed_redirect_origins !== undefined) {
      if (!Array.isArray(body.allowed_redirect_origins)) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'allowed_redirect_origins must be an array of origin strings',
          },
          400
        );
      }
      const originsValidation = validateAllowedOrigins(body.allowed_redirect_origins);
      if (!originsValidation.valid) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: `Invalid allowed_redirect_origins: ${originsValidation.errors.join(', ')}`,
          },
          400
        );
      }
      validatedAllowedOrigins = originsValidation.normalizedOrigins;
    }

    const webOriginRegistryValidation = validateWebOriginRegistryField(body.web_origin_registry);
    if (!webOriginRegistryValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: webOriginRegistryValidation.error,
        },
        400
      );
    }
    const webOriginRegistryPayload =
      webOriginRegistryValidation.value ??
      webOriginRegistryFromAllowedOrigins(validatedAllowedOrigins);
    if (webOriginRegistryPayload) {
      const payloadValidation = validateWebOriginRegistryPayload(webOriginRegistryPayload);
      if (!payloadValidation.valid) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: payloadValidation.error,
          },
          400
        );
      }
    }

    const allowedSubjectTokenClientsValidation = validateOptionalStringArrayField(
      body.allowed_subject_token_clients,
      'allowed_subject_token_clients'
    );
    if (!allowedSubjectTokenClientsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedSubjectTokenClientsValidation.error,
        },
        400
      );
    }

    const allowedTokenExchangeResourcesValidation = validateOptionalStringArrayField(
      body.allowed_token_exchange_resources,
      'allowed_token_exchange_resources'
    );
    if (!allowedTokenExchangeResourcesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedTokenExchangeResourcesValidation.error,
        },
        400
      );
    }

    const allowedScopesValidation = validateOptionalStringArrayField(
      body.allowed_scopes,
      'allowed_scopes'
    );
    if (!allowedScopesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedScopesValidation.error,
        },
        400
      );
    }

    const requestableScopesValidation = validateOptionalScopeArrayField(
      body.requestable_scopes,
      'requestable_scopes'
    );
    if (!requestableScopesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: requestableScopesValidation.error,
        },
        400
      );
    }

    const claimsParameterPolicyValidation = validateOptionalClaimsParameterPolicyField(
      body.claims_parameter_policy,
      'claims_parameter_policy'
    );
    if (!claimsParameterPolicyValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: claimsParameterPolicyValidation.error,
        },
        400
      );
    }

    const identityMappingValidation = validateOptionalIdentityMappingSelectorField(
      body.identity_mapping,
      'identity_mapping'
    );
    if (!identityMappingValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: identityMappingValidation.error,
        },
        400
      );
    }
    const informationReleaseConsentValidation = validateOptionalInformationReleaseConsentField(
      body.information_release_consent
    );
    if (!informationReleaseConsentValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: informationReleaseConsentValidation.error,
        },
        400
      );
    }

    const ascEnabledValidation = validateOptionalStrictBooleanField(
      body.asc_enabled,
      'asc_enabled'
    );
    if (!ascEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascEnabledValidation.error,
        },
        400
      );
    }

    const ascProtectedRequestRequiredValidation = validateOptionalStrictBooleanField(
      body.asc_protected_request_required,
      'asc_protected_request_required'
    );
    if (!ascProtectedRequestRequiredValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascProtectedRequestRequiredValidation.error,
        },
        400
      );
    }

    const ascSaoEnabledValidation = validateOptionalStrictBooleanField(
      body.asc_sao_enabled,
      'asc_sao_enabled'
    );
    if (!ascSaoEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascSaoEnabledValidation.error,
        },
        400
      );
    }

    const ascTransformedClaimsEnabledValidation = validateOptionalStrictBooleanField(
      body.asc_transformed_claims_enabled,
      'asc_transformed_claims_enabled'
    );
    if (!ascTransformedClaimsEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascTransformedClaimsEnabledValidation.error,
        },
        400
      );
    }

    const ascAllowedTransformedClaimsValidation = validateOptionalAscAllowedTransformedClaimsField(
      body.asc_allowed_transformed_claims,
      'asc_allowed_transformed_claims'
    );
    if (!ascAllowedTransformedClaimsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascAllowedTransformedClaimsValidation.error,
        },
        400
      );
    }

    const applicationTypeValidation = validateOptionalEnumField(
      body.application_type,
      'application_type',
      VALID_APPLICATION_TYPES
    );
    if (!applicationTypeValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: applicationTypeValidation.error,
        },
        400
      );
    }

    // This is the Admin API translation boundary from public application_group semantics
    // to the current internal trust_group storage fields.
    const trustGroupValidation = validateOptionalStringField(body.trust_group, 'trust_group');
    if (!trustGroupValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: trustGroupValidation.error,
        },
        400
      );
    }

    const browserPublicClientModeValidation = validateOptionalEnumField(
      body.browser_public_client_mode,
      'browser_public_client_mode',
      VALID_BROWSER_PUBLIC_CLIENT_MODES
    );
    if (!browserPublicClientModeValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: browserPublicClientModeValidation.error,
        },
        400
      );
    }

    const browserRefreshTokenPolicyValidation = validateOptionalEnumField(
      body.browser_refresh_token_policy,
      'browser_refresh_token_policy',
      VALID_BROWSER_REFRESH_TOKEN_POLICIES
    );
    if (!browserRefreshTokenPolicyValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: browserRefreshTokenPolicyValidation.error,
        },
        400
      );
    }

    const nativeSsoEnabledValidation = validateOptionalBooleanField(
      body.native_sso_enabled,
      'native_sso_enabled'
    );
    if (!nativeSsoEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: nativeSsoEnabledValidation.error,
        },
        400
      );
    }

    const nativeChannelAllowedValidation = validateOptionalBooleanField(
      body.native_channel_allowed,
      'native_channel_allowed'
    );
    if (!nativeChannelAllowedValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: nativeChannelAllowedValidation.error,
        },
        400
      );
    }

    const allowedChannelsValidation = validateOptionalChannelArrayField(
      body.allowed_channels,
      'allowed_channels'
    );
    if (!allowedChannelsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedChannelsValidation.error,
        },
        400
      );
    }

    const deviceSecretRevokeEnabledValidation = validateOptionalBooleanField(
      body.device_secret_revoke_enabled,
      'device_secret_revoke_enabled'
    );
    if (!deviceSecretRevokeEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretRevokeEnabledValidation.error,
        },
        400
      );
    }

    const deviceSecretRevokeTrustGroupsValidation = validateOptionalStringArrayField(
      body.device_secret_revoke_trust_groups,
      'device_secret_revoke_trust_groups'
    );
    if (!deviceSecretRevokeTrustGroupsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretRevokeTrustGroupsValidation.error,
        },
        400
      );
    }

    const deviceSecretIntrospectionEnabledValidation = validateOptionalBooleanField(
      body.device_secret_introspection_enabled,
      'device_secret_introspection_enabled'
    );
    if (!deviceSecretIntrospectionEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretIntrospectionEnabledValidation.error,
        },
        400
      );
    }

    const deviceSecretIntrospectionTrustGroupsValidation = validateOptionalStringArrayField(
      body.device_secret_introspection_trust_groups,
      'device_secret_introspection_trust_groups'
    );
    if (!deviceSecretIntrospectionTrustGroupsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretIntrospectionTrustGroupsValidation.error,
        },
        400
      );
    }

    const defaultResourceValidation = validateOptionalStringField(
      body.default_resource,
      'default_resource'
    );
    if (!defaultResourceValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: defaultResourceValidation.error,
        },
        400
      );
    }

    if (body.delegation_mode !== undefined && !VALID_DELEGATION_MODES.has(body.delegation_mode)) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'delegation_mode must be one of none, delegation, impersonation',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const identityMappingError = await validateOIDCIdentityMappingSelector(
      c.env,
      tenantId,
      identityMappingValidation.value
    );
    if (identityMappingError) {
      return c.json(
        { error: identityMappingError.error, error_description: identityMappingError.description },
        identityMappingError.status
      );
    }
    // OIDC Core 8.1, as at registration (DCR): one sector for a pairwise client.
    const pairwiseError = await validatePairwiseClientMetadata({
      subjectType: body.subject_type,
      allowIncomplete: true,
      redirectUris: validatedRedirectUris,
      sectorIdentifierUri: body.sector_identifier_uri,
    });
    if (pairwiseError) {
      return c.json(
        { error: 'invalid_request', error_description: pairwiseError.error_description },
        400
      );
    }
    const keyError = await clientKeySettingsProblem(
      advanced,
      validatedTokenEndpointAuthMethod,
      true,
      false
    );
    if (keyError) return c.json({ error: 'invalid_request', error_description: keyError }, 400);
    const isPublicClient =
      validatedTokenEndpointAuthMethod === 'none' ||
      validatedTokenEndpointAuthMethod === 'private_key_jwt';
    const clientSecret = isPublicClient
      ? undefined
      : crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
    const clientSecretHash = clientSecret ? await hashClientSecret(clientSecret) : undefined;

    const createInput: CreateClientInput = {
      ...advanced,
      client_name: body.client_name,
      description: descriptionValidation.value,
      client_secret_hash: clientSecretHash,
      tenant_id: tenantId,
      application_type: applicationTypeValidation.value ?? 'web',
      trust_group: trustGroupValidation.value,
      browser_public_client_mode: browserPublicClientModeValidation.value,
      browser_refresh_token_policy: browserRefreshTokenPolicyValidation.value ?? 'disabled',
      native_sso_enabled: nativeSsoEnabledValidation.value,
      native_channel_allowed: nativeChannelAllowedValidation.value,
      allowed_channels: allowedChannelsValidation.value,
      device_secret_revoke_enabled: deviceSecretRevokeEnabledValidation.value,
      device_secret_revoke_trust_groups: deviceSecretRevokeTrustGroupsValidation.value,
      device_secret_introspection_enabled: deviceSecretIntrospectionEnabledValidation.value,
      device_secret_introspection_trust_groups:
        deviceSecretIntrospectionTrustGroupsValidation.value,
      redirect_uris: validatedRedirectUris,
      grant_types: validatedGrantTypes,
      response_types:
        body.response_types ??
        (validatedGrantTypes.includes(GRANT_TYPES.AUTHORIZATION_CODE) ? ['code'] : []),
      scope: body.scope || 'openid profile email',
      logo_uri: body.logo_uri || null,
      client_uri: body.client_uri || null,
      policy_uri: body.policy_uri || null,
      tos_uri: body.tos_uri || null,
      contacts: body.contacts || null,
      token_endpoint_auth_method: validatedTokenEndpointAuthMethod,
      subject_type: (body.subject_type as 'public' | 'pairwise') || 'public',
      sector_identifier_uri: body.sector_identifier_uri || null,
      is_trusted: body.is_trusted || false,
      skip_consent: body.skip_consent || false,
      allow_claims_without_scope: body.allow_claims_without_scope || false,
      claims_parameter_policy: claimsParameterPolicyValidation.value,
      identity_mapping: identityMappingValidation.value,
      information_release_consent:
        informationReleaseConsentValidation.value ?? readInformationReleaseConsentSetting(null),
      asc_enabled: ascEnabledValidation.value ?? true,
      asc_protected_request_required: ascProtectedRequestRequiredValidation.value ?? true,
      asc_sao_enabled: ascSaoEnabledValidation.value ?? true,
      asc_transformed_claims_enabled: ascTransformedClaimsEnabledValidation.value ?? true,
      asc_allowed_transformed_claims: ascAllowedTransformedClaimsValidation.value,
      token_exchange_allowed: body.token_exchange_allowed ?? false,
      allowed_subject_token_clients: allowedSubjectTokenClientsValidation.value,
      allowed_token_exchange_resources: allowedTokenExchangeResourcesValidation.value,
      delegation_mode: body.delegation_mode ?? 'delegation',
      client_credentials_allowed: body.client_credentials_allowed ?? false,
      allowed_scopes: allowedScopesValidation.value,
      requestable_scopes: requestableScopesValidation.value,
      default_scope: body.default_scope ?? null,
      default_audience: body.default_audience ?? null,
      default_resource: defaultResourceValidation.value,
      allowed_redirect_origins: validatedAllowedOrigins,
      webauthn_related_origins: envelope.data.webauthn_related_origins,
      require_pkce: requirePkceValidation.value ?? false,
      minimum_ial: minimumIalValidation.value ?? null,
    };
    createInput.enabled = body.enabled ?? true;
    const missing = clientEnableBlockers(createInput);
    if (requiresClientConfigurationValidation(createInput.enabled, 'L2') && missing.length)
      return c.json({ error: 'client_configuration_required_to_enable', missing }, 400);
    const { client_secret_hash: _generatedSecret, ...approvalInput } = clientRowForCreate(
      createInput,
      tenantId,
      '',
      0
    );
    // Both registries the discovery alias needs are read before the step-up receipt is spent: one
    // that has not propagated yet (right after an environment's first publication) then stops the
    // request while it can still be sent again unchanged.
    const newClientId = crypto.randomUUID();
    const discoveryAlias = await resolveTenantDiscoveryAliasDirectoryInput(c.env, {
      tenantId,
      aliasKind: 'client_id',
      aliasValue: newClientId,
    });
    await assertTenantDiscoveryAliasDirectoryWritable(c.env);
    const judged = await judgeSignInChange(c.env, tenantId, () => [
      {
        table: 'oauth_clients',
        insert: {
          tenant_id: tenantId,
          client_id: newClientId,
          application_type: approvalInput.application_type,
          allowed_channels: approvalInput.allowed_channels,
          client_secret_hash: _generatedSecret,
          enabled: approvalInput.enabled ? 1 : 0,
          identity_mapping: approvalInput.identity_mapping ?? null,
        },
      },
    ]);
    if (judged.refusal || judged.conflict) markIdempotentResponseRetryable(c);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
    const refused = await requireClientTrustStepUp(c, {
      tenantId,
      level: createInput.enabled ? 'L2' : 'L0',
      clientName: createInput.client_name,
      params: {
        action: 'client.create',
        enabled: createInput.enabled,
        idempotency_key: c.req.header('Idempotency-Key'),
        request_sha256: await clientTrustDigest(body),
        trust_sha256: await clientTrustDigest(clientTrustSettings(approvalInput)),
        effective_trust_sha256: await clientTrustDigest({
          ...clientTrustSettings(approvalInput),
          web_origin_registry: webOriginRegistryPayload
            ? normalizeRegistryInput(webOriginRegistryPayload)
            : [],
        }),
      },
    });
    if (refused) return refused;
    // Reserve the discovery alias before the client row, as dynamic registration does, so a
    // failure here leaves no client behind.
    createInput.client_id = newClientId;
    const directoryAudit = adminDirectoryAuditCoCommitEnabled(c.env);
    let client: Awaited<ReturnType<typeof authCtx.repositories.client.create>>;
    let webOriginRegistry: WebOriginRegistryDocument = { origins: [] };
    if (directoryAudit) {
      // The client row, its web origin rows and its audit marker in one Core batch, between the
      // intent and the outcome recorded in the Admin database (admin-directory-audited-mutation.ts).
      // The client's own ID is the intent's: a request that ends before its outcome is settled for
      // that client (its alias activated, or a pending one disabled). The alias is prepared inside
      // the change and activated by the action's follow-up, before the outcome.
      client = await runAdminDirectoryAuditedWrite(c, {
        action: 'client.created',
        resourceId: newClientId,
        intentUuid: newClientId,
        fence: judged.fence,
        core: authCtx.coreAdapter,
        intentMetadata: { client_name: body.client_name },
        change: async (marker) => {
          await prepareTenantDiscoveryAliasDirectory(c.env, discoveryAlias);
          const created = await authCtx.repositories.client.create(createInput, {
            directoryMarker: marker,
            ...(webOriginRegistryPayload
              ? {
                  dependent: (row) =>
                    clientOriginReplacementStatements(
                      tenantId,
                      row.client_id,
                      webOriginRegistryPayload,
                      row.updated_at
                    ),
                }
              : {}),
          });
          clientStored = true;
          return {
            value: created,
            applied: true,
            metadata: { client_name: created.client_name, grant_types: created.grant_types },
          };
        },
      });
      clientStored = true;
      if (webOriginRegistryPayload) {
        webOriginRegistry = await getWebOriginRegistry(
          c.env,
          tenantId,
          client.client_id,
          authCtx.coreAdapter,
          { bypassCache: true }
        );
        await invalidateWebOriginRegistryCache(c.env, tenantId, client.client_id);
      }
    } else {
      await prepareTenantDiscoveryAliasDirectory(c.env, discoveryAlias);
      client = await authCtx.repositories.client.create(createInput);
      clientStored = true;
    }

    if (webOriginRegistryPayload && !directoryAudit) {
      try {
        webOriginRegistry = await replaceWebOriginRegistry(
          authCtx.coreAdapter,
          tenantId,
          client.client_id,
          webOriginRegistryPayload
        );
        await invalidateWebOriginRegistryCache(c.env, tenantId, client.client_id);
      } catch (error) {
        return c.json(
          {
            error: 'invalid_request',
            error_description:
              error instanceof Error ? error.message : 'Invalid web_origin_registry',
          },
          400
        );
      }
    }

    // With the directory audit the write's follow-up activated it.
    if (!directoryAudit) await ensureActiveTenantDiscoveryAliasDirectory(c.env, discoveryAlias);

    await putClient(c.env, {
      enabled: client.enabled,
      client_id: client.client_id,
      client_secret_hash: client.client_secret_hash ?? undefined,
      client_name: client.client_name,
      description: client.description ?? undefined,
      application_type: client.application_type ?? undefined,
      trust_group: client.trust_group ?? undefined,
      trust_group_id: client.trust_group_id ?? undefined,
      browser_public_client_mode: client.browser_public_client_mode ?? undefined,
      browser_refresh_token_policy: client.browser_refresh_token_policy,
      native_sso_enabled: client.native_sso_enabled ?? undefined,
      native_channel_allowed: client.native_channel_allowed ?? undefined,
      allowed_channels: client.allowed_channels
        ? (parseClientStringArray(client.allowed_channels, []) as Array<
            'browser' | 'native' | 'server'
          >)
        : undefined,
      device_secret_revoke_enabled: client.device_secret_revoke_enabled ?? undefined,
      device_secret_revoke_trust_groups: client.device_secret_revoke_trust_groups
        ? parseClientStringArray(client.device_secret_revoke_trust_groups, [])
        : undefined,
      device_secret_introspection_enabled: client.device_secret_introspection_enabled ?? undefined,
      device_secret_introspection_trust_groups: client.device_secret_introspection_trust_groups
        ? parseClientStringArray(client.device_secret_introspection_trust_groups, [])
        : undefined,
      redirect_uris: parseClientStringArray(client.redirect_uris, []),
      grant_types: parseClientStringArray(client.grant_types, ['authorization_code']),
      response_types: parseClientStringArray(client.response_types, ['code']),
      scope: client.scope ?? undefined,
      logo_uri: client.logo_uri ?? undefined,
      client_uri: client.client_uri ?? undefined,
      policy_uri: client.policy_uri ?? undefined,
      tos_uri: client.tos_uri ?? undefined,
      contacts: client.contacts ? parseClientStringArray(client.contacts, []) : undefined,
      post_logout_redirect_uris: client.post_logout_redirect_uris
        ? parseClientStringArray(client.post_logout_redirect_uris, [])
        : undefined,
      token_endpoint_auth_method: client.token_endpoint_auth_method,
      token_endpoint_auth_signing_alg: client.token_endpoint_auth_signing_alg ?? undefined,
      tls_client_certificate_bound_access_tokens: client.tls_client_certificate_bound_access_tokens,
      subject_type: client.subject_type ?? undefined,
      sector_identifier_uri: client.sector_identifier_uri ?? undefined,
      jwks: client.jwks ? JSON.parse(client.jwks) : undefined,
      jwks_uri: client.jwks_uri ?? undefined,
      is_trusted: client.is_trusted,
      skip_consent: client.skip_consent,
      allow_claims_without_scope: client.allow_claims_without_scope,
      claims_parameter_policy:
        parseClaimsParameterPolicyField(client.claims_parameter_policy) ?? undefined,
      identity_mapping: parseIdentityMappingSelectorField(client.identity_mapping),
      webauthn_related_origins: readWebAuthnRelatedOrigins(client.webauthn_related_origins),
      information_release_consent: readInformationReleaseConsentSetting(
        client.information_release_consent
      ),
      asc_enabled: client.asc_enabled,
      asc_protected_request_required: client.asc_protected_request_required,
      asc_sao_enabled: client.asc_sao_enabled,
      asc_transformed_claims_enabled: client.asc_transformed_claims_enabled,
      asc_allowed_transformed_claims: client.asc_allowed_transformed_claims
        ? parseClientStringArray(client.asc_allowed_transformed_claims, [])
        : undefined,
      token_exchange_allowed: client.token_exchange_allowed,
      allowed_subject_token_clients: client.allowed_subject_token_clients
        ? parseClientStringArray(client.allowed_subject_token_clients, [])
        : undefined,
      allowed_token_exchange_resources: client.allowed_token_exchange_resources
        ? parseClientStringArray(client.allowed_token_exchange_resources, [])
        : undefined,
      delegation_mode: client.delegation_mode,
      client_credentials_allowed: client.client_credentials_allowed,
      allowed_scopes: client.allowed_scopes
        ? parseClientStringArray(client.allowed_scopes, [])
        : undefined,
      default_scope: client.default_scope ?? undefined,
      default_audience: client.default_audience ?? undefined,
      default_resource: client.default_resource ?? undefined,
      backchannel_token_delivery_mode: client.backchannel_token_delivery_mode ?? undefined,
      backchannel_client_notification_endpoint:
        client.backchannel_client_notification_endpoint ?? undefined,
      backchannel_authentication_request_signing_alg:
        client.backchannel_authentication_request_signing_alg ?? undefined,
      backchannel_user_code_parameter: client.backchannel_user_code_parameter,
      userinfo_signed_response_alg: client.userinfo_signed_response_alg ?? undefined,
      backchannel_logout_uri: client.backchannel_logout_uri ?? undefined,
      backchannel_logout_session_required: client.backchannel_logout_session_required,
      frontchannel_logout_uri: client.frontchannel_logout_uri ?? undefined,
      frontchannel_logout_session_required: client.frontchannel_logout_session_required,
      allowed_redirect_origins: client.allowed_redirect_origins
        ? parseClientStringArray(client.allowed_redirect_origins, [])
        : undefined,
      software_id: client.software_id ?? undefined,
      software_version: client.software_version ?? undefined,
      requestable_scopes: client.requestable_scopes
        ? parseClientStringArray(client.requestable_scopes, [])
        : undefined,
      require_pkce: client.require_pkce,
      tenant_id: client.tenant_id,
      created_at: client.created_at,
      updated_at: client.updated_at,
    });

    const log = getLogger(c).module('ADMIN-CLIENT');
    publishEvent(c, {
      type: CLIENT_EVENTS.CREATED,
      tenantId,
      data: {
        clientId: client.client_id,
      } satisfies ClientEventData,
    }).catch((err: unknown) => {
      log.error(
        'Failed to publish client.created event',
        { action: 'publish_event' },
        err as Error
      );
    });

    // With the directory audit the outcome recorded above is this record.
    if (!directoryAudit)
      await recordAdminOperationAudit(c, {
        action: 'client.created',
        resourceType: 'client',
        resourceId: client.client_id,
        metadata: {
          client_name: client.client_name,
          grant_types: client.grant_types,
        },
      });

    const tokenExchangeWarnings = await tokenExchangeCeilingWarnings(c, tenantId, client);

    return c.json(
      {
        client: {
          enabled: client.enabled,
          enable_blockers: clientEnableBlockers(client),
          system_managed: isSystemManagedClient(client),
          client_id: client.client_id,
          client_secret: clientSecret,
          client_name: client.client_name,
          description: client.description,
          application_type: client.application_type,
          trust_group: client.trust_group,
          browser_public_client_mode: client.browser_public_client_mode,
          browser_refresh_token_policy: client.browser_refresh_token_policy,
          native_sso_enabled: client.native_sso_enabled,
          native_channel_allowed: client.native_channel_allowed,
          allowed_channels: client.allowed_channels
            ? parseClientStringArray(client.allowed_channels, [])
            : [],
          device_secret_revoke_enabled: client.device_secret_revoke_enabled,
          device_secret_revoke_trust_groups: client.device_secret_revoke_trust_groups
            ? parseClientStringArray(client.device_secret_revoke_trust_groups, [])
            : [],
          device_secret_introspection_enabled: client.device_secret_introspection_enabled,
          device_secret_introspection_trust_groups: client.device_secret_introspection_trust_groups
            ? parseClientStringArray(client.device_secret_introspection_trust_groups, [])
            : [],
          redirect_uris: parseClientStringArray(client.redirect_uris, []),
          grant_types: parseClientStringArray(client.grant_types, ['authorization_code']),
          response_types: parseClientStringArray(client.response_types, ['code']),
          scope: client.scope,
          logo_uri: client.logo_uri,
          client_uri: client.client_uri,
          policy_uri: client.policy_uri,
          tos_uri: client.tos_uri,
          contacts: client.contacts ? parseClientStringArray(client.contacts, []) : [],
          jwks: readPublicClientJwks(client.jwks),
          jwks_uri: client.jwks_uri,
          token_endpoint_auth_signing_alg: client.token_endpoint_auth_signing_alg,
          post_logout_redirect_uris: parseClientStringArray(client.post_logout_redirect_uris, []),
          frontchannel_logout_uri: client.frontchannel_logout_uri,
          backchannel_logout_uri: client.backchannel_logout_uri,
          frontchannel_logout_session_required: client.frontchannel_logout_session_required,
          backchannel_logout_session_required: client.backchannel_logout_session_required,
          token_endpoint_auth_method: client.token_endpoint_auth_method,
          subject_type: client.subject_type,
          sector_identifier_uri: client.sector_identifier_uri,
          is_trusted: client.is_trusted,
          skip_consent: client.skip_consent,
          allow_claims_without_scope: client.allow_claims_without_scope,
          claims_parameter_policy: parseClaimsParameterPolicyField(client.claims_parameter_policy),
          identity_mapping: parseIdentityMappingSelectorField(client.identity_mapping),
          webauthn_related_origins: readWebAuthnRelatedOrigins(client.webauthn_related_origins),
          information_release_consent: readInformationReleaseConsentSetting(
            client.information_release_consent
          ),
          asc_enabled: client.asc_enabled,
          asc_protected_request_required: client.asc_protected_request_required,
          asc_sao_enabled: client.asc_sao_enabled,
          asc_transformed_claims_enabled: client.asc_transformed_claims_enabled,
          asc_allowed_transformed_claims: client.asc_allowed_transformed_claims
            ? parseClientStringArray(client.asc_allowed_transformed_claims, [])
            : null,
          token_exchange_allowed: client.token_exchange_allowed,
          allowed_subject_token_clients: client.allowed_subject_token_clients
            ? parseClientStringArray(client.allowed_subject_token_clients, [])
            : [],
          allowed_token_exchange_resources: client.allowed_token_exchange_resources
            ? parseClientStringArray(client.allowed_token_exchange_resources, [])
            : [],
          delegation_mode: client.delegation_mode,
          client_credentials_allowed: client.client_credentials_allowed,
          allowed_scopes: client.allowed_scopes
            ? parseClientStringArray(client.allowed_scopes, [])
            : [],
          requestable_scopes: client.requestable_scopes
            ? parseClientStringArray(client.requestable_scopes, [])
            : [],
          default_scope: client.default_scope,
          default_audience: client.default_audience,
          default_resource: client.default_resource,
          web_origin_registry: webOriginRegistry,
          require_pkce: client.require_pkce,
          minimum_ial: client.minimum_ial ?? null,
          created_at: client.created_at,
          updated_at: toMilliseconds(client.updated_at),
        },
        ...(tokenExchangeWarnings.length > 0 && { warnings: tokenExchangeWarnings }),
      },
      201
    );
  } catch (error) {
    if (error instanceof AdminDirectoryFenceLostError) {
      markIdempotentResponseRetryable(c);
      return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
    }
    const propagating = clientStored ? null : lookupRegistryPropagationError(error);
    if (propagating) {
      // No client was written, so the same Idempotency-Key must reach the handler again instead
      // of replaying this answer for the rest of its lifetime. The registries are checked before
      // the step-up receipt is spent; if one changes between that check and the alias write, the
      // next attempt is asked for a fresh approval.
      markIdempotentResponseRetryable(c);
      c.header('Retry-After', '1');
      return c.json(propagating, 503);
    }
    logSanitizedError('Admin client create error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create client',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

export async function adminClientsListHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const page = parseInt(c.req.query('page') || '1');
    const limit = parseInt(c.req.query('limit') || '20');
    const search = c.req.query('search') || '';
    const authCtx = createAuthContextFromHono(c, tenantId);
    const result = await authCtx.repositories.client.listByTenant(tenantId, {
      page,
      limit,
      search: search || undefined,
    });

    const formattedClients = result.items.map((client) => {
      const { client_secret_hash: _excluded, ...clientWithoutHash } = client;
      return {
        ...clientWithoutHash,
        enabled: client.enabled,
        enable_blockers: clientEnableBlockers(client),
        system_managed: isSystemManagedClient(client),
        jwks: readPublicClientJwks(client.jwks),
        post_logout_redirect_uris: parseClientStringArray(client.post_logout_redirect_uris, []),
        redirect_uris: parseClientStringArray(client.redirect_uris, []),
        grant_types: parseClientStringArray(client.grant_types, ['authorization_code']),
        response_types: parseClientStringArray(client.response_types, ['code']),
        contacts: client.contacts ? parseClientStringArray(client.contacts, []) : [],
        allowed_subject_token_clients: client.allowed_subject_token_clients
          ? parseClientStringArray(client.allowed_subject_token_clients, [])
          : [],
        allowed_token_exchange_resources: client.allowed_token_exchange_resources
          ? parseClientStringArray(client.allowed_token_exchange_resources, [])
          : [],
        allowed_scopes: client.allowed_scopes
          ? parseClientStringArray(client.allowed_scopes, [])
          : [],
        requestable_scopes: client.requestable_scopes
          ? parseClientStringArray(client.requestable_scopes, [])
          : [],
        allowed_channels: client.allowed_channels
          ? parseClientStringArray(client.allowed_channels, [])
          : [],
        claims_parameter_policy: parseClaimsParameterPolicyField(client.claims_parameter_policy),
        identity_mapping: parseIdentityMappingSelectorField(client.identity_mapping),
        webauthn_related_origins: readWebAuthnRelatedOrigins(client.webauthn_related_origins),
        information_release_consent: readInformationReleaseConsentSetting(
          client.information_release_consent
        ),
        asc_allowed_transformed_claims: client.asc_allowed_transformed_claims
          ? parseClientStringArray(client.asc_allowed_transformed_claims, [])
          : null,
        created_at: toMilliseconds(client.created_at),
        updated_at: toMilliseconds(client.updated_at),
      };
    });

    return c.json({
      clients: formattedClients,
      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: result.totalPages,
        hasNext: result.hasNext,
        hasPrev: result.hasPrev,
      },
    });
  } catch (error) {
    console.error('Admin clients list error:', error);
    logSanitizedError('Admin clients list error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to retrieve clients',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      500
    );
  }
}

export async function adminClientGetHandler(c: Context<{ Bindings: Env }>) {
  try {
    const clientId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const client = await authCtx.repositories.client.findByClientId(clientId);

    if (!client) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const { client_secret_hash: _excluded, ...clientWithoutHash } = client;
    const webOriginRegistry = await getWebOriginRegistry(
      c.env,
      tenantId,
      clientId,
      authCtx.coreAdapter
    );
    const formattedClient = {
      ...clientWithoutHash,
      enable_blockers: clientEnableBlockers(client),
      system_managed: isSystemManagedClient(client),
      jwks: readPublicClientJwks(client.jwks),
      post_logout_redirect_uris: parseClientStringArray(client.post_logout_redirect_uris, []),
      redirect_uris: parseClientStringArray(client.redirect_uris, []),
      grant_types: parseClientStringArray(client.grant_types, ['authorization_code']),
      response_types: parseClientStringArray(client.response_types, ['code']),
      contacts: client.contacts ? parseClientStringArray(client.contacts, []) : [],
      allowed_subject_token_clients: client.allowed_subject_token_clients
        ? parseClientStringArray(client.allowed_subject_token_clients, [])
        : [],
      allowed_token_exchange_resources: client.allowed_token_exchange_resources
        ? parseClientStringArray(client.allowed_token_exchange_resources, [])
        : [],
      allowed_scopes: client.allowed_scopes
        ? parseClientStringArray(client.allowed_scopes, [])
        : [],
      requestable_scopes: client.requestable_scopes
        ? parseClientStringArray(client.requestable_scopes, [])
        : [],
      allowed_channels: client.allowed_channels
        ? parseClientStringArray(client.allowed_channels, [])
        : [],
      claims_parameter_policy: parseClaimsParameterPolicyField(client.claims_parameter_policy),
      identity_mapping: parseIdentityMappingSelectorField(client.identity_mapping),
      webauthn_related_origins: readWebAuthnRelatedOrigins(client.webauthn_related_origins),
      information_release_consent: readInformationReleaseConsentSetting(
        client.information_release_consent
      ),
      asc_allowed_transformed_claims: client.asc_allowed_transformed_claims
        ? parseClientStringArray(client.asc_allowed_transformed_claims, [])
        : null,
      web_origin_registry: webOriginRegistry,
      created_at: toMilliseconds(client.created_at),
      updated_at: toMilliseconds(client.updated_at),
    };

    return c.json({
      client: formattedClient,
    });
  } catch (error) {
    logSanitizedError('Admin client get error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to retrieve client',
      },
      500
    );
  }
}

export async function adminClientUpdateHandler(c: Context<{ Bindings: Env }>) {
  return adminClientUpdateWithHistoryContext(c);
}

/** Internal call only: request JSON cannot select a history origin or replace the CAS version. */
export async function adminClientUpdateWithHistoryContext(
  c: Context<{ Bindings: Env }>,
  internal: {
    clientId?: string;
    readBody?: () => Promise<Record<string, unknown>>;
    expectedUpdatedAt?: number;
    via?: 'restore';
    restoreAudit?: { restoredFrom: string; reason?: string };
  } = {}
): Promise<Response> {
  const tenantId = getTenantIdFromContext(c);
  // The body is read once (an internal reader's answer is kept; Hono keeps the request's).
  const internalBody = internal.readBody ? internal.readBody() : null;
  const effective = internalBody ? { ...internal, readBody: () => internalBody } : internal;
  const save = () =>
    runTenantBackupCoveredMutation({
      env: c.env,
      tenantId,
      run: () => executeAdminClientUpdate(c, effective),
    });
  // An application's own Login UI cannot serve a tenant in lite mode (lite-mode-guard.ts).
  const body = await (internalBody ?? c.req.json<Record<string, unknown>>()).catch(() => null);
  const loginUiUrl = body?.login_ui_url;
  if (typeof loginUiUrl !== 'string' || loginUiUrl.trim() === '') return save();
  const clientId = internal.clientId ?? c.req.param('id') ?? '';
  return runLiteGuardedWrite(c, tenantId, {
    check: async () => [{ code: 'client_login_ui_url', subject: clientId }],
    write: save,
  });
}

async function executeAdminClientUpdate(
  c: Context<{ Bindings: Env }>,
  internal: {
    clientId?: string;
    readBody?: () => Promise<Record<string, unknown>>;
    expectedUpdatedAt?: number;
    via?: 'restore';
    restoreAudit?: { restoredFrom: string; reason?: string };
  }
) {
  try {
    const clientId = internal.clientId ?? c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const existingClient = await authCtx.repositories.client.findByClientId(clientId);

    if (!existingClient) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const rawBody: unknown = internal.readBody
      ? await internal.readBody()
      : await c.req.json<unknown>();
    const envelope = adminClientUpdateEnvelopeSchema.safeParse(rawBody);
    if (!envelope.success)
      return c.json(
        { error: 'invalid_request', error_description: envelope.error.issues[0]?.message },
        400
      );
    const body = envelope.data;
    const unsupportedLegacyField = findUnsupportedLegacyClientField(body);
    if (unsupportedLegacyField) {
      if (unsupportedLegacyField === 'app_suite') {
        return createCompatibilityErrorResponse('legacy_app_suite_not_supported', 400);
      }

      return c.json(
        {
          error: 'invalid_request',
          error_description: `${unsupportedLegacyField} is not supported in Phase 1 runtime client configuration. Use trust_group for cross-client Native SSO.`,
        },
        400
      );
    }

    const advancedResult = adminClientAdvancedSchema.safeParse(body);
    if (!advancedResult.success)
      return c.json(
        { error: 'invalid_request', error_description: advancedResult.error.issues[0]?.message },
        400
      );
    const advanced = advancedResult.data;
    const requestedVersion: unknown = body.expected_updated_at;
    if (
      requestedVersion !== undefined &&
      (!Number.isSafeInteger(requestedVersion) ||
        typeof requestedVersion !== 'number' ||
        requestedVersion < 0)
    )
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'expected_updated_at must be an integer timestamp',
        },
        400
      );
    if (
      requestedVersion !== undefined &&
      requestedVersion !== toMilliseconds(existingClient.updated_at)
    )
      return c.json({ error: 'conflict', reason: 'version_conflict' }, 409);
    const {
      client_name,
      description,
      redirect_uris,
      grant_types,
      response_types,
      token_endpoint_auth_method,
      scope,
      logo_uri,
      client_uri,
      policy_uri,
      tos_uri,
      is_trusted,
      skip_consent,
      allow_claims_without_scope,
      claims_parameter_policy,
      identity_mapping,
      information_release_consent,
      asc_enabled,
      asc_protected_request_required,
      asc_sao_enabled,
      asc_transformed_claims_enabled,
      asc_allowed_transformed_claims,
      allowed_redirect_origins,
      web_origin_registry,
      require_pkce,
      minimum_ial,
      initiate_login_uri,
      login_ui_url,
      application_type,
      trust_group,
      browser_public_client_mode,
      browser_refresh_token_policy,
      native_sso_enabled,
      native_channel_allowed,
      allowed_channels,
      device_secret_revoke_enabled,
      device_secret_revoke_trust_groups,
      device_secret_introspection_enabled,
      device_secret_introspection_trust_groups,
      token_exchange_allowed,
      allowed_subject_token_clients,
      allowed_token_exchange_resources,
      delegation_mode,
      client_credentials_allowed,
      allowed_scopes,
      requestable_scopes,
      default_scope,
      default_audience,
      default_resource,
      id_token_signed_response_alg,
      userinfo_signed_response_alg,
    } = body;
    const subject_type = body.subject_type;
    const sector_identifier_uri = body.sector_identifier_uri;

    const idTokenSigningAlgorithmValidation = validateOptionalEnumField(
      id_token_signed_response_alg,
      'id_token_signed_response_alg',
      VALID_ID_TOKEN_SIGNING_ALGORITHMS
    );
    if (!idTokenSigningAlgorithmValidation.ok) {
      return c.json(
        { error: 'invalid_request', error_description: idTokenSigningAlgorithmValidation.error },
        400
      );
    }
    const idTokenAlgorithmError = await refuseIDTokenSigningAlgorithm(
      c,
      tenantId,
      idTokenSigningAlgorithmValidation.value,
      'invalid_request'
    );
    if (idTokenAlgorithmError) return idTokenAlgorithmError;
    const userInfoSigningAlgorithmValidation = validateOptionalEnumField(
      userinfo_signed_response_alg,
      'userinfo_signed_response_alg',
      VALID_USERINFO_SIGNING_ALGORITHMS
    );
    if (!userInfoSigningAlgorithmValidation.ok) {
      return c.json(
        { error: 'invalid_request', error_description: userInfoSigningAlgorithmValidation.error },
        400
      );
    }

    const descriptionValidation = validateOptionalStringField(description, 'description');
    if (!descriptionValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: descriptionValidation.error,
        },
        400
      );
    }

    let validatedAllowedOrigins: string[] | undefined;
    if (allowed_redirect_origins !== undefined) {
      if (allowed_redirect_origins === null) {
        validatedAllowedOrigins = [];
      } else if (!Array.isArray(allowed_redirect_origins)) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'allowed_redirect_origins must be an array of origin strings',
          },
          400
        );
      } else {
        const originsValidation = validateAllowedOrigins(allowed_redirect_origins);
        if (!originsValidation.valid) {
          return c.json(
            {
              error: 'invalid_request',
              error_description: `Invalid allowed_redirect_origins: ${originsValidation.errors.join(', ')}`,
            },
            400
          );
        }
        validatedAllowedOrigins = originsValidation.normalizedOrigins;
      }
    }

    const webOriginRegistryValidation = validateWebOriginRegistryField(web_origin_registry);
    if (!webOriginRegistryValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: webOriginRegistryValidation.error,
        },
        400
      );
    }
    const webOriginRegistryPayload =
      webOriginRegistryValidation.value ??
      webOriginRegistryFromAllowedOrigins(validatedAllowedOrigins);
    if (webOriginRegistryPayload) {
      const payloadValidation = validateWebOriginRegistryPayload(webOriginRegistryPayload);
      if (!payloadValidation.valid) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: payloadValidation.error,
          },
          400
        );
      }
    }

    const redirectUrisValidation = validateRedirectUriList(redirect_uris, 'redirect_uris', false);
    if (!redirectUrisValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: redirectUrisValidation.error,
        },
        400
      );
    }
    // The URIs, type and scopes the client will have (a null clears a value: it is not the stored
    // one): a change of any is checked against the policy, an Agent Access connection excepted.
    if (
      (redirect_uris !== undefined ||
        application_type !== undefined ||
        body.scope !== undefined ||
        body.requestable_scopes !== undefined) &&
      !isAgentAccessConnection(
        body.scope !== undefined ? body.scope : existingClient.scope,
        body.requestable_scopes !== undefined
          ? body.requestable_scopes
          : // Stored as a JSON array.
            parseClientStringArray(existingClient.requestable_scopes, [])
      )
    ) {
      const updateRedirectPolicy = await redirectUriPolicyResponse(c, {
        redirectUris:
          redirectUrisValidation.value ?? parseClientStringArray(existingClient.redirect_uris, []),
        // An explicit null clears the type, which then reads as web.
        applicationType:
          application_type !== undefined
            ? (application_type ?? 'web')
            : (existingClient.application_type ?? 'web'),
        clientId,
      });
      if (updateRedirectPolicy) return updateRedirectPolicy;
    }

    // OIDC Core 8.1: the pairwise configuration the client will have, checked as at registration
    // (a change of the subject type, the sector URI or the redirect URIs re-checks it: the sector
    // URI must still list every redirect URI).
    if (
      subject_type !== undefined ||
      sector_identifier_uri !== undefined ||
      redirect_uris !== undefined ||
      body.enabled === true
    ) {
      if (subject_type !== undefined && subject_type !== 'public' && subject_type !== 'pairwise') {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'subject_type must be one of: public, pairwise',
          },
          400
        );
      }
      if (
        sector_identifier_uri !== undefined &&
        sector_identifier_uri !== null &&
        typeof sector_identifier_uri !== 'string'
      ) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'sector_identifier_uri must be a string or null',
          },
          400
        );
      }
      const effectiveSectorUri =
        sector_identifier_uri !== undefined
          ? sector_identifier_uri
          : (existingClient.sector_identifier_uri ?? null);
      const pairwiseError = await validatePairwiseClientMetadata({
        subjectType: subject_type ?? existingClient.subject_type ?? 'public',
        allowIncomplete: true,
        redirectUris:
          redirectUrisValidation.value ?? parseClientStringArray(existingClient.redirect_uris, []),
        sectorIdentifierUri: effectiveSectorUri || null,
      });
      if (pairwiseError) {
        return c.json(
          { error: 'invalid_request', error_description: pairwiseError.error_description },
          400
        );
      }
    }

    const grantTypesValidation = validateGrantTypes(grant_types, 'grant_types');
    if (!grantTypesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: grantTypesValidation.error,
        },
        400
      );
    }

    const tokenEndpointAuthMethodValidation = validateTokenEndpointAuthMethod(
      token_endpoint_auth_method,
      'token_endpoint_auth_method'
    );
    if (!tokenEndpointAuthMethodValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: tokenEndpointAuthMethodValidation.error,
        },
        400
      );
    }

    const existingTokenEndpointAuthMethodValidation = validateTokenEndpointAuthMethod(
      existingClient.token_endpoint_auth_method,
      'existing token_endpoint_auth_method'
    );
    if (
      tokenEndpointAuthMethodValidation.value === undefined &&
      !existingTokenEndpointAuthMethodValidation.ok
    ) {
      return c.json(
        {
          error: 'invalid_request',
          error_description:
            'The existing token_endpoint_auth_method is no longer supported and must be replaced',
        },
        400
      );
    }

    const requirePkceValidation = validateOptionalStrictBooleanField(require_pkce, 'require_pkce');
    if (!requirePkceValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: requirePkceValidation.error,
        },
        400
      );
    }

    const minimumIalValidation = validateMinimumIal(minimum_ial);
    if (!minimumIalValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: minimumIalValidation.error,
        },
        400
      );
    }

    const effectiveTokenEndpointAuthMethod =
      tokenEndpointAuthMethodValidation.value ??
      (existingTokenEndpointAuthMethodValidation.ok
        ? existingTokenEndpointAuthMethodValidation.value
        : undefined) ??
      'client_secret_basic';
    if (
      existingClient.token_endpoint_auth_method === 'none' &&
      token_endpoint_auth_method !== undefined &&
      effectiveTokenEndpointAuthMethod !== 'none'
    )
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Public clients cannot become confidential through this update',
        },
        400
      );
    if (
      (effectiveTokenEndpointAuthMethod === 'client_secret_basic' ||
        effectiveTokenEndpointAuthMethod === 'client_secret_post') &&
      token_endpoint_auth_method !== undefined &&
      existingClient.token_endpoint_auth_method !== 'client_secret_basic' &&
      existingClient.token_endpoint_auth_method !== 'client_secret_post'
    )
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Changing to secret authentication requires the credential lifecycle',
        },
        400
      );
    const keyChanged =
      advanced.jwks !== undefined ||
      advanced.jwks_uri !== undefined ||
      advanced.token_endpoint_auth_signing_alg !== undefined ||
      token_endpoint_auth_method !== undefined;
    if (response_types !== undefined) {
      if (!Array.isArray(response_types) || response_types.some((v) => typeof v !== 'string')) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'response_types must be an array of strings',
          },
          400
        );
      }

      if (isCharArrayLike(response_types)) {
        return c.json(
          {
            error: 'invalid_request',
            error_description:
              'response_types appears malformed. Send response type values like code, not character arrays.',
          },
          400
        );
      }
    }

    const allowedSubjectTokenClientsValidation = validateOptionalStringArrayField(
      allowed_subject_token_clients,
      'allowed_subject_token_clients'
    );
    if (!allowedSubjectTokenClientsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedSubjectTokenClientsValidation.error,
        },
        400
      );
    }

    const allowedTokenExchangeResourcesValidation = validateOptionalStringArrayField(
      allowed_token_exchange_resources,
      'allowed_token_exchange_resources'
    );
    if (!allowedTokenExchangeResourcesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedTokenExchangeResourcesValidation.error,
        },
        400
      );
    }

    const allowedScopesValidation = validateOptionalStringArrayField(
      allowed_scopes,
      'allowed_scopes'
    );
    if (!allowedScopesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedScopesValidation.error,
        },
        400
      );
    }

    const requestableScopesValidation = validateOptionalScopeArrayField(
      requestable_scopes,
      'requestable_scopes'
    );
    if (!requestableScopesValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: requestableScopesValidation.error,
        },
        400
      );
    }

    const claimsParameterPolicyValidation = validateOptionalClaimsParameterPolicyField(
      claims_parameter_policy,
      'claims_parameter_policy'
    );
    if (!claimsParameterPolicyValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: claimsParameterPolicyValidation.error,
        },
        400
      );
    }

    const identityMappingValidation = validateOptionalIdentityMappingSelectorField(
      identity_mapping,
      'identity_mapping'
    );
    if (!identityMappingValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: identityMappingValidation.error,
        },
        400
      );
    }
    const identityMappingError = await validateOIDCIdentityMappingSelector(
      c.env,
      tenantId,
      identityMappingValidation.value
    );
    if (identityMappingError) {
      return c.json(
        { error: identityMappingError.error, error_description: identityMappingError.description },
        identityMappingError.status
      );
    }

    const informationReleaseConsentValidation = validateOptionalInformationReleaseConsentField(
      information_release_consent
    );
    if (!informationReleaseConsentValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: informationReleaseConsentValidation.error,
        },
        400
      );
    }

    const ascEnabledValidation = validateOptionalStrictBooleanField(asc_enabled, 'asc_enabled');
    if (!ascEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascEnabledValidation.error,
        },
        400
      );
    }

    const ascProtectedRequestRequiredValidation = validateOptionalStrictBooleanField(
      asc_protected_request_required,
      'asc_protected_request_required'
    );
    if (!ascProtectedRequestRequiredValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascProtectedRequestRequiredValidation.error,
        },
        400
      );
    }

    const ascSaoEnabledValidation = validateOptionalStrictBooleanField(
      asc_sao_enabled,
      'asc_sao_enabled'
    );
    if (!ascSaoEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascSaoEnabledValidation.error,
        },
        400
      );
    }

    const ascTransformedClaimsEnabledValidation = validateOptionalStrictBooleanField(
      asc_transformed_claims_enabled,
      'asc_transformed_claims_enabled'
    );
    if (!ascTransformedClaimsEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascTransformedClaimsEnabledValidation.error,
        },
        400
      );
    }

    const ascAllowedTransformedClaimsValidation = validateOptionalAscAllowedTransformedClaimsField(
      asc_allowed_transformed_claims,
      'asc_allowed_transformed_claims'
    );
    if (!ascAllowedTransformedClaimsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: ascAllowedTransformedClaimsValidation.error,
        },
        400
      );
    }

    const applicationTypeValidation = validateOptionalEnumField(
      application_type,
      'application_type',
      VALID_APPLICATION_TYPES
    );
    if (!applicationTypeValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: applicationTypeValidation.error,
        },
        400
      );
    }

    const trustGroupValidation = validateOptionalStringField(trust_group, 'trust_group');
    if (!trustGroupValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: trustGroupValidation.error,
        },
        400
      );
    }

    const browserPublicClientModeValidation = validateOptionalEnumField(
      browser_public_client_mode,
      'browser_public_client_mode',
      VALID_BROWSER_PUBLIC_CLIENT_MODES
    );
    if (!browserPublicClientModeValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: browserPublicClientModeValidation.error,
        },
        400
      );
    }

    const browserRefreshTokenPolicyValidation = validateOptionalEnumField(
      browser_refresh_token_policy,
      'browser_refresh_token_policy',
      VALID_BROWSER_REFRESH_TOKEN_POLICIES
    );
    if (!browserRefreshTokenPolicyValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: browserRefreshTokenPolicyValidation.error,
        },
        400
      );
    }

    const nativeSsoEnabledValidation = validateOptionalBooleanField(
      native_sso_enabled,
      'native_sso_enabled'
    );
    if (!nativeSsoEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: nativeSsoEnabledValidation.error,
        },
        400
      );
    }

    const nativeChannelAllowedValidation = validateOptionalBooleanField(
      native_channel_allowed,
      'native_channel_allowed'
    );
    if (!nativeChannelAllowedValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: nativeChannelAllowedValidation.error,
        },
        400
      );
    }

    const allowedChannelsValidation = validateOptionalChannelArrayField(
      allowed_channels,
      'allowed_channels'
    );
    if (!allowedChannelsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: allowedChannelsValidation.error,
        },
        400
      );
    }

    const deviceSecretRevokeEnabledValidation = validateOptionalBooleanField(
      device_secret_revoke_enabled,
      'device_secret_revoke_enabled'
    );
    if (!deviceSecretRevokeEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretRevokeEnabledValidation.error,
        },
        400
      );
    }

    const deviceSecretRevokeTrustGroupsValidation = validateOptionalStringArrayField(
      device_secret_revoke_trust_groups,
      'device_secret_revoke_trust_groups'
    );
    if (!deviceSecretRevokeTrustGroupsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretRevokeTrustGroupsValidation.error,
        },
        400
      );
    }

    const deviceSecretIntrospectionEnabledValidation = validateOptionalBooleanField(
      device_secret_introspection_enabled,
      'device_secret_introspection_enabled'
    );
    if (!deviceSecretIntrospectionEnabledValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretIntrospectionEnabledValidation.error,
        },
        400
      );
    }

    const deviceSecretIntrospectionTrustGroupsValidation = validateOptionalStringArrayField(
      device_secret_introspection_trust_groups,
      'device_secret_introspection_trust_groups'
    );
    if (!deviceSecretIntrospectionTrustGroupsValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: deviceSecretIntrospectionTrustGroupsValidation.error,
        },
        400
      );
    }

    const defaultResourceValidation = validateOptionalStringField(
      default_resource,
      'default_resource'
    );
    if (!defaultResourceValidation.ok) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: defaultResourceValidation.error,
        },
        400
      );
    }

    if (delegation_mode !== undefined && !VALID_DELEGATION_MODES.has(delegation_mode)) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'delegation_mode must be one of none, delegation, impersonation',
        },
        400
      );
    }

    const hasClientUpdates = [
      envelope.data.webauthn_related_origins,
      client_name,
      description,
      redirect_uris,
      grant_types,
      response_types,
      token_endpoint_auth_method,
      scope,
      logo_uri,
      client_uri,
      policy_uri,
      tos_uri,
      is_trusted,
      skip_consent,
      allow_claims_without_scope,
      claims_parameter_policy,
      identity_mapping,
      information_release_consent,
      asc_enabled,
      asc_protected_request_required,
      asc_sao_enabled,
      asc_transformed_claims_enabled,
      asc_allowed_transformed_claims,
      allowed_redirect_origins,
      require_pkce,
      minimum_ial,
      initiate_login_uri,
      login_ui_url,
      application_type,
      trust_group,
      browser_public_client_mode,
      browser_refresh_token_policy,
      native_sso_enabled,
      native_channel_allowed,
      allowed_channels,
      device_secret_revoke_enabled,
      device_secret_revoke_trust_groups,
      device_secret_introspection_enabled,
      device_secret_introspection_trust_groups,
      token_exchange_allowed,
      allowed_subject_token_clients,
      allowed_token_exchange_resources,
      delegation_mode,
      client_credentials_allowed,
      allowed_scopes,
      requestable_scopes,
      default_scope,
      default_audience,
      default_resource,
      id_token_signed_response_alg,
      userinfo_signed_response_alg,
      subject_type,
      sector_identifier_uri,
      ...Object.values(advanced),
    ].some((v) => v !== undefined);
    const hasRegistryUpdate = webOriginRegistryPayload !== undefined;
    const hasUpdates = hasClientUpdates || hasRegistryUpdate;

    if (!hasUpdates) {
      return c.json({
        success: true,
        message: 'No changes to update',
      });
    }

    const agentExpectedUpdatedAt = c.get('agentExpectedClientUpdatedAt' as never) as
      | number
      | undefined;
    if (
      internal.expectedUpdatedAt !== undefined &&
      internal.expectedUpdatedAt !== existingClient.updated_at
    )
      return c.json({ error: 'conflict', reason: 'version_conflict' }, 409);
    if (
      agentExpectedUpdatedAt !== undefined &&
      agentExpectedUpdatedAt !== existingClient.updated_at
    )
      return c.json(
        {
          error: 'precondition_failed',
          error_description: 'The client changed after the Agent plan validated it',
        },
        412
      );
    const updateInput: UpdateClientInput = {
      ...advanced,
      client_name,
      description: descriptionValidation.value,
      redirect_uris: redirectUrisValidation.value,
      grant_types: grantTypesValidation.value,
      response_types,
      token_endpoint_auth_method: tokenEndpointAuthMethodValidation.value,
      scope,
      logo_uri,
      client_uri,
      policy_uri,
      tos_uri,
      is_trusted,
      skip_consent,
      allow_claims_without_scope,
      claims_parameter_policy: claimsParameterPolicyValidation.value,
      identity_mapping: identityMappingValidation.value,
      information_release_consent: informationReleaseConsentValidation.value,
      asc_enabled: ascEnabledValidation.value ?? undefined,
      asc_protected_request_required: ascProtectedRequestRequiredValidation.value ?? undefined,
      asc_sao_enabled: ascSaoEnabledValidation.value ?? undefined,
      asc_transformed_claims_enabled: ascTransformedClaimsEnabledValidation.value ?? undefined,
      asc_allowed_transformed_claims: ascAllowedTransformedClaimsValidation.value,
      allowed_redirect_origins: validatedAllowedOrigins,
      webauthn_related_origins: envelope.data.webauthn_related_origins,
      require_pkce: requirePkceValidation.value,
      minimum_ial: minimumIalValidation.value,
      initiate_login_uri,
      login_ui_url,
      application_type: applicationTypeValidation.value,
      trust_group: trustGroupValidation.value,
      browser_public_client_mode: browserPublicClientModeValidation.value,
      browser_refresh_token_policy: browserRefreshTokenPolicyValidation.value,
      native_sso_enabled: nativeSsoEnabledValidation.value,
      native_channel_allowed: nativeChannelAllowedValidation.value,
      allowed_channels: allowedChannelsValidation.value,
      device_secret_revoke_enabled: deviceSecretRevokeEnabledValidation.value,
      device_secret_revoke_trust_groups: deviceSecretRevokeTrustGroupsValidation.value,
      device_secret_introspection_enabled: deviceSecretIntrospectionEnabledValidation.value,
      device_secret_introspection_trust_groups:
        deviceSecretIntrospectionTrustGroupsValidation.value,
      token_exchange_allowed,
      allowed_subject_token_clients: allowedSubjectTokenClientsValidation.value,
      allowed_token_exchange_resources: allowedTokenExchangeResourcesValidation.value,
      delegation_mode,
      client_credentials_allowed,
      allowed_scopes: allowedScopesValidation.value,
      requestable_scopes: requestableScopesValidation.value,
      default_scope,
      default_audience,
      default_resource: defaultResourceValidation.value,
      id_token_signed_response_alg: idTokenSigningAlgorithmValidation.value,
      userinfo_signed_response_alg: userInfoSigningAlgorithmValidation.value,
      subject_type,
      sector_identifier_uri,
    };
    const effectiveClient = {
      ...existingClient,
      ...Object.fromEntries(Object.entries(updateInput).filter(([, value]) => value !== undefined)),
    };
    if (updateInput.trust_group !== undefined)
      effectiveClient.trust_group_id = updateInput.trust_group;
    effectiveClient.application_type ??= 'web';
    effectiveClient.browser_refresh_token_policy ??= 'disabled';
    const beforeRegistry = await getWebOriginRegistry(
      c.env,
      tenantId,
      clientId,
      authCtx.coreAdapter,
      { bypassCache: true }
    );
    const afterRegistry =
      webOriginRegistryPayload === undefined
        ? beforeRegistry
        : {
            origins: normalizeRegistryInput(webOriginRegistryPayload),
          };
    const beforeTrust = {
      ...clientTrustSettings(existingClient),
      web_origin_registry: beforeRegistry,
    };
    const afterTrust = {
      ...clientTrustSettings(effectiveClient),
      web_origin_registry: afterRegistry,
    };
    const level = classifyClientTrustTransition({
      before: { ...beforeTrust, enabled: existingClient.enabled },
      after: { ...afterTrust, enabled: effectiveClient.enabled },
    });
    const validateConfiguration = requiresClientConfigurationValidation(
      effectiveClient.enabled,
      level
    );
    if (validateConfiguration) {
      const missing = clientEnableBlockers(effectiveClient);
      if (missing.length)
        return c.json({ error: 'client_configuration_required_to_enable', missing }, 400);
    }
    if (keyChanged || validateConfiguration) {
      const keyError = await storedClientKeySettingsProblem(
        {
          jwks: advanced.jwks !== undefined ? advanced.jwks : existingClient.jwks,
          jwks_uri: advanced.jwks_uri !== undefined ? advanced.jwks_uri : existingClient.jwks_uri,
          token_endpoint_auth_signing_alg:
            advanced.token_endpoint_auth_signing_alg !== undefined
              ? advanced.token_endpoint_auth_signing_alg
              : existingClient.token_endpoint_auth_signing_alg,
        },
        effectiveTokenEndpointAuthMethod,
        true,
        validateConfiguration
      );
      if (keyError) return c.json({ error: 'invalid_request', error_description: keyError }, 400);
    }
    const mappingChanged =
      identityMappingValidation.value !== undefined &&
      !identityMappingLevelHistoryChoicesEqual(
        'client',
        existingClient.identity_mapping,
        identityMappingValidation.value
      );
    const judged = await judgeSignInChange(c.env, tenantId, () =>
      clientUpdateSignInChanges({
        tenantId,
        clientId,
        update: updateInput,
        mappingChanged,
        origins: webOriginRegistryPayload === undefined ? undefined : afterRegistry.origins,
      })
    );
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
    const refused = await requireClientTrustStepUp(c, {
      tenantId,
      targetIds: [clientId],
      level,
      resourceVersion: String(existingClient.updated_at),
      clientName: existingClient.client_name,
      params: {
        action: internal.via === 'restore' ? 'client.restore' : 'client.update',
        enabled: effectiveClient.enabled,
        expected_updated_at: existingClient.updated_at,
        trust_sha256: await clientTrustDigest(
          clientTrustSettings({
            ...updateInput,
            ...(webOriginRegistryPayload === undefined
              ? {}
              : { web_origin_registry: afterRegistry }),
          })
        ),
        ...(level === 'L2'
          ? {
              effective_trust_sha256: await clientTrustDigest({
                ...clientTrustSettings(afterTrust),
                trust_policy: await clientTrustPolicy(authCtx.coreAdapter, tenantId, clientId),
              }),
            }
          : {}),
      },
    });
    if (refused) return refused;
    const expectedUpdatedAt =
      internal.expectedUpdatedAt ?? agentExpectedUpdatedAt ?? existingClient.updated_at;
    if (
      internal.expectedUpdatedAt !== undefined &&
      existingClient.updated_at !== internal.expectedUpdatedAt
    ) {
      return c.json({ error: 'conflict', reason: 'version_conflict' }, 409);
    }
    let history: IdentityMappingLevelHistoryRow | undefined;
    let historyAdmin: DatabaseAdapter | undefined;
    if (mappingChanged) {
      try {
        const adminAuth = c.get('adminAuth' as never) as AdminAuthContext | undefined;
        historyAdmin = requireAdminDatabaseAdapter(c.env, 'identity-mapping-client-history');
        history = await prepareIdentityMappingLevelHistory(historyAdmin, {
          id: crypto.randomUUID(),
          tenantId,
          tier: 'client',
          clientId,
          before: normalizeIdentityMappingLevelHistoryChoice(
            'client',
            existingClient.identity_mapping
          ),
          after: normalizeIdentityMappingLevelHistoryChoice(
            'client',
            identityMappingValidation.value
          ),
          actorId: adminAuth?.actorId ?? adminAuth?.userId ?? 'system',
          actorType: adminAuth?.actorType ?? 'human',
          via: internal.via ?? 'client',
          sourceVersion: String(expectedUpdatedAt),
          now: Math.max(Date.now(), existingClient.updated_at + 1),
        });
      } catch {
        return c.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'The change history could not be prepared',
          },
          503
        );
      }
    }
    const finalizeHistory = async (): Promise<void> => {
      if (!history || !historyAdmin) return;
      const receipt = await readIdentityMappingClientHistoryReceipt(
        authCtx.coreAdapter,
        tenantId,
        history.id
      );
      if (!receipt) throw new Error('history_receipt_missing');
      if (
        receipt.actorId !== history.actor_id ||
        receipt.actorType !== history.actor_type ||
        receipt.via !== history.via ||
        receipt.bulkId !== history.bulk_id
      )
        throw new Error('history_receipt_mismatch');
      await finalizeIdentityMappingLevelHistoryFromReceipt(c.env, historyAdmin, {
        historyId: receipt.historyId,
        tenantId: receipt.tenantId,
        clientId: receipt.clientId,
        before: JSON.parse(receipt.beforeJson) as Record<string, unknown> | null,
        after: JSON.parse(receipt.afterJson) as Record<string, unknown> | null,
        expectedSourceVersion: String(receipt.expectedUpdatedAt),
        sourceVersion: receipt.sourceVersion,
      });
      await ackIdentityMappingClientHistoryReceipt(authCtx.coreAdapter, tenantId, history.id);
      await historyAdmin.execute(
        `UPDATE admin_config_history SET receipt_acknowledged_at=?
          WHERE tenant_id=? AND resource_type='identity_mapping_level' AND id=? AND status='committed'`,
        [Date.now(), tenantId, history.id]
      );
    };
    let updatedClient: typeof existingClient | null;
    const directoryAudit = adminDirectoryAuditCoCommitEnabled(c.env);
    const updateClient = async (directoryMarker?: AdminDirectoryMarker) =>
      hasUpdates
        ? await authCtx.repositories.client.update(
            clientId,
            updateInput,
            expectedUpdatedAt === undefined
              ? undefined
              : {
                  expectedUpdatedAt,
                  webOriginRegistry: webOriginRegistryPayload,
                  ...(history
                    ? {
                        identityMappingHistoryReceipt: {
                          historyId: history.id,
                          tenantId,
                          clientId,
                          beforeJson: history.before_json,
                          afterJson: history.after_json,
                          actorId: history.actor_id,
                          actorType: history.actor_type,
                          via: internal.via ?? 'client',
                          bulkId: history.bulk_id,
                          createdAt: history.created_at,
                        },
                      }
                    : {}),
                  ...(directoryMarker ? { directoryMarker } : {}),
                }
          )
        : existingClient;
    try {
      updatedClient = directoryAudit
        ? // The update and its audit marker in one Core batch, between the intent and the outcome
          // recorded in the Admin database (admin-directory-audited-mutation.ts).
          await runAdminDirectoryAuditedWrite(c, {
            action: 'client.updated',
            resourceId: clientId,
            fence: judged.fence,
            core: authCtx.coreAdapter,
            intentMetadata: {
              ...(Object.keys(advanced).length ? { advanced_fields: Object.keys(advanced) } : {}),
            },
            change: async (marker) => {
              const client = await updateClient(marker);
              return {
                value: client,
                applied: client !== null,
                metadata: {
                  client_name: client?.client_name,
                  ...(minimumIalValidation.value !== undefined
                    ? { minimum_ial: client?.minimum_ial ?? null }
                    : {}),
                  ...(Object.keys(advanced).length
                    ? { advanced_fields: Object.keys(advanced) }
                    : {}),
                  ...(internal.restoreAudit
                    ? {
                        restored_from: internal.restoreAudit.restoredFrom,
                        ...(internal.restoreAudit.reason
                          ? { restore_reason: internal.restoreAudit.reason }
                          : {}),
                      }
                    : {}),
                  ...(client && existingClient.enabled !== client.enabled
                    ? { enabled_changed: client.enabled ? 'client.enabled' : 'client.disabled' }
                    : {}),
                },
              };
            },
          })
        : await updateClient();
      if (history && historyAdmin) {
        if (updatedClient) await finalizeHistory();
        else {
          // A missing receipt on the primary proves this operation did not commit a body write.
          const receipt = await readIdentityMappingClientHistoryReceipt(
            authCtx.coreAdapter,
            tenantId,
            history.id
          );
          if (receipt) throw new Error('history_commit_result_unknown');
          await abortIdentityMappingLevelHistory(historyAdmin, history.id, tenantId);
        }
      }
    } catch (error) {
      if (error instanceof AdminDirectoryFenceLostError) {
        // The update was never attempted: its prepared history says so.
        if (history && historyAdmin)
          await abortIdentityMappingLevelHistory(historyAdmin, history.id, tenantId);
        return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
      }
      // The Core RPC may have committed before its response was lost. Keep the pending row and
      // its non-expiring receipt for reconciliation; never repeat the client update here.
      return c.json(
        { error: 'temporarily_unavailable', ...(history ? { operation_id: history.id } : {}) },
        503
      );
    }

    if (hasUpdates && !updatedClient && expectedUpdatedAt !== undefined) {
      return c.json(
        {
          error: agentExpectedUpdatedAt !== undefined ? 'precondition_failed' : 'conflict',
          ...(agentExpectedUpdatedAt !== undefined
            ? { error_description: 'The client changed after the Agent plan validated it' }
            : { reason: 'version_conflict' }),
        },
        agentExpectedUpdatedAt !== undefined ? 412 : 409
      );
    }

    const webOriginRegistry = await getWebOriginRegistry(
      c.env,
      tenantId,
      clientId,
      authCtx.coreAdapter,
      { bypassCache: true }
    );
    if (hasRegistryUpdate) await invalidateWebOriginRegistryCache(c.env, tenantId, clientId);
    if (!directoryAudit && updatedClient && existingClient.enabled !== updatedClient.enabled) {
      const action = updatedClient.enabled ? 'client.enabled' : 'client.disabled';
      await recordAdminOperationAudit(c, {
        action: action,
        resourceType: 'client',
        resourceId: clientId,
        metadata: {},
      });
    }

    const log = getLogger(c).module('ADMIN-CLIENT');
    try {
      await invalidateClientCache(c.env, clientId, tenantId);
    } catch {
      log.warn('Failed to invalidate client cache', { action: 'cache_invalidate', clientId });
    }

    publishEvent(c, {
      type: CLIENT_EVENTS.UPDATED,
      tenantId,
      data: {
        clientId,
      } satisfies ClientEventData,
    }).catch((err: unknown) => {
      log.error(
        'Failed to publish client.updated event',
        { action: 'publish_event' },
        err as Error
      );
    });

    // A change of the identity assurance a client requires is recorded with the new value.
    const minimumIalChange =
      minimumIalValidation.value !== undefined
        ? { minimum_ial: updatedClient?.minimum_ial ?? null }
        : {};
    // With the directory audit the outcome above is this record.
    if (!directoryAudit)
      await recordAdminOperationAudit(c, {
        action: 'client.updated',
        resourceType: 'client',
        resourceId: clientId,
        metadata: {
          client_name: updatedClient?.client_name,
          ...minimumIalChange,
          ...(Object.keys(advanced).length ? { advanced_fields: Object.keys(advanced) } : {}),
          ...(internal.restoreAudit
            ? {
                restored_from: internal.restoreAudit.restoredFrom,
                ...(internal.restoreAudit.reason
                  ? { restore_reason: internal.restoreAudit.reason }
                  : {}),
              }
            : {}),
        },
      });

    // Only an update that touches token exchange is told what the tenant's ceilings mean for it.
    const tokenExchangeWarnings =
      updatedClient && (token_exchange_allowed !== undefined || delegation_mode !== undefined)
        ? await tokenExchangeCeilingWarnings(c, tenantId, updatedClient)
        : [];

    if (updatedClient) {
      const { client_secret_hash: _excluded, ...clientWithoutHash } = updatedClient;
      return c.json({
        success: true,
        ...(tokenExchangeWarnings.length > 0 && { warnings: tokenExchangeWarnings }),
        client: {
          ...clientWithoutHash,
          enable_blockers: clientEnableBlockers(updatedClient),
          system_managed: isSystemManagedClient(updatedClient),
          updated_at: toMilliseconds(updatedClient.updated_at),
          jwks: readPublicClientJwks(updatedClient.jwks),
          post_logout_redirect_uris: parseClientStringArray(
            updatedClient.post_logout_redirect_uris,
            []
          ),
          redirect_uris: parseClientStringArray(updatedClient.redirect_uris, []),
          grant_types: parseClientStringArray(updatedClient.grant_types, ['authorization_code']),
          response_types: parseClientStringArray(updatedClient.response_types, ['code']),
          contacts: updatedClient.contacts
            ? parseClientStringArray(updatedClient.contacts, [])
            : [],
          allowed_subject_token_clients: updatedClient.allowed_subject_token_clients
            ? parseClientStringArray(updatedClient.allowed_subject_token_clients, [])
            : [],
          allowed_token_exchange_resources: updatedClient.allowed_token_exchange_resources
            ? parseClientStringArray(updatedClient.allowed_token_exchange_resources, [])
            : [],
          allowed_scopes: updatedClient.allowed_scopes
            ? parseClientStringArray(updatedClient.allowed_scopes, [])
            : [],
          requestable_scopes: updatedClient.requestable_scopes
            ? parseClientStringArray(updatedClient.requestable_scopes, [])
            : [],
          allowed_channels: updatedClient.allowed_channels
            ? parseClientStringArray(updatedClient.allowed_channels, [])
            : [],
          claims_parameter_policy: parseClaimsParameterPolicyField(
            updatedClient.claims_parameter_policy
          ),
          identity_mapping: parseIdentityMappingSelectorField(updatedClient.identity_mapping),
          webauthn_related_origins: readWebAuthnRelatedOrigins(
            updatedClient?.webauthn_related_origins
          ),
          information_release_consent: readInformationReleaseConsentSetting(
            updatedClient.information_release_consent
          ),
          asc_allowed_transformed_claims: updatedClient.asc_allowed_transformed_claims
            ? parseClientStringArray(updatedClient.asc_allowed_transformed_claims, [])
            : null,
          device_secret_revoke_trust_groups: updatedClient.device_secret_revoke_trust_groups
            ? parseClientStringArray(updatedClient.device_secret_revoke_trust_groups, [])
            : [],
          device_secret_introspection_trust_groups:
            updatedClient.device_secret_introspection_trust_groups
              ? parseClientStringArray(updatedClient.device_secret_introspection_trust_groups, [])
              : [],
          web_origin_registry: webOriginRegistry,
        },
      });
    }

    return c.json({
      success: true,
      client: updatedClient,
    });
  } catch (error) {
    logSanitizedError('Admin client update error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to update client',
      },
      500
    );
  }
}

export async function adminClientDeleteHandler(c: Context<{ Bindings: Env }>) {
  try {
    const clientId = c.req.param('id')!;
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    if (!(await authCtx.repositories.client.exists(clientId)))
      return c.json({ error: 'not_found' }, 404);
    const where = { tenant_id: tenantId, client_id: clientId };
    const judged = await judgeSignInChange(c.env, tenantId, () => [
      { table: 'oauth_clients', where, delete: true },
      { table: 'web_origin_registry', where, delete: true },
    ]);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
    const refused = await requireClientTrustStepUp(c, {
      tenantId,
      targetIds: [clientId],
      level: 'L1',
      params: { action: 'client.delete' },
    });
    if (refused) return refused;
    const directoryAudit = adminDirectoryAuditCoCommitEnabled(c.env);
    // With the directory audit, the client's configuration is dealt with before the intent: the
    // deployment that enables it supplies CLIENT_OWNED_CONFIGURATION, whose answer there is a
    // check that writes nothing (it refuses while the client has configuration it cannot delete).
    if (directoryAudit) await deleteClientOwnedConfiguration(c.env, tenantId, clientId);
    const deleted = directoryAudit
      ? // Between the intent and the outcome recorded in the Admin database
        // (admin-directory-audited-mutation.ts); the alias follows in the action's follow-up.
        await runAdminDirectoryAuditedWrite(c, {
          action: 'client.deleted',
          resourceId: clientId,
          fence: judged.fence,
          core: authCtx.coreAdapter,
          change: (marker) => deleteClientWithDirectoryMarker(c, tenantId, clientId, marker),
        })
      : await deleteClientAndOwnedPolicy(c, tenantId, clientId);

    if (!deleted) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const log = getLogger(c).module('ADMIN-CLIENT');
    try {
      await invalidateClientCacheOnDelete(c.env, clientId, tenantId);
      await invalidateWebOriginRegistryCache(c.env, tenantId, clientId);
    } catch {
      log.warn('Failed to invalidate client cache on delete', {
        action: 'cache_invalidate',
        clientId,
      });
    }

    publishEvent(c, {
      type: CLIENT_EVENTS.DELETED,
      tenantId,
      data: {
        clientId,
      } satisfies ClientEventData,
    }).catch((err: unknown) => {
      log.error(
        'Failed to publish client.deleted event',
        { action: 'publish_event' },
        err as Error
      );
    });

    // With the directory audit the outcome recorded above is this record.
    if (!directoryAudit)
      await recordAdminOperationAudit(c, {
        action: 'client.deleted',
        resourceType: 'client',
        resourceId: clientId,
        metadata: {},
      });

    return c.json({
      success: true,
      message: 'Client deleted successfully',
    });
  } catch (error) {
    if (error instanceof AdminDirectoryFenceLostError) return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
    logSanitizedError('Admin client delete error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to delete client',
      },
      500
    );
  }
}

export async function adminClientsBulkDeleteHandler(c: Context<{ Bindings: Env }>) {
  try {
    const body = await c.req.json<{ client_ids: string[] }>();
    const { client_ids } = body;

    if (
      !client_ids ||
      !Array.isArray(client_ids) ||
      client_ids.length === 0 ||
      client_ids.some((id) => typeof id !== 'string' || !id.trim())
    ) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'client_ids array is required',
        },
        400
      );
    }

    if (client_ids.length > 100) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Cannot delete more than 100 clients at once',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const refused = await requireClientTrustStepUp(c, {
      tenantId,
      targetIds: client_ids,
      level: 'L1',
      params: { action: 'client.bulk_delete' },
    });
    if (refused) return refused;
    const log = getLogger(c).module('ADMIN-CLIENT');
    const successfullyDeletedIds: string[] = [];
    const failedIds: string[] = [];
    for (const clientId of client_ids) {
      try {
        if (await deleteClientAndOwnedPolicy(c, tenantId, clientId)) {
          successfullyDeletedIds.push(clientId);
        } else {
          failedIds.push(clientId);
        }
      } catch (error) {
        failedIds.push(clientId);
        log.warn('Failed to delete client and owned configuration', {
          action: 'client_delete_cleanup',
          clientId,
          error: error instanceof Error ? error.message : 'unknown_error',
        });
      }
    }
    for (const clientId of successfullyDeletedIds) {
      try {
        await c.env.CLIENTS_CACHE.delete(buildKVKey('client', clientId, tenantId));
        await invalidateWebOriginRegistryCache(c.env, tenantId, clientId);
      } catch {
        log.warn('Failed to invalidate client cache', { action: 'cache_invalidate', clientId });
      }
    }

    const errors =
      failedIds.length > 0
        ? failedIds.map((id) => `Failed to delete ${id}: client not found or delete failed`)
        : undefined;

    scheduleAdminAuditLog(c, 'client.bulk_deleted', null, 'success', {
      deleted_count: successfullyDeletedIds.length,
      requested_count: client_ids.length,
      failed_count: failedIds.length,
      deleted_ids: successfullyDeletedIds,
      failed_ids: failedIds.length > 0 ? failedIds : undefined,
    });

    return c.json({
      success: true,
      deleted: successfullyDeletedIds.length,
      requested: client_ids.length,
      errors,
    });
  } catch (error) {
    logSanitizedError('Admin clients bulk delete error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to delete clients',
      },
      500
    );
  }
}

export async function adminClientRegenerateSecretHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-CLIENT');
  const tenantId = getTenantIdFromContext(c);
  const clientId = c.req.param('id')!;

  if (!clientId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const body = await c.req
      .json<{
        revoke_existing_tokens?: boolean;
        grace_period_hours?: number;
      }>()
      .catch(() => ({ revoke_existing_tokens: undefined, grace_period_hours: undefined }));

    if (
      body.revoke_existing_tokens !== undefined &&
      typeof body.revoke_existing_tokens !== 'boolean'
    )
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'revoke_existing_tokens', reason: 'Must be boolean' },
      });
    // The restricted Core writer of the audited path has no right on, and the Core schema has no,
    // refresh token table to revoke from: refuse before any write.
    if (body.revoke_existing_tokens === true && adminDirectoryAuditCoCommitEnabled(c.env))
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'revoke_existing_tokens', reason: 'Not supported in this deployment' },
      });
    const gracePeriodHours = body.grace_period_hours;
    if (
      gracePeriodHours !== undefined &&
      (!Number.isInteger(gracePeriodHours) || gracePeriodHours < 1 || gracePeriodHours > 168)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'grace_period_hours', reason: 'Must be between 1 and 168 hours' },
      });
    }

    const adapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const client = await createAuthContextFromHono(c, tenantId).repositories.client.findByClientId(
      clientId
    );

    if (!client || client.tenant_id !== tenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    if (requiresClientConfigurationValidation(client.enabled, 'L2')) {
      const missing = clientEnableBlockers({ ...client, client_secret_hash: 'replacement' });
      if (missing.length)
        return c.json({ error: 'client_configuration_required_to_enable', missing }, 400);
      const keyError = await storedClientKeySettingsProblem(
        client,
        client.token_endpoint_auth_method,
        true,
        true
      );
      if (keyError) return c.json({ error: 'invalid_request', error_description: keyError }, 400);
    }

    // The login client has no secret: with one it could not sign anyone in.
    const judged = await judgeSignInChange(c.env, tenantId, () => [
      {
        table: 'oauth_clients',
        where: { tenant_id: tenantId, client_id: clientId },
        set: { client_secret_hash: 'replacement' },
      },
    ]);
    if (judged.refusal || judged.conflict) markIdempotentResponseRetryable(c);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return c.json(SIGN_IN_CHANGE_CONFLICT, 409);

    const refused = await requireAdminStepUp(
      c as unknown as Parameters<typeof requireAdminStepUp>[0],
      {
        operation: 'client.secret.rotate',
        approvalSummary: clientApprovalSummary({
          clientIds: [clientId],
          clientName: client.client_name,
        }),
        ...(client.enabled ? { alsoCovers: ['client.trust.activate' as const] } : {}),
        resourceVersion: client.updated_at,
        targetTenantId: tenantId,
        targetIds: [clientId],
        params: {
          action: 'client.secret.rotate',
          enabled: client.enabled,
          expected_updated_at: client.updated_at,
          revoke_existing_tokens: body.revoke_existing_tokens === true,
          grace_period_hours: gracePeriodHours ?? null,
          ...(client.enabled
            ? {
                effective_trust_sha256: await clientTrustDigest({
                  ...clientTrustSettings(client),
                  web_origin_registry: await getWebOriginRegistry(
                    c.env,
                    tenantId,
                    clientId,
                    adapter,
                    { bypassCache: true }
                  ),
                  trust_policy: await clientTrustPolicy(adapter, tenantId, clientId),
                }),
              }
            : {}),
        },
      }
    );
    if (refused) return refused;

    const randomBytes = new Uint8Array(32);
    crypto.getRandomValues(randomBytes);
    const newSecret = Array.from(randomBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const newSecretHash = await hashClientSecret(newSecret);
    const nowTs = Math.floor(Date.now() / 1000);

    if (gracePeriodHours) {
      log.warn('Grace period requested but not supported in current schema', {
        action: 'regenerate_secret',
        clientId,
        gracePeriodHours,
      });
    }

    const rotation = {
      sql: 'UPDATE oauth_clients SET client_secret_hash = ?, updated_at = ? WHERE tenant_id = ? AND client_id = ? AND updated_at = ?',
      params: [
        newSecretHash,
        Math.max(Date.now(), client.updated_at + 1),
        tenantId,
        clientId,
        client.updated_at,
      ],
    };
    let revokedTokens = 0;
    let rotated: { rowsAffected: number };
    const directoryAudit = adminDirectoryAuditCoCommitEnabled(c.env);
    if (directoryAudit) {
      // The rotation with its audit marker in one Core batch (a token revocation is refused above),
      // between the intent and the outcome recorded in the Admin database
      // (admin-directory-audited-mutation.ts). The marker is selected by the new hash: a random
      // secret's, so it exists exactly when this rotation committed.
      ({ rotated } = await runAdminDirectoryAuditedWrite(c, {
        action: 'client.secret_regenerated',
        resourceId: clientId,
        fence: judged.fence,
        core: adapter,
        intentMetadata: {
          grace_period_hours: gracePeriodHours,
          revoke_existing_tokens: body.revoke_existing_tokens === true,
        },
        change: async (marker) => {
          const { statement } = marker({
            table: 'oauth_clients',
            where: 'tenant_id = ? AND client_id = ? AND client_secret_hash = ?',
            params: [tenantId, clientId, newSecretHash],
          });
          const results = await adapter.batch([rotation, statement]);
          const done = results[0] ?? { rowsAffected: 0 };
          const applied = done.rowsAffected === 1 && results[1]?.rowsAffected === 1;
          return {
            value: { rotated: done },
            applied,
            metadata: { grace_period_hours: gracePeriodHours, revoked_tokens: 0 },
          };
        },
      }));
    } else if (body.revoke_existing_tokens) {
      const guard = [tenantId, clientId, client.updated_at];
      const statements = [
        ...(adapter.getType() === 'postgres'
          ? [
              {
                sql: 'SELECT 1 FROM oauth_clients WHERE tenant_id = ? AND client_id = ? AND updated_at = ? FOR UPDATE',
                params: guard,
              },
            ]
          : []),
        {
          sql: `UPDATE refresh_tokens SET revoked = 1, revoked_at = ? WHERE tenant_id = ? AND client_id = ? AND revoked = 0
          AND EXISTS (SELECT 1 FROM oauth_clients WHERE tenant_id = ? AND client_id = ? AND updated_at = ?)`,
          params: [nowTs, tenantId, clientId, ...guard],
        },
        rotation,
      ];
      const results = await adapter.batch(statements);
      rotated = results[results.length - 1];
      revokedTokens = results[results.length - 2].rowsAffected;
    } else rotated = await adapter.execute(rotation.sql, rotation.params);
    if (!rotated.rowsAffected)
      return c.json({ error: 'conflict', reason: 'version_conflict' }, 409);

    try {
      await c.env.CLIENTS_CACHE.delete(buildKVKey('client', clientId, tenantId));
    } catch {
      log.warn('Failed to invalidate client cache after secret regeneration', {
        action: 'cache_invalidate',
        clientId,
      });
    }

    // With the directory audit the outcome recorded above is this record.
    if (!directoryAudit)
      await recordAdminOperationAudit(c, {
        action: 'client.secret_regenerated',
        resourceType: 'client',
        resourceId: clientId,
        metadata: {
          grace_period_hours: gracePeriodHours,
          revoked_tokens: revokedTokens,
        },
      });

    log.info('Client secret regenerated', {
      action: 'client_secret_regenerate',
      clientId,
      gracePeriodHours,
      revokedTokens,
    });

    c.header('Cache-Control', 'no-store');

    return c.json({
      client_id: clientId,
      client_secret: newSecret,
      created_at: new Date(nowTs * 1000).toISOString(),
      revoked_tokens: revokedTokens,
    });
  } catch (error) {
    if (error instanceof AdminDirectoryFenceLostError) {
      markIdempotentResponseRetryable(c);
      return c.json(SIGN_IN_CHANGE_CONFLICT, 409);
    }
    logSanitizedError('Admin client regenerate secret error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/** Reads remain defensive for historical records; mutations reject rather than redact keys. */
function readPublicClientJwks(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    return publicJwkSet(JSON.parse(value)) ?? null;
  } catch {
    return null;
  }
}
