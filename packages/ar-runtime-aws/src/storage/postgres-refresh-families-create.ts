/**
 * Creation of a refresh token family on PostgreSQL. A new grant replaces the user's earlier family
 * for the client, whatever its state, by a compare-and-swap like every other write: the row is read,
 * then inserted while there is none or replaced at exactly the family and revision read. A write
 * whose acknowledgement was lost and that commits later can then only land on the row it was decided
 * on, never on a family created, handed out, rotated or revoked since.
 */
import { randomUUID } from 'node:crypto';
import { RefreshFamilyOutcomeUnknownError } from '@authrim/ar-lib-core/utils/runtime-ports';
import {
  normalizeRefreshTokenAuthContext,
  type CreateFamilyResult,
} from '@authrim/ar-lib-core/durable-objects/RefreshTokenRotator';
import {
  classifyFamilyBound,
  isNonAccountFamilyOwner,
  parseFamilyBoundInput,
  type FamilyBoundSource,
} from '@authrim/ar-lib-core/durable-objects/refresh-family-bound';
import type { RefreshTokenLifetimePolicy } from '@authrim/ar-lib-core/durable-objects/RefreshTokenRotator';
import {
  TOKEN_REVOCATION_MAX_TTL_SECONDS,
  type RefreshFamilyCreateRequest,
} from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { PostgresQueryClient } from './postgres-transient-state';
import {
  DB_NOW_MS,
  FAMILIES_TABLE,
  familyStoreUnavailable,
  readFamily,
  runWrite,
  type FamilyLocator,
  type FamilyState,
} from './postgres-refresh-families-record';
import { isBoundedIdentifier } from './postgres-refresh-families-rules';

const MAX_JTI_LENGTH = 256;
const MAX_SCOPE_LENGTH = 4096;
const MAX_JSON_BYTES = 64 * 1024;
/** Read-and-write rounds of a creation: the first try and retries after a lost race or answer. */
const CREATE_ROUNDS = 5;
/**
 * How long after the read that decided it an insertion may still take effect (and never longer
 * than the family's lifetime), by the database clock the statement reads. Past it the statement
 * inserts nothing. Within it, a row the user has for the client stops the insertion: any row
 * created after that read (this call's own family or another exchange's, however it has been
 * rotated, revoked or replaced since) is kept until it is at least `MIN_ROW_AGE_BEFORE_REMOVAL_MS`
 * old, so an insertion of this call that the server runs late either finds that row and does
 * nothing or runs past its window and does nothing. It never brings back a family that was handed
 * out, has ended and has been removed.
 */
export const INSERT_LANDING_WINDOW_MS = 60_000;
/**
 * The least age (from `created_at_ms`) at which a family's row may be removed, whatever its removal
 * time says. Twice the insertion window: the window is measured from the clock a statement reads
 * when it starts, and the statement may commit up to about as long again after that reading.
 */
export const MIN_ROW_AGE_BEFORE_REMOVAL_MS = 2 * INSERT_LANDING_WINDOW_MS;

/** Reads the account's revocation epoch, for a family created without a bound (older callers). */
export type FamilyRevocationEpochReader = (
  tenantId: string,
  userId: string
) => Promise<number | null>;

export function invalid(message: string): never {
  throw new Error(`invalid_request: ${message}`);
}

export const REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE = 'refresh_family_lifetime_out_of_range';

/** A JWT ID as the revocation store keeps it: bounded, no control characters. */
function isJti(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_JTI_LENGTH) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 256 &&
    value.every((name) => typeof name === 'string' && name.length <= 256)
  );
}

/** A lifetime this store can revoke for its whole length (the revocation store's ceiling). */
export function assertLifetimeSeconds(seconds: unknown): void {
  if (
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    seconds > TOKEN_REVOCATION_MAX_TTL_SECONDS
  ) {
    throw new Error(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
  }
}

/**
 * A lifetime model this store can keep a family under, at its creation and at every rotation.
 * A sliding family is renewed at every rotation, so only its absolute end bounds how long the row
 * and its revocation records must be kept: sliding without an absolute end, or with one beyond
 * the ceiling, is refused. Tenant readiness checks the tenant's setting, but a client may
 * override it, so the bound is enforced here too.
 */
export function assertLifetimePolicy(policy: RefreshTokenLifetimePolicy): void {
  if (policy === null || typeof policy !== 'object') invalid('Invalid refresh token lifetime');
  assertLifetimeSeconds(policy.ttl);
  if (typeof policy.sliding !== 'boolean') invalid('Invalid refresh token lifetime');
  if (policy.absoluteTtl !== null) {
    if (typeof policy.absoluteTtl !== 'number' || !Number.isFinite(policy.absoluteTtl)) {
      invalid('Invalid refresh token lifetime');
    }
    if (policy.absoluteTtl <= 0) invalid('Invalid refresh token lifetime');
  }
  if (policy.sliding) {
    if (policy.absoluteTtl === null) throw new Error(REFRESH_FAMILY_LIFETIME_OUT_OF_RANGE);
    assertLifetimeSeconds(policy.absoluteTtl);
  }
}

/** The rotator's resource audience normalisation: trimmed, one value unwrapped, empty dropped. */
function normalizeResourceAudience(value: unknown): string | string[] | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item): item is string => typeof item === 'string' && item.trim().length > 0)
  ) {
    const normalized = value.map((item) => item.trim());
    return normalized.length === 1 ? normalized[0] : normalized;
  }
  return undefined;
}

