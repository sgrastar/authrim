import { describe, expect, it } from 'vitest';
import { hasInvitations, tenantInvitationState } from './tenant-invitation-model';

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
});

describe('hasInvitations', () => {
	it('leaves out tenants without their data', () => {
		expect(hasInvitations({ lifecycleState: 'suspended' })).toBe(true);
		expect(hasInvitations({ lifecycleState: 'provisioning' })).toBe(false);
		expect(hasInvitations({ lifecycleState: 'deleting' })).toBe(false);
	});
});
