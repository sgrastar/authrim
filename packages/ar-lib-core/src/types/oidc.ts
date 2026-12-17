/**
 * OpenID Connect and OAuth 2.0 Type Definitions
 */

import type { RBACTokenClaims, UserType } from './rbac';
import type { AuthorizationDetails } from './rar';
import type { JWKS } from './jwk';
import type { InformationReleaseConsentSetting } from '../services/information-release-consent';
import type { IAL } from './settings/assurance-levels';

/**
 * OpenID Provider Metadata (Discovery Document)
 * https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
 */
export interface OIDCProviderMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
  response_types_supported: string[];
  response_modes_supported?: string[];
  grant_types_supported: string[];
  id_token_signing_alg_values_supported: string[];
  subject_types_supported: string[];
  scopes_supported: string[];
  claims_supported: string[];
  token_endpoint_auth_methods_supported?: string[];
  /** Attestation-based client authentication: algorithms of the attestation and of its PoP. */
  client_attestation_signing_alg_values_supported?: string[];
  client_attestation_pop_signing_alg_values_supported?: string[];
  token_endpoint_auth_signing_alg_values_supported?: string[];
  code_challenge_methods_supported?: string[];
  registration_endpoint?: string;
  revocation_endpoint?: string;
  introspection_endpoint?: string;
  // RFC 9126: PAR (Pushed Authorization Requests)
  pushed_authorization_request_endpoint?: string;
  require_pushed_authorization_requests?: boolean;
  // RFC 9207: Authorization Server Issuer Identification
  authorization_response_iss_parameter_supported?: boolean;
  // RFC 9449: DPoP (Demonstrating Proof of Possession)
  dpop_signing_alg_values_supported?: string[];
  // RFC 9101 (JAR): Request Object support
  request_parameter_supported?: boolean;
  request_uri_parameter_supported?: boolean;
  request_object_signing_alg_values_supported?: string[];
  request_object_encryption_alg_values_supported?: string[];
  request_object_encryption_enc_values_supported?: string[];
  // JARM (JWT-Secured Authorization Response Mode) support
  authorization_signing_alg_values_supported?: string[];
  authorization_encryption_alg_values_supported?: string[];
  authorization_encryption_enc_values_supported?: string[];
  // RFC 7516: JWE (JSON Web Encryption) support
  id_token_encryption_alg_values_supported?: string[];
  id_token_encryption_enc_values_supported?: string[];
  userinfo_encryption_alg_values_supported?: string[];
  userinfo_encryption_enc_values_supported?: string[];
  // UserInfo signing algorithm support
  userinfo_signing_alg_values_supported?: string[];
  // RFC 8628: Device Authorization Grant
  device_authorization_endpoint?: string;
  // OIDC CIBA (Client Initiated Backchannel Authentication)
  backchannel_authentication_endpoint?: string;
  backchannel_token_delivery_modes_supported?: string[];
  backchannel_authentication_request_signing_alg_values_supported?: string[];
  backchannel_user_code_parameter_supported?: boolean;
  // RFC 8705: Mutual-TLS client certificate-bound access tokens
  tls_client_certificate_bound_access_tokens?: boolean;
  // OIDC Core: Additional metadata
  claim_types_supported?: string[];
  claims_parameter_supported?: boolean;
  // OpenID Connect Advanced Syntax for Claims (ASC) 1.0 draft 01
  selective_abort_omit_supported?: boolean;
  selective_abort_omit_schema_supported?: boolean;
  transformed_claims_functions_supported?: string[];
  transformed_claims_predefined?: Record<string, unknown>;
  transformed_claims_max_depth?: number;
  transformed_claims_max_count?: number;
  acr_values_supported?: string[];
  // OIDC Discovery / Initiating User Registration (prompt=create)
  prompt_values_supported?: string[];
  // OIDC Session Management 1.0
  check_session_iframe?: string;
  // OIDC RP-Initiated Logout 1.0
  end_session_endpoint?: string;
  // OIDC Front-Channel Logout 1.0
  frontchannel_logout_supported?: boolean;
  frontchannel_logout_session_supported?: boolean;
  // OIDC Back-Channel Logout 1.0
  backchannel_logout_supported?: boolean;
  backchannel_logout_session_supported?: boolean;
  // OIDC Discovery: Recommended metadata
  service_documentation?: string;
  ui_locales_supported?: string[];
  claims_locales_supported?: string[];
  display_values_supported?: string[];
  op_policy_uri?: string;
  op_tos_uri?: string;
  // OIDC Native SSO
  native_sso_supported?: boolean;
  // RFC 9396: Rich Authorization Requests (RAR)
  authorization_details_types_supported?: string[];
}

/**
 * Authorization Request Parameters
 */
export interface AuthorizationRequest {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  scope: string;
  state?: string;
  nonce?: string;
}

/**
 * Token Request Parameters
 */
export interface TokenRequest {
  grant_type: string;
  code: string;
  client_id: string;
  redirect_uri: string;
  client_secret?: string;
  code_verifier?: string; // PKCE code verifier
}

/**
 * Token Response
 * https://tools.ietf.org/html/rfc6749#section-5.1
 * Extended for RFC 9396 (RAR)
 */
export interface TokenResponse {
  access_token: string;
  id_token: string;
  token_type: 'Bearer' | 'DPoP';
  expires_in: number;
  scope?: string;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  refresh_token_expires_at?: string;
  refresh_token_expires_at_unix?: number;
  // RFC 9396: Rich Authorization Requests
  authorization_details?: AuthorizationDetails[];
}

/**
 * ID Token Claims
 * https://openid.net/specs/openid-connect-core-1_0.html#IDToken
 */
