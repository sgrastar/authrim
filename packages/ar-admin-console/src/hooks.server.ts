/**
 * Server hooks for the admin console. Copied from the legacy Admin UI (ar-admin-ui) so the
 * console keeps the same audited behaviour in the same deployment slot: the same-site API
 * proxy with BFF machine credentials, security headers and CSRF checks. Changes here are
 * limited to imports and setting <html dir> for right-to-left locales.
 */
/**
 * SvelteKit Server Hooks for Safari ITP Compatibility
 *
 * This hook proxies /api/* requests to the backend API server.
 * By proxying through the same UI Worker origin,
 * Safari's ITP (Intelligent Tracking Prevention) won't block cookies.
 *
 * Without this proxy:
 *   Browser (UI Worker) -> API (workers.dev) = Cross-site, cookies blocked by Safari ITP
 *
 * With this proxy:
 *   Browser (UI Worker) -> SvelteKit Server (UI Worker) -> API (workers.dev) = Same-site, cookies work
 *
 * To disable the proxy (e.g., when using custom domains on the same site):
 *   Set API_BACKEND_URL to an empty or invalid value in the deployment env
 */
import {
	PUBLIC_API_PROXY_BACKEND_URL,
	PUBLIC_API_BASE_URL,
	PUBLIC_AUTHRIM_ISSUER
} from '$app/env/public';

import { localeDir, LOCALE_COOKIE, resolveLocale } from '#lib/i18n/locales.js';
import type { RequestEvent } from '@sveltejs/kit';
import { sequence, type Handle } from '@sveltejs/kit/hooks';
import { getPlatformEnv } from '#lib/server/platform-env.js';

interface ServiceBinding {
	fetch(request: Request): Promise<Response>;
}

const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024;
const PROXY_TIMEOUT_MS = 30000;
const LOCAL_ADMIN_PROXY_FLAG = 'AUTHRIM_ALLOW_LOCAL_ADMIN_PROXY';
const ADMIN_UI_DEV_MOCK_FLAG = 'AUTHRIM_ADMIN_UI_DEV_MOCK';
const ADMIN_MACHINE_AUDIENCE = 'authrim:admin-api';
const ADMIN_UI_BFF_DEFAULT_SCOPE = 'admin-ui:proxy';
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

type ProxyBody = ArrayBuffer | undefined;

type ProxySecurityEventResult = 'rejected' | 'failed';

type ProxySecurityEventMetadata = Record<string, string | number | boolean | undefined>;

interface AdminUiBffMachineCredentialConfig {
	clientId: string;
	keyId: string;
	privateKeyPem: string;
	scopes: string;
}

interface BffTokenRequestOptions {
	tenantId?: string | null;
	clientIp?: string | null;
	forwardCfConnectingIp?: boolean;
	sendRequest?: (request: Request) => Promise<Response>;
}

interface BffAdminAccessToken {
	accessToken: string;
	expiresAtMs: number;
}

const BFF_TOKEN_CACHE_SKEW_SECONDS = 30;
export const BFF_TOKEN_CACHE_MAX_ENTRIES = 128;
const TENANT_ID_HEADER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const bffAdminAccessTokenCache = new Map<string, BffAdminAccessToken>();

function isLoopbackHost(hostname: string): boolean {
	return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

const httpsRedirect: Handle = async ({ event, resolve }) => {
	if (event.url.protocol !== 'http:' || isLoopbackHost(event.url.hostname)) {
		return resolve(event);
	}

	const redirectUrl = new URL(event.url);
	redirectUrl.protocol = 'https:';
	return new Response(null, {
		status: 308,
		headers: {
			Location: redirectUrl.toString()
		}
	});
};

function isHttpsUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

function isLoopbackProxyUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return ['http:', 'https:'].includes(parsed.protocol) && isLoopbackHost(parsed.hostname);
	} catch {
		return false;
	}
}

function getHttpsUrl(candidate: unknown): string | undefined {
	const value = String(candidate || '').trim();
	if (!value || value === '__DISABLED__' || !isHttpsUrl(value)) {
		return undefined;
	}

	return value;
}

function getLocalProxyFlag(platformEnv?: Record<string, unknown>): boolean {
	const importMetaEnv = import.meta.env as Record<string, string | undefined>;
	const candidates = [
		platformEnv?.[LOCAL_ADMIN_PROXY_FLAG],
		importMetaEnv[LOCAL_ADMIN_PROXY_FLAG],
		typeof process !== 'undefined' ? process.env?.[LOCAL_ADMIN_PROXY_FLAG] : undefined
	];

	return candidates.some((candidate) => String(candidate || '').toLowerCase() === 'true');
}

function isAdminUiDevMockFlagEnabled(platformEnv?: Record<string, unknown>): boolean {
	const importMetaEnv = import.meta.env as Record<string, string | undefined>;
	const candidates = [
		platformEnv?.[ADMIN_UI_DEV_MOCK_FLAG],
		importMetaEnv[ADMIN_UI_DEV_MOCK_FLAG],
		typeof process !== 'undefined' ? process.env?.[ADMIN_UI_DEV_MOCK_FLAG] : undefined
	];

	return candidates.some((candidate) => String(candidate || '').toLowerCase() === 'true');
}

