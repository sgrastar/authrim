import { fail, redirect } from '@sveltejs/kit';
import { redirectExternal } from '#lib/server/external-redirect.js';
import type { Actions, PageServerLoad } from './$types';
import {
	fetchDiscoveryConfig,
	getDiscoveryRequestHeaders,
	issueDiscoveryGrant,
	startDiscoveryEmailVerification,
	verifyDiscoveryEmail,
	type DiscoveryCandidate,
	type DiscoveryConfigResponse
} from '../../../lib/discovery-entry';
import { REMEMBERED_TENANT_COOKIE, readRememberedTenant } from '../../../lib/discovery-session';
import { normalizeLoginUILocale } from '#lib/i18n/locales.js';
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const MAX_DISCOVERY_RESPONSE_BYTES = 256 * 1024;

type DiscoveryMode = 'email' | 'tenant_code' | 'tenant_slug' | 'wayf' | 'invite_token' | 'app_hint';

type DiscoveryResponse =
	| { result: 'resolved'; candidate: DiscoveryCandidate; invited_email?: string | null }
	| { result: 'multiple'; candidates: DiscoveryCandidate[] }
	| { result: 'manual_required'; methods: string[]; allow_manual_tenant_entry: boolean }
	| { result: 'not_found'; code: string };

type DiscoveryErrorCode =
	| 'email_not_found'
	| 'tenant_code_not_found'
	| 'tenant_slug_not_found'
	| 'invitation_not_found'
	| 'app_hint_not_found'
	| 'not_found'
	| 'value_required'
	| 'manual_required'
	| 'invitation_unresolved'
	| 'resolve_failed'
	| 'invalid_or_expired_code'
	| 'rate_limited'
	| 'discovery_disabled'
	| 'discovery_unavailable';

function readDiscoveryGrantContext(formData: FormData | URLSearchParams) {
	const expectedTenantId = String(formData.get('expected_tenant_id') || '').trim();
	const returnTo = String(formData.get('return_to') || '').trim();
	const loginHint = String(formData.get('login_hint') || '').trim();

	return {
		expectedTenantId: expectedTenantId || null,
		returnTo: returnTo || null,
		loginHint: loginHint || null
	};
}

function buildSignupUrl(
	candidate: DiscoveryCandidate,
	inviteToken: string,
	invitedEmail?: string | null,
	preferredLanguage?: string | null
): string {
	const signupUrl = new URL(candidate.login_url);
	signupUrl.pathname = '/signup';
	signupUrl.searchParams.set('invite_token', inviteToken);
	signupUrl.searchParams.set('tenant', candidate.display_name);
	if (invitedEmail) {
		signupUrl.searchParams.set('email', invitedEmail);
	}
	if (preferredLanguage) signupUrl.searchParams.set('lang', preferredLanguage);
	return signupUrl.toString();
}

function withPreferredLanguage(
	targetUrl: string,
	cookies: Parameters<PageServerLoad>[0]['cookies']
): string {
	const language = normalizeLoginUILocale(cookies.get('preferredLanguage'));
	if (!language) return targetUrl;
	const target = new URL(targetUrl);
	target.searchParams.set('lang', language);
	return target.toString();
}

async function resolveDiscovery(
	fetchFn: typeof fetch,
	mode: DiscoveryMode,
	value: string,
	headers?: HeadersInit
): Promise<DiscoveryResponse> {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('Content-Type', 'application/json');

	const response = await fetchFn('/api/auth/discovery', {
		method: 'POST',
		headers: requestHeaders,
		body: JSON.stringify({ mode, value })
	});

	if (!response.ok) {
		const error: { message?: string } = await readJsonWithLimit<{ message?: string }>(
			response
		).catch(() => ({}));
		throw new Error(error.message || 'Failed to resolve tenant');
	}

	return readJsonWithLimit<DiscoveryResponse>(response);
}

async function readJsonWithLimit<T>(response: Response): Promise<T> {
	const contentLength = response.headers.get('content-length');
	if (contentLength) {
		const parsed = Number.parseInt(contentLength, 10);
		if (Number.isFinite(parsed) && parsed > MAX_DISCOVERY_RESPONSE_BYTES) {
			throw new Error('Discovery response is too large');
		}
	}

	const text = await response.text();
	if (new TextEncoder().encode(text).byteLength > MAX_DISCOVERY_RESPONSE_BYTES) {
		throw new Error('Discovery response is too large');
	}
	return JSON.parse(text) as T;
}

function setRememberedTenantCookie(
	cookies: Parameters<PageServerLoad>[0]['cookies'],
	candidate: DiscoveryCandidate
) {
	cookies.set(REMEMBERED_TENANT_COOKIE, JSON.stringify(candidate), {
		path: '/',
		httpOnly: true,
		secure: true,
		sameSite: 'lax',
		maxAge: COOKIE_MAX_AGE_SECONDS
	});
}

