/**
 * Authorization codes on PostgreSQL: storing a code under the per-user live-code limit. The
 * redemption side (consume, registration, replay, settlement) is the authority this store hands
 * out with `authority()`.
 *
 * The limit is admitted without locks: the user's admission row lists the live codes, and one
 * statement both advances that row by compare-and-swap on its revision and inserts the code. Two
 * stores racing for the last place read the same revision; only one statement can move it, and the
 * other inserts nothing and tries again on the newer row.
 */
import { randomUUID } from 'node:crypto';
import {
  isNonAccountCode,
  isPositiveSafeInteger,
  storedCodeBound,
  type CodeBoundSource,
  type StoredCodeBound,
} from '@authrim/ar-lib-core/durable-objects/authorization-code-authority';
import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type { PostgresQueryClient } from './postgres-transient-state';
import {
  ADMISSIONS_TABLE,
  AuthorizationCodeStoreUnavailableError,
  CODES_TABLE,
  DB_NOW_MS,
  codeSha256,
  runRead,
  runWrite,
  toSafeInteger,
  type CodeGrant,
} from './postgres-authorization-code-record';
import { PostgresAuthorizationCodeAuthority } from './postgres-authorization-code-authority';
import type { AuthorizationCodeObligationSettler } from './postgres-authorization-code-settlement';

export { AuthorizationCodeStoreUnavailableError } from './postgres-authorization-code-record';
export { PostgresAuthorizationCodeAuthority } from './postgres-authorization-code-authority';
export {
  sweepAuthorizationCodes,
  type AuthorizationCodeObligationSettler,
  type AuthorizationCodeSweepResult,
  type FamilySettlementAnswer,
  type RevocationAcknowledgement,
} from './postgres-authorization-code-settlement';

const TENANT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
/** A Direct Auth code (a UUID) or an authorization endpoint code (base64url, maybe shard-prefixed). */
const CODE = /^[A-Za-z0-9_-]{32,512}$/u;
const MAX_CODE_TTL_SECONDS = 3600;
const MAX_CODES_PER_USER = 10_000;
const MAX_JSON_BYTES = 64 * 1024;
/** Admission rounds: the first try and three retries after a lost compare-and-swap. */
const ADMISSION_ROUNDS = 4;

export const AUTHORIZATION_CODE_PROFILE_UNSUPPORTED = 'aws_authorization_code_profile_unsupported';

function positiveIntegerOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function unsupported(): never {
  throw new Error(AUTHORIZATION_CODE_PROFILE_UNSUPPORTED);
}

const STRING_FIELDS = [
  'codeChallenge',
  'nonce',
  'state',
  'claims',
  'acr',
  'aal',
  'assuranceAcr',
  'cHash',
  'dpopJkt',
  'sid',
  'sessionId',
  'authorizationDetails',
  'resource',
  'agentGrantId',
] as const;
const INTEGER_FIELDS = ['authTime', 'agentGrantGeneration', 'agentConsentVersion'] as const;
const BOOLEAN_FIELDS = ['claimsRequestProtected', 'pushedSignedRequest'] as const;
const STRING_LIST_FIELDS = ['amr', 'assuranceAmr'] as const;

function stringList(value: unknown, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((item) => typeof item === 'string' && item.length <= 256)
  );
}

/**
 * The grant to persist, field by field: only what the token endpoint reads back, each with its
 * type. This runtime serves end-user sign-in only; wallet grants (a purpose, an instance key,
 * credential digests) and administrator or agent codes are refused, never persisted by accident.
 */
