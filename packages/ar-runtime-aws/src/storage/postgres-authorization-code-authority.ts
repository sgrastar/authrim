/**
 * Redemption, registration and replay of an authorization code on PostgreSQL, with the answers
 * and errors of the Cloudflare code store so the token endpoint drives either the same way.
 *
 * A consume keeps what it observed first. It reads the code; a code already redeemed is a replay
 * (the only path that marks a replay and records what must be revoked). A code still issued is
 * redeemed by one conditional update from `issued`; losing that update is `concurrent`, never a
 * replay. When the connection fails around that update, the code is read again: our redemption id
 * means we redeemed it, another one means another request did (still `concurrent`: this request
 * observed the code issued), and a code still issued gets the same update once more.
 */
import { createHash } from 'node:crypto';
import { walletGrantMatches } from '@authrim/ar-lib-core';
import {
  AUTHORIZATION_CODE_AUTHORITY_VERSION,
  abandonTransition,
  attachTransition,
  codeAuthorityState,
  hasLivePendingObligations,
  isPositiveSafeInteger,
  registrationTransition,
  replayTransition,
  storedCodeBound,
  type RegistrationMode,
} from '@authrim/ar-lib-core/durable-objects/authorization-code-authority';
import type {
  AbandonIssuedTokensResponse,
  AttachReplayedIssueResponse,
  ConsumeCodeRequest,
  ConsumeCodeResponse,
  RegisterIssuedTokensV2Request,
  RegisterIssuedTokensV2Response,
} from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type { PostgresQueryClient } from './postgres-transient-state';
import {
  AuthorizationCodeStoreUnavailableError,
  CODES_TABLE,
  CONSUMED_REGISTRATION_WINDOW_MS,
  DB_NOW_MS,
  codeSha256,
  readCode,
  runWrite,
  updateCode,
  type CodeRecord,
} from './postgres-authorization-code-record';
import {
  SYNC_SETTLEMENT_BUDGET_MS,
  settleCodeObligations,
  type AuthorizationCodeObligationSettler,
} from './postgres-authorization-code-settlement';

const TENANT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const MAX_CODE_LENGTH = 512;

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function assertTenant(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || !TENANT.test(tenantId)) {
    throw new Error('invalid_request: Invalid tenant ID');
  }
}

function codeHash(code: unknown): string {
  if (!nonEmpty(code) || code.length > MAX_CODE_LENGTH) {
    throw new Error('invalid_grant: Authorization code not found or expired');
  }
  return codeSha256(code);
}

