import type { RequestEvent } from '@sveltejs/kit';

/**
 * SvelteKit Server Hooks
 *
 * Provides server-side middleware for:
 * - Same-origin proxying for UI Worker deployments
 * - Security headers (CSP, HSTS, COOP, CORP, etc.)
 * - CSRF protection via Origin/Referer header validation
 * - Accept-Language based locale detection
 */
import {
	PUBLIC_API_PROXY_BACKEND_URL,
	PUBLIC_API_BASE_URL,
	PUBLIC_AUTHRIM_ISSUER,
	PUBLIC_HUMAN_VERIFICATION_PROVIDER
} from '$app/env/public';

import {
	EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS,
	EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN
} from '$app/env/private';
import { sequence, type Handle, type HandleFetch } from '@sveltejs/kit/hooks';

import {
	LOGIN_TENANT_HOST_COOKIE,
	REMEMBERED_TENANT_COOKIE,
	getLoginTenantHost,
	getRememberedTenantHost,
	normalizeTenantHost
} from '#lib/discovery-session.js';
import { getAuthConfig } from '#lib/auth.js';
import type { AuthenticationMethodsResponse } from '#lib/api/authentication-methods.js';
import {
	getCachedAuthenticationMethods,
	peekCachedAuthenticationMethods,
	resolveHumanVerificationProviderFromAuthenticationMethods,
	type HumanVerificationProvider
} from '#lib/server/authentication-methods-cache.js';
import { getAccountPageCanonicalRedirectUrl } from '#lib/server/account-canonical-url.js';
import { toDocumentDirection, toDocumentLanguage, type LoginUILocale } from '#lib/i18n/locales.js';
import {
	getLoginUILanguageConfig,
	resolveEnabledLoginUILocale,
	resolveEnabledLoginUILocalePreferenceList
} from '#lib/i18n/config.js';
import { shouldUseFastPlainLoginShell } from '#lib/server/login-entry-fast-path.js';
import {
	loadAccountPageInitialData,
	type AccountPageInitialData
} from '#lib/server/account-page-initial-data.js';
import { sanitizeColor } from '#lib/utils/url-validation.js';
import { getPlatformEnv } from '#lib/server/platform-env.js';
import {
	upstreamApiFetch,
	upstreamBaseUrl,
	visitorAddress
} from '#lib/server/upstream-api-fetch.js';
import { isNodeTarget } from '#lib/build-target.js';
import { createLiteHandleFetch, isLiteRoute, liteGuardHandle } from '#lib/server/lite/guard.js';
import { liteTransformPageChunk } from '#lib/server/lite/document.js';
import { isLiteModeAnswer, LITE_MODE_PROBE_URL, type LiteModeAnswer } from '#lib/lite/routing.js';
import { behindEdgeEntry, EDGE_CONTEXT_HEADER } from '#lib/edge-context-header.js';
import {
	buildFirstPaintThemeScript,
	LOGIN_UI_THEME_HINT_COOKIE,
	LOGIN_UI_THEME_HINT_MAX_AGE_SECONDS,
	normalizeLoginUIThemeMode,
	resolveLoginUIThemeBackground
} from '#lib/theme-bootstrap.js';
import { readPalette } from '#lib/palettes.js';

type ContentSecurityPolicyHumanVerificationProvider = HumanVerificationProvider | 'all';

type ServerFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024;
const EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN_MIN_LENGTH = 32;
const EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN_MAX_LENGTH = 4096;
// Keep this aligned with VALIDATION_LIMITS.CLIENT_ID_MAX_LENGTH in ar-lib-core.
// DCR-generated client identifiers are intentionally longer than 128 characters.
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;

