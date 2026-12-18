/**
 * API Client for Authrim
 * Handles communication with the backend API
 */

import { browser } from '$app/env';
import { getAuthConfig } from '#lib/auth.js';
import { getDiagnosticSessionId as getLoggerSessionId } from '#lib/stores/diagnostic.js';
import { authrimFetch } from '#lib/authrim/fetch.js';
import { APPROVAL_ENDPOINTS, approvalEndpointPath } from './approval-endpoints';
import {
	LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS,
	LOGIN_UI_SESSION_STORAGE_KEYS
} from '#lib/authrim/storage-keys.js';
import {
	AuthrimError,
	base64urlEncode,
	DirectAuthBrowserSessionClient,
	PKCEHelper,
	type AuthrimStorage,
	type CryptoProvider,
	type DirectAuthManagedSessionResponse,
	type HttpClient,
	type HttpOptions,
	type HttpResponse
} from '@authrim/core';
import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON
} from '@simplewebauthn/browser';

interface ApiFetchOptions extends RequestInit {
	baseUrl?: string;
}

// Type definitions
interface User {
	id: string;
	email: string;
	email_verified: boolean;
	name?: string | null;
	picture?: string | null;
	phone_number?: string | null;
	phone_number_verified?: boolean;
	given_name?: string | null;
	family_name?: string | null;
	created_at: number;
	updated_at: number;
	last_login_at?: number;
	[key: string]: unknown;
}

interface Passkey {
	id: string;
	user_id: string;
	credential_id: string;
	device_name?: string;
	created_at: number;
	last_used_at?: number;
}

interface Client {
	client_id: string;
	client_name: string;
	redirect_uris: string[];
	grant_types: string[];
	response_types: string[];
	scope?: string;
	logo_uri?: string | null;
	client_uri?: string | null;
	policy_uri?: string | null;
	tos_uri?: string | null;
	is_trusted?: boolean;
	skip_consent?: boolean;
	allow_claims_without_scope?: boolean;
	created_at: number;
	updated_at: number;
}

interface Activity {
	id: string;
	type: string;
	timestamp: number;
	[key: string]: unknown;
}

interface AuditLogEntry {
	id: string;
	userId?: string;
	user?: {
		id: string;
		email: string;
		name?: string;
		picture?: string;
	};
	action: string;
	resourceType?: string;
	resourceId?: string;
	ipAddress?: string;
	userAgent?: string;
	metadata?: Record<string, unknown>;
	createdAt: string;
}

interface CustomField {
	key: string;
	value: unknown;
}

interface ScimToken {
	tokenHash: string;
	description: string;
	createdAt: string;
	expiresAt: string | null;
	enabled: boolean;
}

export interface APIError {
	error: string;
	error_description: string;
	error_code?: string;
	error_id?: string;
	error_details?: Record<string, unknown>;
	/** Seconds until another attempt is allowed, on a rate-limit error. */
	retry_after?: number;
	webauthn_signal?: {
		unknown_credential?: boolean;
	};
	extensions?: Record<string, unknown>;
}

type ManagedDirectSessionResponse = Omit<
	DirectAuthManagedSessionResponse,
	'authorization' | 'migration'
> & {
	ok: boolean;
	session: {
		userId: string;
		createdAt: number;
		expiresAt: number;
		authTime?: number;
		acr?: string;
		amr?: string[];
	};
	user: {
		id: string;
		email: string;
		name?: string | null;
	};
	redirect_url?: string;
	authorization?: {
		challenge_id: string;
		type: string;
	};
	migration?: DirectoryPasswordMigrationResponse['migration'];
};

interface DirectoryPasswordMigrationResponse {
	ok: false;
	migration: {
		required: boolean;
		action: 'prompt_passkey' | 'require_passkey';
		transaction_id?: string;
		transaction_token?: string;
		expires_at?: number;
		campaign_id: string;
		state: string;
		reason?: string;
		passkey_required_at?: number | null;
		email_code_fallback_mode?: string;
		email_code_fallback_available?: boolean;
		email_code_fallback?: {
			transaction_id: string;
			transaction_token: string;
			expires_at: number;
			masked_email: string;
		};
	};
	user?: {
		id: string;
		email: string;
		name?: string | null;
	};
}

interface DirectoryPasswordRecoveryResponse {
	ok: false;
	recovery: {
		required: boolean;
		reason: 'directory_unavailable';
		transaction_id: string;
		transaction_token: string;
		expires_at: number;
		masked_email: string;
	};
	user?: {
		id: string;
		email: string;
		name?: string | null;
	};
}

const directAuthMemoryStorage = new Map<string, string>();

// Get API base URL from the current browser origin or use the configured backend fallback.
// The Login UI worker proxies same-origin /api/* requests to PUBLIC_API_BASE_URL server-side,
// which avoids browser CORS for tenant/custom-domain login surfaces.
export function resolveApiBaseUrl(): string {
	// In browser, keep API calls same-origin and let hooks.server.ts proxy upstream.
	if (browser && typeof window !== 'undefined') {
		return window.location.origin;
	}

	// Try to get from environment variable (if set during build)
	try {
		// Use dynamic import to avoid build-time errors
		const envUrl = import.meta.env.PUBLIC_API_BASE_URL;
		if (envUrl) return envUrl;
	} catch {
		// Environment variable not set
	}

	// Default for SSR/build time
	return 'http://localhost:8786';
}

export const API_BASE_URL = resolveApiBaseUrl();

const DEFAULT_API_TIMEOUT = 30000; // 30 seconds

function isTenantPlacementWriteFenceResponse(value: unknown): value is APIError {
	if (!value || typeof value !== 'object') return false;
	const error = value as APIError;

	return (
		error.error === 'temporarily_unavailable' &&
		error.extensions?.reason === 'tenant_placement_write_fence' &&
		error.extensions?.retryable === true
	);
}

async function readApiPayload(response: Response): Promise<unknown> {
	const contentType = response.headers.get('content-type');
	if (contentType?.includes('application/json')) return response.json();
	const body = await response.text();
	if (!body) return {};
	try {
		return JSON.parse(body);
	} catch {
		return {};
	}
}

async function fetchWithTenantPlacementWriteFenceRetry(
	endpoint: string,
	options: ApiFetchOptions,
	deadline: number
): Promise<{ response: Response; payload: unknown }> {
	const signal = options.signal;
	const replayable =
		typeof ReadableStream === 'undefined' || !(options.body instanceof ReadableStream);
	while (true) {
		const response = await authrimFetch(endpoint, options);
		const payload = await readApiPayload(response);
		if (
			response.status !== 503 ||
			!isTenantPlacementWriteFenceResponse(payload) ||
			!signal ||
			!replayable
		) {
			return { response, payload };
		}
		const configuredDelay = Number(payload.extensions?.retry_after_ms);
		const retryAfter = Number.isFinite(configuredDelay) ? configuredDelay : 500;
		const delay = Math.min(2000, Math.max(250, retryAfter));
		if (Date.now() + delay >= deadline) return { response, payload };
		await provisioningDelay(delay, signal);
	}
}

/**
 * Get the current diagnostic session ID.
 * Uses DiagnosticLogger if enabled, otherwise falls back to sessionStorage.
 */
export function getDiagnosticSessionId(): string | undefined {
	if (!browser) return undefined;

	// Prefer the DiagnosticLogger's session ID for consistency with ingest logs
	const fromLogger = getLoggerSessionId();
	if (fromLogger) return fromLogger;

	// Fallback: generate/persist via sessionStorage when logger is disabled
	const FALLBACK_KEY = LOGIN_UI_SESSION_STORAGE_KEYS.diagnosticSessionId;
	let sessionId = sessionStorage.getItem(FALLBACK_KEY);
	if (!sessionId) {
		const legacySessionId = sessionStorage.getItem(
			LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.diagnosticSessionId
		);
		if (legacySessionId) {
			sessionId = legacySessionId;
			sessionStorage.removeItem(LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.diagnosticSessionId);
			sessionStorage.setItem(FALLBACK_KEY, sessionId);
		}
	}
	if (!sessionId) {
		try {
			sessionId = crypto.randomUUID();
		} catch {
			const randomBytes = crypto.getRandomValues(new Uint8Array(8));
			const randomStr = Array.from(randomBytes, (b) => b.toString(16).padStart(2, '0')).join('');
			sessionId = `diag_${Date.now()}_${randomStr}`;
		}
		sessionStorage.setItem(FALLBACK_KEY, sessionId);
	}
	return sessionId;
}

