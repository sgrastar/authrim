/**
 * Pure rules of an account lifecycle transition in the Core database (Core decides): what the
 * account's `metadata_json` becomes, and when a transition is refused, a retry, or superseded.
 * The JSON is patched here, in TypeScript, so the SQL that writes it stays portable (no
 * json_set / json_extract) and compares the raw text it read (see core-store.ts).
 */
import type { AccountAuthenticationLifecycle } from '../../durable-objects/SessionRevocationStore';

export type AccountLifecycleErrorCode =
  | 'account_not_found'
  | 'account_status_contended'
  | 'account_metadata_unrepresentable'
  | 'account_lifecycle_conflict'
  | 'account_lifecycle_terminal'
  | 'account_status_metadata_key_invalid'
  | 'lifecycle_divergence_terminal'
  | 'account_deletion_plan_invalid';

export class AccountLifecycleError extends Error {
  constructor(readonly code: AccountLifecycleErrorCode) {
    super(code);
    this.name = 'AccountLifecycleError';
  }
}

/** The Core account as one transition attempt read it (snapshot S). */
export interface CoreLifecycleSnapshot {
  tenantId: string;
  accountId: string;
  userId: string;
  /** identity_accounts.lifecycle_state as read. */
  lifecycleState: string;
  /** identity_accounts.metadata_json, raw (the CAS compares this exact text, or IS NULL). */
  metadataJson: string | null;
  primarySubjectId: string | null;
  subjectLifecycleState: string | null;
  directoryPublicationState: string | null;
  /** identity_accounts.registration_state (for the account.updated event); absent in old fixtures. */
  registrationState?: string | null;
  /** Parsed metadata (refused earlier when unrepresentable). */
  metadata: Record<string, unknown>;
  versionMs: number | null;
  operationId: string | null;
  /** Read only for a deletion's acceptance or adoption (readCoreLifecycleSnapshot `deletion`). */
  deletion?: CoreDeletionColumns;
}

/** The Core columns a deletion's preconditions read, with the snapshot (same read). */
export interface CoreDeletionColumns {
  accountType: string;
  accountRouteGeneration: number;
  deletedAt: number | null;
  /**
   * A legal hold stands: the hold authority columns are not inactive, or an active hold row
   * exists for the account (the same reading as the hold guards).
   */
  held: boolean;
  /** The account's guest lifecycle is being deleted by the guest saga (K8). */
  guestDeleting: boolean;
}

const METADATA_KEY = /^[a-z][a-z0-9_]{0,63}$/u;
/**
 * The request-order time of the account's last transition (when its work was asked for), kept
 * apart from `lifecycle_version_ms` (the monotonic version Core chose when it ran, which adopt and
 * the CAS follow). "Superseded" compares request-order times only.
 */
export const LIFECYCLE_REQUESTED_AT_KEY = 'lifecycle_requested_at_ms';
/**
 * The account deletion's persisted plan (what the deletion was asked to do, for resume and
 * recovery). Written only through a request's `deletionPlan` with lifecycle `deleting`; every
 * later transition carries it (decide keeps the metadata it does not own).
 */
export const LIFECYCLE_DELETION_PLAN_KEY = 'lifecycle_deletion_plan';
const RESERVED_KEYS = new Set([
  'status',
  'lifecycle_version_ms',
  'lifecycle_operation_id',
  LIFECYCLE_REQUESTED_AT_KEY,
  LIFECYCLE_DELETION_PLAN_KEY,
]);
/** Significant decimal digits a double carries through parse and stringify. */
const SAFE_SIGNIFICANT_DIGITS = 15;
/** The smallest positive normal double (2^-1022). */
const MIN_NORMAL_DOUBLE = 2.2250738585072014e-308;

/**
 * Every number literal of a JSON text, outside its strings. The text is valid JSON already.
 */
