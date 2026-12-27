/**
 * Security Settings Category
 *
 * Settings related to security policies and features.
 * API: GET/PATCH /api/admin/tenants/:tenantId/settings/security
 * Config Level: tenant
 */

import type { CategoryMeta, SettingMeta } from '../../utils/settings-manager';

/**
 * Security Settings Interface
 */
export interface SecuritySettings {
  // FAPI Settings
  'security.fapi_enabled': boolean;
  'security.fapi_strict_dpop': boolean;
  'security.fapi_allow_public_clients': boolean;

  // DPoP Settings
  'security.dpop_bound_access_tokens': boolean;
  'security.dpop_nonce_enabled': boolean;
  'security.dpop_nonce_resource_overrides': Record<string, boolean>;

  // Admin step-up
  'security.admin_step_up_enforced': boolean;
  'security.admin_step_up_overrides': Record<string, 'L1' | 'L2' | 'L3'>;
  'security.admin_step_up_l3_applies_to_roles': string[];
  'security.admin_step_up_l3_include_top_rank': boolean;
  'security.admin_step_up_l3_approver_rank': 'higher_only' | 'peers_allowed';
  'security.admin_step_up_l3_approver_scope': 'tenant' | 'operator_groups';
  'security.admin_step_up_l3_request_ttl_seconds': number;
  'security.admin_step_up_l3_approval_use_window_seconds': number;
  'security.admin_step_up_l3_max_open_requests': number;
  'security.admin_second_factor_allowed_kinds': Array<'hardware' | 'totp'>;
  'security.admin_keyring_dc_api': boolean;
  'security.admin_sign_in_methods': Array<'passkey' | 'vc'>;
  'security.admin_last_resort_reenroll_window_seconds': number;

  // OAuth Security Requirements
  'security.pkce_required': boolean;
  'security.par_required': boolean;
  'security.https_redirect_only': boolean;

  // Request Object Requirements
  'security.require_signed_request_object': boolean;
  'security.require_encrypted_request_object': boolean;

  // Redirect Safety
  'security.trusted_redirect_origins': string;
  'security.allow_unsigned_request_object': boolean;
  'security.dpop_required': 'with_fapi' | 'always' | 'never';
  'security.fapi_client_assertion_audience': 'endpoint_or_issuer' | 'issuer';
  'security.fapi_require_private_key_jwt': boolean;
  'security.fapi_message_signing_enabled': boolean;
  'security.require_jarm': boolean;
  'security.request_object_signing_algs': string;
  'security.authorization_signing_algs': string;
  'security.default_authorization_signing_alg': 'RS256' | 'ES256' | 'PS256';
  'security.request_object_max_age_seconds': number;
  'security.request_object_max_lifetime_seconds': number;
  'security.request_object_clock_skew_seconds': number;
}

/**
 * Security Settings Metadata
 */
