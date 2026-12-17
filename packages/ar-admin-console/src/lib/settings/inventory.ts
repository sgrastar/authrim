/**
 * Where every Settings API setting will live: the draft placement of the settings not yet on a
 * built page. A built page's placement (`placement.ts`, SETTINGS_PAGES) is the final word for
 * its settings; this file holds the rest, so that all of them have a place before their pages
 * are built. `placement.test.ts` checks that every setting of every category is placed exactly
 * once, here or on a built page.
 *
 * Reviewed in Storybook (Pages › Settings map). Section names here are working English names;
 * a page gets translated names when it is built and its settings move to SETTINGS_PAGES.
 *
 * Depths are those of `placement.ts`: primary (on the page), advanced (under the section's
 * Advanced part), search (only through search and the all-settings list, unless set here),
 * hidden (never shown).
 */
import type { Depth } from './placement';

export interface DraftPage {
	/** `<area>/<item>` of the navigation (nav-data.ts), or a proposed new item. */
	id: string;
	/** Working name, for pages that are not in the navigation yet. */
	title?: string;
	/** Not in the navigation yet: proposed by this inventory. */
	proposed?: boolean;
	/** Where the settings are set: a tenant (inherits the platform), an app, the platform. */
	scope: 'platform' | 'tenant' | 'client';
	note?: string;
}

export interface DraftEntry {
	key: string;
	page: string;
	section: string;
	depth: Depth;
	/** The same setting under another key: one of the two should go (API clean-up). */
	duplicateOf?: string;
	note?: string;
}

export const DRAFT_PAGES: readonly DraftPage[] = [
	{ id: 'authentication/methods', scope: 'tenant', note: 'A method × use matrix (dedicated UI).' },
	{
		id: 'authentication/session-profiles',
		scope: 'tenant',
		note: 'A profile list (dedicated UI): Default is these settings of the tenant.'
	},
	{
		id: 'authentication/logout',
		scope: 'tenant',
		note: 'A built page: these are its settings not yet applied (still read from the older logout settings).'
	},
	{ id: 'authentication/social', scope: 'tenant' },
	{
		id: 'authentication/enterprise',
		scope: 'tenant',
		note: 'A built page: these are its settings not placed on it yet (the Artifact binding is not built).'
	},
	{ id: 'authentication/directory', scope: 'tenant' },
	{ id: 'authentication/protection', scope: 'tenant' },
	{
		id: 'authentication/tokens',
		title: 'App defaults',
		proposed: true,
		scope: 'tenant',
		note: 'What every app of the tenant gets unless the app overrides it (oauth and security are tenant + app categories). Under Authentication as Tokens and protocols, beside the profiles.'
	},
	{
		id: 'applications/all',
		scope: 'client',
		note: 'One app’s own settings, in the app (RP) step of its service flow. Its defaults come from App defaults.'
	},
	{ id: 'access/relationships', scope: 'tenant' },
	{ id: 'access/policies', scope: 'tenant' },
	{ id: 'access/roles', scope: 'tenant' },
	{ id: 'access/schema-setting', scope: 'tenant' },
	{
		id: 'access/mapping-sets',
		scope: 'tenant',
		note: 'The default Mapping is also set by the platform (Settings API, platform scope); a tenant value none refuses it.'
	},
	{ id: 'users/lifecycle', scope: 'tenant' },
	{ id: 'users/support', scope: 'tenant' },
	{
		id: 'customization/branding',
		scope: 'tenant',
		note: 'A built page (the theme editor, with a live preview): the look of the sign-in screens is set by applying a theme, so its values are not offered as fields.'
	},
	{
		id: 'customization/login-ui',
		scope: 'tenant',
		note: 'A built page (dedicated UI: the languages as choice grids, the lite Login UI with its own route, and the custom content blocks).'
	},
	{ id: 'customization/screens', scope: 'tenant' },
	{ id: 'customization/account-page', scope: 'tenant' },
	{
		id: 'monitoring/diagnostics',
		scope: 'tenant',
		proposed: true,
		note: 'Not in the navigation until the page exists: diagnostic logging is a tenant setting with an export and a storage test, used for support and conformance testing.'
	},
	{
		id: 'monitoring/log-settings',
		scope: 'tenant',
		proposed: true,
		note: 'Not in the navigation until the page exists: logging policies route log types to destinations with lanes and fallbacks, which only matters once external destinations are in use.'
	},
	{
		id: 'monitoring/destinations',
		scope: 'tenant',
		proposed: true,
		note: 'Not in the navigation until the page exists: the destination registry (R2, S3, HTTP sinks, collectors) that logging policies refer to; built together with them.'
	},
	{ id: 'integrations/plugins', scope: 'tenant' },
	{ id: 'settings/general', scope: 'tenant' },
	{ id: 'settings/domains', scope: 'tenant' },
	{ id: 'authentication/signing-keys', scope: 'tenant' },
	{ id: 'settings/compliance', scope: 'tenant' },
	{ id: 'monitoring/runtime', scope: 'tenant' },
	{
		id: 'settings/team',
		scope: 'tenant',
		note: 'A built page (Admin sign-in); the list of administrators is not built yet.'
	},
	{ id: 'settings/team-ip-allowlist', scope: 'tenant' },
	{ id: 'settings/credential-issuance', scope: 'tenant' },
	{ id: 'plat-tenants/discovery', scope: 'platform' },
	{
		id: 'plat-tenants/bulk-apply',
		title: 'Bulk apply',
		proposed: true,
		scope: 'platform',
		note: 'Gives the same settings to several tenants: choose the settings and tenants, preview what changes, apply, and see the result for each tenant (POST /api/admin/settings/bulk-apply). The screen is built later; these are its limits.'
	},
	{
		id: 'plat-tenants/capabilities',
		title: 'Tenant capabilities',
		proposed: true,
		scope: 'platform',
		note: 'Switches that turn a capability off for tenants (webhooks, dynamic client registration, external plugins, bulk jobs). Shown to platform administrators, who are exempt from them at the Admin API.'
	},
	{
		id: 'plat-infra/scale',
		scope: 'platform',
		note: 'Caches, retries and timeouts: technical tuning, found by search.'
	},
	{
		id: 'hidden',
		title: 'Not shown',
		scope: 'tenant',
		note: 'Deploy-time, in development, or a duplicate.'
	}
];

