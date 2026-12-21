import { samlAdvancedSettingsProblem } from './advanced-settings-validation';
import {
  assertInboundMappingGraph,
  inboundProfileTargets,
} from '@authrim/ar-lib-core/services/inbound-identity-mapping';
import { emitLogIcebergRow } from '@authrim/ar-lib-core/services/log-iceberg-emitter';
import { resolveSAMLMappingSetOwner } from '../mapping-set-owner';
import { hasNonSAMLMappingOutput } from './mapping-output-validation';
import {
  findValidActiveFederationRuntimeDocument,
  resolveActiveFederationSnapshotHash,
} from './federation-source-json';
/**
 * SAML Provider Admin API
 *
 * CRUD operations for SAML IdP and SP configurations.
 * Uses the consolidated external_identity_providers table.
 *
 * GET    /saml/admin/providers     - List all SAML providers
 * POST   /saml/admin/providers     - Create new provider
 * GET    /saml/admin/providers/:id - Get provider details
 * PUT    /saml/admin/providers/:id - Update provider
 * DELETE /saml/admin/providers/:id - Delete provider
 * POST   /saml/admin/providers/:id/import-metadata - Import metadata
 */

import type { Context } from 'hono';
import type { AdminAuthContext, DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import type {
  SAMLSPConfig,
  SAMLIdPConfig,
  SAMLProviderCreateRequest,
  SAMLProviderUpdateRequest,
  MetadataImportRequest,
  SAMLSPProfile,
  SAMLAttributeReleaseRule,
  SAMLMetadataRequestedAttribute,
  SAMLMetadataRefreshStatus,
  SAMLMetadataRefreshPolicy,
  SAMLAttributePresetId,
  SAMLFederationTrustProfile,
  SAMLFederationIdPSelection,
  SAMLFederationRuntimeResolutionPolicy,
  SAMLMetadataBatchCreateResult,
  SAMLMetadataBatchStatusResponse,
  SAMLMetadataEntityListResponse,
  SAMLMetadataEntitySummary,
  SAMLMetadataVerificationSummary,
  SAMLCertificateValidationSummary,
  SAMLJitEmailLinkingPolicy,
  NameIDFormat,
  SamlProvisioningDefaults,
} from '@authrim/ar-lib-core';
import {
  ADMIN_PERMISSIONS,
  profileUpdateFieldsProblem,
  validateExternalUrl,
  safeFetch,
  safeFetchText,
  createAuthContextFromHono,
  resolveAuthCorePersistenceAdapterFromEnv,
  requireAdminDatabaseAdapter,
  requireDedicatedAdminDatabaseAdapter,
  resolveRuntimeIdentityMappingBinding,
  isVirtualCanonicalCatalogVersion,
  loadCustomClaimSchemaCatalogEntries,
  mergeCanonicalCatalogEntries,
  loadDestinationProfileConsentDescriptor,
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  createLogger,
  createAuditLog,
  hasAdminPermission,
  bumpAuthenticationMethodsCacheRevision,
  readRequestJsonWithLimit,
  resolveSamlProvisioningDefaults,
  isAAL,
  isIAL,
  samlDestinationPolicyCoversProfile,
  PLATFORM_MAPPING_TENANT_ID,
  findRenamedOutputAttributes,
  tenantCapabilityRefusal,
  carriesMetadataUrl,
  sameMetadataUrlValue,
  parseInformationReleaseConsentSetting,
} from '@authrim/ar-lib-core';
import {
  parseXml,
  findElement,
  findElements,
  getAttribute,
  getTextContent,
} from '../common/xml-utils';
import { SAML_NAMESPACES, BINDING_URIS, NAMEID_FORMATS } from '../common/constants';
import { requireSAMLTenantId, resolveSAMLTenantIdFromContext } from '../common/tenant';
import {
  SAML_BUILTIN_ATTRIBUTE_PRESETS,
  applySAMLAttributePresetToSPConfig,
} from '../idp/attribute-presets';
import { SAMLMetadataValidationError } from './errors';
import { applySAMLSPProfileDefaults, SAML_SP_PROFILE_DEFAULTS } from './profile-defaults';
import { fillSAMLProviderProvisioningDefaults } from './provisioning-defaults';
import {
  analyzeSAMLMetadata,
  buildSAMLMetadataRefreshStatus,
  markSAMLMetadataRefreshFailure,
  markSAMLMetadataRefreshSuccess,
  normalizeSAMLMetadataRefreshPolicy,
  type SAMLMetadataAnalysis,
} from './metadata-refresh';
import {
  AGGREGATE_METADATA_FETCH_LIMIT_BYTES,
  SINGLE_METADATA_FETCH_LIMIT_BYTES,
  entityDisplayNameFromMetadata,
  extractEntityDescriptorXml,
  extractEntityDescriptorXmls,
  getLogoUrl,
  isAggregateMetadata,
  unwrapSingleEntityMetadata,
  resolveAggregateSignaturePolicy,
  verifyAggregateMetadata,
  withoutRequestedAttributes,
} from './aggregate-metadata';
import {
  evaluateFederationRuntimePolicy,
  isFederationSourceServable,
  isSAMLAttributePresetId,
  parseFederationIdPSelection,
  parseFederationRuntimeResolutionPolicy,
} from '@authrim/ar-lib-core/utils/saml-federation-policy';
import {
  getSAMLNextSigningCertificates,
  promoteSAMLNextSigningCertificate,
  publishSAMLNextSigningCertificate,
  retireSAMLBackupSigningCertificate,
  deleteSAMLNextSigningCertificate,
} from './signing-rollover';
import {
  buildEncryptedSAMLLocalSigningSecretDRBundle,
  restoreEncryptedSAMLLocalSigningSecretDRBundle,
  SAMLDRBundleOperationError,
  type SAMLDRBundleFailureStage,
} from './local-signing-dr-bundle';
import { requireSAMLTrustStepUp, sha256Digest } from './step-up';
import {
  approveSAMLProviderTrust,
  isMetadataSuspendedSAMLProvider,
  isUnapprovedSAMLProvider,
  providerTrustConfigurationDigest,
} from './provider-trust';
import { previewTrustCertificate } from './certificate-preview';
import {
  buildSAMLSigningCertificateSubjectAlternativeNames,
  getSAMLLocalEntityIds,
  getSAMLPublicSettings,
  normalizeCertificateSubjectAlternativeNames,
  normalizeSAMLInteractiveLoginUrlPolicy,
  normalizeSAMLEntityIdStyle,
  putSAMLLocalSigningSettings,
  putSAMLPublicSettings,
} from '../common/entity-id';
import { buildSAMLSigningKeyRef } from '../common/saml-signing-keys';
import {
  DEFAULT_SAML_SIGNING_CERTIFICATE_SUBJECT,
  resolveSAMLCertificateValidity,
  rotateSigningKeyWithCertificate,
  samlCertificateValidityProblem,
  type SAMLSigningCertificateSubject,
} from '../common/key-utils';
import {
  buildSAMLMetadataValidUntil,
  SAML_METADATA_CACHE_DURATION,
  SAML_METADATA_VALIDITY_DAYS,
} from '../common/metadata-cache';
import { resolveSAMLMetadataSigningMode, shouldSignSAMLMetadata } from '../common/metadata-signing';

type AdminSAMLContext = Context<{ Bindings: Env }>;

/** Carries the step-up gate's refusal out of a callback that runs inside a larger operation. */
class StepUpRefusal extends Error {
  constructor(readonly response: Response) {
    super('step_up_refused');
  }
}
const SINGLE_METADATA_REQUEST_LIMIT_BYTES = 2 * 1024 * 1024;
const AGGREGATE_METADATA_REQUEST_LIMIT_BYTES = 12 * 1024 * 1024;
type AdminSAMLAuthContext = Context<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>;

async function invalidateAuthenticationMethodsCacheForSAML(
  env: Env,
  tenantId: string,
  reason: string,
  c?: AdminSAMLContext
): Promise<void> {
  const log = c ? getLogger(c).module('SAML') : createLogger().module('SAML');
  try {
    await bumpAuthenticationMethodsCacheRevision(env, tenantId);
  } catch (error) {
    log.warn('Failed to bump authentication methods cache revision', {
      tenantId,
      reason,
      error: error instanceof Error ? error.message : 'unknown_error',
    });
  }
}

function buildSAMLMetadataPublicationSettings(env: Env): {
  signingMode: 'disabled' | 'enabled';
  signingEnabled: boolean;
  validUntilEnabled: boolean;
  idpValidUntil: string;
  spValidUntil: string;
  validityDays: number;
  cacheDuration: string;
} {
  const validUntil = buildSAMLMetadataValidUntil();
  const signingMode = resolveSAMLMetadataSigningMode(env);

  return {
    signingMode,
    signingEnabled: shouldSignSAMLMetadata(env),
    validUntilEnabled: true,
    idpValidUntil: validUntil,
    spValidUntil: validUntil,
    validityDays: SAML_METADATA_VALIDITY_DAYS,
    cacheDuration: SAML_METADATA_CACHE_DURATION,
  };
}

function normalizeSAMLSigningCertificateSubject(
  value: unknown
): Required<SAMLSigningCertificateSubject> {
  const source =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return {
    countryName: readSubjectString(source.countryName, 2).toUpperCase(),
    stateOrProvinceName: readSubjectString(source.stateOrProvinceName, 128),
    localityName: readSubjectString(source.localityName, 128),
    organizationName:
      readSubjectString(source.organizationName, 128) ||
      DEFAULT_SAML_SIGNING_CERTIFICATE_SUBJECT.organizationName,
    organizationalUnitName: readSubjectString(source.organizationalUnitName, 128),
    commonName:
      readSubjectString(source.commonName, 128) ||
      DEFAULT_SAML_SIGNING_CERTIFICATE_SUBJECT.commonName,
  };
}

function readSubjectString(value: unknown, maxLength: number): string {
  return typeof value === 'string'
    ? value
        // eslint-disable-next-line no-control-regex -- matches C0/DEL control characters on purpose (input hygiene)
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, maxLength)
    : '';
}

function normalizeOptionalTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function normalizeSAMLPublicKeySizeBits(value: unknown): 2048 | 3072 | 4096 | undefined {
  const normalized = typeof value === 'string' ? Number(value) : value;
  return normalized === 2048 || normalized === 3072 || normalized === 4096 ? normalized : undefined;
}

interface SAMLMetadataConfigFields {
  metadataXml?: string;
  metadataUrl?: string;
  metadataHash?: string;
  metadataCriticalFields?: SAMLMetadataAnalysis['criticalFields'];
  metadataRefreshStatus?: SAMLMetadataRefreshStatus;
  metadataRefreshPolicy?: SAMLMetadataRefreshPolicy;
  metadataLastFetched?: number;
}

const SAML_JIT_EMAIL_LINKING_POLICIES = new Set<SAMLJitEmailLinkingPolicy>([
  'email_linking',
  'jit_create_only',
  'disabled',
]);

function normalizeSAMLIdPJitLinkingPolicyConfig(
  config: SAMLIdPConfig,
  options: { requireIdentityMapping?: boolean } = {}
): SAMLIdPConfig | ResponseValidationError {
  // A minimum IAL or AAL gates sign-in to a service provider; nothing would apply it to an IdP.
  const { minimumIal, minimumAal, ...idpConfig } = config as SAMLIdPConfig & {
    minimumIal?: unknown;
    minimumAal?: unknown;
  };
  if (minimumIal !== undefined && minimumIal !== null) return { field: 'minimumIal' };
  if (minimumAal !== undefined && minimumAal !== null) return { field: 'minimumAal' };
  config = idpConfig;
  const policy = config.jitEmailLinkingPolicy ?? 'email_linking';
  if (!SAML_JIT_EMAIL_LINKING_POLICIES.has(policy)) {
    return { field: 'jitEmailLinkingPolicy' };
  }
  if (
    config.profileUpdateFields !== undefined &&
    config.profileUpdateFields !== null &&
    profileUpdateFieldsProblem(config.profileUpdateFields) !== null
  ) {
    return { field: 'profileUpdateFields' };
  }
  if (options.requireIdentityMapping !== false && !config.identityMapping?.fieldMappingSetId) {
    return { field: 'identityMapping.fieldMappingSetId' };
  }
  // A sign-in-time value of a federation-resolved SP: never stored, on an IdP least of all.
  const identityMapping =
    config.identityMapping &&
    typeof config.identityMapping === 'object' &&
    !Array.isArray(config.identityMapping)
      ? (({ federationRequiredAttributes: _federationRequired, ...kept }) => kept)(
          config.identityMapping
        )
      : config.identityMapping;

  return {
    ...config,
    ...(identityMapping !== undefined ? { identityMapping } : {}),
    jitEmailLinkingPolicy: policy,
    allowSyntheticEmailFallback: config.allowSyntheticEmailFallback === true,
    metadataRefreshPolicy: normalizeSAMLMetadataRefreshPolicy(
      config.metadataRefreshPolicy,
      config.metadataUrl
    ),
  };
}

/**
 * `minimumIal`: absent leaves it, null removes it, IAL1 to IAL3 sets it. Anything else is refused
 * (an empty string too), so a stray value can never turn the minimum off.
 */
function normalizeSAMLMinimumIal(value: unknown): { ial: SAMLSPConfig['minimumIal'] } | null {
  if (value === undefined || value === null) return { ial: undefined };
  return isIAL(value) ? { ial: value } : null;
}

/** `minimumAal`: the same rules as `minimumIal`, for AAL1 to AAL3. */
function normalizeSAMLMinimumAal(value: unknown): { aal: SAMLSPConfig['minimumAal'] } | null {
  if (value === undefined || value === null) return { aal: undefined };
  return isAAL(value) ? { aal: value } : null;
}

const SAML_AUTHN_CONTEXT_CLASS_REF_MODES = new Set<unknown>([
  'legacy_static',
  'session',
  'assurance',
]);

function normalizeSAMLSPConfig(
  config: SAMLSPConfig,
  options: { requireIdentityMapping?: boolean } = {}
): SAMLSPConfig | ResponseValidationError {
  const minimumIal = normalizeSAMLMinimumIal(config.minimumIal);
  if (!minimumIal) return { field: 'minimumIal' };
  const minimumAal = normalizeSAMLMinimumAal(config.minimumAal);
  if (!minimumAal) return { field: 'minimumAal' };
  // Left unset it is the static mode; a value that is not a mode is not taken for one.
  if (
    config.authnContextClassRefMode !== undefined &&
    config.authnContextClassRefMode !== null &&
    !SAML_AUTHN_CONTEXT_CLASS_REF_MODES.has(config.authnContextClassRefMode)
  ) {
    return { field: 'authnContextClassRefMode' };
  }
  const normalized = normalizeSAMLSPConfigFields(config, options);
  if (isResponseValidationError(normalized)) return normalized;
  const result = { ...normalized };
  delete result.minimumIal;
  delete result.minimumAal;
  return {
    ...result,
    ...(minimumIal.ial ? { minimumIal: minimumIal.ial } : {}),
    ...(minimumAal.aal ? { minimumAal: minimumAal.aal } : {}),
  };
}

function normalizeSAMLSPConfigFields(
  config: SAMLSPConfig,
  options: { requireIdentityMapping?: boolean } = {}
): SAMLSPConfig | ResponseValidationError {
  if (options.requireIdentityMapping !== false && !config.identityMapping?.fieldMappingSetId) {
    return { field: 'identityMapping.fieldMappingSetId' };
  }
  const signingConfig = applySafeSAMLSPSigningDefaults(config);
  if (!signingConfig.signAssertions && !signingConfig.signResponses) {
    return { field: 'signResponses' };
  }
  const destinationFieldPolicies = normalizeSAMLDestinationFieldPolicies(
    config.identityMapping?.destinationFieldPolicies
  );
  if (destinationFieldPolicies === null) {
    return { field: 'identityMapping.destinationFieldPolicies' };
  }
  const normalizedIdentityMapping = config.identityMapping
    ? (() => {
        // federationRequiredAttributes is a sign-in-time value of a federation-resolved SP.
        const {
          destinationProfileId: _legacyDestinationProfileId,
          federationRequiredAttributes: _federationRequired,
          ...identityMapping
        } = config.identityMapping;
        return {
          ...identityMapping,
          ...(destinationFieldPolicies ? { destinationFieldPolicies } : {}),
        };
      })()
    : undefined;
  // Settings of the removed SAML release page, and the read-only name, are never stored.
  const {
    attributeReleaseConsent: _removedConsent,
    attributeReleaseConfirmation: _removedConfirmation,
    displayName: _displayName,
    ...stored
  } = signingConfig as SAMLSPConfig & {
    attributeReleaseConsent?: unknown;
    attributeReleaseConfirmation?: unknown;
  };
  let informationReleaseConsent: SAMLSPConfig['informationReleaseConsent'];
  if (config.informationReleaseConsent !== undefined) {
    const parsed = parseInformationReleaseConsentSetting(config.informationReleaseConsent);
    if (!parsed.ok) return { field: 'informationReleaseConsent' };
    informationReleaseConsent = parsed.setting;
  }

  return {
    ...stored,
    ...(normalizedIdentityMapping ? { identityMapping: normalizedIdentityMapping } : {}),
    ...(informationReleaseConsent ? { informationReleaseConsent } : {}),
  };
}

function applySafeSAMLSPSigningDefaults(config: SAMLSPConfig): SAMLSPConfig {
  return {
    ...config,
    signAssertions: config.signAssertions ?? false,
    signResponses: config.signResponses ?? true,
    metadataRefreshPolicy: normalizeSAMLMetadataRefreshPolicy(
      config.metadataRefreshPolicy,
      config.metadataUrl
    ),
  };
}

function isPersistedSAMLProviderTrustUsable(
  config: SAMLIdPConfig | SAMLSPConfig,
  now = Date.now()
): boolean {
  if (
    config.metadataRefreshPolicy?.sourceState === 'expired' ||
    config.metadataRefreshPolicy?.suspendedByMetadataSync === true
  ) {
    return false;
  }
  const validityValues = [
    config.metadataCriticalFields?.validUntil,
    config.metadataRefreshStatus?.current.validUntil,
    config.metadataRefreshPolicy?.acceptedValidUntil,
  ].filter((value): value is string => Boolean(value));
  if (validityValues.length === 0 && config.metadataXml) {
    try {
      const persistedMetadataValidity = analyzeSAMLMetadata(config.metadataXml).criticalFields
        .validUntil;
      if (persistedMetadataValidity) validityValues.push(persistedMetadataValidity);
    } catch {
      return false;
    }
  }
  return validityValues.every((value) => {
    const expiresAt = Date.parse(value);
    return Number.isFinite(expiresAt) && expiresAt > now;
  });
}

async function providerDeletionUnblocksFederation(
  env: Env,
  tenantId: string,
  role: string,
  config: unknown
): Promise<boolean> {
  if (
    !config ||
    typeof config !== 'object' ||
    !('entityId' in config) ||
    typeof config.entityId !== 'string' ||
    !config.entityId
  )
    return false;
  if (
    'trustApproval' in config &&
    config.trustApproval &&
    typeof config.trustApproval === 'object' &&
    'state' in config.trustApproval &&
    config.trustApproval.state === 'draft'
  )
    return false;
  const admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-runtime-resolution');
  // Even an inactive or ambiguous candidate may later become resolvable; do not uncover it at L1.
  const candidates = await admin.query(
    `SELECT entity_id FROM federation_saml_runtime_entities
      WHERE tenant_id = ? AND record_kind = 'runtime_entity' AND entity_id = ?
        AND entity_role IN (?, 'ambiguous') LIMIT 1`,
    [tenantId, config.entityId, role]
  );
  return candidates.length > 0;
}

/** Client snapshots may include these response-only fields; retain only the stored values. */
function writableSAMLProviderConfig<T extends NonNullable<SAMLProviderUpdateRequest['config']>>(
  config: T
): T {
  const writable = { ...config };
  delete writable.trustApproval;
  delete writable.certificateValidation;
  delete writable.metadataLastFetched;
  delete writable.metadataHash;
  delete writable.metadataCriticalFields;
  delete writable.metadataRefreshStatus;
  // A sign-in-time mark (resolveFederationRuntimeConfig), never a stored one: a stored provider
  // that carried it would be given the federation's release policy in place of its own.
  if (writable.aggregateImport && 'runtimeResolved' in writable.aggregateImport) {
    const { runtimeResolved: _mark, ...aggregateImport } = writable.aggregateImport;
    writable.aggregateImport = aggregateImport;
  }
  const identityMapping = (writable as { identityMapping?: unknown }).identityMapping;
  if (
    identityMapping &&
    typeof identityMapping === 'object' &&
    !Array.isArray(identityMapping) &&
    'federationRequiredAttributes' in identityMapping
  ) {
    const { federationRequiredAttributes: _federationRequired, ...rest } =
      identityMapping as Record<string, unknown>;
    (writable as { identityMapping?: Record<string, unknown> }).identityMapping = rest;
  }
  return writable;
}

/** Shared by PUT (including enable), import and refresh so entity moves cannot bypass approval. */
async function classifySAMLProviderTrustTransition(input: {
  env: Env;
  tenantId: string;
  providerType: string;
  wasEnabled: boolean;
  requestedEnabled: boolean;
  explicitlyDisabling?: boolean;
  previousConfig: SAMLIdPConfig | SAMLSPConfig;
  nextConfig: SAMLIdPConfig | SAMLSPConfig;
  configChanges?: SAMLProviderUpdateRequest['config'];
  metadataOperation?: boolean;
}): Promise<'L0' | 'L1' | 'L2'> {
  const {
    env,
    tenantId,
    providerType,
    wasEnabled,
    requestedEnabled,
    explicitlyDisabling,
    previousConfig,
    nextConfig,
    configChanges,
    metadataOperation,
  } = input;
  const entityChanged = previousConfig.entityId !== nextConfig.entityId;
  const unblocksFederation =
    entityChanged &&
    (await providerDeletionUnblocksFederation(env, tenantId, providerType, previousConfig));
  // All writable config fields may affect authentication or mapping. Treat unknown changes
  // conservatively as trust changes; metadata re-import is a trust operation even if unchanged.
  const previousValues = new Map(Object.entries(previousConfig));
  const trustChanged =
    metadataOperation ||
    Object.entries(configChanges ?? {}).some(
      ([key, value]) => JSON.stringify(previousValues.get(key)) !== JSON.stringify(value)
    );
  const suspended = isMetadataSuspendedSAMLProvider(previousConfig);
  const level =
    unblocksFederation || (suspended && trustChanged)
      ? 'L2'
      : !requestedEnabled
        ? wasEnabled || (suspended && explicitlyDisabling)
          ? 'L1'
          : 'L0'
        : !wasEnabled || trustChanged
          ? 'L2'
          : 'L0';
  // Unapproved identity changes must not create a new runtime fallback suppression record.
  if (!previousConfig.entityId || (entityChanged && level === 'L0')) {
    nextConfig.trustApproval = { state: 'draft' };
  }
  return level;
}

async function hasConflictingSAMLProviderEntityId(
  adapter: DatabaseAdapter,
  tenantId: string,
  providerType: 'saml_idp' | 'saml_sp',
  entityId: string,
  excludeProviderId?: string
): Promise<boolean> {
  if (!entityId) return false;
  const rows = await adapter.query<{
    id: string;
    entity_id?: string | null;
    config_json: string;
  }>(
    `SELECT id, entity_id, config_json
       FROM external_identity_providers
      WHERE tenant_id = ? AND provider_type = ?`,
    [tenantId, providerType]
  );
  return rows.some((row) => {
    if (row.id === excludeProviderId) return false;
    if (typeof row.entity_id === 'string' && row.entity_id === entityId) return true;
    try {
      return (JSON.parse(row.config_json) as SAMLIdPConfig | SAMLSPConfig).entityId === entityId;
    } catch {
      return false;
    }
  });
}

function isSAMLProviderEntityConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return (
    message.includes('idx_external_idp_saml_entity_id') ||
    message.includes('idx_identity_providers_saml_entity_id') ||
    (message.includes('UNIQUE constraint failed') &&
      (message.includes('external_identity_providers') || message.includes('identity_providers')))
  );
}

async function isFederationLinkedProviderSourceActive(
  env: Env,
  tenantId: string,
  config: SAMLIdPConfig | SAMLSPConfig
): Promise<boolean> {
  const sourceId =
    config.aggregateImport?.federationTrustProfileId ??
    config.aggregateImport?.verification.trustProfileId;
  if (!sourceId) return true;
  const verifiedSnapshotHash = config.aggregateImport?.verification.trustContextSnapshotHash;
  if (!verifiedSnapshotHash) return false;
  try {
    const admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-provider-federation-source');
    const source = await admin.queryOne<{
      id: string;
      lifecycle_state?: string;
      active_snapshot_hash: string | null;
      snapshots_json?: string | null;
    }>(
      `SELECT id, lifecycle_state, active_snapshot_hash, snapshots_json
         FROM federation_trust_sources
        WHERE tenant_id = ? AND id = ? AND lifecycle_state = 'active'
        LIMIT 1`,
      [tenantId, sourceId]
    );
    if (!source || (source.lifecycle_state !== undefined && source.lifecycle_state !== 'active')) {
      return false;
    }
    return resolveActiveFederationSnapshotHash(source) === verifiedSnapshotHash;
  } catch {
    return false;
  }
}

export async function validateSAMLSPMappingConfig(
  env: Env,
  tenantId: string,
  config: SAMLSPConfig
): Promise<ResponseValidationError | null> {
  const fieldMappingSetId = config.identityMapping?.fieldMappingSetId;
  if (!fieldMappingSetId) return { field: 'identityMapping.fieldMappingSetId' };

  try {
    const adminAdapter = requireAdminDatabaseAdapter(env, 'saml-sp-identity-mapping');
    const ownerTenantId = await resolveSAMLMappingSetOwner(
      adminAdapter,
      tenantId,
      fieldMappingSetId
    );
    if (!ownerTenantId) return { field: 'identityMapping.fieldMappingSetId' };
    const binding = await resolveRuntimeIdentityMappingBinding(adminAdapter, {
      tenantId,
      ownerTenantId,
      normalizeCatalogEntryIds: ownerTenantId === PLATFORM_MAPPING_TENANT_ID,
      resolveCanonicalCatalog: true,
      includeStoredProfileTargets: true,
      protocol: 'saml',
      role: 'idp',
      fieldMappingSetId,
      fieldMappingVersionId: config.identityMapping?.fieldMappingVersionId,
      partnerEntityId: config.entityId,
    });
    if (!binding || binding.destinationProfileIds.length !== 1 || !binding.destinationProfileId) {
      return { field: 'identityMapping.fieldMappingSetId' };
    }
    if (isVirtualCanonicalCatalogVersion(binding.catalog?.identity.id ?? '')) {
      const coreAdapter = await resolveAuthCorePersistenceAdapterFromEnv(
        env,
        'saml-sp-canonical-catalog',
        { tenantId }
      );
      binding.catalog = {
        ...binding.catalog,
        entries: mergeCanonicalCatalogEntries(
          binding.catalog.entries,
          await loadCustomClaimSchemaCatalogEntries(coreAdapter, tenantId)
        ),
      };
    }
    if (hasNonSAMLMappingOutput(binding)) {
      return { field: 'identityMapping.fieldMappingSetId' };
    }
    // The release policy and the classification check are by Destination Profile field, so an
    // attribute descriptor may not name the attribute as another field.
    if (
      findRenamedOutputAttributes(
        { edges: binding.edges ?? [], transforms: binding.transforms ?? [] },
        config.identityMapping?.destinationNamespace ??
          binding.destinationNamespace ??
          'saml.attribute',
        config.identityMapping?.attributeDescriptors
      ).length > 0
    ) {
      return { field: 'identityMapping.attributeDescriptors' };
    }
    const descriptor = await loadDestinationProfileConsentDescriptor(
      adminAdapter,
      ownerTenantId,
      binding.destinationProfileId
    );
    if (!descriptor || descriptor.destinationType !== 'saml') {
      return { field: 'identityMapping.fieldMappingSetId' };
    }
    // The same rule the check for putting another version of the set in use applies.
    if (
      !samlDestinationPolicyCoversProfile(
        Object.keys(config.identityMapping?.destinationFieldPolicies ?? {}),
        descriptor.fields.map((field) => field.key)
      )
    ) {
      return { field: 'identityMapping.destinationFieldPolicies' };
    }
    return null;
  } catch {
    return { field: 'identityMapping.fieldMappingSetId' };
  }
}

