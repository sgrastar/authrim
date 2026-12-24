/**
 * Who administers the platform, worked out from what the Admin API says.
 *
 * There is no separate kind of account: a platform administrator is an administrator of the
 * deployment's default tenant who holds a role for every tenant (a `global` assignment). Groups
 * give tenant roles only, so the direct assignments of each role name all of them.
 */
import { teamAccess, type AdminAccess, type TeamAccess } from '#lib/access/access.js';
import type { RoleAssignment } from '#lib/api/admin-roles.js';

/**
 * What the admin can do on Platform → Administrators → Administrator users: the team pages'
 * rules, for platform administrators only. Reading also takes the roles' read permission (it is
 * the assignments that say who is one), and giving a role or inviting takes the authority to
 * give one for every tenant, since nothing else is given here.
 */
export function platformAdminsAccess(access: AdminAccess): TeamAccess {
	const team = teamAccess(access);
	if (!access.platform || !team.read || !team.roles) return NOTHING;
	return {
		...team,
		inviteForm: team.inviteForm && team.global,
		grant: team.grant && team.global
	};
}

/** The same for Platform → Administrators → Administrator roles. */
export function platformRolesAccess(access: AdminAccess): TeamAccess {
	return access.platform ? teamAccess(access) : NOTHING;
}

const NOTHING: TeamAccess = teamAccess({ platform: false, roles: [], permissions: [] });

/** One current assignment of the super administrator role for every tenant. */
export interface PlatformHolding {
	assignmentId: string;
	adminId: string;
	/** The account is in service: only these count as administrators left. */
	active: boolean;
	permanent: boolean;
}

export function platformHoldings(assignments: readonly RoleAssignment[]): PlatformHolding[] {
	return assignments
		.filter((assignment) => assignment.scope_type === 'global')
		.map((assignment) => ({
			assignmentId: assignment.id,
			adminId: assignment.admin_user_id,
			active: assignment.user_active === true,
			permanent: assignment.expires_at === null
		}));
}

/**
 * Whether the API refuses to take `gone` away (409 `last_platform_admin`), as
 * `wouldLeaveNoPlatformAdmin` in ar-management decides: an active platform administrator must
 * remain, and a permanent one must not be left to ones whose role ends.
 */
export function leavesNoPlatformAdmin(
	holdings: readonly PlatformHolding[],
	gone: (holding: PlatformHolding) => boolean
): boolean {
	const taken = holdings.filter(gone);
	if (taken.length === 0) return false;
	const admins = (kept: (holding: PlatformHolding) => boolean) =>
		new Set(holdings.filter((item) => item.active && kept(item)).map((item) => item.adminId)).size;
	const active = admins(() => true);
	if (active <= 1) return active > 0;
	if (admins((item) => !gone(item)) === 0) return true;
	return (
		taken.some((item) => item.permanent) &&
		admins((item) => item.permanent && !gone(item)) === 0 &&
		admins((item) => item.permanent) > 0
	);
}