function parseV2Request(request: RegisterIssuedTokensV2Request): {
  mode: Extract<RegistrationMode, { kind: 'v2' }>;
  presented: { accessTokenJti: string; refreshTokenJti?: string };
} {
  assertTenant(request?.tenantId);
  const refresh = request.refresh;
  if (
    !nonEmpty(request.code) ||
    !nonEmpty(request.redemptionId) ||
    request.redemptionId.length > 128 ||
    !nonEmpty(request.accessTokenJti) ||
    !isPositiveSafeInteger(request.accessTokenExpiresAtMs) ||
    (refresh !== undefined &&
      (refresh === null ||
        !nonEmpty(refresh.jti) ||
        !nonEmpty(refresh.owner) ||
        !nonEmpty(refresh.clientId)))
  ) {
    throw new Error('invalid_request: Invalid token registration');
  }
  return {
    mode: {
      kind: 'v2',
      redemptionId: request.redemptionId,
      accessTokenExpiresAtMs: request.accessTokenExpiresAtMs,
      ...(refresh
        ? { refresh: { jti: refresh.jti, owner: refresh.owner, clientId: refresh.clientId } }
        : {}),
    },
    presented: {
      accessTokenJti: request.accessTokenJti,
      ...(refresh ? { refreshTokenJti: refresh.jti } : {}),
    },
  };
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** The checks that refuse a presenter before anything is marked: binding, then PKCE. */
function assertPresenter(stored: CodeRecord, request: ConsumeCodeRequest): void {
  if (stored.clientId !== request.clientId) throw new Error('invalid_grant: Client ID mismatch');
  if (
    request.expectedAuthorizationServer &&
    stored.authorizationServer !== request.expectedAuthorizationServer
  ) {
    throw new Error('invalid_grant: Authorization server mismatch');
  }
  if (request.expectedSubjectType && stored.subjectType !== request.expectedSubjectType) {
    throw new Error('invalid_grant: Authorization code subject type mismatch');
  }
  // This store holds no wallet grant (it refuses their fields), so only an ordinary code is
  // checked against the expected grants, which it never matches.
  if (request.expectedGrants && !walletGrantMatches(request.expectedGrants, stored)) {
    throw new Error('invalid_grant: Authorization code grant mismatch');
  }
  if (request.expectedResource && stored.resource !== request.expectedResource) {
    throw new Error('invalid_grant: Resource mismatch');
  }
  if (request.expectedRedirectUri && stored.redirectUri !== request.expectedRedirectUri) {
    throw new Error('invalid_grant: Redirect URI mismatch');
  }
  if (request.enforceDpopBinding && stored.dpopJkt && stored.dpopJkt !== request.expectedDpopJkt) {
    throw new Error(
      request.expectedDpopJkt
        ? 'invalid_grant: DPoP key mismatch'
        : 'invalid_grant: DPoP proof required'
    );
  }
  // PKCE before replay: a presenter who only saw the code cannot make it revoke the tokens of the
  // client that redeemed it.
  if (stored.codeChallenge) {
    if (!request.codeVerifier) throw new Error('invalid_grant: code_verifier required for PKCE');
    if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(request.codeVerifier)) {
      throw new Error('invalid_grant: Invalid code_verifier format');
    }
    const challenge =
      (stored.codeChallengeMethod ?? 'S256') === 'plain'
        ? request.codeVerifier
        : s256(request.codeVerifier);
    if (challenge !== stored.codeChallenge) {
      throw new Error('invalid_grant: Invalid code_verifier (PKCE validation failed)');
    }
  }
}

function grantFields(stored: CodeRecord) {
  return {
    userId: stored.userId,
    scope: stored.scope,
    redirectUri: stored.redirectUri,
    nonce: stored.nonce,
    state: stored.state,
    claims: stored.claims,
    claimsRequestProtected: stored.claimsRequestProtected,
    authTime: stored.authTime,
    acr: stored.acr,
    amr: stored.amr,
    aal: stored.aal,
    pushedSignedRequest: stored.pushedSignedRequest,
    assuranceAcr: stored.assuranceAcr,
    assuranceAmr: stored.assuranceAmr,
    cHash: stored.cHash,
    dpopJkt: stored.dpopJkt,
    sid: stored.sid,
    sessionId: stored.sessionId,
    authorizationDetails: stored.authorizationDetails,
    authorizationServer: stored.authorizationServer,
    subjectType: stored.subjectType,
    resource: stored.resource,
    agentGrantId: stored.agentGrantId,
    agentGrantGeneration: stored.agentGrantGeneration,
    agentConsentVersion: stored.agentConsentVersion,
  };
}

function consumedResponse(stored: CodeRecord): ConsumeCodeResponse {
  const bound = storedCodeBound(stored);
  return {
    ...grantFields(stored),
    consentGeneration: stored.consentGeneration,
    releaseApproval: stored.releaseApproval,
    createdAt: stored.createdAt,
    outcome: 'consumed',
    ...(bound !== null && bound !== 'malformed' ? { bound } : {}),
  };
}

function replayResponse(stored: CodeRecord): ConsumeCodeResponse {
  return {
    ...grantFields(stored),
    replayAttack: {
      accessTokenJti: stored.issuedAccessTokenJti,
      refreshTokenJti: stored.issuedRefreshTokenJti,
    },
    outcome: 'replay',
  };
}

function concurrent(): Error {
  return new Error('invalid_grant: Authorization code is already being consumed');
}

function notFound(): Error {
  return new Error('invalid_grant: Authorization code not found or expired');
}