function jsonOrNull(value: unknown): string | null {
  if (value === undefined) return null;
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).length > MAX_JSON_BYTES)
    invalid('Refresh token family too large');
  return json;
}

type BoundFields = { ms?: number; source?: FamilyBoundSource };
/**
 * Creates the user's family for the client at version 1, replacing an earlier one. A caller that
 * supplies no bound (older code) gets the epoch-relative one as `store_assigned`, or
 * `store_unbounded` when the epoch cannot be read; a non-account family gets none.
 */
export async function createRefreshFamily(
  db: PostgresQueryClient,
  readRevocationEpoch: FamilyRevocationEpochReader | undefined,
  request: RefreshFamilyCreateRequest
): Promise<CreateFamilyResult> {
  if (
    !isJti(request.jti) ||
    !isBoundedIdentifier(request.userId) ||
    typeof request.scope !== 'string' ||
    request.scope.length > MAX_SCOPE_LENGTH ||
    (request.consentGeneration !== undefined &&
      (!Number.isSafeInteger(request.consentGeneration) || request.consentGeneration < 0)) ||
    (request.releaseApproval !== undefined && !isStringList(request.releaseApproval)) ||
    (request.issuedSubject !== undefined && !isBoundedIdentifier(request.issuedSubject)) ||
    (request.sessionId !== undefined && !isBoundedIdentifier(request.sessionId)) ||
    (request.sid !== undefined && !isBoundedIdentifier(request.sid))
  ) {
    invalid('Invalid refresh token family input');
  }
  assertLifetimeSeconds(request.ttl);
  // A family whose lifetime model rotation would refuse could never be refreshed: not created.
  if (request.lifetime !== undefined) assertLifetimePolicy(request.lifetime);
  const bound = await boundFor(request, readRevocationEpoch);
  const values: unknown[] = [
    request.tenantId,
    request.jti,
    request.clientId,
    request.userId,
    request.ttl * 1000,
    request.scope,
    jsonOrNull(normalizeResourceAudience(request.resourceAudience)),
    jsonOrNull(normalizeRefreshTokenAuthContext(request.authContext)),
    request.consentGeneration ?? null,
    jsonOrNull(request.releaseApproval),
    request.issuedSubject ?? null,
    bound.ms ?? null,
    bound.source ?? null,
    request.sessionId ?? null,
    request.sid ?? null,
  ];
  const locator: FamilyLocator = {
    by: 'user',
    tenantId: request.tenantId,
    clientId: request.clientId,
    userId: request.userId,
  };
  const landingWindowMs = Math.min(request.ttl * 1000, INSERT_LANDING_WINDOW_MS);
  // Every write of this call whose acknowledgement was lost: any of them may still commit.
  const lost = new Set<string>();
  // The families those writes were to replace. Such a family seen again in the row shows none of
  // them landed, since a family is only ever created once and a replaced one never comes back.
  const replaced = new Set<string>();
  // The family is ours once the row carries this JWT ID (a fresh one, never reused) or a write of
  // this call, even if a rotation or revocation has changed it since: those came after it, as they
  // would have on the rotator. It cannot have been replaced and then brought back: a late write
  // lands only on the row it was decided on, which the replacement no longer is.
  const ours = (state: FamilyState | undefined) =>
    state !== undefined && (state.family.first_jti === request.jti || lost.has(state.lastWriteId));
  const readOrUnknown = async () => {
    try {
      return await readFamily(db, locator);
    } catch (error) {
      if (lost.size > 0) throw new RefreshFamilyOutcomeUnknownError();
      throw error;
    }
  };
  for (let round = 0; round < CREATE_ROUNDS; round++) {
    const { state, nowMs } = await readOrUnknown();
    if (ours(state)) return created(request, bound);
    // A family this call has not read before may have replaced ours after a lost write of ours
    // landed, and been handed out since: replacing it could destroy a family in use, and the
    // creation cannot be confirmed either.
    if (state !== undefined && lost.size > 0 && !replaced.has(state.family.first_jti)) {
      throw new RefreshFamilyOutcomeUnknownError();
    }
    const writeId = randomUUID();
    const written =
      state === undefined
        ? await insertFamily(db, values, writeId, nowMs + landingWindowMs)
        : await replaceFamily(db, values, writeId, state);
    if (written.kind === 'done' && written.rows.length === 1) return created(request, bound);
    if (written.kind === 'rejected' && written.sqlState === '23505') {
      // With no write of this call outstanding, the JWT ID is already another user's or client's
      // family: retrying cannot change that.
      if (lost.size === 0) invalid('Refresh token family already exists');
      // An earlier insertion of this call may have committed while this one ran, and the family key
      // is checked before the user's: the row may hold this very family. It is read and decided again.
      continue;
    }
    if (written.kind === 'indeterminate') {
      lost.add(writeId);
      if (state !== undefined) replaced.add(state.family.first_jti);
    }
    // No row written: another writer changed the row since the read (or the insertion ran past its
    // window). It is read and decided again.
  }
  if (lost.size === 0) throw familyStoreUnavailable();
  // A write of this call may have landed since the last read: one more look before giving up.
  const last = await readOrUnknown();
  if (ours(last.state)) return created(request, bound);
  throw new RefreshFamilyOutcomeUnknownError();
}