export function buildDiagnosticHeaders(headers?: HeadersInit): Headers {
	const merged = new Headers(headers);
	const sessionId = getDiagnosticSessionId();
	if (sessionId) {
		merged.set('X-Diagnostic-Session-Id', sessionId);
	}
	return merged;
}

/**
 * Generic fetch wrapper with error handling
 */
async function apiFetch<T>(
	endpoint: string,
	options: ApiFetchOptions = {}
): Promise<{ data?: T; error?: APIError }> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), DEFAULT_API_TIMEOUT);

	try {
		const { baseUrl = API_BASE_URL, ...requestOptions } = options;
		const headers = buildDiagnosticHeaders(requestOptions.headers);
		if (!headers.has('Content-Type')) {
			headers.set('Content-Type', 'application/json');
		}
		const { response, payload: data } = await fetchWithTenantPlacementWriteFenceRetry(
			endpoint,
			{
				...requestOptions,
				baseUrl,
				signal: controller.signal,
				headers
			},
			Date.now() + DEFAULT_API_TIMEOUT
		);

		if (!response.ok) {
			return { error: data as APIError };
		}

		return { data: data as T };
	} catch (error) {
		if (error instanceof DOMException && error.name === 'AbortError') {
			return {
				error: {
					error: 'timeout',
					error_description: 'Request timed out'
				}
			};
		}
		console.error('API fetch error:', error);
		// SECURITY: Do not expose internal error details to prevent information leakage
		return {
			error: {
				error: 'network_error',
				error_description: 'Network error occurred'
			}
		};
	} finally {
		clearTimeout(timeoutId);
	}
}

const loginUiCryptoProvider: CryptoProvider = {
	async randomBytes(length: number): Promise<Uint8Array> {
		const bytes = new Uint8Array(length);
		requireBrowserCrypto().getRandomValues(bytes);
		return bytes;
	},

	async sha256(data: string): Promise<Uint8Array> {
		const encoded = new TextEncoder().encode(data);
		const hash = await requireBrowserCrypto().subtle.digest('SHA-256', encoded);
		return new Uint8Array(hash);
	},

	async generateCodeVerifier(): Promise<string> {
		return base64urlEncode(await this.randomBytes(32));
	},

	async generateCodeChallenge(verifier: string): Promise<string> {
		return base64urlEncode(await this.sha256(verifier));
	}
};

const loginUiPkceHelper = new PKCEHelper(loginUiCryptoProvider);

const loginUiDirectAuthStorage: AuthrimStorage = {
	async get(key: string): Promise<string | null> {
		if (!browser) return directAuthMemoryStorage.get(key) ?? null;
		return sessionStorage.getItem(key) ?? readLegacyDirectEmailCodeState(key);
	},

	async set(key: string, value: string): Promise<void> {
		directAuthMemoryStorage.set(key, value);
		if (browser) {
			sessionStorage.setItem(key, value);
		}
	},

	async remove(key: string): Promise<void> {
		directAuthMemoryStorage.delete(key);
		if (browser) {
			sessionStorage.removeItem(key);
			removeLegacyDirectEmailCodeState(key);
		}
	}
};

interface AccountProvisioningAccepted {
	status: 'provisioning';
	provisioning_token: string;
	status_endpoint: '/api/v1/auth/account-provisioning/status';
	retry_after_ms: number;
	resume_user_id?: string;
}

function isAccountProvisioningAccepted(value: unknown): value is AccountProvisioningAccepted {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Record<string, unknown>;

	return (
		candidate.status === 'provisioning' &&
		typeof candidate.provisioning_token === 'string' &&
		/^[A-Za-z0-9_-]{43}$/.test(candidate.provisioning_token) &&
		candidate.status_endpoint === '/api/v1/auth/account-provisioning/status' &&
		typeof candidate.retry_after_ms === 'number'
	);
}

function attachPasskeyProvisioningResume(
	url: string,
	body: HttpOptions['body'],
	accepted: AccountProvisioningAccepted
): HttpOptions['body'] {
	if (!url.includes('/api/v1/auth/direct/passkey/signup/start')) return body;
	if (!accepted.resume_user_id || typeof body !== 'string') {
		throw new Error('Invalid passkey account provisioning response');
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new Error('Invalid passkey signup request body');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('Invalid passkey signup request body');
	}

	return JSON.stringify({
		...(parsed as Record<string, unknown>),
		provisioning_token: accepted.provisioning_token,
		resume_user_id: accepted.resume_user_id
	});
}

async function provisioningDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => signal.removeEventListener('abort', abort);
		const timeout = globalThis.setTimeout(
			() => {
				cleanup();
				resolve();
			},
			Math.min(2000, Math.max(250, milliseconds))
		);
		const abort = () => {
			globalThis.clearTimeout(timeout);
			cleanup();
			reject(new DOMException('Account provisioning was cancelled', 'AbortError'));
		};
		if (signal.aborted) return abort();
		signal.addEventListener('abort', abort, { once: true });
	});
}

const loginUiDirectAuthHttp: HttpClient = {
	async fetch<T>(url: string, options: HttpOptions = {}): Promise<HttpResponse<T>> {
		const controller = new AbortController();
		let timeoutId =
			options.timeout && options.timeout > 0
				? globalThis.setTimeout(() => controller.abort(), options.timeout)
				: null;
		const abortFromCaller = () => controller.abort();
		options.signal?.addEventListener('abort', abortFromCaller, { once: true });

		try {
			let requestBody = options.body;
			let initial = await fetchWithTenantPlacementWriteFenceRetry(
				url,
				{
					method: options.method,
					headers: options.headers,
					body: requestBody,
					signal: controller.signal
				},
				Date.now() + (options.timeout ?? DEFAULT_API_TIMEOUT)
			);
			let response = initial.response;
			let payload = initial.payload as T;
			if (response.status === 202) {
				if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
				timeoutId = globalThis.setTimeout(() => controller.abort(), 120_000);
				while (response.status === 202) {
					if (!isAccountProvisioningAccepted(payload)) {
						throw new Error('Invalid account provisioning response');
					}
					const accepted = payload;
					let retryAfter = accepted.retry_after_ms;
					while (true) {
						await provisioningDelay(retryAfter, controller.signal);
						const statusResponse = await authrimFetch(accepted.status_endpoint, {
							method: 'POST',
							headers: options.headers,
							body: JSON.stringify({ provisioning_token: accepted.provisioning_token }),
							signal: controller.signal
						});

						const statusPayload = (await statusResponse.json().catch(() => ({}))) as Record<
							string,
							unknown
						>;

						if (!statusResponse.ok) {
							response = statusResponse;
							payload = statusPayload as T;
							break;
						}
						if (statusPayload.status === 'ready') {
							initial = await fetchWithTenantPlacementWriteFenceRetry(
								url,
								{
									method: options.method,
									headers: options.headers,
									body: (requestBody = attachPasskeyProvisioningResume(url, requestBody, accepted)),
									signal: controller.signal
								},
								Date.now() + 120_000
							);
							response = initial.response;
							payload = initial.payload as T;
							break;
						}
						if (statusPayload.status !== 'pending') {
							throw new Error('Invalid account provisioning status response');
						}
						retryAfter =
							typeof statusPayload.retry_after_ms === 'number'
								? statusPayload.retry_after_ms
								: retryAfter;
					}
				}
			}
			return {
				status: response.status,
				statusText: response.statusText,
				headers: Object.fromEntries(response.headers.entries()),
				data: response.ok ? payload : keepSignUpAvailable(payload),
				ok: response.ok
			};
		} finally {
			if (timeoutId !== null) {
				globalThis.clearTimeout(timeoutId);
			}
			options.signal?.removeEventListener('abort', abortFromCaller);
		}
	}
};

/** Sign-up starts that accept an invitation (the SDK has no field for it). */
const INVITATION_SIGNUP_START_PATHS = [
	'/api/v1/auth/direct/passkey/signup/start',
	'/api/auth/totp/signup/options'
];

/**
 * Adds the invitation (and, when the tenant requires it, the proof of the invited email) to the
 * body of a Passkey or authenticator-app signup start. The server reserves one use for the signup
 * and applies it to the account that signup creates. A provisioning replay re-sends this body, so
 * the invitation stays on it.
 */
