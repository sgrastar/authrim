/**
 * The PostgreSQL row of a refresh token family and the single-statement reads and writes every
 * family operation is built from.
 *
 * Each write is one statement in its own implicit transaction at READ COMMITTED, guarded by a
 * compare-and-swap on the row's `revision`. A statement the server refused did not commit; one
 * whose connection failed around it may have, so the writer reads the row again (the pool hands
 * out a fresh connection) and recognises its own write by the `last_write_id` it chose first.
 */
import { randomUUID } from 'node:crypto';
import { normalizeRefreshTokenAuthContext } from '@authrim/ar-lib-core/durable-objects/RefreshTokenRotator';
import {
  RefreshFamilyOutcomeUnknownError,
  RuntimePortUnavailableError,
} from '@authrim/ar-lib-core/utils/runtime-ports';
import type { RefreshFamilyRecord } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { FamilyBoundSource } from '@authrim/ar-lib-core/durable-objects/refresh-family-bound';
import type { PostgresQueryClient } from './postgres-transient-state';
import { DB_NOW_MS, runWrite } from './postgres-authorization-code-record';

export { DB_NOW_MS, runWrite };

export const FAMILIES_TABLE = 'authrim_aws_refresh_families';

/** How long a revoked family's row stays, so a writer that raced the revocation reads why. */
export const REVOKED_FAMILY_RETENTION_MS = 24 * 60 * 60 * 1000;

/** How many compare-and-swap rounds a write makes before it answers "unavailable". */
const MAX_WRITE_ROUNDS = 5;

export function familyStoreUnavailable(): RuntimePortUnavailableError {
  return new RuntimePortUnavailableError('refresh_family_store');
}

/** A family as stored: the rotator's record plus whether, when and why it was revoked. */
export interface FamilyState {
  family: RefreshFamilyRecord & { first_jti: string; created_at: number };
  revokedAtMs?: number;
  revokedReason?: string;
  revision: number;
  lastWriteId: string;
}

export async function runRead<Row extends Record<string, unknown>>(
  db: PostgresQueryClient,
  sql: string,
  values: unknown[]
): Promise<Row[]> {
  try {
    return (await db.query<Row>(sql, values)).rows;
  } catch {
    throw familyStoreUnavailable();
  }
}

export function toInteger(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed)) {
    throw familyStoreUnavailable();
  }
  return parsed;
}

function optionalInteger(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : toInteger(value);
}

/**
 * A JSON column, read as its text (`::text` in the query): a driver that decodes JSON itself
 * would hand back a JSON string value (a single resource audience) as a bare string, which could
 * not be told from the text of a document.
 */
function jsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') throw familyStoreUnavailable();
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw familyStoreUnavailable();
  }
}

type FamilyRow = Record<string, unknown> & { now_ms: unknown; family_id: string | null };

const BOUND_SOURCES = new Set(['supplied', 'store_assigned', 'store_unbounded', 'legacy_clamped']);

