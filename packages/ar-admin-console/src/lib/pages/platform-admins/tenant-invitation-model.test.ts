import { describe, expect, it } from 'vitest';
import { hasInvitations } from './tenant-invitation-model';

describe('hasInvitations', () => {
	it('leaves out tenants without their data', () => {
		expect(hasInvitations({ lifecycleState: 'suspended' })).toBe(true);
		expect(hasInvitations({ lifecycleState: 'provisioning' })).toBe(false);
		expect(hasInvitations({ lifecycleState: 'deleting' })).toBe(false);
	});
});
