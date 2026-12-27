import { describe, expect, it } from 'vitest';
import { sampleAdminPolicies } from '#lib/api/fake/admin-policies-fake.js';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import {
	adminPoliciesAccess,
	adminPolicyErrorKey,
	changesOf,
	checkDraft,
	draftOf,
	emptyDraft,
	parseConditions
} from './admin-policies-model';

/** A platform admin who may list administrators: the default tenant is named only to them. */
const admin = (...permissions: string[]) => ({
	platform: true,
	roles: [],
	permissions: ['admin:admin_users:read', ...permissions]
});

describe('admin policy access', () => {
	it('follows the admin_roles permissions, each level needing the one below', () => {
		expect(adminPoliciesAccess(null)).toEqual({ read: false, write: false, remove: false });
		expect(adminPoliciesAccess({ platform: false, roles: [], permissions: ['*'] }).read).toBe(
			false
		);
		expect(
			adminPoliciesAccess({ platform: true, roles: [], permissions: ['admin:admin_roles:read'] })
				.read
		).toBe(false);
		expect(adminPoliciesAccess(admin('admin:admin_roles:write'))).toEqual({
			read: false,
			write: false,
			remove: false
		});
		expect(
			adminPoliciesAccess(admin('admin:admin_roles:read', 'admin:admin_roles:delete'))
		).toEqual({ read: true, write: false, remove: false });
		expect(adminPoliciesAccess(admin('admin:admin_roles:*'))).toEqual({
			read: true,
			write: true,
			remove: true
		});
	});
});

describe('the policy form', () => {
	it('asks for a name, a resource pattern, a priority and an action', () => {
		const { input, problems } = checkDraft(
			{ ...emptyDraft(), priority: null, actions: [''] },
			true
		);
		expect(input).toBeNull();
		expect(Object.keys(problems).sort()).toEqual([
			'actions',
			'name',
			'priority',
			'resourcePattern'
		]);
	});

	it('takes conditions only as a JSON object', () => {
		expect(parseConditions('')).toEqual({});
		expect(parseConditions('{"roles":["a"]}')).toEqual({ roles: ['a'] });
		expect(parseConditions('[1]')).toBeNull();
		expect(parseConditions('null')).toBeNull();
		expect(parseConditions('{')).toBeNull();
	});

	it('sends only what changed, however the JSON is laid out', () => {
		const policy = sampleAdminPolicies()[1];
		const draft = draftOf(policy);
		draft.conditions = JSON.stringify(policy.conditions);
		expect(changesOf(policy, checkDraft(draft, false).input!)).toEqual({});
		draft.description = '';
		draft.actions = ['delete', 'update'];
		expect(changesOf(policy, checkDraft(draft, false).input!)).toEqual({
			description: '',
			actions: ['delete', 'update']
		});
	});
});

describe('refusals', () => {
	it('names the cause', () => {
		expect(adminPolicyErrorKey(new ConflictError('x', {}))).toBe('apo.error.conflict');
		expect(adminPolicyErrorKey(new ApiError(404, 'not_found', 'x'))).toBe('apo.error.notFound');
		expect(adminPolicyErrorKey(new Error('x'))).toBe('apo.error.generic');
	});
});
