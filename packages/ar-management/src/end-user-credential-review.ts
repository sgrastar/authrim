/**
 * Per-credential decisions of the end-user credential revocation worker (Phase 1A, A4b).
 *
 * Two operations on one end-user credential:
 * - `revokeEndUserCredential`: the atomic transition (status, list bit and audit row in one unit)
 *   with a caller-supplied audit id, so a re-run after a crash is `unchanged` and writes no
 *   second audit row.
 * - `reviewEndUserCredential`: re-evaluates the holder's eligibility and the credential's claims.
 *   Revokes only on a decision (the user or the policy no longer qualifies, or the claims the
 *   credential carries changed). Anything that is "cannot tell now" (an unreadable source, a
 *   missing digest key generation, a damaged record, an unset setting) is a `retry`: the
 *   credential stays as it is and the caller tries again later.
 */
import {
  END_USER_CREDENTIAL_RECHECK_SECONDS,
  claimsDigestMatches,
  evaluateEndUserCredentialEligibility,
  ensureDatabaseAdapter,
  loadClaimsDigestKeysFromEnv,
  resolveAccountDataContext,
  transitionCredentialStatus,
  type ClaimsDigestKeys,
  type CredentialStatus,
  type DatabaseAdapter,
  type EndUserCredentialEligibility,
  type EndUserCredentialEligibilityInput,
  type EndUserCredentialReview,
  type Env,
  type IssuedCredentialRepository,
} from '@authrim/ar-lib-core';

// The daily re-check interval lives in ar-lib-core (the issuance path computes the first one).
export { END_USER_CREDENTIAL_RECHECK_SECONDS };
/** An undecidable due-time credential is looked at again after this long. */
export const END_USER_DUE_RETRY_SECONDS = 900;

export const END_USER_REVOCATION_ACTOR_ID = 'end-user-credential-revocation';

/** Statuses a force revoke or a re-evaluation covers. */
export const END_USER_REVIEW_STATUSES: readonly CredentialStatus[] = [
  'active',
  'suspended',
  'pending',
];

export interface RevocationLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>, error?: Error): void;
}

export const silentRevocationLogger: RevocationLogger = {
  info() {},
  warn() {},
  error() {},
};

/** What the account route says about a user whose databases cannot be resolved. */
export type EndUserAccountResolution =
  | { kind: 'resolved'; accountCoreAdapter: DatabaseAdapter; piiAdapter: DatabaseAdapter }
  | { kind: 'gone'; reason: 'account_not_found' | 'account_not_active' };

export interface EndUserReviewDependencies {
  resolveAccount(tenantId: string, userId: string): Promise<EndUserAccountResolution>;
  evaluate(input: EndUserCredentialEligibilityInput): Promise<EndUserCredentialEligibility>;
  /** Null when no keyring is configured; throws when it is invalid. */
  loadDigestKeys(): ClaimsDigestKeys | null;
}