const entries: DraftEntry[] = [];

/** Places settings of one section, by depth; `notes` explain a judgement call. */
function place(
	page: string,
	section: string,
	groups: Partial<Record<Depth, readonly string[]>>,
	notes: Readonly<Record<string, string>> = {}
): void {
	for (const [depth, keys] of Object.entries(groups) as [Depth, readonly string[]][]) {
		for (const key of keys) entries.push({ key, page, section, depth, note: notes[key] });
	}
}

// ---------------------------------------------------------------------------------------------
// Authentication

place('authentication/session-profiles', 'Session profile', {
	primary: ['session.default_ttl', 'session.refresh_default', 'oauth.sso_enabled'],
	advanced: [
		'session.ttl.passkey',
		'session.ttl.email_code',
		'session.ttl.directory_password',
		'session.ttl.direct_auth',
		'session.ttl.did',
		'session.ttl.guest',
		'session.ttl.passkey_registration',
		'session.max_ttl'
	]
});
place('authentication/methods', 'Sign-in methods', {
	primary: [
		'authentication-methods.passkey.login_enabled',
		'authentication-methods.passkey.signup_enabled',
		'authentication-methods.email_otp.login_enabled',
		'authentication-methods.email_otp.signup_enabled',
		'authentication-methods.totp.login_enabled',
		'authentication-methods.totp.signup_enabled'
	],
	advanced: [
		'authentication-methods.passkey.reauth_enabled',
		'authentication-methods.passkey.account_link_enabled',
		'authentication-methods.email_otp.reauth_enabled',
		'authentication-methods.email_otp.account_link_enabled',
		'authentication-methods.totp.reauth_enabled',
		'authentication-methods.totp.account_link_enabled'
	],
	search: ['authentication-methods.cache_ttl']
});
place('authentication/methods', 'Decentralized identifiers (DID)', {
	primary: ['authentication-methods.did.login_enabled']
});
place('authentication/methods', 'Guests', {
	primary: ['authentication-methods.guest.login_enabled'],
	advanced: [
		'authentication-methods.email_otp.guest_upgrade_enabled',
		'authentication-methods.passkey.guest_upgrade_enabled'
	]
});
place('authentication/methods', 'Invitations', {
	primary: ['authentication-methods.invitation.email_verification']
});
place('authentication/methods', 'Sign-up', {
	primary: ['authentication-methods.signup.flow_required']
});
place('authentication/methods', 'Authenticator app (TOTP)', {
	advanced: [
		'authentication-methods.totp.preset',
		'authentication-methods.totp.requirement_policy'
	],
	search: ['authentication-methods.totp.default_acr']
});
place('authentication/methods', 'Email codes and passkeys', {
	advanced: ['credentials.email_code_ttl']
});
place(
	'authentication/methods',
	'Assurance levels',
	{
		advanced: [
			'assurance.enabled',
			'assurance.default_aal',
			'assurance.default_fal',
			'assurance.default_ial',
			'assurance.scope_aal_requirements',
			'assurance.upstream_acr_mappings',
			'assurance.outbound_acr_mappings',
			'assurance.scope_ial_requirements',
			'assurance.ial_assurance_values',
			'assurance.saml_authn_context_aal',
			'assurance.ida_profile',
			'assurance.include_in_id_token',
			'assurance.include_in_access_token',
			'assurance.fal2_requires_dpop',
			'assurance.fal3_requires_par'
		]
	},
	{
		'assurance.enabled':
			'NIST SP 800-63-4; few tenants need it, so the whole feature sits in Advanced.'
	}
);

