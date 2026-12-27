/**
 * Where each setting of the Settings API lives in the console, and how deep.
 *
 * The API groups settings by how they are built (`session`, `oauth`, `tokens`…). Admins look
 * for them by what they want to do ("how long do people stay signed in"). A settings page
 * takes settings from any categories and places each one at one of four depths:
 *
 *   primary  — on the page, always: what most tenants look at
 *   advanced — inside the section's "Advanced" part, closed until opened
 *   search   — not on the page unless set here; found by search and the all-settings list
 *   hidden   — never shown (set when deploying, or not in use yet)
 *
 * Whatever its depth, a value set at this scope is never out of sight: the section's
 * Advanced part counts it on its closed heading, and a `search` setting set here is listed
 * there too.
 *
 * Settings whose page is not built yet have a draft place in `inventory.ts`.
 * `placement.test.ts` checks that every setting has exactly one place, here or there, so a
 * setting the API adds cannot silently go missing from the console.
 */
import { ALL_CATEGORY_META, type CategoryName } from '@authrim/ar-lib-core/types/settings/catalog';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export type Depth = 'primary' | 'advanced' | 'search' | 'hidden';

export interface PlacedSetting {
	/** The API key, `category.name`. */
	key: string;
	depth: Depth;
	/** Shown only while another setting on the page has this value (on the screen, unsaved). */
	when?: { key: string; is: unknown };
	/** A number that may have decimals (a factor); counts and times are whole. */
	decimal?: boolean;
}

export interface SettingsSection {
	id: string;
	title: MessageKey;
	description?: MessageKey;
	/** One line under the closed Advanced heading: what is inside. */
	advanced?: MessageKey;
	/**
	 * Set for the whole deployment, whichever tenant is open: read and saved at the platform
	 * scope, and shown only to admins who may see platform settings. For settings the API lets
	 * only the platform set (`scopes: ['platform']`) that belong with a tenant page's own.
	 */
	level?: 'platform';
	/**
	 * A section most tenants never need: its settings stay out of the page until another
	 * setting's map holds this value, one of them is set here, or the admin asks to see them.
	 */
	optional?: { key: string; includes: string; show: MessageKey };
	settings: readonly PlacedSetting[];
}

export interface SettingsPageDef {
	id: string;
	/** `<area>/<item>` of the page in the navigation. */
	nav: string;
	title: MessageKey;
	sections: readonly SettingsSection[];
}

/**
 * The category a setting belongs to. Looked up, not read from the key: several categories
 * name their keys differently (`rate-limit` → `rate_limit.strict`, `feature-flags` →
 * `feature.enable_abac`, `infrastructure` → `infra.…`).
 */
const CATEGORY_OF_KEY: ReadonlyMap<string, CategoryName> = new Map(
	(
		Object.entries(ALL_CATEGORY_META) as [CategoryName, { settings: Record<string, unknown> }][]
	).flatMap(([category, meta]) => Object.keys(meta.settings).map((key) => [key, category] as const))
);

export function categoryOf(key: string): CategoryName {
	const category = CATEGORY_OF_KEY.get(key);
	if (!category) throw new Error(`Unknown setting: ${key}`);
	return category;
}

/** Every category a page reads, in the order first used. */
export function categoriesOf(page: SettingsPageDef): CategoryName[] {
	return [...new Set(partsOf(page).map((part) => part.category))];
}

/**
 * One read and one save of a page: a category at the page's scope, or at the platform for a
 * `level: 'platform'` section. A page that shows a category at both scopes has two parts of it,
 * each with its own version.
 */
export interface SettingsPart {
	/** The category's name at the page's scope; `platform/<category>` at the platform. */
	id: string;
	category: CategoryName;
	platform: boolean;
}

/** The part a setting of a section is read from and saved to. */
export function partIdOf(section: Pick<SettingsSection, 'level'>, key: string): string {
	const category = categoryOf(key);
	return section.level === 'platform' ? `platform/${category}` : category;
}

/** The part of a setting placed on a page (each setting has one place on a page). */
export function partOfKey(page: SettingsPageDef, key: string): string {
	const section = page.sections.find((candidate) =>
		candidate.settings.some((setting) => setting.key === key)
	);
	if (!section) throw new Error(`Not on ${page.id}: ${key}`);
	return partIdOf(section, key);
}