export interface IDTokenClaims {
  iss: string;
  sub: string;
  aud: string;
  exp: number;
  iat: number;
  auth_time?: number;
  nonce?: string;
  at_hash?: string;
  c_hash?: string;
  // OIDC Native SSO 1.0 (draft-07)
  // Device Secret Hash - for Native SSO Token Exchange verification
  ds_hash?: string;
  acr?: string;
  amr?: string[];
  azp?: string;
  // OIDC Session Management claim
  // https://openid.net/specs/openid-connect-session-1_0.html
  // https://openid.net/specs/openid-connect-rpinitiated-1_0.html
  sid?: string; // Session ID - used for RP-Initiated Logout
  // Standard profile claims
  name?: string;
  given_name?: string;
  family_name?: string;
  middle_name?: string;
  nickname?: string;
  preferred_username?: string;
  profile?: string;
  picture?: string;
  website?: string;
  gender?: string;
  birthdate?: string;
  zoneinfo?: string;
  locale?: string;
  updated_at?: number;
  // Standard email claims
  email?: string;
  email_verified?: boolean;
  // Standard phone claims
  phone_number?: string;
  phone_number_verified?: boolean;
  // Standard address claim
  address?: {
    formatted?: string;
    street_address?: string;
    locality?: string;
    region?: string;
    postal_code?: string;
    country?: string;
  };
  // ==========================================================================
  // Authrim RBAC Claims (namespaced to avoid conflicts with standard claims)
  // ==========================================================================
  /** User's effective roles */
  authrim_roles?: string[];
  /** User's effective groups */
  authrim_groups?: RBACTokenClaims['authrim_groups'];
  /** Tenant-wide permissions of the user's roles */
  authrim_permissions?: RBACTokenClaims['authrim_permissions'];
  /** User type classification (for UI/logging purposes) */
  authrim_user_type?: UserType;

  // ==========================================================================
  // Anonymous Authentication Claims (architecture-decisions.md §17)
  // ==========================================================================
  /**
   * Whether this user can upgrade from anonymous to registered.
   * Always true for anonymous users, undefined for others.
   */
  upgrade_eligible?: boolean;
}

/**
 * UserInfo Response
 */
export interface UserInfoResponse {
  sub: string;
  name?: string;
  email?: string;
  email_verified?: boolean;
  [key: string]: unknown;
}

/**
 * Authorization Code Metadata
 */
export interface AuthCodeMetadata {
  client_id: string;
  redirect_uri: string;
  scope: string;
  sub: string; // Subject (user identifier) - required for token issuance
  nonce?: string;
  timestamp: number;
  code_challenge?: string;
  code_challenge_method?: 'S256' | 'plain';
}

/**
 * OAuth 2.0 Error Response
 */
export interface OAuthErrorResponse {
  error: string;
  error_description?: string;
  error_uri?: string;
}

export interface OIDCIdentityMappingFieldMappingSelector {
  /** `none`: the app takes no mapping, whatever the tenant's and the platform's defaults say. */
  mode?: 'none';
  fieldMappingSetId?: string;
  fieldMappingVersionId?: string;
  destinationNamespace?: string;
  sourceProfileId?: string;
  destinationProfileId?: string;
}

/**
 * Dynamic Client Registration Request
 * https://openid.net/specs/openid-connect-registration-1_0.html#ClientMetadata
 */
export interface ClientRegistrationRequest {
  // Required for redirect-based grants; CIBA-only clients register an empty array.
  redirect_uris?: string[];
  // Optional fields
  client_name?: string;
  client_uri?: string;
  logo_uri?: string;
  contacts?: string[];
  tos_uri?: string;
  policy_uri?: string;
  jwks_uri?: string;
  jwks?: { keys: unknown[] }; // Embedded JWK Set
  software_id?: string;
  software_version?: string;
  // Token endpoint authentication
  token_endpoint_auth_method?:
    | 'client_secret_basic'
    | 'client_secret_post'
    | 'client_secret_jwt'
    | 'private_key_jwt'
    | 'attest_jwt_client_auth'
    | 'none';
  /** JWS algorithm registered for private_key_jwt/client_secret_jwt authentication. */
  token_endpoint_auth_signing_alg?: string;
  // Grant types and response types
  grant_types?: string[];
  response_types?: string[];
  require_pkce?: boolean;
  // Application type
  application_type?: 'web' | 'native';
  // Scopes
  scope?: string;
  /** Authrim extension for explicitly enabling RFC 6749 client_credentials. */
  client_credentials_allowed?: boolean;
  /** Allowed scopes for machine-to-machine access tokens. */
  allowed_scopes?: string[];
  /** Default scope for client_credentials when scope is omitted. */
  default_scope?: string;
  /** Default audience for access tokens when audience/resource is omitted. */
  default_audience?: string;
  /** Default RFC 8707 resource target. */
  default_resource?: string;
  // Subject type (OIDC Core 8)
  subject_type?: 'public' | 'pairwise';
  sector_identifier_uri?: string;
  // JWE (JSON Web Encryption) - RFC 7516
  id_token_encrypted_response_alg?: string;
  id_token_encrypted_response_enc?: string;
  userinfo_encrypted_response_alg?: string;
  userinfo_encrypted_response_enc?: string;
  // UserInfo signing - OIDC Core 5.3.3
  userinfo_signed_response_alg?: string;
  // ID Token signing - OIDC Core 2 (Client Metadata)
  id_token_signed_response_alg?: string;
  // JAR (JWT-Secured Authorization Request) - RFC 9101
  request_object_signing_alg?: string;
  // JARM (JWT-Secured Authorization Response Mode) - RFC 9102
  authorization_signed_response_alg?: string;
  authorization_encrypted_response_alg?: string;
  authorization_encrypted_response_enc?: string;
  // Claims parameter and ASC client settings (Authrim extension)
  claims_parameter_policy?: Record<string, 'scope_required' | 'claims_allowed' | 'forbidden'>;
  asc_enabled?: boolean;
  asc_protected_request_required?: boolean;
  asc_sao_enabled?: boolean;
  asc_transformed_claims_enabled?: boolean;
  asc_allowed_transformed_claims?: string[];
  // SD-JWT (Selective Disclosure JWT) - RFC 9901
  // When set to 'sd-jwt', ID tokens will be issued as SD-JWT format
  id_token_signed_response_type?: 'jwt' | 'sd-jwt';
  // Claims to be selectively disclosable in SD-JWT (default: email, phone_number, address, birthdate)
  sd_jwt_selective_claims?: string[];
  // OIDC RP-Initiated Logout 1.0 - post_logout_redirect_uris
  // https://openid.net/specs/openid-connect-rpinitiated-1_0.html
  post_logout_redirect_uris?: string[];
  // OIDC Backchannel Logout 1.0
  // https://openid.net/specs/openid-connect-backchannel-1_0.html
  backchannel_logout_uri?: string;
  backchannel_logout_session_required?: boolean;
  // OIDC Front-Channel Logout 1.0
  // https://openid.net/specs/openid-connect-frontchannel-1_0.html
  frontchannel_logout_uri?: string;
  frontchannel_logout_session_required?: boolean;
  // ==========================================================================
  // Simple Logout Webhook (Authrim Extension)
  // A simplified alternative to OIDC Back-Channel Logout for clients that
  // don't support the full OIDC spec (e.g., Zendesk Remote Logout URL style)
  // ==========================================================================
  logout_webhook_uri?: string;
  logout_webhook_secret?: string; // Client-provided or auto-generated, min 32 chars
  // ==========================================================================
  // OIDC 3rd Party Initiated Login (OIDC Core Section 4)
  // https://openid.net/specs/openid-connect-core-1_0.html#ThirdPartyInitiatedLogin
  // ==========================================================================
  initiate_login_uri?: string;
  login_ui_url?: string | null; // Client-specific login UI base URL
  // OIDC CIBA client metadata
  backchannel_token_delivery_mode?: 'poll' | 'ping' | 'push';
  backchannel_client_notification_endpoint?: string;
  backchannel_authentication_request_signing_alg?: string;
  backchannel_user_code_parameter?: boolean;
  // RFC 8705 certificate-bound token policy
  tls_client_certificate_bound_access_tokens?: boolean;
}

