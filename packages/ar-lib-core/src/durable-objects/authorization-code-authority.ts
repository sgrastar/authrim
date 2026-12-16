/**
 * The grant authority of an authorization code (PR A0): pure state rules, used by
 * AuthorizationCodeStore.
 *
 * One source of truth: the legacy fields `used`, `replayDetectedBeforeTokenRegistration`,
 * `issuedAccessTokenJti` and `issuedRefreshTokenJti`, read and written exactly as old code does.
 * Everything else (redemption id, finalization, bound, expiry, obligations) is additive, so old
 * code reading a row written by new code (or the reverse) never resurrects a code.
 *
 *   !used                          issued
 *   used && flag                   replayed
 *   used && !flag && !finalizedAt  consumed (JTIs, when present, are provisional)
 *   used && !flag && finalizedAt   registered
 */

/** Seconds a legacy access JTI without a recorded expiry is revoked for (oauth access maximum). */
export const LEGACY_ACCESS_TOKEN_CEILING_MS = 86_400_000;

/** Version of the authority semantics, returned by `authorityInfoRpc`. */
export const AUTHORIZATION_CODE_AUTHORITY_VERSION = 1 as const;

export type CodeAuthorityState = 'issued' | 'consumed' | 'registered' | 'replayed';

export type StoreCodeBoundInput = { kind: 'bound'; ms: number } | { kind: 'tier2_unbounded' };

/** Persisted provenance of a code's bound; absent on pre-A0 codes and on non-account codes. */
export type CodeBoundSource = 'supplied' | 'tier2_unbounded' | 'store_assigned' | 'store_unbounded';

/** The stored bound as the store echoes it. An unbounded code never carries a number. */
export type StoredCodeBound =
  | { kind: 'bound'; ms: number; source: 'supplied' | 'store_assigned' }
  | { kind: 'unbounded'; source: 'tier2_unbounded' | 'store_unbounded' | 'non_account' };

export type ObligationFailure = 'unsupported' | 'failure';

export interface AccessObligation {
  kind: 'access';
  jti: string;
  expiresAtMs: number;
  expirySource: 'registered' | 'legacy_ceiling';
  state: 'pending' | 'settled';
  attempts: number;
  nextAttemptAtMs: number;
  lastFailure?: ObligationFailure;
  monotonicProven?: boolean;
  confirmingWriteDone?: boolean;
}

export interface FamilyObligation {
  kind: 'family';
  firstJti: string;
  clientId: string;
  owner?: string;
  ownerSource: 'registered' | 'resolved' | 'unknown';
  state: 'pending' | 'settled';
  outcome?: 'revoked' | 'absent' | 'replaced';
  /** When the obligation settled; an `absent` outcome keeps the row for late registrations. */
  settledAtMs?: number;
  /**
   * Advanced whenever a registration confirms the refresh JTI was issued (absent on stored rows
   * = 0). A settlement result applies only at the revision its runner observed before the call.
   */
  revision?: number;
  attempts: number;
  nextAttemptAtMs: number;
  lastFailure?: ObligationFailure;
}

export type Obligation = AccessObligation | FamilyObligation;

/** The refresh family a V2 registration names, kept so a later replay has the real owner. */
export interface IssuedRefreshFamily {
  owner: string;
  clientId: string;
}

/** The fields of a code record the authority reads and writes. */
export interface AuthorityRecord {
  clientId: string;
  subjectType?: 'end_user' | 'admin_user';
  authorizationServer?: 'default' | 'admin_agent';
  used: boolean;
  issuedAccessTokenJti?: string;
  issuedRefreshTokenJti?: string;
  replayDetectedBeforeTokenRegistration?: boolean;
  redemptionId?: string;
  finalizedAtMs?: number;
  revocationBoundAtMs?: number;
  boundSource?: CodeBoundSource;
  accessTokenExpiresAtMs?: number;
  issuedRefreshFamily?: IssuedRefreshFamily;
  obligations?: Obligation[];
}

export function codeAuthorityState(record: AuthorityRecord): CodeAuthorityState {
  if (!record.used) return 'issued';
  if (record.replayDetectedBeforeTokenRegistration === true) return 'replayed';
  return record.finalizedAtMs === undefined ? 'consumed' : 'registered';
}

