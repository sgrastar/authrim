/**
 * Consent Screen Type Definitions
 *
 * Phase 2-B: Consent Screen Enhancement
 * - Acting-as (delegation) support
 */

import type { RelationshipType, PermissionLevel } from './rbac';
import type { ConsentScreenItem, ConsentEnforcement } from './consent-statements';

// =============================================================================
// Scope Information
// =============================================================================

/**
 * Scope details for consent screen display
 */
export interface ConsentScopeInfo {
  /** Scope name (e.g., "openid", "profile") */
  name: string;
  /** Human-readable title */
  title: string;
  /** Description of what access this scope grants */
  description: string;
  /** Whether this scope is required (cannot be unchecked) */
  required: boolean;
}

// =============================================================================
// Client Information
// =============================================================================

/**
 * Client information for consent screen
 */
export interface ConsentClientInfo {
  /** OAuth2 client_id */
  client_id: string;
  /** Human-readable client name */
  client_name: string;
  /** Logo URL */
  logo_uri?: string;
  /** Client website URL */
  client_uri?: string;
  /** Privacy policy URL */
  policy_uri?: string;
  /** Terms of service URL */
  tos_uri?: string;
  /** Whether this client is trusted (first-party) */
  is_trusted?: boolean;
}

// =============================================================================
// User Information
// =============================================================================

/**
 * User information for consent screen
 */
export interface ConsentUserInfo {
  /** User ID (subject) */
  id: string;
  /** Email address */
  email: string;
  /** Display name */
  name?: string;
  /** Profile picture URL */
  picture?: string;
}

// =============================================================================
// Acting-As (Delegation) Information
// =============================================================================

/**
 * Acting-as target user information
 */
export interface ConsentActingAsInfo {
  /** Target user ID */
  id: string;
  /** Target user name */
  name?: string;
  /** Target user email */
  email: string;
  /** Relationship type (how the acting user is related) */
  relationship_type: RelationshipType;
  /** Permission level granted */
  permission_level: PermissionLevel;
}

// =============================================================================
// Consent Screen Data (API Response)
// =============================================================================

/**
 * Full consent screen data returned by the API
 * GET /auth/consent?challenge_id=xxx with Accept: application/json
 */
export interface ConsentScreenData {
  /** Challenge ID for form submission */
  challenge_id: string;

  /** Client requesting access */
  client: ConsentClientInfo;

  /** Scopes being requested */
  scopes: ConsentScopeInfo[];

  /** Currently authenticated user */
  user: ConsentUserInfo;

  /** User's role names */
  roles: string[];

  /** Acting-as info (null if not acting on behalf of someone) */
  acting_as: ConsentActingAsInfo | null;

  /** RBAC feature flags for UI display */
  features: ConsentFeatureFlags;
}

/**
 * Feature flags for conditional UI rendering
 */
export interface ConsentFeatureFlags {
  /** Show acting-as indicator and allow delegation */
  acting_as_enabled: boolean;
  /** Show user's roles on consent screen */
  show_roles: boolean;
}

// =============================================================================
// Challenge Metadata
// =============================================================================

/**
 * Extended consent challenge metadata
 * Stored in ChallengeStore with RBAC extensions
 */
export interface ConsentChallengeMetadata {
  // Standard OAuth2/OIDC parameters
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  scope?: string;
  state?: string;
  nonce?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  claims?: string;
  authorization_details?: string;
  response_mode?: string;
  max_age?: string;
  prompt?: string;
  acr_values?: string;
  ui_locales?: string;

  // RBAC extensions (Phase 2-B)
  /** Acting on behalf of this user ID */
  acting_as?: string;
  /** Relationship type for acting-as */
  acting_as_relationship_type?: RelationshipType;

  // Custom Redirect URIs (Authrim Extension)
  /** Redirect on technical errors */
  error_uri?: string;
  /** Redirect on user cancellation (e.g., consent denial) */
  cancel_uri?: string;

  // Consent Management
  /** Required consent statement IDs */
  consent_items_required?: string[];
  /** Consent enforcement mode */
  consent_items_enforcement?: ConsentEnforcement;
}

// =============================================================================
// Consent Submission
// =============================================================================

/**
 * Consent form submission data
 * POST /auth/consent
 */
export interface ConsentSubmission {
  /** Challenge ID */
  challenge_id: string;
  /** Whether consent was approved */
  approved: boolean;
  /** Acting-as user ID (if delegation is active) */
  acting_as_user_id?: string;
  /** Selected scopes (if UI allows scope selection) */
  selected_scopes?: string[];
}

// =============================================================================
// Consent Decision Result
// =============================================================================

/**
 * Result of consent processing
 */
