/**
 * The PostgreSQL row of an authorization code and the single-statement reads and writes every
 * code operation is built from.
 *
 * Each write is one statement in its own implicit transaction at READ COMMITTED, guarded by a
 * compare-and-swap on the row's `revision` (or, for the first redemption, on `grant_state`). A
 * failed statement is classified by what the server can have done:
 * - the server answered with an SQL error: the statement did not commit (`rejected`);
 * - the connection failed around the statement: it may have committed (`indeterminate`), so the
 *   caller reads the row again (the pool hands out a fresh connection) and recognises its own write
 *   by the `last_write_id` it chose before writing.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  codeAuthorityState,
  earliestPendingAttemptMs,
  ABSENT_FAMILY_REGISTRATION_WINDOW_MS,
  type AuthorityRecord,
  type CodeBoundSource,
  type IssuedRefreshFamily,
  type Obligation,
} from '@authrim/ar-lib-core/durable-objects/authorization-code-authority';
import type {
  AuthorizationServerKind,
  AuthorizationCodeSubjectType,
} from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type { PostgresQueryClient } from './postgres-transient-state';

export const CODES_TABLE = 'authrim_aws_authorization_codes';
export const ADMISSIONS_TABLE = 'authrim_aws_authorization_code_admissions';
export const DB_NOW_MS = 'floor(extract(epoch from clock_timestamp()) * 1000)::bigint';

/** How many compare-and-swap rounds a write makes before it answers "unavailable". */
const MAX_WRITE_ROUNDS = 5;

/** The grant a code was issued for: everything but the authority's own mutable state. */
export interface CodeGrant {
  redirectUri: string;
  scope: string;
  codeChallenge?: string;
  codeChallengeMethod?: 'S256' | 'plain';
  nonce?: string;
  state?: string;
  claims?: string;
  claimsRequestProtected?: boolean;
  authTime?: number;
  acr?: string;
  amr?: string[];
  aal?: string;
  pushedSignedRequest?: boolean;
  assuranceAcr?: string;
  assuranceAmr?: string[];
  cHash?: string;
  dpopJkt?: string;
  sid?: string;
  sessionId?: string;
  authorizationDetails?: string;
  authorizationServer: AuthorizationServerKind;
  subjectType: AuthorizationCodeSubjectType;
  resource?: string;
  agentGrantId?: string;
  agentGrantGeneration?: number;
  agentConsentVersion?: number;
  consentGeneration?: number;
  releaseApproval?: string[];
}

/** A stored code as the authority rules read it, with the row's identity and revision. */
export type CodeRecord = AuthorityRecord &
  CodeGrant & {
    tenantId: string;
    userId: string;
    clientId: string;
    createdAt: number;
    expiresAt: number;
    revision: number;
    lastWriteId?: string;
  };

/** The store cannot answer now; asking again later may succeed (503 at the caller). */
export class AuthorizationCodeStoreUnavailableError extends Error {
  readonly code: string;

  constructor(code = 'authorization_code_store_unavailable') {
    super(`temporarily_unavailable: ${code}`);
    this.name = 'AuthorizationCodeStoreUnavailableError';
    this.code = code;
  }
}

export function codeSha256(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

export type WriteOutcome<Row> =
  | { kind: 'done'; rows: Row[] }
  | { kind: 'rejected'; sqlState: string }
  | { kind: 'indeterminate' };

/** An error the server sent for a statement (it carries a SQLSTATE and a severity). */
function serverSqlState(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/u.test(code)) return null;
  if (typeof severity !== 'string') return null;
  // Connection exceptions and operator shutdowns end the session: the outcome is unknown.
  if (code.startsWith('08') || code.startsWith('57P')) return null;
  return code;
}

export async function runWrite<Row extends Record<string, unknown>>(
  db: PostgresQueryClient,
  sql: string,
  values: unknown[]
): Promise<WriteOutcome<Row>> {
  try {
    const result = await db.query<Row>(sql, values);
    return { kind: 'done', rows: result.rows };
  } catch (error) {
    const sqlState = serverSqlState(error);
    return sqlState === null ? { kind: 'indeterminate' } : { kind: 'rejected', sqlState };
  }
}

export async function runRead<Row extends Record<string, unknown>>(
  db: PostgresQueryClient,
  sql: string,
  values: unknown[]
): Promise<Row[]> {
  try {
    return (await db.query<Row>(sql, values)).rows;
  } catch {
    throw new AuthorizationCodeStoreUnavailableError();
  }
}

export function toSafeInteger(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new AuthorizationCodeStoreUnavailableError();
  return parsed;
}

function requiredInteger(value: unknown): number {
  const parsed = toSafeInteger(value);
  if (parsed === undefined) throw new AuthorizationCodeStoreUnavailableError();
  return parsed;
}

function jsonValue(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
}