place('authentication/social', 'Providers', {
	primary: [
		'authentication-methods.external_providers',
		'authentication-methods.external_provider_usage'
	]
});
place('authentication/social', 'Creating users on first sign-in', {
	primary: ['external_idp.jit_provisioning_enabled', 'external_idp.jit_update_on_login'],
	advanced: [
		'external_idp.jit_update_fields',
		'external_idp.jit_require_verified_email',
		'external_idp.jit_allowed_provider_ids',
		'external_idp.jit_default_role_id'
	]
});
place('authentication/social', 'Provider callbacks', {
	advanced: ['external_idp.signed_request_max_age_seconds']
});
place('authentication/social', 'Token revocation', {
	advanced: ['external_idp.token_revocation_timeout_ms']
});

place('authentication/enterprise', 'SAML', {
	advanced: ['tenant.saml_attribute_release_failure_message_mode'],
	search: ['federation.saml_artifact_ttl', 'federation.saml_artifact_resolution_timeout']
});

place('authentication/directory', 'Directory password', {
	primary: ['authentication-methods.directory_password.enabled']
});

place('authentication/protection', 'Bot protection', {
	primary: [
		'authentication-methods.human_verification.login_enabled',
		'authentication-methods.human_verification.signup_enabled'
	],
	advanced: [
		'authentication-methods.human_verification.reauth_enabled',
		'authentication-methods.human_verification.provider'
	]
});
place(
	'authentication/protection',
	'Lite Login UI proof of work',
	{
		advanced: [
			'authentication-methods.human_verification.pow_max_number',
			'authentication-methods.human_verification.pow_challenge_ttl',
			'authentication-methods.human_verification.pow_issue_per_ip_per_minute',
			'authentication-methods.human_verification.pow_issue_per_tenant_per_minute',
			'authentication-methods.human_verification.lite_txn_per_ip_per_minute',
			'authentication-methods.human_verification.lite_txn_per_tenant_per_minute',
			'authentication-methods.human_verification.lite_txn_per_browser'
		]
	},
	{
		'authentication-methods.human_verification.pow_max_number':
			'Used only while the tenant is in lite mode; provisional until measured on low-end phones.'
	}
);
place('authentication/protection', 'API rate limits', {
	advanced: [
		'rate_limit.strict',
		'rate_limit.moderate',
		'rate_limit.lenient',
		'rate_limit.public_read',
		'rate_limit.login_start',
		'rate_limit.send_challenge',
		'rate_limit.admin_write',
		'rate_limit.email_tenant_hourly_max',
		'rate_limit.email_deployment_hourly_max'
	],
	search: [
		'rate_limit.strict_window_seconds',
		'rate_limit.moderate_window_seconds',
		'rate_limit.lenient_window_seconds',
		'rate_limit.public_read_window_seconds',
		'rate_limit.login_start_window_seconds',
		'rate_limit.send_challenge_window_seconds',
		'rate_limit.loadtest',
		'rate_limit.loadtest_window_seconds',
		'rate_limit.admin_write_window_seconds'
	]
});

// ---------------------------------------------------------------------------------------------
// Applications: the tenant's defaults for every app, and one app's own settings