async function validateSAMLIdPMappingConfig(
  env: Env,
  tenantId: string,
  config: SAMLIdPConfig
): Promise<ResponseValidationError | null> {
  const fieldMappingSetId = config.identityMapping?.fieldMappingSetId;
  if (!fieldMappingSetId) return { field: 'identityMapping.fieldMappingSetId' };

  try {
    const adminAdapter = requireAdminDatabaseAdapter(env, 'saml-idp-identity-mapping');
    const binding = await resolveRuntimeIdentityMappingBinding(adminAdapter, {
      tenantId,
      protocol: 'saml',
      role: 'sp',
      fieldMappingSetId,
      fieldMappingVersionId: config.identityMapping?.fieldMappingVersionId,
      partnerEntityId: config.entityId,
    });
    if (
      config.identityMapping?.inboundContract === 'connection-v1' ||
      binding?.activationScope?.inboundContract === 'connection-v1'
    ) {
      if (binding?.activationScope?.inboundContract !== 'connection-v1')
        return { field: 'identityMapping.fieldMappingSetId' };
      const core = await resolveAuthCorePersistenceAdapterFromEnv(env, 'saml-inbound-targets', {
        tenantId,
      });
      assertInboundMappingGraph(
        'saml',
        binding.graphRules ?? [],
        binding.catalog,
        inboundProfileTargets(await loadCustomClaimSchemaCatalogEntries(core, tenantId))
      );
    }
    return binding ? null : { field: 'identityMapping.fieldMappingSetId' };
  } catch {
    return { field: 'identityMapping.fieldMappingSetId' };
  }
}

function normalizeSAMLDestinationFieldPolicies(
  value: unknown
): Record<string, 'required' | 'optional' | 'hidden'> | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > 256) return null;
  const normalized: Record<string, 'required' | 'optional' | 'hidden'> = {};
  for (const [rawKey, rawMode] of entries) {
    const key = rawKey.trim();
    if (!key || key.length > 1024) return null;
    if (rawMode !== 'required' && rawMode !== 'optional' && rawMode !== 'hidden') return null;
    normalized[key] = rawMode;
  }
  return normalized;
}

interface ResponseValidationError {
  field: string;
}

function isResponseValidationError(value: unknown): value is ResponseValidationError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ResponseValidationError).field === 'string'
  );
}

function collectProviderCertificates(config: SAMLIdPConfig | SAMLSPConfig): string[] {
  const certificates = new Set<string>();
  const primary = config.certificate?.trim();
  if (primary) {
    certificates.add(primary);
  }
  for (const certificate of config.certificates ?? []) {
    const trimmed = certificate.trim();
    if (trimmed) {
      certificates.add(trimmed);
    }
  }
  return [...certificates];
}

async function buildProviderCertificateValidation(
  config: SAMLIdPConfig | SAMLSPConfig
): Promise<SAMLCertificateValidationSummary | undefined> {
  const certificates = collectProviderCertificates(config);
  if (certificates.length === 0) {
    return undefined;
  }

  const now = Date.now();
  const statuses = await Promise.all(
    certificates.map(async (certificate) => {
      try {
        const preview = await previewTrustCertificate(certificate, 'pem');
        const validFromMs = Date.parse(preview.validFrom);
        const validToMs = Date.parse(preview.validTo);
        const expired = Number.isFinite(validToMs) && now > validToMs;
        const notYetValid = Number.isFinite(validFromMs) && now < validFromMs;
        return {
          validFrom: preview.validFrom,
          validTo: preview.validTo,
          expired,
          notYetValid,
          signatureAlgorithm: preview.signatureAlgorithm,
          publicKeyAlgorithm: preview.publicKeyAlgorithm,
          publicKeySizeBits: preview.publicKeySizeBits,
          fingerprintSha1: preview.fingerprintSha1,
          fingerprintSha256: preview.fingerprintSha256,
          warnings: preview.warnings,
        };
      } catch (error) {
        return {
          expired: false,
          notYetValid: false,
          warnings: [
            `Certificate could not be parsed: ${
              error instanceof Error ? error.message : 'invalid certificate'
            }`,
          ],
        };
      }
    })
  );

  const validToDates = statuses
    .map((status) => ({ status, value: status.validTo ? Date.parse(status.validTo) : NaN }))
    .filter((item) => Number.isFinite(item.value));
  const nonExpiredValidToDates = validToDates.filter((item) => !item.status.expired);
  const selectedValidTo =
    nonExpiredValidToDates.length > 0
      ? nonExpiredValidToDates.reduce((earliest, item) =>
          item.value < earliest.value ? item : earliest
        ).status.validTo
      : validToDates.length > 0
        ? validToDates.reduce((latest, item) => (item.value > latest.value ? item : latest)).status
            .validTo
        : undefined;
  const hasWeakSignature = statuses.some((status) => {
    const signatureAlgorithm = status.signatureAlgorithm?.toLowerCase() ?? '';
    return (
      signatureAlgorithm.includes('sha1') ||
      signatureAlgorithm.includes('md5') ||
      status.warnings.some((warning) => /sha-?1|md5/i.test(warning))
    );
  });
  const warnings = [...new Set(statuses.flatMap((status) => status.warnings))];

  return {
    checkedAt: now,
    certificates: statuses,
    validUntil: selectedValidTo,
    allExpired: statuses.length > 0 && statuses.every((status) => status.expired),
    hasExpired: statuses.some((status) => status.expired),
    hasWeakSignature,
    warnings,
  };
}

async function withProviderCertificateValidation<T extends SAMLIdPConfig | SAMLSPConfig>(
  config: T
): Promise<T> {
  const certificateValidation = await buildProviderCertificateValidation(config);
  if (!certificateValidation) {
    const nextConfig = { ...config };
    delete nextConfig.certificateValidation;
    return nextConfig;
  }
  return {
    ...config,
    certificateValidation,
  };
}

/**
 * Null while the platform lets the caller use metadata URLs (saml_metadata_url on, or the caller
 * has global platform authority); else the refusal: 403 `capability_disabled`, or 503 when the
 * switch cannot be read. Judged by the one rule the Admin API shares (ar-lib-core
 * `tenantCapabilityRefusal`). It covers only what fetches a URL or stores one for later fetching;
 * pasted metadata, reads and deletes never ask.
 */
async function refuseWhileSamlMetadataUrlOff(c: AdminSAMLContext): Promise<Response | null> {
  const refusal = await tenantCapabilityRefusal(
    c.env,
    (c as unknown as AdminSAMLAuthContext).get('adminAuth'),
    'saml_metadata_url'
  );
  if (!refusal) return null;
  return c.json(refusal.body, refusal.status, refusal.status === 503 ? { 'Retry-After': '5' } : {});
}

async function requireSAMLAdminPermission(
  c: AdminSAMLContext,
  permission: string
): Promise<Response | null> {
  const auth = (c as unknown as AdminSAMLAuthContext).get('adminAuth');
  if (!auth) {
    return await createErrorResponse(c, AR_ERROR_CODES.ADMIN_AUTH_REQUIRED);
  }
  if (!hasAdminPermission(auth.permissions || [], permission)) {
    return await createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }
  return null;
}

// ============================================================================
// Handlers
// ============================================================================

/**
 * List all SAML providers
 */