/** Admin users and the admin agent are not account subjects: no epoch, no bound (§4.2). */
export function isNonAccountCode(record: {
  subjectType?: string;
  authorizationServer?: string;
}): boolean {
  return record.subjectType === 'admin_user' || record.authorizationServer === 'admin_agent';
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The bound a record stores, as echoed: `null` for a pre-A0 code (no `boundSource`), `'malformed'`
 * for a persisted value that violates the shape.
 */
export function storedCodeBound(record: AuthorityRecord): StoredCodeBound | null | 'malformed' {
  if (isNonAccountCode(record)) {
    return record.boundSource === undefined && record.revocationBoundAtMs === undefined
      ? { kind: 'unbounded', source: 'non_account' }
      : 'malformed';
  }
  switch (record.boundSource) {
    case undefined:
      return record.revocationBoundAtMs === undefined ? null : 'malformed';
    case 'supplied':
    case 'store_assigned':
      return isPositiveSafeInteger(record.revocationBoundAtMs)
        ? { kind: 'bound', ms: record.revocationBoundAtMs, source: record.boundSource }
        : 'malformed';
    case 'tier2_unbounded':
    case 'store_unbounded':
      return record.revocationBoundAtMs === undefined
        ? { kind: 'unbounded', source: record.boundSource }
        : 'malformed';
    default:
      return 'malformed';
  }
}

/**
 * Reads the `bound` a store response echoes. `null` means the response does not prove the
 * semantic (an old code DO, or a malformed echo): the caller treats the code as legacy.
 */
export function parseStoredCodeBound(value: unknown): StoredCodeBound | null {
  if (value === null || typeof value !== 'object') return null;
  const bound = value as Record<string, unknown>;
  if (bound.kind === 'bound') {
    if (
      (bound.source === 'supplied' || bound.source === 'store_assigned') &&
      isPositiveSafeInteger(bound.ms)
    ) {
      return { kind: 'bound', ms: bound.ms, source: bound.source };
    }
    return null;
  }
  if (bound.kind === 'unbounded' && !('ms' in bound)) {
    if (
      bound.source === 'tier2_unbounded' ||
      bound.source === 'store_unbounded' ||
      bound.source === 'non_account'
    ) {
      return { kind: 'unbounded', source: bound.source };
    }
  }
  return null;
}

/** The JTIs a caller presents at registration. */
export interface PresentedTokens {
  accessTokenJti: string;
  refreshTokenJti?: string;
}

export type RegistrationMode =
  | { kind: 'legacy' }
  | {
      kind: 'v2';
      redemptionId: string;
      accessTokenExpiresAtMs: number;
      refresh?: { jti: string; owner: string; clientId: string };
    };

export type RegistrationResult = 'registered' | 'replayed' | 'invalid';

function accessObligation(
  jti: string,
  expiresAtMs: number,
  expirySource: AccessObligation['expirySource'],
  nowMs: number
): AccessObligation {
  return {
    kind: 'access',
    jti,
    expiresAtMs,
    expirySource,
    state: 'pending',
    attempts: 0,
    nextAttemptAtMs: nowMs,
  };
}

function familyObligation(
  firstJti: string,
  clientId: string,
  family: IssuedRefreshFamily | undefined,
  nowMs: number
): FamilyObligation {
  return {
    kind: 'family',
    firstJti,
    clientId: family?.clientId ?? clientId,
    ...(family ? { owner: family.owner } : {}),
    ownerSource: family ? 'registered' : 'unknown',
    state: 'pending',
    attempts: 0,
    nextAttemptAtMs: nowMs,
  };
}

/** Obligations for the JTIs the record itself holds (registered or provisional). */
function obligationsForRecordedTokens(record: AuthorityRecord, nowMs: number): Obligation[] {
  const obligations: Obligation[] = [];
  if (record.issuedAccessTokenJti) {
    obligations.push(
      record.accessTokenExpiresAtMs !== undefined
        ? accessObligation(
            record.issuedAccessTokenJti,
            record.accessTokenExpiresAtMs,
            'registered',
            nowMs
          )
        : accessObligation(
            record.issuedAccessTokenJti,
            nowMs + LEGACY_ACCESS_TOKEN_CEILING_MS,
            'legacy_ceiling',
            nowMs
          )
    );
  }
  if (record.issuedRefreshTokenJti) {
    obligations.push(
      familyObligation(
        record.issuedRefreshTokenJti,
        record.clientId,
        record.issuedRefreshFamily,
        nowMs
      )
    );
  }
  return obligations;
}

/** Obligations for JTIs a registration presents; the owner only when the caller is trusted. */
function obligationsForPresentedTokens(
  record: AuthorityRecord,
  presented: PresentedTokens,
  mode: RegistrationMode,
  trustedOwner: boolean,
  nowMs: number
): Obligation[] {
  const obligations: Obligation[] = [
    mode.kind === 'v2'
      ? accessObligation(presented.accessTokenJti, mode.accessTokenExpiresAtMs, 'registered', nowMs)
      : accessObligation(
          presented.accessTokenJti,
          nowMs + LEGACY_ACCESS_TOKEN_CEILING_MS,
          'legacy_ceiling',
          nowMs
        ),
  ];
  if (presented.refreshTokenJti) {
    const family =
      trustedOwner && mode.kind === 'v2' && mode.refresh
        ? { owner: mode.refresh.owner, clientId: mode.refresh.clientId }
        : undefined;
    obligations.push(familyObligation(presented.refreshTokenJti, record.clientId, family, nowMs));
  }
  return obligations;
}

function obligationKey(obligation: Obligation): string {
  return obligation.kind === 'access'
    ? `access:${obligation.jti}`
    : `family:${obligation.firstJti}`;
}

/** The revision of a family obligation (0 on rows stored without one). */
export function familyObligationRevision(obligation: FamilyObligation): number {
  return obligation.revision ?? 0;
}

/**
 * Adds obligations that are not there yet (by JTI). An existing obligation is kept as it is,
 * except that a pending family obligation with an unknown owner takes a registered owner, and,
 * with `reopenAbsentFamilies` (a registration confirming the refresh JTI was issued), the family
 * obligation's revision advances and it is due now: a pending one stays pending (a settlement in
 * flight from before the confirmation is then stale and dropped), and one settled `absent` is
 * reopened as pending, since the family may have been created after that settlement looked for
 * it. `revoked` and `replaced` are final and never reopened.
 */
export function mergeObligations(
  existing: readonly Obligation[] | undefined,
  added: readonly Obligation[],
  options: { reopenAbsentFamilies?: boolean } = {}
): Obligation[] {
  const merged = (existing ?? []).map((obligation) => ({ ...obligation }));
  const index = new Map(
    merged.map((obligation, position) => [obligationKey(obligation), position])
  );
  for (const obligation of added) {
    const position = index.get(obligationKey(obligation));
    if (position === undefined) {
      index.set(obligationKey(obligation), merged.length);
      merged.push({ ...obligation });
      continue;
    }
    const current = merged[position];
    if (
      options.reopenAbsentFamilies === true &&
      current.kind === 'family' &&
      obligation.kind === 'family' &&
      current.state === 'settled' &&
      current.outcome === 'absent'
    ) {
      const reopened: FamilyObligation = {
        ...current,
        state: 'pending',
        attempts: 0,
        nextAttemptAtMs: obligation.nextAttemptAtMs,
      };
      delete reopened.outcome;
      delete reopened.settledAtMs;
      delete reopened.lastFailure;
      if (obligation.ownerSource === 'registered') {
        reopened.owner = obligation.owner;
        reopened.clientId = obligation.clientId;
        reopened.ownerSource = 'registered';
      }
      reopened.revision = familyObligationRevision(current) + 1;
      merged[position] = reopened;
      continue;
    }
    if (
      options.reopenAbsentFamilies === true &&
      current.kind === 'family' &&
      obligation.kind === 'family' &&
      current.state === 'pending'
    ) {
      const confirmed: FamilyObligation = {
        ...current,
        revision: familyObligationRevision(current) + 1,
        nextAttemptAtMs: Math.min(current.nextAttemptAtMs, obligation.nextAttemptAtMs),
      };
      if (current.ownerSource === 'unknown' && obligation.ownerSource === 'registered') {
        confirmed.owner = obligation.owner;
        confirmed.clientId = obligation.clientId;
        confirmed.ownerSource = 'registered';
      }
      merged[position] = confirmed;
      continue;
    }
    if (
      current.kind === 'family' &&
      obligation.kind === 'family' &&
      current.state === 'pending' &&
      current.ownerSource === 'unknown' &&
      obligation.ownerSource === 'registered'
    ) {
      merged[position] = {
        ...current,
        owner: obligation.owner,
        clientId: obligation.clientId,
        ownerSource: 'registered',
      };
    }
  }
  return merged;
}

function sameObligations(left: readonly Obligation[] | undefined, right: Obligation[]): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right);
}

