/**
 * The tenant's credential issuance settings (`/api/admin/credential-issuance/…`):
 *
 *   end-user       whether end users may be issued the identity credential, which roles may,
 *                  and the weakest key storage a wallet may use
 *   pre-authorized the `/vci` pre-authorized issuance switch (off by default, not HAIP)
 *   end-user/wallets, end-user/revoke-by-wallet
 *                  the wallet types that hold end-user credentials, and revoking all of one
 *
 * A save is a compare-and-swap on the revision it was made against (`expected_revision`): a 409
 * says someone else saved first. Saves and the bulk revoke take an L2 step-up, met by
 * `withStepUp` (the operation is repeated once with the receipt).
 */
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { adminFetch, API_BASE_URL } from './admin-request';
import { ApiError, errorFromResponse } from './api-error';
import type { SettingsClient } from './settings';

/** Weakest first, as the API lists them. */
export const KEY_STORAGE_LEVELS = [
	'iso_18045_basic',
	'iso_18045_enhanced-basic',
	'iso_18045_moderate',
	'iso_18045_high'
] as const;
export type KeyStorageLevel = (typeof KEY_STORAGE_LEVELS)[number];

export const DEFAULT_KEY_STORAGE: KeyStorageLevel = 'iso_18045_high';

/** The most roles the API takes. */
export const END_USER_ISSUANCE_MAX_ROLES = 100;

export interface AllowedRole {
	id: string;
	/** Null when the role no longer exists. */
	name: string | null;
}

export interface EndUserIssuance {
	/** 0: never saved (the defaults are shown). */
	revision: number;
	enabled: boolean;
	/** Empty: no role restriction, every eligible user. */
	allowedRoles: AllowedRole[];
	minimumKeyStorage: KeyStorageLevel;
	/** Epoch seconds. */
	updatedAt: number | null;
	updatedBy: string | null;
}

export interface EndUserIssuanceInput {
	enabled: boolean;
	allowedRoleIds: string[];
	minimumKeyStorage: KeyStorageLevel;
}

export interface PreAuthorizedIssuance {
	revision: number;
	enabled: boolean;
	updatedAt: number | null;
	updatedBy: string | null;
}

export interface IssuedWallet {
	clientId: string;
	credentialCount: number;
}

/** The wallets as listed at `asOf`: a revocation is confirmed against, and bound to, that time. */
export interface WalletListing {
	/** ISO date-time of the listing. */
	asOf: string;
	wallets: IssuedWallet[];
}

/** The save went through but the setting could not be read back (500 `setting_saved_unreadable`). */
export function isSavedUnreadable(failure: unknown): boolean {
	return (
		failure instanceof ApiError &&
		failure.status === 500 &&
		failure.code === 'setting_saved_unreadable'
	);
}

export interface WalletRevocation {
	operationId: string;
	clientId: string;
	/** Epoch seconds: credentials issued up to then are revoked. */
	/** ISO 8601 date-time the target set was fixed at. */
	baseTime: string;
	credentialCount: number;
}