/** Every part a page reads, in the order first used. */
export function partsOf(page: SettingsPageDef): SettingsPart[] {
	const parts: SettingsPart[] = [];
	for (const section of page.sections) {
		for (const setting of section.settings) {
			const id = partIdOf(section, setting.key);
			if (parts.some((part) => part.id === id)) continue;
			parts.push({
				id,
				category: categoryOf(setting.key),
				platform: section.level === 'platform'
			});
		}
	}
	return parts;
}

// ---------------------------------------------------------------------------------------------
// Pages

/**
 * Authentication → Logout: how the tenant tells apps a person signed out (back-channel logout
 * delivery). Each app's own logout addresses are the app's.
 */
export const LOGOUT: SettingsPageDef = {
	id: 'logout',
	nav: 'authentication/logout',
	title: 'set.page.logout',
	sections: [
		{
			id: 'logout',
			title: 'set.section.logout',
			description: 'set.section.logout.desc',
			advanced: 'set.section.logout.advanced',
			settings: [
				{ key: 'session.backchannel_on_failure', depth: 'advanced' },
				{ key: 'session.backchannel_retry_max_attempts', depth: 'advanced' },
				{ key: 'session.backchannel_logout_token_exp', depth: 'search' },
				{ key: 'session.backchannel_request_timeout_ms', depth: 'search' },
				{ key: 'session.backchannel_retry_initial_delay_ms', depth: 'search' },
				{ key: 'session.backchannel_retry_max_delay_ms', depth: 'search' },
				{ key: 'session.backchannel_retry_backoff_multiplier', depth: 'search', decimal: true }
			]
		}
	]
};

/** Settings → Signing keys: how the tenant signs ID tokens, and whether apps may choose. */
export const SIGNING_KEYS: SettingsPageDef = {
	id: 'signing-keys',
	nav: 'authentication/signing-keys',
	title: 'set.page.signingKeys',
	sections: [
		{
			id: 'id-token-signing',
			title: 'set.section.idTokenSigning',
			description: 'set.section.idTokenSigning.desc',
			settings: [
				{ key: 'oauth.id_token_signing_alg', depth: 'primary' },
				{ key: 'oauth.id_token_signing_alg_client_override', depth: 'primary' }
			]
		}
	]
};

/**
 * Authentication → Tokens and protocols: the tokens apps get (their lifetimes), what every app
 * of the tenant must meet (the tenant's security
 * floor: an app's own settings can add a requirement but not waive one) and the tenant-wide
 * protocol rules. More of the draft in `inventory.ts` moves here as it is built.
 */