/**
 * The replay transition of a consume that observed consumed, registered or replayed: the flag is
 * always set and every recorded JTI gets an obligation. `null` when nothing changes.
 */
export function replayTransition<T extends AuthorityRecord>(record: T, nowMs: number): T | null {
  const obligations = mergeObligations(
    record.obligations,
    obligationsForRecordedTokens(record, nowMs)
  );
  if (
    record.replayDetectedBeforeTokenRegistration === true &&
    sameObligations(record.obligations, obligations)
  ) {
    return null;
  }
  return {
    ...record,
    replayDetectedBeforeTokenRegistration: true,
    ...(obligations.length > 0 ? { obligations } : {}),
  };
}

function conflictTransition<T extends AuthorityRecord>(
  record: T,
  presented: PresentedTokens,
  mode: RegistrationMode,
  trustedOwner: boolean,
  nowMs: number
): T {
  const obligations = mergeObligations(
    mergeObligations(record.obligations, obligationsForRecordedTokens(record, nowMs)),
    obligationsForPresentedTokens(record, presented, mode, trustedOwner, nowMs),
    { reopenAbsentFamilies: true }
  );
  return { ...record, replayDetectedBeforeTokenRegistration: true, obligations };
}

/**
 * Registration (old boolean RPC and V2) per the registration table. `next` is the record to
 * persist, or `null` when nothing changes. The old RPC maps `registered` to `true` and every other
 * result to `false`.
 */
