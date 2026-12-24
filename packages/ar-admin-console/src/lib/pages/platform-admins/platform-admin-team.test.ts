import { describe, expect, it } from 'vitest';
import type { RoleAssignment } from '#lib/api/admin-roles.js';
import { fakeAdminRoles } from '#lib/api/fake/admin-roles-fake.js';
import { fakeAdminTeam } from '#lib/api/fake/admin-team-fake.js';
import { platformAdminTeam } from './platform-admin-team';
import { platformAssignments, platformHoldingsOfAdmins } from './platform-admin-samples';

const team = (assignments: Record<string, RoleAssignment[]>) =>
	platformAdminTeam(
		fakeAdminTeam({ holdings: platformHoldingsOfAdmins() }),
		fakeAdminRoles({ assignments })
	);
const query = { page: 1, limit: 20 };

describe('platformAdminTeam', () => {
	it('lists only those with a role for every tenant, with these roles', async () => {
		const page = await team(platformAssignments()).listAdmins(query);
		expect(page.total).toBe(2);
		expect(page.admins.map((admin) => [admin.id, admin.global_roles?.map((r) => r.name)])).toEqual([
			['adm_1', ['ar_super_admin']],
			['adm_2', ['ar_super_admin', 'ar_viewer']]
		]);
		expect(page.admins.some((admin) => admin.last_platform_admin)).toBe(false);
	});

	it('pages and filters what is left', async () => {
		const client = team(platformAssignments());
		await expect(client.listAdmins({ page: 2, limit: 1 })).resolves.toMatchObject({
			admins: [{ id: 'adm_2' }],
			total: 2,
			totalPages: 2
		});
		await expect(client.listAdmins({ ...query, email: 'ken' })).resolves.toMatchObject({
			total: 1
		});
	});

	it('leaves out a deleted account whose assignment stays behind', async () => {
		const assignments = platformAssignments();
		assignments.role_ar_super_admin[0].user_deleted = true;
		const page = await team(assignments).listAdmins(query);
		expect(page.admins.map((admin) => admin.id)).toEqual(['adm_2']);
	});

	it('marks the last one, in the list and on the page', async () => {
		const assignments = platformAssignments();
		assignments.role_ar_super_admin.splice(1);
		const client = team(assignments);
		const page = await client.listAdmins(query);
		expect(page.admins.map((admin) => admin.last_platform_admin)).toEqual([true, false]);
		const admin = await client.getAdmin('adm_1');
		expect(admin.last_platform_admin).toBe(true);
		expect(admin.roles[0].refuses).toEqual({ remove: true, expiry: true });
	});

	it('shows only the invitations for every tenant', async () => {
		const invitations = await team({}).listInvitations(true);
		expect(invitations.map((invitation) => invitation.id)).toEqual(['inv_2']);
	});
});