export async function handleListProviders(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_LIST);
    if (forbidden) {
      return forbidden;
    }
    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const providers = await coreAdapter.query<{
      id: string;
      name: string;
      provider_type: string;
      config_json: string;
      enabled: number;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, name, provider_type, config_json, enabled, created_at, updated_at
       FROM external_identity_providers
       WHERE tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')
       ORDER BY created_at DESC`,
      [tenantId]
    );

    const response = await Promise.all(
      providers.map(async (row) => ({
        id: row.id,
        name: row.name,
        providerType: row.provider_type,
        config: await withProviderCertificateValidation(JSON.parse(row.config_json)),
        enabled: row.enabled === 1,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      }))
    );

    return c.json({ providers: response });
  } catch (error) {
    log.error('List providers error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

const SAML_CUSTOM_ATTRIBUTE_PRESETS_SETTINGS_KEY = 'saml_custom_attribute_presets';

interface StoredSAMLCustomAttributePreset {
  id: string;
  label: string;
  description?: string;
  appliesTo: string;
  profile: string;
  stability: string;
  applicationMode: string;
  attributeReleasePolicy: SAMLAttributePresetResponse['attributeReleasePolicy'];
  createdAt: number;
  updatedAt: number;
}

function parseTenantSettingsJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readStoredSAMLCustomAttributePresets(
  settings: Record<string, unknown>
): StoredSAMLCustomAttributePreset[] {
  const list = settings[SAML_CUSTOM_ATTRIBUTE_PRESETS_SETTINGS_KEY];
  if (!Array.isArray(list)) return [];
  const result: StoredSAMLCustomAttributePreset[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== 'string' || typeof record.label !== 'string') continue;
    const appliesTo =
      typeof record.appliesTo === 'string'
        ? record.appliesTo
        : typeof record.applies_to === 'string'
          ? record.applies_to
          : 'sp_attribute_release';
    const profile =
      typeof record.profile === 'string' && record.profile ? record.profile : 'custom';
    const stability =
      typeof record.stability === 'string' && record.stability ? record.stability : 'custom';
    const applicationMode =
      typeof record.applicationMode === 'string' && record.applicationMode
        ? record.applicationMode
        : typeof record.application_mode === 'string' && record.application_mode
          ? record.application_mode
          : 'clone_edit';
    const policy =
      record.attributeReleasePolicy && typeof record.attributeReleasePolicy === 'object'
        ? (record.attributeReleasePolicy as SAMLAttributePresetResponse['attributeReleasePolicy'])
        : typeof record.attribute_release_policy_json === 'string'
          ? (JSON.parse(
              record.attribute_release_policy_json
            ) as SAMLAttributePresetResponse['attributeReleasePolicy'])
          : { attributes: [] };
    const createdAt =
      typeof record.createdAt === 'number'
        ? record.createdAt
        : typeof record.created_at === 'number'
          ? record.created_at
          : 0;
    const updatedAt =
      typeof record.updatedAt === 'number'
        ? record.updatedAt
        : typeof record.updated_at === 'number'
          ? record.updated_at
          : createdAt;
    result.push({
      id: record.id,
      label: record.label,
      description: typeof record.description === 'string' ? record.description : '',
      appliesTo,
      profile,
      stability,
      applicationMode,
      attributeReleasePolicy: policy,
      createdAt,
      updatedAt,
    });
  }
  return result;
}

/**
 * List built-in and tenant custom SAML attribute presets.
 */
export async function handleListAttributePresets(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');
  const forbidden = await requireSAMLAdminPermission(
    c,
    ADMIN_PERMISSIONS.SAML_ATTRIBUTE_PRESETS_READ
  );
  if (forbidden) {
    return forbidden;
  }

  const tenantId = resolveSAMLTenantIdFromContext(c);
  const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
  let customPresets: SAMLAttributePresetResponse[] = [];

  try {
    const tenantRow = await coreAdapter.queryOne<{ settings_json: string | null }>(
      'SELECT settings_json FROM tenants WHERE id = ?',
      [tenantId]
    );
    const stored = readStoredSAMLCustomAttributePresets(
      parseTenantSettingsJson(tenantRow?.settings_json)
    )
      .filter((entry) => entry.appliesTo === 'sp_attribute_release')
      .sort((left, right) => right.createdAt - left.createdAt);
    customPresets = stored.map((row) => ({
      id: row.id,
      version: `custom:${row.updatedAt}`,
      profile: row.profile,
      label: row.label,
      description: row.description || '',
      appliesTo: 'sp_attribute_release',
      stability: row.stability,
      applicationMode: row.applicationMode,
      isCustom: true,
      attributeReleasePolicy: row.attributeReleasePolicy,
    }));
  } catch (error) {
    log.warn('Custom SAML attribute presets unavailable', {}, error as Error);
  }

  return c.json({
    presets: [...serializeBuiltinAttributePresets(), ...customPresets],
  });
}

export async function handleGetSAMLSettings(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_READ);
    if (forbidden) {
      return forbidden;
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const settings = await getSAMLPublicSettings(c.env, tenantId);
    const entityIds = await getSAMLLocalEntityIds(c.env, tenantId);

    return c.json({
      tenantId,
      ...settings,
      metadata: buildSAMLMetadataPublicationSettings(c.env),
      localSigning: {
        certificateSubject: settings.certificateSubject,
        certificateSubjectAlternativeNames: settings.certificateSubjectAlternativeNames,
        idpSigningKeyPolicy: settings.signingKeyPolicies.idp ?? {},
        spSigningKeyPolicy: settings.signingKeyPolicies.sp ?? {},
      },
      generated: {
        issuerUrl: entityIds.issuerUrl,
        idpEntityId: entityIds.idpEntityId,
        spEntityId: entityIds.spEntityId,
        idpMetadataUrl: entityIds.idpMetadataUrl,
        spMetadataUrl: entityIds.spMetadataUrl,
      },
    });
  } catch (error) {
    log.error('Get SAML settings error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handleUpdateSAMLSettings(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_UPDATE);
    if (forbidden) {
      return forbidden;
    }

    const body = await c.req.json<{
      entityIdStyle?: unknown;
      interactiveLoginUrlPolicy?: unknown;
      certificateSubject?: unknown;
      certificateSubjectAlternativeNames?: unknown;
    }>();
    const tenantId = resolveSAMLTenantIdFromContext(c);
    const before = await getSAMLPublicSettings(c.env, tenantId);
    const entityIdStyle =
      body.entityIdStyle === undefined
        ? before.entityIdStyle
        : normalizeSAMLEntityIdStyle(body.entityIdStyle);
    const interactiveLoginUrlPolicy =
      body.interactiveLoginUrlPolicy === undefined
        ? before.interactiveLoginUrlPolicy
        : normalizeSAMLInteractiveLoginUrlPolicy(body.interactiveLoginUrlPolicy);
    if (!entityIdStyle) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'entityIdStyle' },
      });
    }
    if (!interactiveLoginUrlPolicy) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'interactiveLoginUrlPolicy' },
      });
    }

    const certificateSubject =
      body.certificateSubject === undefined
        ? before.certificateSubject
        : normalizeSAMLSigningCertificateSubject(body.certificateSubject);
    const certificateSubjectAlternativeNames =
      body.certificateSubjectAlternativeNames === undefined
        ? before.certificateSubjectAlternativeNames
        : normalizeCertificateSubjectAlternativeNames(body.certificateSubjectAlternativeNames);

    // The login URL policy is not about trust; the entity ID style and the subject of the
    // certificates the tenant issues are.
    const trustChanged =
      entityIdStyle !== before.entityIdStyle ||
      JSON.stringify(certificateSubject) !== JSON.stringify(before.certificateSubject) ||
      JSON.stringify(certificateSubjectAlternativeNames) !==
        JSON.stringify(before.certificateSubjectAlternativeNames);
    if (trustChanged) {
      const refused = await requireSAMLTrustStepUp(c, {
        tenantId,
        targetIds: [tenantId],
        params: {
          action: 'settings.update',
          entityIdStyle,
          certificateSubject,
          certificateSubjectAlternativeNames,
        },
      });
      if (refused) return refused;
    }

    await putSAMLPublicSettings(c.env, tenantId, {
      entityIdStyle,
      interactiveLoginUrlPolicy,
      certificateSubject,
      certificateSubjectAlternativeNames,
      signingKeyPolicies: before.signingKeyPolicies,
    });

    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.settings.updated',
      resource: 'saml_settings',
      resourceId: tenantId,
      metadata: {
        before_entity_id_style: before.entityIdStyle,
        entity_id_style: entityIdStyle,
        before_interactive_login_url_policy: before.interactiveLoginUrlPolicy,
        interactive_login_url_policy: interactiveLoginUrlPolicy,
        certificate_subject_changed:
          JSON.stringify(before.certificateSubject) !== JSON.stringify(certificateSubject),
        certificate_subject_alternative_names_changed:
          JSON.stringify(before.certificateSubjectAlternativeNames) !==
          JSON.stringify(certificateSubjectAlternativeNames),
      },
    });

    const entityIds = await getSAMLLocalEntityIds(c.env, tenantId);
    return c.json({
      tenantId,
      entityIdStyle,
      interactiveLoginUrlPolicy,
      certificateSubject,
      certificateSubjectAlternativeNames,
      signingKeyPolicies: before.signingKeyPolicies,
      metadata: buildSAMLMetadataPublicationSettings(c.env),
      localSigning: {
        certificateSubject,
        certificateSubjectAlternativeNames,
        idpSigningKeyPolicy: before.signingKeyPolicies.idp ?? {},
        spSigningKeyPolicy: before.signingKeyPolicies.sp ?? {},
      },
      generated: {
        issuerUrl: entityIds.issuerUrl,
        idpEntityId: entityIds.idpEntityId,
        spEntityId: entityIds.spEntityId,
        idpMetadataUrl: entityIds.idpMetadataUrl,
        spMetadataUrl: entityIds.spMetadataUrl,
      },
    });
  } catch (error) {
    log.error('Update SAML settings error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handleUpdateSAMLLocalSigning(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_UPDATE);
    if (forbidden) {
      return forbidden;
    }

    const body = await c.req.json<{
      role?: unknown;
      action?: unknown;
      certificateSubject?: unknown;
      certificateSubjectAlternativeNames?: unknown;
      keepPreviousAsBackup?: unknown;
      targetKid?: unknown;
      targetKeyRef?: unknown;
      validFrom?: unknown;
      validTo?: unknown;
      publicKeyAlgorithm?: unknown;
      publicKeySizeBits?: unknown;
    }>();
    const role: 'idp' | 'sp' | null = body.role === 'idp' || body.role === 'sp' ? body.role : null;
    const action =
      body.action === 'recreate_active' ||
      body.action === 'publish_next' ||
      body.action === 'promote_next' ||
      body.action === 'retire_backup' ||
      body.action === 'delete_next'
        ? body.action
        : null;
    if (!role) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'role' },
      });
    }
    if (!action) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'action' },
      });
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const settings = await getSAMLPublicSettings(c.env, tenantId);
    const certificateSubject =
      body.certificateSubject === undefined
        ? settings.certificateSubject
        : normalizeSAMLSigningCertificateSubject(body.certificateSubject);
    const certificateSubjectAlternativeNames =
      body.certificateSubjectAlternativeNames === undefined
        ? settings.certificateSubjectAlternativeNames
        : normalizeCertificateSubjectAlternativeNames(body.certificateSubjectAlternativeNames);
    const targetKid = typeof body.targetKid === 'string' ? body.targetKid : undefined;
    const targetKeyRef = typeof body.targetKeyRef === 'string' ? body.targetKeyRef : undefined;
    const validFrom = normalizeOptionalTimestamp(body.validFrom);
    const validTo = normalizeOptionalTimestamp(body.validTo);
    const publicKeyAlgorithm = body.publicKeyAlgorithm === 'RSA' ? 'RSA' : undefined;
    const publicKeySizeBits = normalizeSAMLPublicKeySizeBits(body.publicKeySizeBits);
    // The period the certificate would get, omitted bounds included, is checked here: a key is
    // generated (and a step-up receipt spent) before the certificate is.
    if (samlCertificateValidityProblem({ validFrom, validTo }) !== null) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'validTo' },
      });
    }
    // Fixed once, here: the certificate gets exactly the period just checked (an omitted
    // validFrom is not worked out again later, from a later clock). The receipt binds the input.
    const certificateValidity = resolveSAMLCertificateValidity({ validFrom, validTo });
    const certificateValidFrom = certificateValidity.notBefore.getTime();
    const certificateValidTo = certificateValidity.notAfter.getTime();
    const signingKeyPolicies = { ...settings.signingKeyPolicies };
    const currentPolicy = signingKeyPolicies[role] ?? {};
    const baseContext = { tenantId, role };
    const entityIds = await getSAMLLocalEntityIds(c.env, tenantId);
    const subjectAlternativeNames = buildSAMLSigningCertificateSubjectAlternativeNames(
      entityIds,
      role,
      certificateSubjectAlternativeNames
    );
    let nextPolicy = currentPolicy;
    let generated: { keyRef?: string; kid?: string; certificate?: string } = {};
    // Called once, before the first change: generating a key is one.
    const stepUp = () =>
      requireSAMLTrustStepUp(c, {
        tenantId,
        targetIds: [`${tenantId}:${role}`],
        params: {
          action: `local_signing.${action}`,
          role,
          certificateSubject,
          certificateSubjectAlternativeNames,
          targetKid,
          targetKeyRef,
          validFrom,
          validTo,
          publicKeyAlgorithm,
          publicKeySizeBits,
          keepPreviousAsBackup:
            action === 'promote_next' ? body.keepPreviousAsBackup !== false : undefined,
        },
      });

    if (action === 'recreate_active') {
      const refused = await stepUp();
      if (refused) return refused;
      const keyRef =
        currentPolicy.active?.keyRef ??
        buildSAMLSigningKeyRef({
          tenantId,
          role,
          policy: currentPolicy,
        });
      generated = await rotateSigningKeyWithCertificate(c.env, tenantId, {
        keyRef,
        certificateSubject,
        certificateOptions: {
          validFrom: certificateValidFrom,
          validTo: certificateValidTo,
          publicKeyAlgorithm,
          publicKeySizeBits,
          subjectAlternativeNames,
        },
      });
      nextPolicy = {
        ...currentPolicy,
        active: {
          slot: 'active',
          keyRef: generated.keyRef,
          kid: generated.kid,
          certificate: generated.certificate,
          state: 'active',
          plannedActivationAt: Date.now(),
          validFrom,
          validTo,
          publicKeyAlgorithm,
          publicKeySizeBits,
          subjectAlternativeNames,
        },
        metadataCertificatePublication: getSAMLNextSigningCertificates(currentPolicy).length
          ? currentPolicy.backup
            ? 'active_next_backup'
            : 'active_next'
          : 'active_only',
      };
    } else if (action === 'publish_next') {
      const refused = await stepUp();
      if (refused) return refused;
      const keyRef = `${buildSAMLSigningKeyRef({
        tenantId,
        role,
        policy: currentPolicy,
      })}:next:${Date.now()}`;
      generated = await rotateSigningKeyWithCertificate(c.env, tenantId, {
        keyRef,
        certificateSubject,
        certificateOptions: {
          validFrom: certificateValidFrom,
          validTo: certificateValidTo,
          publicKeyAlgorithm,
          publicKeySizeBits,
          subjectAlternativeNames,
        },
      });
      nextPolicy = publishSAMLNextSigningCertificate(currentPolicy, {
        ...baseContext,
        keyRef: generated.keyRef,
        kid: generated.kid,
        certificate: generated.certificate!,
        metadataPublishFrom: Date.now(),
        validFrom,
        validTo,
        publicKeyAlgorithm,
        publicKeySizeBits,
        subjectAlternativeNames,
        metadataCertificatePublication: currentPolicy.backup ? 'active_next_backup' : 'active_next',
      });
    } else if (action === 'promote_next') {
      nextPolicy = promoteSAMLNextSigningCertificate(currentPolicy, {
        ...baseContext,
        keepPreviousAsBackup: body.keepPreviousAsBackup !== false,
        targetKid,
        targetKeyRef,
      });
    } else if (action === 'retire_backup') {
      nextPolicy = retireSAMLBackupSigningCertificate(currentPolicy);
    } else {
      nextPolicy = deleteSAMLNextSigningCertificate(currentPolicy, { targetKid, targetKeyRef });
    }
    // The branches above that do not generate a key only compute the next policy (and refuse an
    // invalid one); the ones that do were gated before generating.
    if (action !== 'recreate_active' && action !== 'publish_next') {
      const refused = await stepUp();
      if (refused) return refused;
    }

    signingKeyPolicies[role] = nextPolicy;
    const nextSettings = await putSAMLLocalSigningSettings(c.env, tenantId, {
      certificateSubject,
      certificateSubjectAlternativeNames,
      signingKeyPolicies,
    });

    await createSAMLAdminAudit(c, {
      tenantId,
      action: `saml.local_signing.${action}`,
      resource: 'saml_settings',
      resourceId: `${tenantId}:${role}`,
      severity: action === 'recreate_active' || action === 'promote_next' ? 'warning' : 'info',
      metadata: {
        role,
        target_kid: targetKid,
        target_key_ref: targetKeyRef,
        key_ref: generated.keyRef,
        kid: generated.kid,
      },
    });

    return c.json({
      tenantId,
      ...nextSettings,
      metadata: buildSAMLMetadataPublicationSettings(c.env),
      localSigning: {
        certificateSubject: nextSettings.certificateSubject,
        certificateSubjectAlternativeNames: nextSettings.certificateSubjectAlternativeNames,
        idpSigningKeyPolicy: nextSettings.signingKeyPolicies.idp ?? {},
        spSigningKeyPolicy: nextSettings.signingKeyPolicies.sp ?? {},
      },
      generated: {
        issuerUrl: entityIds.issuerUrl,
        idpEntityId: entityIds.idpEntityId,
        spEntityId: entityIds.spEntityId,
        idpMetadataUrl: entityIds.idpMetadataUrl,
        spMetadataUrl: entityIds.spMetadataUrl,
      },
    });
  } catch (error) {
    log.error('Update SAML local signing error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handleExportSAMLLocalSigningDRBundle(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');
  let failureStage: SAMLDRBundleFailureStage | 'authorize' | 'audit' = 'authorize';

  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_PROVIDERS_SIGNING_DR_BUNDLE_EXPORT
    );
    if (forbidden) {
      return forbidden;
    }

    const body = (await c.req.json()) as { passphrase?: unknown };
    const tenantId = resolveSAMLTenantIdFromContext(c);
    failureStage = 'export_signing_keys';
    const bundle = await buildEncryptedSAMLLocalSigningSecretDRBundle(
      c.env,
      tenantId,
      body.passphrase,
      async () => {
        const refused = await requireSAMLTrustStepUp(c, {
          tenantId,
          targetIds: [tenantId],
          params: {
            action: 'local_signing.dr_bundle.export',
          },
        });
        if (refused) throw new StepUpRefusal(refused);
      }
    );

    failureStage = 'audit';
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.local_signing.dr_bundle.exported',
      resource: 'saml_settings',
      resourceId: tenantId,
      severity: 'warning',
      metadata: {
        encrypted: true,
        kdf: bundle.kdf.name,
        kdf_iterations: bundle.kdf.iterations,
      },
    });

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(bundle);
  } catch (error) {
    if (error instanceof StepUpRefusal) return error.response;
    if (isSAMLDRBundleValidationError(error)) {
      return createSAMLDRBundleAdminErrorResponse(c, {
        operation: 'export',
        stage: getSAMLDRBundleFailureStage(error, failureStage),
        error,
        status: 400,
      });
    }
    log.error('Export SAML local signing DR bundle error', {}, error as Error);
    return createSAMLDRBundleAdminErrorResponse(c, {
      operation: 'export',
      stage: getSAMLDRBundleFailureStage(error, failureStage),
      error,
      status: 500,
    });
  }
}

export async function handleImportSAMLLocalSigningDRBundle(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');
  let failureStage: SAMLDRBundleFailureStage | 'authorize' | 'audit' | 'reload_settings' =
    'authorize';

  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_PROVIDERS_SIGNING_DR_BUNDLE_IMPORT
    );
    if (forbidden) {
      return forbidden;
    }

    const body = (await c.req.json()) as { bundle?: unknown; passphrase?: unknown };
    const tenantId = resolveSAMLTenantIdFromContext(c);
    failureStage = 'decrypt_bundle';
    const result = await restoreEncryptedSAMLLocalSigningSecretDRBundle(
      c.env,
      tenantId,
      body.bundle,
      body.passphrase,
      // Runs once the bundle has decrypted and validated, just before any key is written.
      async () => {
        const refused = await requireSAMLTrustStepUp(c, {
          tenantId,
          targetIds: [tenantId],
          params: {
            action: 'local_signing.dr_bundle.import',
            bundle_sha256: await sha256Digest(body.bundle),
          },
        });
        if (refused) throw new StepUpRefusal(refused);
      }
    );

    failureStage = 'audit';
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.local_signing.dr_bundle.imported',
      resource: 'saml_settings',
      resourceId: tenantId,
      severity: 'warning',
      metadata: {
        imported_key_count: result.importedKeys,
        restored_roles: result.restoredRoles,
      },
    });

    failureStage = 'reload_settings';
    const settings = await getSAMLPublicSettings(c.env, tenantId);
    const entityIds = await getSAMLLocalEntityIds(c.env, tenantId);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      tenantId,
      ...settings,
      metadata: buildSAMLMetadataPublicationSettings(c.env),
      localSigning: {
        certificateSubject: settings.certificateSubject,
        certificateSubjectAlternativeNames: settings.certificateSubjectAlternativeNames,
        idpSigningKeyPolicy: settings.signingKeyPolicies.idp ?? {},
        spSigningKeyPolicy: settings.signingKeyPolicies.sp ?? {},
      },
      generated: {
        issuerUrl: entityIds.issuerUrl,
        idpEntityId: entityIds.idpEntityId,
        spEntityId: entityIds.spEntityId,
        idpMetadataUrl: entityIds.idpMetadataUrl,
        spMetadataUrl: entityIds.spMetadataUrl,
      },
      imported: result,
    });
  } catch (error) {
    if (error instanceof StepUpRefusal) return error.response;
    if (isSAMLDRBundleValidationError(error)) {
      return createSAMLDRBundleAdminErrorResponse(c, {
        operation: 'import',
        stage: getSAMLDRBundleFailureStage(error, failureStage),
        error,
        status: 400,
      });
    }
    log.error('Import SAML local signing DR bundle error', {}, error as Error);
    return createSAMLDRBundleAdminErrorResponse(c, {
      operation: 'import',
      stage: getSAMLDRBundleFailureStage(error, failureStage),
      error,
      status: 500,
    });
  }
}

function isSAMLDRBundleValidationError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.message.includes('SAML DR bundle') ||
    error.message.includes('encrypted SAML DR bundle') ||
    error.message.includes('decrypt SAML DR bundle') ||
    error.message.includes('passphrase')
  );
}

function getSAMLDRBundleFailureStage(
  error: unknown,
  fallback: SAMLDRBundleFailureStage | 'authorize' | 'audit' | 'reload_settings'
): SAMLDRBundleFailureStage | 'authorize' | 'audit' | 'reload_settings' {
  return error instanceof SAMLDRBundleOperationError ? error.stage : fallback;
}

function createSAMLDRBundleAdminErrorResponse(
  c: AdminSAMLContext,
  input: {
    operation: 'export' | 'import';
    stage: SAMLDRBundleFailureStage | 'authorize' | 'audit' | 'reload_settings';
    error: unknown;
    status: 400 | 500;
  }
): Response {
  const code =
    input.status === 400 ? AR_ERROR_CODES.VALIDATION_INVALID_VALUE : AR_ERROR_CODES.INTERNAL_ERROR;
  const error = input.status === 400 ? 'invalid_request' : 'server_error';
  const description = [
    `SAML signing DR bundle ${input.operation} failed`,
    `stage=${formatSAMLDRBundleStage(input.stage)}`,
    `detail=${sanitizeSAMLDRBundleAdminErrorMessage(input.error)}`,
  ].join('; ');

  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json(
    {
      error,
      error_description: description,
      error_code: code,
    },
    input.status
  );
}

function formatSAMLDRBundleStage(
  stage: SAMLDRBundleFailureStage | 'authorize' | 'audit' | 'reload_settings'
): string {
  return stage.replace(/_/g, ' ');
}

function sanitizeSAMLDRBundleAdminErrorMessage(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : 'Unknown error';
  const redacted = raw
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted PEM]')
    .replace(
      /\b(privateKeyPem|privatePEM|passphrase|payload|bundle)\b\s*[:=]\s*\S+/gi,
      '$1=[redacted]'
    )
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.slice(0, 280) || 'Unknown error';
}

export interface SAMLConnectionMetadataImportRequest extends MetadataImportRequest {
  expectedUpdatedAt: string;
}

interface SAMLMetadataPreviewRequest extends MetadataImportRequest {
  /** Role hint for bounded single-connection preview; the detected role is returned. */
  providerType?: 'saml_idp' | 'saml_sp';
  samlProfile?: SAMLSPProfile;
  attributePresetId?: SAMLAttributePresetId;
}

interface NormalizedSAMLFederationTrustPayload {
  description: string;
  metadataUrl?: string;
  metadataUrlPatterns: string[];
  certificates: SAMLFederationTrustProfile['certificates'];
  policy: 'strict' | 'warn' | 'disabled';
  polling?: SAMLMetadataRefreshPolicy;
  runtimeResolution?: SAMLFederationRuntimeResolutionPolicy;
}

interface SAMLMetadataBatchCreateRequest {
  entityIds?: string[];
  providerType?: 'saml_idp' | 'saml_sp';
  samlProfile?: SAMLSPProfile;
  attributePresetId?: SAMLAttributePresetId;
  identityMapping?: SAMLSPConfig['identityMapping'];
  enabled?: boolean;
}

export async function handlePreviewMetadata(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_CREATE);
    if (forbidden) {
      return forbidden;
    }

    const body = await readSAMLAdminJsonWithLimit<SAMLMetadataPreviewRequest>(
      c,
      AGGREGATE_METADATA_REQUEST_LIMIT_BYTES
    );
    if (body.providerType !== undefined && !['saml_idp', 'saml_sp'].includes(body.providerType)) {
      throw new SAMLMetadataValidationError('Invalid expected SAML provider type');
    }
    const resolvedMetadata = await resolveMetadataImportInput(c, body, {
      maxResponseSize: body.providerType
        ? SINGLE_METADATA_FETCH_LIMIT_BYTES
        : AGGREGATE_METADATA_FETCH_LIMIT_BYTES,
    });
    if (resolvedMetadata instanceof Response) {
      return resolvedMetadata;
    }

    if (metadataIsAggregateOrThrow(resolvedMetadata.metadataXml) && body.providerType) {
      resolvedMetadata.metadataXml = unwrapSingleEntityMetadata(resolvedMetadata.metadataXml);
    }
    if (metadataIsAggregateOrThrow(resolvedMetadata.metadataXml)) {
      const tenantId = resolveSAMLTenantIdFromContext(c);
      const policy = resolveAggregateSignaturePolicy(c.env);
      const trustProfiles = await listFederationTrustProfiles(c.env, tenantId);
      const { aggregate, verification } = await verifyAggregateMetadata(
        resolvedMetadata.metadataXml,
        resolvedMetadata.metadataUrl,
        trustProfiles,
        policy
      );
      const previewId = crypto.randomUUID();
      const preview = await storeAggregatePreview(c.env, {
        previewId,
        tenantId,
        metadataXml: aggregate.metadataXml,
        metadataUrl: resolvedMetadata.metadataUrl,
        entities: aggregate.entities.map(withoutRequestedAttributes),
        verification,
      });

      return c.json({
        kind: 'aggregate',
        previewId,
        metadataUrl: resolvedMetadata.metadataUrl,
        entityCount: aggregate.entities.length,
        expiresAt: preview.expiresAt,
        verification,
      });
    }

    assertSingleMetadataSize(resolvedMetadata.metadataXml);

    let providerType: 'saml_idp' | 'saml_sp';
    let config: SAMLIdPConfig | SAMLSPConfig;
    try {
      providerType = detectSAMLMetadataProviderType(resolvedMetadata.metadataXml);
      config = buildConfigFromMetadata(
        providerType,
        resolvedMetadata.metadataXml,
        body.samlProfile,
        body.attributePresetId,
        await resolveSamlProvisioningDefaults(c.env, resolveSAMLTenantIdFromContext(c))
      );
    } catch (error) {
      throw toSAMLMetadataValidationError(error);
    }
    config = await withProviderCertificateValidation(config);
    const metadataAnalysis = analyzeSAMLMetadata(resolvedMetadata.metadataXml);

    return c.json({
      kind: 'single',
      providerType,
      config: {
        ...config,
        metadataXml: resolvedMetadata.metadataXml,
        ...(resolvedMetadata.metadataUrl ? { metadataUrl: resolvedMetadata.metadataUrl } : {}),
        metadataHash: metadataAnalysis.hash,
        metadataCriticalFields: metadataAnalysis.criticalFields,
        metadataRefreshStatus: buildSAMLMetadataRefreshStatus(undefined, metadataAnalysis),
        metadataRefreshPolicy: resolvedMetadata.metadataUrl
          ? markSAMLMetadataRefreshSuccess(undefined, resolvedMetadata.metadataUrl)
          : normalizeSAMLMetadataRefreshPolicy(undefined, undefined),
        metadataLastFetched: Date.now(),
      },
    });
  } catch (error) {
    if (error instanceof SAMLMetadataValidationError) {
      log.warn('Preview metadata validation failed', {}, error);
      return c.json(
        {
          error: 'invalid_request',
          error_description:
            error.message === 'metadata_aggregate_requires_federation'
              ? error.message
              : 'metadata_invalid_xml',
          message: error.message,
        },
        400
      );
    }

    log.error('Preview metadata error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

interface SAMLAttributePresetResponse {
  id: string;
  version: string;
  profile: string;
  label: string;
  description: string;
  stability: string;
  applicationMode: string;
  appliesTo: 'sp_attribute_release';
  isCustom?: boolean;
  attributeReleasePolicy: {
    attributes: SAMLAttributeReleaseRule[];
  };
}

interface SAMLAttributePresetCreateRequest {
  label?: string;
  description?: string;
  profile?: string;
  appliesTo?: 'sp_attribute_release';
  attributeReleasePolicy?: {
    attributes?: SAMLAttributeReleaseRule[];
  };
}

function serializeBuiltinAttributePresets(): SAMLAttributePresetResponse[] {
  return SAML_BUILTIN_ATTRIBUTE_PRESETS.map((preset) => ({
    id: preset.id,
    version: preset.version,
    profile: preset.profile,
    label: preset.label,
    description: preset.description,
    stability: preset.stability,
    applicationMode: preset.applicationMode,
    appliesTo: 'sp_attribute_release',
    isCustom: false,
    attributeReleasePolicy: {
      attributes: preset.buildRules(),
    },
  }));
}

export async function handleCreateAttributePreset(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_ATTRIBUTE_PRESETS_WRITE
    );
    if (forbidden) {
      return forbidden;
    }

    const body = await c.req.json<SAMLAttributePresetCreateRequest>();
    const attributes = body.attributeReleasePolicy?.attributes ?? [];
    if (!body.label || attributes.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'label, attributeReleasePolicy.attributes' },
      });
    }

    const invalidRule = attributes.find((rule) => !rule.name || !rule.source);
    if (invalidRule) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const now = Date.now();
    const id = `custom:${crypto.randomUUID()}`;
    const preset: SAMLAttributePresetResponse = {
      id,
      version: `custom:${now}`,
      profile: body.profile || 'custom',
      label: body.label.trim(),
      description: body.description?.trim() || '',
      stability: 'custom',
      applicationMode: 'clone_edit',
      appliesTo: 'sp_attribute_release',
      isCustom: true,
      attributeReleasePolicy: {
        attributes,
      },
    };

    const tenantRow = await coreAdapter.queryOne<{
      settings_json: string | null;
      updated_at?: number;
    }>('SELECT settings_json, updated_at FROM tenants WHERE id = ?', [tenantId]);
    const currentSettings = parseTenantSettingsJson(tenantRow?.settings_json);
    const existingPresets = readStoredSAMLCustomAttributePresets(currentSettings);
    if (existingPresets.some((existing) => existing.label === preset.label)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    const storedPreset: StoredSAMLCustomAttributePreset = {
      id,
      label: preset.label,
      description: preset.description,
      appliesTo: preset.appliesTo,
      profile: preset.profile,
      stability: preset.stability,
      applicationMode: preset.applicationMode,
      attributeReleasePolicy: preset.attributeReleasePolicy,
      createdAt: now,
      updatedAt: now,
    };
    const nextSettingsJson = JSON.stringify({
      ...currentSettings,
      [SAML_CUSTOM_ATTRIBUTE_PRESETS_SETTINGS_KEY]: [...existingPresets, storedPreset],
    });
    const writeResult =
      typeof tenantRow?.updated_at === 'number'
        ? await coreAdapter.execute(
            'UPDATE tenants SET settings_json = ?, updated_at = ? WHERE id = ? AND updated_at = ?',
            [
              nextSettingsJson,
              Math.max(now, tenantRow.updated_at + 1),
              tenantId,
              tenantRow.updated_at,
            ]
          )
        : await coreAdapter.execute(
            'UPDATE tenants SET settings_json = ?, updated_at = ? WHERE id = ?',
            [nextSettingsJson, now, tenantId]
          );
    if (writeResult.rowsAffected === 0) {
      return createErrorResponse(
        c,
        typeof tenantRow?.updated_at === 'number'
          ? AR_ERROR_CODES.ADMIN_CONFLICT
          : AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND
      );
    }
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.attribute_preset.created',
      resource: 'saml_attribute_preset',
      resourceId: id,
      metadata: {
        label: preset.label,
        profile: preset.profile,
        attribute_count: attributes.length,
      },
    });

    return c.json({ preset }, 201);
  } catch (error) {
    await recordSAMLAdminFailure(c, {
      action: 'saml.attribute_preset.created',
      resource: 'saml_attribute_preset',
      resourceId: 'unknown',
      error,
    });
    log.error('Create SAML attribute preset error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handleDeleteAttributePreset(c: AdminSAMLContext): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_ATTRIBUTE_PRESETS_DELETE
    );
    if (forbidden) {
      return forbidden;
    }

    if (!id?.startsWith('custom:')) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const tenantRow = await coreAdapter.queryOne<{
      settings_json: string | null;
      updated_at?: number;
    }>('SELECT settings_json, updated_at FROM tenants WHERE id = ?', [tenantId]);
    if (!tenantRow) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const currentSettings = parseTenantSettingsJson(tenantRow.settings_json);
    const existingPresets = readStoredSAMLCustomAttributePresets(currentSettings);
    const remainingPresets = existingPresets.filter((item) => item.id !== id);
    if (remainingPresets.length === existingPresets.length) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const now = Date.now();
    const nextSettingsJson = JSON.stringify({
      ...currentSettings,
      [SAML_CUSTOM_ATTRIBUTE_PRESETS_SETTINGS_KEY]: remainingPresets,
    });
    const result =
      typeof tenantRow.updated_at === 'number'
        ? await coreAdapter.execute(
            'UPDATE tenants SET settings_json = ?, updated_at = ? WHERE id = ? AND updated_at = ?',
            [
              nextSettingsJson,
              Math.max(now, tenantRow.updated_at + 1),
              tenantId,
              tenantRow.updated_at,
            ]
          )
        : await coreAdapter.execute(
            'UPDATE tenants SET settings_json = ?, updated_at = ? WHERE id = ?',
            [nextSettingsJson, now, tenantId]
          );

    if (result.rowsAffected === 0) {
      return createErrorResponse(
        c,
        typeof tenantRow.updated_at === 'number'
          ? AR_ERROR_CODES.ADMIN_CONFLICT
          : AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND
      );
    }
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.attribute_preset.deleted',
      resource: 'saml_attribute_preset',
      resourceId: id,
      severity: 'warning',
    });

    return c.json({ success: true });
  } catch (error) {
    await recordSAMLAdminFailure(c, {
      action: 'saml.attribute_preset.deleted',
      resource: 'saml_attribute_preset',
      resourceId: id ?? 'unknown',
      error,
    });
    log.error('Delete SAML attribute preset error', { presetId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Create new SAML provider
 */
export async function handleCreateProvider(c: AdminSAMLContext): Promise<Response> {
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_CREATE);
    if (forbidden) {
      return forbidden;
    }

    const body = await readSAMLAdminJsonWithLimit<SAMLProviderCreateRequest>(
      c,
      SINGLE_METADATA_REQUEST_LIMIT_BYTES
    );

    if (body.config) body.config = writableSAMLProviderConfig(body.config);

    const hasMetadataInput = Boolean(body.metadataXml || body.metadataUrl);

    // Validate request
    if (
      !body.name ||
      !body.providerType ||
      (!body.config && !hasMetadataInput && body.enabled !== false)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'name, providerType, config or metadata' },
      });
    }

    if (!['saml_idp', 'saml_sp'].includes(body.providerType)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // What the metadata, the request and the profile leave open comes from the tenant's defaults.
    const provisioningDefaults = await resolveSamlProvisioningDefaults(
      c.env,
      resolveSAMLTenantIdFromContext(c)
    );
    let metadataDerivedConfig: SAMLIdPConfig | SAMLSPConfig | undefined;
    let metadataDerivedFields: SAMLMetadataConfigFields | undefined;
    let requestedConfig = body.config;

    if (hasMetadataInput) {
      const resolvedMetadata = await resolveMetadataImportInput(c, body, {
        maxResponseSize: SINGLE_METADATA_FETCH_LIMIT_BYTES,
      });
      if (resolvedMetadata instanceof Response) {
        return resolvedMetadata;
      }
      if (metadataIsAggregateOrThrow(resolvedMetadata.metadataXml)) {
        resolvedMetadata.metadataXml = unwrapSingleEntityMetadata(resolvedMetadata.metadataXml);
      }

      try {
        requestedConfig = reconcileRequestedBindings(
          body.providerType,
          requestedConfig,
          resolvedMetadata.metadataXml
        );
        metadataDerivedConfig = buildConfigFromMetadata(
          body.providerType,
          resolvedMetadata.metadataXml,
          body.samlProfile,
          body.attributePresetId,
          defaultsForRequestedBindings(body.providerType, requestedConfig, provisioningDefaults)
        );
        assertRequestedSloBindingMatches(body.providerType, requestedConfig, metadataDerivedConfig);
      } catch (error) {
        throw new SAMLMetadataValidationError(
          error instanceof Error ? error.message : 'Invalid SAML metadata'
        );
      }

      const metadataAnalysis = analyzeSAMLMetadata(resolvedMetadata.metadataXml);
      metadataDerivedFields = {
        metadataXml: resolvedMetadata.metadataXml,
        ...(resolvedMetadata.metadataUrl ? { metadataUrl: resolvedMetadata.metadataUrl } : {}),
        metadataHash: metadataAnalysis.hash,
        metadataCriticalFields: metadataAnalysis.criticalFields,
        metadataRefreshStatus: buildSAMLMetadataRefreshStatus(undefined, metadataAnalysis),
        metadataRefreshPolicy: resolvedMetadata.metadataUrl
          ? markSAMLMetadataRefreshSuccess(undefined, resolvedMetadata.metadataUrl)
          : normalizeSAMLMetadataRefreshPolicy(undefined, undefined),
        metadataLastFetched: Date.now(),
      };
    }

    const providedConfig = {
      ...(metadataDerivedConfig ?? {}),
      ...(requestedConfig ?? {}),
      ...(metadataDerivedFields ?? {}),
    } as SAMLIdPConfig | SAMLSPConfig;
    const config = fillSAMLProviderProvisioningDefaults(
      body.providerType,
      providedConfig,
      provisioningDefaults,
      { deferNameIdFormat: !providerConfigurationReady(body.providerType, providedConfig) }
    );
    if (!hasMetadataInput && config.metadataRefreshPolicy) {
      config.metadataRefreshPolicy = {
        mode: config.metadataRefreshPolicy.mode,
        intervalSeconds: config.metadataRefreshPolicy.intervalSeconds,
      };
    }
    // A new provider that ends up with a stored metadata URL (given in the request config as well
    // as fetched above) would be refreshed from it by the scheduled poller.
    if (carriesMetadataUrl(config.metadataUrl)) {
      const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
      if (capabilityRefused) return capabilityRefused;
    }

    const requestedEnabled = body.enabled !== false;
    if (requestedEnabled && !providerConfigurationReady(body.providerType, config)) {
      return c.json(
        {
          error: 'saml_configuration_required_to_enable',
          error_description:
            'Add the entity ID and ACS URL (SP), or entity ID, SSO URL and certificate (IdP), before enabling this provider.',
        },
        400
      );
    }
    const emptyDraft = !body.config && !hasMetadataInput && !requestedEnabled;
    if (!requestedEnabled) config.trustApproval = { state: 'draft' };
    const normalizedConfig =
      body.providerType === 'saml_sp'
        ? normalizeSAMLSPConfig(config as SAMLSPConfig, {
            requireIdentityMapping: requestedEnabled,
          })
        : normalizeSAMLIdPJitLinkingPolicyConfig(config as SAMLIdPConfig, {
            requireIdentityMapping: requestedEnabled,
          });
    if (isResponseValidationError(normalizedConfig)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: normalizedConfig.field },
      });
    }
    const advancedProblem = await samlAdvancedSettingsProblem(
      config,
      body.providerType === 'saml_sp' && requestedEnabled ? normalizedConfig : undefined
    );
    if (advancedProblem)
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: advancedProblem },
      });
    const tenantId = resolveSAMLTenantIdFromContext(c);
    if (requestedEnabled && normalizedConfig.identityMapping?.fieldMappingSetId) {
      const mappingError =
        body.providerType === 'saml_sp'
          ? await validateSAMLSPMappingConfig(c.env, tenantId, normalizedConfig as SAMLSPConfig)
          : await validateSAMLIdPMappingConfig(c.env, tenantId, normalizedConfig as SAMLIdPConfig);
      if (mappingError) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: mappingError.field },
        });
      }
    }
    const normalizedConfigWithValidation =
      await withProviderCertificateValidation(normalizedConfig);
    const providerEnabled =
      requestedEnabled && normalizedConfigWithValidation.certificateValidation?.allExpired !== true;
    const id = crypto.randomUUID();
    const now = Date.now();

    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    if (
      await hasConflictingSAMLProviderEntityId(
        coreAdapter,
        tenantId,
        body.providerType,
        normalizedConfigWithValidation.entityId
      )
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    const refused = await requireSAMLTrustStepUp(c, {
      tenantId,
      level: requestedEnabled ? 'L2' : 'L0',
      params: {
        action: 'provider.create',
        providerType: body.providerType,
        name: body.name,
        enabled: requestedEnabled,
        // Certificates, metadata and the rest of the request, as a digest.
        request_sha256: await sha256Digest(body),
        effective_config_sha256: await providerTrustConfigurationDigest(normalizedConfig),
      },
    });
    if (refused) return refused;
    if (requestedEnabled) await approveSAMLProviderTrust(normalizedConfigWithValidation);
    await coreAdapter.execute(
      `INSERT INTO external_identity_providers (
         id, tenant_id, name, provider_type, config_json, enabled, created_at, updated_at, protocol, entity_id
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        body.name,
        body.providerType,
        JSON.stringify(emptyDraft ? {} : normalizedConfigWithValidation),
        providerEnabled ? 1 : 0,
        now,
        now,
        body.providerType,
        emptyDraft ? null : normalizedConfigWithValidation.entityId || null,
      ]
    );
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.provider.created',
      resource: body.providerType,
      resourceId: id,
      metadata: {
        name: body.name,
        provider_type: body.providerType,
        enabled: providerEnabled,
        metadata_imported: hasMetadataInput,
        disabled_due_to_expired_certificate:
          requestedEnabled &&
          normalizedConfigWithValidation.certificateValidation?.allExpired === true
            ? true
            : undefined,
        mapping_configuration_pending: !normalizedConfig.identityMapping?.fieldMappingSetId,
        minimum_ial:
          body.providerType === 'saml_sp'
            ? (normalizedConfig as SAMLSPConfig).minimumIal
            : undefined,
        minimum_aal:
          body.providerType === 'saml_sp'
            ? (normalizedConfig as SAMLSPConfig).minimumAal
            : undefined,
      },
    });
    await invalidateAuthenticationMethodsCacheForSAML(c.env, tenantId, 'saml.provider.created', c);

    return c.json(
      {
        id,
        name: body.name,
        providerType: body.providerType,
        config: emptyDraft ? {} : normalizedConfigWithValidation,
        enabled: providerEnabled,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      },
      201
    );
  } catch (error) {
    if (isSAMLProviderEntityConflict(error)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    if (error instanceof SAMLMetadataValidationError) {
      await recordSAMLAdminFailure(c, {
        action: 'saml.provider.created',
        resource: 'saml_provider',
        resourceId: 'unknown',
        error,
      });
      log.warn('Create provider metadata validation failed', {}, error);
      return createSAMLMetadataValidationErrorResponse(c, error);
    }

    await recordSAMLAdminFailure(c, {
      action: 'saml.provider.created',
      resource: 'saml_provider',
      resourceId: 'unknown',
      error,
    });
    log.error('Create provider error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Get provider by ID
 */
export async function handleGetProvider(c: AdminSAMLContext): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_READ);
    if (forbidden) {
      return forbidden;
    }
    if (!id) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const provider = await coreAdapter.queryOne<{
      id: string;
      name: string;
      provider_type: string;
      config_json: string;
      enabled: number;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, name, provider_type, config_json, enabled, created_at, updated_at
       FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );

    if (!provider) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    return c.json({
      id: provider.id,
      name: provider.name,
      providerType: provider.provider_type,
      config: await withProviderCertificateValidation(JSON.parse(provider.config_json)),
      enabled: provider.enabled === 1,
      createdAt: new Date(provider.created_at).toISOString(),
      updatedAt: new Date(provider.updated_at).toISOString(),
    });
  } catch (error) {
    log.error('Get provider error', { providerId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Update provider
 */
export async function handleUpdateProvider(c: AdminSAMLContext): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_UPDATE);
    if (forbidden) {
      return forbidden;
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;

    // Get existing provider
    const existing = await coreAdapter.queryOne<{
      id: string;
      name: string;
      provider_type: string;
      config_json: string;
      enabled: number;
      updated_at: number;
    }>(
      `SELECT id, name, provider_type, config_json, enabled, updated_at
       FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const body = await readSAMLAdminJsonWithLimit<SAMLProviderUpdateRequest>(
      c,
      SINGLE_METADATA_REQUEST_LIMIT_BYTES
    );
    if (body.config) body.config = writableSAMLProviderConfig(body.config);

    if (!body.expectedUpdatedAt) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'expectedUpdatedAt' },
      });
    }
    if (body.expectedUpdatedAt !== new Date(existing.updated_at).toISOString()) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    const advancedProblem = await samlAdvancedSettingsProblem(body.config);
    if (advancedProblem)
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: advancedProblem },
      });
    const existingConfig = JSON.parse(existing.config_json) as SAMLIdPConfig | SAMLSPConfig;
    const requestedEnabled = body.enabled !== undefined ? body.enabled : existing.enabled === 1;

    // Merge config updates without turning an incomplete draft's defaults into explicit choices.
    const providedConfig = body.config ? { ...existingConfig, ...body.config } : existingConfig;
    const mergedConfig = fillSAMLProviderProvisioningDefaults(
      existing.provider_type === 'saml_sp' ? 'saml_sp' : 'saml_idp',
      providedConfig,
      await resolveSamlProvisioningDefaults(c.env, tenantId),
      { deferNameIdFormat: !providerConfigurationReady(existing.provider_type, providedConfig) }
    );
    if (body.config?.metadataRefreshPolicy !== undefined) {
      mergedConfig.metadataRefreshPolicy =
        body.config.metadataUrl === undefined ||
        body.config.metadataUrl === existingConfig.metadataUrl
          ? {
              ...normalizeSAMLMetadataRefreshPolicy(
                existingConfig.metadataRefreshPolicy,
                existingConfig.metadataUrl
              ),
              ...(body.config.metadataRefreshPolicy.mode !== undefined
                ? { mode: body.config.metadataRefreshPolicy.mode }
                : {}),
              ...(body.config.metadataRefreshPolicy.intervalSeconds !== undefined
                ? { intervalSeconds: body.config.metadataRefreshPolicy.intervalSeconds }
                : {}),
            }
          : {
              mode: body.config.metadataRefreshPolicy.mode,
              intervalSeconds: body.config.metadataRefreshPolicy.intervalSeconds,
            };
    } else if (
      body.config?.metadataUrl !== undefined &&
      body.config.metadataUrl !== existingConfig.metadataUrl
    ) {
      mergedConfig.metadataRefreshPolicy = undefined;
    }
    // A new or changed metadata URL would be refreshed by the scheduled poller; keeping the stored
    // one (whatever else changes) and clearing it stay allowed.
    if (
      carriesMetadataUrl(mergedConfig.metadataUrl) &&
      !sameMetadataUrlValue(mergedConfig.metadataUrl, existingConfig.metadataUrl)
    ) {
      const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
      if (capabilityRefused) return capabilityRefused;
    }
    if (requestedEnabled && !providerConfigurationReady(existing.provider_type, mergedConfig)) {
      return c.json(
        {
          error: 'saml_configuration_required_to_enable',
          error_description:
            'Add the entity ID and ACS URL (SP), or entity ID, SSO URL and certificate (IdP), before enabling this provider.',
        },
        400
      );
    }
    const newConfig =
      existing.provider_type === 'saml_sp'
        ? normalizeSAMLSPConfig(mergedConfig as SAMLSPConfig, {
            requireIdentityMapping: requestedEnabled,
          })
        : normalizeSAMLIdPJitLinkingPolicyConfig(mergedConfig as SAMLIdPConfig, {
            requireIdentityMapping: requestedEnabled,
          });
    if (isResponseValidationError(newConfig)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: newConfig.field },
      });
    }
    if (existing.provider_type === 'saml_sp' && requestedEnabled) {
      const encryptionProblem = await samlAdvancedSettingsProblem(undefined, newConfig);
      if (encryptionProblem)
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: encryptionProblem },
        });
    }
    if (
      await hasConflictingSAMLProviderEntityId(
        coreAdapter,
        tenantId,
        existing.provider_type as 'saml_idp' | 'saml_sp',
        newConfig.entityId,
        existing.id
      )
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    if (body.enabled !== undefined && newConfig.metadataRefreshPolicy) {
      newConfig.metadataRefreshPolicy = {
        ...newConfig.metadataRefreshPolicy,
        suspendedByMetadataSync: undefined,
      };
    }
    if (body.enabled === true && !isPersistedSAMLProviderTrustUsable(newConfig)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'metadataRefreshPolicy.sourceState' },
      });
    }
    // Disabling is an emergency containment operation. It must remain available even when the
    // provider's Mapping Set was deleted, deactivated, or otherwise became invalid. The complete
    // mapping is validated again before a later enable can succeed.
    if (requestedEnabled && newConfig.identityMapping?.fieldMappingSetId) {
      const mappingError =
        existing.provider_type === 'saml_sp'
          ? await validateSAMLSPMappingConfig(c.env, tenantId, newConfig as SAMLSPConfig)
          : await validateSAMLIdPMappingConfig(c.env, tenantId, newConfig as SAMLIdPConfig);
      if (mappingError) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: mappingError.field },
        });
      }
    }
    const newConfigWithValidation = await withProviderCertificateValidation(newConfig);
    const nextEnabled =
      requestedEnabled && newConfigWithValidation.certificateValidation?.allExpired !== true;
    const now = Math.max(Date.now(), existing.updated_at + 1);
    const minimumIalChanged =
      existing.provider_type === 'saml_sp' &&
      (existingConfig as SAMLSPConfig).minimumIal !== (newConfig as SAMLSPConfig).minimumIal;
    const minimumAalChanged =
      existing.provider_type === 'saml_sp' &&
      (existingConfig as SAMLSPConfig).minimumAal !== (newConfig as SAMLSPConfig).minimumAal;
    const classRefModeChanged =
      existing.provider_type === 'saml_sp' &&
      (existingConfig as SAMLSPConfig).authnContextClassRefMode !==
        (newConfig as SAMLSPConfig).authnContextClassRefMode;

    const level = await classifySAMLProviderTrustTransition({
      env: c.env,
      tenantId,
      providerType: existing.provider_type,
      wasEnabled: existing.enabled === 1,
      requestedEnabled,
      explicitlyDisabling: body.enabled === false,
      previousConfig: existingConfig,
      nextConfig: newConfigWithValidation,
      configChanges: body.config,
    });
    const refused = await requireSAMLTrustStepUp(c, {
      tenantId,
      level,
      targetIds: [existing.id],
      params: {
        action: 'provider.update',
        name: body.name,
        enabled: body.enabled,
        expectedUpdatedAt: body.expectedUpdatedAt,
        config_sha256: body.config === undefined ? undefined : await sha256Digest(body.config),
        // Bind activation to the effective stored configuration, even without config in the PUT.
        effective_config_sha256: await providerTrustConfigurationDigest(newConfig),
      },
    });
    if (refused) return refused;
    if (level === 'L2') await approveSAMLProviderTrust(newConfigWithValidation);

    const update = await coreAdapter.execute(
      `UPDATE external_identity_providers
       SET name = ?, config_json = ?, enabled = ?, updated_at = ?, entity_id = ?
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp') AND updated_at = ?`,
      [
        body.name || existing.name,
        JSON.stringify(newConfigWithValidation),
        nextEnabled ? 1 : 0,
        now,
        newConfigWithValidation.entityId || null,
        id,
        tenantId,
        existing.updated_at,
      ]
    );
    if (update.rowsAffected !== 1) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.provider.updated',
      resource: existing.provider_type ?? 'saml_provider',
      resourceId: id ?? 'unknown',
      metadata: {
        previous_name: existing.name,
        next_name: body.name || existing.name,
        enabled_changed: nextEnabled !== (existing.enabled === 1),
        config_updated: !!body.config,
        disabled_due_to_expired_certificate: requestedEnabled && !nextEnabled ? true : undefined,
        ...(minimumIalChanged
          ? {
              minimum_ial_changed: true,
              previous_minimum_ial: (existingConfig as SAMLSPConfig).minimumIal ?? null,
              next_minimum_ial: (newConfig as SAMLSPConfig).minimumIal ?? null,
            }
          : {}),
        ...(minimumAalChanged
          ? {
              minimum_aal_changed: true,
              previous_minimum_aal: (existingConfig as SAMLSPConfig).minimumAal ?? null,
              next_minimum_aal: (newConfig as SAMLSPConfig).minimumAal ?? null,
            }
          : {}),
        ...(classRefModeChanged
          ? {
              authn_context_class_ref_mode_changed: true,
              previous_authn_context_class_ref_mode:
                (existingConfig as SAMLSPConfig).authnContextClassRefMode ?? null,
              next_authn_context_class_ref_mode:
                (newConfig as SAMLSPConfig).authnContextClassRefMode ?? null,
            }
          : {}),
      },
    });
    await invalidateAuthenticationMethodsCacheForSAML(c.env, tenantId, 'saml.provider.updated', c);

    return c.json({
      id,
      name: body.name || existing.name,
      providerType: existing.provider_type,
      config: newConfigWithValidation,
      enabled: nextEnabled,
      updatedAt: new Date(now).toISOString(),
    });
  } catch (error) {
    if (isSAMLProviderEntityConflict(error)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    await recordSAMLAdminFailure(c, {
      action: 'saml.provider.updated',
      resource: 'saml_provider',
      resourceId: id ?? 'unknown',
      error,
    });
    log.error('Update provider error', { providerId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Delete provider
 */
export async function handleDeleteProvider(c: AdminSAMLContext): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_DELETE);
    if (forbidden) {
      return forbidden;
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const existing = await coreAdapter.queryOne<{
      id: string;
      provider_type: string;
      config_json: string;
    }>(
      `SELECT id, provider_type, config_json FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const deletionConfig: unknown = JSON.parse(existing.config_json ?? '{}');
    const unblocksFederation = await providerDeletionUnblocksFederation(
      c.env,
      tenantId,
      existing.provider_type,
      deletionConfig
    );
    const refused = await requireSAMLTrustStepUp(c, {
      tenantId,
      targetIds: [existing.id],
      level: unblocksFederation ? 'L2' : 'L1',
      params: {
        action: 'provider.delete',
        ...(unblocksFederation ? { config_sha256: await sha256Digest(deletionConfig) } : {}),
      },
    });
    if (refused) return refused;
    const result = await coreAdapter.execute(
      `DELETE FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );

    if (result.rowsAffected === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.provider.deleted',
      resource: 'saml_provider',
      resourceId: id ?? 'unknown',
      severity: 'warning',
    });
    await invalidateAuthenticationMethodsCacheForSAML(c.env, tenantId, 'saml.provider.deleted', c);

    return c.json({ success: true });
  } catch (error) {
    await recordSAMLAdminFailure(c, {
      action: 'saml.provider.deleted',
      resource: 'saml_provider',
      resourceId: id ?? 'unknown',
      error,
    });
    log.error('Delete provider error', { providerId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Import metadata from XML or URL
 */
export async function handleImportMetadata(c: AdminSAMLContext): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_PROVIDERS_METADATA_IMPORT
    );
    if (forbidden) {
      return forbidden;
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;

    // Get existing provider
    const existing = await coreAdapter.queryOne<{
      id: string;
      provider_type: string;
      config_json: string;
      enabled: number;
      updated_at: number;
    }>(
      `SELECT id, provider_type, config_json, enabled, updated_at
       FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const body = await readSAMLAdminJsonWithLimit<SAMLConnectionMetadataImportRequest>(
      c,
      SINGLE_METADATA_REQUEST_LIMIT_BYTES
    );

    if (!body.expectedUpdatedAt) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'expectedUpdatedAt' },
      });
    }
    if (body.expectedUpdatedAt !== new Date(existing.updated_at).toISOString()) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }

    const resolvedMetadata = await resolveMetadataImportInput(c, body, {
      maxResponseSize: SINGLE_METADATA_FETCH_LIMIT_BYTES,
    });
    if (resolvedMetadata instanceof Response) {
      return resolvedMetadata;
    }
    const metadataUrl = resolvedMetadata.metadataUrl;
    const existingConfig = JSON.parse(existing.config_json) as SAMLIdPConfig | SAMLSPConfig;
    const wrappedEntity = metadataIsAggregateOrThrow(resolvedMetadata.metadataXml);
    if (wrappedEntity) {
      if (existingConfig.aggregateImport) {
        throw new SAMLMetadataValidationError(
          'Aggregate metadata must be previewed first and imported by selecting EntityDescriptor entries.'
        );
      }
      resolvedMetadata.metadataXml = unwrapSingleEntityMetadata(resolvedMetadata.metadataXml);
    }
    const previousAnalysis = buildPreviousMetadataAnalysis(existingConfig);
    let currentAnalysis: SAMLMetadataAnalysis;
    try {
      currentAnalysis = analyzeSAMLMetadata(resolvedMetadata.metadataXml);
    } catch (error) {
      throw toSAMLMetadataValidationError(error);
    }
    if (
      wrappedEntity &&
      existingConfig.entityId &&
      existingConfig.entityId !== currentAnalysis.criticalFields.entityId
    ) {
      throw new SAMLMetadataValidationError(
        'Metadata entityID changed and requires explicit manual approval.'
      );
    }
    const refreshStatus = buildSAMLMetadataRefreshStatus(previousAnalysis, currentAnalysis);
    let newConfig: SAMLIdPConfig | SAMLSPConfig;
    const provisioningDefaults = await resolveSamlProvisioningDefaults(c.env, tenantId);

    try {
      newConfig = buildConfigFromMetadata(
        existing.provider_type,
        resolvedMetadata.metadataXml,
        body.samlProfile,
        body.attributePresetId,
        defaultsForRequestedBindings(existing.provider_type, existingConfig, provisioningDefaults)
      );
    } catch (error) {
      throw new SAMLMetadataValidationError(
        error instanceof Error ? error.message : 'Invalid SAML metadata'
      );
    }

    // Merge with existing config (preserve custom settings)
    const mergedConfig = await withProviderCertificateValidation(
      fillSAMLProviderProvisioningDefaults(
        existing.provider_type === 'saml_sp' ? 'saml_sp' : 'saml_idp',
        {
          ...existingConfig,
          ...newConfig,
          // Parsed defaults must not erase the connection's custom mapping or local choices.
          attributeMapping: existingConfig.attributeMapping ?? newConfig.attributeMapping,
          ...('logoUrl' in existingConfig && 'logoUrl' in newConfig
            ? { logoUrl: newConfig.logoUrl ?? existingConfig.logoUrl }
            : {}),
          nameIdFormat: body.samlProfile
            ? newConfig.nameIdFormat
            : (existingConfig.nameIdFormat ?? newConfig.nameIdFormat),
          ...(!body.samlProfile &&
          'authnRequestSignaturePolicy' in existingConfig &&
          existingConfig.authnRequestSignaturePolicy === 'required'
            ? { authnRequestSignaturePolicy: existingConfig.authnRequestSignaturePolicy }
            : {}),
          ...(!body.samlProfile && 'signResponses' in existingConfig
            ? { signResponses: existingConfig.signResponses }
            : {}),
          ...(!body.samlProfile &&
          'signAssertions' in existingConfig &&
          existingConfig.signAssertions
            ? { signAssertions: true }
            : {}),
          metadataXml: resolvedMetadata.metadataXml,
          ...(metadataUrl ? { metadataUrl } : {}),
          metadataHash: currentAnalysis.hash,
          metadataCriticalFields: currentAnalysis.criticalFields,
          metadataRefreshStatus: refreshStatus,
          metadataRefreshPolicy: metadataUrl
            ? markSAMLMetadataRefreshSuccess(
                metadataUrl === existingConfig.metadataUrl
                  ? existingConfig.metadataRefreshPolicy
                  : undefined,
                metadataUrl
              )
            : normalizeSAMLMetadataRefreshPolicy(
                existingConfig.metadataRefreshPolicy,
                existingConfig.metadataUrl
              ),
          metadataLastFetched: Date.now(),
        },
        provisioningDefaults
      )
    );
    const nextEnabled =
      existing.enabled === 1 && mergedConfig.certificateValidation?.allExpired !== true;

    const now = Math.max(Date.now(), existing.updated_at + 1);
    const level = await classifySAMLProviderTrustTransition({
      env: c.env,
      tenantId,
      providerType: existing.provider_type,
      wasEnabled: existing.enabled === 1,
      requestedEnabled: existing.enabled === 1,
      previousConfig: existingConfig,
      nextConfig: mergedConfig,
      metadataOperation: true,
    });

    const refused = await requireSAMLTrustStepUp(c, {
      tenantId,
      targetIds: [existing.id],
      level,
      params: {
        action: 'provider.import_metadata',
        effective_config_sha256: await providerTrustConfigurationDigest(mergedConfig),
        expectedUpdatedAt: body.expectedUpdatedAt,
        // What the request supplied: the XML itself, or the URL to fetch it from. A fetched
        // document is not bound (it can change between the refused request and its repeat, as
        // signed and time-stamped metadata does); the URL the admin approved is.
        ...(typeof body.metadataXml === 'string' && body.metadataXml
          ? { metadata_sha256: await sha256Digest(body.metadataXml) }
          : {}),
        metadataUrl: metadataUrl ?? undefined,
        samlProfile: body.samlProfile,
        attributePresetId: body.attributePresetId,
      },
    });
    if (refused) return refused;
    if (level === 'L2') await approveSAMLProviderTrust(mergedConfig);

    const update = await coreAdapter.execute(
      `UPDATE external_identity_providers
          SET config_json = ?, enabled = ?, updated_at = ?, entity_id = ?
        WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp') AND updated_at = ?`,
      [
        JSON.stringify(mergedConfig),
        nextEnabled ? 1 : 0,
        now,
        mergedConfig.entityId || null,
        id,
        tenantId,
        existing.updated_at,
      ]
    );
    if (update.rowsAffected !== 1) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.provider.metadata_imported',
      resource: existing.provider_type ?? 'saml_provider',
      resourceId: id ?? 'unknown',
      metadata: {
        metadata_url_present: !!metadataUrl,
        metadata_hash: currentAnalysis.hash,
        changed: refreshStatus.diff.changed,
        disabled_due_to_expired_certificate:
          existing.enabled === 1 && !nextEnabled ? true : undefined,
      },
    });
    await invalidateAuthenticationMethodsCacheForSAML(
      c.env,
      tenantId,
      'saml.provider.metadata_imported',
      c
    );

    return c.json({
      success: true,
      providerType: existing.provider_type,
      updatedAt: new Date(now).toISOString(),
      config: mergedConfig,
      enabled: nextEnabled,
      metadataRefreshStatus: refreshStatus,
    });
  } catch (error) {
    if (error instanceof SAMLMetadataValidationError) {
      await recordSAMLAdminFailure(c, {
        action: 'saml.provider.metadata_imported',
        resource: 'saml_provider',
        resourceId: id ?? 'unknown',
        error,
      });
      log.warn('Import metadata validation failed', { providerId: id }, error);
      return createSAMLMetadataValidationErrorResponse(c, error);
    }

    await recordSAMLAdminFailure(c, {
      action: 'saml.provider.metadata_imported',
      resource: 'saml_provider',
      resourceId: id ?? 'unknown',
      error,
    });
    log.error('Import metadata error', { providerId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Refresh metadata from configured metadata URL.
 */
export async function handleRefreshMetadata(c: AdminSAMLContext): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');
  let refreshFailurePersisted = false;
  let persistRefreshFailure:
    | ((
        code: string,
        state?: NonNullable<SAMLMetadataRefreshPolicy['sourceState']>
      ) => Promise<void>)
    | undefined;

  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_PROVIDERS_METADATA_REFRESH
    );
    if (forbidden) {
      return forbidden;
    }
    if (!id) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    // Every refresh fetches a metadata URL (the stored one or the one in the request).
    const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
    if (capabilityRefused) return capabilityRefused;

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const existing = await coreAdapter.queryOne<{
      id: string;
      provider_type: string;
      config_json: string;
      enabled: number;
      updated_at: number;
    }>(
      `SELECT id, provider_type, config_json, enabled, updated_at
       FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const body = await readOptionalJson(c);
    const existingConfig = JSON.parse(existing.config_json) as SAMLIdPConfig | SAMLSPConfig;
    if (body.metadataUrl !== undefined && typeof body.metadataUrl !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'metadataUrl' },
      });
    }
    const metadataUrl = body.metadataUrl || existingConfig.metadataUrl;
    if (!metadataUrl) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'metadataUrl' },
      });
    }
    if (body.metadataUrl !== undefined && metadataUrl !== existingConfig.metadataUrl) {
      const updateForbidden = await requireSAMLAdminPermission(
        c,
        ADMIN_PERMISSIONS.SAML_PROVIDERS_UPDATE
      );
      if (updateForbidden) return updateForbidden;
    }

    const ssrfError = validateExternalUrl(metadataUrl, {
      requireHttps: true,
      allowLocalhost: false,
      errorType: 'invalid_request',
      fieldName: 'metadataUrl',
    });
    if (ssrfError) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    persistRefreshFailure = async (code, state = 'error') => {
      // A failed refresh from another URL changes nothing: that URL was never adopted, and
      // recording it would rebuild the refresh policy (turning a manual one automatic) without
      // the step-up that adopting it needs.
      if (metadataUrl !== existingConfig.metadataUrl) {
        refreshFailurePersisted = true;
        return;
      }
      const now = Math.max(Date.now(), existing.updated_at + 1);
      const failedConfig = {
        ...existingConfig,
        metadataRefreshPolicy: markSAMLMetadataRefreshFailure(
          existingConfig.metadataRefreshPolicy,
          metadataUrl,
          code,
          state,
          now
        ),
      };
      const update = await coreAdapter.execute(
        `UPDATE external_identity_providers
            SET config_json = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp') AND updated_at = ?`,
        [JSON.stringify(failedConfig), now, id, tenantId, existing.updated_at]
      );
      if (update.rowsAffected !== 1) {
        refreshFailurePersisted = true;
        throw new SAMLMetadataValidationError(
          'Provider changed while metadata refresh was in progress. Retry the refresh.'
        );
      }
      refreshFailurePersisted = true;
    };

    let fetchedMetadataXml: string;
    try {
      fetchedMetadataXml = await safeFetchText(metadataUrl, {
        timeoutMs: 10000,
        maxResponseSize: existingConfig.aggregateImport
          ? AGGREGATE_METADATA_FETCH_LIMIT_BYTES
          : SINGLE_METADATA_FETCH_LIMIT_BYTES,
      });
    } catch {
      await persistRefreshFailure('metadata_fetch_failed');
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    let metadataXml = fetchedMetadataXml;
    let aggregateImport = existingConfig.aggregateImport;
    const fetchedAggregate = metadataIsAggregateOrThrow(fetchedMetadataXml);
    if (aggregateImport && !fetchedAggregate) {
      throw new SAMLMetadataValidationError(
        'Aggregate-linked provider refresh requires aggregate metadata.'
      );
    }
    if (fetchedAggregate && !aggregateImport) {
      metadataXml = unwrapSingleEntityMetadata(fetchedMetadataXml);
    } else if (fetchedAggregate) {
      if (!aggregateImport?.aggregateEntityId) {
        throw new SAMLMetadataValidationError(
          'Aggregate metadata refresh requires an aggregate import entity snapshot.'
        );
      }
      const policy = resolveAggregateSignaturePolicy(c.env);
      const trustProfiles = await listFederationTrustProfiles(c.env, tenantId);
      const pinnedTrustProfileId =
        aggregateImport.federationTrustProfileId ?? aggregateImport.verification.trustProfileId;
      const pinnedProfile = pinnedTrustProfileId
        ? trustProfiles.find((profile) => profile.id === pinnedTrustProfileId)
        : undefined;
      const verificationProfiles = pinnedTrustProfileId
        ? pinnedProfile
          ? [pinnedProfile]
          : []
        : trustProfiles;
      const verified = await verifyAggregateMetadata(
        fetchedMetadataXml,
        metadataUrl,
        verificationProfiles,
        pinnedTrustProfileId ? (pinnedProfile?.policy ?? 'strict') : policy
      );
      metadataXml = extractEntityDescriptorXml(
        verified.aggregate.metadataXml,
        aggregateImport.aggregateEntityId
      );
      const verification = verified.verification;
      aggregateImport = {
        ...aggregateImport,
        aggregateSourceUrl: metadataUrl,
        federationTrustProfileId: verification.trustProfileId ?? pinnedTrustProfileId,
        verification,
      };
    }

    const previousAnalysis = buildPreviousMetadataAnalysis(existingConfig);
    let currentAnalysis: SAMLMetadataAnalysis;
    try {
      currentAnalysis = analyzeSAMLMetadata(metadataXml);
    } catch (error) {
      throw toSAMLMetadataValidationError(error);
    }
    const refreshStatus = buildSAMLMetadataRefreshStatus(previousAnalysis, currentAnalysis);
    const now = Math.max(Date.now(), existing.updated_at + 1);

    if (
      body.allowEntityIdChange !== true &&
      existingConfig.entityId &&
      existingConfig.entityId !== currentAnalysis.criticalFields.entityId
    ) {
      throw new SAMLMetadataValidationError(
        'Metadata entityID changed and requires explicit manual approval.'
      );
    }
    if (
      body.allowEntityIdChange === true &&
      existingConfig.entityId &&
      existingConfig.entityId !== currentAnalysis.criticalFields.entityId
    ) {
      const updateForbidden = await requireSAMLAdminPermission(
        c,
        ADMIN_PERMISSIONS.SAML_PROVIDERS_UPDATE
      );
      if (updateForbidden) return updateForbidden;
    }

    if (refreshStatus.diff.expired) {
      // Expired metadata from another URL changes nothing (as a failed fetch from one does): that
      // URL was never adopted, and recording it would rebuild the refresh policy without the
      // step-up that adopting it needs.
      if (metadataUrl !== existingConfig.metadataUrl) {
        refreshFailurePersisted = true;
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: 'metadataUrl', reason: 'The metadata at this URL has expired' },
        });
      }
      const suspendedByMetadataSync =
        existing.enabled === 1 ||
        existingConfig.metadataRefreshPolicy?.suspendedByMetadataSync === true;
      const expiredConfig = await withProviderCertificateValidation({
        ...existingConfig,
        metadataRefreshStatus: refreshStatus,
        metadataRefreshPolicy: {
          ...markSAMLMetadataRefreshFailure(
            existingConfig.metadataRefreshPolicy,
            metadataUrl,
            'metadata_expired',
            'expired',
            now
          ),
          ...(suspendedByMetadataSync ? { suspendedByMetadataSync: true } : {}),
        },
      });
      const nextEnabled = false;

      const update = await coreAdapter.execute(
        `UPDATE external_identity_providers
            SET config_json = ?, enabled = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp') AND updated_at = ?`,
        [JSON.stringify(expiredConfig), nextEnabled ? 1 : 0, now, id, tenantId, existing.updated_at]
      );
      if (update.rowsAffected !== 1) {
        refreshFailurePersisted = true;
        throw new SAMLMetadataValidationError(
          'Provider changed while metadata refresh was in progress. Retry the refresh.'
        );
      }

      await createSAMLMetadataRefreshAudit(c, {
        tenantId,
        providerId: id,
        providerType: existing.provider_type,
        refreshStatus,
      });
      await invalidateAuthenticationMethodsCacheForSAML(
        c.env,
        tenantId,
        'saml.provider.metadata_refreshed',
        c
      );

      return c.json({
        success: true,
        changed: refreshStatus.diff.changed,
        expired: true,
        config: expiredConfig,
        enabled: nextEnabled,
        metadataRefreshStatus: refreshStatus,
      });
    }

    const profile =
      existing.provider_type === 'saml_sp'
        ? (existingConfig as SAMLSPConfig).samlProfile
        : undefined;
    const refreshedConfig = buildConfigFromMetadata(
      existing.provider_type,
      metadataXml,
      profile,
      undefined,
      defaultsOfRegisteredProvider(existing.provider_type, existingConfig, metadataXml)
    );
    const restoreMetadataSuspension =
      existingConfig.metadataRefreshPolicy?.suspendedByMetadataSync === true;
    const mergedConfig = await withProviderCertificateValidation({
      ...existingConfig,
      ...refreshedConfig,
      metadataXml,
      metadataUrl,
      metadataHash: currentAnalysis.hash,
      metadataCriticalFields: currentAnalysis.criticalFields,
      metadataRefreshStatus: refreshStatus,
      metadataRefreshPolicy: markSAMLMetadataRefreshSuccess(
        metadataUrl === existingConfig.metadataUrl
          ? existingConfig.metadataRefreshPolicy
          : undefined,
        metadataUrl,
        now
      ),
      metadataLastFetched: now,
      ...(aggregateImport ? { aggregateImport } : {}),
    });
    if (!(await isFederationLinkedProviderSourceActive(c.env, tenantId, mergedConfig))) {
      throw new SAMLMetadataValidationError(
        'Federation trust context changed while metadata refresh was in progress.'
      );
    }
    const nextEnabled =
      (existing.enabled === 1 || restoreMetadataSuspension) &&
      mergedConfig.certificateValidation?.allExpired !== true;

    const level = await classifySAMLProviderTrustTransition({
      env: c.env,
      tenantId,
      providerType: existing.provider_type,
      wasEnabled: existing.enabled === 1,
      requestedEnabled: existing.enabled === 1 || restoreMetadataSuspension,
      previousConfig: existingConfig,
      nextConfig: mergedConfig,
      metadataOperation: true,
    });
    // Bind approval to the effective certificates and endpoints fetched from the URL.
    const refreshRefused = await requireSAMLTrustStepUp(c, {
      tenantId,
      targetIds: [existing.id],
      level,
      params: {
        action: 'provider.refresh_metadata',
        effective_config_sha256: await providerTrustConfigurationDigest(mergedConfig),
        metadataUrl,
        allowEntityIdChange: body.allowEntityIdChange === true,
      },
    });
    if (refreshRefused) return refreshRefused;
    if (level === 'L2') await approveSAMLProviderTrust(mergedConfig);

    const update = await coreAdapter.execute(
      `UPDATE external_identity_providers
          SET config_json = ?, enabled = ?, updated_at = ?, entity_id = ?
        WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp') AND updated_at = ?`,
      [
        JSON.stringify(mergedConfig),
        nextEnabled ? 1 : 0,
        now,
        mergedConfig.entityId || null,
        id,
        tenantId,
        existing.updated_at,
      ]
    );
    if (update.rowsAffected !== 1) {
      refreshFailurePersisted = true;
      throw new SAMLMetadataValidationError(
        'Provider changed while metadata refresh was in progress. Retry the refresh.'
      );
    }

    await createSAMLMetadataRefreshAudit(c, {
      tenantId,
      providerId: id,
      providerType: existing.provider_type,
      refreshStatus,
    });
    await invalidateAuthenticationMethodsCacheForSAML(
      c.env,
      tenantId,
      'saml.provider.metadata_refreshed',
      c
    );

    return c.json({
      success: true,
      changed: refreshStatus.diff.changed,
      config: mergedConfig,
      enabled: nextEnabled,
      metadataRefreshStatus: refreshStatus,
    });
  } catch (error) {
    if (!refreshFailurePersisted && persistRefreshFailure) {
      const message = error instanceof Error ? error.message : '';
      const code = message.includes('entityID changed')
        ? 'entity_id_change_pending'
        : message.includes('signature') || message.includes('trust profile')
          ? 'metadata_verification_failed'
          : 'metadata_validation_failed';
      const state = code === 'entity_id_change_pending' ? 'identity_change_pending' : 'error';
      try {
        await persistRefreshFailure(code, state);
      } catch (persistenceError) {
        log.error(
          'Failed to persist SAML metadata refresh failure state',
          { providerId: id },
          persistenceError as Error
        );
      }
    }
    if (error instanceof SAMLMetadataValidationError) {
      await recordSAMLAdminFailure(c, {
        action: 'saml.provider.metadata_refreshed',
        resource: 'saml_provider',
        resourceId: id ?? 'unknown',
        error,
      });
      log.warn('Refresh metadata validation failed', { providerId: id }, error);
      return createSAMLMetadataValidationErrorResponse(c, error);
    }

    await recordSAMLAdminFailure(c, {
      action: 'saml.provider.metadata_refreshed',
      resource: 'saml_provider',
      resourceId: id ?? 'unknown',
      error,
    });
    log.error('Refresh metadata error', { providerId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * Refresh a federation aggregate once, regardless of its automatic polling mode.
 */
export async function handleRefreshFederationMetadataSource(
  c: AdminSAMLContext
): Promise<Response> {
  const sourceId = c.req.param('id');
  const log = getLogger(c).module('SAML');
  try {
    const forbidden = await requireSAMLAdminPermission(
      c,
      ADMIN_PERMISSIONS.SAML_PROVIDERS_METADATA_REFRESH
    );
    if (forbidden) return forbidden;
    if (!sourceId) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    // A refresh fetches the source's metadata URL.
    const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
    if (capabilityRefused) return capabilityRefused;

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const { refreshFederationMetadataSource } = await import('./metadata-polling');
    // The refresh replaces the metadata and certificates of the providers linked to the source.
    // The gate runs once the source exists and has a URL, before anything is fetched or written.
    const result = await refreshFederationMetadataSource(
      c.env,
      sourceId,
      tenantId,
      'manual',
      undefined,
      async () => {
        const refused = await requireSAMLTrustStepUp(c, {
          tenantId,
          targetIds: [sourceId],
          params: { action: 'federation_source.refresh_metadata' },
        });
        if (refused) throw new StepUpRefusal(refused);
      }
    );
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.federation.metadata_refresh_requested',
      resource: 'federation_trust_source',
      resourceId: sourceId,
      metadata: {
        changed: result.changed,
        entity_count: result.entityCount,
        providers_updated: result.providersUpdated,
        providers_missing: result.providersMissing,
        providers_failed: result.providersFailed,
        verification_status: result.verificationStatus,
      },
    });
    return c.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof StepUpRefusal) return error.response;
    const code = error instanceof Error ? error.message : 'metadata_refresh_failed';
    await recordSAMLAdminFailure(c, {
      action: 'saml.federation.metadata_refresh_requested',
      resource: 'federation_trust_source',
      resourceId: sourceId ?? 'unknown',
      error,
    });
    if (code === 'federation_source_not_found') {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    if (code === 'federation_source_metadata_url_required') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'metadataUrl' },
      });
    }
    if (
      code === 'metadata_refresh_conflict' ||
      code === 'metadata_refresh_superseded' ||
      code === 'federation_trust_context_changed'
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    log.warn('Federation metadata refresh failed', { sourceId, code }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
  }
}

