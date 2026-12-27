import { adminFetch } from '#lib/api/admin-request.js';
import { settingsContext } from '#lib/stores/settings-context.svelte.js';
/**
 * Admin Info / Metadata API Client
 *
 * Fetches issuer info and all derived endpoint URLs for a given tenant.
 */

const API_BASE_URL = import.meta.env.PUBLIC_API_BASE_URL || '';

function resolveTenantId(tenantId?: string): string {
	const resolved =
		tenantId?.trim() ||
		settingsContext.current.tenantId?.trim() ||
		settingsContext.availableTenants[0]?.id?.trim();
	if (!resolved) {
		throw new Error('Tenant context is required to load admin info');
	}
	return resolved;
}

/** The endpoint addresses by group; an address the deployment does not serve is absent. */
export interface TenantEndpoints {
	well_known: {
		openid_configuration?: string;
		oauth_authorization_server?: string;
		jwks?: string;
		webfinger?: string;
	};
	oidc: {
		authorization?: string;
		token?: string;
		userinfo?: string;
		introspection?: string;
		revocation?: string;
		end_session?: string;
	};
	oauth_extensions: {
		device_authorization?: string;
		pushed_authorization_request?: string;
		dynamic_client_registration?: string;
	};
	saml: {
		sso?: string;
		idp_metadata?: string;
		sp_metadata?: string;
		/** @deprecated Use sp_metadata for the SP metadata URL. */
		metadata?: string;
		acs?: string;
		slo?: string;
	};
	vc: {
		credential_issuer_metadata?: string;
		credential?: string;
		batch_credential?: string;
		deferred_credential?: string;
		vp_token_request?: string;
	};
	ciba: {
		backchannel_authentication?: string;
	};
	scim: {
		base?: string;
		users?: string;
		groups?: string;
		service_provider_config?: string;
	};
	admin_api: {
		base?: string;
		users?: string;
		clients?: string;
		sessions?: string;
		audit_logs?: string;
		settings?: string;
		tenants?: string;
		custom_claims?: string;
		roles?: string;
		webhooks?: string;
	};
}

export interface TenantInfo extends TenantEndpoints {
	tenant_id: string;
	tenant_name: string;
	issuer: string;
	components: {
		login_ui: boolean;
		admin_ui: boolean;
		saml: boolean;
		async: boolean;
		vc: boolean;
	};
	login_ui_url: string | null;
	/** The UI base URL configured for this tenant (validated as at runtime); null when none. */
	login_ui_base_url?: string | null;
	global_login_ui_url: string | null;
	discover_url: string | null;
	admin_ui_url: string | null;
	api_url: string;
}

export async function getTenantInfo(tenantId?: string): Promise<TenantInfo> {
	const response = await adminFetch(
		`${API_BASE_URL}/api/admin/tenants/${encodeURIComponent(resolveTenantId(tenantId))}/info`,
		{
			credentials: 'include',
			skipTenantHeader: true
		}
	);

	if (!response.ok) {
		const err = await response.json().catch(() => ({ error: 'unknown_error' }));
		throw new Error(err.message || err.error || 'Failed to fetch tenant info');
	}

	return response.json();
}
