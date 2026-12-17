/**
 * Issues (or re-issues) a user's passkey enrolment link in one batch on the Core database that
 * holds the user:
 *
 *   1. the hold statement on the account row (the active gate in its WHERE);
 *   2. the link write, which carries every refusal condition: the account active, published and
 *      with the metadata the caller observed; the link version the caller observed (no row, or
 *      that version); no passkey yet unless `allowAdditional`; and, when the current link was
 *      consumed, that consumption's route publication has left `prepared`;
 *   3. the caller's co-committed statements, each selected from the link row as step 2 leaves it.
 *
 * D1 checks row counts only after a batch committed, so nothing here relies on them: step 2
 * writes nothing when a condition fails, step 3 then selects nothing, and the outcome is read
 * back from the row (a row carrying this operation's id as issued is a success, even when the
 * batch call threw after committing).
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import {
  accountActive,
  accountGateSql,
  accountHoldStatement,
  consumedLinkPublished,
  deriveEnrolmentPasskeyId,
  enrolmentStateKey,
  linkKeyParams,
  linkKeySql,
  linkWriteGate,
  NO_PASSKEY_SQL,
  passkeyExists,
  passkeyRouteOutboxId,
  PUBLISHED_OUTBOX_STATUSES,
  readAccountGateSnapshot,
  readEnrolmentLink,
  serializeEnrolmentLinkValue,
} from './row';
import { isSha256Hex } from './token';
import {
  ENROLMENT_LINK_NAMESPACE,
  type EnrolmentCoCommit,
  type EnrolmentObservation,
  type IssueEnrolmentLinkResult,
} from './types';

export interface IssueEnrolmentLinkInput {
  tenantId: string;
  userId: string;
  /** This issue's id: written to the row's correlation_id. */
  operationId: string;
  /** The instant of the issue (ms). */
  now: number;
  /** How long the link stays usable (resolveEnrolmentLinkTtlSeconds). */
  ttlSeconds: number;
  /** hashEnrolmentToken of the token the caller put in the link. */
  tokenSha256: string;
  issuedBy: string;
  issuerEnvironmentId: string;
  allowAdditional: boolean;
  reasonHash?: string;
  loginOrigin: string;
  rpId: string;
  /** Informational: stored with the link, compared by nothing. */
  revokedAfterMs?: number | null;
  /** The account and the link as the caller read them (readAccountGateSnapshot, readEnrolmentLink). */
  observed: EnrolmentObservation;
  coCommit?: readonly EnrolmentCoCommit[];
}

function validate(input: IssueEnrolmentLinkInput): void {
  if (!input.tenantId || !input.userId || !input.operationId)
    throw new Error('enrolment_issue_input_invalid');
  if (!Number.isSafeInteger(input.now) || input.now < 0)
    throw new Error('enrolment_issue_time_invalid');
  if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds <= 0)
    throw new Error('enrolment_issue_ttl_invalid');
  if (!isSha256Hex(input.tokenSha256)) throw new Error('enrolment_token_hash_invalid');
  const { account, link } = input.observed;
  if (account.tenantId !== input.tenantId || account.userId !== input.userId)
    throw new Error('enrolment_observation_mismatch');
  if (link && (link.tenantId !== input.tenantId || link.userId !== input.userId))
    throw new Error('enrolment_observation_mismatch');
}

