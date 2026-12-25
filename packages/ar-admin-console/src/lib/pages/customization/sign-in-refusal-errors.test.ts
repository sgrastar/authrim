import { expect, it } from 'vitest';
import { ApiError } from '#lib/api/api-error.js';
import { pagesErrorKey } from './account-pages/account-page-errors';
import { screenErrorKey } from './screens/screen-errors';

it('says why a change that would stop sign-in was refused', () => {
	const refused = new ApiError(400, 'invalid_request', 'aws_admin_change_would_stop_sign_in', {
		error: 'invalid_request',
		error_description: 'aws_admin_change_would_stop_sign_in',
		reason: 'aws_login_flow_profile_unsupported'
	});
	expect(screenErrorKey(refused, 'sc.error.delete')).toBe('signInStop.flowUnsupported');
	expect(pagesErrorKey(refused)).toBe('signInStop.flowUnsupported');
});

it('keeps the messages of other refusals', () => {
	const other = new ApiError(400, 'invalid_request', 'Refused', { error: 'invalid_request' });
	expect(screenErrorKey(other, 'sc.error.delete')).toBe('sc.error.delete');
	expect(pagesErrorKey(other)).toBe('ap.err.generic');
});