function rowState(row: FamilyRow): FamilyState {
  const text = (name: string): string => {
    const value = row[name];
    if (typeof value !== 'string' || value.length === 0) throw familyStoreUnavailable();
    return value;
  };
  const optionalText = (name: string): string | undefined => {
    const value = row[name];
    if (value === null || value === undefined) return undefined;
    if (typeof value !== 'string') throw familyStoreUnavailable();
    return value;
  };
  const resourceAud = jsonValue(row.resource_aud_json);
  const authContext = normalizeRefreshTokenAuthContext(jsonValue(row.auth_context_json));
  const releaseApproval = jsonValue(row.release_approval_json);
  const boundSource = optionalText('bound_source');
  if (boundSource !== undefined && !BOUND_SOURCES.has(boundSource)) throw familyStoreUnavailable();
  if (
    (resourceAud !== null &&
      resourceAud !== undefined &&
      typeof resourceAud !== 'string' &&
      !Array.isArray(resourceAud)) ||
    (releaseApproval !== null && releaseApproval !== undefined && !Array.isArray(releaseApproval))
  ) {
    throw familyStoreUnavailable();
  }
  const familyId = text('family_id');
  const consentGeneration = optionalInteger(row.consent_generation);
  const boundMs = optionalInteger(row.revocation_bound_at_ms);
  const issuedSubject = optionalText('issued_subject');
  const sessionId = optionalText('session_id');
  const sid = optionalText('sid');
  const revokedAtMs = optionalInteger(row.revoked_at_ms);
  const revokedReason = optionalText('revoked_reason');
  return {
    family: {
      tenant_id: text('tenant_id'),
      version: toInteger(row.version),
      last_jti: text('last_jti'),
      last_used_at: toInteger(row.last_used_at_ms),
      expires_at: toInteger(row.expires_at_ms),
      created_at: toInteger(row.created_at_ms),
      first_jti: familyId,
      user_id: text('user_id'),
      client_id: text('client_id'),
      allowed_scope: typeof row.allowed_scope === 'string' ? row.allowed_scope : '',
      ...(resourceAud !== null && resourceAud !== undefined
        ? { resource_aud: resourceAud as string | string[] }
        : {}),
      ...(authContext !== undefined ? { auth_context: authContext } : {}),
      ...(consentGeneration !== undefined ? { consent_generation: consentGeneration } : {}),
      ...(releaseApproval !== null && releaseApproval !== undefined
        ? { release_approval: releaseApproval as string[] }
        : {}),
      ...(issuedSubject !== undefined ? { issued_subject: issuedSubject } : {}),
      ...(boundMs !== undefined ? { revocation_bound_at_ms: boundMs } : {}),
      ...(boundSource !== undefined ? { bound_source: boundSource as FamilyBoundSource } : {}),
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
      ...(sid !== undefined ? { sid } : {}),
    },
    ...(revokedAtMs !== undefined ? { revokedAtMs } : {}),
    ...(revokedReason !== undefined ? { revokedReason } : {}),
    revision: toInteger(row.revision),
    lastWriteId: text('last_write_id'),
  };
}

/** Where a family is found: the user's family of a client, or a family by its first JWT ID. */
export type FamilyLocator =
  | { by: 'user'; tenantId: string; clientId: string; userId: string }
  | { by: 'family'; tenantId: string; clientId: string; familyId: string };

/** One read of a family with the database clock; `state` is absent when there is none. */
export async function readFamily(
  db: PostgresQueryClient,
  locator: FamilyLocator
): Promise<{ state: FamilyState | undefined; nowMs: number }> {
  const match =
    locator.by === 'user'
      ? 'f.tenant_id = $1 AND f.client_id = $2 AND f.user_id = $3'
      : 'f.tenant_id = $1 AND f.client_id = $2 AND f.family_id = $3';
  const rows = await runRead<FamilyRow>(
    db,
    `SELECT clock.now_ms, f.*, f.resource_aud::text AS resource_aud_json,
            f.auth_context::text AS auth_context_json,
            f.release_approval::text AS release_approval_json
       FROM (SELECT ${DB_NOW_MS} AS now_ms) clock
       LEFT JOIN ${FAMILIES_TABLE} f ON ${match}`,
    [locator.tenantId, locator.clientId, locator.by === 'user' ? locator.userId : locator.familyId]
  );
  const row = rows[0];
  if (!row || rows.length > 1) throw familyStoreUnavailable();
  const nowMs = toInteger(row.now_ms);
  if (row.family_id === null) return { state: undefined, nowMs };
  const state = rowState(row);
  // A row of another tenant or client than the one asked for is never answered.
  if (state.family.tenant_id !== locator.tenantId || state.family.client_id !== locator.clientId) {
    throw familyStoreUnavailable();
  }
  return { state, nowMs };
}

/** When a row may be removed: the family's end while it lives, a day after its revocation. */
export function deleteAfterMs(state: Pick<FamilyState, 'family' | 'revokedAtMs'>): number {
  return state.revokedAtMs !== undefined
    ? state.revokedAtMs + REVOKED_FAMILY_RETENTION_MS
    : state.family.expires_at;
}