type CodeRow = {
  now_ms: string | number;
  tenant_id: string | null;
  user_id: string | null;
  client_id: string | null;
  payload: unknown;
  created_at_ms: string | number | null;
  expires_at_ms: string | number | null;
  revocation_bound_at_ms: string | number | null;
  bound_source: string | null;
  grant_state: string | null;
  redemption_id: string | null;
  access_token_jti: string | null;
  refresh_token_jti: string | null;
  access_token_expires_at_ms: string | number | null;
  finalized_at_ms: string | number | null;
  issued_refresh_family: unknown;
  obligations: unknown;
  revision: string | number | null;
  last_write_id: string | null;
};

const GRANT_STATES = new Set(['issued', 'consumed', 'registered', 'replayed']);

function rowRecord(row: CodeRow): CodeRecord {
  const payload = jsonValue(row.payload);
  const obligations = jsonValue(row.obligations);
  const family = jsonValue(row.issued_refresh_family);
  if (
    payload === null ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    !Array.isArray(obligations) ||
    row.grant_state === null ||
    !GRANT_STATES.has(row.grant_state) ||
    row.tenant_id === null ||
    row.user_id === null ||
    row.client_id === null
  ) {
    throw new AuthorizationCodeStoreUnavailableError();
  }
  const grant = payload as Partial<CodeGrant>;
  if (typeof grant.redirectUri !== 'string' || typeof grant.scope !== 'string') {
    throw new AuthorizationCodeStoreUnavailableError();
  }
  const state = row.grant_state;
  const finalizedAtMs = toSafeInteger(row.finalized_at_ms);
  const record: CodeRecord = {
    ...grant,
    redirectUri: grant.redirectUri,
    scope: grant.scope,
    authorizationServer: grant.authorizationServer ?? 'default',
    subjectType: grant.subjectType ?? 'end_user',
    tenantId: row.tenant_id,
    userId: row.user_id,
    clientId: row.client_id,
    createdAt: requiredInteger(row.created_at_ms),
    expiresAt: requiredInteger(row.expires_at_ms),
    revision: requiredInteger(row.revision),
    used: state !== 'issued',
    ...(state === 'replayed' ? { replayDetectedBeforeTokenRegistration: true } : {}),
    ...(finalizedAtMs !== undefined ? { finalizedAtMs } : {}),
    ...(row.redemption_id !== null ? { redemptionId: row.redemption_id } : {}),
    ...(row.access_token_jti !== null ? { issuedAccessTokenJti: row.access_token_jti } : {}),
    ...(row.refresh_token_jti !== null ? { issuedRefreshTokenJti: row.refresh_token_jti } : {}),
    ...(row.access_token_expires_at_ms !== null
      ? { accessTokenExpiresAtMs: requiredInteger(row.access_token_expires_at_ms) }
      : {}),
    ...(row.revocation_bound_at_ms !== null
      ? { revocationBoundAtMs: requiredInteger(row.revocation_bound_at_ms) }
      : {}),
    ...(row.bound_source !== null ? { boundSource: row.bound_source as CodeBoundSource } : {}),
    ...(family !== null && family !== undefined
      ? { issuedRefreshFamily: family as IssuedRefreshFamily }
      : {}),
    ...(obligations.length > 0 ? { obligations: obligations as Obligation[] } : {}),
    ...(row.last_write_id !== null ? { lastWriteId: row.last_write_id } : {}),
  };
  // A state the rules would read differently from the stored one is corruption, not a grant.
  if (codeAuthorityState(record) !== state) throw new AuthorizationCodeStoreUnavailableError();
  return record;
}

/** One read of a code with the database clock; `record` is absent when the code is unknown. */
export async function readCode(
  db: PostgresQueryClient,
  tenantId: string,
  hash: string
): Promise<{ record: CodeRecord | undefined; nowMs: number }> {
  const rows = await runRead<CodeRow>(
    db,
    `SELECT clock.now_ms, c.*
       FROM (SELECT ${DB_NOW_MS} AS now_ms) clock
       LEFT JOIN ${CODES_TABLE} c ON c.tenant_id = $1 AND c.code_sha256 = $2`,
    [tenantId, hash]
  );
  const row = rows[0];
  if (!row) throw new AuthorizationCodeStoreUnavailableError();
  const nowMs = requiredInteger(row.now_ms);
  return { record: row.tenant_id === null ? undefined : rowRecord(row), nowMs };
}

/**
 * How long after its expiry a consumed code (redeemed, its tokens not yet registered) keeps its
 * row for the registration of the request that redeemed it. A code is redeemed at the latest at
 * its expiry, and the registration comes from that same request, far shorter than this window (the
 * one the authority gives a late family registration), so it is measured from the expiry: no
 * redemption time is needed. Without it the row could be deleted while the issuance is still
 * running, and its registration would read a missing code as a replay.
 */
export const CONSUMED_REGISTRATION_WINDOW_MS = ABSENT_FAMILY_REGISTRATION_WINDOW_MS;