export interface ConsentDecisionResult {
  /** Whether consent was successful */
  success: boolean;
  /** Redirect URL (on success or denial) */
  redirect_url?: string;
  /** Error code (on failure) */
  error?: string;
  /** Error description (on failure) */
  error_description?: string;
}

// =============================================================================
// Policy Versioning
// =============================================================================

/**
 * Policy types that can be versioned
 */
export type PolicyType = 'privacy_policy' | 'terms_of_service' | 'cookie_policy';

/**
 * Policy version information
 */
export interface PolicyVersion {
  /** Unique version identifier (e.g., "v1.0.0", "2024-01-15") */
  version: string;
  /** Policy type */
  policyType: PolicyType;
  /** URL to the policy document */
  policyUri?: string;
  /** SHA-256 hash of policy content for integrity verification */
  policyHash?: string;
  /** When this version became effective (Unix timestamp) */
  effectiveAt: number;
}

/**
 * Consent version information stored with consent record
 */
export interface ConsentVersionInfo {
  /** Privacy policy version agreed to */
  privacyPolicyVersion?: string;
  /** Terms of service version agreed to */
  tosVersion?: string;
  /** Internal consent version number (auto-incremented on updates) */
  consentVersion: number;
}

/**
 * Current policy versions for a tenant
 */
export interface CurrentPolicyVersions {
  /** Current privacy policy version */
  privacyPolicy?: PolicyVersion;
  /** Current terms of service version */
  termsOfService?: PolicyVersion;
  /** Current cookie policy version */
  cookiePolicy?: PolicyVersion;
}

// =============================================================================
// Granular Scope Selection
// =============================================================================

/**
 * Granular scope selection in consent screen
 */
export interface GranularScopeSelection {
  /** Scope name */
  name: string;
  /** Whether this scope is selected by the user */
  selected: boolean;
  /** Whether this scope is required (cannot be deselected) */
  required: boolean;
}

// =============================================================================
// Consent Revocation
// =============================================================================

/**
 * Consent revoke request
 */
export interface ConsentRevokeRequest {
  /** Client ID to revoke consent for */
  clientId: string;
  /** Reason for revocation (optional) */
  reason?: 'user_request' | 'admin_action' | 'policy_violation';
  /** Whether to also revoke all related tokens */
  revokeTokens?: boolean;
}

/**
 * Consent revoke result
 */
export interface ConsentRevokeResult {
  /** Whether revocation was successful */
  success: boolean;
  /** Number of access tokens revoked */
  accessTokensRevoked: number;
  /** Number of refresh tokens revoked */
  refreshTokensRevoked: number;
  /** Timestamp of revocation */
  revokedAt: number;
}

/**
 * User consent record (for listing)
 */
export interface UserConsentRecord {
  /** Consent ID */
  id: string;
  /** Client ID */
  clientId: string;
  /** Client name */
  clientName?: string;
  /** Client logo URI */
  clientLogoUri?: string;
  /** Granted scopes */
  scopes: string[];
  /** Selected scopes (if granular) */
  selectedScopes?: string[];
  /** When consent was granted (Unix timestamp) */
  grantedAt: number;
  /** When consent expires (null = no expiration) */
  expiresAt?: number;
  /** Policy versions agreed to */
  policyVersions?: ConsentVersionInfo;
  /** The information release decision recorded with the consent (absent: none recorded) */
  informationRelease?: AccountInformationRelease;
}

/** What a person's account page shows about the information a service is given. */
export interface AccountInformationRelease {
  /** user: the person chose; trust: everything, the service is trusted; not_asked: required only. */
  basis: 'user' | 'trust' | 'not_asked';
  /** Claims the person approved (basis user). */
  approved: string[];
  /** Optional claims the person declined (basis user). */
  declined: string[];
  /** When it was decided (milliseconds since the epoch). */
  decidedAt: number;
  /**
   * The service's policy made this decision and no longer decides: what was already issued keeps
   * it, and the next sign-in asks the person.
   */
  superseded?: boolean;
  /** A SAML SP the person refused on the consent screen (nothing is released to it). */
  refused?: boolean;
  /**
   * For a SAML SP: what the items were called on the consent screen (item key → label), so the
   * page names them rather than showing attribute OIDs. Absent on records made before it was kept.
   */
  labels?: Record<string, string>;
}

// =============================================================================
// Data Export (GDPR Data Portability)
// =============================================================================

/**
 * Data export status
 */
export type DataExportStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'expired';

/**
 * Data export format
 */
export type DataExportFormat = 'json' | 'csv';

/**
 * Data export sections
 */
export type DataExportSection =
  | 'profile'
  | 'consents'
  | 'sessions'
  | 'audit_log'
  | 'passkeys'
  /** What the person answered to login screens kept as response records (screen_responses). */
  | 'screen_responses';

/**
 * Data export request
 */
