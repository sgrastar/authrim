import {
	LOGIN_TENANT_HOST_COOKIE,
	getLoginTenantHost,
	normalizeTenantHost
} from './discovery-session';

export interface DiscoveryCandidate {
	tenant_id: string;
	tenant_code: string;
	display_name: string;
	logo_url?: string | null;
	login_url: string;
	source: string;
}

export interface DiscoveryConfigResponse {
	config: {
		tenant_id: string;
		mode: 'tenant_only' | 'discovery_optional' | 'discovery_required';
		discovery_methods: string[];
		email_resolution_policy: 'exact_email_only' | 'disabled';
		selection_policy: 'auto_if_single' | 'always_select' | 'select_if_multiple' | 'manual_only';
		allow_manual_tenant_entry: boolean;
		remember_last_tenant: boolean;
		redirect_default_login_to_discovery: boolean;
		require_common_discovery_before_login: boolean;
		skip_discovery_if_only_one_tenant: boolean;
		redirect_tenant_discover_to_common_entry: boolean;
	};
	ui: {
		theme: string;
		brand_name: string;
		logo_url: string | null;
		page_title: string;
		kicker_text: string;
		title_text: string;
		subtitle_text: string;
	};
	single_tenant_mode: boolean;
	is_common_entry_host: boolean;
	common_discover_url: string | null;
	wayf_candidates?: DiscoveryCandidate[];
	single_active_tenant_candidate?: DiscoveryCandidate;
	default_candidate?: DiscoveryCandidate;
	/** An invitation link opens the sign-up of the host it names; absent: it is resolved first. */
	invitation_tenant?: 'host_tenant';
}

export interface DiscoveryGrantIssueRequest {
	tenant_id: string;
	return_to?: string;
	expected_tenant_id?: string;
	login_hint?: string;
}

export interface DiscoveryGrantIssueResponse {
	grant: string;
	login_url: string;
}

export interface DiscoveryGrantVerifyResponse {
	valid: boolean;
	tenant_id: string;
	target_url: string;
}

export interface DiscoveryEmailStartResponse {
	challenge_id: string;
	expires_in: number;
	status: 'code_sent';
}

export type DiscoveryEmailVerifyResponse =
	| { result: 'resolved'; candidate: DiscoveryCandidate }
	| { result: 'multiple'; candidates: DiscoveryCandidate[] }
	| { result: 'not_found'; code: string };

export interface SessionStatusResponse {
	active: boolean;
	user_id?: string;
}

interface DiscoveryRequestEventLike {
	request: Request;
	url: URL;
	cookies?: {
		get(name: string): string | undefined;
	};
}

export function getDiscoveryRequestHeaders(
	event: DiscoveryRequestEventLike
): HeadersInit | undefined {
	const originalHost = event.request.headers.get('x-authrim-original-host')?.trim();
	const urlTenantHost = normalizeTenantHost(event.url.searchParams.get('tenant_host'));
	const cookieTenantHost =
		shouldUseLoginTenantCookieForEntry(event.url) && event.cookies
			? getLoginTenantHost(event.cookies.get(LOGIN_TENANT_HOST_COOKIE))
			: undefined;
	const forwardedHost = urlTenantHost || cookieTenantHost || originalHost || event.url.host;

	return forwardedHost ? { 'x-authrim-original-host': forwardedHost } : undefined;
}

function shouldUseLoginTenantCookieForEntry(url: URL): boolean {
	if (url.pathname === '/discover') {
		return false;
	}

	return (
		url.searchParams.has('challenge_id') ||
		url.pathname === '/login' ||
		url.pathname === '/reauth' ||
		url.pathname === '/consent'
	);
}

export async function fetchDiscoveryConfig(
	fetchFn: typeof fetch,
	headers?: HeadersInit
): Promise<DiscoveryConfigResponse> {
	const response = await fetchFn('/api/auth/discovery', headers ? { headers } : undefined);
	if (!response.ok) {
		throw new Error('Failed to load discovery config');
	}
	return (await response.json()) as DiscoveryConfigResponse;
}

