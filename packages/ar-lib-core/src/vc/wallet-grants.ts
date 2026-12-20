/**
 * The wallet grants: which scope a wallet (an attestation-authenticated client) may be given, for
 * which kind of person, and for which purpose. One table; every place that used to say "the wallet
 * scope" reads a view of it, so a scope cannot be added to one place and forgotten in another.
 *
 * Two views matter:
 *
 *  - ALL wallet scopes: scopes only a wallet may ask for. An ordinary client is refused every one of
 *    them, enabled or not (PAR, `/authorize`, the token endpoint).
 *  - ENABLED wallet scopes: what a wallet may be granted now. The administrator credential is always
 *    enabled; the end-user identity credential only while end-user HAIP issuance is available.
 *
 * Kept free of the allowlist, the audit log and the attestation verifier so the client lookup can
 * import it (see `wallet-allowlist-read.ts`).
 */

import { parseScopeList } from '../utils/client-scopes';
import { ADMIN_CREDENTIAL_CONFIGURATION_ID } from '../types/vc-service';
import {
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  isEndUserHaipIssuanceAvailable,
} from './credential-issuance-settings';

export const ADMIN_CREDENTIAL_SCOPE = 'authrim_admin_credential' as const;
export const IDENTITY_CREDENTIAL_SCOPE = 'authrim_identity_credential' as const;
export const MDL_CREDENTIAL_CONFIGURATION_ID = 'org.iso.18013.5.1.mDL' as const;
export const MDL_CREDENTIAL_SCOPE = 'authrim_mdl_credential' as const;

/** What an authorization code (and the token made from it) is for. */
export type WalletGrantPurpose = 'admin_credential' | 'end_user_identity_credential';
/** Whose sign-in produced the grant (the authorization code's subject type). */
export type WalletGrantSubjectType = 'admin_user' | 'end_user';

export interface WalletGrantCombination {
  scope:
    | typeof ADMIN_CREDENTIAL_SCOPE
    | typeof IDENTITY_CREDENTIAL_SCOPE
    | typeof MDL_CREDENTIAL_SCOPE;
  subjectType: WalletGrantSubjectType;
  purpose: WalletGrantPurpose;
  configurationId: string;
}

/** Every combination that exists, enabled or not. */
export const ALL_WALLET_GRANTS: readonly WalletGrantCombination[] = Object.freeze([
  Object.freeze({
    scope: ADMIN_CREDENTIAL_SCOPE,
    subjectType: 'admin_user',
    purpose: 'admin_credential',
    configurationId: ADMIN_CREDENTIAL_CONFIGURATION_ID,
  } as const),
  Object.freeze({
    scope: IDENTITY_CREDENTIAL_SCOPE,
    subjectType: 'end_user',
    purpose: 'end_user_identity_credential',
    configurationId: IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  } as const),
  Object.freeze({
    scope: MDL_CREDENTIAL_SCOPE,
    subjectType: 'end_user',
    purpose: 'end_user_identity_credential',
    configurationId: MDL_CREDENTIAL_CONFIGURATION_ID,
  } as const),
]);

export interface WalletGrantOptions {
  /** Overrides whether end-user issuance counts as available (tests); default: the constant. */
  endUserAvailable?: boolean;
}

/** The combinations a wallet may be granted now. */
export function enabledWalletGrants(options: WalletGrantOptions = {}): WalletGrantCombination[] {
  const endUserAvailable = options.endUserAvailable ?? isEndUserHaipIssuanceAvailable();
  return ALL_WALLET_GRANTS.filter(
    (grant) => grant.purpose === 'admin_credential' || endUserAvailable
  );
}

/** Every scope only a wallet may ask for (the scopes an ordinary client is refused). */
export function allWalletOnlyScopes(): string[] {
  return ALL_WALLET_GRANTS.map((grant) => grant.scope);
}

/** The scopes a wallet may be granted now. */
export function enabledWalletScopes(options: WalletGrantOptions = {}): string[] {
  return enabledWalletGrants(options).map((grant) => grant.scope);
}

