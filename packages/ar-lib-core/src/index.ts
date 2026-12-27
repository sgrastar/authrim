// Re-export everything from shared modules
export * from './constants';
// `./constants` is the file constants.ts, so the directory is exported by path.
export * from './constants/admin-roles';
export * from './types/env';
export * from './types/oidc';
export * from './types/admin';
export * from './types/admin-user';
export * from './types/rbac';
export * from './types/consent';
export * from './types/saml';
export * from './types/dr-bundle';
export * from './types/policy-rules';
export * from './types/jit-config';
export * from './types/token-claim-rules';
export * from './types/check-api';
export * from './types/support-ops';
export * from './types/runtime-profile';
export * from './types/approval';
export * from './types/screens';
export * from './types/registration-policy';
export * from './services/registration/interaction-policy';
export * from './services/registration/authentication-profile';
export * from './types/registration-flow-graph';
export * from './types/login-flow-graph';
export * from './types/login-ui-languages';
export * from './types/login-ui-lite';
export * from './types/login-ui-lite-txn';
export * from './types/oidc-scopes';
export * from './types/oidc-protocol-surface';
export * from './types/consent-records';
export * from './services/notification-intent-routing';
export * from './services/legacy-settings';
export * from './services/legacy-settings-import';
export * from './services/effective-settings';
export * from './services/machine-excluded-tenants';
export * from './services/external-plugin-gate';
export * from './services/tenant-capabilities';
export * from './services/environment-banner';
export * from './services/tenant-capability-access';
export * from './services/assurance';
export * from './services/assurance-session';
export * from './services/identity-assurance';
export * from './services/tenant-institution';
export * from './services/identity-assurance-enforcement';
export * from './services/assurance-claims';
export * from './services/organisation-assurance';
export * from './services/profile-update-on-login';
export * from './services/logout-settings';
export * from './services/account-session';
export * from './services/account-login-methods';
export * from './services/external-signup-availability';
export * from './services/authorization-challenge-kind';
export * from './services/saml-authorization-challenge';
export * from './services/sign-in-limits';
export * from './services/flow-screen-answer-cleanup';
export * from './services/ciba-config';
export * from './services/device-flow-settings';
export * from './services/dcr-default-target';
export * from './services/scim-token-expiry';
export * from './services/saml-settings';
export * from './services/token-exchange-ceilings';
export * from './services/id-token-signing';
export * from './services/app-security-requirements';
export * from './services/protocol-settings';
export {
  StoredLegacyValue,
  isStoredLegacyValue,
  REQUEST_OBJECT_SIGNING_ALGORITHMS,
  AUTHORIZATION_SIGNING_ALGORITHMS,
} from './utils/system-settings-fields';
export * from './services/notification-delivery-producer';
export * from './services/notification-email-quota';
export * from './services/notification-installation-id';
export * from './services/plugin-installation-id';
export * from './services/plugin-host-interface-contract.js';
export * from './services/human-verification-runner';
export * from './services/human-verification-policy';
export * from './services/lite-policy';
export * from './services/lite-txn-access';
export * from './services/human-verification-pow';
export * from './services/lite-human-verification';
export * from './services/lite-compatibility';
export * from './services/runtime-screen-resolution';

// RFC 7517: JWK Types
export * from './types/jwk';

// Phase 9: VC/DID Types
export * from './types/did';
export * from './types/openid4vp';
export * from './types/openid4vci';
export * from './types/vc-service';
export * from './types/vc-runtime-ports';
export * from './types/key-runtime-ports';
export * from './types/external-idp-http';
export * from './types/external-provider-admin';
export * from './types/account-stores';
export * from './types/wallet-provider-ports';
export * from './types/credential-profile';

// Phase A-6: Logout Types
export * from './types/logout';

// Settings Types (Settings API v2)
export * from './types/settings';

// Contract Types (Three-Layer Policy Hierarchy)
export * from './types/contracts';

// Flow UI Types (Flow × UI Separation Architecture)
export * from './schemas/flow-ui';
export * from './schemas/flow-runtime';

// API Versioning Types (Stripe-style date-based versioning)
export * from './types/api-version';

// Deprecation Types (RFC 8594 Sunset Header)
export * from './types/deprecation';

// SDK Compatibility Types (preparation for future SDK)
export * from './types/sdk-compatibility';

// ID-JAG (Identity Assertion Authorization Grant) Types
export * from './types/id-jag';

// Assurance Levels Types (NIST SP 800-63-4)
export * from './types/settings/assurance-levels';

