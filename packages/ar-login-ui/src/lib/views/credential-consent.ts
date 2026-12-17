/**
 * What the identity credential's consent screen draws (`/auth/consent` with `protocol:
 * 'credential'`): the wallet, the issuer, the claims that would be issued with their values, and
 * the reason when there is nothing to approve. The values are the user's own, shown only here.
 */

export interface CredentialConsentClaim {
	/** `given_name`, `family_name`, `email` or `birthdate`. */
	name: string;
	/** The value that would be issued; absent when the claim is not included. */
	value?: string;
	included: boolean;
}

export type CredentialConsentRefusal =
	| 'no_claims'
	| 'not_eligible'
	| 'claims_changed'
	| 'unavailable';

export interface CredentialConsentData {
	wallet_name: string;
	/** The issuer's URL. */
	issuer: string;
	claims: CredentialConsentClaim[];
	validity_days: number;
	/** Proof the values were shown; returned with the approval. Absent with a refusal. */
	presentation_key?: string;
	refusal?: CredentialConsentRefusal;
}

const CLAIM_NAMES = ['given_name', 'family_name', 'email', 'birthdate'] as const;
export type CredentialClaimName = (typeof CLAIM_NAMES)[number];

export function isCredentialClaimName(name: string): name is CredentialClaimName {
	return (CLAIM_NAMES as readonly string[]).includes(name);
}

/** The issuer as a person reads it: its host, or the text as given when it is not a URL. */
export function issuerDisplayName(issuer: string): string {
	try {
		return new URL(issuer).host || issuer;
	} catch {
		return issuer;
	}
}
