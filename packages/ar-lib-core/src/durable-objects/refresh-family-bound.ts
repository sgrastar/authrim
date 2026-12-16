/**
 * The grant bound of a refresh token family (PR A0, §3.7): pure rules shared by the rotator and
 * the refresh store.
 *
 * Persisted (additive): `revocation_bound_at_ms` and `bound_source`. Families stored before A0
 * have neither. Classification returns a value and never throws, so a malformed bound becomes
 * `invalid_grant`, never a 503.
 *
 *   supplied | store_assigned | legacy_clamped   a positive integer bound
 *   store_unbounded                               no bound (the Tier-2 epoch read failed)
 *   absent (pre-A0)                               `created_at` row, or D13 `'none'` without it
 *
 * Non-account families (owner `agf_…`, the admin agent) persist neither field and are classified
 * `non_account` from their owner: no epoch read, no bound, minted unmarked (§4.2).
 */

export type FamilyBoundSource =
  | 'supplied'
  | 'store_assigned'
  | 'store_unbounded'
  | 'legacy_clamped';

/** Owner prefix of admin-agent families [admin-agent-token.ts `agf_${uuid}`]: not an account. */
export const ADMIN_AGENT_FAMILY_OWNER_PREFIX = 'agf_';

/**
 * The full admin-agent family key, `agf_` + `crypto.randomUUID()` (a lowercase v4 UUID): 40
 * characters. No account id has this shape: account ids are generated (`generateUserId`), a
 * 21-character NanoID (whose alphabet has `_`, so it can start with `agf_`, but never 40 long) or
 * a UUID (which cannot start with `agf_`); no creation path takes a caller-supplied id.
 */
const ADMIN_AGENT_FAMILY_OWNER =
  /^agf_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/**
 * Whether a family owner (the rotator's user key) is a non-account subject: only the admin
 * agent's full family key (never by its prefix alone). Shared by issuance and the rotator.
 */
export function isNonAccountFamilyOwner(userId: unknown): boolean {
  return typeof userId === 'string' && ADMIN_AGENT_FAMILY_OWNER.test(userId);
}

/** The bound a creator supplies. Absent from old Workers: the rotator then assigns one. */
export type FamilyBoundInput = { kind: 'bound'; ms: number };

/** The stored bound as `createFamilyRpc` echoes it. An unbounded family never carries a number. */
export type StoredFamilyBound =
  | { kind: 'bound'; ms: number; source: 'supplied' | 'store_assigned' | 'legacy_clamped' }
  | { kind: 'unbounded'; source: 'store_unbounded' | 'non_account' };

/** A family as stored, or `legacy` for one stored before A0 (or by an old rotator). */
export type FamilyBoundClass = StoredFamilyBound | { kind: 'legacy' } | 'malformed';

export interface FamilyBoundFields {
  revocation_bound_at_ms?: unknown;
  bound_source?: unknown;
  /** The owner: a non-account owner classifies as `non_account` (bound fields are malformed). */
  user_id?: unknown;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function classifyFamilyBound(family: FamilyBoundFields): FamilyBoundClass {
  const ms = family.revocation_bound_at_ms;
  if (isNonAccountFamilyOwner(family.user_id)) {
    return family.bound_source === undefined && ms === undefined
      ? { kind: 'unbounded', source: 'non_account' }
      : 'malformed';
  }
  switch (family.bound_source) {
    case undefined:
      return ms === undefined ? { kind: 'legacy' } : 'malformed';
    case 'supplied':
    case 'store_assigned':
    case 'legacy_clamped':
      return isPositiveSafeInteger(ms)
        ? { kind: 'bound', ms, source: family.bound_source }
        : 'malformed';
    case 'store_unbounded':
      return ms === undefined ? { kind: 'unbounded', source: 'store_unbounded' } : 'malformed';
    default:
      return 'malformed';
  }
}

/** Validates a creator's bound input (a malformed one is a caller bug: thrown). */
export function parseFamilyBoundInput(value: unknown): FamilyBoundInput | undefined {
  if (value === undefined) return undefined;
  if (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<string, unknown>).kind === 'bound' &&
    isPositiveSafeInteger((value as Record<string, unknown>).ms)
  ) {
    return { kind: 'bound', ms: (value as { ms: number }).ms };
  }
  throw new Error('invalid_request: Invalid refresh token family bound');
}

/**
 * Reads the `bound` a `createFamilyRpc` response echoes. `null` means the response does not prove
 * the semantic (an old rotator, or a malformed echo): the family is legacy (the `created_at` row).
 */
export function parseStoredFamilyBound(value: unknown): StoredFamilyBound | null {
  if (value === null || typeof value !== 'object') return null;
  const bound = value as Record<string, unknown>;
  if (bound.kind === 'bound') {
    return (bound.source === 'supplied' ||
      bound.source === 'store_assigned' ||
      bound.source === 'legacy_clamped') &&
      isPositiveSafeInteger(bound.ms)
      ? { kind: 'bound', ms: bound.ms, source: bound.source }
      : null;
  }
  if (
    bound.kind === 'unbounded' &&
    (bound.source === 'store_unbounded' || bound.source === 'non_account') &&
    !('ms' in bound)
  ) {
    return { kind: 'unbounded', source: bound.source };
  }
  return null;
}

/** The family's bound as the refresh store exposes it (§3.7 "absent vs malformed"). */
export function familyBoundForRefresh(family: FamilyBoundFields): {
  boundSource?: FamilyBoundSource | 'non_account';
  revocationBoundAtMs: number | 'none' | 'malformed';
} {
  const bound = classifyFamilyBound(family);
  if (bound === 'malformed') return { revocationBoundAtMs: 'malformed' };
  if (bound.kind === 'legacy') return { revocationBoundAtMs: 'none' };
  if (bound.kind === 'unbounded') return { boundSource: bound.source, revocationBoundAtMs: 'none' };
  return { boundSource: bound.source, revocationBoundAtMs: bound.ms };
}

/** `settleFamilyObligationRpc` outcomes; only the first three settle an obligation (§3.5). */
export type FamilySettlementOutcome = 'revoked' | 'absent' | 'replaced' | 'unresolved';

export interface SettleFamilyObligationResponse {
  v: 1;
  outcome: FamilySettlementOutcome;
  /** The family's real owner (its user key), when it was found. */
  owner?: string;
}

export interface RevokeFamilyIfCurrentResponse {
  v: 1;
  outcome: 'revoked' | 'absent' | 'not_current';
}

export interface ClampLegacyFamilyBoundRequest {
  userId: string;
  lastJti: string;
  version: number;
  /** `E_admit + 1` of the admission that admitted the family's `created_at`. */
  boundMs: number;
}

export interface ClampLegacyFamilyBoundResponse {
  v: 1;
  outcome: 'clamped' | 'already' | 'not_current' | 'not_clampable';
  bound?: { kind: 'bound'; ms: number; source: 'legacy_clamped' };
}