// Utils
export * from './db';
export * from './utils/request-path';
export * from './utils/admin-ip-match';
export * from './utils/audit-log';
export * from './utils/system-event-log';
export * from './utils/client-authentication';
export * from './utils/client-scopes';
export * from './utils/crypto';
export * from './utils/id';
export * from './utils/d1-retry';
export * from './utils/device-flow';
export * from './utils/ciba';
export * from './utils/poll-governor';
export * from './utils/unbiased-random';
export * from './utils/delegated-write';
export * from './utils/dpop';
export * from './utils/dr-bundle';
export * from './utils/errors';
export * from './utils/issuer';
export * from './utils/jwe';
export * from './utils/request-object-encryption';
export * from './utils/jwt';
export * from './utils/protocol-surface';
export * from './utils/runtime-ports';
export * from './utils/auth-code-store';
export * from './utils/reported-effect';
export * from './utils/login-ui-assertion';
export * from './routing/ui-host-paths';
export * from './utils/own-assertion';
export * from './utils/do-capability';
export * from './utils/internal-signed-state';
export * from './utils/oidc-signing';
export * from './utils/issued-id-token';
export * from './utils/mtls';
export * from './utils/jwt-bearer';
export * from './utils/keys';
export * from './utils/kv';
export * from './utils/kv-ttl';
export * from './utils/logger';
export * from './utils/origin-validator';
export * from './utils/registered-client-origin';
export * from './utils/admin-webauthn-origin';
export * from './utils/admin-webauthn-challenge-store';
export * from './utils/pairwise';
export * from './utils/sd-jwt';
export * from './utils/ec-keys';
export * from './utils/session-state';
export * from './utils/session-helper';
export * from './utils/session-client';
export * from './utils/authcode-helper';
export * from './utils/tenant-context';
export * from './utils/tenant-request-policy';
export * from './utils/tenant-binding-policy';
export * from './utils/token-introspection';
export * from './utils/validation';
export * from './utils/logout-validation';
export * from './utils/rbac-claims';
export * from './utils/policy-embedding';
export * from './utils/resource-permissions';
export * from './utils/permission-grammar';
export * from './utils/consent-rbac';
export * from './utils/refresh-token-sharding';
export * from './utils/refresh-token-store';
export * from './utils/consent-config';
export * from './utils/oidc-claims';
export * from './utils/canonical-runtime-claims';
export * from './utils/stable-json';
export * from './utils/dcr-config';
export * from './utils/encryption-config';
export * from './utils/settings-manager';
export * from './utils/login-ui-css-validator';
export * from './utils/login-ui-theme-colors';
export * from './utils/pii-encryption';
export * from './utils/pii-config';
export * from './utils/challenge-sharding';
export * from './utils/token-revocation-sharding';
export * from './utils/region-sharding';
export * from './utils/dpop-jti-sharding';
export * from './utils/jti-replay-guard';
export * from './utils/vc-runtime-ports';
export * from './utils/par-sharding';
export * from './utils/saml-request-store';
export * from './utils/device-code-sharding';
export * from './utils/ciba-sharding';
export * from './utils/flow-state-sharding';
export * from './utils/do-retry';
export * from './utils/url-security';
export * from './utils/body-limits';
export * from './utils/basic-auth';
export * from './utils/web-origin-registry';
export * from './utils/jwks-cache';
export * from './utils/tenant-keys';
export * from './utils/tenant-settings';
export * from './utils/logout-settings';
export * from './utils/policy-flags';
export * from './utils/email-domain-hash';
export * from './utils/claim-normalizer';
export * from './utils/feature-flags';
export * from './utils/ssrf-protection';
export * from './utils/post-login-routing';
export * from './utils/account-page-published';
export * from './utils/totp';
export * from './utils/totp-backup-codes';

// Runtime services
export * from './services/identity-mapping-owner';
export * from './services/identity-mapping-runtime-resolver';
export * from './services/identity-mapping-set-binding';
export * from './services/identity-mapping-selection';
export * from './services/identity-mapping-level-history';
export * from './services/identity-mapping-failures';
export * from './services/identity-mapping-client-history-receipt';
export * from './services/settings-bulk-apply-policy';
export * from './services/identity-mapping-resolution';
export * from './services/identity-mapping-implicit-activations';
export * from './services/identity-mapping-platform-checks';
export * from './services/identity-mapping-set-reference';
export * from './services/identity-mapping-set-references';
export * from './services/identity-mapping-reference-limits';
export * from './services/identity-mapping-set-swap';
export * from './services/saml-destination-policy';
export * from './services/identity-mapping-source-reads';
export * from './services/identity-mapping-output-graph';
export * from './services/server-flow-execution';
export * from './services/active-access-token-protected-resource';
export * from './services/resource-context-resolver';
export * from './services/check-resource-registry';
export * from './services/lookup-directory';
export * from './services/directory-auth';
export * from './services/directory-connector-fleet';
export * from './services/disclosed-server-claims';
export * from './services/oidc-identity-mapping';
export * from './services/introspection-identity-mapping';
export * from './services/information-release-consent';
export * from './services/saml-release-consent';
export * from './services/saml-release-consent-store';
export * from './services/oidc-id-token-release';
export * from './services/identifier-algorithms';
export * from './services/mapped-identifiers';
export * from './services/identifier-salt-refs';
export * from './utils/ui-config';
export * from './utils/tenant-login-origin';
export * from './utils/conformance-config';
export * from './utils/custom-redirect';
export * from './utils/ui-url-validator';
export * from './utils/api-version-config';
export * from './utils/deprecation-config';
export * from './utils/sdk-compatibility-config';

