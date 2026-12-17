import { httpTenantInfo, isWebUrl, type TenantInfoClient } from '#lib/api/tenant-info.js';
import { tenantScope } from '#lib/auth/tenant-scope.svelte.js';
import { t } from '#lib/i18n/i18n.svelte.js';

/**
 * The current tenant's own issuer, or null when it cannot be read (no tenant chosen, no access to
 * the tenant's information, a failed request). It is only ever a suggestion for the default
 * target of an app's access tokens, so a failure is not an error of the screen that asked.
 */
export async function loadTenantIssuer(
	info: TenantInfoClient = httpTenantInfo,
	tenantId: string | null = tenantScope.tenantId,
	signal?: AbortSignal
): Promise<string | null> {
	if (!tenantId) return null;
	try {
		const { issuer } = await info.get(tenantId, signal);
		return isWebUrl(issuer) ? issuer : null;
	} catch {
		return null;
	}
}

/**
 * The issuer for an app about to be created in the tenant in view. The creation that follows is
 * sent for whichever tenant is in view then, so a tenant changed while the issuer was read stops
 * it: the app must not be created in one tenant with another tenant's issuer.
 */
export async function issuerForNewApp(
	info: TenantInfoClient = httpTenantInfo,
	currentTenant: () => string | null = () => tenantScope.tenantId
): Promise<string | null> {
	const tenantId = currentTenant();
	const issuer = await loadTenantIssuer(info, tenantId);
	if (currentTenant() !== tenantId) throw new Error(t('sf.create.unavailable'));
	return issuer;
}