/** Whether `scope` (one scope value) is reserved for wallets, enabled or not. */
export function isWalletOnlyScope(scope: string): boolean {
  return ALL_WALLET_GRANTS.some((grant) => grant.scope === scope);
}

/**
 * Whether a scope string (or list) contains any wallet-only scope. Split like every other scope
 * parser (any whitespace, `parseScopeList`), so a tab or newline cannot hide one.
 */
export function includesWalletOnlyScope(scope: string | readonly string[] | undefined): boolean {
  // A list is re-split too: an entry such as 'openid<TAB>wallet_scope' is two scopes downstream.
  const joined = typeof scope === 'string' || scope === undefined ? scope : scope.join(' ');
  return parseScopeList(joined).some((value) => isWalletOnlyScope(value));
}

/**
 * The enabled combination a code with exactly this one scope belongs to. Undefined for no scope,
 * several scopes, a scope that is not a wallet scope, and one that is not enabled.
 */
export function walletGrantForScope(
  scope: string | undefined,
  options: WalletGrantOptions = {}
): WalletGrantCombination | undefined {
  const scopes = (scope ?? '').split(' ').filter(Boolean);
  if (scopes.length !== 1) return undefined;
  return enabledWalletGrants(options).find((grant) => grant.scope === scopes[0]);
}

/**
 * Whether a wallet's scope list respects the exclusivity of the identity scope: it is only ever
 * asked for alone. A list without the identity scope passes (the administrator scope keeps the
 * behaviour it always had); a list with it passes only when it is that one scope.
 */
export function walletScopesAreExclusive(scope: string | readonly string[] | undefined): boolean {
  const joined = typeof scope === 'string' || scope === undefined ? scope : scope.join(' ');
  const scopes = parseScopeList(joined);
  if (!scopes.includes(IDENTITY_CREDENTIAL_SCOPE) && !scopes.includes(MDL_CREDENTIAL_SCOPE)) {
    return true;
  }
  return scopes.length === 1;
}

/** The combination a credential configuration is issued under (enabled or not). */
export function walletGrantForConfigurationId(
  configurationId: string
): WalletGrantCombination | undefined {
  return ALL_WALLET_GRANTS.find((grant) => grant.configurationId === configurationId);
}

export function isWalletGrantPurpose(value: unknown): value is WalletGrantPurpose {
  return ALL_WALLET_GRANTS.some((grant) => grant.purpose === value);
}

export function isWalletGrantSubjectType(value: unknown): value is WalletGrantSubjectType {
  return ALL_WALLET_GRANTS.some((grant) => grant.subjectType === value);
}

/** The names of the access token claims that carry the grant (reserved: rules cannot set them). */
export const WALLET_GRANT_PURPOSE_CLAIM = 'authrim_grant_purpose';
export const WALLET_GRANT_SUBJECT_TYPE_CLAIM = 'authrim_grant_subject_type';

/**
 * The access token claim that carries what the end user consented to (identity purpose only): the
 * credential endpoint cannot read the authorization code, so the grant details travel in the
 * signed, DPoP-bound token (1C, E2). Reserved: rules cannot set it.
 */
export const WALLET_GRANT_END_USER_CLAIM = 'authrim_end_user_grant';

/**
 * What the token carries of an end user's consent. The digest is keyed, so the token reveals no
 * claim value; the claim names are not carried (the digest covers the whole claim set present at
 * consent, and issuance refuses on any difference).
 */
export interface EndUserGrantClaim {
  consentId: string;
  claimsDigest: string;
  claimsDigestKeyGeneration: number;
  policyRevision: number;
  walletInstanceKeyThumbprint: string;
}

const END_USER_GRANT_FIELDS = [
  'consent_id',
  'claims_digest',
  'claims_digest_key_generation',
  'policy_revision',
  'wallet_instance_key_thumbprint',
] as const;
const CLAIMS_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const INSTANCE_KEY_THUMBPRINT_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const MAX_CONSENT_ID_LENGTH = 256;