/**
 * Dynamic Client Registration Response
 * https://openid.net/specs/openid-connect-registration-1_0.html#RegistrationResponse
 */
export interface ClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  client_name?: string;
  client_uri?: string;
  logo_uri?: string;
  contacts?: string[];
  tos_uri?: string;
  policy_uri?: string;
  jwks_uri?: string;
  jwks?: JWKS;
  software_id?: string;
  software_version?: string;
  token_endpoint_auth_method?: string;
  token_endpoint_auth_signing_alg?: string;
  grant_types?: string[];
  response_types?: string[];
  require_pkce?: boolean;
  application_type?: string;
  scope?: string;
  subject_type?: 'public' | 'pairwise';
  sector_identifier_uri?: string;
  // JWE (JSON Web Encryption) - RFC 7516
  id_token_encrypted_response_alg?: string;
  id_token_encrypted_response_enc?: string;
  userinfo_encrypted_response_alg?: string;
  userinfo_encrypted_response_enc?: string;
  // UserInfo signing - OIDC Core 5.3.3
  userinfo_signed_response_alg?: string;
  // ID Token signing - OIDC Core 2 (Client Metadata)
  id_token_signed_response_alg?: string;
  // JAR (JWT-Secured Authorization Request) - RFC 9101
  request_object_signing_alg?: string;
  request_object_encryption_alg?: string;
  request_object_encryption_enc?: string;
  // JARM (JWT-Secured Authorization Response Mode) - draft-ietf-oauth-jarm
  authorization_signed_response_alg?: string;
  authorization_encrypted_response_alg?: string;
  authorization_encrypted_response_enc?: string;
  // Claims parameter and ASC client settings (Authrim extension)
  claims_parameter_policy?: Record<string, 'scope_required' | 'claims_allowed' | 'forbidden'>;
  asc_enabled?: boolean;
  asc_protected_request_required?: boolean;
  asc_sao_enabled?: boolean;
  asc_transformed_claims_enabled?: boolean;
  asc_allowed_transformed_claims?: string[];
  // SD-JWT (Selective Disclosure JWT) - RFC 9901
  id_token_signed_response_type?: 'jwt' | 'sd-jwt';
  sd_jwt_selective_claims?: string[];
  // OIDC RP-Initiated Logout 1.0 - post_logout_redirect_uris
  post_logout_redirect_uris?: string[];
  // OIDC Backchannel Logout 1.0
  backchannel_logout_uri?: string;
  backchannel_logout_session_required?: boolean;
  // OIDC Front-Channel Logout 1.0
  frontchannel_logout_uri?: string;
  frontchannel_logout_session_required?: boolean;
  // OIDC CIBA client metadata
  backchannel_token_delivery_mode?: 'poll' | 'ping' | 'push';
  backchannel_client_notification_endpoint?: string;
  backchannel_authentication_request_signing_alg?: string;
  backchannel_user_code_parameter?: boolean;
  // RFC 8705 certificate-bound token policy
  tls_client_certificate_bound_access_tokens?: boolean;
  // ==========================================================================
  // Simple Logout Webhook (Authrim Extension)
  // Returns URI and secret on initial registration only
  // ==========================================================================
  logout_webhook_uri?: string;
  logout_webhook_secret?: string; // Returned only on initial registration
  // ==========================================================================
  // OIDC 3rd Party Initiated Login (OIDC Core Section 4)
  // https://openid.net/specs/openid-connect-core-1_0.html#ThirdPartyInitiatedLogin
  // ==========================================================================
  initiate_login_uri?: string;
  login_ui_url?: string | null; // Client-specific login UI base URL
  // ==========================================================================
  // RFC 7592: Client Configuration Endpoint
  // https://datatracker.ietf.org/doc/html/rfc7592
  // ==========================================================================
  registration_access_token?: string; // Returned only on initial registration
  registration_client_uri?: string; // URL for client configuration management
}

/**
 * Stored Client Metadata
 */
