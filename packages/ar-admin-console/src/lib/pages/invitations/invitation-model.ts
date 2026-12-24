/** Rules of the sign-up invitation pages, kept out of the components so they can be tested. */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError } from '#lib/api/api-error.js';
import {
	TENANT_INVITATION_MAX_HOURS,
	TENANT_INVITATION_MAX_USES,
	type NewTenantInvitation,
	type TenantInvitation
} from '#lib/api/tenant-invitations.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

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

export type InvitationFilter = TenantInvitationState | 'all';
export const INVITATION_FILTERS: readonly InvitationFilter[] = ['open', 'used', 'expired', 'all'];

export const matchesFilter = (
	invitation: TenantInvitation,
	filter: InvitationFilter,
	now = Date.now()
): boolean => filter === 'all' || tenantInvitationState(invitation, now) === filter;

/** What the admin can do, as the API checks it: making and cancelling need both writes. */
export function signupInvitationAccess(access: AdminAccess) {
	const read = hasPermission(access, 'admin:users:read');
	return {
		read,
		manage:
			read &&
			hasPermission(access, 'admin:users:write') &&
			hasPermission(access, 'admin:roles:write'),
		/** List the roles and groups, to pick one and to show their names. */
		roles: hasPermission(access, 'admin:roles:read'),
		groups: hasPermission(access, 'admin:groups:read')
	};
}

/** The lifetimes offered, in hours; the API takes up to 30 days. */
export const EXPIRY_HOURS = [24, 72, 168, 336, TENANT_INVITATION_MAX_HOURS] as const;
export const DEFAULT_EXPIRY_HOURS = 72;

export interface InvitationDraft {
	email: string;
	roleId: string;
	groupId: string;
	unlimited: boolean;
	maxUses: number | null;
	expiresInHours: number;
}

export const emptyDraft = (): InvitationDraft => ({
	email: '',
	roleId: '',
	groupId: '',
	unlimited: false,
	maxUses: 1,
	expiresInHours: DEFAULT_EXPIRY_HOURS
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function draftProblems(draft: InvitationDraft): {
	email?: MessageKey;
	maxUses?: MessageKey;
} {
	const email = draft.email.trim();
	const uses = draft.maxUses;
	return {
		...(email && !EMAIL.test(email) ? { email: 'inv.new.emailInvalid' as const } : {}),
		...(!draft.unlimited &&
		(uses === null || !Number.isInteger(uses) || uses < 1 || uses > TENANT_INVITATION_MAX_USES)
			? { maxUses: 'inv.new.usesInvalid' as const }
			: {})
	};
}

export function draftToInput(draft: InvitationDraft): NewTenantInvitation {
	return {
		email: draft.email.trim() || null,
		roleId: draft.roleId || null,
		groupId: draft.groupId || null,
		maxUses: draft.unlimited ? null : draft.maxUses,
		expiresInHours: draft.expiresInHours
	};
}

/** What to tell the admin when the API refuses a new invitation. */
export function createRefusalKey(error: unknown): MessageKey {
	if (error instanceof StepUpCancelledError) return 'inv.error.cancelled';
	if (!(error instanceof ApiError)) return 'inv.error.generic';
	const code = typeof error.body.error === 'string' ? error.body.error : error.code;
	if (code === 'capability_disabled') return 'inv.error.mailOff';
	if (code === 'role_tier_below_wildcard') return 'inv.error.role';
	if (/role_id/.test(error.message)) return 'inv.error.role';
	if (/group_id/.test(error.message)) return 'inv.error.group';
	if (error.status === 403) return 'inv.error.forbidden';
	if (error.status === 400) return 'inv.error.invalid';
	return 'inv.error.generic';
}
