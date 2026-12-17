/**
 * How the Login UI's server reaches the Authrim API.
 *
 * - Cloudflare build: the service binding when the Worker has one, otherwise a plain `fetch` to
 *   the configured API URL. This is what every call site did on its own before; nothing about it
 *   changed.
 * - Node build: there is no binding. The request goes to the Login UI's own public origin (so it
 *   passes the same edge as a browser's would and the API sees where it came from), carrying a
 *   signed statement of what the visitor's browser presented. The API trusts that statement, not
 *   the proxy headers the Login UI also sends.
 */
import type { RequestEvent } from '@sveltejs/kit';
import {
	LOGIN_UI_ASSERTION_HEADER,
	signLoginUiAssertion,
	type PresentedBrowserOrigin
} from '@authrim/ar-lib-core/utils/login-ui-assertion';
import { requestEdgeContext } from './edge-context';
import { getPlatformEnv } from './platform-env';
import { isNodeTarget } from '#lib/build-target.js';

interface ServiceBinding {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** The runtime value that carries the HMAC secret shared with the API's ingress. */
export const LOGIN_UI_PROXY_SECRET_ENV = 'AUTHRIM_LOGIN_UI_PROXY_SECRET';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The API service binding of the Worker, if it has one (never on the Node build). */
export function findApiBinding(
	platformEnv: Record<string, unknown> | undefined
): ServiceBinding | null {
	return (
		(platformEnv?.AR_ROUTER as ServiceBinding | undefined) ??
		(platformEnv?.API_SERVICE as ServiceBinding | undefined) ??
		null
	);
}

function forwardedHostBackendUrl(apiBackendUrl: string, forwardedHost: string): string {
	try {
		const url = new URL(apiBackendUrl);
		url.protocol = 'https:';
		url.host = forwardedHost;
		return url.toString();
	} catch {
		return apiBackendUrl;
	}
}

/**
 * The base URL a call site resolves its API path against. With a service binding the request
 * carries the tenant's host as its URL host (the Router picks the tenant from it); without one it
 * is the configured API URL. (On the Node build the base is ignored: only the path and query are
 * used, against the Login UI's own origin.)
 */
export function upstreamBaseUrl(
	platformEnv: Record<string, unknown> | undefined,
	apiBackendUrl: string,
	forwardedHost: string
): string {
	return findApiBinding(platformEnv)
		? forwardedHostBackendUrl(apiBackendUrl, forwardedHost)
		: apiBackendUrl;
}

function originOf(value: string | null): string | null {
	if (!value || value === 'null') return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
	} catch {
		return null;
	}
}

/**
 * What the visitor's browser presented as its origin, read from the incoming request itself
 * before anything is rewritten for the upstream call. A page load (a safe method) is not a
 * browser action that carries an origin check, so it presents none.
 */
export function presentedBrowserOrigin(request: Request): PresentedBrowserOrigin {
	if (SAFE_METHODS.has(request.method.toUpperCase())) return { kind: 'absent' };
	const origin = originOf(request.headers.get('origin'));
	if (origin) return { kind: 'present', origin, source: 'origin' };
	const referer = originOf(request.headers.get('referer'));
	if (referer) return { kind: 'present', origin: referer, source: 'referer' };
	return { kind: 'absent' };
}

/**
 * The visitor's address for the proxy headers. Behind the Node start entry the connection's own
 * peer is CloudFront's, so the address comes from what the entry verified.
 */
export function visitorAddress(event: RequestEvent): string {
	if (!isNodeTarget()) return event.getClientAddress();
	return requestEdgeContext(event).clientIp ?? '';
}

function unavailable(): Response {
	return new Response('Login UI upstream is not configured', {
		status: 503,
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
	});
}

async function nodeUpstreamFetch(
	event: RequestEvent,
	url: URL,
	init: RequestInit,
	platformEnv: Record<string, unknown> | undefined
): Promise<Response> {
	const secret = platformEnv?.[LOGIN_UI_PROXY_SECRET_ENV];
	const edge = requestEdgeContext(event);
	// Fail closed: without the secret, or without a vouched-for visitor address and origin, an
	// unsigned or half-true request must never leave.
	if (typeof secret !== 'string' || secret === '' || !edge.clientIp || edge.source !== 'entry') {
		return unavailable();
	}

	const target = url.pathname + url.search;
	const publicOrigin = new URL(edge.publicOrigin);
	const method = (init.method ?? 'GET').toUpperCase();
	let assertion: string;
	try {
		assertion = await signLoginUiAssertion(secret, {
			v: 1,
			hostRole: 'login',
			publicHost: publicOrigin.host,
			hostBrowserOrigin: publicOrigin.origin,
			presentedOrigin: presentedBrowserOrigin(event.request),
			method,
			target,
			ts: Date.now(),
			clientIp: edge.clientIp
		});
	} catch {
		return unavailable();
	}

	const headers = new Headers(init.headers);
	// The request goes to the public host, so it must be addressed to it, not to a tenant's host.
	headers.delete('host');
	headers.set(LOGIN_UI_ASSERTION_HEADER, assertion);
	return fetch(new Request(new URL(target, publicOrigin), { ...init, method, headers }));
}

/**
 * Sends one request to the API for the Login UI's server. `url` is built by the caller against
 * {@link upstreamBaseUrl}; `platformEnv` is only passed when the caller already holds the one it
 * wants used (otherwise the event's own).
 */
export async function upstreamApiFetch(
	event: RequestEvent,
	url: string | URL,
	init: RequestInit,
	platformEnv: Record<string, unknown> | undefined = getPlatformEnv(event)
): Promise<Response> {
	if (isNodeTarget()) return nodeUpstreamFetch(event, new URL(url), init, platformEnv);
	const apiBinding = findApiBinding(platformEnv);
	return apiBinding
		? apiBinding.fetch(url.toString(), init)
		: fetch(new Request(url.toString(), init));
}
