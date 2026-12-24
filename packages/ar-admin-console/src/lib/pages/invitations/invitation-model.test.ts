import { describe, expect, it } from 'vitest';
import { persona } from '#lib/access/personas.js';
import { ApiError } from '#lib/api/api-error.js';
import { sampleTenantInvitations } from '#lib/api/fake/tenant-invitations-fake.js';
import {
	createRefusalKey,
	draftProblems,
	draftToInput,
	emptyDraft,
	matchesFilter,
	signupInvitationAccess,
	tenantInvitationState
} from './invitation-model';

const NOW = 1_000_000;

describe('tenantInvitationState', () => {
	it('reads the state from the uses and the end', () => {
		const state = (maxUses: number | null, useCount: number, expiresAt = NOW + 1) =>
			tenantInvitationState({ maxUses, useCount, expiresAt }, NOW);
		expect(state(1, 0)).toBe('open');
		expect(state(1, 1)).toBe('used');
		expect(state(null, 40)).toBe('open');
		expect(state(5, 4, NOW)).toBe('expired');
		expect(state(1, 1, NOW)).toBe('used');
	});

	it('narrows a list by state', () => {
		const list = sampleTenantInvitations(NOW);
		const ids = (filter: Parameters<typeof matchesFilter>[1]) =>
			list.filter((item) => matchesFilter(item, filter, NOW)).map((item) => item.id);
		expect(ids('open')).toEqual(['ti_1', 'ti_2']);
		expect(ids('used')).toEqual(['ti_3']);
		expect(ids('expired')).toEqual(['ti_4']);
		expect(ids('all')).toHaveLength(4);
	});
});

describe('signupInvitationAccess', () => {
	it('needs both writes to make or cancel', () => {
		expect(signupInvitationAccess(persona('tenant').access).manage).toBe(true);
		expect(signupInvitationAccess(persona('viewer').access).manage).toBe(false);
		expect(
			signupInvitationAccess({
				platform: false,
				roles: [],
				permissions: ['admin:users:read', 'admin:users:write']
			}).manage
		).toBe(false);
	});
});

describe('the new invitation draft', () => {
	it('starts as one use for three days, open to anyone', () => {
		expect(draftToInput(emptyDraft())).toEqual({
			email: null,
			roleId: null,
			groupId: null,
			maxUses: 1,
			expiresInHours: 72
		});
		expect(draftProblems(emptyDraft())).toEqual({});
	});

	it('checks the address and the number of uses', () => {
		const problems = (changes: Partial<ReturnType<typeof emptyDraft>>) =>
			draftProblems({ ...emptyDraft(), ...changes });
		expect(problems({ email: 'no-at-sign' }).email).toBe('inv.new.emailInvalid');
		expect(problems({ email: ' a@example.com ' }).email).toBeUndefined();
		expect(problems({ maxUses: 0 }).maxUses).toBe('inv.new.usesInvalid');
		expect(problems({ maxUses: 1001 }).maxUses).toBe('inv.new.usesInvalid');
		expect(problems({ maxUses: null }).maxUses).toBe('inv.new.usesInvalid');
		expect(problems({ maxUses: null, unlimited: true }).maxUses).toBeUndefined();
		expect(draftToInput({ ...emptyDraft(), unlimited: true }).maxUses).toBeNull();
	});
});

describe('createRefusalKey', () => {
	it('names the refusals the API gives', () => {
		const error = (status: number, code: string, message = '') =>
			createRefusalKey(new ApiError(status, code, message, { error: code }));
		expect(error(403, 'capability_disabled')).toBe('inv.error.mailOff');
		expect(error(400, 'invalid_request', 'role_id is not assignable')).toBe('inv.error.role');
		expect(error(400, 'invalid_request', 'group_id is not active')).toBe('inv.error.group');
		expect(error(403, 'access_denied')).toBe('inv.error.forbidden');
		expect(error(400, 'invalid_request')).toBe('inv.error.invalid');
		expect(error(500, '')).toBe('inv.error.generic');
	});
});
