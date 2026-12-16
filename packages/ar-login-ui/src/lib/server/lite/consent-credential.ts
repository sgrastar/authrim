/**
 * The identity credential's consent answer (`protocol: 'credential'`) as the lite consent page
 * reads it: checked field by field, drawn in full or not at all.
 */
import {
	isCredentialClaimName,
	type CredentialConsentRefusal
} from '#lib/views/credential-consent.js';

export interface LiteCredentialClaim {
	name: 'given_name' | 'family_name' | 'email' | 'birthdate';
	value: string | null;
	included: boolean;
}

export interface LiteCredentialView {
	walletName: string;
	issuer: string;
	claims: LiteCredentialClaim[];
	validityDays: number;
	/** Proof the values were shown (returned with the approval); null with a refusal. */
	presentationKey: string | null;
	refusal: CredentialConsentRefusal | null;
}

const REFUSALS: readonly string[] = ['no_claims', 'not_eligible', 'claims_changed', 'unavailable'];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string | null {
	return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

/** Null when the answer is not a credential consent the page can draw in full. */
export function readLiteCredential(raw: unknown): LiteCredentialView | null {
	if (!isRecord(raw) || !Array.isArray(raw.claims) || raw.claims.length > 8) return null;
	const walletName = boundedText(raw.wallet_name, 200);
	const issuer = boundedText(raw.issuer, 2048);
	const days = raw.validity_days;
	if (
		!walletName ||
		!issuer ||
		typeof days !== 'number' ||
		!Number.isSafeInteger(days) ||
		days < 1
	) {
		return null;
	}
	let refusal: CredentialConsentRefusal | null = null;
	if (raw.refusal !== undefined) {
		if (typeof raw.refusal !== 'string' || !REFUSALS.includes(raw.refusal)) return null;
		refusal = raw.refusal as CredentialConsentRefusal;
	}
	const claims: LiteCredentialClaim[] = [];
	const seen = new Set<string>();
	for (const entry of raw.claims) {
		if (!isRecord(entry) || typeof entry.name !== 'string' || !isCredentialClaimName(entry.name)) {
			return null;
		}
		if (seen.has(entry.name) || typeof entry.included !== 'boolean') return null;
		seen.add(entry.name);
		const value = entry.included ? boundedText(entry.value, 500) : null;
		// An included claim is drawn with its value, or the consent is not drawn.
		if (entry.included && value === null) return null;
		claims.push({ name: entry.name, value, included: entry.included });
	}
	// The key comes with the values and only with them.
	const presentationKey = boundedText(raw.presentation_key, 256);
	if (raw.presentation_key !== undefined && presentationKey === null) return null;
	if ((refusal === null) === (presentationKey === null)) return null;
	// Something to approve has claims; a refusal has none.
	if ((refusal === null) === (claims.length === 0)) return null;
	return { walletName, issuer, claims, validityDays: days, presentationKey, refusal };
}