export const SECURITY_SETTINGS_META: Record<keyof SecuritySettings, SettingMeta> = {
  // FAPI Settings
  'security.fapi_enabled': {
    key: 'security.fapi_enabled',
    type: 'boolean',
    default: false,
    label: 'FAPI Mode',
    description:
      'Enable the FAPI 2.0 Security Profile. Requests it does not allow, such as authorization requests without PAR, are refused, so apps that do not support FAPI may stop working. Discovery keeps working as the specification describes.',
    visibility: 'public',
  },
  'security.fapi_strict_dpop': {
    key: 'security.fapi_strict_dpop',
    type: 'boolean',
    default: true,
    label: 'FAPI Strict DPoP',
    description: 'Require DPoP for all FAPI requests',
    visibility: 'public',
    dependsOn: [{ key: 'security.fapi_enabled', value: true }],
  },
  'security.fapi_allow_public_clients': {
    key: 'security.fapi_allow_public_clients',
    type: 'boolean',
    // Allowed unless set otherwise, as FAPI mode has always behaved.
    default: true,
    envKey: 'FAPI_ALLOW_PUBLIC_CLIENTS',
    // As authorization reads it: anything but 'false' (or '0') allows.
    envBoolean: 'unless-false',
    label: 'FAPI Allow Public Clients',
    description: 'Allow public clients in FAPI mode (not recommended)',
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_enabled', value: true }],
  },

  // DPoP Settings
  'security.dpop_bound_access_tokens': {
    key: 'security.dpop_bound_access_tokens',
    // Per tenant (or app) only, as before the category had platform values.
    scopes: ['tenant', 'client'],
    type: 'boolean',
    default: false,
    envKey: 'DPOP_BOUND_ACCESS_TOKENS',
    label: 'DPoP Bound Tokens',
    description:
      "Require a DPoP proof at the token endpoint, so every access token is DPoP-bound (RFC 9449). An app can turn it on as well, but cannot waive the tenant's requirement. Authorization requests are not affected. security.dpop_required governs DPoP under FAPI",
    visibility: 'public',
  },
  'security.dpop_nonce_enabled': {
    key: 'security.dpop_nonce_enabled',
    type: 'boolean',
    default: true,
    label: 'DPoP Nonce Required',
    description: 'Require server-provided nonce in DPoP proofs',
    visibility: 'public',
  },
  'security.dpop_nonce_resource_overrides': {
    key: 'security.dpop_nonce_resource_overrides',
    type: 'json',
    default: {},
    label: 'DPoP Nonce by Resource',
    description:
      'Whether the token endpoint asks for a DPoP nonce, by resource URI (true or false); these go before DPoP Nonce Required',
    visibility: 'admin',
  },

  // Admin step-up
  'security.admin_step_up_enforced': {
    key: 'security.admin_step_up_enforced',
    // One switch for the whole deployment: a tenant cannot opt out of the protection.
    scopes: ['platform'],
    type: 'boolean',
    default: true,
    envKey: 'ADMIN_STEP_UP_ENFORCED',
    envBoolean: 'unless-exactly-false',
    label: 'Enforce Admin Step-up',
    description:
      'Whether sensitive admin operations require a recent passkey (L1) or a passkey and second factor (L2). Turn off only for a migration; turning it off itself requires L2, and the second-factor operations stay protected',
    visibility: 'admin',
  },
  'security.admin_keyring_dc_api': {
    key: 'security.admin_keyring_dc_api',
    // The browsers and the wallet must support it: one switch for the whole deployment.
    scopes: ['platform'],
    type: 'boolean',
    default: false,
    envKey: 'ADMIN_KEYRING_DC_API',
    envBoolean: 'exactly-true',
    label: 'Keyring through the Digital Credentials API',
    description:
      'Let admins present their Keyring credential through the browser (Digital Credentials API, OpenID4VP) instead of a QR code, where the browser supports it. The browser binds the answer to the console origin. Off until the wallet supports it',
    visibility: 'admin',
  },
  'security.admin_sign_in_methods': {
    key: 'security.admin_sign_in_methods',
    // One list for the whole deployment: the console's sign-in page is the same on every host.
    scopes: ['platform'],
    type: 'json',
    default: ['passkey'],
    envKey: 'ADMIN_SIGN_IN_METHODS',
    label: 'Admin Sign-in Methods',
    description:
      'Which ways an administrator can sign in to the console: passkey is always there; vc adds signing in by presenting the admin credential from a wallet (the console shows the wallet button and the sign-in endpoints accept it). A value that is not a valid list reads as passkey only',
    visibility: 'admin',
  },
  'security.admin_last_resort_reenroll_window_seconds': {
    key: 'security.admin_last_resort_reenroll_window_seconds',
    // Set by whoever runs the platform: the last-resort recovery acts across tenants.
    scopes: ['platform'],
    type: 'number',
    default: 86400,
    envKey: 'ADMIN_LAST_RESORT_REENROLL_WINDOW_SECONDS',
    // A malformed or out-of-range value falls back to the default rather than to a long window.
    envNumber: 'strict-in-range',
    label: 'Last-resort Re-enrolment Window',
    description:
      'After the last-resort recovery (setup tool, Cloudflare authority) revoked an admin’s second factors, how long they may register a first one again with a fresh passkey alone',
    unit: 'seconds',
    min: 900,
    max: 259200,
    integer: true,
    visibility: 'admin',
  },
  'security.admin_step_up_overrides': {
    key: 'security.admin_step_up_overrides',
    // Per tenant: a platform value would be replaced, not added to, by a tenant's own map.
    scopes: ['tenant'],
    type: 'json',
    default: {},
    label: 'Admin Step-up Levels',
    description:
      'Raise the re-authentication an admin operation needs, by operation (L1: a recent passkey; L2: a recent passkey and second factor; L3: L2 and the approval of another admin). An operation cannot be set below its built-in level',
    visibility: 'admin',
  },
  'security.admin_step_up_l3_applies_to_roles': {
    key: 'security.admin_step_up_l3_applies_to_roles',
    // Per tenant: which of its admins need a second person is the tenant's own decision.
    scopes: ['tenant'],
    type: 'json',
    default: ['*'],
    label: 'Two-person Approval Roles',
    description:
      'The admin roles whose operations need the approval of another admin where the operation is raised to L3: role names, or * for every role',
    visibility: 'admin',
  },
  'security.admin_step_up_l3_include_top_rank': {
    key: 'security.admin_step_up_l3_include_top_rank',
    scopes: ['tenant'],
    type: 'boolean',
    default: false,
    label: 'Two-person Approval for the Highest Rank',
    description:
      "Whether L3 also applies to the admins of the tenant's highest rank, who then need the approval of another admin of that rank. Off, they go ahead at L2",
    visibility: 'admin',
  },
  'security.admin_step_up_l3_approver_rank': {
    key: 'security.admin_step_up_l3_approver_rank',
    scopes: ['tenant'],
    type: 'enum',
    enum: ['higher_only', 'peers_allowed'],
    default: 'higher_only',
    label: 'Two-person Approval Approver Rank',
    description:
      "Who may approve an L3 operation: only an admin who ranks higher than the operator, or one of the same rank too. An operator of the tenant's highest rank can always be approved by another of that rank",
    visibility: 'admin',
  },
  'security.admin_step_up_l3_approver_scope': {
    key: 'security.admin_step_up_l3_approver_scope',
    scopes: ['tenant'],
    type: 'enum',
    enum: ['tenant', 'operator_groups'],
    default: 'tenant',
    label: 'Two-person Approval Approver Range',
    description:
      "Where the approver of an L3 operation comes from: the whole tenant, or an admin group the operator belongs to. Admins of the tenant's highest rank can always approve",
    visibility: 'admin',
  },
  'security.admin_step_up_l3_request_ttl_seconds': {
    key: 'security.admin_step_up_l3_request_ttl_seconds',
    // A malformed or out-of-range value falls back to the default rather than to a long lifetime.
    scopes: ['platform', 'tenant'],
    type: 'number',
    default: 3600,
    envKey: 'ADMIN_STEP_UP_L3_REQUEST_TTL_SECONDS',
    envNumber: 'strict-in-range',
    label: 'Two-person Approval Request Lifetime',
    description: 'How long a request for the approval of an L3 operation stays open',
    unit: 'seconds',
    min: 300,
    max: 86400,
    integer: true,
    visibility: 'admin',
  },
  'security.admin_step_up_l3_approval_use_window_seconds': {
    key: 'security.admin_step_up_l3_approval_use_window_seconds',
    scopes: ['platform', 'tenant'],
    type: 'number',
    default: 900,
    envKey: 'ADMIN_STEP_UP_L3_APPROVAL_USE_WINDOW_SECONDS',
    envNumber: 'strict-in-range',
    label: 'Two-person Approval Use Window',
    description: 'How long after an L3 operation was approved the operator may still carry it out',
    unit: 'seconds',
    min: 60,
    max: 3600,
    integer: true,
    visibility: 'admin',
  },
  'security.admin_step_up_l3_max_open_requests': {
    key: 'security.admin_step_up_l3_max_open_requests',
    scopes: ['platform', 'tenant'],
    type: 'number',
    default: 3,
    envKey: 'ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS',
    envNumber: 'strict-in-range',
    label: 'Two-person Approval Open Requests',
    description:
      'How many requests for the approval of an L3 operation one admin may have open at a time in a tenant',
    min: 1,
    max: 20,
    integer: true,
    visibility: 'admin',
  },
  'security.admin_second_factor_allowed_kinds': {
    key: 'security.admin_second_factor_allowed_kinds',
    // A tenant sets its own list. The platform's (or the deployment's, from the environment
    // variable) is the default for every tenant that sets none, so authenticator apps can be
    // allowed everywhere at once. A tenant's own list replaces it, it is not added to it.
    scopes: ['platform', 'tenant'],
    type: 'json',
    default: ['hardware'],
    envKey: 'ADMIN_SECOND_FACTOR_ALLOWED_KINDS',
    label: 'Admin Second Factor Kinds',
    description:
      'Which kinds of second factor satisfy L2 for admins: hardware (a security key or Keyring) is always allowed; totp adds authenticator apps, which are weaker because a person can be tricked into typing the code. Set at the platform it applies to every tenant that sets none of its own',
    visibility: 'admin',
  },

  // OAuth Security Requirements (canonical location - oauth.ts redirects here)
  'security.pkce_required': {
    key: 'security.pkce_required',
    // Per tenant (or app) only, as before the category had platform values.
    scopes: ['tenant', 'client'],
    type: 'boolean',
    default: false,
    envKey: 'SECURITY_PKCE_REQUIRED',
    label: 'PKCE Required',
    description:
      "Require PKCE (S256) for every authorization code request. An app can require it as well, but cannot waive the tenant's requirement",
    visibility: 'public',
  },
  'security.par_required': {
    key: 'security.par_required',
    type: 'boolean',
    default: false,
    label: 'PAR Required',
    description: 'Require Pushed Authorization Requests (FAPI mode always requires them)',
    visibility: 'public',
  },
  'security.https_redirect_only': {
    key: 'security.https_redirect_only',
    // Per tenant (or app) only, as before the category had platform values.
    scopes: ['tenant', 'client'],
    type: 'boolean',
    default: true,
    envKey: 'HTTPS_REDIRECT_ONLY',
    label: 'HTTPS Redirect Only',
    description:
      "Allow only HTTPS redirect URIs, except a native app's loopback (RFC 8252). Off: a web app may also use http on a loopback host (development). An app can keep HTTPS only where the tenant allows http",
    visibility: 'admin',
  },

  // Request Object Requirements
  'security.require_signed_request_object': {
    key: 'security.require_signed_request_object',
    type: 'boolean',
    default: false,
    label: 'Signed Request Required',
    description: 'Require signed request objects (JAR)',
    visibility: 'admin',
  },
  'security.require_encrypted_request_object': {
    key: 'security.require_encrypted_request_object',
    // Per tenant (or app) only, as before the category had platform values.
    scopes: ['tenant', 'client'],
    type: 'boolean',
    default: false,
    envKey: 'REQUIRE_ENCRYPTED_REQUEST_OBJECT',
    label: 'Encrypted Request Required',
    description:
      "Require every authorization request to come as a request object encrypted to the tenant (RFC 9101): sent directly, by reference, or pushed (PAR). Apps encrypt to the request object encryption key in the tenant's JWKS (use enc, RSA-OAEP-256 or RSA-OAEP). An app can turn it on as well, but cannot waive the tenant's requirement",
    visibility: 'admin',
  },

  'security.trusted_redirect_origins': {
    key: 'security.trusted_redirect_origins',
    // Per tenant (or app) only, as before the category had platform values.
    scopes: ['tenant', 'client'],
    type: 'string',
    default: '[]',
    label: 'Trusted Redirect Origins',
    description:
      'JSON array or comma-separated list of HTTPS origins allowed for Login UI post-login redirects.',
    visibility: 'admin',
  },
  'security.allow_unsigned_request_object': {
    key: 'security.allow_unsigned_request_object',
    type: 'boolean',
    label: 'Allow Unsigned Request Objects',
    description: "Accept request objects signed with alg 'none' outside production (testing only)",
    visibility: 'admin',
    default: false,
  },
  'security.dpop_required': {
    key: 'security.dpop_required',
    type: 'enum',
    enum: ['with_fapi', 'always', 'never'],
    label: 'DPoP Required',
    description: 'When the token endpoint requires DPoP: in FAPI mode, always, or never',
    visibility: 'admin',
    default: 'with_fapi',
  },
  'security.fapi_client_assertion_audience': {
    key: 'security.fapi_client_assertion_audience',
    type: 'enum',
    enum: ['endpoint_or_issuer', 'issuer'],
    label: 'Client Assertion Audience',
    description:
      'Audiences accepted in client assertions at PAR: the endpoint or issuer, or the issuer only (FAPI 2.0)',
    visibility: 'admin',
    default: 'endpoint_or_issuer',
  },
  'security.fapi_require_private_key_jwt': {
    key: 'security.fapi_require_private_key_jwt',
    type: 'boolean',
    label: 'FAPI Requires private_key_jwt',
    description: 'In FAPI mode, require private_key_jwt client authentication at PAR',
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_enabled', value: true }],
    default: true,
  },
  'security.fapi_message_signing_enabled': {
    key: 'security.fapi_message_signing_enabled',
    type: 'boolean',
    label: 'FAPI Message Signing',
    description:
      'Apply the FAPI 2.0 Message Signing profile (request object and authorization response signing)',
    visibility: 'admin',
    default: false,
  },
  'security.require_jarm': {
    key: 'security.require_jarm',
    type: 'boolean',
    label: 'Require JARM',
    description:
      'Require JWT-secured authorization responses (JARM), with or without message signing',
    visibility: 'admin',
    default: false,
  },
  'security.request_object_signing_algs': {
    key: 'security.request_object_signing_algs',
    type: 'string',
    label: 'Request Object Algorithms',
    description: 'Comma-separated algorithms accepted for request objects under message signing',
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_message_signing_enabled', value: true }],
    default: 'ES256,PS256,EdDSA',
  },
  'security.authorization_signing_algs': {
    key: 'security.authorization_signing_algs',
    type: 'string',
    label: 'Authorization Response Algorithms',
    description:
      'Comma-separated algorithms allowed for signed authorization responses under message signing; empty allows any the client registered (discovery advertises ES256)',
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_message_signing_enabled', value: true }],
    // None: authorization has never limited it unless a list was saved.
    default: '',
  },
  'security.default_authorization_signing_alg': {
    key: 'security.default_authorization_signing_alg',
    type: 'enum',
    enum: ['RS256', 'ES256', 'PS256'],
    label: 'Default Authorization Response Algorithm',
    description: 'Algorithm for signed authorization responses when the client registered none',
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_message_signing_enabled', value: true }],
    default: 'RS256',
  },
  'security.request_object_max_age_seconds': {
    key: 'security.request_object_max_age_seconds',
    type: 'number',
    label: 'Request Object Max Age',
    description: 'How far in the past a request object nbf may be under message signing',
    unit: 'seconds',
    min: 1,
    max: 86400,
    integer: true,
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_message_signing_enabled', value: true }],
    default: 3600,
  },
  'security.request_object_max_lifetime_seconds': {
    key: 'security.request_object_max_lifetime_seconds',
    type: 'number',
    label: 'Request Object Max Lifetime',
    description: 'Longest exp - nbf of a request object under message signing',
    unit: 'seconds',
    min: 1,
    max: 86400,
    integer: true,
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_message_signing_enabled', value: true }],
    default: 3600,
  },
  'security.request_object_clock_skew_seconds': {
    key: 'security.request_object_clock_skew_seconds',
    type: 'number',
    label: 'Request Object Clock Skew',
    description: 'Clock tolerance for request object time claims under message signing',
    unit: 'seconds',
    min: 0,
    max: 600,
    integer: true,
    visibility: 'admin',
    dependsOn: [{ key: 'security.fapi_message_signing_enabled', value: true }],
    default: 10,
  },
};