export interface ClientMetadata extends ClientRegistrationResponse {
  enabled: boolean;
  created_at: number;
  updated_at: number;
  /** Admin-only memo/description for operators. Not part of OIDC discovery metadata. */
  description?: string | null;
  // SHA-256 hash of client_secret (used instead of plain text for secure storage)
  client_secret_hash?: string;
  // Multi-tenant support
  tenant_id?: string;
  // OIDC Core 8: Subject Identifier Types
  subject_type?: 'public' | 'pairwise';
  sector_identifier_uri?: string; // For pairwise subject type
  // Trusted Client Settings
  is_trusted?: boolean; // Trusted (First-Party) client
  skip_consent?: boolean; // Skip consent screen for trusted clients
  // Claims Parameter Settings
  allow_claims_without_scope?: boolean; // Allow claims parameter to request claims without corresponding scope (default: false)
  claims_parameter_policy?: Record<string, 'scope_required' | 'claims_allowed' | 'forbidden'>;
  identity_mapping?: OIDCIdentityMappingFieldMappingSelector | null;
  /** Information release consent: whether and when the person is asked what the app is given. */
  information_release_consent?: InformationReleaseConsentSetting | null;
  asc_enabled?: boolean;
  asc_protected_request_required?: boolean;
  asc_sao_enabled?: boolean;
  asc_transformed_claims_enabled?: boolean;
  asc_allowed_transformed_claims?: string[];
  // JWE fields inherited from ClientRegistrationResponse
  id_token_encrypted_response_alg?: string;
  id_token_encrypted_response_enc?: string;
  userinfo_encrypted_response_alg?: string;
  userinfo_encrypted_response_enc?: string;
  jwks?: JWKS;
  // CIBA (Client Initiated Backchannel Authentication) settings
  backchannel_token_delivery_mode?: 'poll' | 'ping' | 'push';
  backchannel_client_notification_endpoint?: string; // Callback URL for ping/push modes
  backchannel_authentication_request_signing_alg?: string; // Algorithm for signed auth requests
  backchannel_user_code_parameter?: boolean; // Whether client supports user_code parameter
  tls_client_certificate_bound_access_tokens?: boolean;

  // ==========================================================================
  // RFC 9449: DPoP (Demonstrating Proof of Possession)
  // ==========================================================================
  /**
   * When true, access tokens issued to this client MUST be DPoP-bound.
   * Client must provide a valid DPoP proof in all token requests.
   */
  dpop_bound_access_tokens?: boolean;
  /**
   * DPoP enforcement mode for this client.
   * - 'disabled': DPoP not required
   * - 'critical_only': DPoP required for critical operations only
   * - 'all': DPoP required for all token requests
   */
  dpop_mode?: 'disabled' | 'critical_only' | 'all';

  // ==========================================================================
  // RFC 8693: Token Exchange Settings
  // ==========================================================================
  /** Allow Token Exchange for this client */
  token_exchange_allowed?: boolean;
  /** Client IDs allowed as subject_token issuers */
  allowed_subject_token_clients?: string[];
  /** Allowed resource/audience values for Token Exchange */
  allowed_token_exchange_resources?: string[];
  /**
   * Delegation mode for Token Exchange
   * - 'none': Token Exchange disabled
   * - 'delegation': Include act claim (default, recommended)
   * - 'impersonation': Omit act claim (requires enhanced audit)
   */
  delegation_mode?: DelegationMode;

  // ==========================================================================
  // RFC 6749 Section 4.4: Client Credentials Settings
  // ==========================================================================
  /** Allow Client Credentials grant for this client */
  client_credentials_allowed?: boolean;
  /** Allowed scopes for M2M tokens */
  allowed_scopes?: string[];
  /** Default scope when scope parameter is omitted */
  default_scope?: string;
  /** Default audience when audience parameter is omitted */
  default_audience?: string;
  /** Default resource target when token requests omit resource/audience. */
  default_resource?: string;

  // ==========================================================================
  // Custom Redirect URIs (Authrim Extension)
  // ==========================================================================
  /**
   * Allowed origins for custom redirect URIs (error_uri, cancel_uri).
   * Array of origin strings (e.g., ["https://app.example.com"]).
   * Same-origin with redirect_uri is always allowed without registration.
   * Note: This is an Authrim extension, not OIDC standard.
   */
  allowed_redirect_origins?: string[];
  /** Explicit Related Origin Requests opt-in; absent/empty is disabled. Admin-managed only. */
  webauthn_related_origins?: string[];

  /** Client-specific login UI base URL (overrides global UI_URL) */
  login_ui_url?: string | null;

  // ==========================================================================
  // OIDC Native SSO 1.0 (draft-07) Settings
  // ==========================================================================
  /**
   * Enable or disable Native SSO for this client.
   * Eligible native clients default to same-client Native SSO unless explicitly disabled.
   */
  native_sso_enabled?: boolean;
  /** Whether this native client is allowed to use the native channel. Defaults to true for native clients. */
  native_channel_allowed?: boolean;
  /** Product-specific channels allowed for this client, when configured explicitly. */
  allowed_channels?: Array<'browser' | 'native' | 'server'>;
  /**
   * Tenant-scoped trust group for explicit cross-client Native SSO opt-in.
   * A client may belong to at most one trust group.
   */
  trust_group?: string;
  /** Internal normalized trust group identifier, when stored separately from public config. */
  trust_group_id?: string;
  /** Optional browser public client mode override. Empty/undefined inherits the tenant default. */
  browser_public_client_mode?: 'strict' | 'cookie_fallback';
  /** Refresh token issuance policy for browser public clients. */
  browser_refresh_token_policy?: 'disabled' | 'dpop_bound';
  /** Allow this confidential/service client to revoke its own device_secret records. */
  device_secret_revoke_enabled?: boolean;
  /** Trust groups this confidential/service client may cross-client revoke device_secret records for. */
  device_secret_revoke_trust_groups?: string[];
  /** Allow this confidential/service client to introspect its own device_secret records. */
  device_secret_introspection_enabled?: boolean;
  /** Trust groups this confidential/service client may cross-client introspect device_secret records for. */
  device_secret_introspection_trust_groups?: string[];
  /**
   * Allow cross-client Native SSO (Token Exchange from different client_id).
   * @deprecated Phase 1 runtime policy uses trust_group instead.
   * When true, this client can accept Token Exchange requests where
   * the ID Token was issued to a different client_id.
   * Default: false (more secure, same client only)
   */
  allow_cross_client_native_sso?: boolean;