interface SAMLFederationMaterializeRequest {
  entityId?: unknown;
  providerType?: unknown;
  fieldMappingSetId?: unknown;
  attributePresetId?: unknown;
  name?: unknown;
}

/**
 * POST /api/admin/saml-federation-sources/:id/entities/materialize
 *
 * Turns one entity of a federation source into an explicit SAML provider of this tenant ("give
 * it its own settings"). The configuration comes from the source's verified runtime snapshot, so
 * nothing is fetched. The provider is always created as a draft: enabling it needs the release
 * policy and the rest of a connection's settings, which the connection page collects, and that
 * step is the one that asks for a step-up (as for any provider). A draft is not an authoritative
 * explicit provider (resolution skips unapproved drafts), so until it is enabled the entity keeps
 * resolving through the federation exactly as before; once enabled the explicit row wins. An
 * entity on the exception list may be materialised: it is how an excluded entity gets its own
 * connection. Creating a draft needs only the create permission, like creating any draft.
 */
export async function handleMaterializeFederationEntity(c: AdminSAMLContext): Promise<Response> {
  const sourceId = c.req.param('id');
  const log = getLogger(c).module('SAML');
  let entityIdForAudit = 'unknown';
  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_CREATE);
    if (forbidden) return forbidden;
    if (!sourceId) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const body = await readSAMLAdminJsonWithLimit<SAMLFederationMaterializeRequest>(
      c,
      SINGLE_METADATA_REQUEST_LIMIT_BYTES
    );
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'entityId, providerType' },
      });
    }
    const entityId = typeof body.entityId === 'string' ? body.entityId.trim() : '';
    if (!entityId || entityId.length > 1024) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'entityId' },
      });
    }
    entityIdForAudit = entityId;
    if (body.providerType !== 'saml_idp' && body.providerType !== 'saml_sp') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'providerType' },
      });
    }
    const providerType: 'saml_idp' | 'saml_sp' = body.providerType;
    if (
      body.fieldMappingSetId !== undefined &&
      (typeof body.fieldMappingSetId !== 'string' || !body.fieldMappingSetId.trim())
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'fieldMappingSetId' },
      });
    }
    if (body.attributePresetId !== undefined && !isSAMLAttributePresetId(body.attributePresetId)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'attributePresetId' },
      });
    }
    if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim())) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'name' },
      });
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const admin = requireDedicatedAdminDatabaseAdapter(c.env, 'saml-federation-materialize');
    const rows = await loadFederationRuntimeEntityRows(
      admin,
      tenantId,
      entityId,
      providerType,
      sourceId
    );
    const row = rows[0];
    if (!row) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const sourcePolicy = parseFederationRuntimeResolutionPolicy(row.protocol_payload_json);
    const fieldMappingSetId =
      typeof body.fieldMappingSetId === 'string'
        ? body.fieldMappingSetId.trim()
        : providerType === 'saml_idp'
          ? sourcePolicy?.idpFieldMappingSetId
          : sourcePolicy?.spFieldMappingSetId;
    const candidate: FederationRuntimeCandidate = {
      row,
      policy: {
        mode: 'automatic',
        roles: [providerType],
        ...(providerType === 'saml_idp'
          ? { idpFieldMappingSetId: fieldMappingSetId }
          : { spFieldMappingSetId: fieldMappingSetId }),
      },
      ...(isSAMLAttributePresetId(body.attributePresetId)
        ? { attributePresetId: body.attributePresetId }
        : sourcePolicy?.defaultAttributePresetId
          ? { attributePresetId: sourcePolicy.defaultAttributePresetId }
          : {}),
    };
    const built = await buildFederationRuntimeConfig(candidate, entityId, providerType, {
      allowExpiredCertificates: true,
    });
    if (!built) {
      return c.json(
        {
          error: 'saml_federation_entity_unusable',
          error_description:
            'The entity cannot be turned into a provider: its metadata does not match the entityID or every certificate has expired.',
        },
        409
      );
    }
    // The stored metadata XML is the provider's source; the aggregate's URL stays only as the
    // provenance in aggregateImport. A provider-level metadataUrl would put the draft under URL
    // polling, which the metadata-URL capability gates for ordinary creation.
    const config = { ...built, trustApproval: { state: 'draft' as const } };
    delete config.metadataUrl;
    const normalizedConfig =
      providerType === 'saml_sp'
        ? normalizeSAMLSPConfig(config as SAMLSPConfig, { requireIdentityMapping: false })
        : normalizeSAMLIdPJitLinkingPolicyConfig(config as SAMLIdPConfig, {
            requireIdentityMapping: false,
          });
    if (isResponseValidationError(normalizedConfig)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: normalizedConfig.field },
      });
    }
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    if (await hasConflictingSAMLProviderEntityId(coreAdapter, tenantId, providerType, entityId)) {
      return c.json(
        {
          error: 'saml_explicit_provider_exists',
          error_description: 'This entityID already has its own connection in this tenant.',
        },
        409
      );
    }
    const summary = await admin.queryOne<{ display_name: string | null }>(
      `SELECT display_name FROM federation_saml_runtime_entities
        WHERE tenant_id = ? AND record_kind = 'entity_summary'
          AND metadata_document_id = ? AND entity_id = ?
        ORDER BY entity_role ASC LIMIT 1`,
      [tenantId, row.metadata_document_id, entityId]
    );
    const name =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim()
        : (summary?.display_name ?? entityId);
    const id = crypto.randomUUID();
    const now = Date.now();
    await coreAdapter.execute(
      `INSERT INTO external_identity_providers (
         id, tenant_id, name, provider_type, config_json, enabled, created_at, updated_at, protocol, entity_id
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        name,
        providerType,
        JSON.stringify(normalizedConfig),
        0,
        now,
        now,
        providerType,
        normalizedConfig.entityId || entityId || null,
      ]
    );
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.federation.entity_materialized',
      resource: 'federation_trust_source',
      resourceId: sourceId,
      metadata: {
        entity_id: entityId,
        provider_type: providerType,
        provider_id: id,
        mapping_configuration_pending: !normalizedConfig.identityMapping?.fieldMappingSetId,
      },
    });
    await invalidateAuthenticationMethodsCacheForSAML(
      c.env,
      tenantId,
      'saml.federation.entity_materialized',
      c
    );
    return c.json({ providerId: id, providerType, entityId, name, enabled: false, sourceId }, 201);
  } catch (error) {
    if (error instanceof StepUpRefusal) return error.response;
    if (error instanceof SAMLMetadataValidationError) {
      return createSAMLMetadataValidationErrorResponse(c, error);
    }
    if (isSAMLProviderEntityConflict(error)) {
      return c.json(
        {
          error: 'saml_explicit_provider_exists',
          error_description: 'This entityID already has its own connection in this tenant.',
        },
        409
      );
    }
    await recordSAMLAdminFailure(c, {
      action: 'saml.federation.entity_materialized',
      resource: 'federation_trust_source',
      resourceId: sourceId ?? 'unknown',
      error,
    });
    log.error(
      'Materialize federation entity error',
      { entityId: entityIdForAudit },
      error as Error
    );
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handlePreviewFederationTrustCertificate(
  c: AdminSAMLContext
): Promise<Response> {
  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_CREATE);
    if (forbidden) return forbidden;

    const body = await c.req.json<{ certificate?: string; certificateUrl?: string }>();
    const certificateUrl = body.certificateUrl?.trim();
    const certificate = body.certificate?.trim();

    if (!certificateUrl && !certificate) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'certificateUrl or certificate' },
      });
    }

    if (certificateUrl) {
      const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
      if (capabilityRefused) return capabilityRefused;
      const ssrfError = validateExternalUrl(certificateUrl, {
        requireHttps: true,
        allowLocalhost: false,
        errorType: 'invalid_request',
        fieldName: 'certificateUrl',
      });
      if (ssrfError) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }

      const response = await safeFetch(certificateUrl, {
        timeoutMs: 10000,
        maxResponseSize: 64 * 1024,
        headers: { Accept: 'application/pkix-cert, application/x-x509-ca-cert, text/plain, */*' },
      });
      if (!response.ok) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      const bytes = await readResponseBytesWithLimit(response, 64 * 1024);
      return c.json(await previewTrustCertificate(bytes, 'url'));
    }

    return c.json(await previewTrustCertificate(certificate!, 'pem'));
  } catch (error) {
    const message =
      error instanceof SAMLMetadataValidationError
        ? error.message
        : 'Failed to preview federation trust certificate';
    return c.json(
      {
        error: 'invalid_request',
        error_description: message,
      },
      400
    );
  }
}

export async function handleListAggregatePreviewEntities(c: AdminSAMLContext): Promise<Response> {
  const previewId = c.req.param('previewId');
  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_CREATE);
    if (forbidden) return forbidden;
    if (!previewId) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const tenantId = resolveSAMLTenantIdFromContext(c);
    const preview = await getAggregatePreviewSummary(c.env, tenantId, previewId);
    if (!preview || preview.tenantId !== tenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const params = new URLSearchParams();
    if (c.req.query('query')) params.set('query', c.req.query('query')!);
    for (const keyword of c.req.queries('keyword') ?? []) {
      if (keyword.trim()) params.append('keyword', keyword.trim());
    }
    params.set('offset', c.req.query('offset') || '0');
    params.set('limit', c.req.query('limit') || '50');
    const response = await aggregateStoreFetch(
      c.env,
      tenantId,
      `/preview/${encodeURIComponent(previewId)}/entities?${params.toString()}`,
      { method: 'GET' }
    );
    if (!response.ok) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    return c.json(await response.json<SAMLMetadataEntityListResponse>());
  } catch (error) {
    getLogger(c)
      .module('SAML')
      .error('List aggregate preview entities error', { previewId }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handleStartAggregateBatchCreate(c: AdminSAMLContext): Promise<Response> {
  const previewId = c.req.param('previewId');
  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_CREATE);
    if (forbidden) return forbidden;
    if (!previewId) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const body = await c.req.json<SAMLMetadataBatchCreateRequest>();
    const entityIds = Array.from(
      new Set((body.entityIds ?? []).map((id) => id.trim()).filter(Boolean))
    );
    if (entityIds.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'entityIds' },
      });
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const preview = await getAggregatePreview(c.env, tenantId, previewId);
    if (!preview || preview.tenantId !== tenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    // The providers it creates keep the URL the preview was fetched from, which the scheduled
    // poller then refreshes from.
    if (carriesMetadataUrl(preview.metadataUrl)) {
      const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
      if (capabilityRefused) return capabilityRefused;
    }

    const validated = await validateAggregateBatchCreateRequest(c.env, tenantId, preview, {
      ...body,
      entityIds,
    });
    if ('field' in validated) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: validated.field },
      });
    }

    // Applying a federation snapshot is a trust operation even when its new rows start disabled.
    const refused = await requireSAMLTrustStepUp(c, {
      tenantId,
      targetIds: [previewId],
      params: {
        action: 'provider.batch_create',
        entityIds: [...entityIds].sort(),
        providerType: body.providerType,
        samlProfile: body.samlProfile,
        attributePresetId: body.attributePresetId,
        identityMapping: body.identityMapping,
        enabled: body.enabled !== false,
      },
    });
    if (refused) return refused;

    const batchId = crypto.randomUUID();
    const status = await startAggregateBatch(c.env, batchId, tenantId, entityIds.length);
    if (!status) {
      return createErrorResponse(c, AR_ERROR_CODES.RATE_LIMIT_EXCEEDED);
    }
    c.executionCtx.waitUntil(
      processAggregateBatchCreate(c.env, {
        tenantId,
        previewId,
        batchId,
        entityIds,
        providerType: validated.providerType,
        samlProfile: body.samlProfile,
        attributePresetId: body.attributePresetId,
        identityMapping: body.identityMapping,
        enabled: body.enabled !== false,
      })
    );
    return c.json(status, 202);
  } catch (error) {
    getLogger(c)
      .module('SAML')
      .error('Start aggregate batch create error', { previewId }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

async function validateAggregateBatchCreateRequest(
  env: Env,
  tenantId: string,
  preview: { entities: SAMLMetadataEntitySummary[] },
  body: SAMLMetadataBatchCreateRequest & { entityIds: string[] }
): Promise<{ providerType?: 'saml_idp' | 'saml_sp' } | ResponseValidationError> {
  if (!Array.isArray(preview.entities)) return { field: 'entityIds' };
  const entitiesById = new Map(preview.entities.map((entity) => [entity.entityId, entity]));
  const selected = body.entityIds.map((entityId) => entitiesById.get(entityId));
  if (selected.some((entity) => !entity)) return { field: 'entityIds' };

  const resolvedRoles = new Set<'saml_idp' | 'saml_sp'>();
  for (const entity of selected as SAMLMetadataEntitySummary[]) {
    if (entity.role !== 'saml_idp' && entity.role !== 'saml_sp' && entity.role !== 'ambiguous') {
      return { field: 'entityIds' };
    }
    if (body.providerType) {
      if (entity.role !== 'ambiguous' && entity.role !== body.providerType) {
        return { field: 'providerType' };
      }
      resolvedRoles.add(body.providerType);
    } else {
      if (entity.role === 'ambiguous') return { field: 'providerType' };
      resolvedRoles.add(entity.role);
    }
  }
  if (!body.identityMapping?.fieldMappingSetId) {
    if (body.enabled !== false) return { field: 'identityMapping.fieldMappingSetId' };
    return {
      providerType: resolvedRoles.size === 1 ? [...resolvedRoles][0] : undefined,
    };
  }

  if (resolvedRoles.size !== 1) return { field: 'entityIds' };
  const providerType = [...resolvedRoles][0];
  if (!providerType) return { field: 'entityIds' };
  if (body.enabled === false) return { providerType };

  for (const entity of selected as SAMLMetadataEntitySummary[]) {
    if (providerType === 'saml_sp') {
      const config = normalizeSAMLSPConfig(
        {
          entityId: entity.entityId,
          identityMapping: body.identityMapping,
        } as SAMLSPConfig,
        { requireIdentityMapping: true }
      );
      if (isResponseValidationError(config)) return config;
      const mappingError = await validateSAMLSPMappingConfig(env, tenantId, config);
      if (mappingError) return mappingError;
      continue;
    }

    const config = normalizeSAMLIdPJitLinkingPolicyConfig(
      {
        entityId: entity.entityId,
        identityMapping: body.identityMapping,
      } as SAMLIdPConfig,
      { requireIdentityMapping: true }
    );
    if (isResponseValidationError(config)) return config;
    const mappingError = await validateSAMLIdPMappingConfig(env, tenantId, config);
    if (mappingError) return mappingError;
  }

  return { providerType };
}

export async function handleGetAggregateBatchStatus(c: AdminSAMLContext): Promise<Response> {
  const batchId = c.req.param('batchId');
  try {
    const forbidden = await requireSAMLAdminPermission(c, ADMIN_PERMISSIONS.SAML_PROVIDERS_LIST);
    if (forbidden) return forbidden;
    if (!batchId) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const tenantId = resolveSAMLTenantIdFromContext(c);
    const response = await aggregateStoreFetch(
      c.env,
      tenantId,
      `/batch/${encodeURIComponent(batchId)}`,
      {
        method: 'GET',
      }
    );
    if (!response.ok) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const status = await response.json<SAMLMetadataBatchStatusResponse>();
    if (status.tenantId !== tenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    return c.json(status);
  } catch (error) {
    getLogger(c)
      .module('SAML')
      .error('Get aggregate batch status error', { batchId }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function handlePublishSigningNext(c: AdminSAMLContext): Promise<Response> {
  return updateProviderSigningPolicy(
    c,
    (input) =>
      publishSAMLNextSigningCertificate(input.policy, {
        tenantId: input.tenantId,
        role: input.role,
        counterpartyEntityId: input.config.entityId,
        keyRef: input.body.keyRef,
        kid: input.body.kid,
        certificate: input.body.certificate,
        metadataPublishFrom: input.body.metadataPublishFrom,
        plannedActivationAt: input.body.plannedActivationAt,
        metadataCertificatePublication: input.body.metadataCertificatePublication,
      }),
    {
      permission: ADMIN_PERMISSIONS.SAML_PROVIDERS_SIGNING_PUBLISH_NEXT,
      step: 'publish_next',
      requireCertificate: true,
    }
  );
}

export async function handlePromoteSigningNext(c: AdminSAMLContext): Promise<Response> {
  return updateProviderSigningPolicy(
    c,
    (input) =>
      promoteSAMLNextSigningCertificate(input.policy, {
        tenantId: input.tenantId,
        role: input.role,
        counterpartyEntityId: input.config.entityId,
        promotedAt: input.body.promotedAt,
        keepPreviousAsBackup: input.body.keepPreviousAsBackup,
      }),
    { permission: ADMIN_PERMISSIONS.SAML_PROVIDERS_SIGNING_PROMOTE, step: 'promote_next' }
  );
}

export async function handleRetireSigningBackup(c: AdminSAMLContext): Promise<Response> {
  return updateProviderSigningPolicy(
    c,
    (input) => retireSAMLBackupSigningCertificate(input.policy),
    { permission: ADMIN_PERMISSIONS.SAML_PROVIDERS_SIGNING_RETIRE_BACKUP, step: 'retire_backup' }
  );
}

interface SigningRolloverRequestBody {
  keyRef?: string;
  kid?: string;
  certificate: string;
  metadataPublishFrom?: number;
  plannedActivationAt?: number;
  metadataCertificatePublication?: 'active_next' | 'active_next_backup';
  promotedAt?: number;
  keepPreviousAsBackup?: boolean;
}

async function updateProviderSigningPolicy(
  c: AdminSAMLContext,
  updatePolicy: (input: {
    tenantId: string;
    role: 'idp' | 'sp';
    config: SAMLIdPConfig | SAMLSPConfig;
    policy: NonNullable<(SAMLIdPConfig | SAMLSPConfig)['signingKeyPolicy']>;
    body: SigningRolloverRequestBody;
  }) => NonNullable<(SAMLIdPConfig | SAMLSPConfig)['signingKeyPolicy']>,
  options: {
    permission: string;
    step: 'publish_next' | 'promote_next' | 'retire_backup';
    requireCertificate?: boolean;
  }
): Promise<Response> {
  const id = c.req.param('id');
  const log = getLogger(c).module('SAML');

  try {
    const forbidden = await requireSAMLAdminPermission(c, options.permission);
    if (forbidden) {
      return forbidden;
    }
    if (!id) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const tenantId = resolveSAMLTenantIdFromContext(c);
    const coreAdapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const existing = await coreAdapter.queryOne<{
      id: string;
      provider_type: string;
      config_json: string;
      updated_at: number;
    }>(
      `SELECT id, provider_type, config_json, updated_at
       FROM external_identity_providers
       WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [id, tenantId]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const body = await c.req.json<SigningRolloverRequestBody>();
    if (options.requireCertificate && !body.certificate) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'certificate' },
      });
    }

    const config = JSON.parse(existing.config_json) as SAMLIdPConfig | SAMLSPConfig;
    const role = existing.provider_type === 'saml_sp' ? 'idp' : 'sp';
    const signingKeyPolicy = updatePolicy({
      tenantId,
      role,
      config,
      policy: config.signingKeyPolicy ?? {},
      body,
    });
    const updatedConfig = {
      ...config,
      signingKeyPolicy,
    };
    const now = Math.max(Date.now(), existing.updated_at + 1);
    const targetKey =
      options.step === 'publish_next'
        ? signingKeyPolicy.nextCandidates?.at(-1)
        : options.step === 'promote_next'
          ? getSAMLNextSigningCertificates(config.signingKeyPolicy)[0]
          : config.signingKeyPolicy?.backup;

    const refused = await requireSAMLTrustStepUp(c, {
      tenantId,
      targetIds: [existing.id],
      params: {
        action: `provider.signing_rollover.${options.step}`,
        // Bind the receipt to the stored preimage and selected public key, not only the body.
        request_sha256: await sha256Digest(body),
        current_config_sha256: await providerTrustConfigurationDigest(config),
        target_key_sha256: await sha256Digest({
          keyRef: targetKey?.keyRef,
          kid: targetKey?.kid,
          certificate: targetKey?.certificate,
        }),
        expectedUpdatedAt: new Date(existing.updated_at).toISOString(),
      },
    });
    if (refused) return refused;
    await approveSAMLProviderTrust(updatedConfig);

    const update = await coreAdapter.execute(
      `UPDATE external_identity_providers
          SET config_json = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp') AND updated_at = ?`,
      [JSON.stringify(updatedConfig), now, id, tenantId, existing.updated_at]
    );
    if (update.rowsAffected !== 1) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }
    await createSAMLAdminAudit(c, {
      tenantId,
      action: 'saml.signing_policy.updated',
      resource: existing.provider_type ?? 'saml_provider',
      resourceId: id ?? 'unknown',
      severity: 'warning',
      metadata: {
        role,
        has_active_kid: !!signingKeyPolicy.active?.kid,
        has_next_kid: !!signingKeyPolicy.next?.kid,
        backup_count: signingKeyPolicy.backup ? 1 : 0,
      },
    });

    return c.json({
      success: true,
      config: updatedConfig,
      signingKeyPolicy,
      updatedAt: new Date(now).toISOString(),
    });
  } catch (error) {
    await recordSAMLAdminFailure(c, {
      action: 'saml.signing_policy.updated',
      resource: 'saml_provider',
      resourceId: id ?? 'unknown',
      error,
    });
    log.error('Update SAML signing policy error', { providerId: id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * `defaults` are the NameID format and bindings for what the metadata leaves open. A provider
 * being added or having metadata imported by an administrator gets the tenant's (see
 * `defaultsForRequestedBindings`); a registered provider being refreshed keeps its own (see
 * `defaultsOfRegisteredProvider`); one resolved at sign-in from federation metadata gets none.
 */
function buildConfigFromMetadata(
  providerType: string,
  metadataXml: string,
  profile?: SAMLSPProfile,
  _attributePresetId?: SAMLAttributePresetId,
  defaults?: SamlProvisioningDefaults
): SAMLIdPConfig | SAMLSPConfig {
  if (providerType === 'saml_idp') {
    return parseIdPMetadata(metadataXml, defaults);
  }

  return applySAMLSPProfileDefaults(parseSPMetadata(metadataXml, profile, defaults), profile);
}

/**
 * The tenant's defaults, adjusted to what the request already names: the binding the request
 * lists in `allowedBindings` (identity providers) or `sloBinding` (service providers) decides
 * which metadata endpoint is taken, so the URL and the binding the sign-in uses agree.
 */
function defaultsForRequestedBindings(
  providerType: string,
  requested: Partial<SAMLIdPConfig & SAMLSPConfig> | undefined,
  tenantDefaults: SamlProvisioningDefaults
): SamlProvisioningDefaults {
  if (providerType === 'saml_idp' && Array.isArray(requested?.allowedBindings)) {
    const bindings = requested.allowedBindings;
    // Sign-in goes by Redirect whenever it is allowed (sp/login.ts), so that is the one to match.
    if (bindings.includes('redirect')) return { ...tenantDefaults, ssoBinding: 'redirect' };
    if (bindings.includes('post')) return { ...tenantDefaults, ssoBinding: 'post' };
  }
  if (
    providerType === 'saml_sp' &&
    (requested?.sloBinding === 'post' || requested?.sloBinding === 'redirect')
  ) {
    return { ...tenantDefaults, sloBinding: requested.sloBinding };
  }
  return tenantDefaults;
}

/**
 * With metadata, the request's `allowedBindings` is read against what the metadata offers, so an
 * identity provider never ends up with a binding that has no matching endpoint:
 * - an empty list is unspecified (the metadata decides);
 * - a list is narrowed to the bindings the metadata offers, and refused when none is offered.
 * An explicit `ssoUrl` is the request's own choice and is left alone.
 */
function reconcileRequestedBindings<T extends Partial<SAMLIdPConfig & SAMLSPConfig> | undefined>(
  providerType: string,
  requested: T,
  metadataXml: string
): T {
  if (providerType !== 'saml_idp' || !requested || !Array.isArray(requested.allowedBindings)) {
    return requested;
  }
  const { allowedBindings, ...rest } = requested;
  if (allowedBindings.length === 0) return rest as T;
  if (requested.ssoUrl) return requested;
  const offered = parseIdPMetadata(metadataXml).allowedBindings;
  const usable = allowedBindings.filter((binding) => offered.includes(binding));
  if (usable.length === 0) {
    throw new SAMLMetadataValidationError(
      'allowedBindings lists no binding that the metadata offers for single sign-on.'
    );
  }
  return { ...requested, allowedBindings: usable };
}

/** A requested logout binding must be the one of the logout endpoint taken from the metadata. */
function assertRequestedSloBindingMatches(
  providerType: string,
  requested: Partial<SAMLSPConfig> | undefined,
  derived: SAMLIdPConfig | SAMLSPConfig
): void {
  if (providerType !== 'saml_sp' || !requested?.sloBinding || requested.sloUrl) return;
  const { sloUrl, sloBinding } = derived as SAMLSPConfig;
  if (sloUrl && sloBinding !== requested.sloBinding) {
    throw new SAMLMetadataValidationError(
      'sloBinding is not a logout binding that the metadata offers.'
    );
  }
}

/**
 * Which logout binding a registered identity provider's `sloUrl` was taken from, read from the
 * metadata it was registered from. This only recovers an earlier choice, so the metadata is read
 * as it stands: no validity or signature checks (it may have expired since), and only the
 * SingleLogoutService endpoints. Undefined when the URL is not there, or is offered under both
 * bindings (the choice cannot be told).
 */
function registeredSloBinding(
  metadataXml: string | undefined,
  sloUrl: string
): 'post' | 'redirect' | undefined {
  if (!metadataXml) return undefined;
  try {
    const bindings = new Set<'post' | 'redirect'>();
    for (const idp of findElements(parseXml(metadataXml), SAML_NAMESPACES.MD, 'IDPSSODescriptor')) {
      for (const slo of findElements(idp, SAML_NAMESPACES.MD, 'SingleLogoutService')) {
        if (getAttribute(slo, 'Location') !== sloUrl) continue;
        const binding = getAttribute(slo, 'Binding');
        if (binding === BINDING_URIS.HTTP_POST) bindings.add('post');
        if (binding === BINDING_URIS.HTTP_REDIRECT) bindings.add('redirect');
      }
    }
    return bindings.size === 1 ? [...bindings][0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a registered provider already has, as the defaults for refreshing it from its metadata:
 * the NameID format and bindings stay unless the metadata now names a format or offers only one
 * binding. Without this a refresh would fall back to the built-in defaults and undo what the
 * tenant defaults gave the provider when it was registered.
 */
function defaultsOfRegisteredProvider(
  providerType: string,
  existing: SAMLIdPConfig | SAMLSPConfig,
  metadataXml: string
): SamlProvisioningDefaults {
  const defaults: SamlProvisioningDefaults = {
    ssoBinding: 'redirect',
    sloBinding: 'redirect',
    nameIdFormat: existing.nameIdFormat || NAMEID_FORMATS.EMAIL,
  };
  if (providerType === 'saml_sp') {
    const { sloBinding } = existing as SAMLSPConfig;
    return sloBinding === 'post' || sloBinding === 'redirect'
      ? { ...defaults, sloBinding }
      : defaults;
  }

  const { allowedBindings, sloUrl } = existing as SAMLIdPConfig;
  const ssoBinding = Array.isArray(allowedBindings)
    ? allowedBindings.includes('redirect')
      ? 'redirect'
      : allowedBindings.includes('post')
        ? 'post'
        : defaults.ssoBinding
    : defaults.ssoBinding;
  // An identity provider does not record its logout binding: read it from which endpoint of the
  // metadata it was registered from (kept with it) it uses. The new metadata may have moved the
  // endpoints, so that comes last.
  let sloBinding = defaults.sloBinding;
  const registered = sloUrl
    ? registeredSloBinding((existing as SAMLIdPConfig).metadataXml, sloUrl)
    : undefined;
  if (registered) {
    sloBinding = registered;
  } else if (sloUrl) {
    // No usable stored metadata: see which endpoint of the new metadata the URL still is.
    try {
      const sloUrlFor = (binding: 'post' | 'redirect') =>
        parseIdPMetadata(metadataXml, { ...defaults, ssoBinding, sloBinding: binding }).sloUrl;
      const postUrl = sloUrlFor('post');
      const redirectUrl = sloUrlFor('redirect');
      if (sloUrl === postUrl && sloUrl !== redirectUrl) sloBinding = 'post';
    } catch {
      // The new metadata is validated by the caller; nothing more to infer here.
    }
  }
  return { ...defaults, ssoBinding, sloBinding };
}

export interface SAMLProviderMetadataRefreshResult {
  config: SAMLIdPConfig | SAMLSPConfig;
  metadataRefreshStatus: SAMLMetadataRefreshStatus;
  changed: boolean;
  expired: boolean;
}

/**
 * Applies one already-fetched EntityDescriptor to a provider while preserving local policy.
 * Callers are responsible for aggregate signature verification and entity extraction first.
 */
export async function refreshSAMLProviderConfigFromMetadata(input: {
  providerType: 'saml_idp' | 'saml_sp';
  existingConfig: SAMLIdPConfig | SAMLSPConfig;
  metadataXml: string;
  metadataUrl: string;
  now?: number;
  allowEntityIdChange?: boolean;
  aggregateImport?: SAMLIdPConfig['aggregateImport'];
}): Promise<SAMLProviderMetadataRefreshResult> {
  const now = input.now ?? Date.now();
  const currentAnalysis = analyzeSAMLMetadata(input.metadataXml);
  const previousAnalysis = buildPreviousMetadataAnalysis(input.existingConfig);
  const refreshStatus = buildSAMLMetadataRefreshStatus(previousAnalysis, currentAnalysis, now);
  const successfulPolicy = markSAMLMetadataRefreshSuccess(
    input.existingConfig.metadataRefreshPolicy,
    input.metadataUrl,
    now
  );

  if (
    input.allowEntityIdChange !== true &&
    input.existingConfig.entityId &&
    input.existingConfig.entityId !== currentAnalysis.criticalFields.entityId
  ) {
    throw new SAMLMetadataValidationError(
      'Metadata entityID changed and requires manual approval.'
    );
  }

  if (refreshStatus.diff.expired) {
    const config = await withProviderCertificateValidation({
      ...input.existingConfig,
      metadataRefreshStatus: refreshStatus,
      metadataRefreshPolicy: markSAMLMetadataRefreshFailure(
        input.existingConfig.metadataRefreshPolicy,
        input.metadataUrl,
        'metadata_expired',
        'expired',
        now
      ),
    });
    return {
      config,
      metadataRefreshStatus: refreshStatus,
      changed: refreshStatus.diff.changed,
      expired: true,
    };
  }

  const profile =
    input.providerType === 'saml_sp'
      ? (input.existingConfig as SAMLSPConfig).samlProfile
      : undefined;
  const refreshedConfig = buildConfigFromMetadata(
    input.providerType,
    input.metadataXml,
    profile,
    undefined,
    defaultsOfRegisteredProvider(input.providerType, input.existingConfig, input.metadataXml)
  );
  const config = await withProviderCertificateValidation({
    ...input.existingConfig,
    ...refreshedConfig,
    metadataXml: input.metadataXml,
    metadataUrl: input.metadataUrl,
    metadataHash: currentAnalysis.hash,
    metadataCriticalFields: currentAnalysis.criticalFields,
    metadataRefreshStatus: refreshStatus,
    metadataRefreshPolicy: successfulPolicy,
    metadataLastFetched: now,
    ...(input.aggregateImport ? { aggregateImport: input.aggregateImport } : {}),
  });
  return {
    config,
    metadataRefreshStatus: refreshStatus,
    changed: refreshStatus.diff.changed,
    expired: false,
  };
}

function detectSAMLMetadataProviderType(metadataXml: string): 'saml_idp' | 'saml_sp' {
  const doc = parseXml(metadataXml);
  const entityDescriptor = findElement(doc, SAML_NAMESPACES.MD, 'EntityDescriptor');
  if (!entityDescriptor) {
    throw new SAMLMetadataValidationError('Invalid metadata: missing EntityDescriptor');
  }

  const hasIdP = Boolean(findElement(entityDescriptor, SAML_NAMESPACES.MD, 'IDPSSODescriptor'));
  const hasSP = Boolean(findElement(entityDescriptor, SAML_NAMESPACES.MD, 'SPSSODescriptor'));

  if (hasIdP && !hasSP) {
    return 'saml_idp';
  }
  if (hasSP && !hasIdP) {
    return 'saml_sp';
  }
  if (hasIdP && hasSP) {
    throw new SAMLMetadataValidationError(
      'Metadata contains both Identity Provider and Service Provider descriptors, so Authrim cannot safely auto-select a role. Import role-specific metadata instead, or choose the provider type and configure the role manually.'
    );
  }

  throw new SAMLMetadataValidationError(
    'Invalid metadata: missing IDPSSODescriptor or SPSSODescriptor'
  );
}

function providerConfigurationReady(
  providerType: string,
  config: { entityId?: string; acsUrl?: string; ssoUrl?: string; certificate?: string }
): boolean {
  return (
    typeof config.entityId === 'string' &&
    !!config.entityId.trim() &&
    (providerType === 'saml_sp'
      ? typeof config.acsUrl === 'string' && !!config.acsUrl.trim()
      : typeof config.ssoUrl === 'string' &&
        !!config.ssoUrl.trim() &&
        typeof config.certificate === 'string' &&
        !!config.certificate.trim())
  );
}

function createSAMLMetadataValidationErrorResponse(
  c: AdminSAMLContext,
  error: SAMLMetadataValidationError
): Response {
  return c.json(
    {
      error: 'invalid_request',
      error_description: error.message,
      error_code: AR_ERROR_CODES.VALIDATION_INVALID_VALUE,
    },
    400
  );
}

function metadataIsAggregateOrThrow(metadataXml: string): boolean {
  try {
    return isAggregateMetadata(metadataXml);
  } catch (error) {
    throw toSAMLMetadataValidationError(error);
  }
}

function assertSingleMetadataSize(metadataXml: string): void {
  if (new TextEncoder().encode(metadataXml).byteLength > SINGLE_METADATA_FETCH_LIMIT_BYTES) {
    throw new SAMLMetadataValidationError('Single-entity SAML metadata exceeds size limit');
  }
}

function toSAMLMetadataValidationError(error: unknown): SAMLMetadataValidationError {
  if (error instanceof SAMLMetadataValidationError) {
    return error;
  }
  return new SAMLMetadataValidationError(
    error instanceof Error ? error.message : 'Invalid SAML metadata'
  );
}

function buildPreviousMetadataAnalysis(
  config: SAMLIdPConfig | SAMLSPConfig
): SAMLMetadataAnalysis | undefined {
  if (!config.metadataHash || !config.metadataCriticalFields) {
    return undefined;
  }

  return {
    hash: config.metadataHash,
    criticalFields: config.metadataCriticalFields,
  };
}

async function resolveMetadataImportInput(
  c: AdminSAMLContext,
  input: MetadataImportRequest,
  options: { maxResponseSize?: number } = {}
): Promise<{ metadataXml: string; metadataUrl?: string } | Response> {
  if (input.metadataXml) {
    const maxResponseSize = options.maxResponseSize ?? SINGLE_METADATA_FETCH_LIMIT_BYTES;
    if (new TextEncoder().encode(input.metadataXml).byteLength > maxResponseSize) {
      return c.json({ error: 'invalid_request', error_description: 'metadata_invalid_xml' }, 400);
    }
    if (input.metadataUrl) {
      const refused = await refuseWhileSamlMetadataUrlOff(c);
      if (refused) return refused;
      const problem = validateExternalUrl(input.metadataUrl, {
        requireHttps: true,
        allowLocalhost: false,
        errorType: 'invalid_request',
        fieldName: 'metadataUrl',
      });
      if (problem)
        return c.json(
          { error: 'invalid_request', error_description: 'metadata_fetch_failed' },
          400
        );
    }
    return {
      metadataXml: input.metadataXml,
      ...(input.metadataUrl ? { metadataUrl: input.metadataUrl } : {}),
    };
  }

  if (!input.metadataUrl) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'metadataXml or metadataUrl' },
    });
  }

  // Fetching the URL is what the capability governs (preview, create and import all come here).
  const capabilityRefused = await refuseWhileSamlMetadataUrlOff(c);
  if (capabilityRefused) return capabilityRefused;

  const ssrfError = validateExternalUrl(input.metadataUrl, {
    requireHttps: true,
    allowLocalhost: false,
    errorType: 'invalid_request',
    fieldName: 'metadataUrl',
  });
  if (ssrfError) {
    return c.json({ error: 'invalid_request', error_description: 'metadata_fetch_failed' }, 400);
  }

  try {
    const metadataXml = await safeFetchText(input.metadataUrl, {
      timeoutMs: 10000,
      maxResponseSize: options.maxResponseSize ?? SINGLE_METADATA_FETCH_LIMIT_BYTES,
    });
    return { metadataXml, metadataUrl: input.metadataUrl };
  } catch {
    return c.json({ error: 'invalid_request', error_description: 'metadata_fetch_failed' }, 400);
  }
}

async function readSAMLAdminJsonWithLimit<T>(c: AdminSAMLContext, maxBytes: number): Promise<T> {
  try {
    // Hono always exposes the raw Request in production. The fallback keeps direct unit-handler
    // contexts usable without weakening the deployed request-body limit.
    if (c.req.raw instanceof Request) {
      return await readRequestJsonWithLimit<T>(c.req.raw, maxBytes);
    }
    return await c.req.json();
  } catch (error) {
    throw new SAMLMetadataValidationError(
      error instanceof Error && error.message.includes('maximum size')
        ? 'SAML metadata request body exceeds size limit'
        : 'Invalid SAML metadata request body'
    );
  }
}

async function readOptionalJson(
  c: Context<{ Bindings: Env }>
): Promise<{ metadataUrl?: string; allowEntityIdChange?: boolean }> {
  const contentType = c.req.header('Content-Type') || '';
  if (!contentType.includes('application/json')) {
    return {};
  }

  return (
    (await c.req.json<{
      metadataUrl?: string;
      allowEntityIdChange?: boolean;
    }>()) ?? {}
  );
}

async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new SAMLMetadataValidationError('Certificate response exceeds size limit');
    }
    return new Uint8Array(buffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new SAMLMetadataValidationError('Certificate response exceeds size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function createSAMLMetadataRefreshAudit(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    providerId: string;
    providerType: string;
    refreshStatus: SAMLMetadataRefreshStatus;
  }
): Promise<void> {
  await createAuditLog(c.env, {
    tenantId: input.tenantId,
    userId: 'saml-admin',
    action: 'saml.metadata.refreshed',
    resource: input.providerType,
    resourceId: input.providerId,
    ipAddress: getRequestIp(c),
    userAgent: c.req.header('User-Agent') || 'unknown',
    metadata: JSON.stringify({
      protocol: 'saml',
      provider_type: input.providerType,
      changed: input.refreshStatus.diff.changed,
      expired: input.refreshStatus.diff.expired,
      previous_hash: input.refreshStatus.previousHash,
      current_hash: input.refreshStatus.currentHash,
      valid_until: input.refreshStatus.diff.validUntil,
      expires_in_seconds: input.refreshStatus.diff.expiresInSeconds,
      entity_id_changed: input.refreshStatus.diff.entityIdChanged,
      valid_until_changed: input.refreshStatus.diff.validUntilChanged,
      certificates_added: input.refreshStatus.diff.certificatesAdded.length,
      certificates_removed: input.refreshStatus.diff.certificatesRemoved.length,
      endpoints_added: input.refreshStatus.diff.endpointsAdded.length,
      endpoints_removed: input.refreshStatus.diff.endpointsRemoved.length,
    }),
    severity:
      input.refreshStatus.diff.changed || input.refreshStatus.diff.expired ? 'warning' : 'info',
  });
}

