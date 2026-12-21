/**
 * What the identity credential's consent flow shares between `/authorize`
 * (`end-user-credential-authorize.ts`) and the consent screen (`consent-credential.ts`): the block
 * a consent challenge carries, the call that prepares the screen, and the audit row of the answer.
 *
 * A consent challenge never holds a claim value: only the keyed digest of the claim set the screen
 * was prepared for. The values are read again, through `VC_ISSUER`, each time they are shown.
 */

import {
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_CONFIGURATION_ID,
  createLogger,
  type ConsentCredentialClaim,
  type DatabaseAdapter,
  type Env,
  type EndUserCredentialGrantPreparation,
} from '@authrim/ar-lib-core';

const log = createLogger().module('CREDENTIAL-CONSENT');

/** The `protocol` a credential consent challenge carries (like `saml` for a SAML SP's). */
export const CREDENTIAL_CONSENT_PROTOCOL = 'credential' as const;

/**
 * How long the credential is valid, as the screen tells the user. ar-vc decides the real value
 * (`validitySeconds` of the identity configuration, 365 days); ar-auth does not link ar-vc.
 */
export const END_USER_CREDENTIAL_VALIDITY_DAYS = 365;

/** A person can be sent through consent again this many times when their details keep changing. */
export const MAX_CREDENTIAL_CONSENT_ROUNDS = 3;

/** The claims of the credential, in the order the screen lists them. */
export const CREDENTIAL_CLAIM_ORDER = ['given_name', 'family_name', 'email', 'birthdate'] as const;

export type CredentialConsentRefusalReason = 'no_claims' | 'not_eligible';

/** The block of a credential consent challenge (`metadata.credential`). No claim values. */
export interface CredentialConsentBlock {
  configuration_id: string;
  wallet_client_id: string;
  wallet_label: string;
  /** Which consent screen this is (1 to `MAX_CREDENTIAL_CONSENT_ROUNDS`). */
  round: number;
  validity_days: number;
  /** A refusal challenge: no digest, a single way back to the wallet. */
  refusal?: CredentialConsentRefusalReason;
  policy_revision?: number;
  claims_digest?: string;
  claims_digest_key_generation?: number;
}

/** What an approved consent hands back to `/authorize` (the confirmation challenge carries it). */
export interface ConfirmedCredentialConsent extends CredentialConsentBlock {
  consent_id: string;
  policy_revision: number;
  claims_digest: string;
  claims_digest_key_generation: number;
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Strict read of a challenge's credential block; null for anything that is not one. */
export function readCredentialConsentBlock(value: unknown): CredentialConsentBlock | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const isKnownEndUserConfig =
    record.configuration_id === IDENTITY_CREDENTIAL_CONFIGURATION_ID ||
    record.configuration_id === MDL_CREDENTIAL_CONFIGURATION_ID;
  if (
    !isKnownEndUserConfig ||
    typeof record.wallet_client_id !== 'string' ||
    record.wallet_client_id === '' ||
    typeof record.wallet_label !== 'string' ||
    !isPositiveSafeInteger(record.round) ||
    !isPositiveSafeInteger(record.validity_days)
  ) {
    return null;
  }
  const block: CredentialConsentBlock = {
    configuration_id: record.configuration_id as string,
    wallet_client_id: record.wallet_client_id,
    wallet_label: record.wallet_label,
    round: record.round,
    validity_days: record.validity_days,
  };
  if (record.refusal !== undefined) {
    if (record.refusal !== 'no_claims' && record.refusal !== 'not_eligible') return null;
    block.refusal = record.refusal;
    return block;
  }
  if (
    !isPositiveSafeInteger(record.policy_revision) ||
    typeof record.claims_digest !== 'string' ||
    !DIGEST_PATTERN.test(record.claims_digest) ||
    !isPositiveSafeInteger(record.claims_digest_key_generation)
  ) {
    return null;
  }
  block.policy_revision = record.policy_revision;
  block.claims_digest = record.claims_digest;
  block.claims_digest_key_generation = record.claims_digest_key_generation;
  return block;
}

/** Strict read of what an approval handed back to `/authorize`. */
export function readConfirmedCredentialConsent(value: unknown): ConfirmedCredentialConsent | null {
  const block = readCredentialConsentBlock(value);
  const consentId = (value as { consent_id?: unknown } | null)?.consent_id;
  if (
    !block ||
    block.refusal !== undefined ||
    typeof consentId !== 'string' ||
    consentId === '' ||
    consentId.length > 256
  ) {
    return null;
  }
  return {
    ...block,
    consent_id: consentId,
    policy_revision: block.policy_revision as number,
    claims_digest: block.claims_digest as string,
    claims_digest_key_generation: block.claims_digest_key_generation as number,
  };
}

/** The consent preparation, as the screen and `/authorize` use it. */
export type PreparedCredentialConsent =
  | {
      kind: 'ready';
      policyRevision: number;
      claimsDigest: string;
      claimsDigestKeyGeneration: number;
      /** The four claims in screen order; the value only where the claim is included. */
      claims: ConsentCredentialClaim[];
      /** Names of the claims the credential carries (no values). */
      includedClaims: string[];
    }
  /** The user cannot be issued the credential: the screen says so and offers the way back. */
  | { kind: 'refusal'; reason: CredentialConsentRefusalReason }
  /** The issuer does not offer this to the tenant (switched off since the request was pushed). */
  | { kind: 'scope_unavailable' }
  /** Could not tell now: the wallet is told to try again later. */
  | { kind: 'retry' };

