/**
 * The team client of the platform's administrators: the default tenant's client, narrowed to
 * those who hold a role for every tenant and to the invitations for one. The Admin API has no
 * list of its own for them, so it is put together from the administrators and the assignments of
 * each role. What the API is known to refuse (the last platform administrator) is marked, so the
 * team pages leave it out.
 */
import type { AdminRolesClient, RoleAssignment } from '#lib/api/admin-roles.js';
import type { AdminListQuery, AdminTeamClient, HeldRole, TeamAdmin } from '#lib/api/admin-team.js';
import { SUPER_ADMIN_ROLE } from '#lib/pages/team/team-model.js';
import {
	leavesNoPlatformAdmin,
	platformHoldings,
	type PlatformHolding
} from './platform-admin-model';

/** The most the API gives in one page. */
const API_PAGE = 100;

export function platformAdminTeam(
	/** The default tenant's administrators. */
	team: AdminTeamClient,
	/** The default tenant's roles. */
	roles: Pick<AdminRolesClient, 'list' | 'assignments'>
): AdminTeamClient {
	/** Every administrator of the default tenant that the filters let through. */
	async function everyAdmin(query: AdminListQuery, signal?: AbortSignal): Promise<TeamAdmin[]> {
		const found = new Map<string, TeamAdmin>();
		for (let page = 1; ; page++) {
			const result = await team.listAdmins({ ...query, page, limit: API_PAGE }, signal);
			for (const admin of result.admins) found.set(admin.id, admin);
			if (result.admins.length === 0 || page >= result.totalPages) return [...found.values()];
		}
	}

	return {
		...team,

		async listAdmins(query, signal) {
			const [admins, held] = await Promise.all([
				everyAdmin(query, signal),
				roles.list(signal).then((list) =>
					Promise.all(
						list.map(async (role) => ({
							role,
							assignments: (await roles.assignments(role.id, signal)).filter(
								(assignment) => assignment.scope_type === 'global' && !assignment.user_deleted
							)
						}))
					)
				)
			]);
			const holdings = platformHoldings(
				held
					.filter(({ role }) => role.name === SUPER_ADMIN_ROLE)
					.flatMap(({ assignments }) => assignments)
			);
			const matching = admins.flatMap((admin): TeamAdmin[] => {
				const global = held.filter(({ assignments }) =>
					assignments.some((assignment) => assignment.admin_user_id === admin.id)
				);
				if (global.length === 0) return [];
				return [
					{
						...admin,
						global_roles: global.map(({ role }) => ({
							name: role.name,
							display_name: role.display_name
						})),
						last_platform_admin: isLast(holdings, admin.id)
					}
				];
			});
			const start = (query.page - 1) * query.limit;
			return {
				admins: matching.slice(start, start + query.limit),
				total: matching.length,
				page: query.page,
				totalPages: Math.ceil(matching.length / query.limit)
			};
		},

		async getAdmin(adminId, signal) {
			const admin = await team.getAdmin(adminId, signal);
			const platformRole = admin.roles.find(isPlatformRole);
			if (!platformRole) return admin;
			const assignments: RoleAssignment[] = await roles.assignments(platformRole.role_id, signal);
			const holdings = platformHoldings(assignments);
			return {
				...admin,
				last_platform_admin: isLast(holdings, adminId),
				roles: admin.roles.map((role) =>
					isPlatformRole(role)
						? {
								...role,
								refuses: {
									remove: leavesNoPlatformAdmin(
										holdings,
										(holding) => holding.assignmentId === role.assignment_id
									),
									// The API changes an assignment only for a role below the caller's, and
									// nobody ranks above the super administrator.
									expiry: true
								}
							}
						: role
				)
			};
		},

		async listInvitations(includeCompleted, signal) {
			return (await team.listInvitations(includeCompleted, signal)).filter(
				(invitation) => invitation.scope_type === 'global'
			);
		}
	};
}

const isPlatformRole = (role: HeldRole) =>
	role.name === SUPER_ADMIN_ROLE && role.scope_type === 'global';

const isLast = (holdings: readonly PlatformHolding[], adminId: string) =>
	leavesNoPlatformAdmin(holdings, (holding) => holding.adminId === adminId);