async function createSAMLAdminAudit(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    action: string;
    resource: string;
    resourceId: string;
    result?: 'success' | 'failure';
    severity?: 'info' | 'warning' | 'critical';
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  const auth = (c as unknown as AdminSAMLAuthContext).get('adminAuth');
  await createAuditLog(c.env, {
    tenantId: input.tenantId,
    userId: auth?.userId ?? 'saml-admin',
    action: input.action,
    resource: input.resource,
    resourceId: input.resourceId,
    ipAddress: getRequestIp(c),
    userAgent: c.req.header('User-Agent') || 'unknown',
    metadata: JSON.stringify({
      protocol: 'saml',
      ...(input.metadata ?? {}),
      ...(input.result ? { result: input.result } : {}),
    }),
    severity: input.severity ?? (input.result === 'failure' ? 'warning' : 'info'),
  });
}

async function recordSAMLAdminFailure(
  c: Context<{ Bindings: Env }>,
  input: {
    action: string;
    resource: string;
    resourceId: string;
    error: unknown;
  }
): Promise<void> {
  try {
    await createSAMLAdminAudit(c, {
      tenantId: resolveSAMLTenantIdFromContext(c),
      action: input.action,
      resource: input.resource,
      resourceId: input.resourceId,
      result: 'failure',
      severity: 'warning',
      metadata: {
        error_class: input.error instanceof Error ? input.error.name : 'unknown_error',
      },
    });
  } catch {
    // Best-effort audit mirror must not mask the original SAML admin error.
  }
}

