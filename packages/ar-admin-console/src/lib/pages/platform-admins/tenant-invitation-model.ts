/** Rules of the tenant invitations page, kept out of the component so they can be tested. */
import type { TenantInvitation } from '#lib/api/tenant-invitations.js';
import type { TenantLifecycleState } from '#lib/api/tenants.js';

export type TenantInvitationState = 'open' | 'used' | 'expired';

/**
 * What the API keeps about an invitation: its uses and its end. "Used" (every use taken) comes
 * before "expired", since it says what became of it.
 */
export function tenantInvitationState(
	invitation: Pick<TenantInvitation, 'maxUses' | 'useCount' | 'expiresAt'>,
	now = Date.now()
): TenantInvitationState {
	if (invitation.maxUses !== null && invitation.useCount >= invitation.maxUses) return 'used';
	return invitation.expiresAt > now ? 'open' : 'expired';
}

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