  // ==========================================================================
  // OIDC 3rd Party Initiated Login (OIDC Core Section 4)
  // ==========================================================================

  // ==========================================================================
  // RFC 7592: Client Configuration Endpoint
  // ==========================================================================
  /** SHA-256 hash of registration_access_token (never store plaintext) */
  registration_access_token_hash?: string;

  // ==========================================================================
  // RFC 7591: DCR Scope Restriction
  // ==========================================================================
  /**
   * Requestable scopes whitelist (DCR scope restriction feature).
   * When set, this client can only request scopes from this list.
   * Set during DCR registration when dcr.scope_restriction_enabled is true.
   */
  requestable_scopes?: string[];

  /** Restricted self-service registration provenance and inactivity lifecycle. */
  agent_access_registration_mode?: 'restricted_dcr' | 'cimd';
  agent_access_expires_at?: number;
  agent_access_last_used_at?: number;
  client_metadata_url?: string;
  client_metadata_hash?: string;
  client_metadata_fetched_at?: number;

  // ==========================================================================
  // PKCE Settings
  // ==========================================================================
  /**
   * Require PKCE for this client.
   * When true, authorization requests must include code_challenge.
   */
  require_pkce?: boolean;

  // ==========================================================================
  // Identity assurance (NIST SP 800-63A)
  // ==========================================================================
  /**
   * The lowest IAL a person needs to be authorized by, or issued tokens for, this client. Set by an
   * administrator only (never in client registration). Applies whether or not tenant-wide
   * assurance is on. Absent: the client sets no minimum.
   */
  minimum_ial?: IAL;
}

/**
 * Refresh Token Metadata
 * Stored in KV for refresh token management
 */
export interface RefreshTokenData {
  jti: string; // Unique token ID
  client_id: string;
  sub: string; // Subject (user identifier)
  scope: string;
  iat: number; // Issued at timestamp
  exp: number; // Expiration timestamp
  resource_aud?: string | string[]; // Original access token resource audience
  familyId?: string; // Refresh token family ID for token rotation
  /** How the user authenticated for the grant that began the family (RefreshTokenAuthContext). */
  auth_context?: import('../durable-objects/RefreshTokenRotator').RefreshTokenAuthContext;
  /** When the family was first issued (ms); absent for a family recorded before it was kept. */
  family_created_at?: number;
  /** The consent withdrawal generation the family was granted under; absent for older families. */
  family_consent_generation?: number;
  /** The claim names the family's information release was approved for. */
  family_release_approval?: string[];
  /** The sub the grant's ID token carried; a refresh must give the same one (OIDC Core 12.2). */
  family_issued_subject?: string;
  /** The JWT ID the family was issued with (its `fid`); absent for older families. */
  family_first_jti?: string;
  /** The family's rotation version. */
  family_version?: number;
  /**
   * The provenance of the family's grant bound; absent for an account family stored before A0,
   * `'non_account'` for an admin-agent family (no bound, ever).
   */
  family_bound_source?:
    | import('../durable-objects/refresh-family-bound').FamilyBoundSource
    | 'non_account';
  /**
   * The family's grant bound: a number, `'none'` when it has none (a pre-A0 or `store_unbounded`
   * family), or `'malformed'` (refused with `invalid_grant`).
   */
  family_revocation_bound_at_ms?: number | 'none' | 'malformed';
}

/**
 * Token Introspection Request
 * https://tools.ietf.org/html/rfc7662#section-2.1
 */
export interface IntrospectionRequest {
  token: string;
  token_type_hint?: 'access_token' | 'refresh_token' | 'device_secret';
}

/**
 * Token Introspection Response
 * https://tools.ietf.org/html/rfc7662#section-2.2
 * Extended for RFC 8693 Token Exchange (act claim)
 * Extended for RFC 9396 Rich Authorization Requests
 */
export interface IntrospectionResponse {
  active: boolean;
  scope?: string;
  client_id?: string;
  username?: string;
  token_type?: string; // "Bearer" or "DPoP" (RFC 9449)
  exp?: number;
  iat?: number;
  nbf?: number;
  sub?: string;
  aud?: string;
  iss?: string;
  jti?: string;
  // RFC 9449: DPoP confirmation claim for sender-constrained tokens
  cnf?: {
    jkt: string; // JWK SHA-256 Thumbprint
  };
  // RFC 8693: Token Exchange - Actor claim for delegation chain
  act?: {
    sub: string;
    client_id?: string;
    act?: object; // Nested actor (max 2 levels)
  };
  // Resource server URI (if token was issued via Token Exchange)
  resource?: string;
  // Native SSO device_secret introspection metadata
  installation_id?: string;
  app_display_name?: string;
  platform?: string;
  display_name?: string;
  fallback_display_name?: string;
  // RFC 9396: Rich Authorization Requests
  authorization_details?: AuthorizationDetails[];
  // Authrim downstream elevation context
  authrim_elevation?: {
    grant_id: string;
    request_id: string;
    investigation_id: string;
    target_subject_type: string;
    target_subject_id: string;
    requester_subject_type: string;
    requester_subject_id: string;
    resource_class: string;
    redaction_level: string;
    target_audience?: string | null;
    scope?: {
      audience?: string | null;
      dataset?: string | null;
      resource_ids?: string[];
      detail_classes?: string[];
      partial_access_allowed?: boolean;
    };
  };
}

/**
 * Token Revocation Request
 * https://tools.ietf.org/html/rfc7009#section-2.1
 */
export interface RevocationRequest {
  token: string;
  token_type_hint?: 'access_token' | 'refresh_token' | 'device_secret';
}