export interface DataExportRequest {
  /** Request ID */
  id: string;
  /** Opaque public artifact identifier for materialized exports */
  publicArtifactId?: string;
  /** User ID */
  userId: string;
  /** Export status */
  status: DataExportStatus;
  /** Output format */
  format: DataExportFormat;
  /** Sections to include */
  includeSections: DataExportSection[];
  /** When requested (Unix timestamp) */
  requestedAt: number;
  /** When processing started */
  startedAt?: number;
  /** When completed */
  completedAt?: number;
  /** Download link expiration */
  expiresAt?: number;
  /** File size in bytes */
  fileSize?: number;
  /** Materialized formats currently available for download */
  availableFormats?: DataExportFormat[];
  /** Error message if failed */
  errorMessage?: string;
}

/**
 * Exported user data structure (GDPR Article 20 compliant)
 */
export interface ExportedUserData {
  /** Export metadata */
  metadata: {
    /** When the export was generated */
    exportedAt: string;
    /** Export format */
    format: string;
    /** Export schema version */
    version: string;
    /** User ID */
    userId: string;
    /** Tenant ID */
    tenantId?: string;
  };
  /** User profile data */
  profile?: {
    id: string;
    email: string;
    emailVerified: boolean;
    phoneNumber?: string;
    phoneNumberVerified?: boolean;
    name?: string;
    givenName?: string;
    familyName?: string;
    middleName?: string;
    nickname?: string;
    preferredUsername?: string;
    picture?: string;
    website?: string;
    gender?: string;
    birthdate?: string;
    zoneinfo?: string;
    locale?: string;
    address?: {
      formatted?: string;
      streetAddress?: string;
      locality?: string;
      region?: string;
      postalCode?: string;
      country?: string;
    };
    createdAt: string;
    updatedAt: string;
  };
  /** Consent history */
  consents?: Array<{
    clientId: string;
    clientName?: string;
    scopes: string[];
    selectedScopes?: string[];
    grantedAt: string;
    expiresAt?: string;
    policyVersions?: {
      privacyPolicy?: string;
      termsOfService?: string;
    };
  }>;
  /**
   * Information release decisions on SAML service providers (item keys: the attribute name and
   * NameFormat, or the NameID format; never values).
   */
  samlReleaseConsents?: Array<{
    spEntityId: string;
    approved: string[];
    declined: string[];
    refused: boolean;
    mode: string;
    basis: string;
    decidedAt: string;
  }>;
  /** Consent change history (audit log) */
  consentHistory?: Array<{
    action: string;
    clientId: string;
    scopesBefore?: string[];
    scopesAfter?: string[];
    /** The information release decided with it (item names only). */
    release?: Record<string, unknown>;
    /** The protocol of a SAML SP's entry (`clientId` is then its entity ID). */
    protocol?: string;
    timestamp: string;
  }>;
  /** Active sessions */
  sessions?: Array<{
    id: string;
    createdAt: string;
    expiresAt: string;
    lastActiveAt?: string;
  }>;
  /** Registered passkeys */
  passkeys?: Array<{
    id: string;
    deviceName?: string;
    createdAt: string;
    lastUsedAt?: string;
  }>;
  /** The answers kept as response records, one per visit of a screen step. */
  screenResponses?: Array<{
    id: string;
    screenId: string;
    screenKey: string;
    flowId: string;
    /** The answers by the part's key, as given. */
    answers: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  }>;
}

// =============================================================================
// Consent Expiration
// =============================================================================

/**
 * Consent expiration configuration
 */
export interface ConsentExpirationConfig {
  /** Whether consent expiration is enabled */
  enabled: boolean;
  /** Default expiration in seconds (0 = no expiration) */
  defaultExpirationSeconds: number;
  /** Grace period in seconds before re-consent is required */
  gracePeriodSeconds: number;
}

// =============================================================================
// Consent History (Audit)
// =============================================================================

/**
 * Consent history action types
 */
export type ConsentHistoryAction =
  | 'granted'
  | 'updated'
  | 'revoked'
  | 'version_upgraded'
  | 'scopes_updated'
  | 'expired';

/**
 * Consent history record
 */
export interface ConsentHistoryRecord {
  /** Record ID */
  id: string;
  /** Tenant ID */
  tenantId: string;
  /** User ID */
  userId: string;
  /** Client ID */
  clientId: string;
  /** Action type */
  action: ConsentHistoryAction;
  /** Scopes before the change */
  scopesBefore?: string[];
  /** Scopes after the change */
  scopesAfter?: string[];
  /** Privacy policy version at time of action */
  privacyPolicyVersion?: string;
  /** TOS version at time of action */
  tosVersion?: string;
  /** Hashed IP address */
  ipAddressHash?: string;
  /** User agent string */
  userAgent?: string;
  /** When the action occurred */
  createdAt: number;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

// =============================================================================
// Extended Consent Screen Data
// =============================================================================

/**
 * Extended consent screen data with versioning and granular scopes
 */
export interface ExtendedConsentScreenData extends ConsentScreenData {
  /** Whether granular scope selection is enabled */
  granular_scopes_enabled?: boolean;