function grantOf(request: StoreCodeRequest): CodeGrant {
  if (
    typeof request.tenantId !== 'string' ||
    !TENANT.test(request.tenantId) ||
    typeof request.code !== 'string' ||
    !CODE.test(request.code) ||
    typeof request.userId !== 'string' ||
    !request.userId ||
    request.userId.length > 256 ||
    typeof request.clientId !== 'string' ||
    !request.clientId ||
    request.clientId.length > 256 ||
    typeof request.redirectUri !== 'string' ||
    !request.redirectUri ||
    request.redirectUri.length > 2048 ||
    typeof request.scope !== 'string' ||
    (request.authorizationServer !== undefined && request.authorizationServer !== 'default') ||
    (request.subjectType !== undefined && request.subjectType !== 'end_user') ||
    request.purpose !== undefined ||
    request.walletInstanceKeyThumbprint !== undefined ||
    request.claimsDigest !== undefined ||
    request.claimsDigestKeyGeneration !== undefined ||
    request.policyRevision !== undefined ||
    request.consentId !== undefined
  ) {
    unsupported();
  }
  // PKCE is optional (a confidential client may go without); when used, S256 only.
  if (request.codeChallenge !== undefined || request.codeChallengeMethod !== undefined) {
    if (
      request.codeChallengeMethod !== 'S256' ||
      typeof request.codeChallenge !== 'string' ||
      !request.codeChallenge ||
      request.codeChallenge.length > 256
    ) {
      unsupported();
    }
  }
  const grant: Record<string, unknown> = {
    redirectUri: request.redirectUri,
    scope: request.scope,
    authorizationServer: 'default',
    subjectType: 'end_user',
    ...(request.codeChallengeMethod !== undefined
      ? { codeChallengeMethod: request.codeChallengeMethod }
      : {}),
  };
  const source = request as unknown as Record<string, unknown>;
  for (const field of STRING_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') unsupported();
    grant[field] = value;
  }
  for (const field of INTEGER_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) unsupported();
    grant[field] = value;
  }
  for (const field of BOOLEAN_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') unsupported();
    if (value) grant[field] = true;
  }
  for (const field of STRING_LIST_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    if (!stringList(value, 64)) unsupported();
    grant[field] = [...value];
  }
  if (request.consentGeneration !== undefined) {
    if (!Number.isSafeInteger(request.consentGeneration) || request.consentGeneration < 0) {
      throw new Error('invalid_request: Invalid consent generation');
    }
    grant.consentGeneration = request.consentGeneration;
  }
  if (request.releaseApproval !== undefined) {
    if (!stringList(request.releaseApproval, 256)) {
      throw new Error('invalid_request: Invalid release approval');
    }
    grant.releaseApproval = [...request.releaseApproval];
  }
  return grant as unknown as CodeGrant;
}

/** Reads the account's revocation epoch, for a code stored without a bound (older producers). */
export type RevocationEpochReader = (tenantId: string, userId: string) => Promise<number | null>;

type BoundFields = { revocationBoundAtMs?: number; boundSource?: CodeBoundSource };

type AdmissionEntry = { h: string; exp: number };

function admissionEntries(document: unknown): AdmissionEntry[] {
  const value = typeof document === 'string' ? (JSON.parse(document) as unknown) : document;
  const parsed = (value ?? {}) as { v?: unknown; live?: unknown };
  if (parsed.v !== 1 || !Array.isArray(parsed.live)) {
    throw new AuthorizationCodeStoreUnavailableError();
  }
  return parsed.live.map((entry: unknown) => {
    const { h, exp } = (entry ?? {}) as { h?: unknown; exp?: unknown };
    if (typeof h !== 'string' || typeof exp !== 'number' || !Number.isSafeInteger(exp)) {
      throw new AuthorizationCodeStoreUnavailableError();
    }
    return { h, exp };
  });
}

export type StoredAuthorizationCode = {
  success: boolean;
  expiresAt: number;
  bound?: StoredCodeBound;
};

export class PostgresAuthorizationCodeStore {
  constructor(private readonly db: PostgresQueryClient) {}

  /**
   * The redemption side of this store. `settler` settles the revocations a replay owes; without
   * it they stay pending for a later touch of the code or the maintenance sweep.
   */
  authority(
    options: { settler?: AuthorizationCodeObligationSettler } = {}
  ): PostgresAuthorizationCodeAuthority {
    return new PostgresAuthorizationCodeAuthority(this.db, options.settler);
  }