export const TOKENS: SettingsPageDef = {
	id: 'tokens',
	nav: 'authentication/tokens',
	title: 'set.page.tokens',
	sections: [
		{
			id: 'app-tokens',
			title: 'set.section.appTokens',
			description: 'set.section.appTokens.desc',
			advanced: 'set.section.appTokens.advanced',
			settings: [
				{ key: 'oauth.access_token_expiry', depth: 'primary' },
				{ key: 'oauth.refresh_token_expiry', depth: 'primary' },
				{ key: 'oauth.id_token_expiry', depth: 'advanced' },
				{ key: 'oauth.refresh_token_rotation', depth: 'advanced' },
				{ key: 'oauth.refresh_token_sliding_window_enabled', depth: 'advanced' },
				{ key: 'oauth.refresh_token_absolute_expiry_enabled', depth: 'advanced' },
				{
					key: 'oauth.refresh_token_absolute_expiry',
					depth: 'advanced',
					when: { key: 'oauth.refresh_token_absolute_expiry_enabled', is: true }
				},
				{ key: 'oauth.offline_access_required', depth: 'advanced' },
				{ key: 'oauth.refresh_id_token_reissue', depth: 'advanced' }
			]
		},
		{
			id: 'authorization-requests',
			title: 'set.section.authRequests',
			description: 'set.section.authRequests.desc',
			advanced: 'set.section.authRequests.advanced',
			settings: [
				{ key: 'security.pkce_required', depth: 'primary' },
				{ key: 'security.par_required', depth: 'primary' },
				{ key: 'oauth.state_required', depth: 'primary' },
				{ key: 'security.require_signed_request_object', depth: 'advanced' },
				{ key: 'security.require_encrypted_request_object', depth: 'advanced' },
				{ key: 'security.allow_unsigned_request_object', depth: 'advanced' },
				{ key: 'oauth.prompt_create_enabled', depth: 'advanced' }
			]
		},
		{
			id: 'redirect-uris',
			title: 'set.section.redirectUris',
			description: 'set.section.redirectUris.desc',
			settings: [{ key: 'security.https_redirect_only', depth: 'primary' }]
		},
		{
			id: 'sender-constrained-tokens',
			title: 'set.section.senderConstrained',
			description: 'set.section.senderConstrained.desc',
			advanced: 'set.section.senderConstrained.advanced',
			settings: [
				{ key: 'security.dpop_bound_access_tokens', depth: 'primary' },
				{ key: 'security.dpop_required', depth: 'advanced' },
				{ key: 'security.dpop_nonce_enabled', depth: 'advanced' }
			]
		},
		{
			id: 'fapi',
			title: 'set.section.fapi',
			description: 'set.section.fapi.desc',
			advanced: 'set.section.fapi.advanced',
			settings: [
				{ key: 'security.fapi_enabled', depth: 'primary' },
				{ key: 'security.fapi_strict_dpop', depth: 'advanced' },
				{ key: 'security.fapi_allow_public_clients', depth: 'advanced' },
				{ key: 'security.fapi_require_private_key_jwt', depth: 'advanced' },
				{ key: 'security.require_jarm', depth: 'advanced' }
			]
		},
		{
			id: 'token-exchange',
			title: 'set.section.tokenExchange',
			description: 'set.section.tokenExchange.desc',
			advanced: 'set.section.tokenExchange.advanced',
			settings: [
				{ key: 'tokens.exchange_enabled', depth: 'primary' },
				{ key: 'tokens.exchange_delegation_enabled', depth: 'advanced' },
				{ key: 'tokens.exchange_impersonation_enabled', depth: 'advanced' }
			]
		},
		{
			id: 'introspection',
			title: 'set.section.introspection',
			description: 'set.section.introspection.desc',
			settings: [{ key: 'tokens.introspection_extended_claims', depth: 'primary' }]
		},
		{
			id: 'scim',
			title: 'set.section.scim',
			description: 'set.section.scim.desc',
			advanced: 'set.section.scim.advanced',
			settings: [
				{ key: 'federation.scim_token_default_expiry', depth: 'primary' },
				{ key: 'assurance.scim_max_ial', depth: 'primary' },
				{ key: 'federation.scim_token_max_expiry', depth: 'advanced' }
			]
		}
	]
};

/** The settings every external provider shares, under the social connections list. */
export const SOCIAL: SettingsPageDef = {
	id: 'social',
	nav: 'authentication/social',
	title: 'nav.auth.social',
	sections: [
		{
			id: 'social-provisioning',
			title: 'set.section.socialProvisioning',
			description: 'set.section.socialProvisioning.desc',
			settings: [
				{ key: 'external_idp.jit_provisioning_enabled', depth: 'primary' },
				{ key: 'external_idp.jit_update_on_login', depth: 'primary' },
				{ key: 'external_idp.jit_update_fields', depth: 'advanced' },
				{ key: 'external_idp.jit_require_verified_email', depth: 'advanced' },
				{ key: 'external_idp.jit_allowed_provider_ids', depth: 'advanced' },
				{ key: 'external_idp.jit_default_role_id', depth: 'advanced' }
			]
		},
		{
			id: 'social-callbacks',
			title: 'set.section.socialCallbacks',
			settings: [{ key: 'external_idp.signed_request_max_age_seconds', depth: 'advanced' }]
		},
		{
			id: 'social-revocation',
			title: 'set.section.socialRevocation',
			settings: [{ key: 'external_idp.token_revocation_timeout_ms', depth: 'advanced' }]
		}
	]
};

/**
 * Authentication → Attack protection: what keeps sign-in and sign-up from being abused. More of
 * the draft in `inventory.ts` (bot protection, API rate limits) moves here as it is built.
 */
export const PROTECTION: SettingsPageDef = {
	id: 'protection',
	nav: 'authentication/protection',
	title: 'set.page.protection',
	sections: [
		{
			id: 'failed-sign-ins',
			title: 'set.section.failedSignIns',
			description: 'set.section.failedSignIns.desc',
			settings: [{ key: 'rate_limit.auth_max_failed_attempts', depth: 'primary' }]
		},
		{
			id: 'email-sending',
			title: 'set.section.emailSending',
			description: 'set.section.emailSending.desc',
			settings: [
				{ key: 'rate_limit.email_max_requests', depth: 'primary' },
				{ key: 'rate_limit.email_window', depth: 'primary' }
			]
		},
		{
			id: 'authenticator-app-attempts',
			title: 'set.section.totpAttempts',
			description: 'set.section.totpAttempts.desc',
			settings: [
				{ key: 'rate_limit.totp_max_requests', depth: 'primary' },
				{ key: 'rate_limit.totp_window', depth: 'primary' }
			]
		}
	]
};

