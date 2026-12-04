import { describe, expect, it } from 'vitest';
import { isListedScope, listedScopeTenants, TENANT_LIST_PATH } from './scope-options';

describe('which tenants the scope switcher lists', () => {
	const tenants = [
		{ id: 'a', name: 'Active', lifecycleState: 'active' },
		{ id: 's', name: 'Suspended', lifecycleState: 'suspended' },
		{ id: 'x', name: 'Disabled', lifecycleState: 'disabled' },
		{ id: 'g', name: 'Going', lifecycleState: 'deleting' },
		{ id: 'd', name: 'Gone', lifecycleState: 'deleted' },
		{ id: 'h', name: 'Home tenant (state unknown)' }
	];

	it('leaves out only the deleted tenant', () => {
		expect(listedScopeTenants(tenants).map((t) => t.id)).toEqual(['a', 's', 'x', 'g', 'h']);
	});

	it('keeps suspended, disabled and deleting tenants, and one whose state is unknown', () => {
		expect(isListedScope({ lifecycleState: 'suspended' })).toBe(true);
		expect(isListedScope({ lifecycleState: 'disabled' })).toBe(true);
		expect(isListedScope({ lifecycleState: 'deleting' })).toBe(true);
		expect(isListedScope({})).toBe(true);
		expect(isListedScope({ lifecycleState: 'deleted' })).toBe(false);
	});

	it('points at the platform tenant list by its console route', () => {
		expect(TENANT_LIST_PATH).toBe('/admin/platform/tenants/list');
	});
});