export interface CredentialIssuanceClient {
	/** Throws ApiError 503 when the setting cannot be read. */
	getEndUser(signal?: AbortSignal): Promise<EndUserIssuance>;
	/** 409 (ConflictError): the setting changed since `expectedRevision`. */
	putEndUser(expectedRevision: number, input: EndUserIssuanceInput): Promise<EndUserIssuance>;
	getPreAuthorized(signal?: AbortSignal): Promise<PreAuthorizedIssuance>;
	putPreAuthorized(expectedRevision: number, enabled: boolean): Promise<PreAuthorizedIssuance>;
	listWallets(signal?: AbortSignal): Promise<WalletListing>;
	/** Queued: a worker revokes within minutes. It cannot be undone. */
	revokeByWallet(clientId: string, baseTime: string): Promise<WalletRevocation>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number =>
	typeof value === 'number' && Number.isFinite(value) ? value : 0;
const optionalNumber = (value: unknown): number | null =>
	typeof value === 'number' && Number.isFinite(value) ? value : null;
const optionalText = (value: unknown): string | null =>
	typeof value === 'string' && value ? value : null;

export function isKeyStorageLevel(value: unknown): value is KeyStorageLevel {
	return (KEY_STORAGE_LEVELS as readonly unknown[]).includes(value);
}

export function endUserIssuanceFromBody(body: unknown): EndUserIssuance {
	const row = record(body);
	return {
		revision: count(row.revision),
		enabled: row.enabled === true,
		allowedRoles: (Array.isArray(row.allowed_roles) ? row.allowed_roles : [])
			.map(record)
			.filter((role) => text(role.id))
			.map((role) => ({ id: text(role.id), name: optionalText(role.name) })),
		minimumKeyStorage: isKeyStorageLevel(row.minimum_key_storage)
			? row.minimum_key_storage
			: DEFAULT_KEY_STORAGE,
		updatedAt: optionalNumber(row.updated_at),
		updatedBy: optionalText(row.updated_by)
	};
}

export function preAuthorizedFromBody(body: unknown): PreAuthorizedIssuance {
	const row = record(body);
	return {
		revision: count(row.revision),
		enabled: row.enabled === true,
		updatedAt: optionalNumber(row.updated_at),
		updatedBy: optionalText(row.updated_by)
	};
}

async function readJson(response: Response): Promise<unknown> {
	if (!response.ok) throw await errorFromResponse(response);
	return response.json().catch(() => ({}));
}

export function httpCredentialIssuance(tenantId: string): CredentialIssuanceClient {
	const base = `${API_BASE_URL}/api/admin/credential-issuance`;
	const write = (url: string, method: 'PUT' | 'POST', body: unknown, operation: string) =>
		withStepUp(
			async (receipt) =>
				readJson(
					await adminFetch(url, {
						method,
						tenantId,
						headers: stepUpHeaders(receipt),
						includeJsonContentType: true,
						body: JSON.stringify(body)
					})
				),
			undefined,
			{ tenantId, operation }
		);

	return {
		async getEndUser(signal) {
			return endUserIssuanceFromBody(
				await readJson(await adminFetch(`${base}/end-user`, { signal, tenantId }))
			);
		},
		async putEndUser(expectedRevision, input) {
			return endUserIssuanceFromBody(
				await write(
					`${base}/end-user`,
					'PUT',
					{
						expected_revision: expectedRevision,
						enabled: input.enabled,
						allowed_role_ids: input.allowedRoleIds,
						minimum_key_storage: input.minimumKeyStorage
					},
					'end_user_issuance.update'
				)
			);
		},
		async getPreAuthorized(signal) {
			return preAuthorizedFromBody(
				await readJson(await adminFetch(`${base}/pre-authorized`, { signal, tenantId }))
			);
		},
		async putPreAuthorized(expectedRevision, enabled) {
			return preAuthorizedFromBody(
				await write(
					`${base}/pre-authorized`,
					'PUT',
					{ expected_revision: expectedRevision, enabled },
					'pre_authorized_issuance.update'
				)
			);
		},
		async listWallets(signal) {
			const body = record(
				await readJson(await adminFetch(`${base}/end-user/wallets`, { signal, tenantId }))
			);
			return {
				asOf: text(body.as_of),
				wallets: (Array.isArray(body.wallets) ? body.wallets : [])
					.map(record)
					.filter((wallet) => text(wallet.client_id))
					.map((wallet) => ({
						clientId: text(wallet.client_id),
						credentialCount: count(wallet.credential_count)
					}))
			};
		},
		async revokeByWallet(clientId, baseTime) {
			const body = record(
				await write(
					`${base}/end-user/revoke-by-wallet`,
					'POST',
					{ client_id: clientId, base_time: baseTime },
					'end_user_credentials.revoke_by_wallet'
				)
			);
			return {
				operationId: text(body.operation_id),
				clientId: text(body.client_id) || clientId,
				baseTime: typeof body.base_time === 'string' ? body.base_time : '',
				credentialCount: count(body.credential_count)
			};
		}
	};
}

/**
 * Whether the tenant's FAPI setting (`security.fapi_enabled`) is on, read from the Settings API.
 * Null when it cannot be read: the page then shows the guidance without claiming either way.
 */
export async function readFapiEnabled(
	settings: SettingsClient,
	tenantId: string,
	signal?: AbortSignal
): Promise<boolean | null> {
	try {
		const result = await settings.get({ level: 'tenant', tenantId }, 'security', signal);
		const value = result.values['security.fapi_enabled'];
		return typeof value === 'boolean' ? value : null;
	} catch {
		return null;
	}
}