async function handleDevAdminMockIfEnabled(
	event: RequestEvent,
	platformEnv?: Record<string, unknown>
): Promise<Response | null> {
	if (!import.meta.env.DEV) return null;
	if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') return null;
	if (!isLoopbackHost(event.url.hostname)) return null;
	if (!isAdminUiDevMockFlagEnabled(platformEnv)) return null;

	const { handleDevAdminMock } = await import('#lib/server/dev-console-mock.js');
	return handleDevAdminMock(event, platformEnv);
}

function getBackendUrlCandidates(platformEnv?: Record<string, unknown>): unknown[] {
	return [
		platformEnv?.API_BACKEND_URL,
		platformEnv?.PUBLIC_API_PROXY_BACKEND_URL,
		PUBLIC_API_PROXY_BACKEND_URL,
		import.meta.env.PUBLIC_API_PROXY_BACKEND_URL,
		typeof process !== 'undefined' ? process.env?.API_BACKEND_URL : undefined,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_PROXY_BACKEND_URL : undefined
	];
}

function hasConfiguredBackendUrl(platformEnv?: Record<string, unknown>): boolean {
	return getBackendUrlCandidates(platformEnv).some((candidate) => {
		const value = String(candidate || '').trim();
		return value.length > 0 && value !== '__DISABLED__';
	});
}

function getConfiguredLocalBackendUrl(platformEnv?: Record<string, unknown>): string | undefined {
	for (const candidate of getBackendUrlCandidates(platformEnv)) {
		const url = String(candidate || '').trim();
		if (url && url !== '__DISABLED__' && isLoopbackProxyUrl(url)) {
			return url;
		}
	}

	return undefined;
}

function getConfiguredHttpsBackendUrl(platformEnv?: Record<string, unknown>): string | undefined {
	for (const candidate of getBackendUrlCandidates(platformEnv)) {
		const url = String(candidate || '').trim();
		if (url && url !== '__DISABLED__' && isHttpsUrl(url)) {
			return new URL(url).origin;
		}
	}

	return undefined;
}

function getLocalApiBackendUrl(platformEnv?: Record<string, unknown>): string {
	return getConfiguredLocalBackendUrl(platformEnv) ?? 'http://localhost:8786';
}

function isLocalAdminProxyEnabled(platformEnv?: Record<string, unknown>): boolean {
	if (!getLocalProxyFlag(platformEnv)) {
		return false;
	}

	return (
		getConfiguredLocalBackendUrl(platformEnv) !== undefined || !hasConfiguredBackendUrl(platformEnv)
	);
}

function getBffMachineCredentialConfig(
	platformEnv?: Record<string, unknown>
): AdminUiBffMachineCredentialConfig | null {
	const clientId = String(platformEnv?.ADMIN_UI_BFF_CLIENT_ID || '').trim();
	const keyId = String(platformEnv?.ADMIN_UI_BFF_KEY_ID || '').trim();
	const privateKeyPem = String(platformEnv?.ADMIN_UI_BFF_PRIVATE_KEY_PEM || '').trim();
	const scopes = String(platformEnv?.ADMIN_UI_BFF_SCOPES || ADMIN_UI_BFF_DEFAULT_SCOPE).trim();

	if (!clientId || !keyId || !privateKeyPem || !scopes) {
		return null;
	}

	return { clientId, keyId, privateKeyPem, scopes };
}

function isFixedHttpsBffProxyEnabled(platformEnv?: Record<string, unknown>): boolean {
	return Boolean(
		getConfiguredHttpsBackendUrl(platformEnv) && getBffMachineCredentialConfig(platformEnv)
	);
}

function getConfiguredForwardedHost(platformEnv?: Record<string, unknown>): string | undefined {
	const candidates = [
		platformEnv?.PUBLIC_API_BASE_URL,
		PUBLIC_API_BASE_URL,
		import.meta.env.PUBLIC_API_BASE_URL,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_BASE_URL : undefined
	];

	for (const candidate of candidates) {
		const url = getHttpsUrl(candidate);
		if (!url) {
			continue;
		}

		try {
			return new URL(url).host;
		} catch {
			// Ignore invalid values and continue.
		}
	}

	return undefined;
}

function getApiPublicUrl(platformEnv?: Record<string, unknown>): string | undefined {
	const candidates = [
		platformEnv?.PUBLIC_AUTHRIM_ISSUER,
		PUBLIC_AUTHRIM_ISSUER,
		import.meta.env.PUBLIC_AUTHRIM_ISSUER
	];
	for (const candidate of candidates) {
		const url = getHttpsUrl(candidate);
		if (url) return url;
	}
	return undefined;
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlEncodeJson(value: Record<string, unknown>): string {
	return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
	const base64 = pem
		.replace(/-----BEGIN PRIVATE KEY-----/g, '')
		.replace(/-----END PRIVATE KEY-----/g, '')
		.replace(/\s+/g, '');
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes.buffer;
}

async function importBffPrivateKey(privateKeyPem: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'pkcs8',
		pemToArrayBuffer(privateKeyPem),
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign']
	);
}