async function writeState(
  db: PostgresQueryClient,
  current: FamilyState,
  next: FamilyState,
  writeId: string
) {
  const family = next.family;
  return runWrite<{ revision: string | number }>(
    db,
    `UPDATE ${FAMILIES_TABLE}
        SET version = $4, last_jti = $5, last_used_at_ms = $6, expires_at_ms = $7,
            revocation_bound_at_ms = $8, bound_source = $9, revoked_at_ms = $10,
            revoked_reason = $11, delete_after_ms = $12, last_write_id = $13,
            revision = revision + 1
      WHERE tenant_id = $1 AND family_id = $2 AND revision = $3
      RETURNING revision`,
    [
      family.tenant_id,
      family.first_jti,
      current.revision,
      family.version,
      family.last_jti,
      family.last_used_at,
      family.expires_at,
      family.revocation_bound_at_ms ?? null,
      family.bound_source ?? null,
      next.revokedAtMs ?? null,
      next.revokedReason ?? null,
      deleteAfterMs(next),
      writeId,
    ]
  );
}

/**
 * What a change decides from the row and the database clock: the row to write (or none), and the
 * answer, given only once the write has committed. `error` is thrown as the answer.
 */
export type FamilyChange<R> = {
  next: FamilyState | null;
  outcome: { value: R } | { error: string };
};

/** A row as a compare-and-swap names it: the family and its revision. */
function rowKey(state: FamilyState): string {
  return JSON.stringify([state.family.first_jti, state.revision]);
}

function settle<R>(outcome: FamilyChange<R>['outcome']): R {
  if ('error' in outcome) throw new Error(outcome.error);
  return outcome.value;
}

/**
 * Applies `change` to one family: read (with the database clock), decide, compare-and-swap. A lost
 * race reads again and decides again on the newer row, which is what a later arrival would have
 * done.
 *
 * A write whose acknowledgement was lost may still be running on the server (a client-side timeout
 * or a dropped socket does not abort it) and commit after any later read, so no read can prove it
 * did not land. Every such write of this call is remembered with the outcome decided with it, for
 * the whole call: whenever a read shows a row last written by one of them, that write's outcome is
 * the answer, rather than deciding again against the call's own result (a rotation would take its
 * own new version for a replay and revoke the family).
 *
 * Once a write of this call may have been applied and was not recognised, a failure that follows
 * (a read that fails, or rounds running out) is thrown as `RefreshFamilyOutcomeUnknownError`, never
 * as the ordinary store failure, which tells the caller the family is as it was.
 *
 * The same holds for an answer decided without a write while such a write may still land: it may
 * only land on the family and revision it was decided on, so the answer stands once the row has
 * moved on from those, but on that very row (a family that has expired by the clock since, say) the
 * write could still commit after the answer and make it false.
 */
export async function updateFamily<R>(
  db: PostgresQueryClient,
  locator: FamilyLocator,
  change: (current: FamilyState | undefined, nowMs: number) => FamilyChange<R>
): Promise<R> {
  // Write id -> the outcome decided with it, for every write of this call that may have landed.
  const lost = new Map<string, FamilyChange<R>['outcome']>();
  // The rows (family and revision) those writes were decided on: the only ones they can land on.
  const landable = new Set<string>();
  const recognised = (state: FamilyState | undefined) =>
    state === undefined ? undefined : lost.get(state.lastWriteId);
  for (let round = 0; round < MAX_WRITE_ROUNDS; round++) {
    let read: Awaited<ReturnType<typeof readFamily>>;
    try {
      read = await readFamily(db, locator);
    } catch (error) {
      if (lost.size > 0) throw new RefreshFamilyOutcomeUnknownError();
      throw error;
    }
    const { state, nowMs } = read;
    const own = recognised(state);
    if (own !== undefined) return settle(own);
    const decided = change(state, nowMs);
    if (!decided.next || !state) {
      if (state !== undefined && landable.has(rowKey(state))) {
        throw new RefreshFamilyOutcomeUnknownError();
      }
      return settle(decided.outcome);
    }
    const writeId = randomUUID();
    const written = await writeState(db, state, decided.next, writeId);
    if (written.kind === 'done' && written.rows.length === 1) return settle(decided.outcome);
    if (written.kind === 'indeterminate') {
      lost.set(writeId, decided.outcome);
      landable.add(rowKey(state));
    }
  }
  if (lost.size === 0) throw familyStoreUnavailable();
  // A write of this call may have landed since the last read: one more look before giving up.
  let last: Awaited<ReturnType<typeof readFamily>> | undefined;
  try {
    last = await readFamily(db, locator);
  } catch {
    last = undefined;
  }
  const own = recognised(last?.state);
  if (own !== undefined) return settle(own);
  throw new RefreshFamilyOutcomeUnknownError();
}