/**
 * Authentication → SAML: the institution the tenant stands for (its scopes and
 * names, which only the platform can change), whether the tenant answers SAML at all, how long what
 * it issues and accepts stays valid, and the defaults a new SAML provider starts from. The
 * Artifact binding settings (`federation.saml_artifact_*`) stay in the draft until that binding
 * exists. Registering providers is still done in the previous Admin UI.
 */
export const ENTERPRISE_SAML: SettingsPageDef = {
	id: 'enterprise',
	nav: 'authentication/enterprise',
	title: 'set.page.enterprise',
	sections: [
		{
			id: 'saml-service',
			title: 'set.section.samlService',
			description: 'set.section.samlService.desc',
			settings: [{ key: 'federation.saml_enabled', depth: 'primary' }]
		},
		{
			id: 'saml-lifetimes',
			title: 'set.section.samlLifetimes',
			description: 'set.section.samlLifetimes.desc',
			advanced: 'set.section.samlLifetimes.advanced',
			settings: [
				{ key: 'federation.saml_assertion_ttl', depth: 'primary' },
				{ key: 'federation.saml_request_ttl', depth: 'advanced' }
			]
		},
		{
			id: 'saml-provider-defaults',
			title: 'set.section.samlProviderDefaults',
			description: 'set.section.samlProviderDefaults.desc',
			advanced: 'set.section.samlProviderDefaults.advanced',
			settings: [
				{ key: 'federation.saml_nameid_format', depth: 'primary' },
				{ key: 'federation.saml_sso_binding', depth: 'advanced' },
				{ key: 'federation.saml_slo_binding', depth: 'advanced' }
			]
		},
		{
			id: 'saml-institution',
			title: 'set.section.samlInstitution',
			description: 'set.section.samlInstitution.desc',
			settings: [
				{ key: 'institution.scopes', depth: 'primary' },
				{ key: 'institution.display_names', depth: 'primary' }
			]
		}
	]
};

/**
 * Settings → Administrators: how admins sign in to this console. The tenant's own part (how long
 * an admin stays signed in, which operations ask for more), and for platform admins the switches
 * that hold for every tenant. The list of administrators is still in the previous Admin UI.
 */
export const TEAM: SettingsPageDef = {
	id: 'team',
	nav: 'settings/team',
	title: 'set.page.team',
	sections: [
		{
			id: 'admin-sign-in',
			title: 'set.section.adminSignIn',
			description: 'set.section.adminSignIn.desc',
			settings: [
				{ key: 'session.ttl.admin_passkey', depth: 'primary' },
				{ key: 'security.admin_step_up_overrides', depth: 'primary' },
				{ key: 'security.admin_second_factor_allowed_kinds', depth: 'primary' }
			]
		},
		{
			// L3: only where an operation above is raised to it (or the admin asks to see it).
			id: 'admin-step-up-approval',
			title: 'set.section.stepUpApproval',
			description: 'set.section.stepUpApproval.desc',
			optional: {
				key: 'security.admin_step_up_overrides',
				includes: 'L3',
				show: 'set.section.stepUpApproval.show'
			},
			settings: [
				{ key: 'security.admin_step_up_l3_applies_to_roles', depth: 'primary' },
				{ key: 'security.admin_step_up_l3_include_top_rank', depth: 'primary' },
				{ key: 'security.admin_step_up_l3_approver_rank', depth: 'primary' },
				{ key: 'security.admin_step_up_l3_approver_scope', depth: 'primary' },
				{ key: 'security.admin_step_up_l3_request_ttl_seconds', depth: 'advanced' },
				{ key: 'security.admin_step_up_l3_approval_use_window_seconds', depth: 'advanced' },
				{ key: 'security.admin_step_up_l3_max_open_requests', depth: 'advanced' }
			]
		},
		{
			id: 'admin-sign-in-platform',
			title: 'set.section.adminSignInPlatform',
			description: 'set.section.adminSignInPlatform.desc',
			level: 'platform',
			settings: [
				{ key: 'security.admin_sign_in_methods', depth: 'primary' },
				{ key: 'security.admin_step_up_enforced', depth: 'primary' },
				{ key: 'security.admin_keyring_dc_api', depth: 'primary' },
				{ key: 'security.admin_last_resort_reenroll_window_seconds', depth: 'advanced' }
			]
		},
		{
			id: 'admin-invitations-platform',
			title: 'set.section.adminInvitationsPlatform',
			description: 'set.section.adminInvitationsPlatform.desc',
			level: 'platform',
			settings: [{ key: 'admin_invitations.code_handoff_enabled', depth: 'primary' }]
		},
		{
			// Next to the invitation code handoff: both are about what a machine credential may do.
			id: 'machine-access-platform',
			title: 'set.section.machineAccessPlatform',
			description: 'set.section.machineAccessPlatform.desc',
			level: 'platform',
			settings: [{ key: 'machine_access.all_scope_excluded_tenants', depth: 'primary' }]
		}
	]
};

