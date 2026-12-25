import { describe, expect, it } from 'vitest';
import type { AdminAccess } from '#lib/access/access.js';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import {
	adminRelationshipsAccess,
	emptyRelationshipForm,
	readEnd,
	relationshipErrorKey,
	relationshipInput,
	relationshipProblems
} from './admin-relationships-model';

/** A platform admin who may list administrators: the default tenant is named only to them. */
const access = (...permissions: string[]): AdminAccess => ({
	platform: true,
	roles: [],
	permissions: ['admin:admin_users:read', ...permissions]
});

describe('access', () => {
	it('mirrors the read, write and delete permissions', () => {
		expect(adminRelationshipsAccess(access())).toEqual({
			read: false,
			write: false,
			remove: false,
			admins: true
		});
		// Not a platform admin, or one who may not list administrators: no page.
		expect(adminRelationshipsAccess({ platform: false, roles: [], permissions: ['*'] }).read).toBe(
			false
		);
		expect(
			adminRelationshipsAccess({
				platform: true,
				roles: [],
				permissions: ['admin:admin_roles:read']
			}).read
		).toBe(false);
		expect(adminRelationshipsAccess(access('admin:admin_roles:read'))).toMatchObject({
			read: true,
			write: false,
			remove: false
		});
		expect(
			adminRelationshipsAccess(access('admin:admin_roles:read', 'admin:admin_roles:write'))
		).toMatchObject({ write: true, remove: false });
		expect(adminRelationshipsAccess(access('*'))).toEqual({
			read: true,
			write: true,
			remove: true,
			admins: true
		});
	});
});

describe('the new relationship form', () => {
	it('needs a type and both ends', () => {
		expect(Object.keys(relationshipProblems(emptyRelationshipForm()))).toEqual([
			'relationship_type',
			'from_id',
			'to_id'
		]);
		const full = { ...emptyRelationshipForm('t'), from_id: 'a', to_id: 'b' };
		expect(relationshipProblems(full)).toEqual({});
	});

	it('sends an end only when one was given', () => {
		const form = { ...emptyRelationshipForm('t'), from_id: ' a ', to_id: 'b' };
		expect(relationshipInput(form, null)).not.toHaveProperty('expires_at');
		expect(relationshipInput(form, 5)).toMatchObject({ from_id: 'a', expires_at: 5 });
	});

	it('refuses an incomplete or past end', () => {
		expect(readEnd('', undefined, false)).toEqual({ ms: null });
		expect(readEnd('', undefined, true).problem).toBe('arl.end.invalid');
		expect(readEnd('x', undefined, false).problem).toBe('arl.end.invalid');
		expect(readEnd('x', 10, false, 20).problem).toBe('arl.end.past');
		expect(readEnd('x', 30, false, 20)).toEqual({ ms: 30 });
	});
});

describe('refusals', () => {
	it('says what happened', () => {
		expect(relationshipErrorKey(new ConflictError('', {}), 'relationship')).toBe(
			'arl.error.exists'
		);
		expect(relationshipErrorKey(new ConflictError('', {}), 'type')).toBe('arl.error.typeExists');
		expect(
			relationshipErrorKey(new ApiError(404, 'not_found', 'Admin user not found'), 'relationship')
		).toBe('arl.error.adminMissing');
		expect(relationshipErrorKey(new ApiError(404, 'not_found', 'x'), 'type')).toBe(
			'arl.error.gone'
		);
		expect(relationshipErrorKey(new Error('x'), 'type')).toBe('arl.error.failed');
	});
});