async function createBffClientAssertion(
	tokenEndpoint: string,
	config: AdminUiBffMachineCredentialConfig
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const header = base64UrlEncodeJson({
		alg: 'ES256',
		typ: 'JWT',
		kid: config.keyId
	});
	const payload = base64UrlEncodeJson({
		iss: config.clientId,
		sub: config.clientId,
		aud: tokenEndpoint,
		iat: now,
		exp: now + 300,
		jti: crypto.randomUUID()
	});
	const signingInput = `${header}.${payload}`;
	const key = await importBffPrivateKey(config.privateKeyPem);
	const signature = await crypto.subtle.sign(
		{ name: 'ECDSA', hash: 'SHA-256' },
		key,
		new TextEncoder().encode(signingInput)
	);
	return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
}

async function requestBffAdminAccessToken(
	apiBackendUrl: string,
	config: AdminUiBffMachineCredentialConfig,
	options: BffTokenRequestOptions = {}
): Promise<BffAdminAccessToken> {
	const tokenEndpoint = new URL('/token', apiBackendUrl).href;
	const assertion = await createBffClientAssertion(tokenEndpoint, config);
	const form = new URLSearchParams({
		grant_type: 'client_credentials',
		client_id: config.clientId,
		client_assertion_type: CLIENT_ASSERTION_TYPE,
		client_assertion: assertion,
		audience: ADMIN_MACHINE_AUDIENCE,
		scope: config.scopes
	});
	const controller = new AbortController();
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const requestHeaders = new Headers({
		accept: 'application/json',
		'content-type': 'application/x-www-form-urlencoded'
	});
	const tenantId = options.tenantId?.trim();
	if (tenantId) {
		requestHeaders.set('X-Tenant-Id', tenantId);
	}
	const clientIp = options.clientIp?.trim();
	if (clientIp) {
		requestHeaders.set('X-Forwarded-For', clientIp);
		if (options.forwardCfConnectingIp) {
			requestHeaders.set('CF-Connecting-IP', clientIp);
		}
	}
	const tokenRequest = new Request(tokenEndpoint, {
		method: 'POST',
		headers: requestHeaders,
		body: form.toString(),
		signal: controller.signal
	});
	const sendRequest = options.sendRequest ?? ((request: Request) => fetch(request));

	let response: Response;
	try {
		response = await Promise.race([
			sendRequest(tokenRequest),
			new Promise<never>((_, reject) => {
				timeoutId = setTimeout(() => {
					controller.abort();
					reject(Object.assign(new Error('Timeout'), { name: 'AbortError' }));
				}, PROXY_TIMEOUT_MS);
			})
		]);
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
	}

	if (!response.ok) {
		throw Object.assign(new Error('Admin UI BFF token request failed'), {
			name: 'BffTokenRequestError'
		});
	}

	const payload = (await response.json()) as {
		access_token?: string;
		token_type?: string;
		expires_in?: number;
	};
	if (!payload.access_token || payload.token_type !== 'Bearer') {
		throw Object.assign(new Error('Admin UI BFF token response invalid'), {
			name: 'BffTokenResponseError'
		});
	}

	const expiresIn = Number.isFinite(payload.expires_in) ? Number(payload.expires_in) : 60;
	const usableTtlSeconds = Math.max(1, expiresIn - BFF_TOKEN_CACHE_SKEW_SECONDS);
	return {
		accessToken: payload.access_token,
		expiresAtMs: Date.now() + usableTtlSeconds * 1000
	};
}

function buildBffTokenCacheKey(
	apiBackendUrl: string,
	config: AdminUiBffMachineCredentialConfig,
	tenantId?: string | null
): string {
	return [
		new URL('/token', apiBackendUrl).href,
		config.clientId,
		config.keyId,
		config.scopes,
		tenantId?.trim() || ''
	].join('\n');
}

async function getBffAdminAccessToken(
	apiBackendUrl: string,
	config: AdminUiBffMachineCredentialConfig,
	options: BffTokenRequestOptions = {}
): Promise<string> {
	const cacheKey = buildBffTokenCacheKey(apiBackendUrl, config, options.tenantId);
	const now = Date.now();
	const cached = bffAdminAccessTokenCache.get(cacheKey);
	if (cached && cached.expiresAtMs > now) {
		// Refresh insertion order for LRU eviction.
		bffAdminAccessTokenCache.delete(cacheKey);
		bffAdminAccessTokenCache.set(cacheKey, cached);
		return cached.accessToken;
	}
	if (cached) {
		bffAdminAccessTokenCache.delete(cacheKey);
	}

	const token = await requestBffAdminAccessToken(apiBackendUrl, config, options);
	const writeNow = Date.now();
	for (const [key, entry] of bffAdminAccessTokenCache) {
		if (entry.expiresAtMs <= writeNow) {
			bffAdminAccessTokenCache.delete(key);
		}
	}
	while (bffAdminAccessTokenCache.size >= BFF_TOKEN_CACHE_MAX_ENTRIES) {
		const oldestKey = bffAdminAccessTokenCache.keys().next().value;
		if (oldestKey === undefined) break;
		bffAdminAccessTokenCache.delete(oldestKey);
	}
	bffAdminAccessTokenCache.set(cacheKey, token);
	return token.accessToken;
}

export function clearBffAdminAccessTokenCacheForTests(): void {
	bffAdminAccessTokenCache.clear();
}

