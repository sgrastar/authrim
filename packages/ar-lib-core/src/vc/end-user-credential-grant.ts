/**
 * One evaluation of "may this end user be issued the identity credential, and with exactly which
 * claims" (Phase 1C, C2), used both when the consent screen is prepared and when the credential
 * endpoint issues. It is the eligibility of 1A plus the keyed digest of the full claim set present
 * (E2, E3): consent covers exactly what is issued, so a changed value, a claim added or a claim
 * removed all read as `changed`.
 *
 * Failures to read are retryable and are never a refusal: the answer is "not now". A missing
 * digest key generation is retryable too, and is logged as an operations alert, never "changed".
 */
import { ensureDatabaseAdapter } from '../db/adapter-source';
import type { DatabaseAdapter } from '../db/adapter';
import {
  resolveAccountDataContext,
  resolveTenantMetadataContext,
} from '../services/runtime-data-context';
import { createLogger } from '../utils/logger';
import type { Env } from '../types/env';
import { claimsDigestMatches, computeClaimsDigest, type ClaimsDigestKeys } from './claims-digest';
import {
  evaluateEndUserCredentialEligibility,
  type EndUserCredentialEligibility,
  type EndUserCredentialEligibilityInput,
  type EndUserEligibilityReason,
} from './end-user-credential-eligibility';
import type { EndUserIdentityClaimName, EndUserIdentityClaims } from './end-user-identity-claims';
import type { KeyStorageLevel } from './key-attestation';

/** A live end-user credential is re-checked at least this often (group memberships can end early). */
export const END_USER_CREDENTIAL_RECHECK_SECONDS = 86_400;

export type EndUserCredentialGrantReason =
  | EndUserEligibilityReason
  | 'digest_keyring_unavailable'
  | 'digest_unavailable'
  | 'digest_generation_missing';

/** What the account route says about a user whose databases cannot be resolved. */
export type EndUserGrantAccountResolution =
  | { kind: 'resolved'; accountCoreAdapter: DatabaseAdapter; piiAdapter: DatabaseAdapter }
  | { kind: 'gone'; reason: 'account_not_found' | 'account_not_active' };

export interface EndUserCredentialGrantDependencies {
  /** The tenant metadata core database: the setting and the role definitions. */
  resolveMetadataAdapter(env: Env, tenantId: string): Promise<DatabaseAdapter>;
  resolveAccount(
    env: Env,
    tenantId: string,
    userId: string
  ): Promise<EndUserGrantAccountResolution>;
  evaluate(input: EndUserCredentialEligibilityInput): Promise<EndUserCredentialEligibility>;
  /** Operations alerts (a missing key generation). */
  alert(message: string, context: Record<string, unknown>): void;
}

export const defaultEndUserCredentialGrantDependencies: EndUserCredentialGrantDependencies = {
  async resolveMetadataAdapter(env, tenantId) {
    const context = await resolveTenantMetadataContext(env, tenantId);
    return ensureDatabaseAdapter(context.coreDb, 'end-user-grant-metadata');
  },
  async resolveAccount(env, tenantId, userId) {
    try {
      const context = await resolveAccountDataContext(env, { tenantId, accountId: userId });
      return {
        kind: 'resolved',
        accountCoreAdapter: ensureDatabaseAdapter(context.coreDb, 'end-user-grant-account'),
        piiAdapter: ensureDatabaseAdapter(context.piiDb, 'end-user-grant-pii'),
      };
    } catch (error) {
      // Only "the directory has no such account" and "the routed account is deleted or not
      // active" are answers; every other failure is a read problem and is thrown on.
      if (error instanceof Error) {
        if (error.message === 'account_data_route_not_found') {
          return { kind: 'gone', reason: 'account_not_found' };
        }
        if (
          error.message === 'lookup_destination_revalidation_failed' &&
          error.cause === 'account_inactive'
        ) {
          return { kind: 'gone', reason: 'account_not_active' };
        }
      }
      throw error;
    }
  },
  evaluate: evaluateEndUserCredentialEligibility,
  alert(message, context) {
    createLogger({
      tenantId: typeof context.tenantId === 'string' ? context.tenantId : 'default',
    }).error(message, context);
  },
};