  /**
   * Stores a code with the answer of the Cloudflare code store, including the bound it recorded.
   * `readRevocationEpoch` gives a code stored without a bound the epoch-relative one.
   */
  async store(
    request: StoreCodeRequest,
    readRevocationEpoch?: RevocationEpochReader
  ): Promise<StoredAuthorizationCode> {
    const ttlSeconds = positiveIntegerOr(request.ttlSeconds, 60);
    const maxCodesPerUser = positiveIntegerOr(request.maxCodesPerUser, 100);
    if (ttlSeconds > MAX_CODE_TTL_SECONDS || maxCodesPerUser > MAX_CODES_PER_USER) unsupported();
    const grant = grantOf(request);
    const payload = JSON.stringify(grant);
    if (new TextEncoder().encode(payload).length > MAX_JSON_BYTES) {
      throw new Error('aws_authorization_code_too_large');
    }
    // Read before admission: the epoch read is a call to another store.
    const bound = await this.boundFor(request, readRevocationEpoch);
    const hash = codeSha256(request.code);

    for (let round = 0; round < ADMISSION_ROUNDS; round++) {
      const admission = await this.readAdmission(request.tenantId, request.userId);
      const live = admission.entries.filter((entry) => entry.exp > admission.nowMs);
      if (live.length >= maxCodesPerUser) {
        throw new Error('Too many authorization codes for this user');
      }
      const expiresAt = admission.nowMs + ttlSeconds * 1000;
      const entries = [...live, { h: hash.slice(0, 16), exp: expiresAt }];
      const writeId = randomUUID();
      const outcome = await runWrite<{ expires_at_ms: string | number }>(
        this.db,
        `WITH admitted AS (
           UPDATE ${ADMISSIONS_TABLE}
              SET document = $5::jsonb, latest_expires_at_ms = $6, revision = revision + 1
            WHERE tenant_id = $1 AND user_id = $2 AND revision = $7
            RETURNING tenant_id)
         INSERT INTO ${CODES_TABLE}
           (tenant_id, code_sha256, user_id, client_id, payload, created_at_ms, expires_at_ms,
            revocation_bound_at_ms, bound_source, next_attempt_at_ms, delete_after_ms,
            last_write_id)
         SELECT $1, $3, $2, $4, $8::jsonb, $9, $10, $11, $12, NULL, $10, $13 FROM admitted
         RETURNING expires_at_ms`,
        [
          request.tenantId,
          request.userId,
          hash,
          request.clientId,
          JSON.stringify({ v: 1, live: entries }),
          Math.max(...entries.map((entry) => entry.exp)),
          admission.revision,
          payload,
          admission.nowMs,
          expiresAt,
          bound.revocationBoundAtMs ?? null,
          bound.boundSource ?? null,
          writeId,
        ]
      );
      if (outcome.kind === 'done' && outcome.rows.length === 1) {
        return this.answer(outcome.rows[0].expires_at_ms, bound);
      }
      // The same code twice is a definite refusal: retrying cannot change it.
      if (outcome.kind === 'rejected' && outcome.sqlState === '23505') {
        throw new Error('aws_authorization_code_duplicate');
      }
      if (outcome.kind === 'indeterminate') {
        const ours = await this.ownInsert(request.tenantId, hash, writeId);
        if (ours !== null) return this.answer(ours, bound);
      }
      // A lost compare-and-swap, a refused statement or nothing committed: the next round.
    }
    throw new AuthorizationCodeStoreUnavailableError('authorization_code_admission_contended');
  }

  private answer(value: string | number, bound: BoundFields): StoredAuthorizationCode {
    const expiresAt = toSafeInteger(value);
    if (expiresAt === undefined) throw new AuthorizationCodeStoreUnavailableError();
    const echoed = storedCodeBound({
      clientId: '',
      used: false,
      subjectType: 'end_user',
      authorizationServer: 'default',
      ...bound,
    });
    return {
      success: true,
      expiresAt,
      ...(echoed !== null && echoed !== 'malformed' ? { bound: echoed } : {}),
    };
  }