export function registrationTransition<T extends AuthorityRecord>(
  record: T | undefined,
  presented: PresentedTokens,
  mode: RegistrationMode,
  nowMs: number
): { result: RegistrationResult; next: T | null } {
  if (!record) return { result: 'invalid', next: null };
  const state = codeAuthorityState(record);
  if (state === 'issued') return { result: 'invalid', next: null };

  const sameRedemption = mode.kind === 'v2' && record.redemptionId === mode.redemptionId;
  const family =
    mode.kind === 'v2' && mode.refresh && presented.refreshTokenJti
      ? { owner: mode.refresh.owner, clientId: mode.refresh.clientId }
      : undefined;

  if (state === 'consumed') {
    if (mode.kind === 'v2' && !sameRedemption) return { result: 'invalid', next: null };
    const recordedAccess = record.issuedAccessTokenJti;
    const recordedRefresh = record.issuedRefreshTokenJti;
    if (recordedAccess === undefined && recordedRefresh === undefined) {
      return {
        result: 'registered',
        next: {
          ...record,
          issuedAccessTokenJti: presented.accessTokenJti,
          ...(presented.refreshTokenJti
            ? { issuedRefreshTokenJti: presented.refreshTokenJti }
            : {}),
          finalizedAtMs: nowMs,
          accessTokenExpiresAtMs:
            mode.kind === 'v2'
              ? mode.accessTokenExpiresAtMs
              : nowMs + LEGACY_ACCESS_TOKEN_CEILING_MS,
          ...(family ? { issuedRefreshFamily: family } : {}),
        },
      };
    }
    const provisionalMatches =
      recordedAccess === presented.accessTokenJti &&
      (recordedRefresh === undefined ||
        presented.refreshTokenJti === undefined ||
        recordedRefresh === presented.refreshTokenJti);
    if (provisionalMatches) {
      return {
        result: 'registered',
        next: {
          ...record,
          ...(recordedRefresh === undefined && presented.refreshTokenJti
            ? { issuedRefreshTokenJti: presented.refreshTokenJti }
            : {}),
          finalizedAtMs: nowMs,
          ...(mode.kind === 'v2' ? { accessTokenExpiresAtMs: mode.accessTokenExpiresAtMs } : {}),
          ...(family ? { issuedRefreshFamily: family } : {}),
        },
      };
    }
    return {
      result: 'replayed',
      next: conflictTransition(record, presented, mode, sameRedemption, nowMs),
    };
  }

  if (state === 'registered') {
    if (
      record.issuedAccessTokenJti === presented.accessTokenJti &&
      record.issuedRefreshTokenJti === presented.refreshTokenJti
    ) {
      return { result: 'registered', next: null };
    }
    return {
      result: 'replayed',
      next: conflictTransition(record, presented, mode, sameRedemption, nowMs),
    };
  }

  // Replayed: a late registration attaches its JTIs (owner only from the redeeming caller). The
  // legacy JTI fields are filled when empty, as old code would, so a later replay read by old
  // code still names them.
  return { result: 'replayed', next: attachTransition(record, presented, mode, nowMs) };
}

