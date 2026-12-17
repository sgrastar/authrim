import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { edgeContextHeaderValue, EDGE_CONTEXT_HEADER } from '../edge-context-header';
import { requestEdgeContext } from './edge-context';
import { createLiteHandleFetch } from './lite/guard';
import { LITE_MODE_PROBE_URL } from '../lite/routing';
import { isNodeTarget } from '#lib/build-target.js';

vi.mock('#lib/build-target.js', () => ({ isNodeTarget: vi.fn(() => true) }));

const ENTRY_MARK = Symbol.for('authrim.login-ui.edge-entry');

function event(headers: Record<string, string> = {}): RequestEvent {
	const request = new Request('https://login.example.test/login', { headers });
	return { request, url: new URL(request.url), locals: {} } as unknown as RequestEvent;
}

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[ENTRY_MARK];
	vi.mocked(isNodeTarget).mockReturnValue(true);
});

describe('the verified context on the Node build', () => {
	beforeEach(() => {
		(globalThis as Record<symbol, unknown>)[ENTRY_MARK] = true;
	});

	it('reads the entry header as its own source, never as the Router', () => {
		const context = requestEdgeContext(
			event({
				[EDGE_CONTEXT_HEADER]: edgeContextHeaderValue({
					originVerified: true,
					clientIp: '198.51.100.7',
					publicOrigin: 'https://login.example.test'
				})
			})
		);
		expect(context).toEqual({
			source: 'entry',
			originVerified: true,
			clientIp: '198.51.100.7',
			publicOrigin: 'https://login.example.test'
		});
	});

	it('treats a malformed header as unverified', () => {
		const context = requestEdgeContext(event({ [EDGE_CONTEXT_HEADER]: 'not json' }));
		expect(context).toMatchObject({ source: 'entry', originVerified: false, clientIp: null });
	});

	it('believes no address or origin check without the entry header', () => {
		const context = requestEdgeContext(
			event({ 'cf-connecting-ip': '203.0.113.9', origin: 'https://login.example.test' })
		);
		expect(context).toMatchObject({ source: 'direct', originVerified: false, clientIp: null });
	});

	it('does not read the header without the entry marker', () => {
		delete (globalThis as Record<symbol, unknown>)[ENTRY_MARK];
		const context = requestEdgeContext(
			event({
				[EDGE_CONTEXT_HEADER]: edgeContextHeaderValue({
					originVerified: true,
					clientIp: '198.51.100.7',
					publicOrigin: 'https://login.example.test'
				})
			})
		);
		expect(context.source).toBe('direct');
		expect(context.clientIp).toBeNull();
	});
});

describe('the Cloudflare build keeps the Router source', () => {
	it('reads the header as the Router', () => {
		vi.mocked(isNodeTarget).mockReturnValue(false);
		(globalThis as Record<symbol, unknown>)[ENTRY_MARK] = true;
		const context = requestEdgeContext(
			event({
				[EDGE_CONTEXT_HEADER]: edgeContextHeaderValue({
					originVerified: null,
					clientIp: '198.51.100.7',
					publicOrigin: 'https://login.example.test'
				})
			})
		);
		expect(context.source).toBe('router');
	});
});