/**
 * Check if API proxy is enabled
 * Production proxy requires Service Binding. Local fallback requires an
 * explicit opt-in flag and a loopback backend URL.
 */
function isProxyEnabled(platformEnv?: Record<string, unknown>): boolean {
	if (platformEnv?.AR_ROUTER) {
		return true;
	}

	return isLocalAdminProxyEnabled(platformEnv) || isFixedHttpsBffProxyEnabled(platformEnv);
}

/** Wallet (HAIP) login runs before any session exists, like the passkey login. */
function isAdminWalletLoginPath(pathname: string): boolean {
	return pathname.startsWith('/api/admin/auth/wallet-login/');
}

function isAdminBootstrapProxyPath(pathname: string): boolean {
	return (
		// Which methods the sign-in page offers: read before anyone is signed in.
		pathname === '/api/admin/auth/methods' ||
		pathname === '/api/admin/auth/passkey/options' ||
		pathname === '/api/admin/auth/passkey/verify' ||
		isAdminWalletLoginPath(pathname) ||
		pathname.startsWith('/api/admin/invitations/') ||
		pathname.startsWith('/api/admin/setup-token/')
	);
}

/**
 * img-src: HTTPS, data: and blob: (local previews), and the API's origin when the proxy is off
 * and the API is plain HTTP (local development): stored Login UI images are paths on the API,
 * which the console loads from the API's origin (see apiAssetUrl).
 */
function buildImgSrc(platformEnv?: Record<string, unknown>): string {
	const base = "img-src 'self' https: data: blob:";
	if (isProxyEnabled(platformEnv)) return base;
	const apiBaseUrl =
		(platformEnv?.PUBLIC_API_BASE_URL as string | undefined)?.trim() ||
		PUBLIC_API_BASE_URL?.trim() ||
		import.meta.env.PUBLIC_API_BASE_URL?.trim();
	if (!apiBaseUrl) return base;
	try {
		const api = new URL(apiBaseUrl);
		return api.protocol === 'http:' ? `${base} ${api.origin}` : base;
	} catch {
		return base;
	}
}

function buildConnectSrc(platformEnv?: Record<string, unknown>): string {
	const telemetrySources = 'https://cloudflareinsights.com https://*.cloudflareinsights.com';
	// When proxy is enabled, browser only requests to same-origin /api/*; 'self' is sufficient.
	if (isProxyEnabled(platformEnv)) {
		return `connect-src 'self' ${telemetrySources}`;
	}
	// When proxy is disabled, add the API origin only if PUBLIC_API_BASE_URL is set to a full URL
	const apiBaseUrl =
		(platformEnv?.PUBLIC_API_BASE_URL as string | undefined)?.trim() ||
		PUBLIC_API_BASE_URL?.trim() ||
		import.meta.env.PUBLIC_API_BASE_URL?.trim();

	if (apiBaseUrl) {
		try {
			return `connect-src 'self' ${new URL(apiBaseUrl).origin} ${telemetrySources}`;
		} catch {
			// Invalid URL, fall back to self only
		}
	}
	return `connect-src 'self' ${telemetrySources}`;
}

function isAllowedProxyPath(pathname: string): boolean {
	return (
		pathname === '/api/admin' ||
		pathname.startsWith('/api/admin/') ||
		pathname === '/api/admin-setup' ||
		pathname.startsWith('/api/admin-setup/') ||
		pathname.startsWith('/api/assets/')
	);
}

function isAllowedProxyMethod(method: string): boolean {
	return ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(
		method.toUpperCase()
	);
}