/**
 * Settings → General, platform part: the environment banner (a notice band at the top of the Login
 * UI and this console, and an optional noindex for the Login UI). Set for the whole deployment, so
 * the section is read and saved at the platform and shown only to platform admins; the page's own
 * content (what the tenant is called, its addresses) is not a setting and is built apart. How the
 * sign-in screens are entered lives on Platform → Tenants → Tenant discovery (`TENANT_DISCOVERY`).
 */
export const GENERAL: SettingsPageDef = {
	id: 'general',
	nav: 'settings/general',
	title: 'set.page.general',
	sections: [
		{
			id: 'environment-banner',
			title: 'set.section.environmentBanner',
			description: 'set.section.environmentBanner.desc',
			level: 'platform',
			settings: [
				{ key: 'environment_banner.enabled', depth: 'primary' },
				{ key: 'environment_banner.text', depth: 'primary' },
				{ key: 'environment_banner.text_localizations', depth: 'primary' },
				{ key: 'environment_banner.noindex', depth: 'primary' }
			]
		}
	]
};

/**
 * Settings → Custom domains: which hosts, issuers and browser origins the tenant accepts, and
 * whether other paths are handed to the service app behind the router. The domains themselves are
 * not settings: they are listed above these on the page, from their own API.
 */
export const DOMAINS: SettingsPageDef = {
	id: 'domains',
	nav: 'settings/domains',
	title: 'set.page.domains',
	sections: [
		{
			id: 'domains-origins',
			title: 'set.section.domainsOrigins',
			description: 'set.section.domainsOrigins.desc',
			advanced: 'set.section.domainsOrigins.advanced',
			settings: [
				{ key: 'tenant.allowed_domains', depth: 'primary' },
				{ key: 'tenant.allowed_identifiers', depth: 'advanced' },
				{ key: 'tenant.allowed_origins', depth: 'advanced' },
				{ key: 'service-site.fallback_enabled', depth: 'advanced' }
			]
		}
	]
};

/**
 * Settings → Authorization: what the end-user authorization engines take part in (ABAC rules,
 * relationships), the Check API (the audience of an end-user's own token here; whether the API
 * answers at all is the platform's), how long a dynamic group membership grants before it is
 * checked again, and which RBAC claims go into ID and access tokens. The Check API keys are listed
 * on the same page, from their own API.
 */
export const AUTHORIZATION: SettingsPageDef = {
	id: 'authorization',
	nav: 'access/authorization',
	title: 'set.page.authorization',
	sections: [
		{
			id: 'authz-engines',
			title: 'set.section.authzEngines',
			description: 'set.section.authzEngines.desc',
			settings: [
				{ key: 'feature.enable_abac', depth: 'primary' },
				{ key: 'feature.enable_rebac', depth: 'primary' },
				{ key: 'feature.enable_verified_attributes', depth: 'advanced' }
			]
		},
		{
			id: 'check-api',
			title: 'set.section.checkApi',
			description: 'set.section.checkApi.desc',
			settings: [{ key: 'check.audience', depth: 'primary' }]
		},
		{
			id: 'check-api-platform',
			title: 'set.section.checkApiPlatform',
			description: 'set.section.checkApiPlatform.desc',
			level: 'platform',
			settings: [{ key: 'feature.enable_check_api', depth: 'primary' }]
		},
		{
			id: 'dynamic-groups',
			title: 'set.section.dynamicGroups',
			description: 'set.section.dynamicGroups.desc',
			settings: [{ key: 'groups.dynamic_freshness_seconds', depth: 'primary' }]
		},
		{
			id: 'rbac-claims',
			title: 'set.section.rbacClaims',
			description: 'set.section.rbacClaims.desc',
			settings: [
				{ key: 'tokens.rbac_id_token_claims', depth: 'primary' },
				{ key: 'tokens.rbac_access_token_claims', depth: 'primary' },
				// Only what the access token carries: the Check API always evaluates them.
				{ key: 'feature.enable_id_level_permissions', depth: 'primary' }
			]
		}
	]
};