/** Attaches the presented JTIs of a replayed code as obligations. */
export function attachTransition<T extends AuthorityRecord>(
  record: T,
  presented: PresentedTokens,
  mode: RegistrationMode,
  nowMs: number
): T | null {
  const trustedOwner = mode.kind === 'v2' && record.redemptionId === mode.redemptionId;
  // The registration confirms its refresh JTI was issued: an `absent` settlement is reopened.
  const obligations = mergeObligations(
    mergeObligations(record.obligations, obligationsForRecordedTokens(record, nowMs)),
    obligationsForPresentedTokens(record, presented, mode, trustedOwner, nowMs),
    { reopenAbsentFamilies: true }
  );
  const fillAccess = record.issuedAccessTokenJti === undefined;
  const fillRefresh =
    record.issuedRefreshTokenJti === undefined && presented.refreshTokenJti !== undefined;
  if (!fillAccess && !fillRefresh && sameObligations(record.obligations, obligations)) {
    return null;
  }
  return {
    ...record,
    ...(fillAccess ? { issuedAccessTokenJti: presented.accessTokenJti } : {}),
    ...(fillRefresh ? { issuedRefreshTokenJti: presented.refreshTokenJti } : {}),
    obligations,
  };
}

/** `abandonTransition` outcome: whether the presented tokens are now held, and how. */
export interface AbandonOutcome {
  result: 'held' | 'invalid';
  /** Obligations of the presented tokens still pending (the alarm settles them). */
  pending: number;
  /** Obligations of the presented tokens already settled. */
  settled: number;
}

/**
 * Abandonment of an issuance the redeeming caller will not return (a failed registration, a
 * failed finalization): its access JTI and refresh family become obligations, pending until the
 * alarm settles them, whatever the state of the code. Only the caller that consumed the code (same
 * redemption id) may abandon; any other request is `invalid` and changes nothing.
 *
 * The state is not changed: the code stays consumed (or registered, or replayed), so a later
 * presentation of it is still a replay through `replayTransition`. An absent-settled family
 * obligation is reopened (the caller confirms the family exists). Idempotent: a repeat that adds
 * nothing writes nothing.
 */
export function abandonTransition<T extends AuthorityRecord>(
  record: T | undefined,
  presented: PresentedTokens,
  mode: Extract<RegistrationMode, { kind: 'v2' }>,
  nowMs: number
): { next: T | null } & AbandonOutcome {
  if (
    !record ||
    codeAuthorityState(record) === 'issued' ||
    record.redemptionId === undefined ||
    record.redemptionId !== mode.redemptionId
  ) {
    return { result: 'invalid', next: null, pending: 0, settled: 0 };
  }
  const recorded = mergeObligations(
    record.obligations,
    obligationsForRecordedTokens(record, nowMs)
  );
  const added = obligationsForPresentedTokens(record, presented, mode, true, nowMs);
  const keys = new Set(added.map(obligationKey));
  const absentFamily = recorded.some(
    (obligation) =>
      keys.has(obligationKey(obligation)) &&
      obligation.kind === 'family' &&
      obligation.state === 'settled' &&
      obligation.outcome === 'absent'
  );
  const plain = mergeObligations(recorded, added);
  const obligations =
    absentFamily || !sameObligations(record.obligations, plain)
      ? mergeObligations(recorded, added, { reopenAbsentFamilies: true })
      : plain;
  const held = obligations.filter((obligation) => keys.has(obligationKey(obligation)));
  const counts = {
    pending: held.filter((obligation) => obligation.state === 'pending').length,
    settled: held.filter((obligation) => obligation.state === 'settled').length,
  };
  const changed = !sameObligations(record.obligations, obligations);
  return {
    result: 'held',
    next: changed ? { ...record, obligations } : null,
    ...counts,
  };
}