function withSignupInvitation(invitation: {
	inviteToken: string;
	invitationEmailProof?: string;
}): HttpClient {
	const fields: Record<string, string> = { invite_token: invitation.inviteToken };
	if (invitation.invitationEmailProof) {
		fields.invitation_email_proof = invitation.invitationEmailProof;
	}
	return {
		async fetch<T>(url: string, options: HttpOptions = {}): Promise<HttpResponse<T>> {
			if (!INVITATION_SIGNUP_START_PATHS.some((path) => url.includes(path))) {
				return loginUiDirectAuthHttp.fetch<T>(url, options);
			}
			if (typeof options.body !== 'string') {
				throw new Error('Invalid signup request body');
			}
			const parsed: unknown = JSON.parse(options.body);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				throw new Error('Invalid signup request body');
			}
			return loginUiDirectAuthHttp.fetch<T>(url, {
				...options,
				body: JSON.stringify({ ...parsed, ...fields })
			});
		}
	};
}

function signupInvitationHttp(data: {
	inviteToken?: string;
	invitationEmailProof?: string;
}): HttpClient | undefined {
	return data.inviteToken
		? withSignupInvitation({
				inviteToken: data.inviteToken,
				invitationEmailProof: data.invitationEmailProof
			})
		: undefined;
}

function createDirectAuthClient(
	http: HttpClient = loginUiDirectAuthHttp
): DirectAuthBrowserSessionClient {
	const baseUrl = resolveApiBaseUrl();
	return new DirectAuthBrowserSessionClient({
		issuer: baseUrl,
		baseUrl,
		clientId: getAuthConfig().clientId,
		http,
		crypto: loginUiCryptoProvider,
		storage: loginUiDirectAuthStorage,
		storageKeyPrefix: 'authrim:loginui:direct'
	});
}

/**
 * Names the Flow interaction a sign-in attempt belongs to, at its start step, so the server can
 * record the attempt's failures with it (it checks the interaction before keeping it), and the one
 * a sign-up belongs to, so the server checks its attributes against the screen of that step.
 */
function signInAttemptInteractionHeaders(
	interactionId: string | undefined
): Record<string, string> {
	return interactionId ? { 'X-Authrim-Interaction-Id': interactionId } : {};
}

function directAuthRequestOptions(extraHeaders: Record<string, string> = {}) {
	return {
		headers: { ...Object.fromEntries(buildDiagnosticHeaders().entries()), ...extraHeaders },
		timeout: DEFAULT_API_TIMEOUT
	};
}

/** Names the screen a human verification token came from, so the server checks it against that. */
function humanVerificationScreenHeaders(
	screen: 'login' | 'signup' | undefined
): Record<string, string> {
	return screen ? { 'X-Authrim-Human-Verification-Action': screen } : {};
}

async function withDirectAuthResult<T>(
	operation: () => Promise<T>
): Promise<{ data?: T; error?: APIError }> {
	try {
		return { data: await operation(), error: undefined };
	} catch (error) {
		return { error: apiErrorFromDirectAuthError(error) };
	}
}

/**
 * `sign_up_available` on an `account_not_found` answer (a sign-in Flow that guides an address with
 * no account): the SDK keeps only an error's `error_details`, so the flag is copied there.
 */
function keepSignUpAvailable<T>(payload: T): T {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
	const body = payload as Record<string, unknown>;
	if (typeof body.sign_up_available !== 'boolean') return payload;
	const details =
		typeof body.error_details === 'object' && body.error_details !== null
			? (body.error_details as Record<string, unknown>)
			: {};
	return { ...body, error_details: { ...details, sign_up_available: body.sign_up_available } } as T;
}

function apiErrorFromDirectAuthError(error: unknown): APIError {
	if (error instanceof AuthrimError) {
		const originalError =
			typeof error.details?.originalError === 'string' ? error.details.originalError : null;
		const code =
			error.code === 'invalid_state' && /state is missing or expired/i.test(error.message)
				? 'missing_pkce_state'
				: (originalError ?? error.code);

		// The seconds until another attempt, which rate-limit errors carry in error_details.
		const errorDetails = error.details?.errorDetails;
		const retryAfter =
			errorDetails && typeof errorDetails === 'object'
				? (errorDetails as { retry_after?: unknown }).retry_after
				: undefined;
		const signUpAvailable =
			errorDetails && typeof errorDetails === 'object'
				? (errorDetails as { sign_up_available?: unknown }).sign_up_available
				: undefined;
		return {
			error: code,
			error_description: error.message,
			...(typeof retryAfter === 'number' ? { retry_after: retryAfter } : {}),
			...(typeof signUpAvailable === 'boolean'
				? { error_details: { sign_up_available: signUpAvailable } }
				: {})
		};
	}
	return {
		error: 'network_error',
		error_description: 'Network error occurred'
	};
}

function requireBrowserCrypto(): Crypto {
	if (typeof crypto === 'undefined' || !crypto.getRandomValues || !crypto.subtle) {
		throw new Error('Web Crypto API is not available');
	}
	return crypto;
}

function readLegacyDirectEmailCodeState(coreKey: string): string | null {
	const email = parseCoreDirectEmailCodeKey(coreKey);
	if (!email) return null;

	return (
		sessionStorage.getItem(`${LOGIN_UI_SESSION_STORAGE_KEYS.directEmailCodeStatePrefix}${email}`) ??
		sessionStorage.getItem(
			`${LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.directEmailCodeStatePrefix}${email}`
		)
	);
}

function removeLegacyDirectEmailCodeState(coreKey: string): void {
	const email = parseCoreDirectEmailCodeKey(coreKey);
	if (!email) return;
	sessionStorage.removeItem(`${LOGIN_UI_SESSION_STORAGE_KEYS.directEmailCodeStatePrefix}${email}`);
	sessionStorage.removeItem(
		`${LOGIN_UI_LEGACY_SESSION_STORAGE_KEYS.directEmailCodeStatePrefix}${email}`
	);
}

function parseCoreDirectEmailCodeKey(key: string): string | null {
	const prefix = 'authrim:loginui:direct:email-code:';
	if (!key.startsWith(prefix)) return null;
	try {
		return decodeURIComponent(key.slice(prefix.length));
	} catch {
		return null;
	}
}

function directSessionToLegacyAuthResponse(data: ManagedDirectSessionResponse): {
	verified: boolean;
	userId: string;
	user: User;
	session: {
		authTime?: number;
		acr?: string;
		amr?: string[];
		createdAt: number;
		expiresAt: number;
	};
	redirect_url?: string;
} {
	return {
		verified: true,
		userId: data.user.id,
		redirect_url: data.redirect_url,
		session: {
			authTime: data.session.authTime,
			acr: data.session.acr,
			amr: data.session.amr,
			createdAt: data.session.createdAt,
			expiresAt: data.session.expiresAt
		},
		user: {
			id: data.user.id,
			email: data.user.email,
			email_verified: true,
			name: data.user.name,
			created_at: data.session.createdAt,
			updated_at: data.session.createdAt
		}
	};
}

/**
 * Admin API - User Management
 */
export const adminUsersAPI = {
	/**
	 * List users with pagination and search
	 */
	async list(
		params: {
			page?: number;
			limit?: number;
			search?: string;
			verified?: 'true' | 'false';
		} = {}
	) {
		const queryParams = new URLSearchParams();
		if (params.page) queryParams.set('page', params.page.toString());
		if (params.limit) queryParams.set('limit', params.limit.toString());
		if (params.search) queryParams.set('search', params.search);
		if (params.verified) queryParams.set('verified', params.verified);

		const query = queryParams.toString();
		return apiFetch<{
			users: User[];
			pagination: {
				page: number;
				limit: number;
				total: number;
				totalPages: number;
				hasNext: boolean;
				hasPrev: boolean;
			};
		}>(`/api/admin/users${query ? '?' + query : ''}`);
	},

	/**
	 * Get user details by ID
	 */
	async get(userId: string) {
		return apiFetch<{
			user: User;
			passkeys: Passkey[];
			customFields: CustomField[];
		}>(`/api/admin/users/${userId}`);
	},

	/**
	 * Create a new user
	 */
	async create(userData: {
		email: string;
		name?: string;
		email_verified?: boolean;
		phone_number?: string;
		phone_number_verified?: boolean;
		[key: string]: unknown;
	}) {
		return apiFetch<{ user: User }>('/api/admin/users', {
			method: 'POST',
			body: JSON.stringify(userData)
		});
	},

	/**
	 * Update user
	 */
	async update(
		userId: string,
		updates: {
			name?: string;
			email_verified?: boolean;
			phone_number?: string;
			phone_number_verified?: boolean;
			picture?: string;
		}
	) {
		return apiFetch<{ user: User }>(`/api/admin/users/${userId}`, {
			method: 'PUT',
			body: JSON.stringify(updates)
		});
	},

	/**
	 * Delete user
	 */
	async delete(userId: string) {
		return apiFetch<{ success: boolean; message: string }>(`/api/admin/users/${userId}`, {
			method: 'DELETE'
		});
	}
};

