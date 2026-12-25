import { describe, expect, it } from 'vitest';
import type { AdminAccess } from '#lib/access/access.js';
import { sampleAdminAttributes } from '#lib/api/fake/admin-attributes-fake.js';
import { ApiError, ConflictError } from '#lib/api/api-error.js';
import {
	adminAttributesAccess,
	attributeDraftFrom,
	attributeErrorKey,
	attributeInput,
	attributePatch,
	attributeProblems,
	emptyAttributeDraft,
	withAttribute
} from './admin-attributes-model';

const admin = (permissions: string[], platform = true): AdminAccess => ({
	platform,
	roles: [],
	permissions
});

const [clearance, department] = sampleAdminAttributes();

describe('who may use admin attributes', () => {
	const read = ['admin:admin_users:read', 'admin:admin_roles:read'];

	it('needs both read permissions, on the platform', () => {
		expect(adminAttributesAccess(admin(read)).read).toBe(true);
		expect(adminAttributesAccess(admin([read[0]])).read).toBe(false);
		expect(adminAttributesAccess(admin([read[1]])).read).toBe(false);
		expect(adminAttributesAccess(admin(['*'], false)).read).toBe(false);
	});

	it('needs both write permissions to change, and delete also the roles write', () => {
		expect(adminAttributesAccess(admin([...read, 'admin:admin_users:write']))).toMatchObject({
			write: false,
			remove: false
		});
		expect(adminAttributesAccess(admin([...read, 'admin:admin_users:delete']))).toMatchObject({
			remove: false
		});
		expect(
			adminAttributesAccess(admin([...read, 'admin:admin_roles:write', 'admin:admin_users:write']))
		).toEqual({ read: true, write: true, remove: false });
		expect(
			adminAttributesAccess(admin([...read, 'admin:admin_roles:write', 'admin:admin_users:delete']))
		).toEqual({ read: true, write: false, remove: true });
	});
});

describe('the attribute draft', () => {
	it('asks for a name, values for a choice, an ordered range and a readable pattern', () => {
		const draft = emptyAttributeDraft();
		expect(attributeProblems(draft).name).toBe('aat.form.nameRequired');
		expect(attributeProblems({ ...draft, type: 'enum' }).allowedValues).toBeDefined();
		expect(
			attributeProblems({ ...draft, type: 'number', minValue: 3, maxValue: 1 }).range
		).toBeDefined();
		expect(attributeProblems({ ...draft, regexPattern: '(' }).regexPattern).toBeDefined();
		expect(attributeProblems({ ...draft, name: 'x', type: 'date', regexPattern: '(' })).toEqual({});
	});

	it('sends only the rules of the chosen type', () => {
		const input = attributeInput({
			...emptyAttributeDraft(),
			name: ' level ',
			type: 'number',
			allowedValues: ['a'],
			regexPattern: 'x',
			minValue: 0
		});
		expect(input).toEqual({
			name: 'level',
			type: 'number',
			minValue: 0,
			required: false,
			multiValued: false
		});
	});

	it('patches nothing when nothing changed', () => {
		for (const attribute of sampleAdminAttributes()) {
			expect(attributePatch(attribute, attributeDraftFrom(attribute))).toEqual({});
		}
	});

	it('patches changes and clears with null', () => {
		expect(
			attributePatch(clearance, {
				...attributeDraftFrom(clearance),
				displayName: ' ',
				minValue: null
			})
		).toEqual({ displayName: null, minValue: null });
		expect(
			attributePatch(department, {
				...attributeDraftFrom(department),
				allowedValues: ['engineering', ' '],
				required: true
			})
		).toEqual({ allowedValues: ['engineering'], required: true });
	});
});

describe('the list and the errors', () => {
	it('keeps the list by name', () => {
		const list = withAttribute([department], clearance);
		expect(list.map((item) => item.name)).toEqual(['clearance_level', 'department']);
		expect(withAttribute(list, clearance)).toHaveLength(2);
	});

	it('names the refusal', () => {
		expect(attributeErrorKey(new ConflictError('x', {}))).toBe('aat.error.nameTaken');
		expect(attributeErrorKey(new ApiError(404, 'not_found', 'x'))).toBe('aat.error.notFound');
		expect(attributeErrorKey(new Error('x'))).toBe('aat.error.generic');
	});
});