export function createEndUserReviewDependencies(env: Env): EndUserReviewDependencies {
  return {
    async resolveAccount(tenantId, userId) {
      try {
        const context = await resolveAccountDataContext(env, { tenantId, accountId: userId });
        return {
          kind: 'resolved',
          accountCoreAdapter: ensureDatabaseAdapter(context.coreDb, 'end-user-review-account'),
          piiAdapter: ensureDatabaseAdapter(context.piiDb, 'end-user-review-pii'),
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
    loadDigestKeys: () => loadClaimsDigestKeysFromEnv(env),
  };
}

export interface EndUserReviewContext {
  env: Env;
  tenantId: string;
  /** Tenant metadata database: setting, issued credentials, status lists, audit, outbox. */
  adapter: DatabaseAdapter;
  repository: IssuedCredentialRepository;
  deps: EndUserReviewDependencies;
  log: RevocationLogger;
  /** Epoch seconds, fixed for the whole run (eligibility and due-time arithmetic). */
  nowSeconds: number;
  /**
   * Called right before every credential write (after the slow evaluation). The event path
   * re-checks and extends its lease here and throws when it was lost, so no further write follows.
   * Residual window: the check is not part of the transition's atomic unit, so a lease lost
   * between this check and the commit can still land one write; the write is idempotent (audit id
   * per event and credential) and decided on the same inputs, so a second owner converges on it.
   */
  beforeWrite?: () => Promise<void>;
}

export type RevokeOutcome = 'revoked' | 'unchanged' | 'conflict';

export async function revokeEndUserCredential(
  ctx: Pick<EndUserReviewContext, 'adapter' | 'tenantId' | 'nowSeconds'>,
  credentialId: string,
  audit: {
    id: string;
    eventType:
      | 'credential.revoked.policy'
      | 'credential.revoked.wallet'
      | 'credential.revoked.ineligible'
      | 'credential.revoked.claims_changed';
    reasonCode: string;
    payload?: Record<string, unknown>;
  }
): Promise<RevokeOutcome> {
  const result = await transitionCredentialStatus(ctx.adapter, {
    tenantId: ctx.tenantId,
    credentialId,
    from: [...END_USER_REVIEW_STATUSES],
    to: 'revoked',
    reason: audit.reasonCode,
    now: ctx.nowSeconds * 1000,
    audit: {
      id: audit.id,
      eventType: audit.eventType,
      actorType: 'system',
      actorId: END_USER_REVOCATION_ACTOR_ID,
      reasonCode: audit.reasonCode,
      payload: audit.payload,
    },
  });
  switch (result.outcome) {
    case 'changed':
      return 'revoked';
    case 'conflict':
      return 'conflict';
    default:
      // unchanged (already revoked, e.g. a re-run), not_found, not_allowed (left the covered
      // statuses meanwhile): nothing to do.
      return 'unchanged';
  }
}

export type ReviewOutcome =
  | { result: 'revoked' }
  | { result: 'kept' }
  /** Not decided; the credential is left as it is. `code` is the event's last error code. */
  | { result: 'retry'; code: string };

/**
 * Reasons that are decisions about the user or the policy. `setting_unset` is deliberately not
 * here (an unset setting after a set one is a data problem, never a revocation), and neither is
 * `registration_pending` (a flow that may still finish; a credential for such an account is an
 * anomaly an operator should see, so the event retries until it dead-letters).
 */
const REVOKING_REASONS: ReadonlySet<string> = new Set([
  'setting_disabled',
  'account_not_found',
  'account_not_end_user',
  'account_not_active',
  'role_not_allowed',
  'no_claims',
]);

export async function reviewEndUserCredential(
  ctx: EndUserReviewContext,
  credential: EndUserCredentialReview,
  auditId: string
): Promise<ReviewOutcome> {
  const { log, tenantId } = ctx;
  const revoke = async (
    eventType: 'credential.revoked.ineligible' | 'credential.revoked.claims_changed',
    reasonCode: string
  ): Promise<ReviewOutcome> => {
    await ctx.beforeWrite?.();
    const outcome = await revokeEndUserCredential(ctx, credential.id, {
      id: auditId,
      eventType,
      reasonCode,
      payload: { previous_status: credential.status },
    });
    return outcome === 'conflict'
      ? { result: 'retry', code: 'status_conflict' }
      : { result: 'revoked' };
  };

  let account: EndUserAccountResolution;
  try {
    account = await ctx.deps.resolveAccount(tenantId, credential.userId);
  } catch (error) {
    log.warn('End-user credential review: account data unavailable', {
      tenantId,
      credentialId: credential.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return { result: 'retry', code: 'account_unavailable' };
  }
  if (account.kind === 'gone') return revoke('credential.revoked.ineligible', account.reason);

  let eligibility: EndUserCredentialEligibility;
  try {
    eligibility = await ctx.deps.evaluate({
      env: ctx.env,
      tenantId,
      userId: credential.userId,
      metadataAdapter: ctx.adapter,
      accountCoreAdapter: account.accountCoreAdapter,
      piiAdapter: account.piiAdapter,
      now: ctx.nowSeconds,
    });
  } catch (error) {
    log.warn('End-user credential review: eligibility evaluation failed', {
      tenantId,
      credentialId: credential.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return { result: 'retry', code: 'evaluation_failed' };
  }

  if (!eligibility.eligible) {
    if (!eligibility.retryable && REVOKING_REASONS.has(eligibility.reason)) {
      return revoke('credential.revoked.ineligible', eligibility.reason);
    }
    if (eligibility.reason === 'setting_unset') {
      log.error('End-user credential review: setting is unset while credentials exist', {
        tenantId,
        credentialId: credential.id,
      });
    }
    return { result: 'retry', code: eligibility.reason };
  }

  // Eligible: has the credential's own claim set changed?
  const { includedClaims, claimsDigest, claimsDigestKeyGeneration } = credential;
  if (
    includedClaims === null ||
    includedClaims.length === 0 ||
    claimsDigest === null ||
    claimsDigestKeyGeneration === null ||
    !eligibility.claims
  ) {
    log.error('End-user credential review: credential record has no usable claim digest', {
      tenantId,
      credentialId: credential.id,
    });
    return { result: 'retry', code: 'credential_record_invalid' };
  }
  let match: Awaited<ReturnType<typeof claimsDigestMatches>>;
  try {
    const keys = ctx.deps.loadDigestKeys();
    if (!keys) {
      log.error('End-user credential review: claims digest keyring is not configured', {
        tenantId,
      });
      return { result: 'retry', code: 'digest_keyring_unavailable' };
    }
    match = await claimsDigestMatches({
      keys,
      tenantId,
      claims: eligibility.claims,
      includedClaims,
      digest: claimsDigest,
      generation: claimsDigestKeyGeneration,
    });
  } catch (error) {
    log.error(
      'End-user credential review: claims digest check failed',
      { tenantId, credentialId: credential.id },
      error instanceof Error ? error : undefined
    );
    return { result: 'retry', code: 'digest_unavailable' };
  }
  if (match === 'generation_missing') {
    // Operations alert: the keyring lost a generation a live credential was digested under.
    log.error('End-user credential review: claims digest key generation is missing', {
      tenantId,
      credentialId: credential.id,
      generation: claimsDigestKeyGeneration,
    });
    return { result: 'retry', code: 'digest_generation_missing' };
  }
  if (match === 'changed') return revoke('credential.revoked.claims_changed', 'claims_changed');

  // Next look: the role's end, but never later than the daily re-check.
  const next = Math.min(
    eligibility.roleDueAt ?? Number.POSITIVE_INFINITY,
    ctx.nowSeconds + END_USER_CREDENTIAL_RECHECK_SECONDS
  );
  if (next !== credential.reevaluateAt) {
    await ctx.beforeWrite?.();
    const moved = await ctx.repository.setEndUserCredentialReevaluateAt(
      tenantId,
      credential.id,
      next,
      { ifCurrent: credential.reevaluateAt }
    );
    if (!moved) return { result: 'retry', code: 'reevaluate_at_conflict' };
  }
  return { result: 'kept' };
}