/**
 * Admin API - Client Management
 */
export const adminClientsAPI = {
	/**
	 * List OAuth clients with pagination and search
	 */
	async list(params: { page?: number; limit?: number; search?: string } = {}) {
		const queryParams = new URLSearchParams();
		if (params.page) queryParams.set('page', params.page.toString());
		if (params.limit) queryParams.set('limit', params.limit.toString());
		if (params.search) queryParams.set('search', params.search);

		const query = queryParams.toString();
		return apiFetch<{
			clients: Client[];
			pagination: {
				page: number;
				limit: number;
				total: number;
				totalPages: number;
				hasNext: boolean;
				hasPrev: boolean;
			};
		}>(`/api/admin/clients${query ? '?' + query : ''}`);
	},

	/**
	 * Create a new OAuth client
	 */
	async create(clientData: {
		client_name: string;
		redirect_uris: string[];
		grant_types?: string[];
		response_types?: string[];
		scope?: string;
		logo_uri?: string;
		client_uri?: string;
		policy_uri?: string;
		tos_uri?: string;
		contacts?: string[];
		token_endpoint_auth_method?: string;
		subject_type?: string;
		sector_identifier_uri?: string;
		is_trusted?: boolean;
		skip_consent?: boolean;
		allow_claims_without_scope?: boolean;
	}) {
		return apiFetch<{ client: Client & { client_secret: string } }>('/api/admin/clients', {
			method: 'POST',
			body: JSON.stringify(clientData)
		});
	},

	/**
	 * Get client details by ID
	 */
	async get(clientId: string) {
		return apiFetch<{ client: Client }>(`/api/admin/clients/${clientId}`);
	},

	/**
	 * Update client
	 */
	async update(
		clientId: string,
		updates: {
			client_name?: string;
			redirect_uris?: string[];
			grant_types?: string[];
			scope?: string;
			logo_uri?: string | null;
			client_uri?: string | null;
			policy_uri?: string | null;
			tos_uri?: string | null;
			is_trusted?: boolean;
			skip_consent?: boolean;
			allow_claims_without_scope?: boolean;
		}
	) {
		return apiFetch<{ client: Client }>(`/api/admin/clients/${clientId}`, {
			method: 'PUT',
			body: JSON.stringify(updates)
		});
	},

	/**
	 * Delete client
	 */
	async delete(clientId: string) {
		return apiFetch<{ success: boolean; message: string }>(`/api/admin/clients/${clientId}`, {
			method: 'DELETE'
		});
	},

	/**
	 * Bulk delete clients
	 */
	async bulkDelete(clientIds: string[]) {
		return apiFetch<{ success: boolean; deleted: number; requested: number; errors?: string[] }>(
			'/api/admin/clients/bulk',
			{
				method: 'DELETE',
				body: JSON.stringify({ client_ids: clientIds })
			}
		);
	}
};

/**
 * Admin API - Statistics
 */
export const adminStatsAPI = {
	/**
	 * Get admin dashboard statistics
	 */
	async get() {
		return apiFetch<{
			stats: {
				activeUsers: number;
				totalUsers: number;
				registeredClients: number;
				newUsersToday: number;
				loginsToday: number;
			};
			recentActivity: Activity[];
		}>('/api/admin/stats');
	}
};

/**
 * Admin Sessions API
 */
export const adminSessionsAPI = {
	/**
	 * List sessions with pagination
	 */
	async list(
		params: {
			page?: number;
			limit?: number;
			userId?: string;
			active?: 'true' | 'false';
		} = {}
	) {
		const queryParams = new URLSearchParams();
		if (params.page) queryParams.set('page', params.page.toString());
		if (params.limit) queryParams.set('limit', params.limit.toString());
		if (params.userId) queryParams.set('userId', params.userId);
		if (params.active) queryParams.set('active', params.active);

		const query = queryParams.toString();
		return apiFetch<{
			sessions: Array<{
				id: string;
				user_id: string;
				user_email: string;
				user_name?: string;
				created_at: string;
				last_accessed_at: string;
				expires_at: string;
				ip_address?: string;
				user_agent?: string;
				is_active: boolean;
			}>;
			pagination: {
				page: number;
				limit: number;
				total: number;
				totalPages: number;
				hasNext: boolean;
				hasPrev: boolean;
			};
		}>(`/api/admin/sessions${query ? '?' + query : ''}`);
	},

	/**
	 * Get session details by ID
	 */
	async get(sessionId: string) {
		return apiFetch<{
			id: string;
			user_id: string;
			user_email: string;
			user_name?: string;
			created_at: string;
			last_accessed_at: string;
			expires_at: string;
			ip_address?: string;
			user_agent?: string;
			is_active: boolean;
		}>(`/api/admin/sessions/${sessionId}`);
	},

	/**
	 * Revoke a session
	 */
	async revoke(sessionId: string) {
		return apiFetch<{ success: boolean }>(`/api/admin/sessions/${sessionId}`, {
			method: 'DELETE'
		});
	}
};

/**
 * Auth API - Passkey
 */
export const guestAPI = {
	async login(
		authorizationChallengeId: string,
		humanVerificationResponse?: string
	): Promise<{ data?: { success: boolean }; error?: APIError }> {
		const response = await loginUiDirectAuthHttp.fetch<{ success: boolean } | APIError>(
			`${resolveApiBaseUrl()}/api/auth/guest/login`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...(authorizationChallengeId
						? { authorizationChallengeId }
						: { clientId: getAuthConfig().clientId }),
					human_verification_response: humanVerificationResponse
				}),
				timeout: DEFAULT_API_TIMEOUT
			}
		);
		return response.ok
			? { data: response.data as { success: boolean } }
			: { error: response.data as APIError };
	}
};

export const passkeyAPI = {
	/**
	 * Get registration options for Passkey
	 */
	async getRegisterOptions(data: {
		email?: string;
		name?: string;
		userId?: string;
		custom_fields?: Record<string, unknown>;
		authorizationChallengeId?: string;
		human_verification_response?: string;
		/** Applied by the server to the account this signup creates. */
		inviteToken?: string;
		/** Proof of the invited email, when the tenant requires one. */
		invitationEmailProof?: string;
		/** The Flow interaction this sign-up belongs to (the server checks it against its screen). */
		runtimeInteractionId?: string;
	}) {
		const response = await withDirectAuthResult(() =>
			createDirectAuthClient(signupInvitationHttp(data)).startPasskeySignup(
				{
					email: data.email || undefined,
					displayName: data.name,
					customFields: data.custom_fields,
					authorizationChallengeId: data.authorizationChallengeId,
					humanVerificationResponse: data.human_verification_response
				},
				directAuthRequestOptions(signInAttemptInteractionHeaders(data.runtimeInteractionId))
			)
		);
		if (response.data) {
			return {
				data: {
					options: response.data.options,
					userId: response.data.challenge_id,
					challengeId: response.data.challenge_id
				},
				error: undefined
			};
		}
		return response as {
			data?: { options: PublicKeyCredentialCreationOptionsJSON; userId: string };
			error?: APIError;
		};
	},

	/**
	 * Verify Passkey registration
	 */
	async verifyRegistration(data: {
		userId: string;
		credential: unknown;
		deviceName?: string;
		authorizationChallengeId?: string;
		deferAuthorizationContinuation?: boolean;
	}) {
		const session = await withDirectAuthResult(() =>
			createDirectAuthClient().finishPasskeySignupWithManagedSession(
				{
					challengeId: data.userId,
					credential: data.credential
				},
				{
					authorizationChallengeId: data.authorizationChallengeId,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation === true
				},
				directAuthRequestOptions()
			)
		);
		if (session.error || !session.data) {
			return session as {
				data?: {
					verified: boolean;
					passkeyId: string;
					message: string;
					userId: string;
					user: User;
				};
				error?: APIError;
			};
		}

		return {
			data: {
				...directSessionToLegacyAuthResponse(session.data as ManagedDirectSessionResponse),
				passkeyId: '',
				message: 'Passkey registration successful'
			},
			error: undefined
		};
	},

	/**
	 * Get authentication options for Passkey login
	 */
	async getLoginOptions(data: {
		email?: string;
		authorizationChallengeId?: string;
		human_verification_response?: string;
		/** The Flow interaction this sign-in belongs to, when a Flow runs. */
		runtimeInteractionId?: string;
	}) {
		const response = await withDirectAuthResult(() =>
			createDirectAuthClient().startPasskeyLogin(
				{
					email: data.email,
					authorizationChallengeId: data.authorizationChallengeId,
					humanVerificationResponse: data.human_verification_response
				},
				directAuthRequestOptions(signInAttemptInteractionHeaders(data.runtimeInteractionId))
			)
		);
		if (response.data) {
			return {
				data: {
					options: response.data.options,
					challengeId: response.data.challenge_id
				},
				error: undefined
			};
		}
		return response as {
			data?: { options: PublicKeyCredentialRequestOptionsJSON; challengeId: string };
			error?: APIError;
		};
	},

	/**
	 * Verify Passkey authentication
	 */
	async verifyLogin(data: {
		challengeId: string;
		credential: unknown;
		authorizationChallengeId?: string;
		deferAuthorizationContinuation?: boolean;
	}) {
		const session = await withDirectAuthResult(() =>
			createDirectAuthClient().finishPasskeyLoginWithManagedSession(
				{
					challengeId: data.challengeId,
					credential: data.credential
				},
				{
					authorizationChallengeId: data.authorizationChallengeId,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation === true
				},
				directAuthRequestOptions()
			)
		);
		if (session.error || !session.data) {
			return session as {
				data?: {
					verified: boolean;
					userId: string;
					user: User;
					redirect_url?: string;
				};
				error?: APIError;
			};
		}

		return {
			data: directSessionToLegacyAuthResponse(session.data as ManagedDirectSessionResponse),
			error: undefined
		};
	}
};