/**
 * Security Category Metadata
 */
export const SECURITY_CATEGORY_META: CategoryMeta = {
  category: 'security',
  label: 'Security',
  description: 'Security policies and feature flags',
  settings: SECURITY_SETTINGS_META,
};

/**
 * Default Security settings values
 */
export const SECURITY_DEFAULTS: SecuritySettings = {
  'security.fapi_enabled': false,
  'security.fapi_strict_dpop': true,
  'security.fapi_allow_public_clients': true,
  'security.dpop_bound_access_tokens': false,
  'security.dpop_nonce_enabled': true,
  'security.dpop_nonce_resource_overrides': {},
  'security.admin_step_up_enforced': true,
  'security.admin_step_up_overrides': {},
  'security.admin_step_up_l3_applies_to_roles': ['*'],
  'security.admin_step_up_l3_include_top_rank': false,
  'security.admin_step_up_l3_approver_rank': 'higher_only',
  'security.admin_step_up_l3_approver_scope': 'tenant',
  'security.admin_step_up_l3_request_ttl_seconds': 3600,
  'security.admin_step_up_l3_approval_use_window_seconds': 900,
  'security.admin_step_up_l3_max_open_requests': 3,
  'security.admin_second_factor_allowed_kinds': ['hardware'],
  'security.admin_keyring_dc_api': false,
  'security.admin_sign_in_methods': ['passkey'],
  'security.admin_last_resort_reenroll_window_seconds': 86400,
  // New settings
  'security.pkce_required': false,
  'security.par_required': false,
  'security.https_redirect_only': true,
  'security.require_signed_request_object': false,
  'security.require_encrypted_request_object': false,
  'security.trusted_redirect_origins': '[]',
  'security.allow_unsigned_request_object': false,
  'security.dpop_required': 'with_fapi',
  'security.fapi_client_assertion_audience': 'endpoint_or_issuer',
  'security.fapi_require_private_key_jwt': true,
  'security.fapi_message_signing_enabled': false,
  'security.require_jarm': false,
  'security.request_object_signing_algs': 'ES256,PS256,EdDSA',
  'security.authorization_signing_algs': '',
  'security.default_authorization_signing_alg': 'RS256',
  'security.request_object_max_age_seconds': 3600,
  'security.request_object_max_lifetime_seconds': 3600,
  'security.request_object_clock_skew_seconds': 10,
};