/**
 * DPoP (Demonstrating Proof of Possession) JWT Header
 * https://datatracker.ietf.org/doc/html/rfc9449#section-4.2
 */
export interface DPoPHeader {
  typ: 'dpop+jwt';
  alg: string; // Signing algorithm (Phase 1 policy: 'ES256', 'PS256', 'EdDSA')
  jwk: {
    kty: string;
    // RSA public key
    n?: string;
    e?: string;
    // EC public key
    crv?: string;
    x?: string;
    y?: string;
  };
}

/**
 * DPoP JWT Claims
 * https://datatracker.ietf.org/doc/html/rfc9449#section-4.2
 */
export interface DPoPClaims {
  jti: string; // Unique identifier for the DPoP proof
  htm: string; // HTTP method (uppercase, e.g., 'POST', 'GET')
  htu: string; // HTTP URI (without query and fragment)
  iat: number; // Issued at timestamp
  ath?: string; // Access token hash (base64url-encoded SHA-256 hash)
  nonce?: string; // Server-provided nonce for replay protection
}

/**
 * DPoP Proof Validation Result
 */
export interface DPoPValidationResult {
  valid: boolean;
  error?: string;
  error_description?: string;
  jwk?: {
    kty: string;
    n?: string;
    e?: string;
    crv?: string;
    x?: string;
    y?: string;
  };
  jkt?: string; // JWK Thumbprint (SHA-256, base64url-encoded)
}

/**
 * Device Authorization Request
 * RFC 8628: OAuth 2.0 Device Authorization Grant
 * https://datatracker.ietf.org/doc/html/rfc8628#section-3.1
 */
export interface DeviceAuthorizationRequest {
  client_id: string;
  scope?: string;
}

/**
 * Device Authorization Response
 * RFC 8628: OAuth 2.0 Device Authorization Grant
 * https://datatracker.ietf.org/doc/html/rfc8628#section-3.2
 */
export interface DeviceAuthorizationResponse {
  device_code: string; // Unique device verification code
  user_code: string; // End-user verification code (human-readable; format set by device_flow.user_code_*)
  verification_uri: string; // End-user verification URI
  verification_uri_complete?: string; // Verification URI with user_code included
  expires_in: number; // Lifetime in seconds (typically 300-600)
  interval?: number; // Minimum polling interval in seconds (default 5)
}

/**
 * Device Code Metadata
 * Internal storage for device authorization flow
 */
export interface DeviceCodeMetadata {
  tenant_id?: string;
  device_code: string;
  user_code: string;
  client_id: string;
  scope: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  created_at: number;
  expires_at: number;
  last_poll_at?: number; // Last time the device polled for the token
  poll_count?: number; // Number of times the device has polled
  // Polling interval in seconds that applies now (RFC 8628 section 3.5: raised by slow_down).
  // Absent on codes stored before the interval was kept per code: the default applies.
  interval?: number;
  base_interval?: number; // Interval the code started with; written when slow_down first raises it
  max_interval?: number; // Highest interval slow_down can raise this code to (device_flow.max_interval when it was issued)
  slow_down_increment?: number; // Seconds one slow_down adds to the interval (device_flow.slow_down_increment when it was issued)
  max_poll_count?: number; // Configured poll count, a floor (device_flow.max_poll_count when it was issued)
  user_id?: string; // Set when user approves the device
  sub?: string; // Subject (user identifier) - set when approved
  consent_generation?: number; // The user's consent withdrawal generation at approval
  // Token issuance tracking (RFC 8628 token replay prevention)
  token_issued?: boolean; // True if tokens have been issued
  token_issued_at?: number; // Timestamp when tokens were issued
}

/**
 * CIBA (Client Initiated Backchannel Authentication) Request
 * OpenID Connect CIBA Flow Core 1.0
 * https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html
 */
export interface CIBAAuthenticationRequest {
  scope: string;
  client_notification_token?: string; // Required for ping and push modes
  acr_values?: string;
  login_hint_token?: string; // JWT containing login hint
  id_token_hint?: string; // Previously issued ID token
  login_hint?: string; // Email, phone, or other identifier
  binding_message?: string; // Human-readable message to display to user
  user_code?: string; // Optional code for user to verify
  requested_expiry?: number; // Requested expiry time in seconds
}

/**
 * CIBA Authentication Response
 * https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#auth_response
 */
export interface CIBAAuthenticationResponse {
  auth_req_id: string; // Unique authentication request identifier
  expires_in: number; // Lifetime in seconds
  interval?: number; // Minimum polling interval in seconds (poll mode only)
}

/**
 * CIBA Request Metadata
 * Internal storage for CIBA authentication flow
 */
export interface CIBARequestMetadata {
  tenant_id?: string;
  auth_req_id: string; // Unique authentication request identifier
  client_id: string;
  scope: string;
  login_hint?: string; // Email, phone, or other user identifier
  login_hint_token?: string; // JWT containing login hint
  id_token_hint?: string; // Previously issued ID token
  binding_message?: string; // Message to display to user
  user_code?: string; // Optional verification code
  acr_values?: string; // Requested Authentication Context Class Reference values
  requested_expiry?: number; // Client-requested expiry time
  status: 'pending' | 'approved' | 'denied' | 'expired';
  delivery_mode: 'poll' | 'ping' | 'push'; // Token delivery mode
  client_notification_token?: string; // For ping/push modes
  client_notification_endpoint?: string; // Callback URL for ping/push modes
  created_at: number;
  expires_at: number;
  last_poll_at?: number; // Last time client polled for the token
  poll_count?: number; // Number of times client has polled
  interval: number; // Minimum polling interval in seconds (raised by slow_down, CIBA Core section 11)
  base_interval?: number; // Interval the request started with; written when slow_down first raises it
  max_interval?: number; // Highest interval slow_down can raise this request to (ciba.max_interval when it was made)
  slow_down_increment?: number; // Seconds one slow_down adds to the interval (ciba.slow_down_increment when it was made)
  max_poll_count?: number; // Configured poll count, a floor (ciba.max_poll_count when it was made)
  user_id?: string; // Set when user approves the request
  sub?: string; // Subject (user identifier) - set when approved
  nonce?: string; // Nonce for ID token (optional)
  authenticated_acr?: string; // Authentication context established by the approval step
  consent_generation?: number; // The user's consent withdrawal generation at approval
  // Token issuance tracking
  token_issued?: boolean; // True if tokens have been issued
  token_issued_at?: number; // Timestamp when tokens were issued
  // Subject ID resolved from JWT hints (id_token_hint or login_hint_token)
  resolved_subject_id?: string;
}

