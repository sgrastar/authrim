import { describe, expect, it } from 'vitest';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError, ConflictError, ReleasePausedError } from '#lib/api/api-error.js';
import type { EndUserIssuance } from '#lib/api/credential-issuance.js';
import {
	acceptedLevels,
	disablesIssuance,
	draftOf,
	failureKey,
	isConflict,
	isDirty,
	narrowsIssuance,
	KEY_STORAGE_LABEL
} from './credential-issuance-model';
import { KEY_STORAGE_LEVELS } from '#lib/api/credential-issuance.js';

const setting: EndUserIssuance = {
	revision: 2,
	enabled: true,
	allowedRoles: [
		{ id: 'a', name: 'A' },
		{ id: 'b', name: null }
	],
	minimumKeyStorage: 'iso_18045_moderate',
	updatedAt: 1,
	updatedBy: 'x'
};

describe('credential issuance form', () => {
	it('starts clean, and ignores the order roles were picked in', () => {
		expect(isDirty(setting, draftOf(setting))).toBe(false);
		expect(isDirty(setting, { ...draftOf(setting), allowedRoleIds: ['b', 'a'] })).toBe(false);
	});

	it('sees each kind of change', () => {
		const draft = draftOf(setting);
		expect(isDirty(setting, { ...draft, enabled: false })).toBe(true);
		expect(isDirty(setting, { ...draft, minimumKeyStorage: 'iso_18045_high' })).toBe(true);
		expect(isDirty(setting, { ...draft, allowedRoleIds: ['a'] })).toBe(true);
		expect(isDirty(setting, { ...draft, allowedRoleIds: ['a', 'c'] })).toBe(true);
	});

	it('holds only the save that turns issuance off', () => {
		const draft = draftOf(setting);
		expect(disablesIssuance(setting, { ...draft, enabled: false })).toBe(true);
		expect(disablesIssuance(setting, draft)).toBe(false);
		expect(disablesIssuance({ ...setting, enabled: false }, { ...draft, enabled: false })).toBe(
			false
		);
	});

	it('holds a save that narrows who qualifies, not one that widens', () => {
		const draft = draftOf(setting);
		// Removing a role while on.
		expect(narrowsIssuance(setting, { ...draft, allowedRoleIds: ['a'] })).toBe(true);
		// Adding a role, or lifting the restriction.
		expect(narrowsIssuance(setting, { ...draft, allowedRoleIds: ['a', 'b', 'c'] })).toBe(false);
		expect(narrowsIssuance(setting, { ...draft, allowedRoleIds: [] })).toBe(false);
		// From no restriction to a list.
		const open = { ...setting, allowedRoles: [] };
		expect(narrowsIssuance(open, { ...draft, allowedRoleIds: ['a'] })).toBe(true);
		// Turning it off is the disable confirmation; turning it on narrows nothing.
		expect(narrowsIssuance(setting, { ...draft, enabled: false, allowedRoleIds: [] })).toBe(false);
		expect(narrowsIssuance({ ...open, enabled: false }, { ...draft, allowedRoleIds: ['a'] })).toBe(
			false
		);
	});

	it('names every key storage level and accepts it and the stronger ones', () => {
		for (const level of KEY_STORAGE_LEVELS) expect(KEY_STORAGE_LABEL[level]).toBeTruthy();
		expect(acceptedLevels('iso_18045_moderate')).toEqual(['iso_18045_moderate', 'iso_18045_high']);
		expect(acceptedLevels('iso_18045_basic')).toEqual([...KEY_STORAGE_LEVELS]);
	});

	it('words a failed save, telling a conflict from a release pause', () => {
		expect(failureKey(new ConflictError('x', {}))).toBe('ci.err.conflict');
		expect(isConflict(new ConflictError('x', {}))).toBe(true);
		expect(failureKey(new ApiError(400, 'invalid_request', 'x'))).toBe('ci.err.invalid');
		expect(failureKey(new ApiError(403, 'forbidden', 'x'))).toBe('ci.err.forbidden');
		expect(failureKey(new StepUpCancelledError())).toBe('settings.stepUpCancelled');
		const paused = new ReleasePausedError(409, 'ADMIN_MUTATION_PAUSED_FOR_RELEASE', 'x');
		expect(failureKey(paused)).toBe('common.releasePaused');
		expect(isConflict(paused)).toBe(false);
		expect(failureKey(new Error('boom'))).toBe('common.saveFailed');
	});
});