place('authentication/tokens', 'Authorization requests', {
	advanced: ['oauth.response_types_supported'],
	search: [
		'oauth.auth_code_ttl',
		'oauth.state_expiry',
		'oauth.nonce_expiry',
		'oauth.max_codes_per_user',
		'oauth.par_default_ttl',
		'oauth.par_fapi_ttl'
	]
});
place('authentication/tokens', 'Request objects by reference (request_uri)', {
	advanced: ['oauth.https_request_uri_enabled', 'oauth.https_request_uri_allowed_domains'],
	search: ['oauth.https_request_uri_max_size', 'oauth.https_request_uri_timeout_ms']
});
place('authentication/tokens', 'Sender-constrained tokens', {
	advanced: ['security.dpop_nonce_resource_overrides']
});
place('authentication/tokens', 'FAPI', {
	advanced: ['security.fapi_client_assertion_audience', 'security.fapi_message_signing_enabled'],
	search: [
		'security.request_object_signing_algs',
		'security.authorization_signing_algs',
		'security.default_authorization_signing_alg',
		'security.request_object_max_age_seconds',
		'security.request_object_max_lifetime_seconds',
		'security.request_object_clock_skew_seconds'
	]
});
place('authentication/tokens', 'Rich authorization requests', {
	advanced: ['feature.enable_rar']
});
place('authentication/tokens', 'Machine-to-machine (client credentials)', {
	primary: ['feature.enable_client_credentials']
});
place('authentication/tokens', 'Token exchange', {
	advanced: [
		'tokens.exchange_allowed_subject_token_types',
		'feature.enable_id_jag',
		'tokens.id_jag_allowed_issuers'
	],
	search: [
		'limits.token_exchange_max_resource_params',
		'limits.token_exchange_max_audience_params',
		'tokens.id_jag_max_token_lifetime',
		'tokens.id_jag_include_tenant_claim',
		'tokens.id_jag_require_confidential_client'
	]
});
place('authentication/tokens', 'Tokens', {
	advanced: ['oauth.userinfo_require_openid']
});
place('authentication/tokens', 'Browser apps', {
	advanced: ['tenant.browser_public_client_mode']
});
place('authentication/tokens', 'Token introspection', {
	advanced: ['tokens.introspection_strict_validation', 'tokens.introspection_expected_audience']
});
place('authentication/tokens', 'Error responses', {
	advanced: ['oauth.error_response_format', 'oauth.error_id_mode', 'oauth.error_locale']
});
place('authentication/tokens', 'Device sign-in (Device Flow)', {
	advanced: [
		'device_flow.expires_in',
		'device_flow.user_code_charset',
		'device_flow.user_code_length'
	],
	search: [
		'device_flow.poll_interval',
		'device_flow.max_poll_count',
		'device_flow.slow_down_increment',
		'device_flow.min_expires_in',
		'device_flow.max_expires_in',
		'device_flow.min_interval',
		'device_flow.max_interval'
	]
});
place('authentication/tokens', 'Backchannel sign-in (CIBA)', {
	advanced: ['ciba.expires_in', 'ciba.binding_message_required', 'ciba.user_code_enabled'],
	search: [
		'ciba.poll_interval',
		'ciba.max_poll_count',
		'ciba.slow_down_increment',
		'ciba.min_expires_in',
		'ciba.max_expires_in',
		'ciba.min_interval',
		'ciba.max_interval',
		'ciba.max_binding_message_length',
		'ciba.ping_notification_timeout_ms',
		'ciba.push_notification_timeout_ms'
	]
});
place('authentication/tokens', 'Dynamic client registration', {
	primary: ['dcr.enabled'],
	advanced: [
		'dcr.require_initial_access_token',
		'dcr.scope_restriction_enabled',
		'dcr.allow_duplicate_software_id',
		'dcr.default_audience',
		'dcr.default_resource'
	]
});
place('authentication/tokens', 'Discovery document', {
	search: [
		'discovery.claims_supported',
		'discovery.acr_values_supported',
		'oauth.token_endpoint_auth_methods_supported',
		'feature.enable_ai_scopes'
	]
});

place(
	'applications/all',
	'App: tokens and sign-in',
	{ primary: ['client.sso_enabled'] },
	{
		'client.sso_enabled':
			'Unset on most apps (DCR apps always): show the effective value and that it comes from oauth.sso_enabled, with a link. See Pages › Settings UX backlog.'
	}
);
place('applications/all', 'App: native and browser apps', {
	advanced: ['client.app_login_enabled']
});
place(
	'applications/all',
	'Verifiable credentials (issuing and verifying flows)',
	{
		primary: ['feature.enable_sd_jwt']
	},
	{
		'feature.enable_sd_jwt':
			'VC issuing and verifying are service flow connections; their tenant settings go with them.'
	}
);

// ---------------------------------------------------------------------------------------------
// Access control

// The ABAC and ReBAC switches, the verified-attributes switch, the Check API's audience and switch,
// the dynamic group freshness, the RBAC claims and the per-resource (ID-level) permissions switch
// are on Settings → Authorization (placement.ts, AUTHORIZATION). `feature.enable_abac` alone turns
// the tenant's policy rules on (there is no separate custom-rules switch).
place('access/policies', 'Policies', {
	advanced: ['feature.enable_policy_logging', 'feature.enable_policy_embedding'],
	search: [
		'limits.max_embedded_permissions',
		'limits.max_resource_permissions',
		'limits.check_api_batch_size',
		'feature.enable_ai_ephemeral_auth'
	]
});
place('access/schema-setting', 'Custom claims', {
	advanced: [
		'feature.enable_custom_claim_schemas',
		'feature.enable_custom_claim_schemas_introspection',
		'feature.enable_custom_claims'
	],
	search: ['limits.custom_claim_schemas_max_per_target', 'limits.max_custom_claims']
});

