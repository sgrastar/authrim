import { describe, expect, it } from 'vitest';
import { ApiError, RejectedError, ReleasePausedError } from '#lib/api/api-error.js';
import {
	canSaveCount,
	platformScaleAccess,
	scaleErrorKey,
	sharePercent
} from './platform-scale-model';

const who = (over: Partial<Parameters<typeof platformScaleAccess>[0]>) => ({
	platform: true,
	roles: ['ar_super_admin'],
	permissions: ['*'],
	...over
});

describe('platformScaleAccess', () => {
	it('opens for a global super admin only', () => {
		expect(platformScaleAccess(who({}))).toEqual({ read: true, write: true });
		expect(platformScaleAccess(who({ platform: false }))).toEqual({ read: false, write: false });
		expect(platformScaleAccess(who({ roles: ['ar_admin'] }))).toEqual({
			read: false,
			write: false
		});
		expect(platformScaleAccess(who({ permissions: ['admin:settings:read'] }))).toEqual({
			read: true,
			write: false
		});
	});
});

describe('canSaveCount', () => {
	it('takes a new whole number from 1 to 256', () => {
		expect(canSaveCount(8, 4)).toBe(true);
		for (const draft of [null, 0, 257, 1.5, 4]) expect(canSaveCount(draft, 4)).toBe(false);
	});

	it('takes only the required number when there is one', () => {
		expect(canSaveCount(8, 4, 16)).toBe(false);
		expect(canSaveCount(16, 4, 16)).toBe(true);
	});
});

describe('sharePercent and scaleErrorKey', () => {
	it('rounds to one decimal', () => {
		expect(sharePercent(1, 3)).toBe(33.3);
		expect(sharePercent(1, 0)).toBe(0);
	});

	it('names the refusal', () => {
		expect(scaleErrorKey(new ApiError(403, 'access_denied', 'no'))).toBe('psc.err.forbidden');
		expect(scaleErrorKey(new ReleasePausedError(409, 'x', 'paused'))).toBe('psc.err.paused');
		expect(scaleErrorKey(new RejectedError('no', { current_refresh_token_shards: 4 }))).toBe(
			'psc.err.mustMatch'
		);
		expect(scaleErrorKey(new Error('boom'))).toBe('psc.err.generic');
	});
});
