import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError, ReleasePausedError } from '#lib/api/api-error.js';
import { ageDays, isStalePreview, retentionEffect } from './lifecycle-model';

const DAY = 86_400_000;

describe('lifecycle model', () => {
	it('counts whole days since creation', () => {
		expect(ageDays(0, 2 * DAY + 1)).toBe(2);
		expect(ageDays(DAY, 0)).toBe(0);
	});

	it('counts what applying a preview would do', () => {
		const item = (previousDueAt: number | null, newDueAt: number | null) => ({
			userId: 'u',
			createdAt: 0,
			previousDueAt,
			newDueAt
		});
		const preview = {
			token: 't',
			expiresAt: 100,
			days: 1,
			dueNow: 2,
			nextCursor: null,
			items: [item(null, 5), item(null, 50), item(5, 5), item(9, null)]
		};
		expect(retentionEffect(preview, 10)).toEqual({ changed: 3, deletedNext: 1 });
	});

	it('takes only the API’s 409 on a preview as stale', () => {
		expect(isStalePreview(new ConflictError('', { error: 'retention_policy_changed' }))).toBe(true);
		expect(isStalePreview(new ApiError(503, 'retention_apply_unavailable', ''))).toBe(false);
		expect(
			isStalePreview(new ReleasePausedError(409, 'ADMIN_MUTATION_PAUSED_FOR_RELEASE', ''))
		).toBe(false);
	});
});
