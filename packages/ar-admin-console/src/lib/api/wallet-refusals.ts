/**
 * The record of wallet attestations this tenant refused, a diagnostic for adding a wallet type to
 * the allowlist.
 *
 *   GET    /api/admin/me/wallet-credentials/refusals          the record
 *   POST   /api/admin/me/wallet-credentials/refusals/capture  record for the next minutes
 *   DELETE /api/admin/me/wallet-credentials/refusals          stop and forget
 *
 * Everything in the record is what an unauthenticated request said about itself: it is shown as
 * text and never acted on. Like the wallet credential calls beside it, the server serves it for
 * the administrator's home tenant (no tenant header), where the wallet of the Keyring page is
 * refused, and asks for the settings permission.
 */
import { adminFetch } from '#lib/api/admin-request.js';
import { ApiError, errorFromResponse } from '#lib/api/api-error.js';

const API_BASE_URL = import.meta.env.PUBLIC_API_BASE_URL || '';
const PATH = '/api/admin/me/wallet-credentials/refusals';

export interface WalletRefusalCertificate {
	sha256: string;
	/** Base64 DER, as the allowlist takes a root. */
	certificate: string;
	subjectCommonNames: string[];
	isCA: boolean;
	selfIssued: boolean;
	/** Epoch seconds. */
	notAfter: number;
}

export interface WalletRefusal {
	/** Epoch ms. */
	at: number;
	reason: string;
	clientId: string;
	redirectUri?: string;
	userAgent?: string;
	attestation?: {
		iss?: string;
		sub?: string;
		x5cCount: number;
		certificates: WalletRefusalCertificate[];
	};
}

export interface WalletRefusalLog {
	/** Whether this administrator may start recording and clear the record. */
	canManage: boolean;
	capturing: boolean;
	/** Epoch ms; 0 when no window was opened. */
	captureUntil: number;
	items: WalletRefusal[];
}

export interface WalletRefusalClient {
	get(): Promise<WalletRefusalLog>;
	startCapture(): Promise<WalletRefusalLog>;
	clear(): Promise<WalletRefusalLog>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const optionalText = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function parseCertificate(value: unknown): WalletRefusalCertificate | null {
	if (
		!isRecord(value) ||
		typeof value.sha256 !== 'string' ||
		typeof value.certificate !== 'string' ||
		typeof value.not_after !== 'number'
	) {
		return null;
	}
	return {
		sha256: value.sha256,
		certificate: value.certificate,
		subjectCommonNames: Array.isArray(value.subject_common_names)
			? value.subject_common_names.filter((name): name is string => typeof name === 'string')
			: [],
		isCA: value.is_ca === true,
		selfIssued: value.self_issued === true,
		notAfter: value.not_after
	};
}

function parseItem(value: unknown): WalletRefusal | null {
	if (
		!isRecord(value) ||
		typeof value.at !== 'number' ||
		typeof value.reason !== 'string' ||
		typeof value.client_id !== 'string'
	) {
		return null;
	}
	const redirectUri = optionalText(value.redirect_uri);
	const userAgent = optionalText(value.user_agent);
	const attestation = isRecord(value.attestation) ? value.attestation : null;
	const iss = optionalText(attestation?.iss);
	const sub = optionalText(attestation?.sub);
	return {
		at: value.at,
		reason: value.reason,
		clientId: value.client_id,
		...(redirectUri ? { redirectUri } : {}),
		...(userAgent ? { userAgent } : {}),
		...(attestation
			? {
					attestation: {
						...(iss ? { iss } : {}),
						...(sub ? { sub } : {}),
						x5cCount: typeof attestation.x5c_count === 'number' ? attestation.x5c_count : 0,
						certificates: (Array.isArray(attestation.certificates) ? attestation.certificates : [])
							.map(parseCertificate)
							.filter((certificate) => certificate !== null)
					}
				}
			: {})
	};
}

/** A body that is not the record is an error; an item that is not readable is left out. */
export function parseWalletRefusalLog(body: unknown): WalletRefusalLog {
	if (!isRecord(body) || !Array.isArray(body.items)) throw new Error('invalid_response');
	return {
		canManage: body.can_manage === true,
		capturing: body.capturing === true,
		captureUntil: typeof body.capture_until === 'number' ? body.capture_until : 0,
		items: body.items.map(parseItem).filter((item) => item !== null)
	};
}

async function call(path: string, method: 'GET' | 'POST' | 'DELETE'): Promise<WalletRefusalLog> {
	const response = await adminFetch(`${API_BASE_URL}${path}`, {
		method,
		credentials: 'include',
		skipTenantHeader: true
	});
	if (!response.ok) throw await errorFromResponse(response);
	return parseWalletRefusalLog(await response.json().catch(() => null));
}

/** The record is not this administrator's to see (any more): signed out, or without the permission. */
export function isWalletRefusalAccessError(error: unknown): boolean {
	return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export const httpWalletRefusals: WalletRefusalClient = {
	get: () => call(PATH, 'GET'),
	startCapture: () => call(`${PATH}/capture`, 'POST'),
	clear: () => call(PATH, 'DELETE')
};

/** What "Copy" and "Download" hand over: the record as the allowlist's fields name things. */
export function walletRefusalLogExport(log: WalletRefusalLog): string {
	return JSON.stringify(
		log.items.map((item) => ({
			at: new Date(item.at).toISOString(),
			reason: item.reason,
			clientId: item.clientId,
			redirectUri: item.redirectUri ?? null,
			userAgent: item.userAgent ?? null,
			attestationIssuer: item.attestation?.iss ?? null,
			attestationSubject: item.attestation?.sub ?? null,
			x5cCount: item.attestation?.x5cCount ?? 0,
			certificates: (item.attestation?.certificates ?? []).map((certificate) => ({
				subjectCommonNames: certificate.subjectCommonNames,
				isCA: certificate.isCA,
				selfIssued: certificate.selfIssued,
				notAfter: new Date(certificate.notAfter * 1000).toISOString(),
				sha256: certificate.sha256,
				certificate: certificate.certificate
			}))
		})),
		null,
		2
	);
}