/** The token claim for a grant (the inverse of `parseEndUserGrantClaim`). */
export function endUserGrantClaimValue(grant: EndUserGrantClaim): Record<string, string | number> {
  return {
    consent_id: grant.consentId,
    claims_digest: grant.claimsDigest,
    claims_digest_key_generation: grant.claimsDigestKeyGeneration,
    policy_revision: grant.policyRevision,
    wallet_instance_key_thumbprint: grant.walletInstanceKeyThumbprint,
  };
}

/**
 * Strict read of the claim: exactly the five fields with the expected types, nothing else.
 * Returns undefined for anything else (a missing field, a wrong type, an unknown field, a
 * generation or revision that is not a positive safe integer, an empty or malformed digest).
 */
export function parseEndUserGrantClaim(value: unknown): EndUserGrantClaim | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== END_USER_GRANT_FIELDS.length ||
    !END_USER_GRANT_FIELDS.every((field) => keys.includes(field))
  ) {
    return undefined;
  }
  const consentId = record.consent_id;
  const digest = record.claims_digest;
  const generation = record.claims_digest_key_generation;
  const revision = record.policy_revision;
  const thumbprint = record.wallet_instance_key_thumbprint;
  if (
    typeof consentId !== 'string' ||
    consentId.length === 0 ||
    consentId.length > MAX_CONSENT_ID_LENGTH ||
    typeof digest !== 'string' ||
    !CLAIMS_DIGEST_PATTERN.test(digest) ||
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof thumbprint !== 'string' ||
    !INSTANCE_KEY_THUMBPRINT_PATTERN.test(thumbprint)
  ) {
    return undefined;
  }
  return {
    consentId,
    claimsDigest: digest,
    claimsDigestKeyGeneration: generation,
    policyRevision: revision,
    walletInstanceKeyThumbprint: thumbprint,
  };
}

/** The fields of an authorization code the grant is read from. */
export interface WalletGrantCodeFields {
  scope?: string;
  subjectType?: string;
  authorizationServer?: string;
  purpose?: WalletGrantPurpose;
}

/**
 * The purpose of a code: the one it records, else the administrator credential purpose for a code
 * that is exactly an administrator credential code of the default authorization server (a code
 * written before purposes existed). The end-user purpose is never derived: a code without it is
 * never an identity grant.
 */
/** Exactly one scope, tolerating the surrounding spaces a stored scope may carry. */
function isExactlyScope(scope: string | undefined, expected: string): boolean {
  const scopes = (scope ?? '').split(' ').filter(Boolean);
  return scopes.length === 1 && scopes[0] === expected;
}

export function effectiveCodePurpose(
  record: WalletGrantCodeFields
): WalletGrantPurpose | undefined {
  if (record.purpose !== undefined) return record.purpose;
  if (
    record.subjectType === 'admin_user' &&
    (record.authorizationServer ?? 'default') === 'default' &&
    isExactlyScope(record.scope, ADMIN_CREDENTIAL_SCOPE)
  ) {
    return 'admin_credential';
  }
  return undefined;
}

export interface ExpectedWalletGrant {
  scope: string;
  subjectType: string;
  purpose: WalletGrantPurpose;
}

/**
 * Whether the code is one of the expected grants: its subject type and effective purpose equal an
 * entry's, and its scopes contain the entry's scope. (Exactly one scope stays a separate check.)
 */
export function walletGrantMatches(
  expected: readonly ExpectedWalletGrant[],
  record: WalletGrantCodeFields
): boolean {
  const purpose = effectiveCodePurpose(record);
  if (purpose === undefined) return false;
  const scopes = (record.scope ?? '').split(' ').filter(Boolean);
  return expected.some(
    (entry) =>
      entry.purpose === purpose &&
      entry.subjectType === (record.subjectType ?? 'end_user') &&
      scopes.includes(entry.scope)
  );
}