  /**
   * The bound to record: a supplied one as `supplied`; without one (an older producer) the
   * epoch-relative bound `(revokedAfterMs ?? 0) + 1` as `store_assigned`, or `store_unbounded`
   * when the epoch cannot be read. The code is stored either way.
   */
  private async boundFor(
    request: StoreCodeRequest,
    readRevocationEpoch: RevocationEpochReader | undefined
  ): Promise<BoundFields> {
    const nonAccount = isNonAccountCode({
      subjectType: request.subjectType ?? 'end_user',
      authorizationServer: request.authorizationServer ?? 'default',
    });
    const input: unknown = request.bound;
    if (input !== undefined) {
      if (nonAccount) throw new Error('invalid_request: Grant bound on a non-account code');
      if (input !== null && typeof input === 'object') {
        const bound = input as Record<string, unknown>;
        if (bound.kind === 'bound' && isPositiveSafeInteger(bound.ms)) {
          return { revocationBoundAtMs: bound.ms, boundSource: 'supplied' };
        }
        if (bound.kind === 'tier2_unbounded' && !('ms' in bound)) {
          return { boundSource: 'tier2_unbounded' };
        }
      }
      throw new Error('invalid_request: Invalid grant bound');
    }
    if (nonAccount) return {};
    if (!readRevocationEpoch) return { boundSource: 'store_unbounded' };
    try {
      const epoch = (await readRevocationEpoch(request.tenantId, request.userId)) ?? 0;
      if (Number.isSafeInteger(epoch) && epoch >= 0 && Number.isSafeInteger(epoch + 1)) {
        return { revocationBoundAtMs: epoch + 1, boundSource: 'store_assigned' };
      }
    } catch {
      // An unreadable epoch: stored unbounded, as the Cloudflare store does.
    }
    return { boundSource: 'store_unbounded' };
  }

  /** The user's admission row, created empty when absent, with the database clock. */
  private async readAdmission(
    tenantId: string,
    userId: string
  ): Promise<{ entries: AdmissionEntry[]; revision: number; nowMs: number }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const rows = await runRead<{
        now_ms: string | number;
        document: unknown;
        revision: string | number | null;
      }>(
        this.db,
        `SELECT clock.now_ms, a.document, a.revision
           FROM (SELECT ${DB_NOW_MS} AS now_ms) clock
           LEFT JOIN ${ADMISSIONS_TABLE} a ON a.tenant_id = $1 AND a.user_id = $2`,
        [tenantId, userId]
      );
      const row = rows[0];
      const nowMs = toSafeInteger(row?.now_ms);
      if (!row || nowMs === undefined) throw new AuthorizationCodeStoreUnavailableError();
      if (row.revision !== null) {
        const revision = toSafeInteger(row.revision);
        if (revision === undefined) throw new AuthorizationCodeStoreUnavailableError();
        return { entries: admissionEntries(row.document), revision, nowMs };
      }
      // Absent: create it empty. A concurrent creation wins and this insert does nothing.
      await runWrite(
        this.db,
        `INSERT INTO ${ADMISSIONS_TABLE}
           (tenant_id, user_id, document, latest_expires_at_ms, revision)
         VALUES ($1, $2, '{"v":1,"live":[]}'::jsonb, 0, 0)
         ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        [tenantId, userId]
      );
    }
    throw new AuthorizationCodeStoreUnavailableError();
  }

  /** The expiry of the row this store wrote with `writeId`; null when that write did not land. */
  private async ownInsert(
    tenantId: string,
    hash: string,
    writeId: string
  ): Promise<string | number | null> {
    const rows = await runRead<{ expires_at_ms: string | number; last_write_id: string | null }>(
      this.db,
      `SELECT expires_at_ms, last_write_id FROM ${CODES_TABLE}
        WHERE tenant_id = $1 AND code_sha256 = $2`,
      [tenantId, hash]
    );
    const row = rows[0];
    if (!row) return null;
    if (row.last_write_id !== writeId) throw new Error('aws_authorization_code_duplicate');
    return row.expires_at_ms;
  }
}

/** Whether a state store's code store offers the redemption side (PostgreSQL only). */
export function offersAuthorizationCodeAuthority(
  store: unknown
): store is PostgresAuthorizationCodeStore {
  return store instanceof PostgresAuthorizationCodeStore;
}