/**
 * Auth API - Email Code (OTP)
 */
export const emailCodeAPI = {
	/**
	 * Send verification code to email
	 */
	async send(data: {
		email: string;
		name?: string;
		invite_token?: string;
		authorizationChallengeId?: string;
		custom_fields?: Record<string, unknown>;
		human_verification_response?: string;
		/** The screen the human verification token was issued on. */
		humanVerificationScreen?: 'login' | 'signup';
		deferAuthorizationContinuation?: boolean;
		runtimeInteractionId?: string;
		emailVerification?: {
			token: string;
			challengeId: string;
			interactionId: string;
		};
	}) {
		const response = await withDirectAuthResult(() =>
			createDirectAuthClient().sendEmailCodeWithManagedSession(
				{
					email: data.email,
					displayName: data.name,
					inviteToken: data.invite_token,
					authorizationChallengeId: data.authorizationChallengeId,
					customFields: data.custom_fields,
					humanVerificationResponse: data.human_verification_response,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation,
					runtimeInteractionId: data.runtimeInteractionId,
					emailVerification: data.emailVerification
				},
				{
					authorizationChallengeId: data.authorizationChallengeId,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation === true
				},
				directAuthRequestOptions(humanVerificationScreenHeaders(data.humanVerificationScreen))
			)
		);

		if (response.error || !response.data) {
			return response as {
				data?: { success: boolean; message: string; messageId?: string; code?: string };
				error?: APIError;
			};
		}
		if (response.data.status === 'completed') {
			return {
				data: {
					success: true,
					message: 'Email verified by provider',
					...directSessionToLegacyAuthResponse(
						response.data.session as ManagedDirectSessionResponse
					)
				},
				error: undefined
			};
		}
		if (!response.data.response.attempt_id) {
			return {
				error: {
					error: 'invalid_response',
					error_description: 'Email verification response is missing an attempt identifier'
				}
			};
		}

		return {
			data: {
				success: true,
				verified: false,
				message: 'Verification code sent',
				messageId: response.data.response.attempt_id,
				code: response.data.response._dev_code
			},
			error: undefined
		};
	},

	/**
	 * Verify email code
	 */
	async verify(data: {
		code: string;
		email: string;
		authorizationChallengeId?: string;
		deferAuthorizationContinuation?: boolean;
	}) {
		const session = await withDirectAuthResult(() =>
			createDirectAuthClient().verifyEmailCodeWithManagedSession(
				{
					email: data.email,
					code: data.code
				},
				{
					authorizationChallengeId: data.authorizationChallengeId,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation === true
				},
				directAuthRequestOptions()
			)
		);
		if (session.error || !session.data) {
			return session as {
				data?: {
					success: boolean;
					userId: string;
					user: User;
					redirect_url?: string;
				};
				error?: APIError;
			};
		}

		return {
			data: {
				success: true,
				...directSessionToLegacyAuthResponse(session.data as ManagedDirectSessionResponse)
			},
			error: undefined
		};
	}
};

/**
 * Auth API - TOTP
 */
export const totpAPI = {
	async startLogin(data: {
		identifier?: string;
		authorizationChallengeId?: string;
		/** The Flow interaction this sign-in belongs to, when a Flow runs. */
		runtimeInteractionId?: string;
	}) {
		return withDirectAuthResult(() =>
			createDirectAuthClient().startTotpLogin(
				{
					identifier: data.identifier,
					authorizationChallengeId: data.authorizationChallengeId
				},
				directAuthRequestOptions(signInAttemptInteractionHeaders(data.runtimeInteractionId))
			)
		);
	},

	async verifyLogin(data: {
		challengeId: string;
		code: string;
		authorizationChallengeId?: string;
		deferAuthorizationContinuation?: boolean;
	}) {
		return withDirectAuthResult(() =>
			createDirectAuthClient().verifyTotpLogin(
				{
					challengeId: data.challengeId,
					code: data.code,
					authorizationChallengeId: data.authorizationChallengeId,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation
				},
				directAuthRequestOptions()
			)
		);
	},

	async createSignupOptions(data: {
		email: string;
		name?: string;
		label?: string;
		custom_fields?: Record<string, unknown>;
		authorizationChallengeId?: string;
		human_verification_response?: string;
		/** Applied by the server to the account this signup creates. */
		inviteToken?: string;
		/** Proof of the invited email, when the tenant requires one. */
		invitationEmailProof?: string;
		/** The Flow interaction this sign-up belongs to (the server checks it against its screen). */
		runtimeInteractionId?: string;
	}) {
		return withDirectAuthResult(() =>
			createDirectAuthClient(signupInvitationHttp(data)).createTotpSignupOptions(
				{
					email: data.email,
					name: data.name,
					label: data.label,
					customFields: data.custom_fields,
					authorizationChallengeId: data.authorizationChallengeId,
					humanVerificationResponse: data.human_verification_response
				},
				directAuthRequestOptions(signInAttemptInteractionHeaders(data.runtimeInteractionId))
			)
		);
	},

	async activateSignup(data: {
		challengeId: string;
		code: string;
		deferAuthorizationContinuation?: boolean;
	}) {
		return withDirectAuthResult(() =>
			createDirectAuthClient().activateTotpSignup(
				{
					challengeId: data.challengeId,
					code: data.code,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation
				},
				directAuthRequestOptions()
			)
		);
	}
};

/**
 * Auth API - Directory Password
 */