export class PostgresAuthorizationCodeAuthority {
  constructor(
    private readonly db: PostgresQueryClient,
    private readonly settler?: AuthorizationCodeObligationSettler
  ) {}

  /** The semantics version the token endpoint checks before it relies on them. */
  authorityInfoRpc(): Promise<{ authorityVersion: typeof AUTHORIZATION_CODE_AUTHORITY_VERSION }> {
    return Promise.resolve({ authorityVersion: AUTHORIZATION_CODE_AUTHORITY_VERSION });
  }

  async consumeCodeRpc(request: ConsumeCodeRequest): Promise<ConsumeCodeResponse> {
    assertTenant(request?.tenantId);
    // Recovery after a lost answer needs to recognise this request's own redemption.
    if (!nonEmpty(request.redemptionId) || request.redemptionId.length > 128) {
      throw new Error('invalid_request: Invalid redemption ID');
    }
    const redemptionId = request.redemptionId;
    const hash = codeHash(request.code);
    const { record: stored, nowMs } = await readCode(this.db, request.tenantId, hash);
    if (!stored) throw notFound();
    if (stored.expiresAt <= nowMs) throw new Error('invalid_grant: Authorization code expired');
    assertPresenter(stored, request);
    await this.settleDue(request.tenantId, hash, stored, nowMs);

    const observed = codeAuthorityState(stored);
    if (observed === 'consumed' && stored.redemptionId === redemptionId) {
      // The same request asking again after its answer was lost: the same answer.
      return consumedResponse(stored);
    }
    if (observed !== 'issued') {
      const replayed = await updateCode(this.db, request.tenantId, hash, (current, now) => {
        if (!current) return { next: null, result: null };
        const next = replayTransition(current, now);
        return { next, result: next ?? current };
      });
      if (!replayed) throw notFound();
      return replayResponse(replayed);
    }

    if (storedCodeBound(stored) === 'malformed') {
      throw new Error('invalid_grant: Authorization code grant bound malformed');
    }
    return this.redeem(request, hash, redemptionId);
  }