// RFC 9396: Rich Authorization Requests (RAR)
export * from './utils/rar-validation';

// Native SSO (OIDC Native SSO 1.0)
export * from './utils/native-sso-config';
export * from './utils/native-sso-installation';

// Consent Statements (SAP CDC-like Consent Management)
export type {
  ConsentStatement,
  ConsentStatementVersion,
  ConsentStatementLocalization,
  ConsentStatementUserRecord,
  ConsentScreenItem,
  ConsentItemDecision,
  ConsentEvidence,
  ResolvedConsentRequirement,
  ConsentItemHistoryRecord,
  CreateConsentStatementInput,
  UpdateConsentStatementInput,
  CreateConsentVersionInput,
  UpdateConsentVersionInput,
  UpsertLocalizationInput,
  ConsentItemEventData,
  ConsentItemVersionUpgradedEventData,
} from './types/consent-statements';
export {
  ConsentCategory,
  LegalBasis,
  ConsentEnforcement,
  ClientConsentRequirement,
  ConsentContentType,
  ConsentVersionStatus,
  ConsentRecordStatus,
  ConsentItemAction,
} from './types/consent-statements';
export type {
  ClientTrustPolicy,
  ClientTrustPolicyTargetType,
  SignInConfirmationMode,
  SignInConfirmationPolicy,
} from './types/consent-policies';
export * from './utils/consent-statements';
export * from './utils/consent-history';
export * from './services/flow-consent-statements';
export * from './services/flow-sso-consent';
export * from './services/flow-condition-user-attributes';

// Initial Setup (Admin Account Setup)
export * from './utils/setup-token';
export * from './utils/setup-session';
export * from './utils/system-init';
export * from './utils/contract-loader';
export * from './utils/cache-config';
export * from './utils/authentication-methods-cache';
export * from './utils/request-cache';
export * from './utils/health-check';
export * from './utils/dns-verification';
export * from './utils/security';
export * from './utils/cookie-config';

// Settings History (Configuration Rollback)
export * from './services/settings-history';
export * from './services/auth-core-persistence-context';
export * from './services/runtime-data-context';
export * from './services/account-provisioning';
export * from './services/external-idp-token-revocation';
export * from './services/account-tombstone';
export * from './services/account-registration-pending';
export * from './services/tombstone-hmac-keyring';
export * from './services/sign-in-attempts';
export * from './services/pii-access-log';
export * from './services/device-secret-route';
export * from './services/consent-store';
export * from './services/refresh-token-family-index';
export * from './services/oauth-client-consent-revocation';
export * from './services/subject-reference';
export * from './services/object-artifact-crypto';
export * from './services/object-artifact-store';
export * from './services/notification-intent-envelope';
export * from './services/notification-delivery-intent';
export * from './services/object-catalog';
export * from './services/sensitive-detail-chunk-store';
export * from './services/identity-identifier-bridge';
export * from './services/identity-resolution';
export * from './services/logging-runtime-policy';
export * from './services/logging-runtime-emitter';
export * from './services/pii-compensation-policy';
export * from './services/pii-write-compensation';
export * from './services/approval-governance';
export * from './services/approval-scope-binding';
export * from './services/step-up';
export * from './services/admin-step-up';
export * from './services/admin-step-up-approval';
export * from './services/admin-totp-secret';
export * from './services/admin-step-up-gate';
export * from './services/admin-step-up-l3';
export * from './services/downstream-elevation-grant';
export * from './services/downstream-elevation-grant-client';
export * from './services/downstream-grant-protected-resource';
export * from './services/downstream-grant-protected-resource-client';
export * from './services/downstream-grant-protected-resource-redaction';
export * from './services/product-protected-resources';
export * from './services/admin-role-templates';
export * from './services/logout-device-secret-revocation';