export function consumedRegistrationDeadlineMs(record: Pick<CodeRecord, 'expiresAt'>): number {
  return record.expiresAt + CONSUMED_REGISTRATION_WINDOW_MS;
}

/**
 * Whether a consumed code may still be registered by the request that redeemed it. A consumed code
 * with obligations was abandoned by that request (abandonment is the only change that adds them
 * and keeps the code consumed), so no registration follows and the window does not apply.
 */
function mayStillRegister(record: CodeRecord): boolean {
  return codeAuthorityState(record) === 'consumed' && (record.obligations ?? []).length === 0;
}

/** Whether a consumed code's row is kept for the registration of the request that redeemed it. */
export function awaitsCodeRegistration(record: CodeRecord, nowMs: number): boolean {
  return mayStillRegister(record) && consumedRegistrationDeadlineMs(record) > nowMs;
}

/**
 * When the row may be deleted: after the code's expiry, the registration window of a consumed
 * code its redeemer has not abandoned, every live access obligation's token expiry and the late-registration window of an
 * `absent` family settlement; never (NULL) while a family obligation is pending, since a family
 * has no expiry the store knows.
 */
export function deleteAfterMs(record: CodeRecord): number | null {
  let after = mayStillRegister(record) ? consumedRegistrationDeadlineMs(record) : record.expiresAt;
  for (const obligation of record.obligations ?? []) {
    if (obligation.kind === 'family') {
      if (obligation.state === 'pending') return null;
      if (obligation.outcome === 'absent') {
        after = Math.max(
          after,
          (obligation.settledAtMs ?? 0) + ABSENT_FAMILY_REGISTRATION_WINDOW_MS
        );
      }
    } else if (obligation.state === 'pending') {
      after = Math.max(after, obligation.expiresAtMs);
    }
  }
  return after;
}

/**
 * Writes the authority's mutable state of `next` over `current`, if the row is still at
 * `current.revision`. `done` with no row means another writer moved it first.
 */
async function writeRecord(
  db: PostgresQueryClient,
  hash: string,
  current: CodeRecord,
  next: CodeRecord,
  nowMs: number,
  writeId: string
): Promise<WriteOutcome<{ revision: string | number }>> {
  return runWrite<{ revision: string | number }>(
    db,
    `UPDATE ${CODES_TABLE}
        SET grant_state = $3, redemption_id = $4, access_token_jti = $5, refresh_token_jti = $6,
            access_token_expires_at_ms = $7, finalized_at_ms = $8,
            issued_refresh_family = $9::jsonb, obligations = $10::jsonb,
            next_attempt_at_ms = $11, delete_after_ms = $12, last_write_id = $13,
            revision = revision + 1
      WHERE tenant_id = $1 AND code_sha256 = $2 AND revision = $14
      RETURNING revision`,
    [
      current.tenantId,
      hash,
      codeAuthorityState(next),
      next.redemptionId ?? null,
      next.issuedAccessTokenJti ?? null,
      next.issuedRefreshTokenJti ?? null,
      next.accessTokenExpiresAtMs ?? null,
      next.finalizedAtMs ?? null,
      next.issuedRefreshFamily ? JSON.stringify(next.issuedRefreshFamily) : null,
      JSON.stringify(next.obligations ?? []),
      earliestPendingAttemptMs(next, nowMs),
      deleteAfterMs(next),
      writeId,
      current.revision,
    ]
  );
}

/**
 * Applies `change` to one code: read (with the database clock), compute, compare-and-swap. A
 * lost race re-reads and runs the change again on the newer row; every change is a pure function
 * of the row, so running it again is what a later arrival would have done. A write whose outcome
 * is unknown is recognised on the next read by its write id. `next: null` writes nothing.
 */
export async function updateCode<R>(
  db: PostgresQueryClient,
  tenantId: string,
  hash: string,
  change: (current: CodeRecord | undefined, nowMs: number) => { next: CodeRecord | null; result: R }
): Promise<R> {
  let pendingWriteId: string | null = null;
  let pendingResult: { result: R } | null = null;
  for (let round = 0; round < MAX_WRITE_ROUNDS; round++) {
    const { record, nowMs } = await readCode(db, tenantId, hash);
    if (
      pendingWriteId !== null &&
      pendingResult !== null &&
      record?.lastWriteId === pendingWriteId
    ) {
      return pendingResult.result;
    }
    pendingWriteId = null;
    pendingResult = null;
    const applied = change(record, nowMs);
    if (!applied.next || !record) return applied.result;
    const writeId = randomUUID();
    const outcome = await writeRecord(db, hash, record, applied.next, nowMs, writeId);
    if (outcome.kind === 'done' && outcome.rows.length === 1) return applied.result;
    if (outcome.kind === 'indeterminate') {
      pendingWriteId = writeId;
      pendingResult = { result: applied.result };
    }
    // A miss, a refused statement or an unknown outcome: read again.
  }
  throw new AuthorizationCodeStoreUnavailableError();
}