/**
 * CIBA Request Row from D1 Database
 * SQLite stores booleans as integers (0 or 1), so we need a separate type
 * for data coming directly from the database
 */
export interface CIBARequestRow extends Omit<CIBARequestMetadata, 'token_issued'> {
  token_issued: number; // SQLite boolean: 0 = false, 1 = true
}

// =============================================================================
// RFC 8693: OAuth 2.0 Token Exchange
// =============================================================================

/**
 * Token Type URN values for Token Exchange
 * https://datatracker.ietf.org/doc/html/rfc8693#section-3
 */
export type TokenTypeURN =
  | 'urn:ietf:params:oauth:token-type:access_token'
  | 'urn:ietf:params:oauth:token-type:refresh_token'
  | 'urn:ietf:params:oauth:token-type:id_token'
  | 'urn:ietf:params:oauth:token-type:id-jag'; // ID-JAG (draft-ietf-oauth-identity-assertion-authz-grant)

/**
 * Token Exchange Request Parameters
 * https://datatracker.ietf.org/doc/html/rfc8693#section-2.1
 */
export interface TokenExchangeRequest {
  grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange';
  /** REQUIRED - The token to be exchanged */
  subject_token: string;
  /** REQUIRED - The type of the subject_token */
  subject_token_type: TokenTypeURN;
  /** OPTIONAL - Token representing the actor (for delegation) */
  actor_token?: string;
  /** OPTIONAL - The type of the actor_token */
  actor_token_type?: TokenTypeURN;
  /** OPTIONAL - URI of the target resource server */
  resource?: string;
  /** OPTIONAL - Intended audience of the token */
  audience?: string;
  /** OPTIONAL - Requested scope for the new token */
  scope?: string;
  /** OPTIONAL - Requested token type for the response */
  requested_token_type?: TokenTypeURN;
}

/**
 * Token Exchange Response
 * https://datatracker.ietf.org/doc/html/rfc8693#section-2.2
 */
export interface TokenExchangeResponse {
  /** The newly issued token */
  access_token: string;
  /** The type of token issued */
  issued_token_type: TokenTypeURN;
  /** Token type (Bearer or DPoP) */
  token_type: 'Bearer' | 'DPoP';
  /** Token expiration in seconds */
  expires_in: number;
  /** Granted scope (may be subset of requested) */
  scope?: string;
  /** Refresh token (only if requested and permitted) */
  refresh_token?: string;
}

/**
 * Actor Claim (act) for delegation chain
 * https://datatracker.ietf.org/doc/html/rfc8693#section-4.1
 */
export interface ActClaim {
  /** Subject of the actor */
  sub: string;
  /** Client ID of the actor (optional but recommended) */
  client_id?: string;
  /** Nested actor claim (for multi-hop delegation, max 2 levels in Authrim) */
  act?: ActClaim;
}

/**
 * Delegation Mode for Token Exchange
 * - 'none': Token Exchange disabled
 * - 'delegation': act claim included (default, recommended)
 * - 'impersonation': act claim omitted (requires enhanced audit logging)
 */
export type DelegationMode = 'none' | 'delegation' | 'impersonation';

// =============================================================================
// RFC 6749 Section 4.4: Client Credentials Grant
// =============================================================================

/**
 * Client Credentials Request Parameters
 * https://datatracker.ietf.org/doc/html/rfc6749#section-4.4.2
 */
export interface ClientCredentialsRequest {
  grant_type: 'client_credentials';
  /** OPTIONAL - Requested scope */
  scope?: string;
  /** OPTIONAL - Target audience for the token */
  audience?: string;
}

/**
 * Client Credentials Response
 * https://datatracker.ietf.org/doc/html/rfc6749#section-4.4.3
 * Note: Does NOT include refresh_token (per RFC 6749)
 */
export interface ClientCredentialsResponse {
  access_token: string;
  token_type: 'Bearer' | 'DPoP';
  expires_in: number;
  scope?: string;
}

// =============================================================================
// OIDC Native SSO 1.0 (draft-07)
// https://openid.net/specs/openid-connect-native-sso-1_0.html
// =============================================================================

/**
 * Native SSO Token Type URN
 * Used as actor_token_type in Token Exchange for Native SSO flow
 */
export const DEVICE_SECRET_TOKEN_TYPE = 'urn:openid:params:token-type:device-secret' as const;

/**
 * Extended Token Type URN including Native SSO device-secret
 */
export type NativeSSOTokenTypeURN = TokenTypeURN | typeof DEVICE_SECRET_TOKEN_TYPE;

/**
 * Device Secret Entity
 *
 * Represents a device secret stored in the database.
 * Non-PII data: only secret_hash is stored, no personal information.
 *
 * @see migrations/core/d1/001_0_4_0_core_baseline.sql
 */