// Error System (Phase 10 - SDK public types)
// Note: Exported with namespace to avoid conflicts with legacy error types
// Types are also re-exported individually for convenience
export * as errors from './errors';
export type {
  ErrorDescriptor,
  ErrorMeta,
  UserAction,
  Severity,
  ErrorLocale,
  ErrorIdMode,
  ErrorResponseFormat,
  ErrorSecurityLevel,
  ErrorCodeDefinition,
  ErrorFactoryOptions,
  SerializeOptions,
  ProblemDetailsResponse,
} from './errors';
export { SECURITY_TRACKED_ERRORS, OIDC_CORE_ENDPOINTS } from './errors';
export {
  AR_ERROR_CODES,
  RFC_ERROR_CODES,
  ERROR_DEFINITIONS,
  PHASE1_ERROR_DETAIL_CODES,
  PHASE1_ERROR_DETAIL_DEFINITIONS,
  getPhase1ErrorDetailDefinition,
  createPhase1ErrorDetails,
  type RFCErrorCode,
  type ARErrorCode,
  type Phase1ErrorDetailCode,
  type NativeSSOErrorDetailCode,
  type DeviceSecretPolicyErrorDetailCode,
  type CompatibilityErrorDetailCode,
  type Phase1ErrorDetailDefinition,
  type Phase1ErrorDetailDefinitions,
  type Phase1ErrorDetails,
  type Phase1ErrorDetailsOverrides,
  type Phase1ErrorDetailSeverity,
  type Phase1ErrorDetailUserAction,
  createStepUpErrorBody,
  createStepUpErrorResponse,
  type CreateStepUpErrorBodyInput,
  type StepUpActionStatus,
  type StepUpErrorDetailCode,
  type StepUpErrorResponseBody,
  type StepUpInputState,
  type StepUpPreferredMethod,
  type StepUpStatusObject,
} from './errors';
export { configureFactory, createError, createRFCError, Errors } from './errors';
export {
  serializeError,
  serializeToOAuth,
  serializeToProblemDetails,
  serializeToRedirect,
} from './errors';
export { errorResponse, redirectErrorResponse, determineFormat, createSerializer } from './errors';
export {
  AuthrimError,
  RFCError,
  errorHandler,
  errorMiddleware,
  createErrorFactoryFromContext,
  createErrorResponse,
  createRFCErrorResponse,
} from './errors';
export {
  createTenantPlacementWriteFenceResponse,
  isTenantPlacementWriteFenceError,
  TENANT_PLACEMENT_WRITE_FENCE_RETRY_AFTER_MS,
  createDataTemporarilyUnavailableResponse,
  isDataTemporarilyUnavailableError,
  DATA_TEMPORARILY_UNAVAILABLE_RETRY_AFTER_MS,
} from './errors';

// Phase 9: VC (Verifiable Credentials)
export * from './vc/haip-policy';
export * from './vc/sd-jwt-vc';
export * from './vc/mdoc';
export * from './vc/x509-certificate';
export * from './vc/wallet-attestation';
export * from './vc/wallet-allowlist';
export * from './vc/wallet-grants';
export * from './vc/wallet-refusal-log';
export * from './vc/key-attestation';
export * from './vc/haip-offer';
export * from './vc/credential-issuance-settings';
export * from './vc/credential-issuance-settings-store';
export * from './vc/wallet-revocation-request-store';
export * from './vc/status-list';
export * from './vc/status-list-manager';
export * from './vc/status-list-codec';
export * from './vc/credential-status-transition';
export * from './vc/credential-issuance-activation';
export * from './vc/credential-status-reservation';
export * from './vc/end-user-identity-claims';
export * from './vc/claims-digest';
export * from './vc/end-user-credential-eligibility';
export * from './vc/end-user-credential-grant';
export * from './vc/end-user-credential-events';
export * from './vc/end-user-credential-event-admin';