function isStateChangingMethod(method: string): boolean {
	return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

function passesCsrfCheck(event: RequestEvent): boolean {
	if (!isStateChangingMethod(event.request.method)) {
		return true;
	}

	const origin = event.request.headers.get('origin');
	if (origin) {
		return origin === event.url.origin;
	}

	const referer = event.request.headers.get('referer');
	if (!referer) {
		return false;
	}

	try {
		return new URL(referer).origin === event.url.origin;
	} catch {
		return false;
	}
}

function hasForwardedAdminSessionCookie(cookieHeader: string | null): boolean {
	if (!cookieHeader) {
		return false;
	}

	return cookieHeader
		.split(';')
		.map((part) => part.trim())
		.some((part) => {
			if (!part.startsWith('authrim_admin_session=')) return false;
			return part.slice('authrim_admin_session='.length).trim().length > 0;
		});
}

function validateRequestedTenantId(rawTenantId: string | null): {
	valid: boolean;
	tenantId?: string;
} {
	if (rawTenantId === null) {
		return { valid: true, tenantId: undefined };
	}
	const trimmed = rawTenantId.trim();
	if (!trimmed) {
		return { valid: true, tenantId: undefined };
	}
	if (!TENANT_ID_HEADER_PATTERN.test(trimmed)) {
		return { valid: false };
	}
	return { valid: true, tenantId: trimmed };
}

function resolveProxyClientIp(event: RequestEvent): string | undefined {
	const cfIp = event.request.headers.get('cf-connecting-ip')?.trim();
	if (cfIp) {
		return cfIp;
	}
	try {
		const clientAddress = event.getClientAddress()?.trim();
		return clientAddress || undefined;
	} catch {
		return undefined;
	}
}

function getForwardedAdminCookie(cookieHeader: string | null, pathname = ''): string | null {
	if (!cookieHeader) {
		return null;
	}

	// The wallet login binds its request to the browser with a short-lived cookie; only the wallet
	// login routes need it, so it is forwarded to them alone.
	const forwardedNames = isAdminWalletLoginPath(pathname)
		? ['authrim_admin_session=', 'authrim_admin_wallet_login=']
		: ['authrim_admin_session='];
	const forwarded = cookieHeader
		.split(';')
		.map((part) => part.trim())
		.filter((part) => forwardedNames.some((name) => part.startsWith(name)));

	return forwarded.length > 0 ? forwarded.join('; ') : null;
}

function createProxyRequestId(): string {
	return globalThis.crypto?.randomUUID?.() ?? `req_${Date.now().toString(36)}`;
}

function getProxyRequestId(event: RequestEvent): string {
	return event.request.headers.get('x-request-id') || createProxyRequestId();
}

function getOriginFromHeader(value: string | null): string | undefined {
	if (!value) {
		return undefined;
	}

	try {
		return new URL(value).origin;
	} catch {
		return 'invalid';
	}
}

function logProxySecurityEvent(
	event: RequestEvent,
	requestId: string,
	eventType: string,
	result: ProxySecurityEventResult,
	metadata: ProxySecurityEventMetadata = {}
): void {
	const logEvent = {
		event: 'authrim_admin_ui_bff_security',
		event_type: eventType,
		result,
		request_id: requestId,
		method: event.request.method,
		path: event.url.pathname,
		status: metadata.status,
		client_ip: event.getClientAddress() || undefined,
		origin: getOriginFromHeader(event.request.headers.get('origin')),
		referer_origin: getOriginFromHeader(event.request.headers.get('referer')),
		tenant_id: event.request.headers.get('x-tenant-id') || undefined,
		user_agent: event.request.headers.get('user-agent') || undefined,
		...metadata
	};

	if (result === 'failed') {
		console.error('Admin UI BFF security event', logEvent);
		return;
	}

	console.warn('Admin UI BFF security event', logEvent);
}

export function buildProxyHeaders(
	event: RequestEvent,
	forwardedHost: string,
	upstreamOrigin: string,
	requestId = getProxyRequestId(event),
	options: { includeBffMode?: boolean } = {}
): Headers {
	const allowedHeaders = [
		'accept',
		'accept-language',
		'content-type',
		'user-agent',
		'x-request-id',
		'x-correlation-id',
		'x-tenant-id',
		'x-diagnostic-session-id',
		'idempotency-key',
		'if-match',
		'if-none-match',
		'authrim-step-up-receipt'
	];

	const headers = new Headers();
	for (const headerName of allowedHeaders) {
		const value = event.request.headers.get(headerName);
		if (value) {
			headers.set(headerName, value);
		}
	}

	headers.set('X-Request-Id', requestId);

	const adminCookie = getForwardedAdminCookie(
		event.request.headers.get('cookie'),
		event.url.pathname
	);
	if (adminCookie) {
		headers.set('Cookie', adminCookie);
	}

	const clientIP = event.getClientAddress();
	if (clientIP) {
		headers.set('X-Forwarded-For', clientIP);
	}
	headers.set('X-Authrim-Forwarded-Host', forwardedHost);
	headers.set('X-Forwarded-Host', forwardedHost);
	headers.set('X-Forwarded-Proto', 'https');
	headers.set(
		'X-Authrim-Forwarded-Origin',
		getOriginFromHeader(event.request.headers.get('origin')) ??
			getOriginFromHeader(event.request.headers.get('referer')) ??
			event.url.origin
	);
	if (options.includeBffMode ?? true) {
		headers.set('X-Authrim-Admin-UI-Api-Mode', 'cross-site-proxy-bff');
	}

	if (event.request.headers.get('origin') || event.request.headers.get('referer')) {
		headers.set('Origin', upstreamOrigin);
		if (event.request.headers.get('referer')) {
			headers.set(
				'Referer',
				new URL(`${event.url.pathname}${event.url.search}`, upstreamOrigin).href
			);
		}
	}

	return headers;
}

export async function readBoundedProxyBody(
	request: Request,
	maxBytes = MAX_PROXY_BODY_BYTES
): Promise<ProxyBody | '__TOO_LARGE__'> {
	if (request.method === 'GET' || request.method === 'HEAD') {
		return undefined;
	}
	if (maxBytes <= 0) {
		throw new Error('Proxy body size limit must be greater than zero');
	}

	const contentLength = request.headers.get('content-length');
	if (contentLength && parseInt(contentLength, 10) > maxBytes) {
		return '__TOO_LARGE__';
	}
	if (!request.body) {
		return new ArrayBuffer(0);
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;

			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				void reader.cancel().catch(() => {});
				return '__TOO_LARGE__';
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const body = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body.buffer;
}

function getSetCookieHeaders(headers: Headers): string[] {
	const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
	const setCookies = withGetSetCookie.getSetCookie?.();
	if (setCookies?.length) {
		return setCookies;
	}

	const singleHeader = headers.get('set-cookie');
	return singleHeader ? [singleHeader] : [];
}

function rewriteSetCookieForProxy(cookie: string): string {
	return cookie
		.split(';')
		.filter((part) => !part.trim().toLowerCase().startsWith('domain='))
		.join(';');
}

function buildProxyResponse(response: Response): Response {
	const responseHeaders = new Headers();
	const setCookieHeaders = getSetCookieHeaders(response.headers);
	const hopByHopHeaders = [
		'connection',
		'keep-alive',
		'proxy-authenticate',
		'proxy-authorization',
		'te',
		'trailers',
		'transfer-encoding',
		'upgrade'
	];

	response.headers.forEach((value, key) => {
		const lowerKey = key.toLowerCase();

		// Skip hop-by-hop headers
		if (hopByHopHeaders.includes(lowerKey)) {
			return;
		}

		if (lowerKey === 'set-cookie') {
			return;
		}

		responseHeaders.append(key, value);
	});

	for (const cookie of setCookieHeaders) {
		responseHeaders.append('Set-Cookie', rewriteSetCookieForProxy(cookie));
	}

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: responseHeaders
	});
}