/**
 * Platform → Tenants → Tenant discovery: how the sign-in screens are entered (`login-entry.mode`
 * and its two companions: whether a tenant's own address first asks the visitor to find the
 * tenant), how a visitor on the common entry finds their tenant (which ways are offered, what
 * happens with one or several matches), and what the shared tenant-finding page says and looks
 * like. Platform settings; the page itself adds how a request is mapped to a tenant and a way to
 * try a hostname, so the entry section follows that order card. The tenant-side override switches
 * mean nothing at the platform and are hidden.
 */
export const TENANT_DISCOVERY: SettingsPageDef = {
	id: 'tenant-discovery',
	nav: 'plat-tenants/discovery',
	title: 'nav.auth.discovery',
	sections: [
		{
			id: 'login-entry-platform',
			title: 'set.section.loginEntryPlatform',
			description: 'set.section.loginEntryPlatform.desc',
			level: 'platform',
			settings: [
				{ key: 'login-entry.mode', depth: 'primary' },
				{ key: 'login-entry.require_common_discovery_before_login', depth: 'advanced' },
				{ key: 'login-entry.redirect_tenant_discover_to_common_entry', depth: 'advanced' }
			]
		},
		{
			id: 'tenant-finding',
			title: 'set.section.tenantFinding',
			description: 'set.section.tenantFinding.desc',
			advanced: 'set.section.tenantFinding.advanced',
			level: 'platform',
			settings: [
				{ key: 'login-entry.discovery_methods', depth: 'primary' },
				{ key: 'login-entry.selection_policy', depth: 'primary' },
				{ key: 'login-entry.remember_last_tenant', depth: 'primary' },
				{ key: 'login-entry.skip_discovery_if_only_one_tenant', depth: 'advanced' },
				{ key: 'login-entry.email_resolution_policy', depth: 'advanced' },
				{ key: 'login-entry.override_enabled', depth: 'hidden' }
			]
		},
		{
			id: 'discovery-screen',
			title: 'set.section.discoveryScreen',
			description: 'set.section.discoveryScreen.desc',
			advanced: 'set.section.discoveryScreen.advanced',
			level: 'platform',
			settings: [
				{ key: 'tenant-discovery-ui.inherit_from_login_ui', depth: 'primary' },
				{ key: 'tenant-discovery-ui.brand_name', depth: 'primary' },
				{ key: 'tenant-discovery-ui.logo_url', depth: 'primary' },
				{ key: 'tenant-discovery-ui.theme', depth: 'primary' },
				{ key: 'tenant-discovery-ui.title_text', depth: 'primary' },
				{ key: 'tenant-discovery-ui.subtitle_text', depth: 'primary' },
				{ key: 'tenant-discovery-ui.kicker_text', depth: 'advanced' },
				{ key: 'tenant-discovery-ui.page_title', depth: 'advanced' },
				{ key: 'tenant-discovery-ui.override_enabled', depth: 'hidden' }
			]
		}
	]
};

/**
 * Platform → Infrastructure → Storage topology: where the platform keeps its data. For now the
 * log archive section only: how long log rows stay in D1, and how the admin log screens read the
 * archive in R2. All three settings are the platform's (`log-storage`), read and saved at the
 * platform scope.
 */
export const PLATFORM_STORAGE_TOPOLOGY: SettingsPageDef = {
	id: 'platform-storage-topology',
	nav: 'plat-infra/storage',
	title: 'nav.pi.storage',
	sections: [
		{
			id: 'log-archive',
			title: 'stor.logArchive.title',
			description: 'stor.logArchive.desc',
			level: 'platform',
			settings: [
				{ key: 'log-storage.archive_query_engine', depth: 'primary' },
				{ key: 'log-storage.d1_retention_days', depth: 'primary' },
				{ key: 'log-storage.archive_read_concurrency', depth: 'primary' }
			]
		}
	]
};

