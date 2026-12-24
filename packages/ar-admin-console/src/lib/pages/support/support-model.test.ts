import { describe, expect, it } from 'vitest';
import { persona } from '#lib/access/personas.js';
import { approvalStatus, countRange, filterOf, supportAccess } from './support-model';

describe('supportAccess', () => {
	it('follows both checks of the API for each part', () => {
		expect(supportAccess(persona('support').access)).toEqual({
			registry: true,
			count: true,
			requests: true,
			result: true,
			admins: false
		});
		// A viewer may preview nothing: any POST there needs the permission to request actions.
		expect(supportAccess(persona('viewer').access)).toMatchObject({ registry: true, count: false });
		expect(
			supportAccess({
				platform: false,
				roles: [],
				permissions: ['admin:support_ops:cohorts:preview', 'admin:support_ops:actions:read']
			})
		).toMatchObject({ count: false, result: false });
	});
});

describe('filterOf', () => {
	const now = new Date('2026-11-27T09:00:00Z');

	it('sends only what was chosen', () => {
		expect(filterOf({ preset: 'custom' }, '', now)).toEqual({});
		expect(filterOf({ preset: '24h' }, 'no', now)).toEqual({
			createdFrom: now.getTime() - 86_400_000,
			createdTo: now.getTime(),
			emailVerified: false
		});
	});

	it('refuses a period that ends before it starts', () => {
		const reversed = {
			preset: 'custom' as const,
			from: '2026-11-02T00:00:00Z',
			to: '2026-11-01T00:00:00Z'
		};
		expect(filterOf(reversed, '', now)).toBeNull();
	});
});

describe('countRange', () => {
	it('says what a rounded count stands for', () => {
		expect(countRange(120, 10)).toEqual({ from: 120, to: 129 });
		expect(countRange(0, 10)).toEqual({ from: 0, to: 0 });
		expect(countRange(null, 10)).toBeNull();
	});
});

describe('approvalStatus', () => {
	it('shows a pending request past its end as expired', () => {
		expect(approvalStatus({ status: 'pending', expiresAt: 10 }, 9)).toBe('pending');
		expect(approvalStatus({ status: 'pending', expiresAt: 10 }, 10)).toBe('expired');
		expect(approvalStatus({ status: 'approved', expiresAt: 10 }, 99)).toBe('approved');
		expect(approvalStatus({ status: 'odd', expiresAt: 10 }, 9)).toBeNull();
	});
});