/** The outcome of settling one access obligation, applied by a CAS on `pending`. */
export interface AccessSettlementResult {
  jti: string;
  attempted: boolean;
  monotonicProven: boolean;
  confirmingWriteDone: boolean;
  settled: boolean;
  failure?: ObligationFailure;
}

/** First retry delay after a failed or unproven settlement (the alarm retries from there). */
export const SETTLEMENT_RETRY_BASE_MS = 30_000;
/** Longest retry delay: the backoff doubles from 30 s up to 15 min. */
export const SETTLEMENT_RETRY_MAX_MS = 900_000;

/** The delay before the next settlement attempt after `attempts` attempts (30 s → 15 min). */
export function settlementRetryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts, 1) - 1, 16);
  return Math.min(SETTLEMENT_RETRY_BASE_MS * 2 ** exponent, SETTLEMENT_RETRY_MAX_MS);
}

/** Applies settlement results to the obligations that are still pending (CAS on `pending`). */
export function applyAccessSettlements<T extends AuthorityRecord>(
  record: T,
  results: ReadonlyMap<string, AccessSettlementResult>,
  nowMs: number
): T | null {
  if (!record.obligations || results.size === 0) return null;
  let changed = false;
  const obligations = record.obligations.map((obligation): Obligation => {
    if (obligation.kind !== 'access' || obligation.state !== 'pending') return obligation;
    const result = results.get(obligation.jti);
    if (!result) return obligation;
    changed = true;
    const monotonicProven = obligation.monotonicProven === true || result.monotonicProven;
    const confirmingWriteDone =
      obligation.confirmingWriteDone === true || result.confirmingWriteDone;
    const settled = result.settled || (monotonicProven && confirmingWriteDone);
    const attempts = obligation.attempts + (result.attempted ? 1 : 0);
    const next: AccessObligation = {
      ...obligation,
      attempts,
      ...(monotonicProven ? { monotonicProven: true } : {}),
      ...(confirmingWriteDone ? { confirmingWriteDone: true } : {}),
      state: settled ? 'settled' : 'pending',
      nextAttemptAtMs: settled
        ? obligation.nextAttemptAtMs
        : nowMs + settlementRetryDelayMs(attempts),
    };
    if (settled) delete next.lastFailure;
    else if (result.failure) next.lastFailure = result.failure;
    return next;
  });
  return changed ? { ...record, obligations } : null;
}

export function pendingAccessObligations(record: AuthorityRecord): AccessObligation[] {
  return (record.obligations ?? []).filter(
    (obligation): obligation is AccessObligation =>
      obligation.kind === 'access' && obligation.state === 'pending'
  );
}

export function pendingFamilyObligations(record: AuthorityRecord): FamilyObligation[] {
  return (record.obligations ?? []).filter(
    (obligation): obligation is FamilyObligation =>
      obligation.kind === 'family' && obligation.state === 'pending'
  );
}

/**
 * The outcome of one family settlement call (§3.5): proof, or why it stays pending, with the
 * obligation revision the runner observed before the call.
 */
export type FamilySettlementResult = FamilySettlementCallResult & { revision: number };

/** What one settlement call answers, before the runner tags it with the observed revision. */
export type FamilySettlementCallResult =
  | { firstJti: string; outcome: 'revoked' | 'absent' | 'replaced'; owner?: string }
  | { firstJti: string; pending: 'unresolved' | ObligationFailure };

