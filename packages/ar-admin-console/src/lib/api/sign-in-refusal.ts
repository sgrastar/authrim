/**
 * A change the Admin API refused because, after it, nobody could sign in to the tenant any more
 * (administrators included), and what to tell the admin about it. Some deployments check this
 * before they save settings, a profile's Default, a service flow, a screen, an app or an attribute
 * mapping. They answer
 * 400 `invalid_request` with one of two descriptions, and the failed check as `reason`. Nothing
 * was saved.
 */
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { ApiError } from './api-error';

const DESCRIPTIONS: readonly unknown[] = [
	'aws_admin_settings_would_stop_sign_in',
	'aws_admin_change_would_stop_sign_in'
];

/** What each `reason` says to the admin. */
const REASONS: Readonly<Record<string, MessageKey>> = {
	// It could not be checked: nothing is known to be wrong with the change itself.
	aws_admin_settings_guard_unavailable: 'signInStop.unchecked',
	aws_admin_change_guard_unavailable: 'signInStop.unchecked',
	// Settings
	aws_passkey_method_disabled: 'signInStop.passkeyOff',
	aws_passkey_settings_missing: 'signInStop.settingsInvalid',
	aws_passkey_settings_invalid: 'signInStop.settingsInvalid',
	aws_tenant_settings_unavailable: 'signInStop.settingsInvalid',
	aws_login_methods_unsupported: 'signInStop.unsupportedMethod',
	aws_external_providers_unsupported: 'signInStop.externalProvider',
	aws_human_verification_unsupported: 'signInStop.humanVerification',
	aws_login_flow_feature_disabled: 'signInStop.flowsOff',
	aws_login_ui_lite_mode_unsupported: 'signInStop.liteMode',
	aws_registration_unsupported: 'signInStop.registration',
	aws_refresh_token_lifetime_unsupported: 'signInStop.refreshToken',
	aws_par_required_policy_unsupported: 'signInStop.par',
	aws_login_ui_profile_unsupported: 'signInStop.pageAddress',
	// The sign-in flow, its screen and the app the sign-in page uses
	aws_login_flow_profile_unsupported: 'signInStop.flowUnsupported',
	aws_login_flow_assignment_missing: 'signInStop.flowMissing',
	aws_login_flow_version_missing: 'signInStop.flowMissing',
	aws_login_client_unavailable: 'signInStop.appUnavailable',
	aws_login_client_channel_unavailable: 'signInStop.appChannel',
	aws_login_client_channels_invalid: 'signInStop.appChannel',
	aws_login_origin_unavailable: 'signInStop.appOrigin',
	// What the tenant's apps receive
	aws_tenant_identity_mapping_dependency_unavailable: 'signInStop.mapping'
};

/** The message for such a refusal (a general one for a reason not known here); null for any other error. */
export function signInRefusalKey(error: unknown): MessageKey | null {
	return error instanceof ApiError && error.status === 400 && error.code === 'invalid_request'
		? signInRefusalBodyKey(error.body)
		: null;
}

/** The same for the body of the answer, where a client hands that on instead of an error. */
export function signInRefusalBodyKey(body: Readonly<Record<string, unknown>>): MessageKey | null {
	if (!DESCRIPTIONS.includes(body.error_description)) return null;
	const { reason } = body;
	return typeof reason === 'string' && Object.hasOwn(REASONS, reason)
		? REASONS[reason]
		: 'signInStop.general';
}