function handleProxyError(event: RequestEvent, requestId: string, error: unknown): Response {
	const errorType = error instanceof Error ? error.name : 'Unknown';
	logProxySecurityEvent(event, requestId, 'upstream_request_failed', 'failed', {
		error_type: errorType,
		status: error instanceof Error && error.name === 'AbortError' ? 504 : 502
	});

	// Handle timeout specifically
	if (error instanceof Error && error.name === 'AbortError') {
		return new Response(
			JSON.stringify({
				error: 'gateway_timeout',
				error_description: 'Backend server did not respond in time'
			}),
			{
				status: 504,
				headers: { 'Content-Type': 'application/json' }
			}
		);
	}

	// Return a generic error response (don't leak internal details)
	return new Response(
		JSON.stringify({
			error: 'bad_gateway',
			error_description: 'Failed to connect to API server'
		}),
		{
			status: 502,
			headers: { 'Content-Type': 'application/json' }
		}
	);
}

export const apiProxy: Handle = async ({ event, resolve }) => {
	// Get platform environment (Cloudflare Workers provides this)
	const platformEnv = getPlatformEnv(event);

	// Only proxy /api/* requests
	if (!event.url.pathname.startsWith('/api/')) {
		return resolve(event);
	}

	if (!isAllowedProxyPath(event.url.pathname)) {
		return resolve(event);
	}

	const proxyRequestId = getProxyRequestId(event);

	if (!isAllowedProxyMethod(event.request.method)) {
		logProxySecurityEvent(event, proxyRequestId, 'method_rejected', 'rejected', {
			status: 405
		});
		return new Response('Method Not Allowed', {
			status: 405,
			headers: { Allow: 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS' }
		});
	}

	if (!passesCsrfCheck(event)) {
		logProxySecurityEvent(event, proxyRequestId, 'csrf_rejected', 'rejected', {
			status: 403
		});
		return new Response('Forbidden: CSRF check failed', { status: 403 });
	}

	const devAdminMockResponse = await handleDevAdminMockIfEnabled(event, platformEnv);
	if (devAdminMockResponse) {
		return devAdminMockResponse;
	}

	const arRouter = platformEnv?.AR_ROUTER as ServiceBinding | undefined;
	const localProxyEnabled = isLocalAdminProxyEnabled(platformEnv);
	const fixedHttpsBffProxyEnabled = isFixedHttpsBffProxyEnabled(platformEnv);
	const includeBffMode =
		event.url.pathname === '/api/admin' || event.url.pathname.startsWith('/api/admin/');
	const includeTransportBffMode =
		includeBffMode && (Boolean(arRouter) || fixedHttpsBffProxyEnabled);
	const attachBffAccessToken =
		includeTransportBffMode && !isAdminBootstrapProxyPath(event.url.pathname);

	if (!arRouter && !localProxyEnabled && !fixedHttpsBffProxyEnabled) {
		logProxySecurityEvent(event, proxyRequestId, 'proxy_not_configured', 'rejected', {
			status: 500
		});
		return new Response(
			JSON.stringify({
				error: 'proxy_not_configured',
				error_description:
					'Admin UI proxy requires a Cloudflare Service Binding, or explicit local loopback proxy opt-in.'
			}),
			{
				status: 500,
				headers: { 'Content-Type': 'application/json' }
			}
		);
	}

	if (!arRouter && !isProxyEnabled(platformEnv)) {
		return resolve(event);
	}

	const tenantHeaderValidation = includeBffMode
		? validateRequestedTenantId(event.request.headers.get('x-tenant-id'))
		: { valid: true, tenantId: undefined };
	if (!tenantHeaderValidation.valid) {
		logProxySecurityEvent(event, proxyRequestId, 'invalid_tenant_id_rejected', 'rejected', {
			status: 400
		});
		return new Response(
			JSON.stringify({
				error: 'invalid_request',
				error_description: 'Invalid X-Tenant-Id header'
			}),
			{
				status: 400,
				headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
			}
		);
	}

	// Security: Limit request body size (10MB max)
	const body = await readBoundedProxyBody(event.request);
	if (body === '__TOO_LARGE__') {
		logProxySecurityEvent(event, proxyRequestId, 'payload_too_large', 'rejected', {
			status: 413,
			max_body_bytes: MAX_PROXY_BODY_BYTES
		});
		return new Response(
			JSON.stringify({
				error: 'payload_too_large',
				error_description: 'Request body exceeds maximum allowed size'
			}),
			{
				status: 413,
				headers: { 'Content-Type': 'application/json' }
			}
		);
	}

	if (arRouter) {
		// === Service Binding path (Cloudflare Workers production) ===
		// AR_ROUTER binding routes internally; no workers.dev endpoint is needed.
		const apiPublicUrl = getApiPublicUrl(platformEnv);
		if (!apiPublicUrl) {
			logProxySecurityEvent(event, proxyRequestId, 'issuer_not_configured', 'rejected', {
				status: 500
			});
			return new Response(
				JSON.stringify({
					error: 'proxy_not_configured',
					error_description: 'Admin UI proxy requires PUBLIC_AUTHRIM_ISSUER for Service Binding.'
				}),
				{
					status: 500,
					headers: { 'Content-Type': 'application/json' }
				}
			);
		}
		const apiPublicOrigin = new URL(apiPublicUrl).origin;
		const forwardedHost = new URL(apiPublicUrl).host;
		const targetUrl = `${apiPublicUrl}${event.url.pathname}${event.url.search}`;
		const headers = buildProxyHeaders(event, forwardedHost, apiPublicOrigin, proxyRequestId, {
			includeBffMode: includeTransportBffMode
		});
		const bffMachineCredentialConfig = getBffMachineCredentialConfig(platformEnv);
		if (attachBffAccessToken && !bffMachineCredentialConfig) {
			logProxySecurityEvent(event, proxyRequestId, 'bff_credential_not_configured', 'rejected', {
				status: 500
			});
			return new Response(
				JSON.stringify({
					error: 'proxy_not_configured',
					error_description: 'Admin UI proxy requires Admin UI BFF machine credentials.'
				}),
				{
					status: 500,
					headers: { 'Content-Type': 'application/json' }
				}
			);
		}
		if (
			attachBffAccessToken &&
			!hasForwardedAdminSessionCookie(event.request.headers.get('cookie'))
		) {
			logProxySecurityEvent(event, proxyRequestId, 'missing_session_cookie_rejected', 'rejected', {
				status: 401
			});
			return new Response(
				JSON.stringify({
					error: 'unauthorized',
					error_description: 'Admin session cookie is required.'
				}),
				{
					status: 401,
					headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
				}
			);
		}
		const controller = new AbortController();
		let timeoutId: ReturnType<typeof setTimeout> | undefined;

		try {
			if (attachBffAccessToken && bffMachineCredentialConfig) {
				const accessToken = await getBffAdminAccessToken(apiPublicUrl, bffMachineCredentialConfig, {
					tenantId: tenantHeaderValidation.tenantId,
					clientIp: resolveProxyClientIp(event),
					forwardCfConnectingIp: true,
					sendRequest: (request) => arRouter.fetch(request)
				});
				headers.set('Authorization', `Bearer ${accessToken}`);
			}
			const response = await Promise.race([
				arRouter.fetch(
					new Request(targetUrl, {
						method: event.request.method,
						headers,
						body: body as BodyInit | undefined,
						signal: controller.signal
					})
				),
				new Promise<never>((_, reject) => {
					timeoutId = setTimeout(() => {
						controller.abort();
						reject(Object.assign(new Error('Timeout'), { name: 'AbortError' }));
					}, PROXY_TIMEOUT_MS);
				})
			]);
			if (timeoutId) clearTimeout(timeoutId);
			return buildProxyResponse(response);
		} catch (error) {
			if (timeoutId) clearTimeout(timeoutId);
			return handleProxyError(event, proxyRequestId, error);
		}
	} else {
		// === HTTP fetch path (local development / fallback) ===
		const apiBackendUrl = fixedHttpsBffProxyEnabled
			? (getConfiguredHttpsBackendUrl(platformEnv) as string)
			: getLocalApiBackendUrl(platformEnv);
		const apiBackendOrigin = new URL(apiBackendUrl).origin;
		const targetUrl = `${apiBackendUrl}${event.url.pathname}${event.url.search}`;
		const forwardedHost = getConfiguredForwardedHost(platformEnv) ?? new URL(apiBackendUrl).host;
		const headers = buildProxyHeaders(event, forwardedHost, apiBackendOrigin, proxyRequestId, {
			includeBffMode: includeTransportBffMode
		});
		const bffMachineCredentialConfig = getBffMachineCredentialConfig(platformEnv);
		if (
			fixedHttpsBffProxyEnabled &&
			attachBffAccessToken &&
			!hasForwardedAdminSessionCookie(event.request.headers.get('cookie'))
		) {
			logProxySecurityEvent(event, proxyRequestId, 'missing_session_cookie_rejected', 'rejected', {
				status: 401
			});
			return new Response(
				JSON.stringify({
					error: 'unauthorized',
					error_description: 'Admin session cookie is required.'
				}),
				{
					status: 401,
					headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
				}
			);
		}

		// Make the proxied request with timeout
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), PROXY_TIMEOUT_MS);

		try {
			if (fixedHttpsBffProxyEnabled && attachBffAccessToken && bffMachineCredentialConfig) {
				const accessToken = await getBffAdminAccessToken(
					apiBackendUrl,
					bffMachineCredentialConfig,
					{
						tenantId: tenantHeaderValidation.tenantId,
						clientIp: resolveProxyClientIp(event)
					}
				);
				headers.set('Authorization', `Bearer ${accessToken}`);
			}

			const response = await fetch(targetUrl, {
				method: event.request.method,
				headers,
				body: body as BodyInit | undefined,
				signal: controller.signal
			});

			clearTimeout(timeoutId);
			return buildProxyResponse(response);
		} catch (error) {
			clearTimeout(timeoutId);
			return handleProxyError(event, proxyRequestId, error);
		}
	}
};