const FAMILY_COLUMNS = `tenant_id, family_id, client_id, user_id, version, last_jti, last_used_at_ms,
  created_at_ms, expires_at_ms, allowed_scope, resource_aud, auth_context, consent_generation,
  release_approval, issued_subject, revocation_bound_at_ms, bound_source, session_id, sid,
  revoked_at_ms, revoked_reason, delete_after_ms, revision, last_write_id`;

/**
 * Inserts the family while the user has none for the client. Run after `notAfterMs` by the
 * database clock (a statement the server ran late), it inserts nothing.
 */
function insertFamily(
  db: PostgresQueryClient,
  values: unknown[],
  writeId: string,
  notAfterMs: number
) {
  return runWrite<Record<string, unknown>>(
    db,
    `INSERT INTO ${FAMILIES_TABLE} (${FAMILY_COLUMNS})
     SELECT $1, $2, $3, $4, 1, $2, clock.now_ms, clock.now_ms, clock.now_ms + $5::bigint,
            $6, $7::jsonb, $8::jsonb, $9, $10::jsonb, $11, $12, $13, $14, $15, NULL, NULL,
            clock.now_ms + $5::bigint, 1, $16
       FROM (SELECT ${DB_NOW_MS} AS now_ms) clock
      WHERE clock.now_ms <= $17::bigint
     ON CONFLICT (tenant_id, client_id, user_id) DO NOTHING
     RETURNING family_id`,
    [...values, writeId, notAfterMs]
  );
}

/** Replaces exactly the family and revision read with the new family at version 1, live. */
function replaceFamily(
  db: PostgresQueryClient,
  values: unknown[],
  writeId: string,
  current: FamilyState
) {
  return runWrite<Record<string, unknown>>(
    db,
    `UPDATE ${FAMILIES_TABLE} AS current
        SET family_id = $2, version = 1, last_jti = $2, last_used_at_ms = clock.now_ms,
            created_at_ms = clock.now_ms, expires_at_ms = clock.now_ms + $5::bigint,
            allowed_scope = $6, resource_aud = $7::jsonb, auth_context = $8::jsonb,
            consent_generation = $9, release_approval = $10::jsonb, issued_subject = $11,
            revocation_bound_at_ms = $12, bound_source = $13, session_id = $14, sid = $15,
            revoked_at_ms = NULL, revoked_reason = NULL,
            delete_after_ms = clock.now_ms + $5::bigint, revision = current.revision + 1,
            last_write_id = $16
       FROM (SELECT ${DB_NOW_MS} AS now_ms) clock
      WHERE current.tenant_id = $1 AND current.client_id = $3 AND current.user_id = $4
        AND current.family_id = $17 AND current.revision = $18
      RETURNING current.family_id`,
    [...values, writeId, current.family.first_jti, current.revision]
  );
}

function created(request: RefreshFamilyCreateRequest, bound: BoundFields): CreateFamilyResult {
  const resourceAudience = normalizeResourceAudience(request.resourceAudience);
  const echoed = classifyFamilyBound({
    user_id: request.userId,
    revocation_bound_at_ms: bound.ms,
    bound_source: bound.source,
  });
  return {
    version: 1,
    newJti: request.jti,
    expiresIn: request.ttl,
    allowedScope: request.scope,
    ...(resourceAudience ? { resourceAudience } : {}),
    ...(echoed !== 'malformed' && echoed.kind !== 'legacy' ? { bound: echoed } : {}),
  };
}

async function boundFor(
  request: RefreshFamilyCreateRequest,
  read: FamilyRevocationEpochReader | undefined
): Promise<BoundFields> {
  const input = parseFamilyBoundInput(request.bound);
  if (isNonAccountFamilyOwner(request.userId)) {
    if (input) invalid('Grant bound on a non-account family');
    return {};
  }
  if (input) return { ms: input.ms, source: 'supplied' };
  if (read) {
    try {
      const epoch = (await read(request.tenantId, request.userId)) ?? 0;
      if (Number.isSafeInteger(epoch) && epoch >= 0 && Number.isSafeInteger(epoch + 1)) {
        return { ms: epoch + 1, source: 'store_assigned' };
      }
    } catch {
      // An unreadable epoch: the family is created unbounded, as the rotator does.
    }
  }
  return { source: 'store_unbounded' };
}
