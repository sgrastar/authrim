/**
 * A change the Admin API refused because this deployment has nothing to carry it out with, and what
 * to tell the admin about it. It answers 400 `invalid_request` with a code of its own as the
 * description. Nothing was saved.
 */
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { ApiError } from './api-error';

/** What each code says to the admin. */
const MESSAGES: Readonly<Record<string, MessageKey>> = {
	aws_admin_human_verification_settings_unsupported: 'unsupportedChange.humanVerification',
	aws_admin_user_custom_fields_unsupported: 'unsupportedChange.userCustomFields',
	aws_admin_user_email_change_unsupported: 'unsupportedChange.userEmail',
	aws_admin_user_type_unsupported: 'unsupportedChange.userType'
};

/** The message for such a refusal; null for any other error. */
export function unsupportedChangeKey(error: unknown): MessageKey | null {
	if (
		!(error instanceof ApiError) ||
		error.status !== 400 ||
		error.code !== 'invalid_request' ||
		typeof error.body.error_description !== 'string'
	) {
		return null;
	}
	const code = error.body.error_description;
	return Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : null;
}