export const directoryPasswordAPI = {
	async login(data: {
		username: string;
		password: string;
		inviteToken?: string;
		authorizationChallengeId?: string;
		deferAuthorizationContinuation?: boolean;
		human_verification_response?: string;
		/** The Flow interaction this sign-in belongs to, when a Flow runs. */
		runtimeInteractionId?: string;
	}) {
		const session = (await withDirectAuthResult(() =>
			createDirectAuthClient().loginWithDirectoryPassword(
				{
					username: data.username,
					password: data.password,
					inviteToken: data.inviteToken,
					authorizationChallengeId: data.authorizationChallengeId,
					deferAuthorizationContinuation: data.deferAuthorizationContinuation,
					humanVerificationResponse: data.human_verification_response
				},
				directAuthRequestOptions(signInAttemptInteractionHeaders(data.runtimeInteractionId))
			)
		)) as {
			data?:
				| ManagedDirectSessionResponse
				| DirectoryPasswordMigrationResponse
				| DirectoryPasswordRecoveryResponse;
			error?: APIError;
		};
		if (session.error || !session.data) {
			return session as {
				data?: {
					success: boolean;
					userId: string;
					user: User;
					redirect_url?: string;
				};
				error?: APIError;
			};
		}

		if (session.data.ok === false && 'migration' in session.data) {
			return {
				data: {
					success: false,
					user: session.data.user,
					migration: session.data.migration
				},
				error: undefined
			};
		}

		if (session.data.ok === false && 'recovery' in session.data) {
			return {
				data: {
					success: false,
					user: session.data.user,
					recovery: session.data.recovery
				},
				error: undefined
			};
		}

		return {
			data: {
				success: true,
				...directSessionToLegacyAuthResponse(session.data as ManagedDirectSessionResponse),
				...(session.data.migration ? { migration: session.data.migration } : {})
			},
			error: undefined
		};
	},

	async migrationPasskeyOptions(data: {
		transactionId: string;
		transactionToken: string;
		displayName?: string;
	}) {
		return withDirectAuthResult(() =>
			createDirectAuthClient().createDirectoryPasswordMigrationPasskeyOptions(
				{
					transactionId: data.transactionId,
					transactionToken: data.transactionToken,
					displayName: data.displayName
				},
				directAuthRequestOptions()
			)
		) as Promise<{
			data?: {
				challenge_id: string;
				options: PublicKeyCredentialCreationOptionsJSON;
			};
			error?: APIError;
		}>;
	},

	async migrationPasskeyVerify(data: {
		transactionId: string;
		transactionToken: string;
		challengeId: string;
		credential: unknown;
		deviceName?: string;
	}) {
		const session = await withDirectAuthResult(() =>
			createDirectAuthClient().verifyDirectoryPasswordMigrationPasskey(
				{
					transactionId: data.transactionId,
					transactionToken: data.transactionToken,
					challengeId: data.challengeId,
					credential: data.credential,
					deviceName: data.deviceName
				},
				directAuthRequestOptions()
			)
		);
		if (session.error || !session.data) {
			return session as {
				data?: {
					success: boolean;
					userId: string;
					user: User;
					redirect_url?: string;
				};
				error?: APIError;
			};
		}
		return {
			data: {
				success: true,
				...directSessionToLegacyAuthResponse(session.data as ManagedDirectSessionResponse)
			},
			error: undefined
		};
	},

	async migrationEmailCodeSend(data: { transactionId: string; transactionToken: string }) {
		return withDirectAuthResult(() =>
			createDirectAuthClient().sendDirectoryPasswordMigrationEmailCode(
				{
					transactionId: data.transactionId,
					transactionToken: data.transactionToken
				},
				directAuthRequestOptions()
			)
		);
	},

	async migrationEmailCodeVerify(data: {
		transactionId: string;
		transactionToken: string;
		challengeId: string;
		code: string;
	}) {
		const session = await withDirectAuthResult(() =>
			createDirectAuthClient().verifyDirectoryPasswordMigrationEmailCode(
				{
					transactionId: data.transactionId,
					transactionToken: data.transactionToken,
					challengeId: data.challengeId,
					code: data.code
				},
				directAuthRequestOptions()
			)
		);
		if (session.error || !session.data) {
			return session as {
				data?: {
					success: boolean;
					userId: string;
					user: User;
					redirect_url?: string;
				};
				error?: APIError;
			};
		}
		return {
			data: {
				success: true,
				...directSessionToLegacyAuthResponse(session.data as ManagedDirectSessionResponse)
			},
			error: undefined
		};
	}
};

// =============================================================================
// Login Challenge API (OIDC Dynamic OP - logo_uri, policy_uri, tos_uri)
// =============================================================================

/**
 * Login challenge client info
 */
interface LoginChallengeClientInfo {
	client_id: string;
	client_name: string;
	logo_uri?: string;
	client_uri?: string;
	policy_uri?: string;
	tos_uri?: string;
}

type LoginChallengeSessionMode = 'managed_browser_session' | 'cookie_session' | 'token_session';
type LoginChallengeHandoffMethod = 'cookie_session_finalize' | 'dpop_token_verify';

interface LoginChallengeWebOrigin {
	origin: string;
	client_ids: string[];
	cors: {
		allowed: boolean;
	};
	csp: {
		frame_ancestors?: string[];
	};
	handoff_allowed: boolean;
	iframe_allowed: boolean;
	environment?: string;
}

/**
 * Login challenge response data
 */
interface LoginChallengeData {
	challenge_id: string;
	/** `saml` for the challenge of a SAML request (a re-authentication), which names no client. */
	protocol?: 'saml';
	client?: LoginChallengeClientInfo;
	scope?: string;
	login_hint?: string;
	oidc?: {
		prompt?: string;
		max_age?: number;
		acr_values?: string[];
		nonce_present: boolean;
		claims_present: boolean;
	};
	session_mode?: LoginChallengeSessionMode;
	handoff_methods?: LoginChallengeHandoffMethod[];
	web_origin_registry?: {
		origins: LoginChallengeWebOrigin[];
	};
	/**
	 * Re-authentication of a PAR request only: the same-issuer authorization URL that resumes the
	 * request once the session is gone ("Use another account").
	 */
	restart_authorization_url?: string;
}

/**
 * Login Challenge API
 * Fetches client metadata for login page display during OAuth authorization flow
 */
export const loginChallengeAPI = {
	/**
	 * Get login challenge data including client metadata
	 * Used to display client logo, policy link, and ToS link on login page
	 */
	async getData(challengeId: string) {
		const apiBaseUrl = import.meta.env.VITE_OP_API_URL || API_BASE_URL;
		const params = new URLSearchParams({ challenge_id: challengeId });
		return apiFetch<LoginChallengeData>(`/auth/login-challenge?${params.toString()}`, {
			method: 'GET',
			headers: { Accept: 'application/json' },
			baseUrl: apiBaseUrl
		});
	}
};

/**
 * Admin API - Audit Log
 */
export const adminAuditLogAPI = {
	/**
	 * List audit log entries with filtering and pagination
	 */
	async list(
		params: {
			page?: number;
			limit?: number;
			user_id?: string;
			action?: string;
			resource_type?: string;
			resource_id?: string;
			start_date?: string;
			end_date?: string;
		} = {}
	) {
		const queryParams = new URLSearchParams();
		if (params.page) queryParams.set('page', params.page.toString());
		if (params.limit) queryParams.set('limit', params.limit.toString());
		if (params.user_id) queryParams.set('user_id', params.user_id);
		if (params.action) queryParams.set('action', params.action);
		if (params.resource_type) queryParams.set('resource_type', params.resource_type);
		if (params.resource_id) queryParams.set('resource_id', params.resource_id);
		if (params.start_date) queryParams.set('start_date', params.start_date);
		if (params.end_date) queryParams.set('end_date', params.end_date);

		const query = queryParams.toString();
		return apiFetch<{
			entries: AuditLogEntry[];
			pagination: {
				page: number;
				limit: number;
				total: number;
				totalPages: number;
			};
		}>(`/api/admin/audit-logs${query ? '?' + query : ''}`);
	},

	/**
	 * Get audit log entry details by ID
	 */
	async get(entryId: string) {
		return apiFetch<AuditLogEntry>(`/api/admin/audit-logs/${entryId}`);
	}
};

/**
 * Device Flow API
 * RFC 8628: OAuth 2.0 Device Authorization Grant
 *
 * Both calls need the signed-in user's session cookie; ar-async binds the decision to that user.
 */
export const deviceFlowAPI = {
	/**
	 * Show which application a user code belongs to and what it asks for. Decides nothing.
	 */
	async lookup(userCode: string) {
		return apiFetch<{
			client_id: string;
			client_name: string;
			client_uri?: string;
			logo_uri?: string;
			scopes: string[];
			expires_at: number;
		}>(APPROVAL_ENDPOINTS.deviceLookup.path, {
			method: APPROVAL_ENDPOINTS.deviceLookup.method,
			body: JSON.stringify({ user_code: userCode }),
			credentials: 'include'
		});
	},

	/**
	 * Approve a device code
	 */
	async approve(userCode: string) {
		return apiFetch<{
			success: boolean;
			message?: string;
		}>(APPROVAL_ENDPOINTS.deviceDecide.path, {
			method: APPROVAL_ENDPOINTS.deviceDecide.method,
			body: JSON.stringify({ user_code: userCode, approve: true }),
			credentials: 'include'
		});
	},

	/**
	 * Deny a device code
	 */
	async deny(userCode: string) {
		return apiFetch<{
			success: boolean;
			message?: string;
		}>(APPROVAL_ENDPOINTS.deviceDecide.path, {
			method: APPROVAL_ENDPOINTS.deviceDecide.method,
			body: JSON.stringify({ user_code: userCode, approve: false }),
			credentials: 'include'
		});
	}
};