function getRequestIp(c: Context<{ Bindings: Env }>): string {
  return (
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    c.req.header('X-Real-IP') ||
    'unknown'
  );
}

export async function listFederationTrustProfiles(
  env: Env,
  tenantId: string
): Promise<SAMLFederationTrustProfile[]> {
  return listNormalizedSamlFederationTrustProfiles(env, tenantId);
}

async function listNormalizedSamlFederationTrustProfiles(
  env: Env,
  tenantId: string
): Promise<SAMLFederationTrustProfile[]> {
  const adapter = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-trust');
  const rows = await adapter.query<{
    id: string;
    tenant_id: string;
    source_type: string;
    display_name: string;
    lifecycle_state: string;
    protocol_payload_json: string | null;
    active_snapshot_hash?: string | null;
    snapshots_json?: string | null;
    created_at: number;
    updated_at: number;
  }>(
    `SELECT source.id, source.tenant_id, source.source_type, source.display_name,
            source.lifecycle_state, source.protocol_payload_json,
            source.active_snapshot_hash, source.snapshots_json,
            source.created_at, source.updated_at
       FROM federation_trust_sources source
       WHERE source.tenant_id = ?
         AND source.source_type IN ('saml_aggregate', 'saml_metadata', 'saml_federation')
         AND source.lifecycle_state IN ('active', 'draft')
       ORDER BY source.display_name ASC`,
    [tenantId]
  );

  return rows.flatMap((row) => {
    const payload = parseNormalizedSamlFederationPayload(row.protocol_payload_json);
    if (payload.metadataUrlPatterns.length === 0) {
      return [];
    }
    const trustContextSnapshotHash = resolveActiveFederationSnapshotHash(row) ?? undefined;
    return [
      {
        id: row.id,
        tenantId: row.tenant_id,
        name: row.display_name,
        description: payload.description,
        metadataUrl: payload.metadataUrl,
        metadataUrlPatterns: payload.metadataUrlPatterns,
        certificates: payload.certificates,
        policy: payload.policy,
        polling: payload.polling,
        runtimeResolution: payload.runtimeResolution,
        trustContextSnapshotHash,
        enabled: row.lifecycle_state === 'active',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    ];
  });
}

function parseNormalizedSamlFederationPayload(
  value: string | null
): NormalizedSAMLFederationTrustPayload {
  const parsed = value ? (JSON.parse(value) as Record<string, unknown>) : {};
  const metadataUrl =
    typeof parsed.metadataUrl === 'string' && parsed.metadataUrl.trim()
      ? parsed.metadataUrl.trim()
      : undefined;
  const configuredPatterns = Array.isArray(parsed.metadataUrlPatterns)
    ? parsed.metadataUrlPatterns.filter(
        (pattern): pattern is string => typeof pattern === 'string' && Boolean(pattern.trim())
      )
    : [];
  const polling =
    parsed.polling && typeof parsed.polling === 'object' && !Array.isArray(parsed.polling)
      ? (parsed.polling as SAMLMetadataRefreshPolicy)
      : undefined;
  const runtimeResolution =
    parsed.runtimeResolution &&
    typeof parsed.runtimeResolution === 'object' &&
    !Array.isArray(parsed.runtimeResolution)
      ? (parsed.runtimeResolution as SAMLFederationRuntimeResolutionPolicy)
      : undefined;
  return {
    description: typeof parsed.description === 'string' ? parsed.description : '',
    ...(metadataUrl ? { metadataUrl } : {}),
    metadataUrlPatterns:
      configuredPatterns.length > 0 ? configuredPatterns : metadataUrl ? [metadataUrl] : [],
    certificates: Array.isArray(parsed.certificates)
      ? parsed.certificates.filter(isSamlFederationTrustCertificate)
      : [],
    policy: normalizeFederationTrustPolicy(parsed.policy) ?? 'strict',
    ...(polling ? { polling } : {}),
    ...(runtimeResolution ? { runtimeResolution } : {}),
  };
}

function normalizeFederationTrustPolicy(value: unknown): SAMLFederationTrustProfile['policy'] {
  return value === 'strict' || value === 'warn' || value === 'disabled' ? value : undefined;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortForStableJson(value));
}

function sortForStableJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortForStableJson);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  return Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((sorted, key) => {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) {
        sorted[key] = sortForStableJson(item);
      }
      return sorted;
    }, {});
}

function isSamlFederationTrustCertificate(
  value: unknown
): value is SAMLFederationTrustProfile['certificates'][number] {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const certificate = value as Partial<SAMLFederationTrustProfile['certificates'][number]>;
  return (
    typeof certificate.id === 'string' &&
    typeof certificate.certificate === 'string' &&
    typeof certificate.fingerprintSha256 === 'string' &&
    typeof certificate.createdAt === 'number'
  );
}

async function storeAggregatePreview(
  env: Env,
  input: {
    previewId: string;
    tenantId: string;
    metadataXml: string;
    metadataUrl?: string;
    entities: unknown[];
    verification: SAMLMetadataVerificationSummary;
  }
): Promise<{ expiresAt: number }> {
  const response = await aggregateStoreFetch(env, input.tenantId, '/preview', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    throw new Error('Failed to store aggregate preview');
  }
  return await response.json<{ expiresAt: number }>();
}

async function getAggregatePreviewSummary(
  env: Env,
  tenantId: string,
  previewId: string
): Promise<{
  tenantId: string;
  metadataUrl?: string;
  verification: SAMLMetadataVerificationSummary;
} | null> {
  const response = await aggregateStoreFetch(
    env,
    tenantId,
    `/preview/${encodeURIComponent(previewId)}?summary=1`,
    {
      method: 'GET',
    }
  );
  return response.ok
    ? await response.json<{
        tenantId: string;
        metadataUrl?: string;
        verification: SAMLMetadataVerificationSummary;
      }>()
    : null;
}

async function getAggregatePreview(
  env: Env,
  tenantId: string,
  previewId: string
): Promise<{
  tenantId: string;
  metadataXml: string;
  metadataUrl?: string;
  entities: SAMLMetadataEntitySummary[];
  verification: SAMLMetadataVerificationSummary;
} | null> {
  const response = await aggregateStoreFetch(
    env,
    tenantId,
    `/preview/${encodeURIComponent(previewId)}`,
    {
      method: 'GET',
    }
  );
  return response.ok
    ? await response.json<{
        tenantId: string;
        metadataXml: string;
        metadataUrl?: string;
        entities: SAMLMetadataEntitySummary[];
        verification: SAMLMetadataVerificationSummary;
      }>()
    : null;
}

async function startAggregateBatch(
  env: Env,
  batchId: string,
  tenantId: string,
  total: number
): Promise<SAMLMetadataBatchStatusResponse | null> {
  const response = await aggregateStoreFetch(env, tenantId, '/batch', {
    method: 'POST',
    body: JSON.stringify({ batchId, tenantId, total }),
  });
  if (response.status === 429) {
    return null;
  }
  if (!response.ok) {
    throw new Error('Failed to start aggregate batch');
  }
  return await response.json<SAMLMetadataBatchStatusResponse>();
}

async function recordAggregateBatchResult(
  env: Env,
  tenantId: string,
  batchId: string,
  result: SAMLMetadataBatchCreateResult
): Promise<void> {
  await aggregateStoreFetch(env, tenantId, `/batch/${encodeURIComponent(batchId)}/result`, {
    method: 'POST',
    body: JSON.stringify(result),
  });
}

async function completeAggregateBatch(env: Env, tenantId: string, batchId: string): Promise<void> {
  await aggregateStoreFetch(env, tenantId, `/batch/${encodeURIComponent(batchId)}/complete`, {
    method: 'POST',
  });
}

async function failAggregateBatch(
  env: Env,
  tenantId: string,
  batchId: string,
  error: string
): Promise<void> {
  await aggregateStoreFetch(env, tenantId, `/batch/${encodeURIComponent(batchId)}/fail`, {
    method: 'POST',
    body: JSON.stringify({ error }),
  });
}

