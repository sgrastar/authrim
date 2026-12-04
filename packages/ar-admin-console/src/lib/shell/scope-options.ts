/**
 * Which tenants the header's scope switcher lists. A deleted tenant is gone for good: it stays
 * on the platform's tenant list (where its record can still be read) but is no longer an
 * operating scope. One being deleted, suspended or disabled is still listed, so its state shows.
 */
export const TENANT_LIST_PATH = '/admin/platform/tenants/list';

export function isListedScope(tenant: { lifecycleState?: string }): boolean {
	return tenant.lifecycleState !== 'deleted';
}

export function listedScopeTenants<T extends { lifecycleState?: string }>(
	tenants: readonly T[]
): T[] {
	return tenants.filter(isListedScope);
}