/**
 * Security headers hook
 * Adds comprehensive security headers to all responses.
 */
export const securityHeaders: Handle = async ({ event, resolve }) => {
	const locale = resolveLocale(event.cookies?.get(LOCALE_COOKIE));
	const response = await resolve(event, {
		transformPageChunk: ({ html }) =>
			html.replace('<html lang="en" dir="ltr"', `<html lang="${locale}" dir="${localeDir(locale)}"`)
	});
	const platformEnv = getPlatformEnv(event);
	const contentType = response.headers.get('content-type') || '';

	if (contentType.includes('text/html')) {
		response.headers.set('Cache-Control', 'no-store');
		response.headers.set('Pragma', 'no-cache');
	}

	// Content Security Policy
	// - 'unsafe-inline' required for SvelteKit style injection and inline scripts
	// - connect-src includes API origin for cross-origin API calls
	// - img-src allows HTTPS, data: URIs, and blob: URLs for local image previews (and a plain
	//   HTTP API origin in local development, for the stored Login UI images)
	response.headers.set(
		'Content-Security-Policy',
		[
			"default-src 'self'",
			"script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
			"style-src 'self' 'unsafe-inline'",
			buildImgSrc(platformEnv),
			buildConnectSrc(platformEnv),
			"font-src 'self'",
			"frame-ancestors 'none'",
			"base-uri 'self'",
			"form-action 'self'"
		].join('; ')
	);

	// Enforce HTTPS
	response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
	// Prevent clickjacking — admin UI should never be embedded
	response.headers.set('X-Frame-Options', 'DENY');
	// Prevent MIME sniffing
	response.headers.set('X-Content-Type-Options', 'nosniff');
	// Referrer policy
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	// Legacy XSS filter (for older browsers)
	response.headers.set('X-XSS-Protection', '1; mode=block');
	// Restrict browser features
	response.headers.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
	// Cross-origin isolation
	response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
	response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');

	return response;
};