/** A pending CIBA request of the signed-in user, as GET /api/ciba/pending lists it. */
export interface CibaPendingRequest {
	auth_req_id: string;
	client_id: string;
	client_name: string;
	client_logo_uri: string | null;
	scope: string;
	binding_message: string | null;
	user_code: string | null;
	/** Epoch seconds (the API sends epoch milliseconds; getPending converts). */
	created_at: number;
	/** Epoch seconds (the API sends epoch milliseconds; getPending converts). */
	expires_at: number;
	status: string;
}

/** GET /api/ciba/pending as ar-async sends it: timestamps in epoch milliseconds. */
type CibaPendingRequestWire = Omit<CibaPendingRequest, 'created_at' | 'expires_at'> & {
	created_at: number;
	expires_at: number;
};

/** Whole seconds, rounding the expiry down so a request never looks open after it closed. */
function epochMillisecondsToSeconds(value: number): number {
	return Math.floor(value / 1000);
}

/**
 * CIBA API
 * Client Initiated Backchannel Authentication
 *
 * Every call needs the signed-in user's session cookie; ar-async only shows and decides requests
 * addressed to that user.
 */
export const cibaAPI = {
	/**
	 * Get a specific CIBA request by ID
	 */
	async getData(requestId: string) {
		return apiFetch<Record<string, unknown>>(
			approvalEndpointPath(APPROVAL_ENDPOINTS.cibaDetails, { auth_req_id: requestId }),
			{ method: APPROVAL_ENDPOINTS.cibaDetails.method, credentials: 'include' }
		);
	},

	/**
	 * Get pending CIBA requests for current user
	 */
	async getPending(): Promise<{ data?: CibaPendingRequest[]; error?: APIError }> {
		const { data, error } = await apiFetch<{ requests?: CibaPendingRequestWire[] }>(
			APPROVAL_ENDPOINTS.cibaPending.path,
			{ method: APPROVAL_ENDPOINTS.cibaPending.method, credentials: 'include' }
		);
		if (error) return { error };
		return {
			data: (data?.requests ?? []).map((request) => ({
				...request,
				created_at: epochMillisecondsToSeconds(request.created_at),
				expires_at: epochMillisecondsToSeconds(request.expires_at)
			}))
		};
	},

	/**
	 * Approve a CIBA request
	 */
	async approve(requestId: string) {
		return apiFetch<{ success: boolean; message?: string }>(APPROVAL_ENDPOINTS.cibaApprove.path, {
			method: APPROVAL_ENDPOINTS.cibaApprove.method,
			body: JSON.stringify({ auth_req_id: requestId }),
			credentials: 'include'
		});
	},

	/**
	 * Reject a CIBA request
	 */
	async reject(requestId: string) {
		return apiFetch<{ success: boolean; message?: string }>(APPROVAL_ENDPOINTS.cibaDeny.path, {
			method: APPROVAL_ENDPOINTS.cibaDeny.method,
			body: JSON.stringify({ auth_req_id: requestId }),
			credentials: 'include'
		});
	}
};

/**
 * SCIM Token Management API
 * For managing SCIM 2.0 provisioning tokens
 */
export const adminScimTokensAPI = {
	/**
	 * List all SCIM tokens
	 */
	async list() {
		return apiFetch<{
			tokens: ScimToken[];
			total: number;
		}>('/api/admin/scim-tokens');
	},

	/**
	 * Create a new SCIM token
	 */
	async create(description?: string, expiresInDays?: number) {
		return apiFetch<{
			token: string;
			tokenHash: string;
			description: string;
			expiresInDays: number;
			message: string;
		}>('/api/admin/scim-tokens', {
			method: 'POST',
			body: JSON.stringify({
				description,
				expiresInDays
			})
		});
	},

	/**
	 * Revoke a SCIM token
	 */
	async revoke(tokenHash: string) {
		return apiFetch<{
			message: string;
		}>(`/api/admin/scim-tokens/${tokenHash}`, {
			method: 'DELETE'
		});
	}
};

// =============================================================================
// External IdP API (external login)
// =============================================================================

/**
 * External IdP Provider type
 */
interface ExternalIdPProvider {
	id: string;
	slug?: string; // User-friendly identifier (e.g., "google")
	name: string;
	providerType: 'oidc' | 'oauth2';
	enabled: boolean;
	iconUrl?: string;
	iconName?: string;
	buttonColor?: string;
	buttonText?: string;
}

/**
 * External IdP API
 * Handles external identity provider login integration
 */
export const externalIdpAPI = {
	/**
	 * Get list of available external IdP providers
	 */
	async getProviders() {
		return apiFetch<{ providers: ExternalIdPProvider[] }>('/api/external/providers');
	},

	/**
	 * Start external IdP login flow
	 * Returns authorization URL to redirect user to
	 */
	async startLogin(
		providerId: string,
		redirectUri?: string,
		startUrl?: string,
		startMode: 'oauth_redirect' | 'saml_sp' = 'oauth_redirect',
		humanVerification?: { token?: string },
		/** The /authorize challenge this sign-in answers (a re-authentication asks the IdP anew). */
		authorizationChallengeId?: string,
		/** The invitation a sign-up started from; applied only to an account the sign-in creates. */
		inviteToken?: string,
		/** The Flow interaction this sign-in belongs to (the server checks it), when a Flow runs. */
		runtimeInteractionId?: string,
		/**
		 * What the start is for: `signup` from the sign-up screen, whose providers are the ones the
		 * tenant lets sign people up (the start checks that switch instead of the sign-in one).
		 */
		purpose: 'login' | 'signup' = 'login'
	): Promise<{
		url: string;
	}> {
		const encodedProviderId = encodeURIComponent(providerId);
		const targetUrl = new URL(startUrl || `/api/external/${encodedProviderId}/start`, API_BASE_URL);

		if (humanVerification?.token) {
			targetUrl.searchParams.set('human_verification_response', humanVerification.token);
		}
		if (authorizationChallengeId) {
			targetUrl.searchParams.set('authorization_challenge_id', authorizationChallengeId);
		}
		if (inviteToken) {
			targetUrl.searchParams.set('invite_token', inviteToken);
		}
		if (runtimeInteractionId) {
			targetUrl.searchParams.set('runtime_interaction_id', runtimeInteractionId);
		}
		if (purpose === 'signup') {
			targetUrl.searchParams.set('purpose', 'signup');
		}

		if (startMode === 'saml_sp') {
			if (redirectUri) {
				targetUrl.searchParams.set('return_url', redirectUri);
			}
			return { url: targetUrl.toString() };
		}

		// Generate PKCE parameters (using static import)
		let pkceParams;
		try {
			pkceParams = await loginUiPkceHelper.generatePKCE();
		} catch (error) {
			console.error('Failed to generate PKCE parameters:', error);
			throw new Error(
				'PKCE generation failed. Your browser may not support required security features.'
			);
		}

		const params = new URLSearchParams();

		// Add client_id from auth config
		const authConfig = getAuthConfig();
		params.set('client_id', authConfig.clientId);

		// Add PKCE parameters
		params.set('code_challenge', pkceParams.codeChallenge);
		params.set('code_challenge_method', pkceParams.codeChallengeMethod);

		if (redirectUri) {
			params.set('redirect_uri', redirectUri);
		}

		for (const [key, value] of params.entries()) {
			targetUrl.searchParams.set(key, value);
		}

		// This returns a redirect, so callers navigate the browser instead of fetching it.
		return {
			url: targetUrl.toString()
		};
	}
};

// =============================================================================
// Invitations
// =============================================================================

export interface InvitationValidation {
	valid: true;
	tenant_name: string;
	invited_email: string | null;
	/** A passkey or authenticator-app signup must first prove the invited email. */
	email_verification_required: boolean;
	expires_at: number;
}

export const invitationAPI = {
	validate(token: string) {
		return apiFetch<InvitationValidation>(
			`/api/v1/invitations/validate?token=${encodeURIComponent(token)}`,
			{ method: 'GET' }
		);
	},

	/** Sends a code to the email the invitation names (the server picks the address). */
	sendEmailCode(token: string) {
		return apiFetch<{ verification_id: string; expires_in: number; masked_email: string }>(
			'/api/v1/invitations/email-verification/send',
			{ method: 'POST', body: JSON.stringify({ token }) }
		);
	},

	/** Exchanges the code for a short-lived proof the signup start takes. */
	verifyEmailCode(data: { token: string; verificationId: string; code: string }) {
		return apiFetch<{ invitation_email_proof: string; expires_in: number }>(
			'/api/v1/invitations/email-verification/verify',
			{
				method: 'POST',
				body: JSON.stringify({
					token: data.token,
					verification_id: data.verificationId,
					code: data.code
				})
			}
		);
	}
};