export interface EndUserCredentialGrantInput {
  env: Env;
  tenantId: string;
  userId: string;
  /** The claims digest keyring; null when none is configured. */
  keys: ClaimsDigestKeys | null;
  /** Seconds. */
  now?: number;
  deps?: EndUserCredentialGrantDependencies;
}

export interface EndUserCredentialGrantPreparation {
  eligible: boolean;
  reason: EndUserCredentialGrantReason;
  /** The refusal came from not being able to read: asking again later may succeed. */
  retryable: boolean;
  claims?: EndUserIdentityClaims;
  /** Sorted names of every claim present: the claim set the consent covers. */
  includedClaims?: EndUserIdentityClaimName[];
  claimsDigest?: string;
  claimsDigestKeyGeneration?: number;
  policyRevision?: number;
  minimumKeyStorage?: KeyStorageLevel;
  accountLifecycleVersion?: number | null;
  /** Epoch seconds: the role's end, never later than the daily re-check. */
  reevaluateAt?: number;
}

function refusal(
  reason: EndUserCredentialGrantReason,
  retryable: boolean,
  extra: Partial<EndUserCredentialGrantPreparation> = {}
): EndUserCredentialGrantPreparation {
  return { eligible: false, reason, retryable, ...extra };
}

type Evaluated =
  | { ok: true; eligibility: EndUserCredentialEligibility; nowSeconds: number }
  | { ok: false; preparation: EndUserCredentialGrantPreparation };

/** Eligibility for the user, with every database resolved the way the account route says. */
async function evaluate(input: EndUserCredentialGrantInput): Promise<Evaluated> {
  const deps = input.deps ?? defaultEndUserCredentialGrantDependencies;
  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000);
  let metadataAdapter: DatabaseAdapter;
  try {
    metadataAdapter = await deps.resolveMetadataAdapter(input.env, input.tenantId);
  } catch {
    return { ok: false, preparation: refusal('setting_unavailable', true) };
  }
  let account: EndUserGrantAccountResolution;
  try {
    account = await deps.resolveAccount(input.env, input.tenantId, input.userId);
  } catch {
    return { ok: false, preparation: refusal('account_unavailable', true) };
  }
  if (account.kind === 'gone') {
    return { ok: false, preparation: refusal(account.reason, false) };
  }
  let eligibility: EndUserCredentialEligibility;
  try {
    eligibility = await deps.evaluate({
      env: input.env,
      tenantId: input.tenantId,
      userId: input.userId,
      metadataAdapter,
      accountCoreAdapter: account.accountCoreAdapter,
      piiAdapter: account.piiAdapter,
      now: nowSeconds,
    });
  } catch {
    return { ok: false, preparation: refusal('account_unavailable', true) };
  }
  if (!eligibility.eligible || !eligibility.claims || !eligibility.includedClaims) {
    return {
      ok: false,
      preparation: refusal(eligibility.reason, eligibility.retryable, {
        policyRevision: eligibility.policyRevision,
        minimumKeyStorage: eligibility.minimumKeyStorage,
      }),
    };
  }
  return { ok: true, eligibility, nowSeconds };
}

function reevaluateAtFor(eligibility: EndUserCredentialEligibility, nowSeconds: number): number {
  return Math.min(
    eligibility.roleDueAt ?? Number.POSITIVE_INFINITY,
    nowSeconds + END_USER_CREDENTIAL_RECHECK_SECONDS
  );
}

function eligibleDetails(
  eligibility: EndUserCredentialEligibility,
  nowSeconds: number
): Pick<
  EndUserCredentialGrantPreparation,
  | 'claims'
  | 'includedClaims'
  | 'policyRevision'
  | 'minimumKeyStorage'
  | 'accountLifecycleVersion'
  | 'reevaluateAt'