function isLoopbackHost(hostname: string): boolean {
	return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

const httpsRedirectHandle: Handle = async ({ event, resolve }) => {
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

function isValidProxyUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

function getValidProxyUrl(candidate: unknown): string | undefined {
	const value = String(candidate || '').trim();
	if (!value || value === '__DISABLED__' || !isValidProxyUrl(value)) {
		return undefined;
	}

	return value;
}

function getExplicitProxyBackendUrl(platformEnv?: Record<string, unknown>): string | undefined {
	const candidates = [
		platformEnv?.API_BACKEND_URL,
		platformEnv?.PUBLIC_API_PROXY_BACKEND_URL,
		PUBLIC_API_PROXY_BACKEND_URL,
		import.meta.env.PUBLIC_API_PROXY_BACKEND_URL,
		typeof process !== 'undefined' ? process.env?.API_BACKEND_URL : undefined,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_PROXY_BACKEND_URL : undefined
	];

	for (const candidate of candidates) {
		const url = getValidProxyUrl(candidate);
		if (url) {
			return url;
		}
	}

	return undefined;
}

export function getConfiguredApiBackendUrl(
	platformEnv?: Record<string, unknown>
): string | undefined {
	const explicitProxyBackendUrl = getExplicitProxyBackendUrl(platformEnv);
	if (explicitProxyBackendUrl) {
		return explicitProxyBackendUrl;
	}

	const candidates = [
		platformEnv?.PUBLIC_API_BASE_URL,
		PUBLIC_API_BASE_URL,
		import.meta.env.PUBLIC_API_BASE_URL,
		platformEnv?.PUBLIC_AUTHRIM_ISSUER,
		PUBLIC_AUTHRIM_ISSUER,
		import.meta.env.PUBLIC_AUTHRIM_ISSUER,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_BASE_URL : undefined,
		typeof process !== 'undefined' ? process.env?.PUBLIC_AUTHRIM_ISSUER : undefined
	];

	for (const candidate of candidates) {
		const url = getValidProxyUrl(candidate);
		if (url) {
			return url;
		}
	}

	return undefined;
}

function getConfiguredForwardedHost(platformEnv?: Record<string, unknown>): string | undefined {
	const candidates = [
		platformEnv?.PUBLIC_AUTHRIM_ISSUER,
		PUBLIC_AUTHRIM_ISSUER,
		import.meta.env.PUBLIC_AUTHRIM_ISSUER,
		platformEnv?.PUBLIC_API_BASE_URL,
		PUBLIC_API_BASE_URL,
		import.meta.env.PUBLIC_API_BASE_URL,
		platformEnv?.PUBLIC_API_PROXY_BACKEND_URL,
		PUBLIC_API_PROXY_BACKEND_URL,
		import.meta.env.PUBLIC_API_PROXY_BACKEND_URL,
		platformEnv?.API_BACKEND_URL,
		typeof process !== 'undefined' ? process.env?.PUBLIC_AUTHRIM_ISSUER : undefined,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_BASE_URL : undefined,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_PROXY_BACKEND_URL : undefined,
		typeof process !== 'undefined' ? process.env?.API_BACKEND_URL : undefined
	];

	for (const candidate of candidates) {
		const url = getValidProxyUrl(candidate);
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

function shouldUseRequestHostAsForwardedHost(platformEnv?: Record<string, unknown>): boolean {
	const candidates = [
		platformEnv?.PUBLIC_API_BASE_URL,
		PUBLIC_API_BASE_URL,
		import.meta.env.PUBLIC_API_BASE_URL,
		typeof process !== 'undefined' ? process.env?.PUBLIC_API_BASE_URL : undefined
	];

	for (const candidate of candidates) {
		if (getValidProxyUrl(candidate)) {
			return false;
		}
	}

	return true;
}

function getOriginalRequestHost(event: RequestEvent): string | undefined {
	const originalHost = event.request.headers.get('x-authrim-original-host')?.trim();
	if (!originalHost) {
		return undefined;
	}

	try {
		return new URL(`https://${originalHost}`).host;
	} catch {
		return undefined;
	}
}

function getRememberedTenantRequestHost(event: RequestEvent): string | undefined {
	if (event.url.pathname === '/api/auth/discovery') {
		return undefined;
	}

	return getRememberedTenantHost(event.cookies.get(REMEMBERED_TENANT_COOKIE));
}

function getUrlTenantRequestHost(event: RequestEvent): string | undefined {
	return normalizeTenantHost(event.url.searchParams.get('tenant_host'));
}

function getLoginTenantRequestHost(event: RequestEvent): string | undefined {
	if (event.url.pathname === '/api/auth/discovery') {
		return undefined;
	}

	return getLoginTenantHost(event.cookies.get(LOGIN_TENANT_HOST_COOKIE));
}

function getApiBackendUrl(platformEnv?: Record<string, unknown>): string {
	return getConfiguredApiBackendUrl(platformEnv) ?? 'http://localhost:8786';
}

function isDevelopmentRuntime(): boolean {
	if (import.meta.env.DEV) {
		return true;
	}

	if (typeof process !== 'undefined' && process.env?.NODE_ENV) {
		return process.env.NODE_ENV !== 'production';
	}

	return false;
}

function isProxyEnabled(platformEnv?: Record<string, unknown>): boolean {
	return getExplicitProxyBackendUrl(platformEnv) !== undefined || isDevelopmentRuntime();
}

function buildConnectSrc(platformEnv?: Record<string, unknown>): string {
	// When proxy is enabled, browser only requests to same-origin /api/* — 'self' is sufficient
	if (isProxyEnabled(platformEnv)) {
		return "connect-src 'self'";
	}
	// When proxy is disabled, add the API origin only if PUBLIC_API_BASE_URL is set to a full URL
	const apiBaseUrl =
		(platformEnv?.PUBLIC_API_BASE_URL as string | undefined)?.trim() ||
		PUBLIC_API_BASE_URL?.trim() ||
		import.meta.env.PUBLIC_API_BASE_URL?.trim();

	if (apiBaseUrl) {
		try {
			return `connect-src 'self' ${new URL(apiBaseUrl).origin}`;
		} catch {
			// Invalid URL, fall back to self only
		}
	}
	return "connect-src 'self'";
}

export function buildContentSecurityPolicy(
	platformEnv: Record<string, unknown> | undefined,
	humanVerificationProvider: ContentSecurityPolicyHumanVerificationProvider | null
): string {
	const turnstileOrigin = 'https://challenges.cloudflare.com';
	const cloudflareInsightsOrigin = 'https://static.cloudflareinsights.com';
	const hcaptchaOrigins = ['https://hcaptcha.com', 'https://*.hcaptcha.com'];
	const recaptchaOrigins = ['https://www.google.com', 'https://www.gstatic.com'];
	const scriptOrigins = [cloudflareInsightsOrigin];
	const frameOrigins = [];
	const connectOrigins = [];
	const styleOrigins = [];
	if (humanVerificationProvider === 'turnstile' || humanVerificationProvider === 'all') {
		scriptOrigins.push(turnstileOrigin, cloudflareInsightsOrigin);
		frameOrigins.push(turnstileOrigin);
	}
	if (humanVerificationProvider === 'hcaptcha' || humanVerificationProvider === 'all') {
		scriptOrigins.push(...hcaptchaOrigins);
		frameOrigins.push(...hcaptchaOrigins);
		connectOrigins.push(...hcaptchaOrigins);
		styleOrigins.push(...hcaptchaOrigins);
	}
	if (humanVerificationProvider === 'recaptcha' || humanVerificationProvider === 'all') {
		scriptOrigins.push(...recaptchaOrigins);
		frameOrigins.push(...recaptchaOrigins);
		connectOrigins.push(...recaptchaOrigins);
	}
	const uniqueScriptOrigins = [...new Set(scriptOrigins)];
	const uniqueFrameOrigins = [...new Set(frameOrigins)];
	const uniqueConnectOrigins = [...new Set(connectOrigins)];
	const uniqueStyleOrigins = [...new Set(styleOrigins)];
	const scriptSrc = `script-src 'self' 'unsafe-inline'${uniqueScriptOrigins.length ? ` ${uniqueScriptOrigins.join(' ')}` : ''}`;
	// 'self': the statement text framed on the consent step (`/statements/<slug>/embed`).
	const frameSrc = [
		`frame-src 'self'${uniqueFrameOrigins.length ? ` ${uniqueFrameOrigins.join(' ')}` : ''}`
	];
	const styleSrc = `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com${uniqueStyleOrigins.length ? ` ${uniqueStyleOrigins.join(' ')}` : ''}`;
	const connectSrc = `${buildConnectSrc(platformEnv)}${uniqueConnectOrigins.length ? ` ${uniqueConnectOrigins.join(' ')}` : ''}`;

	return [
		"default-src 'self'",
		scriptSrc,
		styleSrc,
		"font-src 'self' https://fonts.gstatic.com data:",
		connectSrc,
		"img-src 'self' data: https:",
		...frameSrc,
		"frame-ancestors 'none'"
	].join('; ');
}

/**
 * The text of a statement for the frame on the consent step (`/statements/<slug>/embed`): the only
 * page this origin may frame, and only this origin.
 */
export function isStatementEmbedPath(pathname: string): boolean {
	return /^\/statements\/[^/]+\/embed\/?$/u.test(pathname);
}

function getCacheKeyOrigin(apiBackendUrl: string): string {
	try {
		return new URL(apiBackendUrl).origin;
	} catch {
		return apiBackendUrl;
	}
}

export function buildAuthenticationMethodsCacheKey(
	apiBackendUrl: string,
	forwardedHost: string
): string {
	return `${getCacheKeyOrigin(apiBackendUrl)}|${forwardedHost.toLowerCase()}`;
}

async function fetchAuthenticationMethodsForRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined,
	apiBackendUrl: string,
	forwardedHost: string,
	clientId?: string | null
): Promise<AuthenticationMethodsResponse | null> {
	try {
		const upstreamUrl = new URL(
			'/api/auth/authentication-methods',
			upstreamBaseUrl(platformEnv, apiBackendUrl, forwardedHost)
		);
		if (clientId) {
			upstreamUrl.searchParams.set('client_id', clientId);
		}
		const headers = buildProxyHeaders(event, platformEnv, forwardedHost);
		headers.set('Accept', 'application/json');

		const response = await upstreamApiFetch(event, upstreamUrl, { headers }, platformEnv);
		if (!response.ok) return null;

		return (await response.json()) as AuthenticationMethodsResponse;
	} catch {
		return null;
	}
}

/**
 * A public, read-only backend API for a page drawn on the server (the statement page): sent for
 * the tenant the request is for, chosen as the API proxy chooses it (`getForwardedHost`: the
 * tenant host of the URL or of the shared Login UI's tenant cookie, else the original host), so a
 * page on the shared Login UI reads the chosen tenant's data. No credential is sent with it.
 */
export async function fetchPublicApiForPageRequest(
	event: RequestEvent,
	path: string
): Promise<{ status: number; json: unknown } | null> {
	if (!path.startsWith('/') || path.startsWith('//')) return null;
	const platformEnv = getPlatformEnv(event);
	const apiBackendUrl = getApiBackendUrl(platformEnv);
	const forwardedHost = getForwardedHost(event, platformEnv);
	try {
		const url = new URL(path, upstreamBaseUrl(platformEnv, apiBackendUrl, forwardedHost));
		const headers = buildProxyHeaders(event, platformEnv, forwardedHost);
		for (const name of ['cookie', 'authorization', 'dpop']) headers.delete(name);
		headers.set('Accept', 'application/json');
		const response = await upstreamApiFetch(event, url, { headers }, platformEnv);
		return { status: response.status, json: await response.json().catch(() => null) };
	} catch {
		return null;
	}
}

export async function fetchAuthenticationMethodsForPageRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined,
	clientId?: string | null
): Promise<AuthenticationMethodsResponse | null> {
	const apiBackendUrl = getApiBackendUrl(platformEnv);
	const forwardedHost = getForwardedHost(event, platformEnv);
	return fetchAuthenticationMethodsForRequest(
		event,
		platformEnv,
		apiBackendUrl,
		forwardedHost,
		clientId
	);
}

/**
 * Fetch account bootstrap data directly from the configured API binding.
 *
 * Server-side `event.fetch('/api/...')` normally re-enters the Login UI proxy. On the
 * Cloudflare UI Worker that nested request can finish without the original platform
 * binding, leaving the first account document without its published composition. The
 * browser then has to discover the composition after hydration, which causes the whole
 * widget grid to appear at once. This path mirrors the proxy request directly so the
 * initial HTML already knows exactly which configured widgets may render.
 */
export function createAccountPageBootstrapFetch(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): ServerFetch {
	const apiBackendUrl = getApiBackendUrl(platformEnv);
	const forwardedHost = getForwardedHost(event, platformEnv);
	const upstreamBase = upstreamBaseUrl(platformEnv, apiBackendUrl, forwardedHost);

	return async (input, init) => {
		const sourceUrl =
			input instanceof Request
				? new URL(input.url)
				: new URL(typeof input === 'string' ? input : input.toString(), event.url);
		if (sourceUrl.origin !== event.url.origin || !sourceUrl.pathname.startsWith('/api/account/')) {
			throw new TypeError('Account bootstrap requests must use a same-origin account API path');
		}

		const upstreamUrl = new URL(sourceUrl.pathname + sourceUrl.search, upstreamBase);
		const headers = buildProxyHeaders(event, platformEnv, forwardedHost);
		new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
		const requestInit: RequestInit = {
			method: 'GET',
			headers,
			redirect: 'manual'
		};

		return upstreamApiFetch(event, upstreamUrl, requestInit, platformEnv);
	};
}

export async function fetchAccountPageInitialDataForPageRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): Promise<AccountPageInitialData> {
	return loadAccountPageInitialData(createAccountPageBootstrapFetch(event, platformEnv));
}

export async function fetchLoginChallengeThemeTargetForPageRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): Promise<App.Locals['loginChallengeThemeTarget'] | null> {
	const challengeId = event.url.searchParams.get('challenge_id')?.trim();
	if (!challengeId || challengeId.length > 512) return null;

	try {
		const apiBackendUrl = getApiBackendUrl(platformEnv);
		const forwardedHost = getForwardedHost(event, platformEnv);
		const upstreamUrl = new URL(
			'/auth/login-challenge',
			upstreamBaseUrl(platformEnv, apiBackendUrl, forwardedHost)
		);
		upstreamUrl.searchParams.set('challenge_id', challengeId);
		const headers = buildProxyHeaders(event, platformEnv, forwardedHost);
		headers.set('Accept', 'application/json');
		const response = await upstreamApiFetch(event, upstreamUrl, { headers }, platformEnv);
		if (!response.ok) {
			return { challengeId, valid: false, clientId: null };
		}

		const data = (await response.json()) as {
			protocol?: unknown;
			client?: { client_id?: unknown };
		};

		// The challenge of a SAML request is valid and names no client: the default methods apply.
		if (data.protocol === 'saml' && data.client === undefined) {
			return { challengeId, valid: true, clientId: null };
		}
		const clientId = typeof data.client?.client_id === 'string' ? data.client.client_id.trim() : '';
		if (!CLIENT_ID_PATTERN.test(clientId)) {
			return { challengeId, valid: false, clientId: null };
		}
		return { challengeId, valid: true, clientId };
	} catch {
		return { challengeId, valid: false, clientId: null };
	}
}

export async function getCachedAuthenticationMethodsForRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): Promise<AuthenticationMethodsResponse | null> {
	const apiBackendUrl = getApiBackendUrl(platformEnv);
	const forwardedHost = getForwardedHost(event, platformEnv);
	const cacheKey = buildAuthenticationMethodsCacheKey(apiBackendUrl, forwardedHost);

	return getCachedAuthenticationMethods(cacheKey, () =>
		fetchAuthenticationMethodsForRequest(event, platformEnv, apiBackendUrl, forwardedHost)
	);
}

/**
 * Cache-only read of the request's authentication methods answer: never fetches, so a miss is
 * null. For the plain sign-in entry, which skips the bootstrap for speed.
 */
export function peekCachedAuthenticationMethodsForRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): AuthenticationMethodsResponse | null {
	return peekCachedAuthenticationMethods(
		buildAuthenticationMethodsCacheKey(
			getApiBackendUrl(platformEnv),
			getForwardedHost(event, platformEnv)
		)
	);
}

export async function resolveHumanVerificationProviderForRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): Promise<HumanVerificationProvider | null> {
	const data = await getCachedAuthenticationMethodsForRequest(event, platformEnv);
	return resolveHumanVerificationProviderFromAuthenticationMethods(data);
}

function isAuthShellPath(pathname: string): boolean {
	return (
		pathname === '/login' ||
		pathname === '/signup' ||
		pathname === '/reauth' ||
		pathname === '/verify-email-code'
	);
}

