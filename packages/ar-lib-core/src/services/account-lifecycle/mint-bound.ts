/**
 * How a mint site turns its grant bound decision into `createAccessToken` options. Every
 * account-subject mint passes its decision through `mintBoundOptions`, so the one way to mint an
 * unmarked token is an explicit Tier-2 `unmarked` decision (a read failure, or a
 * `store_unbounded` / `tier2_unbounded` grant); `none_non_account` is the non-account subject of
 * a site that mints both kinds (the wallet credential grant's admin case).
 */

export type MintBoundDecision =
  | { kind: 'bound'; ms: number }
  | { kind: 'unmarked' }
  | { kind: 'none_non_account' };

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * `{grantBoundMs}` for a bound decision, nothing otherwise. The bound must be a number: the D13
 * `'none'` of a legacy family never reaches the signer (its tokens use the floor bound instead).
 */
export function mintBoundOptions(decision: MintBoundDecision): { grantBoundMs?: number } {
  switch (decision?.kind) {
    case 'bound':
      if (!isPositiveSafeInteger(decision.ms)) throw new Error('grant_bound_invalid');
      return { grantBoundMs: decision.ms };
    case 'unmarked':
    case 'none_non_account':
      return {};
    default:
      throw new Error('grant_bound_decision_invalid');
  }
}

/**
 * A clock-derived bound (an unmarked token's `iat`, a pre-A0 code's `authTime` / `createdAt`, a
 * pre-A0 family's `created_at`, a proof-instant fallback) carried forward after it was admitted
 * against the epoch `E_admit` read in the same admission: `min(b, (E_admit ?? 0) + 1)`. The result
 * is still above `E_admit`, so nothing admissible is refused, and at most `E_admit + 1`, so every
 * later revoking transition (epoch at least prev + 2) overtakes it whatever the clocks. Bounds
 * registered with the authority are never clamped.
 */
export function clampBound(boundMs: number, admittedEpochMs: number | null): number {
  if (!isPositiveSafeInteger(boundMs)) throw new Error('grant_bound_invalid');
  if (
    admittedEpochMs !== null &&
    (typeof admittedEpochMs !== 'number' ||
      !Number.isSafeInteger(admittedEpochMs) ||
      admittedEpochMs < 0)
  ) {
    throw new Error('grant_bound_epoch_invalid');
  }
  return Math.min(boundMs, (admittedEpochMs ?? 0) + 1);
}
