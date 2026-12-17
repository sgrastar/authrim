import { afterEach, describe, expect, it, vi } from 'vitest';
import { readEnrolmentStatus, requestEnrolmentOptions, verifyEnrolment } from './passkey-enrolment';

const TOKEN = 'T'.repeat(43);
const USER = 'user-1';

function fakeFetch(status: number, body: unknown) {
	return vi.fn(
		async (_input: RequestInfo | URL, _init?: RequestInit) =>
			new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
	);
}

afterEach(() => vi.restoreAllMocks());

describe('passkey enrolment API', () => {
	it('asks for options and returns them with the challenge id', async () => {
		const fetcher = fakeFetch(200, { options: { challenge: 'c' }, challengeId: 'ch1' });
		const result = await requestEnrolmentOptions(USER, TOKEN, fetcher);
		expect(result).toEqual({ ok: true, options: { challenge: 'c' }, challengeId: 'ch1' });
		const [url, init] = fetcher.mock.calls[0];
		expect(url).toBe('/api/v1/auth/passkey-enrolment/options');
		expect(init?.method).toBe('POST');
		expect(init?.credentials).toBe('omit');
		expect(init?.cache).toBe('no-store');
		expect(init?.referrerPolicy).toBe('no-referrer');
		expect(JSON.parse(String(init?.body))).toEqual({ userId: USER, token: TOKEN });
	});

	it('sends the credential and reports ready or pending', async () => {
		const credential = { id: 'x' } as never;
		const ready = fakeFetch(201, { status: 'ready' });
		expect(await verifyEnrolment(USER, TOKEN, 'ch1', credential, ready)).toEqual({
			ok: true,
			status: 'ready'
		});
		expect(JSON.parse(String(ready.mock.calls[0][1]?.body))).toEqual({
			userId: USER,
			token: TOKEN,
			challengeId: 'ch1',
			credential
		});
		const pending = fakeFetch(202, { status: 'pending' });
		expect(await verifyEnrolment(USER, TOKEN, 'ch1', credential, pending)).toEqual({
			ok: true,
			status: 'pending'
		});
	});

	it('reads the status', async () => {
		for (const status of ['issued', 'pending', 'ready'] as const) {
			expect(await readEnrolmentStatus(USER, TOKEN, fakeFetch(200, { status }))).toEqual({
				ok: true,
				status
			});
		}
	});

	it('returns the error code and HTTP status instead of throwing', async () => {
		const fetcher = fakeFetch(410, { error: 'enrolment_link_used', error_description: 'x' });
		expect(await readEnrolmentStatus(USER, TOKEN, fetcher)).toEqual({
			ok: false,
			code: 'enrolment_link_used',
			status: 410
		});
		expect(await requestEnrolmentOptions(USER, TOKEN, fakeFetch(429, 'slow down'))).toEqual({
			ok: false,
			code: 'unknown_error',
			status: 429
		});
	});

	it('returns a failure for a network error and for an unexpected success body', async () => {
		const broken = vi.fn(async () => {
			throw new TypeError('offline');
		});
		expect(await readEnrolmentStatus(USER, TOKEN, broken as never)).toEqual({
			ok: false,
			code: 'network_error',
			status: 0
		});
		expect(await readEnrolmentStatus(USER, TOKEN, fakeFetch(200, { status: 'weird' }))).toEqual({
			ok: false,
			code: 'unexpected_response',
			status: 200
		});
		expect(await requestEnrolmentOptions(USER, TOKEN, fakeFetch(200, { options: {} }))).toEqual({
			ok: false,
			code: 'unexpected_response',
			status: 200
		});
	});

	it('keeps the token in request bodies only', async () => {
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
			vi.spyOn(console, name).mockImplementation(() => {})
		);
		const fetcher = fakeFetch(200, { status: 'issued' });
		await readEnrolmentStatus(USER, TOKEN, fetcher);
		await requestEnrolmentOptions(USER, TOKEN, fakeFetch(500, { error: 'enrolment_unavailable' }));
		const failing = fakeFetch(404, { error: 'enrolment_link_invalid' });
		await verifyEnrolment(USER, TOKEN, 'ch1', { id: 'x' } as never, failing);
		for (const call of [...fetcher.mock.calls, ...failing.mock.calls]) {
			const [url, init] = call;
			expect(String(url)).not.toContain(TOKEN);
			expect(String(url)).not.toContain(USER);
			expect(JSON.stringify(init?.headers)).not.toContain(TOKEN);
			expect(String(init?.body)).toContain(TOKEN);
		}
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});
});