export function shouldPrefetchLoginUITheme(pathname: string): boolean {
	return (
		isAuthShellPath(pathname) ||
		pathname === '/callback' ||
		pathname === '/consent' ||
		pathname === '/device' ||
		pathname === '/device/authorize' ||
		pathname === '/ciba' ||
		pathname === '/invite' ||
		pathname === '/error' ||
		pathname === '/logged-out' ||
		pathname === '/logout-complete' ||
		pathname === '/account' ||
		pathname.startsWith('/account/')
	);
}

export function shouldBootstrapLoginUITheme(pathname: string): boolean {
	return shouldPrefetchLoginUITheme(pathname);
}

export function shouldResolveLoginChallengeThemeTarget(pathname: string): boolean {
	return pathname === '/login' || pathname === '/signup';
}

function hasEmailVerificationOriginTrialConfig(
	platformEnv: Record<string, unknown> | undefined
): boolean {
	const values = [
		getServerEnvironmentValue(platformEnv, 'EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS'),
		getServerEnvironmentValue(platformEnv, 'EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN')
	];
	return values.some((value) => typeof value === 'string' && value.trim().length > 0);
}

export function shouldBootstrapLoginUIThemeForRequest(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): boolean {
	if (!shouldBootstrapLoginUITheme(event.url.pathname)) {
		return false;
	}

	if (
		event.url.pathname === '/login' &&
		shouldUseFastPlainLoginShell(event) &&
		!hasEmailVerificationOriginTrialConfig(platformEnv)
	) {
		return false;
	}

	return true;
}

export function resolveInitialLoginUIAppearance(
	authenticationMethods: AuthenticationMethodsResponse | null | undefined,
	themeHint?: { theme?: string | null }
): {
	background: string;
	colorScheme: 'light' | 'dark' | 'light dark';
	/** Set when the mode is not known yet (`auto`, no hint): the dark first-frame colour for the script. */
	darkBackground?: string;
} {
	const ui = authenticationMethods?.ui;
	// The tenant's background of each mode: its light one, or the one set for dark mode (none set:
	// the palette's own, not the light one).
	const lightBackground = sanitizeColor(ui?.pageTemplate?.backgroundColor);
	const darkColors = ui?.pageTemplate?.darkColors;
	const darkBackground = sanitizeColor(darkColors?.background);
	const configured = (mode: 'light' | 'dark') =>
		mode === 'dark' ? darkBackground : lightBackground;
	// The page background of the theme template in the mode the page opens in.
	// The palette names the colours; `themeTemplate` is its pre-palette name, kept for old servers.
	const template = readPalette(ui?.pageTemplate?.palette) ?? ui?.themeTemplate;
	const theme = ui?.theme?.trim().toLowerCase();
	if (theme === 'dark') {
		return {
			background: resolveLoginUIThemeBackground('dark', template, configured('dark')),
			colorScheme: 'dark'
		};
	}
	if (theme === 'auto') {
		// A tenant that names no mode opens in the mode the visitor's last page resolved to (`auto`
		// cannot be fixed, so the hint is always the visitor's to give). With no hint the page
		// opens light and takes the system's colour scheme.
		const hinted = normalizeLoginUIThemeMode(themeHint?.theme);
		return hinted
			? {
					background: resolveLoginUIThemeBackground(hinted, template, configured(hinted)),
					colorScheme: hinted
				}
			: {
					background: resolveLoginUIThemeBackground('light', template, configured('light')),
					colorScheme: 'light dark',
					darkBackground: resolveLoginUIThemeBackground('dark', template, configured('dark'))
				};
	}
	if (theme === 'light') {
		return {
			background: resolveLoginUIThemeBackground('light', template, configured('light')),
			colorScheme: 'light'
		};
	}

	const hintedTheme = normalizeLoginUIThemeMode(themeHint?.theme);
	if (hintedTheme) {
		return {
			background: resolveLoginUIThemeBackground(hintedTheme, template),
			colorScheme: hintedTheme
		};
	}

	return {
		background: resolveLoginUIThemeBackground('light', template, configured('light')),
		colorScheme: 'light'
	};
}