export interface DeviceSecret {
  /** Primary key (UUID) */
  id: string;
  /** Canonical server-assigned installation identifier. Falls back to id for legacy rows. */
  installation_id?: string;
  /** Tenant ID (multi-tenancy support) */
  tenant_id: string;
  /** Client that owns this installation/device secret. */
  client_id?: string;
  /** Trust group boundary for cross-client Native SSO inventory. */
  trust_group_id?: string;
  /** Source installation id when this record was derived through cross-client Native SSO. */
  source_installation_id?: string;
  /** Source client id when this record was derived through cross-client Native SSO. */
  source_client_id?: string;
  /** User ID this device secret belongs to */
  user_id: string;
  /** Session ID (for logout propagation) */
  session_id: string;
  /** SHA-256 hash of the raw device secret */
  secret_hash: string;
  /** Device name (optional, for admin visibility) */
  device_name?: string;
  /** Device platform */
  device_platform?: 'ios' | 'android' | 'macos' | 'windows' | 'other';
  /** Created timestamp (ms) */
  created_at: number;
  /** Updated timestamp (ms) */
  updated_at: number;
  /** Expiration timestamp (ms) */
  expires_at: number;
  /** Last used timestamp (ms) */
  last_used_at?: number;
  /** Usage count (for anomaly detection) */
  use_count: number;
  /** Revocation timestamp (ms) */
  revoked_at?: number;
  /** Revocation reason */
  revoke_reason?: string;
  /** Soft delete flag (1 = active, 0 = deleted) */
  is_active: number;
}

/**
 * Canonical Native SSO device installation.
 *
 * This is the public inventory unit exposed through Phase 1 `/me/devices`.
 * A device_secret may point at this record, but cross-client Native SSO can
 * create target-side installations that do not own a new device_secret.
 */
export interface DeviceInstallation {
  /** Public server-assigned installation identifier. */
  id: string;
  /** Tenant ID (multi-tenancy support). */
  tenant_id: string;
  /** User ID this installation belongs to. */
  user_id: string;
  /** Client that owns this canonical installation. */
  client_id?: string;
  /** Explicit trust group boundary for cross-client Native SSO. */
  trust_group_id?: string;
  /** Source installation id when derived through cross-client Native SSO. */
  source_installation_id?: string;
  /** Source client id when derived through cross-client Native SSO. */
  source_client_id?: string;
  /** Device secret row currently linked to this installation, when any. */
  linked_device_secret_id?: string;
  /** Session ID used for current-device binding and logout propagation. */
  session_id?: string;
  /** User-defined display name for self-service inventory. */
  display_name?: string;
  /** Device platform. */
  device_platform?: 'ios' | 'android' | 'macos' | 'windows' | 'other';
  /** Created timestamp (ms). */
  created_at: number;
  /** Updated timestamp (ms). */
  updated_at: number;
  /** Last-seen timestamp (ms). */
  last_seen_at?: number;
  /** Revocation/unlink timestamp (ms). */
  revoked_at?: number;
  /** Revocation/unlink reason. */
  revoke_reason?: string;
  /** Soft delete flag (1 = active, 0 = deleted). */
  is_active: number;
}

/**
 * Canonical device installation creation input.
 */
export interface CreateDeviceInstallationInput {
  /** Explicit id for lazy migration; generated when omitted. */
  id?: string;
  /** Tenant ID (defaults to 'default'). */
  tenant_id?: string;
  /** User ID. */
  user_id: string;
  /** Owning client id. */
  client_id?: string;
  /** Explicit trust group boundary. */
  trust_group_id?: string;
  /** Source installation id for cross-client Native SSO derived records. */
  source_installation_id?: string;
  /** Source client id for cross-client Native SSO derived records. */
  source_client_id?: string;
  /** Linked device_secret row id, when any. */
  linked_device_secret_id?: string;
  /** Session ID, when known. */
  session_id?: string;
  /** User-defined display name. */
  display_name?: string;
  /** Device platform. */
  device_platform?: 'ios' | 'android' | 'macos' | 'windows' | 'other';
  /** Last-seen timestamp (ms). */
  last_seen_at?: number;
}

/**
 * Device Secret Validation Result
 *
 * Detailed error reasons for better SDK/Admin UX.
 * validateAndUse() accepts raw device secret and hashes internally.
 */
export type DeviceSecretValidationResult =
  | { ok: true; entity: DeviceSecret }
  | {
      ok: false;
      reason: 'expired' | 'revoked' | 'mismatch' | 'not_found' | 'limit_exceeded';
    };

/**
 * Device Secret Creation Input
 */
export interface CreateDeviceSecretInput {
  /** User ID */
  user_id: string;
  /** Session ID */
  session_id: string;
  /** Tenant ID (defaults to 'default') */
  tenant_id?: string;
  /** Client that owns this installation/device secret. */
  client_id?: string;
  /** Trust group boundary for cross-client Native SSO inventory. */
  trust_group_id?: string;
  /** Existing installation id to link, primarily for migration/rotation. */
  installation_id?: string;
  /** Source installation id for cross-client Native SSO derived records. */
  source_installation_id?: string;
  /** Source client id for cross-client Native SSO derived records. */
  source_client_id?: string;
  /** Device name (optional) */
  device_name?: string;
  /** Device platform (optional) */
  device_platform?: 'ios' | 'android' | 'macos' | 'windows' | 'other';
  /** TTL in milliseconds (defaults to 30 days) */
  ttl_ms?: number;
}

/**
 * Native SSO Token Response Extension
 *
 * Extends TokenResponse with device_secret for Native SSO.
 * device_secret is only returned on initial authentication (Authorization Code Grant).
 */
export interface NativeSSOTokenResponse extends TokenResponse {
  /**
   * Device secret for Native SSO (only on initial auth).
   * Store in iOS Keychain / Android Keystore.
   */
  device_secret?: string;
  /** Canonical installation identifier associated with the device_secret. */
  installation_id?: string;
  /** Client receiving the Native SSO token response. */
  client_id?: string;
  /** Canonical device platform. */
  platform?: 'ios' | 'android' | 'macos' | 'windows' | 'other' | 'unknown';
  /** User-defined device display name, or empty string when unset. */
  display_name?: string;
  /** Server-generated fallback display name when display_name is empty. */
  fallback_display_name?: string;
  /** Last-seen timestamp as UTC RFC3339 string. */
  last_seen_at?: string;
  /** Last-seen timestamp as Unix epoch seconds. */
  last_seen_at_unix?: number;
  /** App display name, omitted when it cannot be resolved. */
  app_display_name?: string;
}
