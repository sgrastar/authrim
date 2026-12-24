/** Two super administrators, one of them also a viewer, for this folder's stories and tests. */
import type { RoleAssignment } from '#lib/api/admin-roles.js';
import { sampleHoldings, type Holdings } from '#lib/api/fake/admin-team-fake.js';

const direct = (assignment: string, name: string, display: string) => ({
	role_id: `role_${name}`,
	name,
	display_name: display,
	scope_type: 'global' as const,
	assignment_id: assignment,
	source: 'direct' as const,
	group: null,
	assigned_at: 0,
	expires_at: null
});

export function platformHoldingsOfAdmins(): Record<string, Holdings> {
	const holdings = sampleHoldings();
	holdings.adm_1.roles = [direct('pas_1', 'ar_super_admin', 'Super Administrator')];
	holdings.adm_2.roles = [
		direct('pas_2', 'ar_super_admin', 'Super Administrator'),
		direct('pas_3', 'ar_viewer', 'Viewer')
	];
	return holdings;
}

/** The same, as the roles API lists them; and one held for the default tenant alone. */
export function platformAssignments(): Record<string, RoleAssignment[]> {
	const assignment = (
		id: string,
		adminId: string,
		scope: RoleAssignment['scope_type'] = 'global'
	): RoleAssignment => ({
		id,
		admin_user_id: adminId,
		email: null,
		name: null,
		scope_type: scope,
		expires_at: null,
		created_at: 0,
		user_active: true,
		user_deleted: false
	});
	return {
		role_ar_super_admin: [assignment('pas_1', 'adm_1'), assignment('pas_2', 'adm_2')],
		role_ar_viewer: [assignment('pas_3', 'adm_2'), assignment('pas_4', 'adm_5', 'tenant')]
	};
}