function getInitialLoginUIThemeHint(event: RequestEvent): { theme?: string | null } {
	return { theme: event.cookies.get(LOGIN_UI_THEME_HINT_COOKIE) };
}

function setInitialLoginUIThemeHint(
	event: RequestEvent,
	authenticationMethods: AuthenticationMethodsResponse | null | undefined
): void {
	const theme = normalizeLoginUIThemeMode(authenticationMethods?.ui?.theme);
	if (!theme) return;

	event.cookies.set(LOGIN_UI_THEME_HINT_COOKIE, theme, {
		path: '/',
		maxAge: LOGIN_UI_THEME_HINT_MAX_AGE_SECONDS,
		httpOnly: false,
		sameSite: 'lax',
		secure: event.url.protocol === 'https:'
	});
}

function parseHumanVerificationProviderForCsp(
	value: unknown
): ContentSecurityPolicyHumanVerificationProvider | null | undefined {
	const normalized = String(value || '')
		.trim()
		.toLowerCase();
	if (!normalized) return undefined;
	if (normalized === 'none' || normalized === 'disabled' || normalized === 'false') return null;
	if (
		normalized === 'turnstile' ||
		normalized === 'hcaptcha' ||
		normalized === 'recaptcha' ||
		normalized === 'all'
	) {
		return normalized;
	}
	return undefined;
}

function resolveHumanVerificationProviderForCsp(
	pathname: string,
	platformEnv: Record<string, unknown> | undefined
): ContentSecurityPolicyHumanVerificationProvider | null {
	const configured = [
		platformEnv?.LOGIN_UI_CSP_HUMAN_VERIFICATION_PROVIDER,
		platformEnv?.PUBLIC_HUMAN_VERIFICATION_PROVIDER,
		PUBLIC_HUMAN_VERIFICATION_PROVIDER,
		import.meta.env.PUBLIC_HUMAN_VERIFICATION_PROVIDER
	];
	for (const value of configured) {
		const parsed = parseHumanVerificationProviderForCsp(value);
		if (parsed !== undefined) {
			return parsed;
		}
	}

	return isAuthShellPath(pathname) ? 'all' : null;
}

export function shouldProxyPath(pathname: string): boolean {
	return (
		(pathname.startsWith('/api/') && pathname !== '/api/set-language') ||
		pathname.startsWith('/auth/') ||
		pathname.startsWith('/handoff/') ||
		pathname.startsWith('/saml/') ||
		pathname === '/authorize' ||
		pathname === '/logout'
	);
}

/** The server-only variables declared in src/env.ts, by name. */
const SERVER_ENV_VARIABLES: Readonly<Record<string, string | undefined>> = {
	EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS,
	EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN
};

function getServerEnvironmentValue(
	platformEnv: Record<string, unknown> | undefined,
	name: string
): unknown {
	if (platformEnv && Object.prototype.hasOwnProperty.call(platformEnv, name)) {
		return platformEnv[name];
	}
	const privateValue = SERVER_ENV_VARIABLES[name];
	if (privateValue !== undefined) {
		return privateValue;
	}

	return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

function normalizeEmailVerificationOriginTrialToken(value: unknown): string | null {
	if (typeof value !== 'string' || /[\r\n]/u.test(value)) {
		return null;
	}

	const token = value.trim();

	if (
		token.length < EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN_MIN_LENGTH ||
		token.length > EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN_MAX_LENGTH ||
		!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(token)
	) {
		return null;
	}

	return token;
}

function getEmailVerificationOriginTrialRequestOrigin(event: RequestEvent): string {
	const originalHost = getOriginalRequestHost(event);
	if (!originalHost) {
		return event.url.origin;
	}

	const protocol = event.url.protocol === 'http:' ? 'http:' : 'https:';
	return `${protocol}//${originalHost}`;
}

function resolveEmailVerificationOriginTrialToken(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined
): string | null {
	const rawTokenMap = getServerEnvironmentValue(
		platformEnv,
		'EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS'
	);
	const tokenMapIsConfigured =
		rawTokenMap !== undefined &&
		rawTokenMap !== null &&
		!(typeof rawTokenMap === 'string' && !rawTokenMap.trim());
	if (tokenMapIsConfigured) {
		if (typeof rawTokenMap !== 'string') {
			return null;
		}

		try {
			const parsed = JSON.parse(rawTokenMap) as unknown;
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return null;
			}

			const tokenMap = parsed as Record<string, unknown>;
			const origin = getEmailVerificationOriginTrialRequestOrigin(event);
			const rawToken = Object.prototype.hasOwnProperty.call(tokenMap, origin)
				? tokenMap[origin]
				: undefined;
			return normalizeEmailVerificationOriginTrialToken(rawToken);
		} catch {
			return null;
		}
	}

	return normalizeEmailVerificationOriginTrialToken(
		getServerEnvironmentValue(platformEnv, 'EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN')
	);
}

function isEmailCodeEnabledForOriginTrial(
	pathname: string,
	authenticationMethods: AuthenticationMethodsResponse | null | undefined
): boolean {
	const emailCode = authenticationMethods?.methods?.emailCode;
	if (!emailCode) {
		return false;
	}

	if (pathname === '/login') {
		return (emailCode.loginEnabled ?? emailCode.enabled) === true;
	}
	if (pathname === '/signup') {
		return (emailCode.signupEnabled ?? emailCode.enabled) === true;
	}

	return false;
}