// ---------------------------------------------------------------------------------------------
// Users

place('users/lifecycle', 'Guest accounts', {
	primary: [
		'account-lifecycle.guest.deletion_enabled',
		'account-lifecycle.guest.deletion_after_days',
		'account-lifecycle.guest.upgrade_enabled',
		'account-lifecycle.guest.upgrade_hold_minutes'
	]
});
place('users/lifecycle', 'Unfinished sign-ups', {
	primary: [
		'account-lifecycle.registration.cleanup_enabled',
		'account-lifecycle.registration.pending_ttl_hours'
	],
	advanced: [
		'account-lifecycle.registration.cleanup_max_per_run',
		'account-lifecycle.registration.cleanup_time_budget_seconds'
	]
});
place('users/lifecycle', 'Deleted accounts', {
	primary: [
		'account-lifecycle.deletion.tombstone_retention_days',
		'account-lifecycle.deletion.block_reregistration'
	]
});
place('users/support', 'Passkey enrolment links', {
	primary: ['credential-enrolment.link_ttl_seconds'],
	advanced: ['credential-enrolment.min_issued_at_ms']
});
place('users/support', 'Approvals', {
	primary: ['support_ops.allow_self_approval', 'support_ops.duty_separation']
});

// ---------------------------------------------------------------------------------------------
// Customization