function numberLiterals(text: string): string[] {
  const literals: string[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1;
      index += 1;
      continue;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const end = scanNumberLiteral(text, index);
      if (end > index) {
        literals.push(text.slice(index, end));
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return literals;
}

/**
 * Whether a JSON number literal keeps its value through JSON.parse and JSON.stringify, closed
 * under that round trip: the literal JSON.stringify writes for it must pass too (1e20 is written
 * as an unsafe integer and refused, so a row accepted once is accepted on every later write).
 */
export function isRepresentableJsonNumber(literal: string): boolean {
  if (!passesNumberLiteralCheck(literal)) return false;
  const canonical = JSON.stringify(Number(literal));
  return Number(canonical) === Number(literal) && passesNumberLiteralCheck(canonical);
}

/** Longer than this, a number literal is refused outright (no double needs it). */
const MAX_NUMBER_LITERAL_LENGTH = 400;

const isDigit = (char: string | undefined) => char !== undefined && char >= '0' && char <= '9';

/**
 * The end of the JSON number literal starting at `start` (`start` itself when there is none), in
 * one pass with no backtracking: `-? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)?`.
 */
function scanNumberLiteral(text: string, start: number): number {
  let index = start;
  if (text[index] === '-') index += 1;
  if (text[index] === '0') index += 1;
  else if (isDigit(text[index])) while (isDigit(text[index])) index += 1;
  else return start;
  if (text[index] === '.' && isDigit(text[index + 1])) {
    index += 1;
    while (isDigit(text[index])) index += 1;
  }
  if (text[index] === 'e' || text[index] === 'E') {
    let exponent = index + 1;
    if (text[exponent] === '+' || text[exponent] === '-') exponent += 1;
    if (isDigit(text[exponent])) {
      while (isDigit(text[exponent])) exponent += 1;
      index = exponent;
    }
  }
  return index;
}

function passesNumberLiteralCheck(literal: string): boolean {
  if (literal.length === 0 || literal.length > MAX_NUMBER_LITERAL_LENGTH) return false;
  if (scanNumberLiteral(literal, 0) !== literal.length) return false;
  const value = Number(literal);
  if (!Number.isFinite(value)) return false;
  // The mantissa's digits (integer and fraction, before any exponent), in one pass.
  let index = literal[0] === '-' ? 1 : 0;
  let digits = '';
  let integerOnly = true;
  for (; index < literal.length; index += 1) {
    const char = literal[index];
    if (char === 'e' || char === 'E') {
      integerOnly = false;
      break;
    }
    if (char === '.') integerOnly = false;
    else digits += char;
  }
  if (integerOnly) return Number.isSafeInteger(value);
  let first = 0;
  while (first < digits.length && digits[first] === '0') first += 1;
  let last = digits.length;
  while (last > first && digits[last - 1] === '0') last -= 1;
  const significant = last - first;
  if (significant > SAFE_SIGNIFICANT_DIGITS) return false;
  // A non-zero literal that underflows to 0, or into the subnormal range (fewer bits than 15
  // digits need), comes back as another number.
  if (value === 0) return significant === 0;
  return Math.abs(value) >= MIN_NORMAL_DOUBLE;
}

/**
 * The account metadata as an object. NULL is an empty object (and is compared as IS NULL); text
 * that is not a JSON object, or holds a number that would change through parse and stringify, is
 * refused: rewriting it would change data this transition does not own.
 */
export function parseAccountMetadata(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AccountLifecycleError('account_metadata_unrepresentable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AccountLifecycleError('account_metadata_unrepresentable');
  }
  if (!numberLiterals(raw).every(isRepresentableJsonNumber)) {
    throw new AccountLifecycleError('account_metadata_unrepresentable');
  }
  return parsed as Record<string, unknown>;
}

export function recordedLifecycleVersion(metadata: Record<string, unknown>): number | null {
  const value = metadata.lifecycle_version_ms;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The request-order time of the last transition. Legacy rows (written before the key existed)
 * fall back to the recorded version, the comparison they were written under.
 */
export function recordedLifecycleRequestedAt(metadata: Record<string, unknown>): number | null {
  const value = metadata[LIFECYCLE_REQUESTED_AT_KEY];
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  return recordedLifecycleVersion(metadata);
}

/** The recorded request time only (null on a legacy row), without the version fallback. */
function recordedRequestTime(metadata: Record<string, unknown>): number | null {
  const value = metadata[LIFECYCLE_REQUESTED_AT_KEY];
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The recorded request time a request is ordered against: a new request (an administrator's)
 * against the recorded request time only, a job against it or, on a legacy row, the version.
 */
export function recordedRequestTimeFor(
  metadata: Record<string, unknown>,
  request: Pick<LifecycleTransitionRequest, 'newRequest'>
): number | null {
  return request.newRequest === true
    ? recordedRequestTime(metadata)
    : recordedLifecycleRequestedAt(metadata);
}

export function recordedLifecycleOperation(metadata: Record<string, unknown>): string | null {
  const value = metadata.lifecycle_operation_id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const AUTH_LIFECYCLES = new Set<string>(['suspended', 'locked', 'deleting', 'deleted']);

/**
 * The authentication lifecycle the Core rows stand for (the same reading sign-in hydration
 * uses): active only when the account, its subject and its directory publication all are.
 */
export function authLifecycleOfCore(input: {
  lifecycleState: string;
  subjectLifecycleState: string | null;
  directoryPublicationState: string | null;
}): AccountAuthenticationLifecycle {
  if (
    input.lifecycleState === 'active' &&
    (input.subjectLifecycleState === null || input.subjectLifecycleState === 'active') &&
    (input.directoryPublicationState === null || input.directoryPublicationState === 'active')
  )
    return 'active';
  const candidate =
    input.lifecycleState !== 'active' ? input.lifecycleState : (input.subjectLifecycleState ?? '');
  return AUTH_LIFECYCLES.has(candidate)
    ? (candidate as AccountAuthenticationLifecycle)
    : 'inactive';
}

/** Core's lifecycle for the auth state to adopt: version at least 1 (1 when none recorded). */
export function coreLifecycleToAdopt(snapshot: CoreLifecycleSnapshot): {
  lifecycle: AccountAuthenticationLifecycle;
  versionMs: number;
  operationId: string | null;
} {
  return {
    lifecycle: authLifecycleOfCore(snapshot),
    versionMs: snapshot.versionMs ?? 1,
    operationId: snapshot.operationId,
  };
}

/** What the revoking-epoch rule reads from an authentication state. */
export interface RevocationEpochState {
  revokedAfterMs: number | null;
  lastLoginAtMs: number | null;
}

/**
 * The epoch a revoking move sets (a denying lifecycle apply or adoption, a revoke-all), with no
 * clock term. Every bound handed out before the move is at or below it:
 * - an epoch-relative bound (Tier 2, or a clamped clock-derived one) is at most prev + 1;
 * - a registered or reserved bound is at most the watermark `lastLoginAtMs`.
 * `versionMs` keeps the epoch at or past the transition version, as before.
 */
export function nextRevocationEpoch(state: RevocationEpochState, versionMs: number): number {
  return Math.max((state.revokedAfterMs ?? 0) + 2, (state.lastLoginAtMs ?? 0) + 1, versionMs);
}

/**
 * A new transition's version: past now, Core's recorded one, the auth state's, and the auth
 * state's epoch and watermark (so a new denying transition is never read as already settled by an
 * epoch that a revoke-all or a bound ahead of the clock moved past the clock).
 */
export function nextTransitionVersion(
  nowMs: number,
  coreVersionMs: number | null,
  authVersionMs: number | null,
  authState?: RevocationEpochState | null
): number {
  return Math.max(
    nowMs,
    (coreVersionMs ?? 0) + 1,
    (authVersionMs ?? 0) + 1,
    (authState?.revokedAfterMs ?? 0) + 2,
    (authState?.lastLoginAtMs ?? 0) + 1
  );
}

export interface LifecycleTransitionRequest {
  /** identity_accounts.lifecycle_state to set. */
  lifecycleState: string;
  /** metadata_json.status to set; omitted: kept as it is (a provisioning stage change). */
  status?: string;
  metadataPatch?: Record<string, unknown>;
  operationId: string;
  /**
   * When the request was received, captured at the caller's entry (a retried job keeps its job's
   * request time). Required, so every caller orders by request time: when Core already recorded a
   * transition requested at or after it by another operation, this one is superseded.
   */
  requestedVersionMs: number;
  /**
   * A new request (an administrator's), its `requestedVersionMs` taken when it was received. On a
   * legacy row (no recorded request time) it is never superseded: the recorded version is an
   * execution time, not a request time.
   */
  newRequest?: boolean;
  /**
   * Set the account only, leaving its subject as it is (a provisioning stage change, such as
   * required custom claims, never lifts or replaces a restriction set on the subject).
   */
  accountOnly?: boolean;
  /**
   * Lifecycles this request never replaces, judged on each attempt's own snapshot (a restriction
   * set meanwhile by another operation wins): the request is then superseded.
   */
  keepLifecycles?: readonly string[];
  /**
   * The account deletion's plan (LIFECYCLE_DELETION_PLAN_KEY), written with the move to
   * `deleting` only. The same operation repeated with another plan is a conflict.
   */
  deletionPlan?: Record<string, unknown>;
}

export type LifecycleDecision =
  | { kind: 'already_applied'; versionMs: number | null }
  | { kind: 'superseded' }
  | { kind: 'write'; lifecycleState: string; metadataJson: string; versionMs: number };

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function validateMetadataPatch(patch: Record<string, unknown> | undefined): void {
  for (const key of Object.keys(patch ?? {})) {
    if (!METADATA_KEY.test(key) || RESERVED_KEYS.has(key))
      throw new AccountLifecycleError('account_status_metadata_key_invalid');
  }
}

/**
 * The decision for one transition over snapshot S at version `versionMs` (from
 * nextTransitionVersion, so past S's recorded version).
 */
export function decideLifecycleTransition(
  snapshot: CoreLifecycleSnapshot,
  request: LifecycleTransitionRequest,
  versionMs: number
): LifecycleDecision {
  validateMetadataPatch(request.metadataPatch);
  if (request.deletionPlan !== undefined && request.lifecycleState !== 'deleting')
    throw new AccountLifecycleError('account_deletion_plan_invalid');
  const terminal = request.lifecycleState === 'deleting' || request.lifecycleState === 'deleted';
  const sameOperation = snapshot.operationId === request.operationId;
  if (sameOperation) {
    const sameContent =
      snapshot.lifecycleState === request.lifecycleState &&
      (request.status === undefined || snapshot.metadata.status === request.status) &&
      Object.entries(request.metadataPatch ?? {}).every(([key, value]) =>
        sameJson(snapshot.metadata[key], value)
      ) &&
      (request.deletionPlan === undefined ||
        sameJson(snapshot.metadata[LIFECYCLE_DELETION_PLAN_KEY], request.deletionPlan));
    if (!sameContent) throw new AccountLifecycleError('account_lifecycle_conflict');
    return { kind: 'already_applied', versionMs: snapshot.versionMs };
  }
  // Deletion only goes forward, and a deleted account is final.
  if (snapshot.lifecycleState === 'deleted')
    throw new AccountLifecycleError('account_lifecycle_terminal');
  if (snapshot.lifecycleState === 'deleting' && !terminal)
    throw new AccountLifecycleError('account_lifecycle_terminal');
  if (request.keepLifecycles?.includes(snapshot.lifecycleState)) return { kind: 'superseded' };
  // Request order, not execution order: a job asked for earlier than the transition Core holds
  // was asked for is superseded by it. A new request (no request time) never is.
  const recordedRequestedAt = recordedRequestTimeFor(snapshot.metadata, request);
  // Strictly later only: the transitions of one request share its time, and the one processed
  // later wins (a SCIM claims sync, then its `active`). The legacy fallback is judged the same way.
  if (recordedRequestedAt !== null && recordedRequestedAt > request.requestedVersionMs)
    return { kind: 'superseded' };
  if (snapshot.versionMs !== null && versionMs <= snapshot.versionMs)
    throw new Error('account_lifecycle_version_invalid');
  const metadata = {
    ...snapshot.metadata,
    ...(request.metadataPatch ?? {}),
    ...(request.status !== undefined ? { status: request.status } : {}),
    ...(request.deletionPlan !== undefined
      ? { [LIFECYCLE_DELETION_PLAN_KEY]: request.deletionPlan }
      : {}),
    lifecycle_version_ms: versionMs,
    lifecycle_operation_id: request.operationId,
    // A new request was asked for now: its own version is its request time.
    [LIFECYCLE_REQUESTED_AT_KEY]: request.requestedVersionMs,
  };
  const metadataJson = JSON.stringify(metadata);
  // The composed text is checked as every later read checks it: a value the next transition would
  // refuse (a fractional deadline, say) is refused now, before the CAS, and nothing is written.
  parseAccountMetadata(metadataJson);
  return { kind: 'write', lifecycleState: request.lifecycleState, metadataJson, versionMs };
}