export async function issueEnrolmentLink(
  adapter: DatabaseAdapter,
  input: IssueEnrolmentLinkInput
): Promise<IssueEnrolmentLinkResult> {
  validate(input);
  const { account, link } = input.observed;
  const version = (link?.version ?? 0) + 1;
  const expiresAtMs = input.now + input.ttlSeconds * 1000;
  const valueJson = serializeEnrolmentLinkValue({
    v: 1,
    tokenSha256: input.tokenSha256,
    accountId: account.accountId,
    issuedBy: input.issuedBy,
    issuedAtMs: input.now,
    issuerEnvironmentId: input.issuerEnvironmentId,
    allowAdditional: input.allowAdditional,
    ...(input.reasonHash === undefined ? {} : { reasonHash: input.reasonHash }),
    loginOrigin: input.loginOrigin,
    rpId: input.rpId,
    accountMetadataAtIssue: account.metadataJson,
    lifecycleStateAtIssue: account.lifecycleState,
    revokedAfterMsAtIssue: input.revokedAfterMs ?? null,
  });

  const hold = accountHoldStatement(account);
  const gate = accountGateSql(account, 'a.');
  const passkeyPolicy = input.allowAdditional
    ? { sql: '', params: [] as unknown[] }
    : { sql: `\n         AND ${NO_PASSKEY_SQL}`, params: [input.tenantId, input.userId] };
  const accountExists = `EXISTS (SELECT 1 FROM identity_accounts a WHERE ${gate.sql})`;

  let write: PreparedStatement;
  if (!link) {
    write = {
      sql: `INSERT INTO core_coordination_state (
              scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
              correlation_id, value_json, expires_at, created_at, updated_at)
            SELECT CAST(? AS TEXT), '${ENROLMENT_LINK_NAMESPACE}', CAST(? AS TEXT), 'issued',
                   CAST(? AS BIGINT), 0, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT),
                   CAST(? AS BIGINT), CAST(? AS BIGINT)
             WHERE NOT EXISTS (SELECT 1 FROM core_coordination_state c WHERE ${linkKeySql('c.')})
               AND ${accountExists}${passkeyPolicy.sql}`,
      params: [
        input.tenantId,
        enrolmentStateKey(input.userId),
        version,
        input.operationId,
        valueJson,
        expiresAtMs,
        input.now,
        input.now,
        ...linkKeyParams(input.tenantId, input.userId),
        ...gate.params,
        ...passkeyPolicy.params,
      ],
    };
  } else {
    // A consumed link may be replaced only once its passkey's route publication has left
    // `prepared`: otherwise the publication would lose the row that names it. The outbox id is
    // derived from the consuming operation, which the row's correlation_id must still be.
    // A passkey that has since been removed has no route left to publish, so nothing is lost.
    const consumedPasskeyId =
      link.status === 'consumed' && link.correlationId
        ? await deriveEnrolmentPasskeyId(input.tenantId, input.userId, link.correlationId)
        : null;
    const outboxId = consumedPasskeyId === null ? null : passkeyRouteOutboxId(consumedPasskeyId);
    const published = PUBLISHED_OUTBOX_STATUSES.map((status) => `'${status}'`).join(', ');
    write = {
      sql: `UPDATE core_coordination_state
               SET status = 'issued', epoch_or_version = CAST(? AS BIGINT), correlation_id = ?,
                   value_json = ?, expires_at = ?, created_at = ?, updated_at = ?
             WHERE ${linkKeySql()} AND epoch_or_version = ?
               AND (status IN ('issued', 'revoked')
                    OR (status = 'consumed' AND correlation_id = ?
                        AND (EXISTS (SELECT 1 FROM core_event_outbox o
                                      WHERE o.id = ? AND o.tenant_id = ? AND o.status IN (${published}))
                             OR NOT EXISTS (SELECT 1 FROM passkeys k
                                             WHERE k.id = ? AND k.tenant_id = ?))))
               AND ${accountExists}${passkeyPolicy.sql}`,
      params: [
        version,
        input.operationId,
        valueJson,
        expiresAtMs,
        input.now,
        input.now,
        ...linkKeyParams(input.tenantId, input.userId),
        link.version,
        link.correlationId,
        outboxId,
        input.tenantId,
        consumedPasskeyId,
        input.tenantId,
        ...gate.params,
        ...passkeyPolicy.params,
      ],
    };
  }

  const writeGate = linkWriteGate({
    tenantId: input.tenantId,
    userId: input.userId,
    status: 'issued',
    version,
    operationId: input.operationId,
  });
  const statements: PreparedStatement[] = [
    { sql: hold.sql, params: hold.params },
    write,
    ...(input.coCommit ?? []).map((build) => build(writeGate)),
  ];

  let failure: Error | undefined;
  try {
    await adapter.batch(statements, { retry: false });
  } catch (error) {
    failure = error instanceof Error ? error : new Error('database_batch_failed', { cause: error });
  }

  const current = await readEnrolmentLink(adapter, input.tenantId, input.userId);
  if (
    current?.status === 'issued' &&
    current.correlationId === input.operationId &&
    current.version === version
  )
    return { ok: true, version, expiresAtMs: current.expiresAtMs ?? expiresAtMs };

  const reason = await refusalReason(adapter, input);
  if (reason) return { ok: false, reason };
  if (failure !== undefined) throw failure;
  // Every condition holds again on the read-back: something moved and moved back in between.
  return { ok: false, reason: 'account_busy' };
}

async function refusalReason(
  adapter: DatabaseAdapter,
  input: IssueEnrolmentLinkInput
): Promise<Exclude<IssueEnrolmentLinkResult, { ok: true }>['reason'] | null> {
  const { observed } = input;
  const account = await readAccountGateSnapshot(adapter, input.tenantId, input.userId);
  if (!account) return 'not_found';
  if (!accountActive(account)) return 'account_not_active';
  if (account.accountId !== observed.account.accountId) return 'account_busy';
  if (account.metadataJson !== observed.account.metadataJson) return 'account_busy';
  const link = await readEnrolmentLink(adapter, input.tenantId, input.userId);
  if ((link?.version ?? null) !== (observed.link?.version ?? null)) return 'account_busy';
  if (!input.allowAdditional && (await passkeyExists(adapter, input.tenantId, input.userId)))
    return 'user_already_has_passkey';
  if (link && !(await consumedLinkPublished(adapter, link))) return 'enrolment_publication_pending';
  return null;
}