// Services
export * from './services/rule-evaluator';
export * from './services/jit-role-assignment';
export * from './services/tenant-domain-resolver';
export * from './services/tenant-vanity-domain-resolver';
export * from './services/token-claim-evaluator';
export * from './services/unified-check-service';
export * from './services/support-ops';
export * from './services/check-audit-service';
export * from './services/permission-change-notifier';
export * from './services/admin-database-adapter';
export * from './services/admin-credential-eligibility';
export * from './services/admin-authentication-audit';
export * from './services/destination-profile-consent';
export * from './services/backchannel-logout-sender';
export * from './services/frontchannel-logout';
export * from './services/logout-webhook-sender';
export * from './services/logout-fanout';
export * from './services/invitation-auth-core';
export * from './services/tenant-rbac';
export * from './services/group-membership';
export * from './services/group-catalog';
export * from './services/group-role-assignments';
export * from './services/tenant-rbac-directory';
export * from './services/statement-consent-stores';
export * from './services/statement-consent-records';
export * from './services/statement-consent-definitions';
export * from './services/policy-resolver';
export * from './services/custom-claims';
export * from './services/custom-claim-schema-history';
export * from './services/profile-registry';
export * from './services/runtime-profile-resolver';
export * from './services/profile-registry-writer';
export * from './services/audit-settings-documents';
export * from './services/session-client-store';
export * from './services/session-ttl';
export * from './services/session-profile';
export * from './services/flow-profile-refs';
export * from './services/login-ui-client';
export * from './services/saml-login-cancel';
export * from './services/sign-in-flow-binding';
export * from './services/direct-auth-flow-policy';
export * from './services/platform-profiles';
export * from './services/default-profile-layer';
export * from './services/platform-profile-references';
export * from './services/external-provider-session-store';
export {
  advancePasskeyAuthenticationState,
  consumeTotpAuthenticationState,
  ensureAccountAuthenticationState,
  getSessionRevocationStore,
  isAccountAuthenticationDeniedError,
  recordUserSessionRevocation,
  recordHybridUserSessionRevocationEpoch,
  SESSION_REVOCATION_AUTHORITY,
  transitionAccountAuthenticationState,
  readAccountAuthenticationState,
  initializeAccountAuthenticationFromAccount,
  recordUserSessionRevocationEndingSessions,
  transitionAccountAuthenticationStateEndingSessions,
  adoptCoreAccountLifecycle,
  createEnvAccountAuthStateFollower,
} from './services/session-revocation-store';
export * from './services/account-lifecycle';
export * from './services/pii-operation-neutralisation';
export * from './services/tenant-database-health';
export * from './services/tenant-backup-policy';
export * from './services/tenant-database-naming';
export * from './services/tenant-database-registry-factory';
export * from './services/tenant-database-registry-signature';
export * from './services/tenant-database-reconciliation';
export * from './services/tenant-database-migration-validation';
export * from './services/tenant-database-resolver';
export * from './services/environment-tenant-directory';
export * from './services/tenant-database-sharding-policy';
export * from './services/tenant-database-stats';
export * from './services/tenant-runtime-config-snapshot';
export * from './services/tenant-runtime-registry-security-events';
export * from './services/tenant-runtime-registry-snapshot';
export * from './services/control-plane/cloudflare-worker-settings';
export * from './services/control-plane/cloudflare-control-api-client';
export * from './services/control-plane/control-plane-contracts';
export * from './services/control-plane/migration-history-contract';
export * from './services/control-plane/plugin-hook-outbox-retention';
export * from './services/control-plane/release-rollout-status-read';
export * from './services/control-plane/runtime-smoke-rpc';
export * from './services/control-plane/bootstrap-accelerator-proof';
export * from './services/refresh-token-family-store';

// Repositories
export * from './repositories/admin';

// Audit Logging (Phase 10 - Unified Audit System)
export * from './services/audit';
export {
  createAuditPrimaryDatabaseAdapter,
  createAuditPrimaryStorageAdapter,
  createExternalAuditDatabaseAdapter,
  createExternalAuditStorageAdapter,
} from './services/audit';

// Diagnostic Logging (Debugging, Troubleshooting, OIDF Conformance)
export * from './services/diagnostic';
export * from './utils/diagnostic-security';
export {
  protectDiagnosticEntry,
  isSafeIdentifier,
  isProtectedForm,
  maskIpAddress,
  redactSecretsInText,
  redactSecretPathSegments,
  redactSecretPathsInLogLine,
  redactingAccessLogPrinter,
  redactCompactJwts,
  redactPhoneNumbers,
  redactPiiText,
  redactEmails,
  safeSnapshot,
  identifierOrFingerprint,
  type UniversalProtectionOptions,
} from './utils/diagnostic-redaction';
export * from './utils/diagnostic-log-formatter';
export * from './utils/admin-invitation-security';