async function processAggregateBatchCreate(
  env: Env,
  input: {
    tenantId: string;
    previewId: string;
    batchId: string;
    entityIds: string[];
    providerType?: 'saml_idp' | 'saml_sp';
    samlProfile?: SAMLSPProfile;
    attributePresetId?: SAMLAttributePresetId;
    identityMapping?: SAMLSPConfig['identityMapping'];
    enabled: boolean;
  }
): Promise<void> {
  try {
    const preview = await getAggregatePreview(env, input.tenantId, input.previewId);
    if (!preview || preview.tenantId !== input.tenantId) {
      throw new Error('Aggregate preview not found');
    }
    if (preview.verification.trustProfileId) {
      const previewTrustStillCurrent = await isFederationLinkedProviderSourceActive(
        env,
        input.tenantId,
        {
          entityId: 'aggregate-preview-generation-check',
          aggregateImport: {
            aggregateEntityId: 'aggregate-preview-generation-check',
            federationTrustProfileId: preview.verification.trustProfileId,
            verification: preview.verification,
            importedAt: 0,
          },
        } as SAMLIdPConfig
      );
      if (!previewTrustStillCurrent) throw new Error('Aggregate preview trust context changed');
    }
    const provisioningDefaults = await resolveSamlProvisioningDefaults(env, input.tenantId);
    const coreAdapter = await resolveAuthCorePersistenceAdapterFromEnv(env, 'core', {
      tenantId: input.tenantId,
    });
    const existingProviders = await coreAdapter.query<{
      provider_type: string;
      entity_id?: string | null;
      config_json: string;
    }>(
      `SELECT provider_type, entity_id, config_json
       FROM external_identity_providers
       WHERE tenant_id = ? AND provider_type IN ('saml_idp', 'saml_sp')`,
      [input.tenantId]
    );
    const existingEntityKeys = new Set(
      existingProviders
        .map((row) => {
          if (typeof row.entity_id === 'string' && row.entity_id) {
            return `${row.provider_type}:${row.entity_id}`;
          }
          try {
            const config = JSON.parse(row.config_json) as SAMLIdPConfig | SAMLSPConfig;
            return config.entityId ? `${row.provider_type}:${config.entityId}` : null;
          } catch {
            return null;
          }
        })
        .filter((key): key is string => Boolean(key))
    );

    const extractedEntities = extractEntityDescriptorXmls(preview.metadataXml, input.entityIds);

    let successfulImports = 0;
    for (const entityId of input.entityIds) {
      try {
        const metadataXml = extractedEntities.get(entityId);
        if (!metadataXml) {
          throw new Error(`Aggregate metadata does not contain entityID: ${entityId}`);
        }
        const providerType = input.providerType ?? detectSAMLMetadataProviderType(metadataXml);
        if (providerType !== 'saml_idp' && providerType !== 'saml_sp') {
          throw new Error('Unsupported SAML metadata role');
        }
        const entityKey = `${providerType}:${entityId}`;
        if (existingEntityKeys.has(entityKey)) {
          throw new Error(`Provider already exists for entityID: ${entityId}`);
        }
        const metadataConfig = buildConfigFromMetadata(
          providerType,
          metadataXml,
          input.samlProfile,
          input.attributePresetId,
          provisioningDefaults
        );
        const configWithMapping = {
          ...metadataConfig,
          ...(input.identityMapping ? { identityMapping: input.identityMapping } : {}),
        };
        const config =
          providerType === 'saml_sp'
            ? normalizeSAMLSPConfig(configWithMapping as SAMLSPConfig, {
                requireIdentityMapping: input.enabled,
              })
            : normalizeSAMLIdPJitLinkingPolicyConfig(configWithMapping as SAMLIdPConfig, {
                requireIdentityMapping: input.enabled,
              });
        if (isResponseValidationError(config)) {
          throw new Error(`Invalid ${config.field}`);
        }
        if (input.enabled && config.identityMapping?.fieldMappingSetId) {
          const mappingError =
            providerType === 'saml_sp'
              ? await validateSAMLSPMappingConfig(env, input.tenantId, config as SAMLSPConfig)
              : await validateSAMLIdPMappingConfig(env, input.tenantId, config as SAMLIdPConfig);
          if (mappingError) throw new Error(`Invalid ${mappingError.field}`);
        }
        const metadataAnalysis = analyzeSAMLMetadata(metadataXml);
        const now = Date.now();
        const providerId = crypto.randomUUID();
        const normalizedConfig = await withProviderCertificateValidation({
          ...config,
          metadataXml,
          metadataUrl: preview.metadataUrl,
          metadataHash: metadataAnalysis.hash,
          metadataCriticalFields: metadataAnalysis.criticalFields,
          metadataRefreshStatus: buildSAMLMetadataRefreshStatus(undefined, metadataAnalysis),
          metadataRefreshPolicy: preview.metadataUrl
            ? markSAMLMetadataRefreshSuccess(undefined, preview.metadataUrl, now)
            : normalizeSAMLMetadataRefreshPolicy(undefined, undefined, now),
          metadataLastFetched: now,
          aggregateImport: {
            aggregateSourceUrl: preview.metadataUrl,
            aggregateEntityId: entityId,
            federationTrustProfileId: preview.verification.trustProfileId,
            verification: preview.verification,
            importedAt: now,
          },
        });
        await approveSAMLProviderTrust(normalizedConfig);
        const providerEnabled =
          input.enabled && normalizedConfig.certificateValidation?.allExpired !== true;
        const name = buildProviderNameFromEntity(entityId, providerType);
        await coreAdapter.execute(
          `INSERT INTO external_identity_providers
             (id, tenant_id, name, provider_type, config_json, enabled, created_at, updated_at, protocol, entity_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            providerId,
            input.tenantId,
            name,
            providerType,
            JSON.stringify(normalizedConfig),
            providerEnabled ? 1 : 0,
            now,
            now,
            providerType,
            normalizedConfig.entityId || entityId || null,
          ]
        );
        await recordAggregateBatchResult(env, input.tenantId, input.batchId, {
          entityId,
          success: true,
          providerId,
          providerType,
          name,
        });
        await recordFederationSelectedEntityImportEvent(env, {
          tenantId: input.tenantId,
          trustSourceId: preview.verification.trustProfileId,
          providerId,
          importAction: 'create_provider',
          outcome: 'success',
          reasonCodes: ['federation.selected_entity.imported'],
        });
        existingEntityKeys.add(entityKey);
        successfulImports += 1;
      } catch (error) {
        await recordAggregateBatchResult(env, input.tenantId, input.batchId, {
          entityId,
          success: false,
          error: error instanceof Error ? error.message : 'Import failed',
        });
        await recordFederationSelectedEntityImportEvent(env, {
          tenantId: input.tenantId,
          trustSourceId: preview.verification.trustProfileId,
          importAction: 'create_provider',
          outcome: 'failed',
          reasonCodes: ['federation.selected_entity.import_failed'],
        });
      }
    }

    if (successfulImports > 0) {
      await invalidateAuthenticationMethodsCacheForSAML(
        env,
        input.tenantId,
        'saml.provider.aggregate_batch_created'
      );
    }
    await completeAggregateBatch(env, input.tenantId, input.batchId);
  } catch (error) {
    await failAggregateBatch(
      env,
      input.tenantId,
      input.batchId,
      error instanceof Error ? error.message : 'Batch failed'
    );
  }
}

async function recordFederationSelectedEntityImportEvent(
  env: Env,
  input: {
    tenantId: string;
    trustSourceId?: string;
    providerId?: string;
    importAction: string;
    outcome: string;
    reasonCodes: string[];
  }
): Promise<void> {
  if (!input.trustSourceId) {
    return;
  }
  try {
    const now = Date.now();
    await emitLogIcebergRow(env, {
      tenantId: input.tenantId,
      sourceDataset: 'admin.federation_selected_entity_import_events',
      logType: 'normal',
      eventAt: now,
      expiresAt: null,
      overview: {
        action: input.importAction,
        result: input.outcome,
        resource_id: input.providerId ?? input.trustSourceId,
      },
      row: {
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        trust_source_id: input.trustSourceId,
        metadata_entity_summary_id: null,
        provider_id: input.providerId ?? null,
        import_action: input.importAction,
        outcome: input.outcome,
        reason_codes_json: stableJson(input.reasonCodes),
        created_at: now,
      },
    });
  } catch {
    // Best-effort operational evidence must not fail the provider import itself.
  }
}

async function aggregateStoreFetch(
  env: Env,
  tenantId: string,
  path: string,
  init: RequestInit
): Promise<Response> {
  if (!env.SAML_AGGREGATE_METADATA_STORE) {
    throw new Error('SAML_AGGREGATE_METADATA_STORE binding is not configured');
  }
  const resolvedTenantId = requireSAMLTenantId(tenantId, 'SAML aggregate metadata store tenant');
  const id = env.SAML_AGGREGATE_METADATA_STORE.idFromName(`tenant:${resolvedTenantId}`);
  const stub = env.SAML_AGGREGATE_METADATA_STORE.get(id);
  return await stub.fetch(`https://saml-aggregate-metadata.local${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

function buildProviderNameFromEntity(
  entityId: string,
  providerType: 'saml_idp' | 'saml_sp'
): string {
  try {
    const url = new URL(entityId);
    return `${url.hostname} ${providerType === 'saml_sp' ? 'SP' : 'IdP'}`;
  } catch {
    return `${entityId} ${providerType === 'saml_sp' ? 'SP' : 'IdP'}`;
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Parse IdP metadata XML
 */
export function parseIdPMetadata(xml: string, defaults?: SamlProvisioningDefaults): SAMLIdPConfig {
  const doc = parseXml(xml);

  // Find IDPSSODescriptor
  const entityDescriptor = findElement(doc, SAML_NAMESPACES.MD, 'EntityDescriptor');
  if (!entityDescriptor) {
    throw new Error('Invalid metadata: missing EntityDescriptor');
  }
  assertMetadataIsCurrent(entityDescriptor);

  const entityId = getAttribute(entityDescriptor, 'entityID');
  if (!entityId) {
    throw new Error('Invalid metadata: missing entityID');
  }

  const idpDescriptor = findElement(entityDescriptor, SAML_NAMESPACES.MD, 'IDPSSODescriptor');
  if (!idpDescriptor) {
    const spDescriptor = findElement(entityDescriptor, SAML_NAMESPACES.MD, 'SPSSODescriptor');
    if (spDescriptor) {
      throw new Error(
        'Metadata is for a SAML Service Provider, not an Identity Provider. Choose Service Provider or provide IdP metadata containing IDPSSODescriptor.'
      );
    }
    throw new Error('Invalid metadata: missing IDPSSODescriptor');
  }

  // Get SSO URL. SP-initiated login signs AuthnRequest with HTTP-Redirect, so the Redirect
  // endpoint is preferred when metadata publishes both bindings, unless the tenant's default
  // (federation.saml_sso_binding) asks for POST.
  const ssoServices = findElements(idpDescriptor, SAML_NAMESPACES.MD, 'SingleSignOnService');
  let postSsoUrl = '';
  let redirectSsoUrl = '';
  const allowedBindings: SAMLIdPConfig['allowedBindings'] = [];

  for (const sso of ssoServices) {
    const binding = getAttribute(sso, 'Binding');
    const location = getAttribute(sso, 'Location');

    if (binding === BINDING_URIS.HTTP_POST) {
      postSsoUrl = postSsoUrl || location || '';
      allowedBindings.push('post');
    } else if (binding === BINDING_URIS.HTTP_REDIRECT) {
      redirectSsoUrl = redirectSsoUrl || location || '';
      allowedBindings.push('redirect');
    }
  }

  const preferPostSso = defaults?.ssoBinding === 'post' && postSsoUrl !== '';
  const ssoUrl = preferPostSso ? postSsoUrl : redirectSsoUrl || postSsoUrl;
  if (!ssoUrl) {
    throw new Error('Invalid metadata: no supported SSO binding found');
  }
  if (preferPostSso && allowedBindings.includes('redirect')) {
    // Sign-in is sent by POST; leaving Redirect in would send it to the POST endpoint.
    allowedBindings.splice(0, allowedBindings.length, 'post');
  }

  // Get SLO URL (optional). Redirect is preferred unless the tenant's default
  // (federation.saml_slo_binding) asks for POST.
  const sloServices = findElements(idpDescriptor, SAML_NAMESPACES.MD, 'SingleLogoutService');
  let redirectSloUrl: string | undefined;
  let postSloUrl: string | undefined;

  for (const slo of sloServices) {
    const binding = getAttribute(slo, 'Binding');
    if (binding === BINDING_URIS.HTTP_REDIRECT) {
      redirectSloUrl = redirectSloUrl || getAttribute(slo, 'Location') || undefined;
    }
    if (binding === BINDING_URIS.HTTP_POST) {
      postSloUrl = postSloUrl || getAttribute(slo, 'Location') || undefined;
    }
  }
  const sloUrl =
    defaults?.sloBinding === 'post'
      ? (postSloUrl ?? redirectSloUrl)
      : (redirectSloUrl ?? postSloUrl);

  // Get certificate
  const keyDescriptors = findElements(idpDescriptor, SAML_NAMESPACES.MD, 'KeyDescriptor');
  const certificates: string[] = [];

  for (const kd of keyDescriptors) {
    const use = getAttribute(kd, 'use');
    if (use === 'signing' || !use) {
      const x509Cert = findElement(kd, SAML_NAMESPACES.DS, 'X509Certificate');
      if (x509Cert) {
        const certText = getTextContent(x509Cert)?.replace(/\s+/g, '') || '';
        certificates.push(`-----BEGIN CERTIFICATE-----\n${certText}\n-----END CERTIFICATE-----`);
      }
    }
  }

  const deduplicatedCertificates = [...new Set(certificates)];
  const certificate = deduplicatedCertificates[0] || '';

  if (!certificate) {
    throw new Error('Invalid metadata: no signing certificate found');
  }

  // Get NameID formats
  const nameIdFormats = findElements(idpDescriptor, SAML_NAMESPACES.MD, 'NameIDFormat');
  const fallbackNameIdFormat = defaults?.nameIdFormat ?? NAMEID_FORMATS.EMAIL;
  const nameIdFormat =
    nameIdFormats.length > 0
      ? (getTextContent(nameIdFormats[0]) as SAMLIdPConfig['nameIdFormat']) || fallbackNameIdFormat
      : fallbackNameIdFormat;

  return {
    entityId,
    logoUrl: getLogoUrl(entityDescriptor),
    ssoUrl,
    sloUrl,
    certificate,
    certificates: deduplicatedCertificates,
    nameIdFormat,
    attributeMapping: {},
    allowedBindings,
  };
}

/**
 * Parse SP metadata XML
 */
export function parseSPMetadata(
  xml: string,
  profile?: SAMLSPProfile,
  defaults?: SamlProvisioningDefaults
): SAMLSPConfig {
  const doc = parseXml(xml);

  // Find SPSSODescriptor
  const entityDescriptor = findElement(doc, SAML_NAMESPACES.MD, 'EntityDescriptor');
  if (!entityDescriptor) {
    throw new Error('Invalid metadata: missing EntityDescriptor');
  }
  assertMetadataIsCurrent(entityDescriptor);

  const entityId = getAttribute(entityDescriptor, 'entityID');
  if (!entityId) {
    throw new Error('Invalid metadata: missing entityID');
  }

  const spDescriptor = findElement(entityDescriptor, SAML_NAMESPACES.MD, 'SPSSODescriptor');
  if (!spDescriptor) {
    const idpDescriptor = findElement(entityDescriptor, SAML_NAMESPACES.MD, 'IDPSSODescriptor');
    if (idpDescriptor) {
      throw new Error(
        'Metadata is for a SAML Identity Provider, not a Service Provider. Choose Identity Provider or provide SP metadata containing SPSSODescriptor.'
      );
    }
    throw new Error('Invalid metadata: missing SPSSODescriptor');
  }

  // Get ACS URL (prefer HTTP-POST)
  const acsServices = findElements(spDescriptor, SAML_NAMESPACES.MD, 'AssertionConsumerService');
  let acsUrl = '';
  const allowedBindings = new Set<SAMLSPConfig['allowedBindings'][number]>();
  const acsUrls: string[] = [];
  const indexedAcsServices: NonNullable<SAMLSPConfig['acsServices']> = [];

  for (const acs of acsServices) {
    const binding = getAttribute(acs, 'Binding');
    const location = getAttribute(acs, 'Location');
    const isDefault = getAttribute(acs, 'isDefault');
    const index = parseOptionalNonNegativeInteger(getAttribute(acs, 'index'));

    if (binding === BINDING_URIS.HTTP_POST) {
      if (location) {
        acsUrls.push(location);
        if (index !== null) {
          indexedAcsServices.push({
            index,
            binding: 'post',
            location,
            isDefault: isDefault === 'true',
          });
        }
      }
      if (!acsUrl || isDefault === 'true' || !allowedBindings.has('post')) {
        acsUrl = location || '';
      }
      allowedBindings.add('post');
    } else if (binding === BINDING_URIS.HTTP_REDIRECT) {
      if (location) {
        acsUrls.push(location);
        if (index !== null) {
          indexedAcsServices.push({
            index,
            binding: 'redirect',
            location,
            isDefault: isDefault === 'true',
          });
        }
      }
      if (!acsUrl) {
        acsUrl = location || '';
      }
      allowedBindings.add('redirect');
    }
  }

  if (!acsUrl) {
    throw new Error('Invalid metadata: no supported ACS binding found');
  }

  // Get SLO URL (optional)
  const sloServices = findElements(spDescriptor, SAML_NAMESPACES.MD, 'SingleLogoutService');
  const selectedSloService = selectSPMetadataSLOService(sloServices, profile, defaults?.sloBinding);

  // Get signing/encryption certificates (optional for SP)
  const certificates: string[] = [];
  const encryptionCertificates: string[] = [];
  const keyDescriptors = findElements(spDescriptor, SAML_NAMESPACES.MD, 'KeyDescriptor');

  for (const kd of keyDescriptors) {
    const use = getAttribute(kd, 'use');
    const x509Cert = findElement(kd, SAML_NAMESPACES.DS, 'X509Certificate');
    if (!x509Cert) {
      continue;
    }

    const certText = getTextContent(x509Cert)?.replace(/\s+/g, '') || '';
    if (!certText) {
      continue;
    }

    const certificate = `-----BEGIN CERTIFICATE-----\n${certText}\n-----END CERTIFICATE-----`;
    if (use === 'signing' || !use) {
      certificates.push(certificate);
    }
    if (use === 'encryption' || !use) {
      encryptionCertificates.push(certificate);
    }
  }
  const deduplicatedCertificates = Array.from(new Set(certificates));
  const deduplicatedEncryptionCertificates = Array.from(new Set(encryptionCertificates));

  // Get NameID formats
  const metadataNameIdFormats = parseMetadataNameIDFormats(spDescriptor);
  const nameIdFormat = metadataNameIdFormats[0] ?? defaults?.nameIdFormat ?? NAMEID_FORMATS.EMAIL;
  const metadataRequestedAttributes = parseSPMetadataRequestedAttributes(spDescriptor);
  const metadataAttributeReleasePolicySuggestion = buildAttributeReleasePolicySuggestion(
    metadataRequestedAttributes
  );

  // Check if assertions should be signed
  const authnRequestsSigned = getAttribute(spDescriptor, 'AuthnRequestsSigned') === 'true';
  const wantAssertionsSigned = getAttribute(spDescriptor, 'WantAssertionsSigned') === 'true';

  return {
    entityId,
    acsUrl,
    acsUrls: Array.from(new Set(acsUrls)),
    acsServices: deduplicateAcsServices(indexedAcsServices),
    sloUrl: selectedSloService?.location,
    sloResponseUrl: selectedSloService?.responseLocation,
    sloBinding: selectedSloService?.binding,
    certificate: deduplicatedCertificates[0],
    certificates: deduplicatedCertificates.length > 0 ? deduplicatedCertificates : undefined,
    encryptionCertificate: deduplicatedEncryptionCertificates[0],
    encryptionCertificates:
      deduplicatedEncryptionCertificates.length > 0
        ? deduplicatedEncryptionCertificates
        : undefined,
    authnRequestSignaturePolicy: authnRequestsSigned ? 'required' : 'optional',
    nameIdFormat,
    metadataNameIdFormats: metadataNameIdFormats.length > 0 ? metadataNameIdFormats : undefined,
    attributeMapping: {},
    metadataRequestedAttributes:
      metadataRequestedAttributes.length > 0 ? metadataRequestedAttributes : undefined,
    metadataAttributeReleasePolicySuggestion,
    signAssertions: wantAssertionsSigned,
    signResponses: true,
    allowedBindings: Array.from(allowedBindings),
  };
}

function parseMetadataNameIDFormats(descriptor: Element): NameIDFormat[] {
  return Array.from(
    new Set(
      findElements(descriptor, SAML_NAMESPACES.MD, 'NameIDFormat')
        .map((element) => getTextContent(element)?.trim())
        .filter((value): value is NameIDFormat => Boolean(value))
    )
  );
}

function parseSPMetadataRequestedAttributes(
  spDescriptor: Element
): SAMLMetadataRequestedAttribute[] {
  const services = findElements(spDescriptor, SAML_NAMESPACES.MD, 'AttributeConsumingService');
  const requestedAttributes: SAMLMetadataRequestedAttribute[] = [];

  for (const service of services) {
    const serviceIndex = parseOptionalNonNegativeInteger(getAttribute(service, 'index'));
    const serviceName = findElement(service, SAML_NAMESPACES.MD, 'ServiceName');
    const requested = findElements(service, SAML_NAMESPACES.MD, 'RequestedAttribute');

    for (const attribute of requested) {
      const name = getAttribute(attribute, 'Name');
      if (!name) {
        continue;
      }

      requestedAttributes.push({
        name,
        nameFormat: getOptionalAttribute(attribute, 'NameFormat'),
        friendlyName: getOptionalAttribute(attribute, 'FriendlyName'),
        isRequired: getAttribute(attribute, 'isRequired') === 'true',
        attributeConsumingServiceIndex: serviceIndex ?? undefined,
        attributeConsumingServiceName: serviceName
          ? getTextContent(serviceName) || undefined
          : undefined,
      });
    }
  }

  return requestedAttributes;
}

function buildAttributeReleasePolicySuggestion(
  requestedAttributes: SAMLMetadataRequestedAttribute[]
): SAMLSPConfig['metadataAttributeReleasePolicySuggestion'] {
  if (requestedAttributes.length === 0) {
    return undefined;
  }

  const knownRules = buildKnownAttributeReleaseRuleIndex();
  const rules = new Map<string, SAMLAttributeReleaseRule>();

  for (const requestedAttribute of requestedAttributes) {
    const key = buildRequestedAttributeKey(requestedAttribute);
    const existing = rules.get(key);
    const rule = existing ?? buildSuggestedAttributeReleaseRule(requestedAttribute, knownRules);
    rule.required = Boolean(rule.required || requestedAttribute.isRequired);
    rules.set(key, rule);
  }

  return { attributes: Array.from(rules.values()) };
}

function buildKnownAttributeReleaseRuleIndex(): Map<string, SAMLAttributeReleaseRule> {
  const rules = new Map<string, SAMLAttributeReleaseRule>();

  for (const preset of SAML_BUILTIN_ATTRIBUTE_PRESETS) {
    for (const rule of preset.buildRules()) {
      rules.set(normalizeAttributeLookupKey(rule.name), { ...rule });
      if (rule.friendlyName) {
        rules.set(normalizeAttributeLookupKey(rule.friendlyName), { ...rule });
      }
    }
  }

  return rules;
}

function buildSuggestedAttributeReleaseRule(
  requestedAttribute: SAMLMetadataRequestedAttribute,
  knownRules: Map<string, SAMLAttributeReleaseRule>
): SAMLAttributeReleaseRule {
  const knownRule =
    knownRules.get(normalizeAttributeLookupKey(requestedAttribute.name)) ??
    (requestedAttribute.friendlyName
      ? knownRules.get(normalizeAttributeLookupKey(requestedAttribute.friendlyName))
      : undefined);

  if (knownRule) {
    return {
      ...knownRule,
      name: requestedAttribute.name,
      nameFormat: requestedAttribute.nameFormat ?? knownRule.nameFormat,
      friendlyName: requestedAttribute.friendlyName ?? knownRule.friendlyName,
      required: requestedAttribute.isRequired,
    };
  }

  return {
    name: requestedAttribute.name,
    nameFormat: requestedAttribute.nameFormat,
    friendlyName: requestedAttribute.friendlyName,
    source: 'custom_claim',
    claim: buildClaimNameFromRequestedAttribute(requestedAttribute),
    required: requestedAttribute.isRequired,
  };
}

function buildRequestedAttributeKey(attribute: SAMLMetadataRequestedAttribute): string {
  return `${attribute.nameFormat ?? ''}\u0000${attribute.name}`;
}

function normalizeAttributeLookupKey(value: string): string {
  return value.trim().toLowerCase();
}

function buildClaimNameFromRequestedAttribute(attribute: SAMLMetadataRequestedAttribute): string {
  const nameSegments = attribute.name.split(':');
  const raw = attribute.friendlyName || nameSegments[nameSegments.length - 1] || attribute.name;
  return raw.replace(/[^a-zA-Z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'samlAttribute';
}

function getOptionalAttribute(element: Element, name: string): string | undefined {
  return getAttribute(element, name) || undefined;
}

function parseOptionalNonNegativeInteger(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function deduplicateAcsServices(
  services: NonNullable<SAMLSPConfig['acsServices']>
): NonNullable<SAMLSPConfig['acsServices']> {
  const byIndex = new Map<number, NonNullable<SAMLSPConfig['acsServices']>[number]>();
  for (const service of services) {
    if (!byIndex.has(service.index) || service.isDefault) {
      byIndex.set(service.index, service);
    }
  }

  return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
}

function selectSPMetadataSLOService(
  sloServices: Element[],
  profile: SAMLSPProfile | undefined,
  tenantSloBinding: 'post' | 'redirect' | undefined
):
  | {
      binding: Extract<SAMLSPConfig['allowedBindings'][number], 'post' | 'redirect'>;
      location: string;
      responseLocation?: string;
    }
  | undefined {
  const supportedServices = sloServices
    .map((service) => ({
      binding: getAttribute(service, 'Binding'),
      location: getAttribute(service, 'Location') || undefined,
      responseLocation: getAttribute(service, 'ResponseLocation') || undefined,
    }))
    .filter(
      (
        service
      ): service is {
        binding: typeof BINDING_URIS.HTTP_POST | typeof BINDING_URIS.HTTP_REDIRECT;
        location: string;
        responseLocation: string | undefined;
      } =>
        Boolean(service.location) &&
        (service.binding === BINDING_URIS.HTTP_POST ||
          service.binding === BINDING_URIS.HTTP_REDIRECT)
    )
    .map((service) => ({
      binding:
        service.binding === BINDING_URIS.HTTP_POST ? ('post' as const) : ('redirect' as const),
      location: service.location,
      responseLocation: service.responseLocation,
      metadataBinding: service.binding,
    }));

  // The profile's own preference first (legacy: POST), then the tenant's default, then Redirect.
  const preferredBindingKind =
    (profile ? SAML_SP_PROFILE_DEFAULTS[profile]?.sloBinding : undefined) ??
    tenantSloBinding ??
    'redirect';
  const preferredBinding =
    preferredBindingKind === 'post' ? BINDING_URIS.HTTP_POST : BINDING_URIS.HTTP_REDIRECT;
  const fallbackBinding =
    preferredBinding === BINDING_URIS.HTTP_POST
      ? BINDING_URIS.HTTP_REDIRECT
      : BINDING_URIS.HTTP_POST;

  return (
    supportedServices.find((service) => service.metadataBinding === preferredBinding) ??
    supportedServices.find((service) => service.metadataBinding === fallbackBinding)
  );
}

function assertMetadataIsCurrent(entityDescriptor: Element, now = Date.now()): void {
  const validUntil = getAttribute(entityDescriptor, 'validUntil');
  if (!validUntil) {
    return;
  }

  const expiresAt = Date.parse(validUntil);
  if (!Number.isFinite(expiresAt)) {
    throw new SAMLMetadataValidationError('Invalid metadata: invalid validUntil');
  }

  if (expiresAt <= now) {
    throw new SAMLMetadataValidationError('Invalid metadata: expired validUntil');
  }
}

// ============================================================================
// Public Helper Functions (used by other modules)
// ============================================================================

async function resolveSAMLProvidersCoreAdapter(env: Env, tenantId: string) {
  return resolveAuthCorePersistenceAdapterFromEnv(env, 'saml-providers', { tenantId });
}

/**
 * Get SP configuration by Entity ID
 */
export async function getSPConfig(
  env: Env,
  tenantId: string,
  entityId: string
): Promise<SAMLSPConfig | null> {
  if (
    env.SAML_RUNTIME_PORTS &&
    !env.SAML_RUNTIME_PORTS.serviceProviders.isAllowed({ tenantId, entityId })
  ) {
    return null;
  }
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const result = await coreAdapter.query<{ config_json: string; enabled: number; name?: string }>(
    `SELECT config_json, enabled, name FROM external_identity_providers
     WHERE tenant_id = ? AND provider_type = 'saml_sp'`,
    [tenantId]
  );

  const matches = result.flatMap((row) => {
    const config = JSON.parse(row.config_json) as SAMLSPConfig;
    return !isUnapprovedSAMLProvider(config) &&
      config.entityId &&
      entityId &&
      config.entityId === entityId
      ? [{ row, config }]
      : [];
  });
  if (matches.length > 1) {
    createLogger().module('SAML').warn('Ambiguous explicit SAML provider resolution denied', {
      tenantId,
      entityId,
      role: 'saml_sp',
      candidateCount: matches.length,
    });
    return null;
  }
  const match = matches[0];
  if (match) {
    if (Number(match.row.enabled) !== 1 || !isPersistedSAMLProviderTrustUsable(match.config)) {
      // An explicit provider is authoritative for its entityID. Do not silently replace an
      // disabled, expired, or metadata-suspended relationship with an aggregate candidate.
      return null;
    }
    if (!(await isFederationLinkedProviderSourceActive(env, tenantId, match.config))) return null;
    // Also protect configurations persisted before signing flags were normalized on write.
    const config = applySafeSAMLSPSigningDefaults(match.config);
    // The provider's name (what the consent screen calls it), never a stored config field.
    delete config.displayName;
    return typeof match.row.name === 'string' && match.row.name
      ? { ...config, displayName: match.row.name }
      : config;
  }

  // The AWS DR slice accepts only imported, explicitly configured SPs. Aggregate
  // federation resolution depends on a separate control-plane snapshot and policy.
  return env.SAML_RUNTIME_PORTS
    ? null
    : resolveFederationRuntimeConfig(env, tenantId, entityId, 'saml_sp');
}

/**
 * Get IdP configuration by provider ID
 */
export async function getIdPConfig(
  env: Env,
  tenantId: string,
  providerId: string
): Promise<SAMLIdPConfig | null> {
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const result = await coreAdapter.queryOne<{ config_json: string }>(
    `SELECT config_json FROM external_identity_providers
     WHERE id = ? AND tenant_id = ? AND provider_type = 'saml_idp' AND enabled = 1`,
    [providerId, tenantId]
  );

  if (!result) {
    return null;
  }

  const config = JSON.parse(result.config_json) as SAMLIdPConfig;
  if (!isPersistedSAMLProviderTrustUsable(config)) return null;
  return (await isFederationLinkedProviderSourceActive(env, tenantId, config)) ? config : null;
}

/**
 * Get IdP configuration by Entity ID
 */
export async function getIdPConfigByEntityId(
  env: Env,
  tenantId: string,
  entityId: string
): Promise<SAMLIdPConfig | null> {
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const result = await coreAdapter.query<{ config_json: string; enabled: number }>(
    `SELECT config_json, enabled FROM external_identity_providers
     WHERE tenant_id = ? AND provider_type = 'saml_idp'`,
    [tenantId]
  );

  const matches = result.flatMap((row) => {
    const config = JSON.parse(row.config_json) as SAMLIdPConfig;
    return !isUnapprovedSAMLProvider(config) &&
      config.entityId &&
      entityId &&
      config.entityId === entityId
      ? [{ row, config }]
      : [];
  });
  if (matches.length > 1) {
    createLogger().module('SAML').warn('Ambiguous explicit SAML provider resolution denied', {
      tenantId,
      entityId,
      role: 'saml_idp',
      candidateCount: matches.length,
    });
    return null;
  }
  const match = matches[0];
  if (match) {
    if (match.row.enabled !== 1 || !isPersistedSAMLProviderTrustUsable(match.config)) return null;
    return (await isFederationLinkedProviderSourceActive(env, tenantId, match.config))
      ? match.config
      : null;
  }

  return resolveFederationRuntimeConfig(env, tenantId, entityId, 'saml_idp');
}

/** A federation source the login screen may offer as "sign in through this federation". */
export interface FederationLoginSource {
  id: string;
  displayName: string;
  idpSelection: SAMLFederationIdPSelection;
  policy: SAMLFederationRuntimeResolutionPolicy;
}

/**
 * The source, when it can serve IdPs to this tenant's users right now: active, with a verified
 * active document, in automatic mode for the IdP role with its mapping set, and not expired.
 * Null for anything else (and for any read failure: nothing is offered rather than a guess).
 */
export async function getFederationSourceForLogin(
  env: Env,
  tenantId: string,
  sourceId: string
): Promise<FederationLoginSource | null> {
  try {
    const admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-login');
    const row = await admin.queryOne<{
      display_name: string;
      protocol_payload_json: string | null;
      active_metadata_document_id: string | null;
      metadata_documents_json: string | null;
    }>(
      `SELECT s.display_name, s.protocol_payload_json,
              s.active_metadata_document_id, s.metadata_documents_json
         FROM federation_trust_sources s
        WHERE s.tenant_id = ? AND s.id = ? AND s.lifecycle_state = 'active'
          AND s.active_metadata_document_id IS NOT NULL`,
      [tenantId, sourceId]
    );
    if (
      !row ||
      !findValidActiveFederationRuntimeDocument(row) ||
      !isFederationSourceServable(row.protocol_payload_json, 'saml_idp')
    ) {
      return null;
    }
    const policy = parseFederationRuntimeResolutionPolicy(row.protocol_payload_json);
    if (!policy) return null;
    return {
      id: sourceId,
      displayName: row.display_name,
      idpSelection: parseFederationIdPSelection(row.protocol_payload_json),
      policy,
    };
  } catch {
    return null;
  }
}

/** Whether any active source of the tenant sends users to an external Discovery Service. */
export async function hasExternalDiscoverySource(env: Env, tenantId: string): Promise<boolean> {
  try {
    const admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-login');
    const rows = await admin.query<{
      protocol_payload_json: string | null;
      active_metadata_document_id: string | null;
      metadata_documents_json: string | null;
    }>(
      `SELECT s.protocol_payload_json, s.active_metadata_document_id, s.metadata_documents_json
         FROM federation_trust_sources s
        WHERE s.tenant_id = ? AND s.lifecycle_state = 'active'
          AND s.active_metadata_document_id IS NOT NULL
        LIMIT 50`,
      [tenantId]
    );
    return rows.some(
      (row) =>
        findValidActiveFederationRuntimeDocument(row) !== null &&
        isFederationSourceServable(row.protocol_payload_json, 'saml_idp') &&
        parseFederationIdPSelection(row.protocol_payload_json).mode === 'external_ds'
    );
  } catch {
    return false;
  }
}

export type FederationLoginResolution =
  | { kind: 'explicit'; providerId: string }
  | { kind: 'federation'; config: SAMLIdPConfig };

/**
 * The IdP a user picked from one source's inventory. An approved explicit provider with the same
 * entityID always wins (the start is then the ordinary one, by provider id); otherwise the
 * entity must be in this source's current verified snapshot and allowed by its policy (the
 * exception list included). Null for anything else, including an ambiguous explicit match.
 */
export async function resolveFederationIdPForLogin(
  env: Env,
  tenantId: string,
  sourceId: string,
  entityId: string
): Promise<FederationLoginResolution | null> {
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const explicitRows = await coreAdapter.query<{ id: string; config_json: string }>(
    `SELECT id, config_json FROM external_identity_providers
      WHERE tenant_id = ? AND provider_type = 'saml_idp'`,
    [tenantId]
  );
  const explicit = explicitRows.filter((row) => {
    const config = JSON.parse(row.config_json) as SAMLIdPConfig;
    return !isUnapprovedSAMLProvider(config) && config.entityId === entityId;
  });
  if (explicit.length > 1) return null;
  if (explicit.length === 1) return { kind: 'explicit', providerId: explicit[0].id };

  let admin;
  try {
    admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-login');
  } catch {
    return null;
  }
  const rows = await loadFederationRuntimeEntityRows(
    admin,
    tenantId,
    entityId,
    'saml_idp',
    sourceId
  );
  const row = rows[0];
  if (!row) return null;
  const policy = parseFederationRuntimeResolutionPolicy(row.protocol_payload_json);
  if (
    !policy ||
    policy.mode !== 'automatic' ||
    !policy.roles.includes('saml_idp') ||
    !policy.idpFieldMappingSetId ||
    isFederationRuntimeRowExpired(row)
  ) {
    return null;
  }
  const categories = [...new Set(parseStringArrayJson(row.entity_categories_json))];
  const evaluation = evaluateFederationRuntimePolicy(
    policy,
    categories,
    row.registration_authority,
    entityId
  );
  if (!evaluation.allowed) return null;
  try {
    const config = await buildFederationRuntimeConfig(
      { row, policy, attributePresetId: evaluation.attributePresetId },
      entityId,
      'saml_idp'
    );
    if (!config) return null;
    // The ACS resolves the IdP by entityID across all sources (highest priority wins, a tie is
    // refused) and checks the answer against the source the user chose. When another source
    // would be the one resolved, the sign-in could not complete: refuse it here, at the start.
    const effective = await getIdPConfigByEntityId(env, tenantId, entityId);
    if (effective?.aggregateImport?.federationTrustProfileId !== sourceId) return null;
    return { kind: 'federation', config: config as SAMLIdPConfig };
  } catch {
    return null;
  }
}

export interface FederationIdPSearchItem {
  entityId: string;
  displayName: string;
  logoUrl: string | null;
}

/**
 * What the login screen's institution picker shows: IdPs of the source's active document that its
 * policy lets take part, by name. Only public facts (name, entityID, an https logo) leave here.
 */
/** Rows read per step, and the most one search reads, while looking for allowed IdPs. */
const FEDERATION_SEARCH_BATCH = 150;
const FEDERATION_SEARCH_MAX_SCANNED = 1500;

export async function searchFederationIdPs(
  env: Env,
  tenantId: string,
  source: FederationLoginSource,
  query: { q?: string; limit: number }
): Promise<{ items: FederationIdPSearchItem[]; truncated: boolean } | null> {
  try {
    const admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-login');
    const q = (query.q ?? '').trim().slice(0, 128);
    const like = `%${q.replace(/[\\%_]/gu, (match) => `\\${match}`)}%`;
    const items: FederationIdPSearchItem[] = [];
    let truncated = false;
    // The policy (exceptions, registration authorities, categories) is applied after the read, so
    // a page of rows may hold few allowed IdPs: keep reading, in name order, until one more than
    // the limit is found (that is how a longer list is told from a complete one), the inventory
    // ends, or the bound on the work is reached (then the list is marked as cut).
    for (
      let offset = 0;
      offset < FEDERATION_SEARCH_MAX_SCANNED;
      offset += FEDERATION_SEARCH_BATCH
    ) {
      const rows = await admin.query<{
        entity_id: string;
        display_name: string | null;
        summary_json: string | null;
        active_metadata_document_id: string | null;
        metadata_documents_json: string | null;
      }>(
        `SELECT e.entity_id, e.display_name, e.summary_json,
                s.active_metadata_document_id, s.metadata_documents_json
           FROM federation_saml_runtime_entities e
           JOIN federation_trust_sources s
             ON s.tenant_id = e.tenant_id
            AND s.id = e.trust_source_id
            AND s.active_metadata_document_id = e.metadata_document_id
          WHERE e.tenant_id = ?
            AND e.record_kind = 'entity_summary'
            AND s.id = ?
            AND s.lifecycle_state = 'active'
            AND e.entity_role IN ('saml_idp', 'ambiguous')
            ${q ? `AND (e.display_name LIKE ? ESCAPE '\\' OR e.entity_id LIKE ? ESCAPE '\\')` : ''}
          ORDER BY COALESCE(e.display_name, e.entity_id) ASC, e.entity_id ASC
          LIMIT ? OFFSET ?`,
        q
          ? [tenantId, source.id, like, like, FEDERATION_SEARCH_BATCH, offset]
          : [tenantId, source.id, FEDERATION_SEARCH_BATCH, offset]
      );
      if (rows.length > 0 && !findValidActiveFederationRuntimeDocument(rows[0])) {
        return { items: [], truncated: false };
      }
      for (const row of rows) {
        let summary: Record<string, unknown> = {};
        try {
          summary = row.summary_json
            ? (JSON.parse(row.summary_json) as Record<string, unknown>)
            : {};
        } catch {
          summary = {};
        }
        const categories = Array.isArray(summary.entityCategories)
          ? summary.entityCategories.filter((item): item is string => typeof item === 'string')
          : [];
        const registrationAuthority =
          typeof summary.registrationAuthority === 'string' ? summary.registrationAuthority : null;
        if (
          !evaluateFederationRuntimePolicy(
            source.policy,
            categories,
            registrationAuthority,
            row.entity_id
          ).allowed
        ) {
          continue;
        }
        if (items.length >= query.limit) {
          return { items, truncated: true };
        }
        items.push({
          entityId: row.entity_id,
          displayName: row.display_name ?? row.entity_id,
          logoUrl:
            typeof summary.logoUrl === 'string' && /^https:\/\//iu.test(summary.logoUrl)
              ? summary.logoUrl
              : null,
        });
      }
      if (rows.length < FEDERATION_SEARCH_BATCH) return { items, truncated };
      truncated = offset + FEDERATION_SEARCH_BATCH >= FEDERATION_SEARCH_MAX_SCANNED;
    }
    return { items, truncated };
  } catch {
    return null;
  }
}

/**
 * The keys a SAML IdP's saved sign-in/sign-up switches
 * (`authentication-methods.external_provider_usage`) are filed under: its provider id and the id
 * the login screen uses (`saml:<id>`). Null for an IdP that has no provider record of its own
 * (one resolved from federation metadata), which has no switches saved.
 */
export async function getIdPUsageKeyByEntityId(
  env: Env,
  tenantId: string,
  entityId: string
): Promise<{ providerId: string; ids: string[] } | null> {
  if (!entityId) return null;
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const rows = await coreAdapter.query<{ id: string; config_json: string }>(
    `SELECT id, config_json FROM external_identity_providers
     WHERE tenant_id = ? AND provider_type = 'saml_idp'`,
    [tenantId]
  );
  const matches = rows.filter((row) => {
    const config = JSON.parse(row.config_json) as SAMLIdPConfig;
    return !isUnapprovedSAMLProvider(config) && config.entityId === entityId;
  });
  // An ambiguous entity id is refused where the IdP is resolved; no key is guessed here.
  const match = matches.length === 1 ? matches[0] : undefined;
  return match ? { providerId: match.id, ids: [`saml:${match.id}`, match.id] } : null;
}

interface FederationRuntimeEntityRow {
  trust_source_id: string;
  trust_context_snapshot_hash: string;
  metadata_document_id: string;
  source_url: string | null;
  protocol_payload_json: string | null;
  source_display_name: string | null;
  metadata_xml: string;
  entity_categories_json: string | null;
  entity_category_support_json: string | null;
  registration_authority: string | null;
  valid_until: string | null;
  validated_at: number | null;
}

interface FederationRuntimeCandidate {
  row: FederationRuntimeEntityRow;
  policy: SAMLFederationRuntimeResolutionPolicy;
  attributePresetId?: SAMLAttributePresetId;
}

/**
 * The verified runtime rows for one entityID and role: only rows of an active source, from its
 * active and valid aggregate snapshot, under the source's current trust context. `sourceId`
 * narrows the lookup to one source (login start and materialisation); without it the rows of all
 * sources come back ordered by the sources' priority, with a bound the caller checks.
 */
interface RawFederationRuntimeEntityJoinRow {
  trust_source_id: string;
  trust_context_snapshot_hash: string | null;
  metadata_document_id: string;
  protocol_payload_json: string | null;
  source_display_name: string | null;
  active_metadata_document_id: string | null;
  metadata_documents_json: string | null;
  active_snapshot_hash: string | null;
  snapshots_json: string | null;
  metadata_xml: string | null;
  entity_categories_json: string | null;
  entity_category_support_json: string | null;
  registration_authority: string | null;
  valid_until: string | null;
}

function parseFederationSourcePriority(protocolPayloadJson: string | null): number {
  if (!protocolPayloadJson) return 0;
  try {
    const parsed: unknown = JSON.parse(protocolPayloadJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    const runtimeResolution = (parsed as Record<string, unknown>).runtimeResolution;
    if (
      !runtimeResolution ||
      typeof runtimeResolution !== 'object' ||
      Array.isArray(runtimeResolution)
    ) {
      return 0;
    }
    const priority = (runtimeResolution as Record<string, unknown>).priority;
    return typeof priority === 'number' && Number.isFinite(priority) ? Math.trunc(priority) : 0;
  } catch {
    return 0;
  }
}

export async function loadFederationRuntimeEntityRows(
  admin: DatabaseAdapter,
  tenantId: string,
  entityId: string,
  role: 'saml_idp' | 'saml_sp',
  sourceId?: string
): Promise<FederationRuntimeEntityRow[]> {
  const joined = await admin.query<RawFederationRuntimeEntityJoinRow>(
    `SELECT r.trust_source_id, r.trust_context_snapshot_hash, r.metadata_document_id,
            s.protocol_payload_json, s.display_name AS source_display_name,
            s.active_metadata_document_id, s.metadata_documents_json,
            s.active_snapshot_hash, s.snapshots_json,
            r.metadata_xml, r.entity_categories_json, r.entity_category_support_json,
            r.registration_authority, r.valid_until
       FROM federation_saml_runtime_entities r
       JOIN federation_trust_sources s
         ON s.tenant_id = r.tenant_id AND s.id = r.trust_source_id
      WHERE r.tenant_id = ?
        AND r.record_kind = 'runtime_entity'
        AND r.entity_id = ?
        AND r.entity_role IN (?, 'ambiguous')
        ${sourceId ? 'AND r.trust_source_id = ?' : ''}
        AND s.lifecycle_state = 'active'
        AND r.metadata_document_id = s.active_metadata_document_id
      ORDER BY s.id ASC
      LIMIT 101`,
    sourceId ? [tenantId, entityId, role, sourceId] : [tenantId, entityId, role]
  );

  return joined
    .flatMap<FederationRuntimeEntityRow>((row) => {
      if (!row.metadata_xml || !row.trust_context_snapshot_hash) return [];
      const doc = findValidActiveFederationRuntimeDocument(row);
      if (!doc || doc.id !== row.metadata_document_id) return [];
      const activeSnapshotHash = resolveActiveFederationSnapshotHash(row);
      if (!activeSnapshotHash || row.trust_context_snapshot_hash !== activeSnapshotHash) {
        return [];
      }
      return [
        {
          trust_source_id: row.trust_source_id,
          trust_context_snapshot_hash: row.trust_context_snapshot_hash,
          metadata_document_id: row.metadata_document_id,
          source_url: doc.source_url,
          protocol_payload_json: row.protocol_payload_json,
          source_display_name: row.source_display_name,
          metadata_xml: row.metadata_xml,
          entity_categories_json: row.entity_categories_json,
          entity_category_support_json: row.entity_category_support_json,
          registration_authority: row.registration_authority,
          valid_until: row.valid_until,
          validated_at: doc.validated_at,
        },
      ];
    })
    .sort(
      (left, right) =>
        parseFederationSourcePriority(right.protocol_payload_json) -
          parseFederationSourcePriority(left.protocol_payload_json) ||
        left.trust_source_id.localeCompare(right.trust_source_id)
    );
}

async function resolveFederationRuntimeConfig(
  env: Env,
  tenantId: string,
  entityId: string,
  role: 'saml_sp'
): Promise<SAMLSPConfig | null>;
async function resolveFederationRuntimeConfig(
  env: Env,
  tenantId: string,
  entityId: string,
  role: 'saml_idp'
): Promise<SAMLIdPConfig | null>;
async function resolveFederationRuntimeConfig(
  env: Env,
  tenantId: string,
  entityId: string,
  role: 'saml_idp' | 'saml_sp'
): Promise<SAMLIdPConfig | SAMLSPConfig | null> {
  let admin;
  try {
    admin = requireDedicatedAdminDatabaseAdapter(env, 'saml-federation-runtime-resolution');
  } catch {
    return null;
  }
  let rows: FederationRuntimeEntityRow[];
  try {
    rows = await loadFederationRuntimeEntityRows(admin, tenantId, entityId, role);
  } catch (error) {
    createLogger()
      .module('SAML')
      .warn(
        'Federation runtime directory lookup failed closed',
        { tenantId, entityId, role },
        error as Error
      );
    return null;
  }
  if (rows.length > 100) {
    createLogger().module('SAML').warn('Federation runtime entity candidate limit exceeded', {
      tenantId,
      entityId,
      role,
      candidateCountLowerBound: rows.length,
    });
    return null;
  }
  const candidates = rows.flatMap((row) => {
    const policy = parseFederationRuntimeResolutionPolicy(row.protocol_payload_json);
    if (!policy || policy.mode !== 'automatic' || !policy.roles.includes(role)) return [];
    if (isFederationRuntimeRowExpired(row)) return [];
    // Entity Category Support advertises support for a category; it is not membership in it.
    const categories = [...new Set(parseStringArrayJson(row.entity_categories_json))];
    const evaluation = evaluateFederationRuntimePolicy(
      policy,
      categories,
      row.registration_authority,
      entityId
    );
    if (!evaluation.allowed) return [];
    const mappingSetId =
      role === 'saml_idp' ? policy.idpFieldMappingSetId : policy.spFieldMappingSetId;
    if (!mappingSetId) return [];
    return [{ row, policy, attributePresetId: evaluation.attributePresetId }];
  });
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => (right.policy.priority ?? 0) - (left.policy.priority ?? 0));
  const highestPriority = candidates[0]?.policy.priority ?? 0;
  const highest = candidates.filter(
    (candidate) => (candidate.policy.priority ?? 0) === highestPriority
  );
  if (highest.length !== 1) {
    createLogger().module('SAML').warn('Ambiguous federation runtime entity resolution denied', {
      tenantId,
      entityId,
      role,
      candidateCount: highest.length,
      priority: highestPriority,
    });
    return null;
  }
  try {
    const config = await buildFederationRuntimeConfig(highest[0], entityId, role);
    // Resolved for this sign-in only: the mark is what tells it from a stored provider.
    return config?.aggregateImport
      ? { ...config, aggregateImport: { ...config.aggregateImport, runtimeResolved: true } }
      : config;
  } catch (error) {
    createLogger()
      .module('SAML')
      .warn(
        'Federation runtime entity configuration was rejected',
        { tenantId, entityId, role, trustSourceId: highest[0].row.trust_source_id },
        error as Error
      );
    return null;
  }
}

function parseStringArrayJson(value: string | null): string[] {
  try {
    const parsed = value ? (JSON.parse(value) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function isFederationRuntimeRowExpired(row: FederationRuntimeEntityRow): boolean {
  if (!row.valid_until) return false;
  const expiresAt = Date.parse(row.valid_until);
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now();
}

async function buildFederationRuntimeConfig(
  candidate: FederationRuntimeCandidate,
  entityId: string,
  role: 'saml_idp' | 'saml_sp',
  options: { allowExpiredCertificates?: boolean } = {}
): Promise<SAMLIdPConfig | SAMLSPConfig | null> {
  const now = Date.now();
  const analysis = analyzeSAMLMetadata(candidate.row.metadata_xml);
  if (analysis.criticalFields.entityId !== entityId) return null;
  let config = buildConfigFromMetadata(role, candidate.row.metadata_xml);
  // An SP's own name: what the consent screen calls it instead of its entityID (a stored SP has a
  // name of its own; a federation's entity has only this). An IdP's record name is not here.
  const displayName =
    role === 'saml_sp'
      ? entityDisplayNameFromMetadata(candidate.row.metadata_xml, role)
      : undefined;
  config = {
    ...config,
    ...(displayName ? { displayName } : {}),
    metadataXml: candidate.row.metadata_xml,
    ...(candidate.row.source_url ? { metadataUrl: candidate.row.source_url } : {}),
    metadataHash: analysis.hash,
    metadataCriticalFields: analysis.criticalFields,
    metadataRefreshPolicy: normalizeSAMLMetadataRefreshPolicy(
      { mode: 'manual', intervalSeconds: 21_600 },
      candidate.row.source_url ?? undefined,
      now
    ),
    metadataLastFetched: candidate.row.validated_at ?? now,
    aggregateImport: {
      aggregateSourceUrl: candidate.row.source_url ?? undefined,
      aggregateEntityId: entityId,
      federationTrustProfileId: candidate.row.trust_source_id,
      verification: {
        status: 'verified',
        policy: 'strict',
        trustProfileId: candidate.row.trust_source_id,
        trustContextSnapshotHash: candidate.row.trust_context_snapshot_hash,
        verifiedAt: candidate.row.validated_at ?? undefined,
      },
      importedAt: candidate.row.validated_at ?? now,
    },
  };
  if (role === 'saml_idp') {
    config = {
      ...(config as SAMLIdPConfig),
      ...(candidate.policy.idpFieldMappingSetId
        ? { identityMapping: { fieldMappingSetId: candidate.policy.idpFieldMappingSetId } }
        : {}),
    };
  } else {
    const requiredAttributes = candidate.policy.spRequiredAttributes;
    let spConfig: SAMLSPConfig = {
      ...(config as SAMLSPConfig),
      ...(candidate.policy.spFieldMappingSetId
        ? {
            identityMapping: {
              fieldMappingSetId: candidate.policy.spFieldMappingSetId,
              // Sign-in time only: a stored provider drops it (writableSAMLProviderConfig,
              // normalizeSAMLSPConfigFields).
              ...(requiredAttributes?.length
                ? { federationRequiredAttributes: requiredAttributes }
                : {}),
            },
          }
        : {}),
    };
    if (candidate.attributePresetId) {
      spConfig = applySAMLAttributePresetToSPConfig(spConfig, candidate.attributePresetId);
    }
    config = spConfig;
  }
  const validated = await withProviderCertificateValidation(config);
  if (validated.certificateValidation?.allExpired && !options.allowExpiredCertificates) {
    return null;
  }
  return validated;
}

/**
 * List all SP configurations
 */
export async function listSPConfigs(
  env: Env,
  tenantId: string
): Promise<Array<{ id: string; name: string; entityId: string }>> {
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const result = await coreAdapter.query<{
    id: string;
    name: string;
    config_json: string;
  }>(
    `SELECT id, name, config_json FROM external_identity_providers
     WHERE tenant_id = ? AND provider_type = 'saml_sp' AND enabled = 1`,
    [tenantId]
  );

  return result.flatMap((row) => {
    const config = JSON.parse(row.config_json) as SAMLSPConfig;
    return isPersistedSAMLProviderTrustUsable(config)
      ? [{ id: row.id, name: row.name, entityId: config.entityId }]
      : [];
  });
}

/**
 * List all IdP configurations
 */
export async function listIdPConfigs(
  env: Env,
  tenantId: string
): Promise<Array<{ id: string; name: string; entityId: string }>> {
  const coreAdapter = await resolveSAMLProvidersCoreAdapter(env, tenantId);
  const result = await coreAdapter.query<{
    id: string;
    name: string;
    config_json: string;
  }>(
    `SELECT id, name, config_json FROM external_identity_providers
     WHERE tenant_id = ? AND provider_type = 'saml_idp' AND enabled = 1`,
    [tenantId]
  );

  return result.flatMap((row) => {
    const config = JSON.parse(row.config_json) as SAMLIdPConfig;
    return isPersistedSAMLProviderTrustUsable(config)
      ? [{ id: row.id, name: row.name, entityId: config.entityId }]
      : [];
  });
}