function isHtmlDocumentResponse(response: Response): boolean {
	return (
		response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'text/html'
	);
}

function getProxyRequestUrl(event: RequestEvent): URL {
	return event.url ?? new URL(event.request.url);
}

function buildForwardedOrigin(requestUrl: URL, forwardedHost: string): string | undefined {
	try {
		const protocol = requestUrl.protocol === 'http:' ? 'http:' : 'https:';
		return new URL(`${protocol}//${forwardedHost}`).origin;
	} catch {
		return undefined;
	}
}

function isRequestSameOriginHeaderValue(value: string, requestUrl: URL): boolean {
	try {
		return new URL(value).origin === requestUrl.origin;
	} catch {
		return false;
	}
}

function rewriteUrlOrigin(value: string, origin: string): string | undefined {
	try {
		const parsed = new URL(value);
		const replacement = new URL(origin);
		parsed.protocol = replacement.protocol;
		parsed.host = replacement.host;
		return parsed.toString();
	} catch {
		return undefined;
	}
}

function setProxyBrowserOriginHeaders(
	headers: Headers,
	event: RequestEvent,
	forwardedHost: string
): void {
	const requestUrl = getProxyRequestUrl(event);
	const forwardedOrigin = buildForwardedOrigin(requestUrl, forwardedHost);
	const origin = event.request.headers.get('origin');
	if (origin) {
		if (forwardedOrigin && isRequestSameOriginHeaderValue(origin, requestUrl)) {
			headers.set('X-Authrim-Browser-Origin', new URL(origin).origin);
			headers.set('Origin', forwardedOrigin);
		} else {
			headers.set('Origin', origin);
		}
	}

	const referer = event.request.headers.get('referer');
	if (referer) {
		if (forwardedOrigin && isRequestSameOriginHeaderValue(referer, requestUrl)) {
			headers.set('X-Authrim-Browser-Origin', new URL(referer).origin);
			headers.set('Referer', rewriteUrlOrigin(referer, forwardedOrigin) ?? referer);
		} else {
			headers.set('Referer', referer);
		}
	}
}

export function buildProxyHeaders(
	event: RequestEvent,
	platformEnv: Record<string, unknown> | undefined,
	forwardedHost: string
): Headers {
	const allowedHeaders = [
		'accept',
		'accept-language',
		'content-type',
		'authorization',
		'dpop',
		'cookie',
		'user-agent',
		'x-request-id',
		'x-correlation-id',
		'x-session-id',
		'x-diagnostic-session-id',
		// The screen an email-code send's human verification token came from.
		'x-authrim-human-verification-action',
		// The Flow interaction a passkey or TOTP sign-in start belongs to (the server checks it).
		'x-authrim-interaction-id'
	];

	const headers = new Headers();
	for (const headerName of allowedHeaders) {
		const value = event.request.headers.get(headerName);
		if (value) {
			headers.set(headerName, value);
		}
	}
	setProxyBrowserOriginHeaders(headers, event, forwardedHost);

	const clientIP = visitorAddress(event);
	if (clientIP) {
		headers.set('X-Forwarded-For', clientIP);
	}
	headers.set('X-Authrim-Original-Host', forwardedHost);
	headers.set('X-Authrim-Forwarded-Host', forwardedHost);
	headers.set('X-Authrim-Ui-Proxy', 'login-ui');
	headers.set('X-Forwarded-Host', forwardedHost);
	headers.set('X-Forwarded-Proto', 'https');
	headers.set('Host', forwardedHost);

	return headers;
}

export function getForwardedHost(
	event: RequestEvent,
	platformEnv?: Record<string, unknown>
): string {
	const urlTenantHost = getUrlTenantRequestHost(event);
	if (urlTenantHost) {
		return urlTenantHost;
	}

	const originalHost = getOriginalRequestHost(event);
	// A tenant page proxied through Router already has an explicit target host.
	// A cookie from the shared Login UI must not switch it to another tenant.
	if (
		originalHost &&
		originalHost !== event.url.host &&
		event.request.headers.get('x-authrim-shared-login-host') !== 'true'
	) {
		return originalHost;
	}

	const loginTenantHost = getLoginTenantRequestHost(event);
	if (loginTenantHost) {
		return loginTenantHost;
	}

	if (originalHost) {
		return originalHost;
	}

	const rememberedTenantHost = getRememberedTenantRequestHost(event);
	if (rememberedTenantHost) {
		return rememberedTenantHost;
	}

	if (event.url.pathname === '/api/auth/discovery') {
		return event.url.host;
	}

	if (isNodeTarget() && behindEdgeEntry()) {
		return event.url.host;
	}

	if (shouldUseRequestHostAsForwardedHost(platformEnv)) {
		return event.url.host;
	}

	return getConfiguredForwardedHost(platformEnv) ?? event.url.host;
}

export async function readBoundedProxyBody(
	request: Request,
	maxBytes = MAX_PROXY_BODY_BYTES
): Promise<ArrayBuffer | undefined | '__TOO_LARGE__'> {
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

export function buildProxyResponse(response: Response): Response {
	const responseHeaders = new Headers();
	const setCookieHeaders =
		(response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
	response.headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (
			lower === 'content-length' ||
			lower === 'transfer-encoding' ||
			lower === 'content-encoding' ||
			lower === 'set-cookie'
		) {
			return;
		}
		responseHeaders.set(key, value);
	});
	for (const setCookie of setCookieHeaders) {
		responseHeaders.append('Set-Cookie', setCookie);
	}
	if (setCookieHeaders.length === 0) {
		const setCookie = response.headers.get('set-cookie');
		if (setCookie) {
			responseHeaders.append('Set-Cookie', setCookie);
		}
	}

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: responseHeaders
	});
}

