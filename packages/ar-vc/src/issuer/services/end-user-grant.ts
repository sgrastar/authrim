/**
 * The end-user identity credential's eligibility and consent digest, as ar-vc asks for them
 * (Phase 1C, C5 and C6). One code path (`ar-lib-core`'s `end-user-credential-grant`) serves the
 * consent preparation that ar-auth asks for over the service binding and the credential
 * endpoint's early and late checks, so both always agree on the claim set.
 *
 * The digest keyring is read here (ar-vc holds it; ar-auth never does). A keyring that is not
 * set or cannot be parsed is "not now", never a decision about the user.
 */

import {
  checkEndUserCredentialGrant,
  createLogger,
  isEndUserHaipIssuanceAvailable,
  loadClaimsDigestKeysFromEnv,
  prepareEndUserCredentialGrant,
  type ClaimsDigestKeys,
  type EndUserCredentialGrantDependencies,
  type EndUserCredentialGrantPreparation,
  type EndUserGrantClaim,
  type Env as CoreEnv,
} from '@authrim/ar-lib-core';
import type { Env } from '../../types';

const log = createLogger().module('VCI-END-USER-GRANT');

/** Answer of the consent preparation RPC. */
export type PrepareEndUserCredentialConsentResult =
  /** End-user issuance is not available (the switch is off): nothing was read. */
  | { available: false }
  /** `result` carries the claim values the consent screen shows. */
  | { available: true; result: EndUserCredentialGrantPreparation };

/** The digest keyring; null when none is set or it is malformed (logged, never thrown). */
function readDigestKeys(env: Env): ClaimsDigestKeys | null {
  try {
    return loadClaimsDigestKeysFromEnv(env);
  } catch {
    log.error('Claims digest keyring is invalid', {});
    return null;
  }
}

/**
 * Eligibility and the consent digest for one user. A read failure is a retryable refusal in the
 * result, not an exception.
 */
export async function prepareEndUserCredentialConsent(
  env: Env,
  input: { tenantId: string; userId: string },
  deps?: EndUserCredentialGrantDependencies
): Promise<PrepareEndUserCredentialConsentResult> {
  if (!isEndUserHaipIssuanceAvailable()) return { available: false };
  try {
    const result = await prepareEndUserCredentialGrant({
      env: env as unknown as CoreEnv,
      tenantId: input.tenantId,
      userId: input.userId,
      keys: readDigestKeys(env),
      deps,
    });
    return { available: true, result };
  } catch {
    return {
      available: true,
      result: { eligible: false, reason: 'account_unavailable', retryable: true },
    };
  }
}

/** What the credential endpoint does with the grant check. */
export type EndUserGrantVerdict =
  /** Eligible, and the claims are exactly what the consent covered. */
  | { kind: 'match'; preparation: EndUserCredentialGrantPreparation }
  /** A decision: the wallet is refused with this stable description. */
  | {
      kind: 'refused';
      description: 'not_eligible' | 'claims_changed';
      reason: string;
    }
  /** Could not tell now; nothing was decided (the caller answers a retryable error). */
  | { kind: 'unavailable'; reason: string };

/**
 * Eligibility now, and whether the claims still digest to what the token's consent covered.
 * Never throws: an unexpected failure is `unavailable`.
 */
export async function checkEndUserGrant(
  env: Env,
  input: { tenantId: string; userId: string; grant: EndUserGrantClaim },
  deps?: EndUserCredentialGrantDependencies
): Promise<EndUserGrantVerdict> {
  try {
    const check = await checkEndUserCredentialGrant({
      env: env as unknown as CoreEnv,
      tenantId: input.tenantId,
      userId: input.userId,
      keys: readDigestKeys(env),
      digest: input.grant.claimsDigest,
      generation: input.grant.claimsDigestKeyGeneration,
      deps,
    });
    switch (check.outcome) {
      case 'match':
        return { kind: 'match', preparation: check.preparation };
      case 'changed':
        return { kind: 'refused', description: 'claims_changed', reason: 'claims_changed' };
      case 'not_eligible':
        return { kind: 'refused', description: 'not_eligible', reason: check.preparation.reason };
      default:
        // `unavailable` and `generation_missing` (already alerted by the check): retry later.
        return { kind: 'unavailable', reason: check.preparation.reason };
    }
  } catch {
    return { kind: 'unavailable', reason: 'account_unavailable' };
  }
}
