import type { AccountRegistrationState } from '@authrim/ar-lib-core';
import { buildDiagnosticHeaders, type APIError } from '#lib/api/client.js';
import { authrimFetch } from '#lib/authrim/fetch.js';
import type {
	AuthenticationResponseJSON,
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
	RegistrationResponseJSON
} from '@simplewebauthn/browser';

type AccountApiResult<T> = Promise<{ data?: T; error?: APIError }>;

export type AccountProfile = {
	user_id: string;
	registration_state: AccountRegistrationState;
	email: string | null;
	email_verified: boolean;
	name: string | null;
	given_name: string | null;
	family_name: string | null;
	locale: string | null;
	picture: string | null;
};

export type AccountProfileSession = {
	id: string;
	created_at: number;
	expires_at: number;
	auth_time: number;
	acr?: string;
	amr?: string[];
};

export type AccountSession = {
	id: string;
	current: boolean;
	created_at: number;
	expires_at: number;
	browser: string | null;
	os: string | null;
	device_type: 'desktop' | 'mobile' | 'tablet' | null;
	country_code: string | null;
	store_status?: string;
};

export type AccountDevice = {
	id: string;
	display_name: string;
	fallback_display_name?: string;
	platform: string;
	current: boolean;
	last_seen_at: string | null;
	last_seen_at_unix: number | null;
	client_id?: string;
	app_display_name?: string;
};

export type AccountPasskey = {
	id: string;
	device_name: string | null;
	aaguid: string | null;
	provider: {
		aaguid: string;
		name: string | null;
		icon_dark: string | null;
		icon_light: string | null;
		known: boolean;
	} | null;
	created_at: number;
	last_used_at: number | null;
};

export type AccountTotpCredential = {
	id: string;
	label: string | null;
	algorithm: 'SHA1' | 'SHA256';
	digits: number;
	period: number;
	window: number;
	status: 'pending' | 'active' | 'disabled';
	created_at: number;
	activated_at: number | null;
	last_used_at: number | null;
};

export type AccountTotpProfile = {
	algorithm: 'SHA1' | 'SHA256';
	digits: number;
	period: number;
	window: number;
};

export type WebAuthnCredentialSignal = {
	rp_id: string;
	user_id: string;
	credential_ids: string[];
};

export type AccountOperation = {
	id: string;
	action: string;
	resource_type: string | null;
	resource_id: string | null;
	created_at: number;
	metadata?: Record<string, unknown>;
};

export type AccountLauncher = {
	id: string;
	name: string;
	description: string | null;
	category: string | null;
	launch_type:
		| 'bookmark'
		| 'saml_sp_initiated'
		| 'oidc_third_party_initiated'
		| 'saml_idp_initiated';
	open_in_new_tab: boolean;
	icon_type: 'phosphor' | 'image';
	icon_value: string;
	icon_color: string;
	background_color: string;
	/** The whole tile's background; null keeps the theme's card colour. */
	tile_background_color?: string | null;
	/** A picture across the tile's width (an HTTPS URL or a path of this origin); null: none. */
	background_image_url?: string | null;
	/** Do not draw the icon. */
	hide_icon?: boolean;
	/** Do not draw the name and description (the name stays the link's accessible name). */
	hide_name?: boolean;
	grid_width: number;
	sort_order: number;
	enabled: boolean;
	allow_favorite: boolean;
	created_at: number;
	updated_at: number;
	favorite: boolean;
	launch_href: string;
};

export type IdentifierReplacementOperation = {
	id: string;
	state:
		| 'processing'
		| 'directory_pending'
		| 'authoritative_switch_pending'
		| 'authoritative_switched'
		| 'revocation_pending'
		| 'completed'
		| 'blocked_forward_repair'
		| 'canceled';
	status_url?: string;
	error_code?: string | null;
	created_at?: number;
	updated_at?: number;
	completed_at?: number | null;
};