place('customization/branding', 'Brand', {
	primary: [
		'tenant.logo_uri',
		'login-ui.brand_name',
		'login-ui.header_name',
		'login-ui.logo_url',
		'login-ui.logo_display',
		'login-ui.favicon_url'
	],
	advanced: ['login-ui.brand_panel_title', 'login-ui.brand_panel_text']
});
// The look of the sign-in screens is a theme's: the theme editor (Branding) edits these values
// and applying a theme writes them (LOGIN_UI_THEME_KEYS; a key the theme has no value for is
// cleared). They are not offered as plain fields anywhere else.
place(
	'customization/branding',
	'Theme values',
	{
		hidden: [
			'login-ui.auth_switch_link_enabled',
			'login-ui.theme_fixed',
			'login-ui.powered_by_enabled',
			'login-ui.logo_layout',
			'login-ui.split_background_mode',
			'login-ui.login_panel_background_color',
			'login-ui.login_panel_background_gradient_color'
		]
	},
	{
		'login-ui.auth_switch_link_enabled':
			'A theme key, set in the theme editor (Look → Layout: offer the sign-in / sign-up switch).',
		'login-ui.theme_fixed':
			'A theme key, set in the theme editor (Look → Layout: keep this mode, with a fixed mode).',
		'login-ui.powered_by_enabled':
			'A theme key, set in the theme editor (Content → Footer: show the footer text).',
		'login-ui.logo_layout':
			'A theme key the editor has no control for: it lays out the in-card header only (header_style other than bar), and the editor always writes the bar header.',
		'login-ui.split_background_mode':
			'A theme key, set in the theme editor (Layout → Split panel: background picture; "panel" is an older value the screens show as "shared").',
		'login-ui.login_panel_background_color':
			'A theme key, set in the theme editor (Layout → Split panel: form side colour, with "brand side only").',
		'login-ui.login_panel_background_gradient_color':
			'A theme key, set in the theme editor (Layout → Split panel: gradient end colour, with "brand side only").'
	}
);
place('customization/branding', 'Theme values', {
	hidden: [
		'login-ui.theme',
		'login-ui.template',
		'login-ui.palette',
		'login-ui.font_family',
		'login-ui.font_scale',
		'login-ui.background_color',
		'login-ui.accent_color',
		'login-ui.title_color',
		'login-ui.text_color',
		'login-ui.copy_color',
		'login-ui.form_area_color',
		'login-ui.brand_panel_background_color',
		'login-ui.field_color',
		'login-ui.secondary_button_color',
		'login-ui.theme_toggle_background_color',
		'login-ui.language_select_background_color',
		'login-ui.link_color',
		'login-ui.header_background_color',
		'login-ui.header_text_color',
		'login-ui.footer_background_color',
		'login-ui.footer_text_color',
		'login-ui.dark_colors',
		'login-ui.dark_images',
		'login-ui.header_enabled',
		'login-ui.subtitle_enabled',
		'login-ui.footer_enabled',
		'login-ui.topbar_position',
		'login-ui.theme_toggle_enabled',
		'login-ui.language_select_enabled',
		'login-ui.header_style',
		'login-ui.footer_style',
		'login-ui.header_align',
		'login-ui.footer_align',
		'login-ui.form_frame',
		'login-ui.background_image_url',
		'login-ui.background_image_opacity',
		'login-ui.background_image_dark_dim',
		'login-ui.background_image_grayscale',
		'login-ui.background_image_filters',
		'login-ui.split_frame',
		'login-ui.split_panel_side',
		'login-ui.split_panel_width',
		'login-ui.login_panel_background_opacity',
		'login-ui.login_panel_background_dark_dim',
		'login-ui.login_panel_background_grayscale',
		'login-ui.login_panel_background_filters',
		'login-ui.login_panel_background_image_url',
		'login-ui.brand_content_mode',
		'login-ui.brand_position',
		'login-ui.brand_align',
		'login-ui.brand_panel_logo_display',
		'login-ui.brand_panel_image_url',
		'login-ui.brand_panel_image_opacity',
		'login-ui.brand_panel_image_dark_dim',
		'login-ui.brand_panel_image_grayscale',
		'login-ui.brand_panel_image_filters',
		'login-ui.header_text',
		'login-ui.text_localizations',
		'login-ui.footer_text',
		'login-ui.footer_links',
		'login-ui.custom_css'
	]
});
// The Login UI page (a dedicated UI: choice grids, with the default language locked on).
place(
	'customization/login-ui',
	'Languages',
	{
		primary: ['login-ui.supported_locales', 'login-ui.default_locale'],
		advanced: ['login-ui.primary_locales', 'login-ui.show_english_language_names']
	},
	{
		'login-ui.primary_locales':
			'A JSON array; null means the most spoken of the languages shown. Offered from 11 languages shown, up to 6.'
	}
);
place(
	'hidden',
	'Login UI (no longer read)',
	{
		hidden: [
			'login-ui.language_switcher_position',
			'login-ui.thumbnail_url',
			'login-ui.theme_template',
			'login-ui.page_layout',
			'login-ui.custom_themes'
		]
	},
	{
		'login-ui.language_switcher_position':
			'Fallback for topbar_position, which every theme writes: no effect once a theme is applied.',
		'login-ui.thumbnail_url': 'The previous Admin UI’s theme preview image; the console has none.',
		'login-ui.theme_template': 'Deprecated: replaced by palette.',
		'login-ui.page_layout': 'Deprecated: replaced by template.',
		'login-ui.custom_themes':
			'The previous Admin UI’s store of duplicated themes; saved themes have their own API.'
	}
);
place(
	'customization/login-ui',
	'Custom content',
	{ primary: ['login-ui.custom_blocks'] },
	{
		'login-ui.custom_blocks':
			'A JSON array edited as rows on the page (place, kind, text or address); the Login UI draws the blocks around the form, header and footer.'
	}
);
place(
	'customization/login-ui',
	'Lite Login UI',
	{ primary: ['login-ui.lite_mode', 'login-ui.lite_logo'] },
	{
		'login-ui.lite_mode':
			'Switched with PUT /api/admin/login-ui/lite-mode (a compatibility check, then the policy); the settings PATCH refuses it. The page shows the readiness issues from the GET of that route.',
		'login-ui.lite_logo':
			'A still PNG or WebP of at most 8 KB and 640x160 px, saved as a data: URI with the page’s other settings.'
	}
);
place('customization/screens', 'Screen flows', {
	primary: ['feature.enable_flow_engine'],
	advanced: [
		'tenant.ui_base_url',
		'tenant.ui_login_path',
		'tenant.ui_consent_path',
		'tenant.ui_reauth_path',
		'tenant.ui_error_path',
		'tenant.ui_device_path',
		'tenant.ui_device_authorize_path',
		'tenant.ui_logout_complete_path',
		'tenant.ui_logged_out_path',
		'tenant.ui_register_path'
	]
});
place('customization/account-page', 'Account page', {
	primary: ['self-service.account_page_enabled'],
	advanced: ['self-service.account_page_path', 'self-service.reauth_ttl_seconds']
});
place(
	'customization/account-page',
	'After signing in',
	{
		primary: ['login-entry.post_login_behavior'],
		advanced: [
			'login-entry.post_login_redirect_url',
			'login-entry.app_login_client_id',
			'login-entry.app_login_redirect_uri',
			'login-entry.app_login_final_return_to',
			'login-entry.app_login_scope',
			'login-entry.saml_login_sp_entity_id',
			'login-entry.saml_login_relay_state',
			'security.trusted_redirect_origins'
		]
	},
	{
		'login-entry.post_login_behavior':
			'Where people land after signing in directly — the account page by default, so it sits with it.'
	}
);