// Event System (Unified Event System)
// Note: types/events exports are namespaced to avoid conflicts with types/contracts
export * as Events from './types/events';
// Re-export commonly needed types directly for convenience
export type {
  UnifiedEvent,
  EventPublishPayload,
  EventPublishOptions,
  AccountEventType,
  EventPublishResult as EventResult,
  EventDispatcher,
  EventHandlerConfig,
  EventHandlerRegistry,
  EventHookRegistry,
  BeforeHookConfig,
  AfterHookConfig,
  CreateWebhookInput,
  UpdateWebhookInput,
  WebhookConfig,
  // Event data types for type-safe event publishing
  AuthEventData,
  SessionEventData,
  TokenEventData,
  BatchRevokeEventData,
  ConsentEventData,
  ExtendedConsentEventData,
  UserEventData,
  ClientEventData,
  SecurityEventData,
  DomainEventData,
  SettingsEventData,
  FlowScreenSubmittedEventData,
} from './types/events';
export {
  createUnifiedEvent,
  matchEventPattern,
  // Event type constants for easy access
  AUTH_EVENTS,
  SESSION_EVENTS,
  TOKEN_EVENTS,
  CONSENT_EVENTS,
  USER_EVENTS,
  ACCOUNT_EVENTS,
  CLIENT_EVENTS,
  SECURITY_EVENTS,
  DOMAIN_EVENTS,
  SETTINGS_EVENTS,
  FLOW_EVENTS,
  EVENT_TYPES,
} from './types/events';
export * from './services/event-handler-registry';
export * from './services/event-hook-registry';
export * from './services/webhook-registry';
export * from './services/event-dispatcher';
// Note: webhook-sender exports are namespaced to avoid conflicts with logout-webhook-sender
export * as WebhookSender from './services/webhook-sender';
// Event dispatcher factory for easy use in handlers
export * from './utils/event-dispatcher-factory';

// Middleware
export * from './middleware/admin-auth';
export * from './middleware/rbac';
export * from './middleware/rate-limit';
export * from './middleware/admin-api-read-only';
export * from './middleware/release-rollout-mutation-fence';
export * from './middleware/initial-access-token';
export * from './middleware/request-context';
export * from './middleware/api-version';
export * from './middleware/deprecation-headers';
export * from './middleware/sdk-compatibility';
export * from './middleware/idempotency';
export * from './middleware/diagnostic-logging-middleware';
export * from './middleware/public-asset-resource-policy';
export * from './middleware/csrf';

// Plugin Context (Phase 9 - Plugin Architecture)
export * from './middleware/plugin-context';

// Storage
export * from './storage/interfaces';
export * from './storage/repositories';

// Database Adapters (PII/Non-PII separation)
export * from './db';

// Repositories (PII/Non-PII separation)
export * from './repositories';
export {
  CanonicalRuntimeUserStore,
  findCanonicalAccountAuthenticationState,
  markOtpLoginEmailVerified,
  runtimeTimestampToIso,
  type CanonicalAccountAuthenticationState,
  type CanonicalAuthenticationResponseUser,
  type CanonicalOtpLoginUser,
  type CanonicalRuntimeUserCreateInput,
  type CanonicalRuntimeUserStoreOptions,
} from './repositories/identity';

// Context (PII/Non-PII separation)
export * from './context';

// Actor abstraction (platform-agnostic DO interfaces)
export type { ActorContext } from './actor';
export type { ActorStorage, StoragePutOptions, StorageListOptions } from './actor';
export { CloudflareActorContext } from './actor';

// Durable Objects
export {
  KeyManager,
  assertImportableSigningKey,
  haipLoginRequestShape,
} from './durable-objects/KeyManager';
export { ChallengeStore } from './durable-objects/ChallengeStore';
export { DeviceSecretRouteStore } from './durable-objects/DeviceSecretRouteStore';
export type { DeviceSecretRouteHint } from './durable-objects/DeviceSecretRouteStore';
export type {
  ChallengeType,
  Challenge,
  StoreChallengeRequest,
  ConsumeChallengeRequest,
  ConsumeChallengeResponse,
  DecideChallengeRequest,
  DecideChallengeOutcome,
} from './durable-objects/ChallengeStore';
export { DeviceCodeStore } from './durable-objects/DeviceCodeStore';
export { CIBARequestStore } from './durable-objects/CIBARequestStore';
export { VersionManager } from './durable-objects/VersionManager';
export { SAMLRequestStore } from './durable-objects/SAMLRequestStore';
export { SAMLAggregateMetadataStore } from './durable-objects/SAMLAggregateMetadataStore';
export { SessionStore } from './durable-objects/SessionStore';
export type {
  Session,
  SessionData,
  SessionResponse,
  SessionBoundInput,
  CreatedSession,
} from './durable-objects/SessionStore';
export { SessionRevocationStore } from './durable-objects/SessionRevocationStore';
export type {
  AccountAuthenticationLifecycle,
  AccountAuthenticationSnapshot,
  SessionRegistrationResult,
} from './durable-objects/SessionRevocationStore';
export { AuthorizationCodeStore } from './durable-objects/AuthorizationCodeStore';
export type {
  AbandonIssuedTokensResponse,
  RegisterIssuedTokensV2Request,
  RegisterIssuedTokensV2Response,
} from './durable-objects/AuthorizationCodeStore';
export { parseStoredCodeBound } from './durable-objects/authorization-code-authority';
export type { StoredCodeBound } from './durable-objects/authorization-code-authority';
export { RefreshTokenRotator } from './durable-objects/RefreshTokenRotator';
export type {
  RefreshTokenAuthContext,
  RefreshTokenLifetimePolicy,
  CreateFamilyResult,
} from './durable-objects/RefreshTokenRotator';
export * from './durable-objects/refresh-family-bound';
export { RateLimiterCounter } from './durable-objects/RateLimiterCounter';
export { PARRequestStore } from './durable-objects/PARRequestStore';
export type { PARRequestData } from './durable-objects/PARRequestStore';
export { PermissionChangeHub } from './durable-objects/PermissionChangeHub';
export { FlowStateStore } from './durable-objects/FlowStateStore';
export { DEFAULT_FLOW_TTL_MS, MAX_PROCESSED_REQUEST_IDS } from './durable-objects/FlowStateStore';
export type {
  RuntimeState,
  RuntimeStateSnapshot,
  FlowSubmitResult,
  CreateRuntimeStateParams,
  OAuthFlowParams as FlowOAuthParams,
} from './durable-objects/FlowStateStore';