function clearRememberedTenantCookie(cookies: Parameters<PageServerLoad>[0]['cookies']) {
	cookies.delete(REMEMBERED_TENANT_COOKIE, {
		path: '/'
	});
}

function buildCommonDiscoverUrlWithParams(sourceUrl: URL, commonDiscoverUrl: string): string {
	const target = new URL(commonDiscoverUrl);
	for (const key of ['invite_token', 'app_hint', 'expected_tenant_id', 'return_to', 'login_hint']) {
		const value = sourceUrl.searchParams.get(key);
		if (value) {
			target.searchParams.set(key, value);
		}
	}
	return target.toString();
}

function buildPublicUrl(url: URL, request: Request): URL {
	const publicUrl = new URL(url);
	const originalHost = request.headers.get('x-authrim-original-host')?.trim();
	if (originalHost) {
		publicUrl.protocol = 'https:';
		publicUrl.host = originalHost;
	}
	return publicUrl;
}

/**
 * Whether the request is for the given page. Only the origin and path count: the query differs
 * between requests for the same page (a form posts to `/discover?/resolve`, the page may carry
 * return_to, lang, ...), and a different host or path is never the same page.
 */
function isSamePublicUrl(sourceUrl: URL, request: Request, targetUrl: string): boolean {
	const publicUrl = buildPublicUrl(sourceUrl, request);
	const target = new URL(targetUrl);
	if (publicUrl.origin === target.origin && publicUrl.pathname === target.pathname) {
		return true;
	}

	const sourceLooksLikeUiWorker =
		publicUrl.hostname.endsWith('.workers.dev') || publicUrl.hostname.endsWith('.pages.dev');
	return sourceLooksLikeUiWorker && publicUrl.pathname === target.pathname;
}

function defaultManualMode(
	config: DiscoveryConfigResponse['config']
): 'tenant_code' | 'tenant_slug' | 'wayf' {
	if (config.discovery_methods.includes('tenant_code')) {
		return 'tenant_code';
	}
	if (config.discovery_methods.includes('wayf')) {
		return 'wayf';
	}

	return 'tenant_slug';
}

async function redirectResolvedCandidate(
	event: Parameters<Actions['resolve']>[0],
	config: DiscoveryConfigResponse,
	candidate: DiscoveryCandidate,
	options?: {
		expectedTenantId?: string | null;
		returnTo?: string | null;
		loginHint?: string | null;
	}
) {
	if (config.is_common_entry_host) {
		const grant = await issueDiscoveryGrant(
			event.fetch,
			{
				tenant_id: candidate.tenant_id,
				expected_tenant_id: options?.expectedTenantId || undefined,
				return_to: options?.returnTo || undefined,
				login_hint: options?.loginHint || undefined
			},
			getDiscoveryRequestHeaders(event)
		);
		throw redirectExternal(303, withPreferredLanguage(grant.login_url, event.cookies));
	}

	throw redirectExternal(303, withPreferredLanguage(candidate.login_url, event.cookies));
}

