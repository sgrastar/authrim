/**
 * The signed-in administrator's own wallet credential (Authrim Keyring).
 *
 *   POST /api/admin/me/wallet-credentials/haip-offer      issuer-initiated offer for a HAIP wallet
 *                                                         (`haip-vci://`, nothing secret, not stored)
 *   GET  /api/admin/me/wallet-credentials                 the admin's own credentials (and which
 *                                                         carry a second-factor key)
 *   POST /api/admin/me/wallet-credentials/:id/revoke      revoke one (fresh sign-in required)
 *
 * The HAIP offer carries no secret and is not stored; this module never logs it and the caller
 * keeps it in memory only. (Pre-authorized offers with a transaction code no longer exist.)
 */
import { isFreshAuthRequired } from '#lib/api/admin-reauth.js';
import { adminFetch } from '#lib/api/admin-request.js';
import { stepUpHeaders, stepUpRequired, withStepUp } from '#lib/api/admin-step-up.js';
import { ApiError, errorFromResponse, isReleasePauseCode } from '#lib/api/api-error.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

const API_BASE_URL = import.meta.env.PUBLIC_API_BASE_URL || '';

/** An issuer-initiated offer for a HAIP wallet. It carries no secret and nothing is stored. */
export interface HaipOffer {
	/** `haip-vci://?credential_offer=…`: opened on the phone itself, or drawn as a QR code. */
	credentialOffer: string;
}

export type WalletCredentialStatus = 'active' | 'suspended' | 'revoked';

/** One of the signed-in admin's own credentials. */
export interface WalletCredential {
	id: string;
	status: WalletCredentialStatus;
	/** Milliseconds since the epoch. */
	issuedAt: number;
	/** Milliseconds since the epoch; null when unknown. */
	expiresAt: number | null;
	/** base64url RFC 7638 thumbprint of the holder key; absent for older credentials. */
	holderKeyThumbprint?: string;
	/**
	 * Whether the holder key is one of the admin's active second factors. Revoking such a
	 * credential also revokes that factor, even when a renewed credential shares the key.
	 */
	secondFactor: boolean;
}

const CREDENTIAL_STATUSES: ReadonlySet<string> = new Set<WalletCredentialStatus>([
	'active',
	'suspended',
	'revoked'
]);

export const FRESH_AUTH_REQUIRED = 'wallet_credential_fresh_auth_required';
export const NOT_ELIGIBLE = 'wallet_credential_not_eligible';
export const HAIP_NOT_CONFIGURED = 'wallet_credential_haip_not_configured';
export const WALLET_UNAVAILABLE = 'wallet_credential_unavailable';
/** Only this scheme is ever handed to a link or a QR code. */
const HAIP_SCHEME = 'haip-vci://';

/** A failed wallet-credential call. `code` is the API's error code, or a local one. */
export class WalletCredentialError extends Error {
	constructor(
		public code: string,
		public status: number,
		message = code
	) {
		super(message);
		this.name = 'WalletCredentialError';
	}
}

/** What the page needs; the real client and test doubles both implement it. */
export interface WalletCredentialsClient {
	/** Absent in clients that cannot offer the HAIP flow; the page then does not show it. */
	createHaipOffer?(): Promise<HaipOffer>;
}

/** Listing and revoking the admin's credentials (the Keyring page's credential list). */
export interface WalletCredentialManager {
	listCredentials(): Promise<WalletCredential[]>;
	/** Revoking twice is fine: the server answers 200 again. */
	revokeCredential(credentialId: string): Promise<void>;
}

