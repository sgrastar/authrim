import { describe, expect, it } from 'vitest';
import { persona } from '#lib/access/personas.js';
import {
	leavesNoPlatformAdmin,
	platformAdminsAccess,
	platformHoldings,
	platformRolesAccess,
	type PlatformHolding
} from './platform-admin-model';

const holding = (adminId: string, partial: Partial<PlatformHolding> = {}): PlatformHolding => ({
	assignmentId: `asg_${adminId}`,
	adminId,
	active: true,
	permanent: true,
	...partial
});
const without = (holdings: PlatformHolding[], adminId: string) =>
	leavesNoPlatformAdmin(holdings, (item) => item.adminId === adminId);

describe('the last platform administrator', () => {
	it('is kept while alone, and free once there is another', () => {
		expect(without([holding('a')], 'a')).toBe(true);
		expect(without([holding('a'), holding('b')], 'a')).toBe(false);
	});

	it('is not replaced by one out of service', () => {
		const holdings = [holding('a'), holding('b', { active: false })];
		expect(without(holdings, 'a')).toBe(true);
		// The API refuses it for the other one too while a single active one is left.
		expect(without(holdings, 'b')).toBe(true);
	});

	it('is not replaced by one whose role ends', () => {
		const holdings = [holding('a'), holding('b', { permanent: false })];
		expect(without(holdings, 'a')).toBe(true);
		expect(without(holdings, 'b')).toBe(false);
	});

	it('is nobody who does not hold the role', () => {
		expect(without([holding('a')], 'c')).toBe(false);
	});

	it('counts assignments for every tenant only', () => {
		const assignment = {
			id: 'x',
			admin_user_id: 'a',
			email: null,
			name: null,
			expires_at: null,
			created_at: 0,
			user_active: true
		};
		expect(
			platformHoldings([
				{ ...assignment, scope_type: 'tenant' },
				{ ...assignment, id: 'y', scope_type: 'global' }
			])
		).toEqual([{ assignmentId: 'y', adminId: 'a', active: true, permanent: true }]);
	});
});

describe('access', () => {
	it('is for platform administrators only', () => {
		const tenant = persona('tenant').access;
		expect(Object.values(platformAdminsAccess(tenant)).some(Boolean)).toBe(false);
		expect(Object.values(platformRolesAccess(tenant)).some(Boolean)).toBe(false);
		expect(platformAdminsAccess(persona('platform').access)).toMatchObject({
			read: true,
			inviteForm: true,
			grant: true
		});
	});

	it('needs the roles to tell who is one, and the wildcard to give a role', () => {
		const access = (permissions: string[]) =>
			platformAdminsAccess({ platform: true, roles: [], permissions });
		expect(access(['admin:admin_users:*']).read).toBe(false);
		expect(access(['admin:admin_users:*', 'admin:admin_roles:*'])).toMatchObject({
			read: true,
			manage: true,
			inviteForm: false,
			grant: false
		});
	});
});