// =============================================================================
// External IdP Admin API (Provider Management)
// =============================================================================

/**
 * External IdP Provider (Admin view with full details)
 */
export interface ExternalIdPProviderAdmin {
	id: string;
	slug?: string; // User-friendly identifier (e.g., "google")
	tenantId: string;
	name: string;
	providerType: 'oidc' | 'oauth2';
	enabled: boolean;
	priority: number;
	issuer?: string;
	clientId: string;
	hasSecret: boolean;
	authorizationEndpoint?: string;
	tokenEndpoint?: string;
	userinfoEndpoint?: string;
	jwksUri?: string;
	scopes: string;
	attributeMapping: Record<string, string>;
	autoLinkEmail: boolean;
	jitProvisioning: boolean;
	requireEmailVerified: boolean;
	iconUrl?: string;
	iconName?: string;
	buttonColor?: string;
	buttonText?: string;
	createdAt: number;
	updatedAt: number;
}

/**
 * Create Provider Request
 */
export interface CreateProviderRequest {
	slug?: string; // User-friendly identifier (e.g., "google")
	name: string;
	provider_type?: 'oidc' | 'oauth2';
	client_id: string;
	client_secret: string;
	issuer?: string;
	scopes?: string;
	enabled?: boolean;
	priority?: number;
	auto_link_email?: boolean;
	jit_provisioning?: boolean;
	require_email_verified?: boolean;
	icon_url?: string | null;
	icon_name?: string | null;
	button_color?: string;
	button_text?: string;
	authorization_endpoint?: string;
	token_endpoint?: string;
	userinfo_endpoint?: string;
	jwks_uri?: string;
	attribute_mapping?: Record<string, string>;
	template?: 'google' | 'github' | 'microsoft';
}

/**
 * Update Provider Request
 */
export interface UpdateProviderRequest {
	slug?: string; // User-friendly identifier (e.g., "google")
	name?: string;
	provider_type?: 'oidc' | 'oauth2';
	client_id?: string;
	client_secret?: string;
	issuer?: string;
	scopes?: string;
	enabled?: boolean;
	priority?: number;
	auto_link_email?: boolean;
	jit_provisioning?: boolean;
	require_email_verified?: boolean;
	icon_url?: string | null;
	icon_name?: string | null;
	button_color?: string;
	button_text?: string;
	authorization_endpoint?: string;
	token_endpoint?: string;
	userinfo_endpoint?: string;
	jwks_uri?: string;
	attribute_mapping?: Record<string, string>;
}

/**
 * External IdP Admin API
 * Manages upstream identity providers (Google, GitHub, etc.)
 */
export const externalIdpAdminAPI = {
	/**
	 * List all providers
	 */
	async list(params: { tenant_id?: string } = {}) {
		const queryParams = new URLSearchParams();
		if (params.tenant_id) queryParams.set('tenant_id', params.tenant_id);
		const query = queryParams.toString();
		return apiFetch<{ providers: ExternalIdPProviderAdmin[] }>(
			`/api/admin/external-providers${query ? '?' + query : ''}`
		);
	},

	/**
	 * Get provider details
	 */
	async get(providerId: string) {
		return apiFetch<ExternalIdPProviderAdmin>(`/api/admin/external-providers/${providerId}`);
	},

	/**
	 * Create new provider
	 */
	async create(data: CreateProviderRequest) {
		return apiFetch<ExternalIdPProviderAdmin>('/api/admin/external-providers', {
			method: 'POST',
			body: JSON.stringify(data)
		});
	},

	/**
	 * Update provider
	 */
	async update(providerId: string, data: UpdateProviderRequest) {
		return apiFetch<ExternalIdPProviderAdmin>(`/api/admin/external-providers/${providerId}`, {
			method: 'PUT',
			body: JSON.stringify(data)
		});
	},

	/**
	 * Delete provider
	 */
	async delete(providerId: string) {
		return apiFetch<{ success: boolean }>(`/api/admin/external-providers/${providerId}`, {
			method: 'DELETE'
		});
	}
};

// =============================================================================
// Consent Screen API (Phase 2-B RBAC)
// =============================================================================

/**
 * Consent screen data types
 */
interface ConsentScopeInfo {
	name: string;
	title: string;
	description: string;
	required: boolean;
}

interface ConsentClientInfo {
	client_id: string;
	client_name: string;
	logo_uri?: string;
	client_uri?: string;
	policy_uri?: string;
	tos_uri?: string;
	is_trusted?: boolean;
}

interface ConsentUserInfo {
	id: string;
	email: string;
	name?: string;
	picture?: string;
}

interface ConsentActingAsInfo {
	id: string;
	name?: string;
	email: string;
	relationship_type: string;
	permission_level: string;
}

interface ConsentFeatureFlags {
	acting_as_enabled: boolean;
	show_roles: boolean;
}

/** One piece of information (an OIDC claim) the app would be given. */
export interface ConsentInformationReleaseItem {
	/** An OIDC claim's name; for a SAML SP, the item's key (sent back as is). */
	name: string;
	/** A SAML SP's item: what it is called, and whether it is an attribute or the NameID. */
	label?: string;
	kind?: 'attribute' | 'nameid';
	/** A SAML SP's item whose value is made only once approved (none shown). */
	deferred?: boolean;
	/** Always released when the user allows. Optional items can be left out. */
	required: boolean;
	/** Whether the user approved it last time (shown on the account page; every optional item starts checked). */
	previously_approved?: boolean;
	/** The value released; present only when the app's setting shows values. */
	value?: unknown;
}

/** The "information shared with the app" part of the consent screen. */
export interface ConsentInformationRelease {
	items: ConsentInformationReleaseItem[];
	show_values: boolean;
	/** Echoed back on approval: the answer is taken only for what was shown. */
	presentation_key: string;
	/**
	 * Present when `items` are only the ones not answered before: how many earlier answers are
	 * carried into this decision.
	 */
	carried_over?: { approved: number; declined: number };
	/** Why the app is given the information (shown, not agreed to). */
	purpose?: {
		statement_id: string;
		version: string;
		title: string;
		description?: string;
		document_url?: string | null;
		inline_content?: string | null;
	};
}

interface ConsentScreenData {
	challenge_id: string;
	client: ConsentClientInfo;
	scopes: ConsentScopeInfo[];
	user: ConsentUserInfo;
	roles: string[];
	acting_as: ConsentActingAsInfo | null;
	features: ConsentFeatureFlags;
	information_release?: ConsentInformationRelease;
}

export interface ConsentSubmission {
	challenge_id: string;
	approved: boolean;
	acting_as_user_id?: string;
	consent_item_decisions?: Record<string, 'granted' | 'denied'>;
	consent_item_versions?: Record<string, { version_id: string; content_hash: string | null }>;
	/** The optional information items the user kept checked (required ones go with approval). */
	release_selected?: string[];
	/** `information_release.presentation_key` of the screen that was shown. */
	release_presentation_key?: string;
	/** `credential_consent.presentation_key` of the identity credential screen that was shown. */
	credential_presentation_key?: string;
}

/**
 * Consent Screen API
 * Handles OAuth2/OIDC consent flow with RBAC support
 */
export const consentAPI = {
	/**
	 * Get consent screen data
	 * Uses OP API URL if configured, otherwise same origin
	 */
	async getData(challengeId: string) {
		const apiBaseUrl = import.meta.env.VITE_OP_API_URL || API_BASE_URL;
		const params = new URLSearchParams({ challenge_id: challengeId });
		return apiFetch<ConsentScreenData>(`/auth/consent?${params.toString()}`, {
			method: 'GET',
			headers: { Accept: 'application/json' },
			baseUrl: apiBaseUrl
		});
	},

	/**
	 * Submit consent decision
	 * Returns redirect URL on success
	 */
	async submit(submission: ConsentSubmission) {
		const apiBaseUrl = import.meta.env.VITE_OP_API_URL || API_BASE_URL;
		return apiFetch<{ redirect_url: string }>('/auth/consent', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			baseUrl: apiBaseUrl,
			body: JSON.stringify(submission)
		});
	}
};