export const load: PageServerLoad = async (event) => {
	const discoveryHeaders = getDiscoveryRequestHeaders(event);
	const config = await fetchDiscoveryConfig(event.fetch, discoveryHeaders);
	const rememberedCandidate = readRememberedTenant(event.cookies.get(REMEMBERED_TENANT_COOKIE));
	const inviteToken = event.url.searchParams.get('invite_token');

	// Each host serves one tenant: the link's host names the tenant, and the sign-up page checks
	// the token against it.
	if (inviteToken && config.invitation_tenant === 'host_tenant') {
		const query = new URLSearchParams({ invite_token: inviteToken });
		const language = normalizeLoginUILocale(event.cookies.get('preferredLanguage'));
		if (language) query.set('lang', language);
		throw redirect(303, `/signup?${query}`);
	}

	const appHint = event.url.searchParams.get('app_hint');
	const discoveryGrantContext = readDiscoveryGrantContext(event.url.searchParams);
	const commonDiscoverTarget = config.common_discover_url
		? buildCommonDiscoverUrlWithParams(event.url, config.common_discover_url)
		: null;
	const currentIsCommonDiscover = commonDiscoverTarget
		? isSamePublicUrl(event.url, event.request, commonDiscoverTarget)
		: false;
	const effectiveConfig = currentIsCommonDiscover
		? { ...config, is_common_entry_host: true }
		: config;

	// Discovery is off (tenant_only): a tenant host has nothing to discover, so it goes to its own
	// sign-in page rather than to the common entry. An invitation or app hint still resolves there.
	if (
		!effectiveConfig.single_tenant_mode &&
		!effectiveConfig.is_common_entry_host &&
		effectiveConfig.config.mode === 'tenant_only' &&
		!inviteToken &&
		!appHint
	) {
		throw redirect(303, '/login');
	}

	if (
		!effectiveConfig.single_tenant_mode &&
		!effectiveConfig.is_common_entry_host &&
		effectiveConfig.config.redirect_tenant_discover_to_common_entry &&
		commonDiscoverTarget
	) {
		throw redirectExternal(303, commonDiscoverTarget);
	}

	if (effectiveConfig.single_tenant_mode && effectiveConfig.default_candidate && !inviteToken) {
		throw redirectExternal(
			303,
			withPreferredLanguage(effectiveConfig.default_candidate.login_url, event.cookies)
		);
	}

	if (
		effectiveConfig.is_common_entry_host &&
		effectiveConfig.config.mode === 'tenant_only' &&
		discoveryGrantContext.expectedTenantId &&
		discoveryGrantContext.returnTo &&
		!inviteToken &&
		!appHint
	) {
		const grant = await issueDiscoveryGrant(
			event.fetch,
			{
				tenant_id: discoveryGrantContext.expectedTenantId,
				expected_tenant_id: discoveryGrantContext.expectedTenantId,
				return_to: discoveryGrantContext.returnTo,
				login_hint: discoveryGrantContext.loginHint || undefined
			},
			discoveryHeaders
		);
		throw redirectExternal(303, withPreferredLanguage(grant.login_url, event.cookies));
	}

	if (
		effectiveConfig.is_common_entry_host &&
		effectiveConfig.config.skip_discovery_if_only_one_tenant &&
		effectiveConfig.single_active_tenant_candidate &&
		!inviteToken &&
		!appHint
	) {
		await redirectResolvedCandidate(
			event as never,
			effectiveConfig,
			effectiveConfig.single_active_tenant_candidate,
			discoveryGrantContext
		);
	}

	if (
		effectiveConfig.config.mode === 'tenant_only' &&
		!effectiveConfig.is_common_entry_host &&
		!inviteToken &&
		!appHint
	) {
		throw redirect(303, '/login');
	}

	if (
		!effectiveConfig.single_tenant_mode &&
		!effectiveConfig.is_common_entry_host &&
		!inviteToken &&
		!appHint
	) {
		throw redirect(303, '/login');
	}

	if (inviteToken) {
		const result = await resolveDiscovery(
			event.fetch,
			'invite_token',
			inviteToken,
			discoveryHeaders
		);
		if (result.result === 'resolved') {
			if (effectiveConfig.config.remember_last_tenant) {
				setRememberedTenantCookie(event.cookies, result.candidate);
			}
			throw redirectExternal(
				303,
				buildSignupUrl(
					result.candidate,
					inviteToken,
					result.invited_email || undefined,
					normalizeLoginUILocale(event.cookies.get('preferredLanguage'))
				)
			);
		}

		return {
			config: effectiveConfig,
			rememberedCandidate,
			inviteToken,
			...discoveryGrantContext,
			inviteErrorCode:
				result.result === 'not_found'
					? (result.code as DiscoveryErrorCode)
					: ('invitation_unresolved' as const)
		};
	}

	if (appHint) {
		const result = await resolveDiscovery(event.fetch, 'app_hint', appHint, discoveryHeaders);
		if (result.result === 'resolved') {
			if (effectiveConfig.config.remember_last_tenant) {
				setRememberedTenantCookie(event.cookies, result.candidate);
			}
			throw redirectExternal(303, withPreferredLanguage(result.candidate.login_url, event.cookies));
		}
	}

	return {
		config: effectiveConfig,
		rememberedCandidate,
		inviteToken,
		...discoveryGrantContext,
		inviteErrorCode: null
	};
};