// ---------------------------------------------------------------------------------------------
// Monitoring and integrations

place('monitoring/diagnostics', 'Diagnostic logging', {
	primary: ['diagnostic-logging.enabled', 'diagnostic-logging.log_level'],
	advanced: [
		'diagnostic-logging.http_request_enabled',
		'diagnostic-logging.http_response_enabled',
		'diagnostic-logging.token_validation_enabled',
		'diagnostic-logging.auth_decision_enabled',
		'diagnostic-logging.filter_pii',
		'diagnostic-logging.storage_mode.default',
		'diagnostic-logging.storage_mode.by_client',
		'diagnostic-logging.retention_days',
		'diagnostic-logging.sdk_ingest_enabled',
		'diagnostic-logging.merged_output_enabled'
	],
	search: [
		'diagnostic-logging.output_format',
		'diagnostic-logging.token_hash_prefix_length',
		'diagnostic-logging.http_safe_headers',
		'diagnostic-logging.http_body_schema_aware'
	]
});
place('monitoring/log-settings', 'Permission check logs', {
	primary: ['audit.check_api_enabled'],
	advanced: [
		'audit.check_api_log_allow',
		'audit.check_api_sample_rate',
		'audit.check_api_retention_days'
	],
	search: ['audit.check_api_mode']
});
place('monitoring/log-settings', 'Console notices', {
	advanced: ['admin-notices.retention_days']
});
// What tenants may do with the platform's profiles (its own page comes with the platform
// profile screens).
place('authentication/methods', 'Platform profiles', {
	advanced: [
		'profiles.method.tenant_change_allowed',
		'profiles.method.tenant_create_allowed',
		'profiles.session.tenant_change_allowed',
		'profiles.session.tenant_create_allowed',
		'profiles.method.default_locked',
		'profiles.session.default_locked'
	]
});
place(
	'monitoring/destinations',
	'Backups',
	{ primary: ['dr-backup.storage_destination_id'] },
	{
		'dr-backup.storage_destination_id':
			'Storage destinations are chosen in one place for every feature (logs, backups). In development: backups go to the deployment’s export bucket for now.'
	}
);
place(
	'integrations/plugins',
	'Plugins',
	{ primary: ['plugin.enabled'] },
	{
		'plugin.enabled':
			'Allows the code of external (custom) plugins to run. It does not switch the built-in email providers, CAPTCHA providers or TOTP: those are chosen under Email and under Sign-in methods.'
	}
);

place(
	'access/mapping-sets',
	'Default Mapping',
	{ primary: ['identity_mapping.oidc_default_set_id'] },
	{
		'identity_mapping.oidc_default_set_id':
			'Applied to apps that name no Mapping of their own (ID token, UserInfo and the consent screen). Unset means no mapping applies; a tenant value none means: do not use the platform default either. A value that cannot be used stops those apps from signing in. Should become a picker of active Mappings, with the apps it would affect.'
	}
);

// ---------------------------------------------------------------------------------------------
// Tenant settings

place('settings/domains', 'Domains and origins', {
	primary: ['tenant.allowed_domains'],
	advanced: [
		'tenant.allowed_identifiers',
		'tenant.allowed_origins',
		'service-site.fallback_enabled'
	]
});
place('settings/compliance', 'Audit and data residency', {
	primary: [
		'tenant.audit_profile_id',
		'tenant.residency_profile_id',
		'infra.default_audit_profile_id',
		'infra.default_residency_profile_id'
	]
});
place(
	'monitoring/runtime',
	'Conformance testing',
	{ advanced: ['feature.conformance_enabled'] },
	{
		'feature.conformance_enabled':
			'OpenID certification runs only; should it be a platform-only switch?'
	}
);
place('authentication/logout', 'Logout channels and webhook', {
	advanced: [
		'session.backchannel_enabled',
		'session.frontchannel_enabled',
		'session.session_management_enabled',
		'session.check_session_iframe_enabled',
		'session.logout_webhook_enabled'
	],
	search: [
		'session.backchannel_include_sub',
		'session.backchannel_include_sid',
		'session.logout_webhook_include_sub',
		'session.logout_webhook_include_sid'
	]
});

// ---------------------------------------------------------------------------------------------
// Platform