  /** The conditional update from `issued`, with recovery of an unknown outcome (see above). */
  private async redeem(
    request: ConsumeCodeRequest,
    hash: string,
    redemptionId: string
  ): Promise<ConsumeCodeResponse> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await runWrite<{ revision: string | number }>(
        this.db,
        `UPDATE ${CODES_TABLE}
            SET grant_state = 'consumed', redemption_id = $3, access_token_jti = $4,
                refresh_token_jti = $5, last_write_id = $3, revision = revision + 1,
                delete_after_ms = expires_at_ms + $6
          WHERE tenant_id = $1 AND code_sha256 = $2 AND grant_state = 'issued'
            AND expires_at_ms > ${DB_NOW_MS}
          RETURNING revision`,
        [
          request.tenantId,
          hash,
          redemptionId,
          nonEmpty(request.accessTokenJti) ? request.accessTokenJti : null,
          nonEmpty(request.refreshTokenJti) ? request.refreshTokenJti : null,
          // Kept for this request's registration (the sweep would otherwise delete it at expiry).
          CONSUMED_REGISTRATION_WINDOW_MS,
        ]
      );
      if (outcome.kind === 'rejected') throw new AuthorizationCodeStoreUnavailableError();
      const { record: after, nowMs } = await this.readAfterRedeem(request.tenantId, hash);
      if (!after) throw notFound();
      if (after.redemptionId === redemptionId) return consumedResponse(after);
      if (codeAuthorityState(after) !== 'issued') throw concurrent();
      if (after.expiresAt <= nowMs) throw new Error('invalid_grant: Authorization code expired');
      // Still issued: our update did not commit. Once more with the same redemption id.
    }
    throw new AuthorizationCodeStoreUnavailableError();
  }

  /**
   * The read that tells whether the update committed. A failure here must not be answered as
   * unavailable at once: the code may already be redeemed by this request, and the retry such an
   * answer invites would come with a new redemption id and be taken for a replay. So the read is
   * tried again before giving up.
   */
  private async readAfterRedeem(
    tenantId: string,
    hash: string
  ): Promise<Awaited<ReturnType<typeof readCode>>> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readCode(this.db, tenantId, hash);
      } catch (error) {
        if (attempt >= 2) throw error;
      }
    }
  }

  async registerIssuedTokensV2Rpc(
    request: RegisterIssuedTokensV2Request
  ): Promise<RegisterIssuedTokensV2Response> {
    const { mode, presented } = parseV2Request(request);
    const hash = codeSha256(request.code);
    await this.settleDueNow(request.tenantId, hash);
    const result = await updateCode(this.db, request.tenantId, hash, (current, nowMs) =>
      current
        ? registrationTransition(current, presented, mode, nowMs)
        : { next: null, result: 'invalid' as const }
    );
    return { v: 1, result };
  }

  async abandonIssuedTokensRpc(
    request: RegisterIssuedTokensV2Request
  ): Promise<AbandonIssuedTokensResponse> {
    const { mode, presented } = parseV2Request(request);
    const hash = codeSha256(request.code);
    const outcome = await updateCode(this.db, request.tenantId, hash, (current, nowMs) => {
      const { next, ...result } = abandonTransition(current, presented, mode, nowMs);
      return { next, result };
    });
    return { v: 1, ...outcome };
  }

  async attachReplayedIssueRpc(
    request: RegisterIssuedTokensV2Request
  ): Promise<AttachReplayedIssueResponse> {
    const { mode, presented } = parseV2Request(request);
    const hash = codeSha256(request.code);
    const result = await updateCode(
      this.db,
      request.tenantId,
      hash,
      (
        current,
        nowMs
      ): { next: CodeRecord | null; result: AttachReplayedIssueResponse['result'] } => {
        if (!current || codeAuthorityState(current) !== 'replayed') {
          return { next: null, result: 'invalid' };
        }
        const next = attachTransition(current, presented, mode, nowMs);
        return next ? { next, result: 'attached' } : { next: null, result: 'already' };
      }
    );
    return { v: 1, result };
  }

  /**
   * Settles the code's pending obligations now, within the budget the waiting request allows.
   * `pending` leaves them to later touches and the maintenance sweep.
   */
  async settleRpc(request: {
    tenantId: string;
    code: string;
  }): Promise<{ v: 1; result: 'settled' | 'pending' }> {
    assertTenant(request?.tenantId);
    if (!nonEmpty(request.code)) throw new Error('invalid_request: Invalid code');
    const result = await settleCodeObligations(this.db, this.settler, {
      tenantId: request.tenantId,
      hash: codeSha256(request.code),
      dueOnly: false,
      budgetMs: SYNC_SETTLEMENT_BUDGET_MS,
    });
    return { v: 1, result };
  }

  /**
   * Obligations left by an earlier request (an abandoned issuance, a failed settlement) are
   * settled when the code is touched again, before this request's answer. A failure here leaves
   * them pending and does not change the answer.
   */
  private async settleDue(
    tenantId: string,
    hash: string,
    record: CodeRecord,
    nowMs: number
  ): Promise<void> {
    if (!this.settler || !hasLivePendingObligations(record, nowMs)) return;
    const due = (record.obligations ?? []).some(
      (obligation) => obligation.state === 'pending' && obligation.nextAttemptAtMs <= nowMs
    );
    if (!due) return;
    try {
      await settleCodeObligations(this.db, this.settler, {
        tenantId,
        hash,
        dueOnly: true,
        budgetMs: SYNC_SETTLEMENT_BUDGET_MS,
      });
    } catch {
      // Kept pending as stored; the sweep retries.
    }
  }

  private async settleDueNow(tenantId: string, hash: string): Promise<void> {
    if (!this.settler) return;
    let read: Awaited<ReturnType<typeof readCode>>;
    try {
      read = await readCode(this.db, tenantId, hash);
    } catch {
      return;
    }
    if (read.record) await this.settleDue(tenantId, hash, read.record, read.nowMs);
  }
}
