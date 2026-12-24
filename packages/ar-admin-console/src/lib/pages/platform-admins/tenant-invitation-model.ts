/** Rules of the platform's tenant invitations page, kept out of the component so they can be tested. */
import type { TenantLifecycleState } from '#lib/api/tenants.js';

/** More tenants than this are read one at a time: the API has no list across tenants. */
export const ALL_TENANTS_LIMIT = 50;

const WITHOUT_DATA: readonly TenantLifecycleState[] = [
	'provisioning',
	'deleting',
	'deleted',
	'restore_pending',
	'restore_validating'
];

/** The tenant has its data in place, so its invitations can be read. */
export const hasInvitations = (tenant: { lifecycleState: TenantLifecycleState }): boolean =>
	!WITHOUT_DATA.includes(tenant.lifecycleState);
