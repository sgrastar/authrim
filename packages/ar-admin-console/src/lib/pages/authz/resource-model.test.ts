import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import { samplePermissions } from '#lib/api/fake/check-resources-fake.js';
import {
	isResourceId,
	isResourceName,
	permissionInputOf,
	permissionProblems,
	permissionState,
	relationsOf,
	replacedExisting,
	resourceRefusal,
	sameRelations,
	typeDraftOf
} from './resource-model';

describe('resource grammar', () => {
	it('takes the names and ids the registry takes', () => {
		expect(isResourceName('shared_doc2')).toBe(true);
		for (const name of ['', 'Doc', '2doc', 'my-doc', 'a'.repeat(65)])
			expect(isResourceName(name), name).toBe(false);
		expect(isResourceId('Doc-1/é')).toBe(true);
		for (const id of ['', 'a b', 'a:b', '.', '..', '__type__', 'a'.repeat(257)])
			expect(isResourceId(id), id).toBe(false);
		// Characters, not UTF-16 units.
		expect(isResourceId('😀'.repeat(256))).toBe(true);
	});
});

describe('the actions of a type', () => {
	it('tells a type that was replaced from one that was just made', () => {
		const made = { resource_type: 'a', relations: {}, created_at: 5, updated_at: 5 };
		expect(replacedExisting(made)).toBe(false);
		expect(replacedExisting({ ...made, updated_at: 9 })).toBe(true);
		expect(replacedExisting({ ...made, created_at: null })).toBe(false);
	});

	it('goes to rows and back, trimmed', () => {
		const draft = typeDraftOf({ read: 'viewer' });
		draft.actions.push({ action: ' write ', relation: ' editor' });
		expect(relationsOf(draft)).toEqual({ read: 'viewer', write: 'editor' });
	});

	it('compares maps whatever their order', () => {
		expect(sameRelations({ a: 'x', b: 'y' }, { b: 'y', a: 'x' })).toBe(true);
		expect(sameRelations({ a: 'x' }, { a: 'y' })).toBe(false);
		expect(sameRelations({ a: 'x' }, { b: 'x' })).toBe(false);
		expect(sameRelations({ a: 'x' }, {})).toBe(false);
	});
});

describe('a per-resource permission', () => {
	const form = {
		subject_type: 'role' as const,
		subject_id: 'role_1',
		resource_type: 'document',
		resource_id: ' doc_1 ',
		actions: ['read', ' ', '*']
	};

	it('is sent trimmed, without blank actions', () => {
		expect(permissionProblems(form)).toEqual({});
		expect(permissionInputOf(form, null)).toMatchObject({
			resource_id: 'doc_1',
			actions: ['read', '*']
		});
	});

	it('says what is missing or wrong', () => {
		expect(
			permissionProblems({
				...form,
				subject_id: '',
				resource_type: 'Doc',
				resource_id: 'a:b',
				actions: ['']
			})
		).toEqual({
			subject_id: 'az.grant.roleRequired',
			resource_type: 'res.name.invalid',
			resource_id: 'res.id.invalid',
			actions: 'res.perm.actionsRequired'
		});
		expect(permissionProblems({ ...form, actions: ['Read'] }).actions).toBe('res.name.invalid');
	});

	it('counts only while it is active, not ended, and has no condition', () => {
		expect(samplePermissions().map((row) => permissionState(row))).toEqual([
			'effective',
			'effective',
			'expired',
			'conditional',
			'entitlement'
		]);
		expect(permissionState({ ...samplePermissions()[0], active: false })).toBe('inactive');
		expect(permissionState({ ...samplePermissions()[0], actions: [] })).toBe('unusable');
	});
});

describe('refusals', () => {
	it('tells a changed type from a permission that exists', () => {
		const conflict = new ConflictError('x', { error: 'conflict' });
		expect(resourceRefusal(conflict, 'type').key).toBe('res.error.typeChanged');
		expect(resourceRefusal(conflict, 'permission').key).toBe('res.error.permissionExists');
	});

	it('says who may change it on a 403, unless the capability is off', () => {
		expect(resourceRefusal(new ApiError(403, 'forbidden', 'x'), 'type').key).toBe(
			'res.error.typeForbidden'
		);
		expect(resourceRefusal(new ApiError(403, 'capability_disabled', 'x'), 'type').key).toBe(
			'az.error.capability'
		);
	});
});
