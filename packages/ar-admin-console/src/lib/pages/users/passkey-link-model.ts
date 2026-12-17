import { StepUpCancelledError, stepUpRequired } from '#lib/api/admin-step-up.js';
import {
	PASSKEY_LINK_REASON_MAX,
	type PasskeyEnrolmentLinkStatus
} from '#lib/api/admin-user-passkey-links.js';
import { ApiError } from '#lib/api/api-error.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export type PasskeyLinkAction = 'issue' | 'revoke';

export const LINK_STATUS_LABEL: Record<PasskeyEnrolmentLinkStatus, MessageKey> = {
	issued: 'usr.pl.s.issued',
	consumed: 'usr.pl.s.consumed',
	revoked: 'usr.pl.s.revoked',
	expired: 'usr.pl.s.expired'
};

export const LINK_STATUS_TONE: Record<PasskeyEnrolmentLinkStatus, 'info' | 'success' | 'neutral'> =
	{
		issued: 'info',
		consumed: 'success',
		revoked: 'neutral',
		expired: 'neutral'
	};

/** What is wrong with the reason before it is sent; null when it can be. */
export function reasonProblem(reason: string): MessageKey | null {
	const text = reason.trim();
	if (text.length === 0) return 'usr.pl.reason.required';
	if ([...text].length > PASSKEY_LINK_REASON_MAX) return 'usr.pl.reason.tooLong';
	return null;
}

/** Why issuing or revoking a link did not happen, as a message the admin can act on. */
export function passkeyLinkErrorKey(error: unknown, action: PasskeyLinkAction): MessageKey {
	if (error instanceof StepUpCancelledError) return 'usr.pl.err.cancelled';
	if (stepUpRequired(error)) return 'usr.pl.err.stepUp';
	if (error instanceof ApiError) {
		const code = typeof error.body.error === 'string' ? error.body.error : error.code;
		if (error.status === 403) return 'usr.error.forbidden';
		if (error.status === 404)
			return action === 'revoke' ? 'usr.pl.err.noLink' : 'usr.error.notFound';
		if (error.status === 400 && code === 'reason_required') return 'usr.pl.reason.required';
		if (error.status === 409) {
			if (code === 'account_not_active') return 'usr.pl.err.notActive';
			if (code === 'user_already_has_passkey') return 'usr.pl.err.hasPasskey';
			if (code === 'account_busy') return 'usr.pl.err.busy';
			if (code === 'enrolment_publication_pending') return 'usr.pl.err.pending';
			if (code === 'enrolment_link_used') return 'usr.pl.err.used';
		}
	}
	return action === 'issue' ? 'usr.pl.err.issue' : 'usr.pl.err.revoke';
}