export type AccountOAuthClientConsent = {
	kind: 'oauth_client';
	id: string;
	clientId: string;
	clientName?: string;
	clientLogoUri?: string;
	scopes: string[];
	selectedScopes?: string[];
	grantedAt: number;
	expiresAt?: number;
	policyVersions?: {
		privacyPolicyVersion?: string;
		tosVersion?: string;
		consentVersion?: number;
	};
	/** The information release decision recorded with the consent (absent: none recorded). */
	informationRelease?: {
		basis: 'user' | 'trust' | 'not_asked';
		approved: string[];
		declined: string[];
		decidedAt: number;
		/** Made by the service's policy, which no longer decides: the next sign-in asks. */
		superseded?: boolean;
	};
};

export type AccountStatementConsent = {
	kind: 'statement';
	id: string;
	statementId: string;
	versionId: string;
	version: string;
	status: string;
	title: string;
	description?: string;
	slug?: string;
	category?: string;
	grantedAt?: number;
	withdrawnAt?: number;
	expiresAt?: number;
	clientId?: string;
	receiptId?: string;
	updatedAt: number;
	selectedValue?: string;
	/** A granted agreement whose statement allows withdrawal (older flow records never have it). */
	withdrawable?: boolean;
};

/** A SAML service provider the person decided the information release for. */
export type AccountSamlSpConsent = {
	kind: 'saml_sp';
	id: string;
	spEntityId: string;
	spName?: string;
	decidedAt: number;
	/** Item names are the SP's item keys (attribute name and format, or the NameID format). */
	informationRelease?: {
		basis: 'user' | 'trust' | 'not_asked';
		approved: string[];
		declined: string[];
		decidedAt: number;
		/** The person refused the SP on the consent screen. */
		refused?: boolean;
		/** What the items were called on the consent screen (item key → label), when recorded. */
		labels?: Record<string, string>;
	};
};

export type AccountConsent =
	| AccountOAuthClientConsent
	| AccountStatementConsent
	| AccountSamlSpConsent;

export type AccountPageScreenField = {
	field: string;
	label: string;
	required: boolean;
	block_type?:
		| 'heading'
		| 'text'
		| 'link'
		| 'divider'
		| 'layout_row'
		| 'account_upgrade_widget'
		| 'account_profile_widget'
		| 'account_device_list_widget'
		| 'account_session_widget'
		| 'account_passkey_widget'
		| 'account_totp_widget'
		| 'account_consent_widget'
		| 'account_activity_widget'
		| 'account_social_account_widget'
		| 'account_launcher_widget';
	block_id?: string;
	text?: string | null;
	help_text?: string | null;
	href?: string | null;
	order?: number;
	layout_columns?: number | null;
	layout_column?: number | null;
};

export type AccountPageScreen = {
	id: string;
	screen_key: string;
	display_name: string;
	description?: string | null;
	fields: AccountPageScreenField[];
	localizations: Record<
		string,
		{
			display_name?: string;
			description?: string;
			fields?: Record<
				string,
				Partial<Pick<AccountPageScreenField, 'label' | 'text' | 'help_text'>>
			>;
		}
	>;
};

export type AccountPageDefinition = {
	schema_version: 'authrim.account_page.v1';
	title?: string;
	description?: string;
	localizations?: Record<string, { title?: string; description?: string }>;
	screens: Array<{
		id: string;
		screen_key: string;
		width: 'full' | 'half';
		enabled: boolean;
		condition:
			| 'always'
			| 'hidden'
			| 'passkey_enabled'
			| 'totp_enabled'
			| 'external_idp_enabled'
			| 'consent_records_available'
			| 'multiple_sessions';
		show_for_guests: boolean;
		/** A launcher slot's launchers by id; absent: every launcher. */
		launcher_ids?: string[];
		/** A launcher slot's heading (absent: shown), search and favourites (absent: hidden). */
		launcher_heading?: boolean;
		launcher_search?: boolean;
		launcher_favorites?: boolean;
	}>;
};

export type AccountCapabilities = {
	capabilities: Array<{
		id: string;
		status: 'available' | 'planned';
		requires_reauth: boolean;
		planned_phase?: string;
	}>;
	sections: Array<{
		id: string;
		status: 'available' | 'planned';
		capabilities: string[];
	}>;
	theme: {
		version: number;
		scope: string;
		source: string;
		account_page_overrides_supported: boolean;
		planned_tokens: string[];
	};
	account_page?: {
		page_id?: string | null;
		name?: string;
		definition: AccountPageDefinition;
		screens: AccountPageScreen[];
		version: number;
		published_at: string;
	};
};

