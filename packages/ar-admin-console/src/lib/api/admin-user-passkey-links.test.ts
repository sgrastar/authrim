import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@simplewebauthn/browser', () => ({
	startAuthentication: vi.fn(async () => ({ id: 'cred' })),
	startRegistration: vi.fn(),
	WebAuthnAbortService: { cancelCeremony: vi.fn() }
}));

import { setStepUpPrompt } from './admin-step-up';
import {
	getPasskeyEnrolmentLink,
	issuePasskeyEnrolmentLink,
	revokePasskeyEnrolmentLink
} from './admin-user-passkey-links';

afterEach(() => vi.unstubAllGlobals());

const ok = (body: unknown, status = 200) => Response.json(body, { status });
const receiptOf = (init: RequestInit) => new Headers(init.headers).get('authrim-step-up-receipt');
const LINKS = '/api/admin/users/u%201/passkey-enrolment-links';

/** Refuses the protected call with a step-up the first time; accepts it with the receipt. */
function stubStepUp(path: string, success: Response, requirementOperations: object = {}) {
	const calls: { url: string; init: RequestInit }[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit = {}) => {
			if (url.endsWith('/api/admin/me/step-up/requirements'))
				return ok({
					second_factor_registered: true,
					enforced: true,
					evidence: { passkey_fresh_until: null, second_factor_fresh_until: null },
					operations: requirementOperations
				});
			if (url.endsWith(path)) {
				calls.push({ url, init });
				return receiptOf(init)
					? success.clone()
					: ok({ error: 'step_up_required', step_up_id: 'su1', missing: ['passkey'] }, 403);
			}
			if (url.endsWith('/options')) return ok({ options: { challenge: 'c' }, challenge_id: 'ch' });
			if (url.endsWith('/receipts')) return ok({ step_up_receipt: 'rcpt-1', expires_at: 1 });
			return ok({ verified: true, authenticated_at: 1 });
		})
	);
	return calls;
}

describe('issuing a passkey registration link', () => {
	it('meets the step-up refusal, repeats once with the receipt and returns the link', async () => {
		const calls = stubStepUp(
			LINKS,
			ok({ url: 'https://login.example/enrol#abc', expiresAt: '2026-12-18T10:00:00.000Z' }, 201)
		);
		const link = await issuePasskeyEnrolmentLink('u 1');
		expect(link).toEqual({
			url: 'https://login.example/enrol#abc',
			expiresAt: Date.parse('2026-12-18T10:00:00.000Z')
		});
		expect(calls.map((call) => call.init.method)).toEqual(['POST', 'POST']);
		expect(calls.map((call) => receiptOf(call.init))).toEqual([null, 'rcpt-1']);
		expect(JSON.parse(String(calls[1].init.body))).toEqual({ allowAdditional: false });
	});

	it('sends the reason when an additional passkey is allowed', async () => {
		const calls = stubStepUp(LINKS, ok({ url: 'https://x/y', expiresAt: '2026-12-18T10:00:00Z' }));
		await issuePasskeyEnrolmentLink('u 1', { allowAdditional: true, reason: 'Lost phone' });
		expect(JSON.parse(String(calls[0].init.body))).toEqual({
			allowAdditional: true,
			reason: 'Lost phone'
		});
	});

	it('asks for the step-up operation of the kind of link', async () => {
		const asked: string[] = [];
		const stop = setStepUpPrompt(async (request) => {
			asked.push(request.level);
			return true;
		});
		const operations = {
			'user.passkey_enrolment.issue': { level: 'L1', catalog_level: 'L1', always_enforced: false },
			'user.passkey_enrolment.issue_additional': {
				level: 'L2',
				catalog_level: 'L2',
				always_enforced: false
			}
		};
		const answer = ok({ url: 'https://x/y', expiresAt: '2026-12-18T10:00:00Z' });
		stubStepUp(LINKS, answer, operations);
		await issuePasskeyEnrolmentLink('u 1');
		const plain = asked[0];
		asked.length = 0;
		stubStepUp(LINKS, answer, operations);
		await issuePasskeyEnrolmentLink('u 1', { allowAdditional: true, reason: 'r' });
		stop();
		// The first question of each call is the one of its own operation.
		expect([plain, asked[0]]).toEqual(['L1', 'L2']);
	});

	it('gives the API code of a refusal', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ok({ error: 'user_already_has_passkey' }, 409))
		);
		await expect(issuePasskeyEnrolmentLink('u 1')).rejects.toMatchObject({
			status: 409,
			body: { error: 'user_already_has_passkey' }
		});
	});

	it('refuses an answer without a link', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ok({ expiresAt: '2026-12-18T10:00:00Z' }, 201))
		);
		await expect(issuePasskeyEnrolmentLink('u 1')).rejects.toMatchObject({ status: 502 });
	});

	it('does not write the link to the console', async () => {
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
			vi.spyOn(console, name).mockImplementation(() => {})
		);
		stubStepUp(LINKS, ok({ url: 'https://secret.example/t', expiresAt: '2026-12-18T10:00:00Z' }));
		await issuePasskeyEnrolmentLink('u 1');
		for (const spy of spies) {
			expect(JSON.stringify(spy.mock.calls)).not.toContain('secret.example');
			spy.mockRestore();
		}
	});
});

describe('reading the current link', () => {
	it('reads its state', async () => {
		const fetchMock = vi.fn(async () =>
			ok({
				status: 'issued',
				issuedAt: '2026-12-17T10:00:00Z',
				expiresAt: '2026-12-18T10:00:00Z',
				issuedBy: 'adm_1',
				allowAdditional: true
			})
		);
		vi.stubGlobal('fetch', fetchMock);
		await expect(getPasskeyEnrolmentLink('u 1')).resolves.toEqual({
			status: 'issued',
			issuedAt: Date.parse('2026-12-17T10:00:00Z'),
			expiresAt: Date.parse('2026-12-18T10:00:00Z'),
			issuedBy: 'adm_1',
			allowAdditional: true
		});
		expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(
			/\/users\/u%201\/passkey-enrolment-links\/current$/
		);
	});

	it('answers null when there is none', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ok({ error: 'not_found' }, 404))
		);
		await expect(getPasskeyEnrolmentLink('u 1')).resolves.toBeNull();
	});

	it('passes on other failures', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ok({ error: 'boom' }, 500))
		);
		await expect(getPasskeyEnrolmentLink('u 1')).rejects.toMatchObject({ status: 500 });
	});
});

describe('revoking the current link', () => {
	it('meets the step-up refusal and repeats once with the receipt', async () => {
		const calls = stubStepUp(`${LINKS}/current`, ok({ status: 'revoked' }));
		await revokePasskeyEnrolmentLink('u 1');
		expect(calls.map((call) => call.init.method)).toEqual(['DELETE', 'DELETE']);
		expect(calls.map((call) => receiptOf(call.init))).toEqual([null, 'rcpt-1']);
	});

	it('gives the API code of a refusal', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => ok({ error: 'enrolment_link_used' }, 409))
		);
		await expect(revokePasskeyEnrolmentLink('u 1')).rejects.toMatchObject({
			status: 409,
			body: { error: 'enrolment_link_used' }
		});
	});
});
