import { describe, expect, it } from 'vitest';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError } from '#lib/api/api-error.js';
import { hasMessage } from '#lib/i18n/i18n.svelte.js';
import { passkeyLinkErrorKey, reasonProblem } from './passkey-link-model';

const refusal = (status: number, error: string) => new ApiError(status, error, error, { error });

describe('the reason for an additional passkey', () => {
	it('needs some text', () => {
		expect(reasonProblem('')).toBe('usr.pl.reason.required');
		expect(reasonProblem('   \n ')).toBe('usr.pl.reason.required');
		expect(reasonProblem(' Lost phone ')).toBeNull();
	});

	it('is 500 characters at most, counted as people count them', () => {
		expect(reasonProblem('a'.repeat(500))).toBeNull();
		expect(reasonProblem('a'.repeat(501))).toBe('usr.pl.reason.tooLong');
		expect(reasonProblem('あ'.repeat(500))).toBeNull();
		expect(reasonProblem('😀'.repeat(500))).toBeNull();
	});
});

describe('the message of a refused link', () => {
	it('names every code the API answers with', () => {
		const cases: [unknown, 'issue' | 'revoke', string][] = [
			[refusal(400, 'reason_required'), 'issue', 'usr.pl.reason.required'],
			[refusal(404, 'not_found'), 'issue', 'usr.error.notFound'],
			[refusal(404, 'not_found'), 'revoke', 'usr.pl.err.noLink'],
			[refusal(409, 'account_not_active'), 'issue', 'usr.pl.err.notActive'],
			[refusal(409, 'user_already_has_passkey'), 'issue', 'usr.pl.err.hasPasskey'],
			[refusal(409, 'account_busy'), 'issue', 'usr.pl.err.busy'],
			[refusal(409, 'account_busy'), 'revoke', 'usr.pl.err.busy'],
			[refusal(409, 'enrolment_publication_pending'), 'issue', 'usr.pl.err.pending'],
			[refusal(409, 'enrolment_link_used'), 'revoke', 'usr.pl.err.used'],
			[refusal(403, 'forbidden'), 'issue', 'usr.error.forbidden'],
			[new StepUpCancelledError(), 'issue', 'usr.pl.err.cancelled']
		];
		for (const [error, action, key] of cases) {
			expect(passkeyLinkErrorKey(error, action), `${action} ${String(key)}`).toBe(key);
			expect(hasMessage(key)).toBe(true);
		}
	});

	it('is a general message for anything else', () => {
		expect(passkeyLinkErrorKey(refusal(500, 'boom'), 'issue')).toBe('usr.pl.err.issue');
		expect(passkeyLinkErrorKey(refusal(409, 'something_new'), 'revoke')).toBe('usr.pl.err.revoke');
		expect(passkeyLinkErrorKey(new Error('network'), 'revoke')).toBe('usr.pl.err.revoke');
	});
});