async function errorFrom(response: Response): Promise<WalletCredentialError> {
	const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
	const code = typeof body?.error === 'string' && body.error ? body.error : '';
	if (code) return new WalletCredentialError(code, response.status);
	if (response.status === 404) return new WalletCredentialError('not_found', 404);
	if (response.status === 503) return new WalletCredentialError('vc_unavailable', 503);
	return new WalletCredentialError(`http_${response.status}`, response.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function parseHaipOffer(body: unknown): HaipOffer {
	if (
		!isRecord(body) ||
		typeof body.credentialOffer !== 'string' ||
		!body.credentialOffer.startsWith(HAIP_SCHEME)
	) {
		throw new WalletCredentialError('invalid_response', 200);
	}
	return { credentialOffer: body.credentialOffer };
}

function parseCredentials(body: unknown): WalletCredential[] {
	if (!isRecord(body) || !Array.isArray(body.items)) {
		throw new WalletCredentialError('invalid_response', 200);
	}
	return body.items.map((item): WalletCredential => {
		if (
			!isRecord(item) ||
			typeof item.id !== 'string' ||
			typeof item.status !== 'string' ||
			!CREDENTIAL_STATUSES.has(item.status) ||
			typeof item.issuedAt !== 'number' ||
			!(item.expiresAt === null || typeof item.expiresAt === 'number')
		) {
			throw new WalletCredentialError('invalid_response', 200);
		}
		return {
			id: item.id,
			status: item.status as WalletCredentialStatus,
			issuedAt: item.issuedAt,
			expiresAt: item.expiresAt,
			...(typeof item.holderKeyThumbprint === 'string'
				? { holderKeyThumbprint: item.holderKeyThumbprint }
				: {}),
			secondFactor: item.secondFactor === true
		};
	});
}

/**
 * These endpoints are the signed-in administrator's own: the server accepts them only on a session
 * of the administrator's home tenant. The tenant the console is looking at is not sent, or an
 * admin looking at another tenant is refused (`wallet_credential_home_session_required`).
 */
export const httpWalletCredentials: WalletCredentialsClient & WalletCredentialManager = {
	async listCredentials() {
		const response = await adminFetch(`${API_BASE_URL}/api/admin/me/wallet-credentials`, {
			credentials: 'include',
			skipTenantHeader: true
		});
		if (!response.ok) throw await errorFrom(response);
		return parseCredentials(await response.json().catch(() => null));
	},

	async revokeCredential(credentialId) {
		// Revoking an admin credential is an L2 operation: the step-up runs here and the request is
		// repeated with the receipt. Other refusals keep their wallet error codes.
		try {
			await withStepUp(async (receipt) => {
				const response = await adminFetch(
					`${API_BASE_URL}/api/admin/me/wallet-credentials/${encodeURIComponent(credentialId)}/revoke`,
					{
						method: 'POST',
						credentials: 'include',
						headers: stepUpHeaders(receipt),
						skipTenantHeader: true
					}
				);
				if (response.ok) return;
				if (response.status === 403) {
					const error = await errorFromResponse(response.clone());
					if (stepUpRequired(error) || isFreshAuthRequired(error)) throw error;
				}
				throw await errorFrom(response);
			});
		} catch (error) {
			// A refusal that survived the step-up keeps the wallet error contract of the page.
			if (error instanceof ApiError) throw new WalletCredentialError(error.code, error.status);
			throw error;
		}
	},

	async createHaipOffer() {
		const response = await adminFetch(
			`${API_BASE_URL}/api/admin/me/wallet-credentials/haip-offer`,
			{ method: 'POST', credentials: 'include', skipTenantHeader: true }
		);
		if (!response.ok) throw await errorFrom(response);
		return parseHaipOffer(await response.json().catch(() => null));
	}
};

/** Message key for a failed offer request. */
export function walletCredentialErrorKey(error: unknown): MessageKey {
	if (error instanceof WalletCredentialError) {
		if (isReleasePauseCode(error.code)) return 'common.releasePaused';
		switch (error.code) {
			case FRESH_AUTH_REQUIRED:
				return 'keyring.error.freshAuth';
			case NOT_ELIGIBLE:
				return 'keyring.error.notEligible';
			case 'vc_unavailable':
			case WALLET_UNAVAILABLE:
				return 'keyring.error.unavailable';
			case HAIP_NOT_CONFIGURED:
				return 'keyring.haip.notConfigured';
		}
	}
	return 'keyring.error.generic';
}

/** Message key for a failed revocation or credential list. */
export function revokeErrorKey(error: unknown): MessageKey {
	if (error instanceof WalletCredentialError) {
		if (error.code === FRESH_AUTH_REQUIRED) return 'keyring.error.freshAuth';
		// Before the 503 below: paused for an update is not another operation under way.
		if (isReleasePauseCode(error.code)) return 'common.releasePaused';
		if (error.status === 503) return 'keyring.credentials.error.busy';
	}
	return 'keyring.error.generic';
}