export const apiProxyHandle: Handle = async ({ event, resolve }) => {
	const pathname = event.url.pathname;
	if (!shouldProxyPath(pathname)) {
		return resolve(event);
	}

	const platformEnv = getPlatformEnv(event);
	const apiBackendUrl = getApiBackendUrl(platformEnv);
	const forwardedHost = getForwardedHost(event, platformEnv);

	const body = await readBoundedProxyBody(event.request);
	if (body === '__TOO_LARGE__') {
		return new Response('Request body too large', { status: 413 });
	}

	const upstreamUrl = new URL(
		event.url.pathname + event.url.search,
		upstreamBaseUrl(platformEnv, apiBackendUrl, forwardedHost)
	);
	const proxyHeaders = buildProxyHeaders(event, platformEnv, forwardedHost);

	const requestInit: RequestInit = {
		method: event.request.method,
		headers: proxyHeaders,
		redirect: 'manual',
		signal: event.request.signal
	};

	if (body !== undefined) {
		requestInit.body = body;
	}

	const response = await upstreamApiFetch(event, upstreamUrl, requestInit, platformEnv);

	return buildProxyResponse(response);
};

const loginTenantHostCookieHandle: Handle = async ({ event, resolve }) => {
	const tenantHost = getUrlTenantRequestHost(event);
	if (tenantHost) {
		event.cookies.set(LOGIN_TENANT_HOST_COOKIE, tenantHost, {
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax',
			maxAge: 600
		});
	}

	return resolve(event);
};

const accountCanonicalHostHandle: Handle = async ({ event, resolve }) => {
	const platformEnv = getPlatformEnv(event);
	const redirectUrl = getAccountPageCanonicalRedirectUrl(event, platformEnv);
	if (redirectUrl) {
		return new Response(null, {
			status: 302,
			headers: {
				Location: redirectUrl
			}
		});
	}

	return resolve(event);
};

/**
 * The pages under `/enroll` carry a one-time secret in their address, so they never send the
 * address on as a referrer (not even the origin).
 */
export function isEnrolmentPath(pathname: string): boolean {
	return pathname === '/enroll' || pathname.startsWith('/enroll/');
}

export const securityHeadersHandle: Handle = async ({ event, resolve }) => {
	const platformEnv = getPlatformEnv(event);
	const response = await resolve(event);
	const humanVerificationProvider = resolveHumanVerificationProviderForCsp(
		event.url.pathname,
		platformEnv
	);
	const csp = buildContentSecurityPolicy(platformEnv, humanVerificationProvider);
	const framedBySelf = isStatementEmbedPath(event.url.pathname);

	response.headers.set(
		'Content-Security-Policy',
		framedBySelf ? csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'") : csp
	);
	response.headers.set(
		'Referrer-Policy',
		isEnrolmentPath(event.url.pathname) ? 'no-referrer' : 'strict-origin-when-cross-origin'
	);
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('X-Frame-Options', framedBySelf ? 'SAMEORIGIN' : 'DENY');
	response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
	response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
	response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
	// The platform's noindex request (an environment that must stay out of search engines).
	if (
		(event.locals.authenticationMethods ?? event.locals.peekedAuthenticationMethods)
			?.environmentBanner?.noindex === true &&
		isHtmlDocumentResponse(response)
	) {
		response.headers.set('X-Robots-Tag', 'noindex, nofollow');
	}
	return response;
};