// `plat-tenants/discovery` is built: `TENANT_DISCOVERY` in placement.ts (`login-entry.mode` and
// its two companions stay on Settings → General, platform part). Two switches the login UI does
// not read yet stay out of the page until it does (see NOT_APPLIED in effect.ts).
place(
	'plat-tenants/discovery',
	'Finding the tenant',
	{
		advanced: [
			'login-entry.allow_manual_tenant_entry',
			'login-entry.redirect_default_login_to_discovery'
		]
	},
	{
		'login-entry.allow_manual_tenant_entry':
			'The tenant-finding page offers typing a code or slug by the discovery methods alone; this switch is stored but not read. Offered once the login UI reads it.',
		'login-entry.redirect_default_login_to_discovery':
			"The common entry's /login always sends a fresh visit on to tenant finding; this switch is stored but not read. Offered once the login UI reads it."
	}
);
place('plat-tenants/capabilities', 'What tenants may use', {
	primary: [
		'tenant_capabilities.webhooks',
		'tenant_capabilities.dynamic_client_registration',
		'tenant_capabilities.external_plugins',
		'tenant_capabilities.bulk_jobs',
		'tenant_capabilities.admin_sent_email',
		'tenant_capabilities.machine_credentials',
		'tenant_capabilities.email_provider_config',
		'tenant_capabilities.directory_connectors',
		'tenant_capabilities.external_identity_providers',
		'tenant_capabilities.saml_metadata_url'
	]
});
place(
	'plat-tenants/bulk-apply',
	'Limits of one request',
	{
		advanced: ['bulk_apply.max_tenants_per_request', 'bulk_apply.max_keys_per_request']
	},
	{
		'bulk_apply.max_tenants_per_request':
			'Platform setting only. Each tenant costs several subrequests, so a request holds a few dozen at most; the screen sends larger jobs in several requests.',
		'bulk_apply.max_keys_per_request':
			'Platform setting only. Held between 1 and 100, with the number of tenants.'
	}
);

place(
	'plat-infra/scale',
	'Mapping usage search',
	{
		search: [
			'identity_mapping.reference_scan_tenant_limit',
			'identity_mapping.reference_scan_row_limit',
			'identity_mapping.reference_scan_concurrency',
			'identity_mapping.reference_display_limit'
		]
	},
	{
		'identity_mapping.reference_scan_tenant_limit':
			'Platform setting only. How many tenants are read when looking for what uses a platform Mapping; more tenants than this and a deletion or switch-off is refused.',
		'identity_mapping.reference_scan_row_limit':
			'Platform setting only. Rows read from one place before it is cut off and the count is given as a lower bound.',
		'identity_mapping.reference_scan_concurrency':
			'Platform setting only. Tenants read at the same time.',
		'identity_mapping.reference_display_limit':
			'Platform setting only. References listed in an answer; the count is always the whole.'
	}
);

place(
	'plat-infra/scale',
	'Backups',
	{
		advanced: [
			'tenant_backup.boundary_deadline',
			'tenant_backup.export_notice_ttl',
			'tenant_backup.export_notice_max_wait'
		]
	},
	{
		'tenant_backup.boundary_deadline':
			'Platform setting only. Writes stop only until the snapshot is taken; the window is how long they may stay stopped if a backup stops partway.',
		'tenant_backup.export_notice_ttl':
			'Platform setting only. Only scheduled background work pauses; requests from users are never paused.',
		'tenant_backup.export_notice_max_wait':
			'Platform setting only. After this wait the backup takes its snapshot as it would without a notice.'
	}
);

// ---------------------------------------------------------------------------------------------
// Not shown: deploy-time, in development, and duplicates

place('hidden', 'Deploy-time or internal', {
	// Turned on through the Admin API once the cold transfer is on and late rows are re-copied.
	hidden: [
		'tenant.user_id_format',
		'log-storage.archive_cold_read',
		'log-storage.archive_cold_transfer',
		// An operations knob for a snapshot backlog; changed through the Admin API.
		'log-storage.archive_snapshot_maintenance_seconds'
	]
});
place('hidden', 'Kept by the profile screens', {
	hidden: [
		'authentication-methods.default_profile.base_version',
		'session.default_profile.base_version',
		// The older single switch of each method: removed by "back to the platform's".
		'authentication-methods.passkey.enabled',
		'authentication-methods.email_otp.enabled',
		'authentication-methods.totp.enabled'
	]
});
place('hidden', 'Kept by the theme and account page editors', {
	hidden: [
		'login-ui.published_version',
		'login-ui.published_at',
		'login-ui.published_snapshot',
		'login-ui.rollback_snapshot',
		'login-ui.account_pages',
		'login-ui.account_page_draft',
		'login-ui.account_page_published',
		'login-ui.account_page_published_version',
		'login-ui.account_page_published_at',
		'login-ui.active_theme_id',
		'login-ui.active_theme_version'
	]
});

export const DRAFT: readonly DraftEntry[] = entries;