/**
 * CSRF protection hook
 * Validates Origin or Referer header on state-changing requests (POST, PUT, DELETE, PATCH).
 * Falls back to Referer check when Origin header is absent.
 */
const csrfProtection: Handle = async ({ event, resolve }) => {
	const method = event.request.method;

	// Only check state-changing methods
	if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
		const origin = event.request.headers.get('origin');
		const requestOrigin = event.url.origin;

		if (origin) {
			// Primary: validate Origin header
			if (origin !== requestOrigin) {
				return new Response('Forbidden: CSRF check failed', { status: 403 });
			}
		} else {
			// Fallback: validate Referer header when Origin is absent
			const referer = event.request.headers.get('referer');
			if (referer) {
				try {
					const refererOrigin = new URL(referer).origin;
					if (refererOrigin !== requestOrigin) {
						return new Response('Forbidden: CSRF check failed', { status: 403 });
					}
				} catch {
					return new Response('Forbidden: CSRF check failed', { status: 403 });
				}
			} else {
				// Neither Origin nor Referer present — reject.
				// Admin UI is browser-only; legitimate browser requests always send
				// at least one of these headers on state-changing methods.
				return new Response('Forbidden: CSRF check failed', { status: 403 });
			}
		}
	}

	return resolve(event);
};

/**
 * The whole-console mock (/mock, src/lib/mock) exists in the dev server only. Its route renders in
 * the browser (ssr = false), so a route-level 404 would arrive after a 200 shell; answer 404 here.
 */
function isMockRequest(event: RequestEvent): boolean {
	// The router matches the decoded path (/%6dock is /mock), so the check has to as well.
	let path = event.url.pathname;
	try {
		path = decodeURIComponent(path);
	} catch {
		// A malformed escape never matches a route.
	}

	// Widened from the generated route-id union: the mock tree is a catch-all, so `/mock` itself
	// is not one of the literal ids.
	const routeId: string = event.route?.id ?? '';
	return (
		path === '/mock' ||
		path.startsWith('/mock/') ||
		routeId === '/mock' ||
		routeId.startsWith('/mock/')
	);
}

export const devMockOnly: Handle = async ({ event, resolve }) => {
	if (!import.meta.env.DEV && isMockRequest(event)) {
		return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
	}
	return resolve(event);
};

export const handle = sequence(
	devMockOnly,
	httpsRedirect,
	apiProxy,
	securityHeaders,
	csrfProtection
);