describe('lite mode on the Node build', () => {
	it('the hooks answer off without a backend call', async () => {
		const globalFetch = vi.fn();
		vi.stubGlobal('fetch', globalFetch);
		try {
			const hooks = await import('../../hooks.server');
			const probe = vi.fn();
			const handled = await hooks.handleFetch({
				event: event(),
				request: new Request(LITE_MODE_PROBE_URL),
				fetch: probe
			} as never);
			expect(await handled.text()).toBe('off');
			expect(probe).not.toHaveBeenCalled();
			expect(globalFetch).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('reroute does not probe', async () => {
		const { reroute } = await import('../../hooks');
		const fetchProbe = vi.fn();
		const result = await reroute({
			url: new URL('https://login.example.test/login'),
			fetch: fetchProbe
		} as never);
		expect(result).toBeUndefined();
		expect(fetchProbe).not.toHaveBeenCalled();
	});

	it('the probe handler itself still answers whatever the reader says', async () => {
		const handler = createLiteHandleFetch(async () => 'off');
		const response = await handler({
			event: event(),
			request: new Request(LITE_MODE_PROBE_URL),
			fetch: vi.fn()
		} as never);
		expect(await response.text()).toBe('off');
	});
});

describe('server-side sub-requests on the Node build', () => {
	const PUBLIC = 'https://login.example.test';
	const SECRET = 'a-shared-proxy-secret-of-some-length';
	const platform = { env: { AUTHRIM_LOGIN_UI_PROXY_SECRET: SECRET } };

	function outerEvent(method = 'GET', headers: Record<string, string> = {}): RequestEvent {
		const request = new Request(`${PUBLIC}/discover`, {
			method,
			headers: {
				[EDGE_CONTEXT_HEADER]: edgeContextHeaderValue({
					originVerified: method === 'GET' ? null : true,
					clientIp: '198.51.100.7',
					publicOrigin: PUBLIC
				}),
				...headers
			},
			...(method === 'GET' ? {} : { body: 'a=1' })
		});
		return { request, url: new URL(request.url), locals: {}, platform } as unknown as RequestEvent;
	}

	/** What SvelteKit does for `event.fetch(path, init)`: handleFetch, then `handle` on a new event. */
	async function eventFetch(
		event: RequestEvent,
		path: string,
		init?: RequestInit
	): Promise<Response> {
		const hooks = await import('../../hooks.server');
		const request = new Request(new URL(path, event.url), init);
		return hooks.handleFetch({
			event,
			request,
			fetch: async (input: Request) => {
				const inner = {
					request: input,
					url: new URL(input.url),
					locals: {},
					platform,
					getClientAddress: () => '10.0.0.1',
					cookies: { get: () => undefined }
				} as unknown as RequestEvent;
				return hooks.apiProxyHandle({
					event: inner,
					resolve: async () => new Response('not proxied', { status: 599 })
				});
			}
		} as never);
	}

	async function runWithUpstream(
		event: RequestEvent,
		path: string,
		init?: RequestInit
	): Promise<{ response: Response; upstream: Request[] }> {
		const upstream: Request[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (request: Request) => {
				upstream.push(request);
				return new Response('{}');
			})
		);
		try {
			return { response: await eventFetch(event, path, init), upstream };
		} finally {
			vi.unstubAllGlobals();
		}
	}

	beforeEach(() => {
		(globalThis as Record<symbol, unknown>)[ENTRY_MARK] = true;
	});

	it('reaches the public origin with an assertion for the outer request visitor', async () => {
		const { verifyLoginUiAssertion } =
			await import('@authrim/ar-lib-core/utils/login-ui-assertion');
		const { response, upstream } = await runWithUpstream(outerEvent(), '/api/auth/discovery');
		expect(response.status).toBe(200);
		expect(upstream).toHaveLength(1);
		expect(upstream[0].url).toBe(`${PUBLIC}/api/auth/discovery`);
		const verified = await verifyLoginUiAssertion(
			SECRET,
			upstream[0].headers.get('x-authrim-login-ui-assertion') as string,
			{ method: 'GET', target: '/api/auth/discovery', nowMs: Date.now() }
		);
		expect(verified).toMatchObject({ clientIp: '198.51.100.7', publicHost: 'login.example.test' });
	});

	it('is refused, with nothing sent, when the parent has no verified context', async () => {
		const bare = outerEvent();
		const request = new Request(`${PUBLIC}/discover`);
		const event = { ...bare, request } as RequestEvent;
		const { response, upstream } = await runWithUpstream(event, '/api/auth/discovery');
		expect(response.status).toBe(503);
		expect(upstream).toHaveLength(0);
	});

	it('does not hand the context to another origin', async () => {
		const hooks = await import('../../hooks.server');
		const seen: Request[] = [];
		await hooks.handleFetch({
			event: outerEvent(),
			request: new Request('https://other.example/api/x'),
			fetch: async (input: Request) => {
				seen.push(input);
				return new Response('ok');
			}
		} as never);
		expect(seen[0].headers.has(EDGE_CONTEXT_HEADER)).toBe(false);
	});

	it('does nothing new on the Cloudflare build', async () => {
		vi.mocked(isNodeTarget).mockReturnValue(false);
		const hooks = await import('../../hooks.server');
		const seen: Request[] = [];
		const request = new Request(`${PUBLIC}/api/x`);
		await hooks.handleFetch({
			event: outerEvent(),
			request,
			fetch: async (input: Request) => {
				seen.push(input);
				return new Response('ok');
			}
		} as never);
		expect(seen[0]).toBe(request);
	});

	it('a POST sub-request from a browser POST presents no origin of its own', async () => {
		const { verifyLoginUiAssertion } =
			await import('@authrim/ar-lib-core/utils/login-ui-assertion');
		const event = outerEvent('POST', { origin: PUBLIC });
		const { upstream } = await runWithUpstream(event, '/api/auth/discovery', {
			method: 'POST',
			body: '{}'
		});
		const verified = await verifyLoginUiAssertion(
			SECRET,
			upstream[0].headers.get('x-authrim-login-ui-assertion') as string,
			{ method: 'POST', target: '/api/auth/discovery', nowMs: Date.now() }
		);
		expect(verified?.presentedOrigin).toEqual({ kind: 'absent' });
	});
});
