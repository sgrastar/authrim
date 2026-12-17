import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import {
	LOGIN_UI_ASSERTION_HEADER,
	verifyLoginUiAssertion
} from '@authrim/ar-lib-core/utils/login-ui-assertion';
import { EDGE_CONTEXT_HEADER, edgeContextHeaderValue } from '../edge-context-header';
import { upstreamApiFetch, upstreamBaseUrl, visitorAddress } from './upstream-api-fetch';
import { isNodeTarget } from '#lib/build-target.js';

vi.mock('#lib/build-target.js', () => ({ isNodeTarget: vi.fn(() => false) }));

const ENTRY_MARK = Symbol.for('authrim.login-ui.edge-entry');
const SECRET = 'a-shared-proxy-secret-of-some-length';
const PUBLIC_ORIGIN = 'https://login.example.test';

function makeEvent(
	request: Request,
	options: { platformEnv?: Record<string, unknown>; edge?: boolean | string } = {}
): RequestEvent {
	const headers = new Headers(request.headers);
	if (options.edge) {
		headers.set(
			EDGE_CONTEXT_HEADER,
			typeof options.edge === 'string'
				? options.edge
				: edgeContextHeaderValue({
						originVerified: null,
						clientIp: '198.51.100.7',
						publicOrigin: PUBLIC_ORIGIN
					})
		);
	}
	const withEdge = new Request(request, { headers });
	return {
		request: withEdge,
		url: new URL(withEdge.url),
		platform: options.platformEnv ? { env: options.platformEnv } : undefined,
		getClientAddress: () => '192.0.2.10'
	} as unknown as RequestEvent;
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetchSpy = vi.fn(async () => new Response('{}'));
	vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.mocked(isNodeTarget).mockReturnValue(false);
	delete (globalThis as Record<symbol, unknown>)[ENTRY_MARK];
});