// ReBAC (Relationship-Based Access Control)
export {
  // Service
  ReBACService,
  createReBACService,
  externalSubjectId,
  externalSubjectRef,
  // Cache manager
  ReBACCacheManager,
  RequestScopedCache,
  getReBACTenantVersion,
  bumpReBACTenantVersion,
  // Closure manager
  ClosureManager,
  createClosureManager,
  // Relation parser
  RelationParser,
  createEvaluationContext,
  parseObjectString,
  buildObjectString,
  // Constants
  DEFAULT_CACHE_TTL,
  DEFAULT_MAX_DEPTH,
  REBAC_CACHE_PREFIX,
  DEFAULT_CLOSURE_BATCH_SIZE,
  // Tuple type rules
  ruleOnRelationshipTupleSource,
  relationshipSourceTypes,
  declaresTuplesetRelation,
  REBAC_SUBJECT_FROM_TYPE,
  REBAC_GROUP_FROM_TYPE,
  // Group usersets
  USERSET_MEMBER_RELATION,
  expressionContainsExclusion,
  relationDefinitionErrors,
} from './rebac';

export type {
  // Check API types
  CheckRequest,
  CheckResponse,
  BatchCheckRequest,
  BatchCheckResponse,
  CheckResolutionMethod,
  // List API types
  ListObjectsRequest,
  ListObjectsResponse,
  ListUsersRequest,
  ListUsersResponse,
  // Relation DSL types
  RelationExpression,
  DirectRelation,
  UnionRelation,
  TupleToUsersetRelation,
  RelationDefinition,
  // Cache types
  CheckCacheKey,
  CachedCheckResult,
  // Tuple types
  RelationshipTuple,
  ParsedObject,
  // Config
  ReBACConfig,
  ReBACCheckOptions,
  ResolvedCheckRequest,
  SubjectGroupState,
  SubjectGroupsResolver,
  // Interfaces
  IReBACService,
  IRelationDefinitionStore,
  IClosureManager,
  IReBACCacheManager,
  IRelationParser,
  RelationEvaluationContext,
  RelationshipTupleSourceKind,
  RelationshipTupleSourceRuling,
  TupleTypeRuleStore,
} from './rebac';

export type {
  Screen,
  ScreenBlockType,
  ScreenCanvasLayout,
  ScreenDisplayCondition,
  ScreenDisplayConditionFeature,
  ScreenDisplayConditionMode,
  ScreenField,
  ScreenHumanVerificationTiming,
  ScreenKind,
  ScreenLocalization,
  ScreenResponse,
  ScreenSettings,
  ScreenValueType,
  AccountPageDefinition,
  AccountPageLocalization,
  AccountPageRecord,
  AccountPageScreenPlacement,
  AccountPagePlacementWidth,
  AccountPageVisibilityCondition,
  AccountPagesDocument,
  PublishedAccountPageDefinition,
} from './types/screens';

export { ACCOUNT_PAGE_PRESET_VERSION, DEFAULT_ACCOUNT_PAGE_DEFINITION } from './types/screens';
export type {
  AccountLauncher,
  ApplicationLauncher,
  LauncherApplicationType,
  LauncherAttributeMatch,
  LauncherAttributeOperator,
  LauncherAttributeRule,
  LauncherIconType,
  LauncherLaunchType,
  LauncherVisibility,
  LauncherVisibilityMode,
  PlatformLauncher,
  PlatformLauncherShareMode,
  SharedLauncherState,
  TenantLauncherListItem,
} from './types/launchers';