/** Reasons that mean "this tenant does not issue it": the same answer the pushed request got. */
const SCOPE_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  'setting_unset',
  'setting_disabled',
]);

function claimsOf(preparation: EndUserCredentialGrantPreparation): ConsentCredentialClaim[] | null {
  const claims = preparation.claims;
  const included = new Set<string>(preparation.includedClaims ?? []);
  if (!claims || typeof claims !== 'object') return null;
  return CREDENTIAL_CLAIM_ORDER.map((name) => {
    const value = claims[name];
    const isIncluded = included.has(name) && typeof value === 'string' && value !== '';
    return isIncluded ? { name, value, included: true } : { name, included: false };
  });
}

/**
 * Asks ar-vc (which holds the digest keyring) for eligibility, the values and the digest. Never
 * throws: every failure to ask is `retry`. The values stay in the returned object; nothing here
 * logs them.
 */
export async function prepareCredentialConsent(
  env: Env,
  tenantId: string,
  userId: string
): Promise<PreparedCredentialConsent> {
  const binding = env.VC_ISSUER;
  if (!binding || typeof binding.prepareEndUserCredentialConsent !== 'function') {
    return { kind: 'retry' };
  }
  let answer: Awaited<ReturnType<typeof binding.prepareEndUserCredentialConsent>>;
  try {
    answer = await binding.prepareEndUserCredentialConsent({ tenantId, userId });
  } catch {
    log.error('Credential consent preparation is unavailable', {});
    return { kind: 'retry' };
  }
  if (!answer || typeof answer !== 'object') return { kind: 'retry' };
  if (answer.available !== true) return { kind: 'scope_unavailable' };
  const preparation = answer.result;
  if (!preparation || typeof preparation !== 'object') return { kind: 'retry' };

  if (preparation.eligible !== true) {
    if (SCOPE_UNAVAILABLE_REASONS.has(preparation.reason)) return { kind: 'scope_unavailable' };
    if (preparation.retryable === true) return { kind: 'retry' };
    return {
      kind: 'refusal',
      reason: preparation.reason === 'no_claims' ? 'no_claims' : 'not_eligible',
    };
  }

  const claims = claimsOf(preparation);
  if (
    !claims ||
    typeof preparation.claimsDigest !== 'string' ||
    !DIGEST_PATTERN.test(preparation.claimsDigest) ||
    !isPositiveSafeInteger(preparation.claimsDigestKeyGeneration) ||
    !isPositiveSafeInteger(preparation.policyRevision) ||
    !claims.some((claim) => claim.included)
  ) {
    return { kind: 'retry' };
  }
  return {
    kind: 'ready',
    policyRevision: preparation.policyRevision,
    claimsDigest: preparation.claimsDigest,
    claimsDigestKeyGeneration: preparation.claimsDigestKeyGeneration,
    claims,
    includedClaims: claims.filter((claim) => claim.included).map((claim) => claim.name),
  };
}

export type CredentialConsentAuditEvent =
  | 'credential.consent.granted'
  | 'credential.consent.denied';

/**
 * The record of an answer in `core_audit_events` of the tenant metadata database. Claim NAMES, the
 * policy revision and the key generation; never a value or the digest.
 */
export async function writeCredentialConsentAudit(
  adapter: DatabaseAdapter,
  input: {
    id: string;
    tenantId: string;
    event: CredentialConsentAuditEvent;
    userId: string;
    walletClientId: string;
    requestId?: string;
    configurationId?: string;
    payload: Record<string, unknown>;
  }
): Promise<void> {
  const now = Date.now();
  await adapter.execute(
    `INSERT INTO core_audit_events (
       id, tenant_id, event_category, event_type, result, severity, actor_type, actor_id,
       subject_id, subject_type, client_id, request_id, resource_type, resource_id,
       payload_json, event_at, created_at
     ) VALUES (?, ?, 'credential_consent', ?, ?, 'info', 'user', ?, ?, 'user', ?, ?,
               'credential_configuration', ?, ?, ?, ?)`,
    [
      input.id,
      input.tenantId,
      input.event,
      input.event === 'credential.consent.granted' ? 'success' : 'denied',
      input.userId,
      input.userId,
      input.walletClientId,
      input.requestId ?? null,
      input.configurationId ?? IDENTITY_CREDENTIAL_CONFIGURATION_ID,
      JSON.stringify(input.payload),
      now,
      now,
    ]
  );
}

/**
 * The key that proves the credential's values were presented for this challenge: a hash of the
 * challenge and the keyed digest and generation of the claim set (the digest never leaves the
 * server). Only a response that carries the values holds it; the approval must return it.
 */
export async function credentialPresentationKey(
  challengeId: string,
  claimsDigest: string,
  claimsDigestKeyGeneration: number
): Promise<string> {
  const bytes = new TextEncoder().encode(
    `credential-presentation:v1:${challengeId}:${claimsDigest}:${claimsDigestKeyGeneration}`
  );
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