describe('upstreamApiFetch on the Cloudflare build', () => {
	it('uses the service binding with the URL and init it was given, and adds nothing', async () => {
		const binding = { fetch: vi.fn(async () => new Response('bound')) };
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: { AR_ROUTER: binding }
		});
		const headers = new Headers({ Accept: 'application/json' });
		const init = { headers };
		const response = await upstreamApiFetch(
			event,
			new URL('https://tenant.example.test/api/auth/authentication-methods'),
			init
		);
		expect(await response.text()).toBe('bound');
		expect(binding.fetch).toHaveBeenCalledTimes(1);
		expect(binding.fetch).toHaveBeenCalledWith(
			'https://tenant.example.test/api/auth/authentication-methods',
			init
		);
		expect(init.headers.has(LOGIN_UI_ASSERTION_HEADER)).toBe(false);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('falls back to the second binding name, then to a plain fetch of a Request', async () => {
		const second = { fetch: vi.fn(async () => new Response('second')) };
		const viaSecond = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: { API_SERVICE: second }
		});
		await upstreamApiFetch(viaSecond, 'https://api.example.test/x', { headers: {} });
		expect(second.fetch).toHaveBeenCalledTimes(1);

		const plain = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`));
		await upstreamApiFetch(plain, new URL('https://api.example.test/x?a=1'), {
			method: 'POST',
			headers: { 'X-Test': '1' },
			redirect: 'manual'
		});
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const sent = fetchSpy.mock.calls[0][0] as Request;
		expect(sent).toBeInstanceOf(Request);
		expect(sent.url).toBe('https://api.example.test/x?a=1');
		expect(sent.method).toBe('POST');
		expect(sent.redirect).toBe('manual');
		expect(sent.headers.get('x-test')).toBe('1');
		expect(sent.headers.has(LOGIN_UI_ASSERTION_HEADER)).toBe(false);
	});

	it('takes the platform env it is handed over the event own', async () => {
		const handed = { fetch: vi.fn(async () => new Response('handed')) };
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`));
		await upstreamApiFetch(event, 'https://api.example.test/x', {}, { AR_ROUTER: handed });
		expect(handed.fetch).toHaveBeenCalledTimes(1);
	});

	it('keeps the tenant host in the URL only when a binding is present', () => {
		expect(
			upstreamBaseUrl(
				{ AR_ROUTER: { fetch: vi.fn() } },
				'http://api.local:8786',
				'tenant.example.test'
			)
		).toBe('https://tenant.example.test:8786/');
		expect(upstreamBaseUrl({}, 'http://api.local:8786', 'tenant.example.test')).toBe(
			'http://api.local:8786'
		);
	});

	it('uses the connection address for the proxy headers', () => {
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`));
		expect(visitorAddress(event)).toBe('192.0.2.10');
	});
});

describe('upstreamApiFetch on the Node build', () => {
	beforeEach(() => {
		vi.mocked(isNodeTarget).mockReturnValue(true);
		(globalThis as Record<symbol, unknown>)[ENTRY_MARK] = true;
	});

	const env = { AUTHRIM_LOGIN_UI_PROXY_SECRET: SECRET };

	function sentRequest(): Request {
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		return fetchSpy.mock.calls[0][0] as Request;
	}

	it('calls its own public origin with the same path and query and a signed assertion', async () => {
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: env,
			edge: true
		});
		const before = Date.now();
		await upstreamApiFetch(
			event,
			new URL('https://tenant.example.test/api/auth/authentication-methods?client_id=c1'),
			{ headers: new Headers({ Accept: 'application/json', Host: 'tenant.example.test' }) }
		);
		const request = sentRequest();
		expect(request.url).toBe(`${PUBLIC_ORIGIN}/api/auth/authentication-methods?client_id=c1`);
		expect(request.method).toBe('GET');
		expect(request.headers.get('accept')).toBe('application/json');
		const header = request.headers.get(LOGIN_UI_ASSERTION_HEADER);
		expect(header).toBeTruthy();
		const verified = await verifyLoginUiAssertion(SECRET, header as string, {
			method: 'GET',
			target: '/api/auth/authentication-methods?client_id=c1',
			nowMs: Date.now()
		});
		expect(verified).toMatchObject({
			v: 1,
			hostRole: 'login',
			publicHost: 'login.example.test',
			hostBrowserOrigin: PUBLIC_ORIGIN,
			clientIp: '198.51.100.7',
			presentedOrigin: { kind: 'absent' }
		});
		expect(verified!.ts).toBeGreaterThanOrEqual(before);
	});

	it('is rejected by the verifier with another secret, method or target', async () => {
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: env,
			edge: true
		});
		await upstreamApiFetch(event, `${PUBLIC_ORIGIN}/api/auth/tenant-status`, {});
		const header = sentRequest().headers.get(LOGIN_UI_ASSERTION_HEADER) as string;
		const expectation = { method: 'GET', target: '/api/auth/tenant-status', nowMs: Date.now() };
		expect(await verifyLoginUiAssertion(SECRET, header, expectation)).not.toBeNull();
		expect(
			await verifyLoginUiAssertion('another-secret-of-some-length-x', header, expectation)
		).toBeNull();
		expect(
			await verifyLoginUiAssertion(SECRET, header, { ...expectation, method: 'POST' })
		).toBeNull();
		expect(
			await verifyLoginUiAssertion(SECRET, header, { ...expectation, target: '/x' })
		).toBeNull();
	});

	describe('the presented origin is the incoming request own evidence', () => {
		async function presented(request: Request) {
			const event = makeEvent(request, { platformEnv: env, edge: true });
			// The upstream call carries rewritten browser headers; the assertion must ignore them.
			await upstreamApiFetch(event, `${PUBLIC_ORIGIN}/api/sessions/x`, {
				method: request.method,
				headers: new Headers({
					Origin: 'https://rewritten.example',
					Referer: 'https://rewritten.example/'
				})
			});
			const header = sentRequest().headers.get(LOGIN_UI_ASSERTION_HEADER) as string;
			const verified = await verifyLoginUiAssertion(SECRET, header, {
				method: request.method,
				target: '/api/sessions/x',
				nowMs: Date.now()
			});
			return verified!.presentedOrigin;
		}

		const post = (headers: Record<string, string>) =>
			new Request(`${PUBLIC_ORIGIN}/api/sessions/x`, { method: 'POST', body: 'a=1', headers });

		it('same-origin POST', async () => {
			expect(await presented(post({ Origin: PUBLIC_ORIGIN }))).toEqual({
				kind: 'present',
				origin: PUBLIC_ORIGIN,
				source: 'origin'
			});
		});

		it('foreign Origin is reported as it is', async () => {
			expect(await presented(post({ Origin: 'https://evil.example' }))).toEqual({
				kind: 'present',
				origin: 'https://evil.example',
				source: 'origin'
			});
		});

		it('Referer only gives the origin of the Referer', async () => {
			expect(await presented(post({ Referer: `${PUBLIC_ORIGIN}/login?x=1` }))).toEqual({
				kind: 'present',
				origin: PUBLIC_ORIGIN,
				source: 'referer'
			});
		});

		it('neither header is absent', async () => {
			expect(await presented(post({}))).toEqual({ kind: 'absent' });
		});

		it('an opaque Origin without Referer is absent', async () => {
			expect(await presented(post({ Origin: 'null' }))).toEqual({ kind: 'absent' });
		});

		it('a GET page load is absent even when the browser sent an Origin', async () => {
			const get = new Request(`${PUBLIC_ORIGIN}/api/sessions/x`, {
				headers: { Origin: PUBLIC_ORIGIN, Referer: `${PUBLIC_ORIGIN}/login` }
			});
			expect(await presented(get)).toEqual({ kind: 'absent' });
		});
	});

	it('signs the method and target of the request it sends', async () => {
		const event = makeEvent(
			new Request(`${PUBLIC_ORIGIN}/api/x`, {
				method: 'POST',
				body: '{}',
				headers: { Origin: PUBLIC_ORIGIN }
			}),
			{ platformEnv: env, edge: true }
		);
		await upstreamApiFetch(event, `${PUBLIC_ORIGIN}/api/x?a=b`, {
			method: 'post',
			headers: new Headers(),
			body: new TextEncoder().encode('{}').buffer,
			redirect: 'manual'
		});
		const request = sentRequest();
		expect(request.method).toBe('POST');
		expect(request.redirect).toBe('manual');
		const verified = await verifyLoginUiAssertion(
			SECRET,
			request.headers.get(LOGIN_UI_ASSERTION_HEADER) as string,
			{ method: 'POST', target: '/api/x?a=b', nowMs: Date.now() }
		);
		expect(verified).not.toBeNull();
	});

	it('fails closed with a 503 and sends nothing when the secret is missing or empty', async () => {
		for (const platformEnv of [{}, { AUTHRIM_LOGIN_UI_PROXY_SECRET: '' }]) {
			const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), { platformEnv, edge: true });
			const response = await upstreamApiFetch(event, `${PUBLIC_ORIGIN}/api/x`, {});
			expect(response.status).toBe(503);
			expect(await response.text()).not.toContain(SECRET);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('fails closed when no entry vouched for the request or gave no visitor address', async () => {
		const unvouched = makeEvent(
			new Request(`${PUBLIC_ORIGIN}/login`, { headers: { 'cf-connecting-ip': '203.0.113.9' } }),
			{
				platformEnv: env
			}
		);
		expect((await upstreamApiFetch(unvouched, `${PUBLIC_ORIGIN}/api/x`, {})).status).toBe(503);

		const noAddress = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: env,
			edge: edgeContextHeaderValue({
				originVerified: null,
				clientIp: null,
				publicOrigin: PUBLIC_ORIGIN
			})
		});
		expect((await upstreamApiFetch(noAddress, `${PUBLIC_ORIGIN}/api/x`, {})).status).toBe(503);

		// Marker not set (not behind an entry): a header a visitor sent is not believed.
		delete (globalThis as Record<symbol, unknown>)[ENTRY_MARK];
		const spoofed = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: env,
			edge: true
		});
		expect((await upstreamApiFetch(spoofed, `${PUBLIC_ORIGIN}/api/x`, {})).status).toBe(503);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('ignores a service binding even if one is present', async () => {
		const binding = { fetch: vi.fn(async () => new Response('bound')) };
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), {
			platformEnv: { ...env, AR_ROUTER: binding },
			edge: true
		});
		await upstreamApiFetch(event, `${PUBLIC_ORIGIN}/api/x`, {});
		expect(binding.fetch).not.toHaveBeenCalled();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it('takes the visitor address for proxy headers from the verified context', () => {
		const event = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`), { edge: true });
		expect(visitorAddress(event)).toBe('198.51.100.7');
		const unvouched = makeEvent(new Request(`${PUBLIC_ORIGIN}/login`));
		expect(visitorAddress(unvouched)).toBe('');
	});
});
