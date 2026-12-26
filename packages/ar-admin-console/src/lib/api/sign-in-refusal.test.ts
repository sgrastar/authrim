import { describe, expect, it } from 'vitest';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { ApiError, errorFromResponse } from './api-error';
import { signInRefusalKey } from './sign-in-refusal';

const SETTINGS = 'aws_admin_settings_would_stop_sign_in';
const CHANGE = 'aws_admin_change_would_stop_sign_in';

/** The error the console makes of the API's answer. */
const answer = (status: number, body: Record<string, unknown>) =>
	errorFromResponse(new Response(JSON.stringify(body), { status }));
const refusal = (error_description: string, reason?: unknown) => ({
	error: 'invalid_request',
	error_description,
	reason
});

describe('signInRefusalKey', () => {
	it.each<[string, string, MessageKey]>([
		[SETTINGS, 'aws_admin_settings_guard_unavailable', 'signInStop.unchecked'],
		[CHANGE, 'aws_admin_change_guard_unavailable', 'signInStop.unchecked'],
		[SETTINGS, 'aws_passkey_method_disabled', 'signInStop.passkeyOff'],
		[SETTINGS, 'aws_passkey_settings_missing', 'signInStop.settingsInvalid'],
		[SETTINGS, 'aws_passkey_settings_invalid', 'signInStop.settingsInvalid'],
		[SETTINGS, 'aws_tenant_settings_unavailable', 'signInStop.settingsInvalid'],
		[SETTINGS, 'aws_login_methods_unsupported', 'signInStop.unsupportedMethod'],
		[SETTINGS, 'aws_external_providers_unsupported', 'signInStop.externalProvider'],
		[SETTINGS, 'aws_human_verification_unsupported', 'signInStop.humanVerification'],
		[SETTINGS, 'aws_login_flow_feature_disabled', 'signInStop.flowsOff'],
		[SETTINGS, 'aws_login_ui_lite_mode_unsupported', 'signInStop.liteMode'],
		[SETTINGS, 'aws_registration_unsupported', 'signInStop.registration'],
		[SETTINGS, 'aws_refresh_token_lifetime_unsupported', 'signInStop.refreshToken'],
		[SETTINGS, 'aws_par_required_policy_unsupported', 'signInStop.par'],
		[SETTINGS, 'aws_login_ui_profile_unsupported', 'signInStop.pageAddress'],
		[CHANGE, 'aws_login_flow_profile_unsupported', 'signInStop.flowUnsupported'],
		[CHANGE, 'aws_login_flow_assignment_missing', 'signInStop.flowMissing'],
		[CHANGE, 'aws_login_flow_version_missing', 'signInStop.flowMissing'],
		[CHANGE, 'aws_login_client_unavailable', 'signInStop.appUnavailable'],
		[CHANGE, 'aws_login_client_channel_unavailable', 'signInStop.appChannel'],
		[CHANGE, 'aws_login_client_channels_invalid', 'signInStop.appChannel'],
		[CHANGE, 'aws_login_origin_unavailable', 'signInStop.appOrigin'],
		[CHANGE, 'aws_tenant_identity_mapping_dependency_unavailable', 'signInStop.mapping']
	])('%s, %s', async (description, reason, key) => {
		expect(signInRefusalKey(await answer(400, refusal(description, reason)))).toBe(key);
	});

	it.each([undefined, 42, 'something_new', 'constructor'])(
		'gives the general message for the reason %s',
		async (reason) => {
			expect(signInRefusalKey(await answer(400, refusal(SETTINGS, reason)))).toBe(
				'signInStop.general'
			);
		}
	);

	it('leaves every other error alone', async () => {
		const reason = 'aws_passkey_method_disabled';
		for (const error of [
			await answer(400, refusal('aws_admin_human_verification_settings_unsupported')),
			await answer(400, refusal('Some settings cannot be changed', reason)),
			await answer(400, { ...refusal(SETTINGS, reason), error: 'validation_failed' }),
			await answer(400, { error: SETTINGS, reason }),
			await answer(403, refusal(SETTINGS, reason)),
			await answer(409, refusal(CHANGE, reason)),
			await answer(500, refusal(SETTINGS, reason)),
			new ApiError(400, 'invalid_request', SETTINGS),
			new Error(SETTINGS),
			undefined
		]) {
			expect(signInRefusalKey(error)).toBeNull();
		}
	});
});