async function accountFetch<T>(endpoint: string, options: RequestInit = {}): AccountApiResult<T> {
	const headers = buildDiagnosticHeaders(options.headers);
	if (!headers.has('Accept')) {
		headers.set('Accept', 'application/json');
	}
	if (options.body !== undefined && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json');
	}

	try {
		const response = await authrimFetch(endpoint, {
			...options,
			headers
		});
		const contentType = response.headers.get('content-type');
		const payload = contentType?.includes('application/json')
			? await response.json()
			: await response.text();

		if (!response.ok) {
			if (payload && typeof payload === 'object' && 'error' in payload) {
				return { error: payload as APIError };
			}
			return {
				error: {
					error: 'request_failed',
					error_description: typeof payload === 'string' && payload ? payload : 'Request failed'
				}
			};
		}
		return { data: payload as T };
	} catch {
		return {
			error: {
				error: 'network_error',
				error_description: 'Network error occurred'
			}
		};
	}
}

/** An external account linked to this one. Times are milliseconds since the epoch. */
export type AccountLinkedIdentity = {
	id: string;
	providerId: string;
	/** The provider's slug, which the authentication-methods API uses as the provider id. */
	providerSlug?: string;
	providerName: string;
	providerEmail?: string;
	linkedAt: number;
	lastLoginAt?: number;
};

export type GuestUpgradeStatus = {
	registration_state: AccountRegistrationState;
	status: string;
	deletion_due_at: number | null;
	upgrade_hold_until: number | null;
	upgrade_eligible: boolean;
	allowed_methods: ('email' | 'passkey')[];
	upgrade_in_progress: boolean;
	profile_complete: boolean;
};
export type GuestUpgradeAttempt = {
	operation_id: string;
	upgrade_token: string;
	method: 'email' | 'passkey';
	expires_at: number;
	options?: PublicKeyCredentialCreationOptionsJSON;
};