export const actions: Actions = {
	resolve: async (event) => {
		const discoveryHeaders = getDiscoveryRequestHeaders(event);
		const config = await fetchDiscoveryConfig(event.fetch, discoveryHeaders);
		const formData = await event.request.formData();
		const mode = String(formData.get('mode') || '') as DiscoveryMode;
		const value = String(formData.get('value') || '').trim();
		const inviteToken = String(formData.get('invite_token') || '').trim();
		const emailChallengeId = String(formData.get('email_challenge_id') || '').trim();
		const emailCode = String(formData.get('email_code') || '').trim();
		const { expectedTenantId, returnTo, loginHint } = readDiscoveryGrantContext(formData);
		// The next form posts these again; this POST's own URL has no query to rebuild them from.
		const carried = { expectedTenantId, returnTo };
		const currentIsCommonDiscover = config.common_discover_url
			? isSamePublicUrl(
					event.url,
					event.request,
					buildCommonDiscoverUrlWithParams(event.url, config.common_discover_url)
				)
			: false;
		const effectiveConfig = currentIsCommonDiscover
			? { ...config, is_common_entry_host: true }
			: config;

		if (
			!effectiveConfig.single_tenant_mode &&
			!effectiveConfig.is_common_entry_host &&
			!inviteToken
		) {
			throw redirect(303, '/login');
		}

		if (!value) {
			return fail(400, {
				...carried,
				errorCode: 'value_required' as const,
				mode,
				value
			});
		}
		if (
			mode === 'email' &&
			(!effectiveConfig.config.discovery_methods.includes('email_exact') ||
				effectiveConfig.config.email_resolution_policy === 'disabled' ||
				effectiveConfig.config.selection_policy === 'manual_only')
		) {
			return fail(403, {
				...carried,
				mode: defaultManualMode(effectiveConfig.config),
				value,
				errorCode: 'manual_required' as const,
				result: 'manual_required' as const
			});
		}

		try {
			if (mode === 'email' && !emailChallengeId) {
				const started = await startDiscoveryEmailVerification(event.fetch, value, discoveryHeaders);
				return {
					...carried,
					mode,
					value,
					loginHint: value,
					emailChallengeId: started.challenge_id,
					emailExpiresIn: started.expires_in,
					result: 'email_code_sent' as const
				};
			}

			if (mode === 'email' && !/^\d{6}$/u.test(emailCode)) {
				return fail(400, {
					...carried,
					mode,
					value,
					loginHint: value,
					emailChallengeId,
					errorCode: 'invalid_or_expired_code' as const
				});
			}

			const result: DiscoveryResponse =
				mode === 'email'
					? await verifyDiscoveryEmail(
							event.fetch,
							{ challenge_id: emailChallengeId, code: emailCode },
							discoveryHeaders
						)
					: await resolveDiscovery(event.fetch, mode, value, discoveryHeaders);

			if (result.result === 'resolved') {
				if (effectiveConfig.config.remember_last_tenant) {
					setRememberedTenantCookie(event.cookies, result.candidate);
				} else {
					clearRememberedTenantCookie(event.cookies);
				}

				if (inviteToken || result.candidate.source === 'invitation') {
					throw redirectExternal(
						303,
						buildSignupUrl(
							result.candidate,
							inviteToken || value,
							result.invited_email || undefined,
							normalizeLoginUILocale(event.cookies.get('preferredLanguage'))
						)
					);
				}

				if (effectiveConfig.config.selection_policy === 'always_select') {
					return {
						...carried,
						mode,
						value,
						loginHint: mode === 'email' ? value : loginHint || '',
						error: '',
						candidates: [result.candidate],
						result: 'multiple' as const
					};
				}

				await redirectResolvedCandidate(event, effectiveConfig, result.candidate, {
					expectedTenantId,
					returnTo,
					loginHint: loginHint || (mode === 'email' && value ? value : null)
				});

				throw redirectExternal(
					303,
					withPreferredLanguage(result.candidate.login_url, event.cookies)
				);
			}

			if (result.result === 'multiple') {
				return {
					...carried,
					mode,
					value,
					loginHint: mode === 'email' ? value : loginHint || '',
					error: '',
					candidates: result.candidates,
					result: 'multiple' as const
				};
			}

			if (result.result === 'manual_required') {
				return {
					...carried,
					mode: defaultManualMode(effectiveConfig.config),
					value,
					errorCode: 'manual_required' as const,
					candidates: [],
					result: 'manual_required' as const
				};
			}

			return fail(404, {
				...carried,
				mode,
				value,
				errorCode: result.code as DiscoveryErrorCode,
				candidates: [],
				result: 'not_found' as const
			});
		} catch (error) {
			if (typeof error === 'object' && error !== null && 'status' in error && 'location' in error) {
				throw error;
			}

			const errorCode =
				error instanceof Error &&
				[
					'invalid_or_expired_code',
					'rate_limited',
					'discovery_disabled',
					'discovery_unavailable'
				].includes(error.message)
					? (error.message as DiscoveryErrorCode)
					: ('resolve_failed' as const);
			const status =
				errorCode === 'invalid_or_expired_code'
					? 400
					: errorCode === 'rate_limited'
						? 429
						: errorCode === 'discovery_disabled'
							? 403
							: errorCode === 'discovery_unavailable'
								? 503
								: 500;
			return fail(status, {
				...carried,
				mode,
				value,
				loginHint: mode === 'email' ? value : loginHint || '',
				emailChallengeId: mode === 'email' ? emailChallengeId : undefined,
				errorCode,
				candidates: [],
				result: 'not_found' as const
			});
		}
	}
};