  /** Previous consent info (if updating existing consent) */
  previous_consent?: {
    scopes: string[];
    grantedAt: number;
    policyVersions?: ConsentVersionInfo;
  };

  // Consent Management (SAP CDC-like)
  /** Consent items to display on consent screen */
  consent_items?: ConsentScreenItem[];
  /** Whether consent management feature is enabled */
  consent_management_enabled?: boolean;
  /** Consent language resolved for this user */
  consent_language?: string;
  /** The information the app would be given about the user, to approve (release consent). */
  information_release?: ConsentInformationReleaseScreen;
  /**
   * The protocol of the request: a SAML SP's screen has no scopes or roles, and its
   * `client` is the SP (client_id = its entity ID). Absent: OIDC.
   */
  protocol?: 'oidc' | 'saml' | 'credential';
  /**
   * An end user's identity credential consent (`protocol: 'credential'`): what the wallet would be
   * given, or why it cannot be.
   */
  credential_consent?: ConsentCredentialScreen;
}

/** The refusals the credential consent screen can show instead of the claims. */
export type ConsentCredentialRefusal =
  /** Nothing to put in the credential (no name, birth date or verified email). */
  | 'no_claims'
  /** The user does not qualify (the reason is not disclosed). */
  | 'not_eligible'
  /** The values changed since the screen was prepared: start again from the wallet. */
  | 'claims_changed'
  /** The issuer could not be reached; start again from the wallet later. */
  | 'unavailable';

/** One claim of the identity credential on the consent screen. */
export interface ConsentCredentialClaim {
  /** `given_name`, `family_name`, `email` or `birthdate`. */
  name: string;
  /** The value that would be issued; absent when the claim is not included. */
  value?: string;
  /** False: not part of the credential (an unverified or absent email, a missing value). */
  included: boolean;
}

export interface ConsentCredentialScreen {
  /** The wallet app's name (its allowlist label). */
  wallet_name: string;
  /** The credential issuer (this tenant's issuer URL): who issues it. */
  issuer: string;
  /** The claims, in a fixed order; empty with a `refusal`. */
  claims: ConsentCredentialClaim[];
  validity_days: number;
  /**
   * Proof that the claims were presented: returned only with the values (never with a refusal),
   * bound to the challenge and the claim set, and required back on the approval
   * (`credential_presentation_key`).
   */
  presentation_key?: string;
  /** Present instead of an approval: the screen offers a single way back to the wallet. */
  refusal?: ConsentCredentialRefusal;
}

/**
 * One piece of information the app would be given: an OIDC claim, or a SAML SP's attribute or
 * NameID.
 */
export interface ConsentInformationReleaseItem {
  /** The claim name; for a SAML SP, the item's key (saml-release-consent.ts). */
  name: string;
  /** For a SAML SP: what the item is called, and whether it is an attribute or the NameID. */
  label?: string;
  kind?: 'attribute' | 'nameid';
  /** For a SAML SP: the value is made only once approved (never shown). */
  deferred?: boolean;
  /** Required by the app: approving the request releases it. Optional ones can be left out. */
  required: boolean;
  /** Whether the user approved it last time (for the account page; the screen starts every optional item checked). */
  previously_approved?: boolean;
  /** The value released, when the app's setting shows values. */
  value?: unknown;
}

/** The information release part of the consent screen. */
export interface ConsentInformationReleaseScreen {
  items: ConsentInformationReleaseItem[];
  show_values: boolean;
  /** Sent back with the answer: it is taken only for what was shown. */
  presentation_key: string;
  /**
   * Present when `items` are only the ones not answered before: how many earlier answers are
   * carried into this decision (approved items keep being released, declined ones withheld).
   */
  carried_over?: { approved: number; declined: number };
  /** Why the app is given the information (shown only, not agreed to). */
  purpose?: {
    statement_id: string;
    version: string;
    title: string;
    description?: string;
    document_url?: string | null;
    inline_content?: string | null;
  };
}

/**
 * Extended consent submission with policy acknowledgement
 */
export interface ExtendedConsentSubmission extends ConsentSubmission {
  /** Consent item decisions (statement_id -> 'granted' | 'denied') */
  consent_item_decisions?: Record<string, 'granted' | 'denied'>;
  /** The optional information items the user approved (the required ones go with approval). */
  release_selected?: string[];
  /** The presentation_key of the information release that was shown. */
  release_presentation_key?: string;
}