> {
  return {
    claims: eligibility.claims,
    includedClaims: eligibility.includedClaims,
    policyRevision: eligibility.policyRevision,
    minimumKeyStorage: eligibility.minimumKeyStorage,
    accountLifecycleVersion: eligibility.accountLifecycleVersion ?? null,
    reevaluateAt: reevaluateAtFor(eligibility, nowSeconds),
  };
}

/**
 * Eligibility and, when eligible, the digest of the full claim set under the keyring's current
 * generation (the one the consent and the issued credential record).
 */
export async function prepareEndUserCredentialGrant(
  input: EndUserCredentialGrantInput
): Promise<EndUserCredentialGrantPreparation> {
  const evaluated = await evaluate(input);
  if (!evaluated.ok) return evaluated.preparation;
  const { eligibility, nowSeconds } = evaluated;
  if (!input.keys) return refusal('digest_keyring_unavailable', true);
  try {
    const { digest, generation } = await computeClaimsDigest({
      keys: input.keys,
      tenantId: input.tenantId,
      claims: eligibility.claims as EndUserIdentityClaims,
      includedClaims: eligibility.includedClaims as EndUserIdentityClaimName[],
    });
    return {
      eligible: true,
      reason: 'eligible',
      retryable: false,
      ...eligibleDetails(eligibility, nowSeconds),
      claimsDigest: digest,
      claimsDigestKeyGeneration: generation,
    };
  } catch {
    return refusal('digest_unavailable', true);
  }
}

export type EndUserCredentialGrantCheck =
  /** Eligible, and the claims digest to what the consent covered. */
  | { outcome: 'match'; preparation: EndUserCredentialGrantPreparation }
  /** Eligible, but a value changed, a claim was added or one was removed: consent again. */
  | { outcome: 'changed'; preparation: EndUserCredentialGrantPreparation }
  /** A decision: the user or the policy no longer qualifies. */
  | { outcome: 'not_eligible'; preparation: EndUserCredentialGrantPreparation }
  /** Cannot tell now (an unreadable source, no keyring); nothing was decided. */
  | { outcome: 'unavailable'; preparation: EndUserCredentialGrantPreparation }
  /** The token names a key generation the keyring no longer holds: retry, and alert. */
  | { outcome: 'generation_missing'; preparation: EndUserCredentialGrantPreparation };

/**
 * For issuance: eligibility now, and whether the claims still digest to what the consent covered
 * (`digest` under `generation`).
 */
export async function checkEndUserCredentialGrant(
  input: EndUserCredentialGrantInput & { digest: string; generation: number }
): Promise<EndUserCredentialGrantCheck> {
  const deps = input.deps ?? defaultEndUserCredentialGrantDependencies;
  const evaluated = await evaluate(input);
  if (!evaluated.ok) {
    const { preparation } = evaluated;
    return { outcome: preparation.retryable ? 'unavailable' : 'not_eligible', preparation };
  }
  const { eligibility, nowSeconds } = evaluated;
  if (!input.keys) {
    return {
      outcome: 'unavailable',
      preparation: refusal('digest_keyring_unavailable', true),
    };
  }
  let match: Awaited<ReturnType<typeof claimsDigestMatches>>;
  try {
    match = await claimsDigestMatches({
      keys: input.keys,
      tenantId: input.tenantId,
      claims: eligibility.claims as EndUserIdentityClaims,
      includedClaims: eligibility.includedClaims as EndUserIdentityClaimName[],
      digest: input.digest,
      generation: input.generation,
    });
  } catch {
    return { outcome: 'unavailable', preparation: refusal('digest_unavailable', true) };
  }
  if (match === 'generation_missing') {
    deps.alert('End-user credential grant: claims digest key generation is missing', {
      tenantId: input.tenantId,
      generation: input.generation,
    });
    return {
      outcome: 'generation_missing',
      preparation: refusal('digest_generation_missing', true),
    };
  }
  const preparation: EndUserCredentialGrantPreparation = {
    eligible: true,
    reason: 'eligible',
    retryable: false,
    ...eligibleDetails(eligibility, nowSeconds),
    claimsDigest: input.digest,
    claimsDigestKeyGeneration: input.generation,
  };
  return { outcome: match, preparation };
}