/**
 * Applies family settlement results to the obligations that are still pending (CAS on `pending`
 * and on the observed revision). A result observed at an older revision (a registration confirmed
 * issuance meanwhile) is dropped, whatever its outcome: the obligation stays pending and is due
 * now. `revoked`/`replaced` are not exempt: a family re-created under the same first JTI after
 * the call (for example a retried creation) would otherwise stay alive; dropping costs one retry.
 */
export function applyFamilySettlements<T extends AuthorityRecord>(
  record: T,
  results: ReadonlyMap<string, FamilySettlementResult>,
  nowMs: number
): T | null {
  if (!record.obligations || results.size === 0) return null;
  let changed = false;
  const obligations = record.obligations.map((obligation): Obligation => {
    if (obligation.kind !== 'family' || obligation.state !== 'pending') return obligation;
    const result = results.get(obligation.firstJti);
    if (!result) return obligation;
    changed = true;
    if (result.revision !== familyObligationRevision(obligation)) {
      return { ...obligation, nextAttemptAtMs: Math.min(obligation.nextAttemptAtMs, nowMs) };
    }
    const attempts = obligation.attempts + 1;
    if ('outcome' in result) {
      const next: FamilyObligation = {
        ...obligation,
        attempts,
        state: 'settled',
        outcome: result.outcome,
        settledAtMs: nowMs,
      };
      if (result.owner !== undefined && obligation.ownerSource === 'unknown') {
        next.owner = result.owner;
        next.ownerSource = 'resolved';
      }
      delete next.lastFailure;
      return next;
    }
    const next: FamilyObligation = {
      ...obligation,
      attempts,
      nextAttemptAtMs: nowMs + settlementRetryDelayMs(attempts),
    };
    if (result.pending === 'unresolved') delete next.lastFailure;
    else next.lastFailure = result.pending;
    return next;
  });
  return changed ? { ...record, obligations } : null;
}

/**
 * Whether an obligation still needs settlement: family obligations until settled (no time
 * cutoff); access obligations until settled or until their token has expired.
 */
export function isLivePendingObligation(obligation: Obligation, nowMs: number): boolean {
  if (obligation.state !== 'pending') return false;
  return obligation.kind === 'family' || obligation.expiresAtMs > nowMs;
}

export function hasLivePendingObligations(record: AuthorityRecord, nowMs: number): boolean {
  return (record.obligations ?? []).some((obligation) =>
    isLivePendingObligation(obligation, nowMs)
  );
}

/**
 * How long a family obligation settled `absent` keeps its code row. `absent` proves only that no
 * family existed when settlement looked; the redeeming request may still create the family and
 * register its refresh JTI, which reopens the obligation, and that needs the row. Such a
 * registration comes from the request that consumed the code (a Worker invocation, far shorter
 * than this), so after the window `absent` is final. 24 h, the longest access-token lifetime.
 */
export const ABSENT_FAMILY_REGISTRATION_WINDOW_MS = 86_400_000;

function awaitsLateRegistration(obligation: Obligation, nowMs: number): boolean {
  return (
    obligation.kind === 'family' &&
    obligation.state === 'settled' &&
    obligation.outcome === 'absent' &&
    (obligation.settledAtMs ?? 0) + ABSENT_FAMILY_REGISTRATION_WINDOW_MS > nowMs
  );
}

/**
 * Retention (§3.4): whether a row must be kept on every deletion path. A live pending obligation
 * keeps it, and so does a family obligation settled `absent` within the late-registration window
 * (it needs no settlement or wake-up, only the row a registration reopens it on). `revoked` and
 * `replaced` are final.
 */
export function retainsCodeRow(record: AuthorityRecord, nowMs: number): boolean {
  return (record.obligations ?? []).some(
    (obligation) =>
      isLivePendingObligation(obligation, nowMs) || awaitsLateRegistration(obligation, nowMs)
  );
}

/** The earliest `nextAttemptAtMs` of the live pending obligations, or `null` when none. */
export function earliestPendingAttemptMs(record: AuthorityRecord, nowMs: number): number | null {
  let earliest: number | null = null;
  for (const obligation of record.obligations ?? []) {
    if (!isLivePendingObligation(obligation, nowMs)) continue;
    if (earliest === null || obligation.nextAttemptAtMs < earliest) {
      earliest = obligation.nextAttemptAtMs;
    }
  }
  return earliest;
}