export async function startDiscoveryEmailVerification(
	fetchFn: typeof fetch,
	email: string,
	headers?: HeadersInit
): Promise<DiscoveryEmailStartResponse> {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('Content-Type', 'application/json');
	const response = await fetchFn('/api/auth/discovery/email/start', {
		method: 'POST',
		headers: requestHeaders,
		body: JSON.stringify({ email })
	});
	if (!response.ok) {
		if (response.status === 403) throw new Error('discovery_disabled');
		if (response.status === 429) throw new Error('rate_limited');
		throw new Error('discovery_unavailable');
	}
	return (await response.json()) as DiscoveryEmailStartResponse;
}

export async function verifyDiscoveryEmail(
	fetchFn: typeof fetch,
	request: { challenge_id: string; code: string },
	headers?: HeadersInit
): Promise<DiscoveryEmailVerifyResponse> {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('Content-Type', 'application/json');
	const response = await fetchFn('/api/auth/discovery/email/verify', {
		method: 'POST',
		headers: requestHeaders,
		body: JSON.stringify(request)
	});
	if (!response.ok) {
		if (response.status === 400) throw new Error('invalid_or_expired_code');
		if (response.status === 403) throw new Error('discovery_disabled');
		throw new Error('discovery_unavailable');
	}
	return (await response.json()) as DiscoveryEmailVerifyResponse;
}

export async function isCurrentSessionActive(
	fetchFn: typeof fetch,
	headers?: HeadersInit
): Promise<boolean> {
	const response = await fetchFn(
		'/api/sessions/status?include=basic',
		headers ? { headers } : undefined
	);
	if (!response.ok) {
		return false;
	}

	const data = (await response.json()) as SessionStatusResponse;
	return data.active === true && typeof data.user_id === 'string' && data.user_id.length > 0;
}

/**
 * Where a signed-in person goes when they open the sign-in page: what the server resolves for the
 * tenant (its sign-in Flow's destination, else the tenant's), never a value from the request.
 * `null` when there is no active session or the server cannot name a destination.
 */
export async function fetchSignedInDestination(
	fetchFn: typeof fetch,
	headers?: HeadersInit
): Promise<string | null> {
	const response = await fetchFn(
		'/api/sessions/status?include=basic,post_login',
		headers ? { headers } : undefined
	);
	if (!response.ok) return null;
	const data = (await response.json()) as SessionStatusResponse & {
		post_login_redirect?: unknown;
	};
	if (data.active !== true || typeof data.user_id !== 'string' || data.user_id.length === 0) {
		return null;
	}
	const destination = data.post_login_redirect;
	return typeof destination === 'string' && destination ? destination : null;
}

export async function verifyLoginChallengeForCurrentTenant(
	fetchFn: typeof fetch,
	challengeId: string,
	headers?: HeadersInit
): Promise<boolean> {
	const params = new URLSearchParams({ challenge_id: challengeId });
	const response = await fetchFn(
		`/auth/login-challenge?${params.toString()}`,
		headers ? { headers } : undefined
	);
	return response.ok;
}

export async function issueDiscoveryGrant(
	fetchFn: typeof fetch,
	request: DiscoveryGrantIssueRequest,
	headers?: HeadersInit
): Promise<DiscoveryGrantIssueResponse> {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('Content-Type', 'application/json');

	const response = await fetchFn('/api/auth/discovery/grant', {
		method: 'POST',
		headers: requestHeaders,
		body: JSON.stringify(request)
	});

	if (!response.ok) {
		throw new Error('Failed to issue discovery grant');
	}

	return (await response.json()) as DiscoveryGrantIssueResponse;
}

export async function verifyDiscoveryGrant(
	fetchFn: typeof fetch,
	request: { grant: string; current_url: string },
	headers?: HeadersInit
): Promise<DiscoveryGrantVerifyResponse> {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('Content-Type', 'application/json');

	const response = await fetchFn('/api/auth/discovery/grant/verify', {
		method: 'POST',
		headers: requestHeaders,
		body: JSON.stringify(request)
	});

	if (!response.ok) {
		throw new Error('Failed to verify discovery grant');
	}

	return (await response.json()) as DiscoveryGrantVerifyResponse;
}