function isSafeMethod(method: string): boolean {
	return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function sameOrigin(a: URL, b: URL): boolean {
	return a.protocol === b.protocol && a.host === b.host;
}

const csrfHandle: Handle = async ({ event, resolve }) => {
	if (isSafeMethod(event.request.method)) {
		return resolve(event);
	}

	if (event.url.pathname.startsWith('/api/')) {
		return resolve(event);
	}

	const origin = event.request.headers.get('origin');
	if (origin) {
		try {
			if (!sameOrigin(new URL(origin), event.url)) {
				return new Response('Forbidden', { status: 403 });
			}
		} catch {
			return new Response('Forbidden', { status: 403 });
		}
	} else {
		const referer = event.request.headers.get('referer');
		if (referer) {
			try {
				if (!sameOrigin(new URL(referer), event.url)) {
					return new Response('Forbidden', { status: 403 });
				}
			} catch {
				return new Response('Forbidden', { status: 403 });
			}
		}
	}

	return resolve(event);
};

export function resolveAuthenticationMethodsClientId(
	url: URL,
	challengeTarget: { valid: boolean; clientId: string | null } | null | undefined,
	directClientId: string
): string | null {
	if (challengeTarget) return challengeTarget.valid ? challengeTarget.clientId : null;
	return url.pathname === '/login' &&
		!url.searchParams.has('challenge_id') &&
		!url.searchParams.has('saml_request_id')
		? directClientId
		: null;
}

export const loginUIThemeBootstrapHandle: Handle = async ({ event, resolve }) => {
	const platformEnv = getPlatformEnv(event);
	if (shouldBootstrapLoginUIThemeForRequest(event, platformEnv)) {
		const challengeTarget = shouldResolveLoginChallengeThemeTarget(event.url.pathname)
			? await fetchLoginChallengeThemeTargetForPageRequest(event, platformEnv)
			: null;
		if (challengeTarget) {
			event.locals.loginChallengeThemeTarget = challengeTarget;
		}
		const accountPageInitialPromise =
			event.url.pathname === '/account' || event.url.pathname.startsWith('/account/')
				? fetchAccountPageInitialDataForPageRequest(event, platformEnv)
				: Promise.resolve(undefined);
		const [authenticationMethods, accountPageInitial] = await Promise.all([
			fetchAuthenticationMethodsForPageRequest(
				event,
				platformEnv,
				resolveAuthenticationMethodsClientId(event.url, challengeTarget, getAuthConfig().clientId)
			),
			accountPageInitialPromise
		]);
		event.locals.authenticationMethods = authenticationMethods;
		if (accountPageInitial) {
			event.locals.accountPageInitial = accountPageInitial;
		}
	} else if (shouldBootstrapLoginUITheme(event.url.pathname)) {
		// The plain sign-in entry skips the bootstrap: only a cached answer can tell the banner
		// (a miss shows none on the server; the page asks for itself after load).
		event.locals.peekedAuthenticationMethods = peekCachedAuthenticationMethodsForRequest(
			event,
			platformEnv
		);
	}

	return resolve(event);
};

export const emailVerificationOriginTrialHandle: Handle = async ({ event, resolve }) => {
	const method = event.request.method.toUpperCase();
	const eligibleRequest =
		(method === 'GET' || method === 'HEAD') &&
		isEmailCodeEnabledForOriginTrial(event.url.pathname, event.locals.authenticationMethods);
	const token = eligibleRequest
		? resolveEmailVerificationOriginTrialToken(event, getPlatformEnv(event))
		: null;

	event.locals.emailVerificationProtocolEnabled = token !== null;
	const response = await resolve(event);
	if (token && isHtmlDocumentResponse(response)) {
		response.headers.append('Origin-Trial', token);
	}

	return response;
};

export const localeHandle: Handle = async ({ event, resolve }) => {
	const languageConfig = getLoginUILanguageConfig(event.locals.authenticationMethods?.ui);
	const resolveWithLocale = (locale: LoginUILocale) => {
		event.locals.locale = locale;
		const initialAppearance = resolveInitialLoginUIAppearance(
			event.locals.authenticationMethods,
			getInitialLoginUIThemeHint(event)
		);
		setInitialLoginUIThemeHint(event, event.locals.authenticationMethods);
		if (isLiteRoute(event)) {
			return resolve(event, {
				transformPageChunk: ({ html }) =>
					liteTransformPageChunk(html, {
						language: toDocumentLanguage(locale),
						direction: toDocumentDirection(locale)
					})
			});
		}
		return resolve(event, {
			transformPageChunk: ({ html }) =>
				html
					.replace('__AUTHRIM_DOCUMENT_LANGUAGE__', toDocumentLanguage(locale))
					.replace('__AUTHRIM_DOCUMENT_DIRECTION__', toDocumentDirection(locale))
					.replaceAll('__AUTHRIM_INITIAL_BACKGROUND__', initialAppearance.background)
					.replaceAll('__AUTHRIM_INITIAL_COLOR_SCHEME__', initialAppearance.colorScheme)
					.replace(
						'__AUTHRIM_THEME_FIRST_PAINT__',
						initialAppearance.darkBackground !== undefined
							? buildFirstPaintThemeScript(initialAppearance.darkBackground)
							: ''
					)
		});
	};

	const requestedLocale = resolveEnabledLoginUILocale(
		event.url.searchParams.get('lang'),
		languageConfig
	);
	if (requestedLocale) {
		return resolveWithLocale(requestedLocale);
	}

	const cookieLocale = resolveEnabledLoginUILocale(
		event.cookies.get('preferredLanguage'),
		languageConfig
	);
	if (cookieLocale) {
		return resolveWithLocale(cookieLocale);
	}

	const oidcLocale = resolveEnabledLoginUILocalePreferenceList(
		event.url.searchParams.get('ui_locales'),
		languageConfig
	);
	if (oidcLocale) {
		return resolveWithLocale(oidcLocale);
	}

	const acceptLanguage = event.request.headers.get('accept-language') || '';
	const candidates = acceptLanguage
		.split(',')
		.map((part, index) => {
			const [language, ...parameters] = part.split(';');
			const qualityParameter = parameters.find((parameter) =>
				parameter.trim().toLowerCase().startsWith('q=')
			);
			const parsedQuality = qualityParameter
				? Number.parseFloat(qualityParameter.trim().slice(2))
				: 1;
			return {
				language: language?.trim().toLowerCase() ?? '',
				quality: Number.isFinite(parsedQuality) ? Math.min(1, Math.max(0, parsedQuality)) : 0,
				index
			};
		})
		.filter(
			(candidate) => candidate.language && candidate.language !== '*' && candidate.quality > 0
		)
		.sort((left, right) => right.quality - left.quality || left.index - right.index)
		.map((candidate) => candidate.language);

	for (const candidate of candidates) {
		const locale = resolveEnabledLoginUILocale(candidate, languageConfig);
		if (locale) {
			return resolveWithLocale(locale);
		}
	}

	return resolveWithLocale(languageConfig.defaultLocale);
};

/** The request's lite Login UI mode, from the tenant's authentication methods answer. */
async function readLiteModeForRequest(event: RequestEvent): Promise<LiteModeAnswer> {
	// The lite Login UI is not offered on the Node build: no backend call, nothing is rerouted.
	if (isNodeTarget()) return 'off';
	const methods = await getCachedAuthenticationMethodsForRequest(event, getPlatformEnv(event));
	const mode = methods?.ui.lite?.mode;
	return isLiteModeAnswer(mode) ? mode : 'off';
}

const liteHandleFetch = createLiteHandleFetch(readLiteModeForRequest);

/**
 * A server-side `event.fetch('/api/...')` runs the hooks again on a new request that carries none
 * of the visitor's headers, so on the Node build the entry's verified context would be missing
 * and every such call would be refused. The parent request's context is handed to a same-origin
 * sub-request only: the parent's header is the entry's (it removes a visitor's copy), and it must
 * never go to another origin. Nothing changes on the Cloudflare build.
 */
export const handleFetch: HandleFetch = async ({ event, request, fetch }) => {
	if (isNodeTarget() && behindEdgeEntry() && request.url !== LITE_MODE_PROBE_URL) {
		const context = event.request.headers.get(EDGE_CONTEXT_HEADER);
		if (context !== null && new URL(request.url).origin === event.url.origin) {
			const headers = new Headers(request.headers);
			headers.set(EDGE_CONTEXT_HEADER, context);
			request = new Request(request, { headers });
		}
	}
	return liteHandleFetch({ event, request, fetch });
};

export const handle = sequence(
	httpsRedirectHandle,
	liteGuardHandle,
	loginTenantHostCookieHandle,
	accountCanonicalHostHandle,
	apiProxyHandle,
	csrfHandle,
	loginUIThemeBootstrapHandle,
	emailVerificationOriginTrialHandle,
	localeHandle,
	securityHeadersHandle
);