export { setBoundedMapEntry } from './utils/bounded-cache';

export { RuntimeSmokeEntrypoint } from './entrypoints/RuntimeSmokeEntrypoint';
export type {
  RuntimeControlKeyVerificationResult,
  RuntimeLookupHmacCandidateVerificationResult,
  RuntimeLookupHmacGenerationObservationResult,
  RuntimeLookupHmacKeyMetadata,
  RuntimeSmokeEntrypointEnv,
  RuntimeSmokeEntrypointProps,
} from './entrypoints/RuntimeSmokeEntrypoint';
export { RUNTIME_LOOKUP_HMAC_TEST_VECTOR } from './entrypoints/RuntimeSmokeEntrypoint';

// Human guest registration and retention.
export * from './services/guest-lifecycle';
export * from './services/guest-settings';
export * from './repositories/guest-lifecycle';
export * from './services/guest-pii-erasure';

export * from './services/guest-session';

export * from './services/guest-client-policy';

export * from './repositories/guest-upgrade';
export * from './services/guest-upgrade-coordinator';
export * from './services/guest-credential-authentication';

export {
  ACCOUNT_WEBHOOK_FIELDS,
  validateAccountRegistrationStates,
  validateAccountWebhookFields,
  type AccountWebhookField,
} from './services/account-webhook-fields';
export {
  ACCOUNT_WEBHOOK_SNAPSHOT_RETENTION_MS,
  buildPiiAccountWebhookOutboxInsert,
  captureAccountDeletionSnapshot,
  persistAccountEmailMutation,
  pruneExpiredAccountWebhookSnapshots,
  ACCOUNT_WEBHOOK_SNAPSHOT_PRUNE_PAGE,
  accountWebhookSnapshotPruneCursorKey,
  type AccountWebhookSnapshotPruneCursor,
  type AccountWebhookSnapshotPruneOptions,
  type AccountWebhookSnapshotPruneResult,
  readAccountWebhookSnapshot,
  redactAccountWebhookEmailSnapshots,
  type AccountWebhookSnapshotOwner,
} from './services/account-webhook-snapshots';
export {
  ACCOUNT_IDENTIFIER_WRITE_NAMESPACE,
  accountIdentifierWriteBanStatement,
  accountIdentifierWriteGuard,
  readBannedAccountIds,
  writeIdentifierImportBatch,
  type AccountIdentifierWriteGuard,
} from './services/account-identifier-write-ban';
export {
  DEPLOYMENT_FENCE_SCOPE,
  batchWasRolledBack,
  moveSettingsWriteFence,
  readSettingsWriteFence,
  type FencedOutsideWrite,
  type OutsideWriteFence,
  type SettingsWriteFence,
  type SettingsWriteFenceKey,
} from './services/settings-write-fence';
export {
  batchForLiveSubjects,
  isSubjectRemovedError,
  LIVE_SUBJECT_EXISTS_SQL,
  liveSubjectGuard,
  liveSubjectGuards,
  SubjectRemovedError,
  type LiveSubjectGuard,
} from './services/account-lifecycle/live-subject-guard';
export * from './repositories/pii/account-pii-record';
export * from './services/control-plane/coordination-state';
export {
  SNAPSHOT_BOUNDARY_TABLES_BY_FAMILY,
  isSnapshotBoundaryTableName,
  resolveSqliteSnapshotBoundaryBackend,
  snapshotBoundaryTableForFamily,
  usesConsolidatedSnapshotBoundaries,
  type SnapshotBoundaryTableName,
  type SqliteSnapshotBoundaryBackend,
} from './services/tenant-portability/snapshot-boundary-table';

export {
  hasTenantBackupMutationCoverage,
  isTenantBackupMutationDeferred,
  runTenantBackupCoveredEffect,
  TenantBackupMutationDeferredError,
  TenantBackupMutationUnavailableError,
  withTenantBackupBackgroundMutation,
  withTenantBackupMutationCoverage,
  type TenantBackupMutationCoverage,
} from './services/tenant-portability/covered-mutation';
export * from './services/tenant-portability/r2-generation-retention';

// Service memberships are intentionally separate from authorization and token claims.
export * from './services/dynamic-groups';

export * from './services/statement-consent-writes';

export * from './services/statement-consent-generations';
export * from './services/passkey-enrolment-link';
export * from './services/default-consent-statements';
export * from './db/account-governance-mutations';
export * from './db/group-input-mutations';
export { buildCoreAccountWebhookOutboxInsert } from './repositories/identity/canonical-identity';