/**
 * Monitoring → Runtime / cache, settings part: conformance testing, one switch for the whole
 * deployment. The cache mode and runtime profiles above it on the page have their own APIs.
 */
export const RUNTIME: SettingsPageDef = {
	id: 'runtime',
	nav: 'monitoring/runtime',
	title: 'nav.set.runtime',
	sections: [
		{
			id: 'conformance',
			title: 'set.section.conformance',
			description: 'set.section.conformance.desc',
			level: 'platform',
			settings: [{ key: 'feature.conformance_enabled', depth: 'advanced' }]
		}
	]
};

/**
 * Users → Account lifecycle: how end-user accounts age and end. The guest accounts and applying
 * the retention to existing ones are listed on the same page, from their own API.
 */
export const LIFECYCLE: SettingsPageDef = {
	id: 'lifecycle',
	nav: 'users/lifecycle',
	title: 'nav.users.lifecycle',
	sections: [
		{
			id: 'guest-accounts',
			title: 'set.section.guests',
			description: 'set.section.guests.desc',
			settings: [
				{ key: 'account-lifecycle.guest.deletion_enabled', depth: 'primary' },
				{ key: 'account-lifecycle.guest.deletion_after_days', depth: 'primary' },
				{ key: 'account-lifecycle.guest.upgrade_enabled', depth: 'primary' },
				{ key: 'account-lifecycle.guest.upgrade_hold_minutes', depth: 'primary' }
			]
		},
		{
			id: 'unfinished-signups',
			title: 'set.section.unfinishedSignups',
			description: 'set.section.unfinishedSignups.desc',
			advanced: 'set.section.unfinishedSignups.advanced',
			settings: [
				{ key: 'account-lifecycle.registration.cleanup_enabled', depth: 'primary' },
				{ key: 'account-lifecycle.registration.pending_ttl_hours', depth: 'primary' },
				{ key: 'account-lifecycle.registration.cleanup_max_per_run', depth: 'advanced' },
				{ key: 'account-lifecycle.registration.cleanup_time_budget_seconds', depth: 'advanced' }
			]
		},
		{
			id: 'deleted-accounts',
			title: 'set.section.deletedAccounts',
			description: 'set.section.deletedAccounts.desc',
			settings: [
				{ key: 'account-lifecycle.deletion.tombstone_retention_days', depth: 'primary' },
				{ key: 'account-lifecycle.deletion.block_reregistration', depth: 'primary' }
			]
		}
	]
};

/**
 * Users → Support actions: the links an administrator issues for a user to register a passkey, and
 * who may approve and run the bulk actions that need approval. The page shows those actions above.
 */
export const SUPPORT: SettingsPageDef = {
	id: 'support',
	nav: 'users/support',
	title: 'nav.users.support',
	sections: [
		{
			id: 'passkey-links',
			title: 'set.section.passkeyLinks',
			description: 'set.section.passkeyLinks.desc',
			advanced: 'set.section.passkeyLinks.advanced',
			settings: [
				{ key: 'credential-enrolment.link_ttl_seconds', depth: 'primary' },
				{ key: 'credential-enrolment.min_issued_at_ms', depth: 'advanced' }
			]
		},
		{
			id: 'support-approvals',
			title: 'set.section.supportApprovals',
			settings: [
				{ key: 'support_ops.allow_self_approval', depth: 'primary' },
				{ key: 'support_ops.duty_separation', depth: 'primary' }
			]
		}
	]
};

/** Integrations → Plugins: below the list of plugins. */
export const PLUGINS: SettingsPageDef = {
	id: 'plugins',
	nav: 'integrations/plugins',
	title: 'nav.int.plugins',
	sections: [
		{
			id: 'external-plugins',
			title: 'pl.external.title',
			settings: [{ key: 'plugin.enabled', depth: 'primary' }]
		}
	]
};

export const SETTINGS_PAGES: readonly SettingsPageDef[] = [
	LOGOUT,
	PROTECTION,
	SOCIAL,
	ENTERPRISE_SAML,
	SIGNING_KEYS,
	TOKENS,
	TEAM,
	GENERAL,
	DOMAINS,
	AUTHORIZATION,
	TENANT_DISCOVERY,
	PLATFORM_STORAGE_TOPOLOGY,
	RUNTIME,
	LIFECYCLE,
	SUPPORT,
	PLUGINS
];