export const accountAPI = {
	getGuestUpgrade: () => accountFetch<GuestUpgradeStatus>('/api/account/guest-upgrade'),
	startGuestUpgrade: (method: 'email' | 'passkey', email?: string) =>
		accountFetch<GuestUpgradeAttempt>('/api/account/guest-upgrade/start', {
			method: 'POST',
			body: JSON.stringify({ method, ...(email && { email }) })
		}),
	completeGuestUpgrade: (
		attempt: GuestUpgradeAttempt,
		proof: { code?: string; passkey_response?: RegistrationResponseJSON }
	) =>
		accountFetch<{ success?: boolean; status?: 'in_progress' }>(
			'/api/account/guest-upgrade/complete',
			{
				method: 'POST',
				body: JSON.stringify({
					operation_id: attempt.operation_id,
					upgrade_token: attempt.upgrade_token,
					...proof
				})
			}
		),

	createAccountReturn: (path: string) =>
		accountFetch<{ account_return: string; expires_in: number }>('/api/account/return', {
			method: 'POST',
			body: JSON.stringify({ path })
		}),

	consumeAccountReturn: (id: string) =>
		accountFetch<{ redirect_url: string }>(
			`/api/account/return/${encodeURIComponent(id)}/consume`,
			{
				method: 'POST',
				body: JSON.stringify({})
			}
		),

	getProfile: () =>
		accountFetch<{ profile: AccountProfile; session: AccountProfileSession }>(
			'/api/account/profile'
		),

	updateProfileName: (name: string) =>
		accountFetch<{ profile: AccountProfile }>('/api/account/profile', {
			method: 'PATCH',
			body: JSON.stringify({ name })
		}),

	getCapabilities: () => accountFetch<AccountCapabilities>('/api/account/capabilities'),

	getLaunchers: () => accountFetch<{ launchers: AccountLauncher[] }>('/api/account/launchers'),

	setLauncherFavorite: (id: string, favorite: boolean) =>
		accountFetch<{ launcher_id: string; favorite: boolean }>(
			`/api/account/launchers/${encodeURIComponent(id)}/favorite`,
			{
				method: 'PUT',
				body: JSON.stringify({ favorite })
			}
		),

	createPasskeyReauthOptions: () =>
		accountFetch<{ options: PublicKeyCredentialRequestOptionsJSON; challenge_id: string }>(
			'/api/account/reauth/passkey/options',
			{
				method: 'POST',
				body: JSON.stringify({})
			}
		),

	completePasskeyReauth: (challengeId: string, credential: AuthenticationResponseJSON) =>
		accountFetch<{
			ok: boolean;
			reauth: {
				authenticated_at: number;
				expires_at: number;
				methods: string[];
			};
		}>('/api/account/reauth/passkey/complete', {
			method: 'POST',
			body: JSON.stringify({
				challenge_id: challengeId,
				credential
			})
		}),

	sendEmailCodeReauth: () =>
		accountFetch<{ challenge_id: string; expires_in: number; masked_email: string }>(
			'/api/account/reauth/email-code/send',
			{
				method: 'POST',
				body: JSON.stringify({})
			}
		),

	completeEmailCodeReauth: (challengeId: string, code: string) =>
		accountFetch<{
			ok: boolean;
			reauth: {
				authenticated_at: number;
				expires_at: number;
				methods: string[];
			};
		}>('/api/account/reauth/email-code/complete', {
			method: 'POST',
			body: JSON.stringify({
				challenge_id: challengeId,
				code
			})
		}),

	completeTotpReauth: (code: string) =>
		accountFetch<{
			ok: boolean;
			reauth: {
				authenticated_at: number;
				expires_at: number;
				methods: string[];
			};
		}>('/api/account/reauth/totp/complete', {
			method: 'POST',
			body: JSON.stringify({ code })
		}),

	startIdentifierReplacement: (email: string) =>
		accountFetch<{ challenge_id: string; expires_in: number }>(
			'/api/account/identifier-replacements/start',
			{
				method: 'POST',
				body: JSON.stringify({ email })
			}
		),

	completeIdentifierReplacement: (challengeId: string, code: string, idempotencyKey: string) =>
		accountFetch<{ operation: IdentifierReplacementOperation }>(
			'/api/account/identifier-replacements/complete',
			{
				method: 'POST',
				headers: { 'Idempotency-Key': idempotencyKey },
				body: JSON.stringify({ challenge_id: challengeId, code })
			}
		),

	getIdentifierReplacement: (operationId: string) =>
		accountFetch<{ operation: IdentifierReplacementOperation }>(
			`/api/account/identifier-replacements/${encodeURIComponent(operationId)}`
		),

	getSessions: () => accountFetch<{ sessions: AccountSession[] }>('/api/account/sessions'),

	getDevices: () => accountFetch<{ devices: AccountDevice[] }>('/api/account/devices'),

	revokeSession: (id: string) =>
		accountFetch<{ ok: boolean; session: AccountSession }>(
			`/api/account/sessions/${encodeURIComponent(id)}`,
			{
				method: 'DELETE'
			}
		),

	getPasskeys: () =>
		accountFetch<{
			passkeys: AccountPasskey[];
			total: number;
			webauthn_signal?: WebAuthnCredentialSignal;
		}>('/api/account/passkeys'),

	createPasskeyOptions: (deviceName?: string) =>
		accountFetch<{ options: PublicKeyCredentialCreationOptionsJSON; challenge_id: string }>(
			'/api/account/passkeys/options',
			{
				method: 'POST',
				body: JSON.stringify({ ...(deviceName ? { device_name: deviceName } : {}) })
			}
		),

	completePasskeyRegistration: (
		challengeId: string,
		passkeyResponse: RegistrationResponseJSON,
		deviceName?: string
	) =>
		accountFetch<{
			ok: boolean;
			passkey: AccountPasskey;
			webauthn_signal?: WebAuthnCredentialSignal;
		}>('/api/account/passkeys/complete', {
			method: 'POST',
			body: JSON.stringify({
				challenge_id: challengeId,
				passkey_response: passkeyResponse,
				...(deviceName ? { device_name: deviceName } : {})
			})
		}),

	deletePasskey: (id: string) =>
		accountFetch<{
			ok: boolean;
			passkey: { id: string; deleted: boolean };
			webauthn_signal?: WebAuthnCredentialSignal;
		}>(`/api/account/passkeys/${encodeURIComponent(id)}`, {
			method: 'DELETE'
		}),

	getTotpCredentials: () =>
		accountFetch<{
			credentials: AccountTotpCredential[];
			total: number;
			backup_codes: {
				total: number;
				remaining: number;
			};
		}>('/api/account/totp'),

	createTotpOptions: (label?: string) =>
		accountFetch<{
			credential: AccountTotpCredential;
			secret: string;
			otpauth_uri: string;
			profile: AccountTotpProfile;
		}>('/api/account/totp/options', {
			method: 'POST',
			body: JSON.stringify({ ...(label ? { label } : {}) })
		}),

	activateTotpCredential: (credentialId: string, code: string) =>
		accountFetch<{
			ok: boolean;
			credential: AccountTotpCredential;
			backup_codes: string[];
		}>('/api/account/totp/activate', {
			method: 'POST',
			body: JSON.stringify({ credential_id: credentialId, code })
		}),

	renameTotpCredential: (id: string, label: string) =>
		accountFetch<{ credential: AccountTotpCredential }>(
			`/api/account/totp/${encodeURIComponent(id)}`,
			{
				method: 'PATCH',
				body: JSON.stringify({ label })
			}
		),

	deleteTotpCredential: (id: string, proof: { code?: string; backup_code?: string } = {}) =>
		accountFetch<{
			ok: boolean;
			credential: { id: string; deleted: boolean };
		}>(`/api/account/totp/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			body: JSON.stringify(proof)
		}),

	regenerateTotpBackupCodes: (code?: string) =>
		accountFetch<{ ok: boolean; backup_codes: string[] }>(
			'/api/account/totp/backup-codes/regenerate',
			{
				method: 'POST',
				body: JSON.stringify({ ...(code ? { code } : {}) })
			}
		),

	getOperations: (cursor?: string) =>
		accountFetch<{
			operations: AccountOperation[];
			pagination?: { mode: 'cursor'; has_more: boolean; next_cursor: string | null };
		}>(`/api/account/operations?limit=20${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`),

	getConsents: (locale?: string) =>
		accountFetch<{ consents: AccountConsent[]; total: number }>('/api/account/consents', {
			headers: locale ? { 'Accept-Language': locale.replace('_', '-') } : undefined
		}),

	/** Withdraws the consent to an OIDC service (ends the tokens issued under it). */
	withdrawOAuthClientConsent: (clientId: string) =>
		accountFetch<{ withdrawn: true }>(
			`/api/account/consents/oauth-client?client_id=${encodeURIComponent(clientId)}`,
			{ method: 'DELETE' }
		),

	withdrawSamlSpConsent: (spEntityId: string) =>
		accountFetch<{ withdrawn: true }>(
			`/api/account/consents/saml-sp?sp_entity_id=${encodeURIComponent(spEntityId)}`,
			{ method: 'DELETE' }
		),

	withdrawStatementConsent: (statementId: string) =>
		accountFetch<{ withdrawn: true }>(
			`/api/account/consents/statements/${encodeURIComponent(statementId)}`,
			{ method: 'DELETE' }
		),

	// Linked external accounts (served by the external identity bridge).
	getLinkedIdentities: () =>
		accountFetch<{ identities: AccountLinkedIdentity[] }>('/api/external/links'),

	/** Starts linking: the browser goes to `authorization_url` and returns to the account page. */
	startLinkIdentity: (providerId: string) =>
		accountFetch<{ authorization_url: string }>('/api/external/links', {
			method: 'POST',
			body: JSON.stringify({ provider_id: providerId })
		}),

	unlinkIdentity: (id: string) =>
		accountFetch<{ success: boolean; cleanup_pending: boolean }>(
			`/api/external/links/${encodeURIComponent(id)}`,
			{ method: 'DELETE' }
		)
};
