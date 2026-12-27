import {
	ADMIN_STEP_UP_OPERATIONS,
	adminStepUpL3Allowed
} from '@authrim/ar-lib-core/services/admin-step-up';
import { describe, expect, it } from 'vitest';
import { STEP_UP_CATALOG } from './step-up-catalog';
import { firstRaisedLevel, levelChoices, raisableOperations } from './step-up-levels';
import { TEAM } from './placement';
import { sectionWanted } from './settings-model';

describe('the levels an operation can be given', () => {
	it('knows the same operations and levels as the API', () => {
		expect(STEP_UP_CATALOG).toEqual(ADMIN_STEP_UP_OPERATIONS);
		for (const operation of Object.keys(ADMIN_STEP_UP_OPERATIONS)) {
			const allowed = adminStepUpL3Allowed(operation as keyof typeof ADMIN_STEP_UP_OPERATIONS);
			expect(levelChoices(operation).includes('L3'), operation).toBe(allowed);
		}
	});

	it('never goes below the built-in level', () => {
		expect(levelChoices('client.secret.rotate')).toEqual(['L1', 'L2', 'L3']);
		expect(levelChoices('tenant.backup.export')).toEqual(['L1', 'L2', 'L3']);
		expect(levelChoices('admin.account.suspend')).toEqual(['L1', 'L2', 'L3']);
		expect(levelChoices('unknown.operation')).toEqual([]);
	});

	it('does not offer two-person approval for approving itself', () => {
		expect(levelChoices('admin_step_up.approval.decide')).toEqual(['L2']);
		expect(raisableOperations({})).not.toContain('admin_step_up.approval.decide');
	});

	it('adds an operation one above its own level, once', () => {
		expect(firstRaisedLevel('client.secret.rotate')).toBe('L2');
		expect(firstRaisedLevel('admin.account.suspend')).toBe('L1');
		expect(firstRaisedLevel('admin_step_up.approval.decide')).toBeUndefined();
		expect(raisableOperations({ 'client.secret.rotate': 'L3' })).not.toContain(
			'client.secret.rotate'
		);
	});
});

describe('the two-person approval section', () => {
	const section = TEAM.sections.find((candidate) => candidate.id === 'admin-step-up-approval')!;
	const overrides = (v: unknown) => ({ 'security:admin_step_up_overrides': { v, here: true } });

	it('is wanted once an operation is L3, or one of its settings is set', () => {
		expect(sectionWanted(section, overrides({ 'client.secret.rotate': 'L2' }))).toBe(false);
		expect(sectionWanted(section, overrides({ 'client.secret.rotate': 'L3' }))).toBe(true);
		expect(
			sectionWanted(section, {
				'security:admin_step_up_l3_max_open_requests': { v: 5, here: true }
			})
		).toBe(true);
	});
});
