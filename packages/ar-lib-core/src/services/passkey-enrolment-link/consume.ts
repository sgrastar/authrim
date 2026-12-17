/**
 * Consumes a user's enrolment link and registers the passkey it was opened for, in one batch on
 * the Core database that holds the user:
 *
 *   S1 the hold statement on the account row (the active gate);
 *   S2 the link row `issued` → `consumed` at the version observed, carrying every refusal
 *      condition: not expired, not issued before the fence, the account active and published
 *      with the observed metadata and route generation, no passkey yet unless the link allows
 *      another;
 *   S3 the passkey, S4 its route publication (`prepared`), S5 the audit event: each an
 *      `INSERT … SELECT` from the link row exactly as S2 leaves it (consumed, the next version,
 *      this operation's id), with no condition of its own.
 *
 * S2 writing nothing makes S3–S5 select nothing. A statement error (a credential id already
 * registered, an id that already exists) rolls the whole batch back on both engines. D1 checks
 * row counts only after the commit, so the outcome is read back from the row: consumed under
 * this operation's id is a success, even when the call threw after the batch committed.
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { LIVE_SUBJECT_EXISTS_SQL } from '../account-lifecycle/live-subject-guard';
import {
  accountActive,
  accountGateSql,
  accountHoldStatement,
  deriveEnrolmentPasskeyId,
  enrolmentLinkBoundToAccount,
  linkKeyParams,
  linkKeySql,
  NO_PASSKEY_SQL,
  passkeyExists,
  passkeyRouteOperationId,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
  isUniqueViolation,
} from './row';
import { enrolmentTokenMatches, isEnrolmentTokenShape, tokenHashPrefix } from './token';
import type {
  ConsumeEnrolmentLinkRefusal,
  ConsumeEnrolmentLinkResult,
  EnrolmentObservation,
} from './types';

/** The verified WebAuthn credential to store (same encodings as PasskeyRepository.create). */
export interface EnrolmentPasskeyInput {
  credentialId: string;
  publicKey: string;
  counter: number;
  transports?: readonly string[] | null;
  deviceName?: string | null;
  aaguid?: string | null;
}

/**
 * The passkey's route publication (`core_event_outbox`, `account_routing` / `identifier_added`),
 * written `prepared` with the passkey. Times are in seconds, as the route publisher writes them.
 */
export interface EnrolmentRouteOutboxInput {
  /** Must be passkeyRouteOutboxId(deriveEnrolmentPasskeyId(…)). */
  id: string;
  /** Must be passkeyRouteOperationId(passkey id). */
  operationId: string;
  routeGeneration: number;
  routeSchemaVersion: number;
  hmacKeyGeneration: number;
  payloadJson: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
}

export interface ConsumeEnrolmentLinkInput {
  tenantId: string;
  userId: string;
  /** This consumption's id; the passkey id is derived from it (deriveEnrolmentPasskeyId). */
  operationId: string;
  /** The token from the link. */
  token: string;
  /** The instant of the consumption (ms). */
  now: number;
  /** Links issued before this instant (ms) are refused (resolveEnrolmentMinIssuedAtMs). */
  minIssuedAtMs: number;
  /** The account and the link as read when the enrolment started. */
  observed: EnrolmentObservation;
  passkey: EnrolmentPasskeyInput;
  outbox: EnrolmentRouteOutboxInput;
  /** The audit event's id (a new UUID when absent). */
  auditEventId?: string;
}

function safeInteger(value: unknown, min = 0): boolean {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

function validate(input: ConsumeEnrolmentLinkInput, passkeyId: string): void {
  if (!input.tenantId || !input.userId || !input.operationId)
    throw new Error('enrolment_consume_input_invalid');
  if (!safeInteger(input.now) || !safeInteger(input.minIssuedAtMs))
    throw new Error('enrolment_consume_time_invalid');
  const { account, link } = input.observed;
  if (account.tenantId !== input.tenantId || account.userId !== input.userId)
    throw new Error('enrolment_observation_mismatch');
  if (link && (link.tenantId !== input.tenantId || link.userId !== input.userId))
    throw new Error('enrolment_observation_mismatch');
  const { passkey, outbox } = input;
  if (!passkey.credentialId || !passkey.publicKey || !safeInteger(passkey.counter))
    throw new Error('enrolment_passkey_input_invalid');
  if (
    outbox.id !== passkeyRouteOutboxId(passkeyId) ||
    outbox.operationId !== passkeyRouteOperationId(passkeyId) ||
    outbox.routeGeneration !== account.accountRouteGeneration ||
    !safeInteger(outbox.routeSchemaVersion, 1) ||
    !safeInteger(outbox.hmacKeyGeneration, 1) ||
    !safeInteger(outbox.createdAtSeconds, 1) ||
    !safeInteger(outbox.updatedAtSeconds, 1) ||
    typeof outbox.payloadJson !== 'string'
  )
    throw new Error('enrolment_route_outbox_input_invalid');
}

export async function consumeEnrolmentLink(
  adapter: DatabaseAdapter,
  input: ConsumeEnrolmentLinkInput
): Promise<ConsumeEnrolmentLinkResult> {
  const passkeyId = await deriveEnrolmentPasskeyId(input.tenantId, input.userId, input.operationId);
  validate(input, passkeyId);
  const { account, link } = input.observed;
  // The token is checked against the link as observed; the batch then requires the row to be
  // that very version, so a re-issued link (a new token) refuses.
  if (
    !link ||
    !link.value ||
    !isEnrolmentTokenShape(input.token) ||
    !(await enrolmentTokenMatches(link.value.tokenSha256, input.token))
  )
    return { ok: false, reason: 'not_found' };
  // A lifecycle transition since the issue (it rewrites `metadata_json`) ends the link, even
  // when the account is active again. S2 then gates on the observed metadata, which equals the
  // text at issue.
  if (!enrolmentLinkBoundToAccount(link, account))
    return { ok: false, reason: 'enrolment_link_revoked' };
  const value = link.value;
  const observedVersion = link.version;
  const version = observedVersion + 1;
  const key = linkKeyParams(input.tenantId, input.userId);
  const consumedRow = `${linkKeySql()} AND status = 'consumed' AND epoch_or_version = ? AND correlation_id = ?`;
  const consumedRowParams = [...key, version, input.operationId];

  const hold = accountHoldStatement(account, { routeGeneration: true });
  const gate = accountGateSql(account, 'a.', { routeGeneration: true });
  const passkeyPolicy = value.allowAdditional
    ? { sql: '', params: [] as unknown[] }
    : { sql: `\n           AND ${NO_PASSKEY_SQL}`, params: [input.tenantId, input.userId] };

  const statements: PreparedStatement[] = [
    // S1
    { sql: hold.sql, params: hold.params },
    // S2: every refusal condition.
    {
      sql: `UPDATE core_coordination_state
               SET status = 'consumed', epoch_or_version = CAST(? AS BIGINT), correlation_id = ?,
                   updated_at = ?
             WHERE ${linkKeySql()} AND status = 'issued' AND epoch_or_version = ?
               AND expires_at > ? AND created_at >= ?
               AND EXISTS (SELECT 1 FROM identity_accounts a WHERE ${gate.sql})${passkeyPolicy.sql}`,
      params: [
        version,
        input.operationId,
        input.now,
        ...key,
        observedVersion,
        input.now,
        input.minIssuedAtMs,
        ...gate.params,
        ...passkeyPolicy.params,
      ],
    },
    // S3: the passkey (no ON CONFLICT: a credential id already registered rolls everything back).
    // Gated on the link as S2 left it, and (as every passkey insert is) on the subject's live row.
    {
      sql: `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key, counter,
              transports, device_name, aaguid, created_at, last_used_at)
            SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT),
                   CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS TEXT),
                   CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT), NULL
              FROM core_coordination_state
             WHERE ${consumedRow}
               AND ${LIVE_SUBJECT_EXISTS_SQL}`,
      params: [
        passkeyId,
        input.tenantId,
        input.userId,
        input.passkey.credentialId,
        value.rpId,
        input.passkey.publicKey,
        input.passkey.counter,
        input.passkey.transports ? JSON.stringify(input.passkey.transports) : null,
        input.passkey.deviceName ?? null,
        input.passkey.aaguid ?? null,
        input.now,
        ...consumedRowParams,
        input.tenantId,
        input.userId,
      ],
    },
    // S4: the route publication, `prepared` (an id that already exists rolls everything back).
    {
      sql: `INSERT INTO core_event_outbox (
              id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
              operation_id, route_generation, route_schema_version, hmac_key_generation,
              payload_json, status, attempt_count, created_at, updated_at)
            SELECT CAST(? AS TEXT), p.tenant_id, 'account_routing', 'account.routing',
                   'identifier_added', 'account', CAST(? AS TEXT), CAST(? AS TEXT),
                   CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS TEXT),
                   'prepared', 0, CAST(? AS BIGINT), CAST(? AS BIGINT)
              FROM passkeys p
              JOIN core_coordination_state s
                ON s.scope_id = p.tenant_id
             WHERE p.id = ? AND p.tenant_id = ? AND p.user_id = ?
               AND ${linkKeySql('s.')} AND s.status = 'consumed'
               AND s.epoch_or_version = ? AND s.correlation_id = ?`,
      params: [
        input.outbox.id,
        account.accountId,
        input.outbox.operationId,
        input.outbox.routeGeneration,
        input.outbox.routeSchemaVersion,
        input.outbox.hmacKeyGeneration,
        input.outbox.payloadJson,
        input.outbox.createdAtSeconds,
        input.outbox.updatedAtSeconds,
        passkeyId,
        input.tenantId,
        input.userId,
        ...consumedRowParams,
      ],
    },
    // S5: the audit event: a prefix of the token hash only, never the token or the whole hash.
    {
      sql: `INSERT INTO core_audit_events (
              id, tenant_id, event_category, event_type, result, actor_type, actor_id, account_id,
              subject_id, subject_type, resource_type, resource_id, payload_json, event_at,
              created_at)
            SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'credential',
                   'user.passkey_enrolment.consumed', 'success', 'user', CAST(? AS TEXT),
                   CAST(? AS TEXT), CAST(? AS TEXT), 'user', 'passkey', CAST(? AS TEXT),
                   CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS BIGINT)
              FROM core_coordination_state
             WHERE ${consumedRow}`,
      params: [
        input.auditEventId ?? crypto.randomUUID(),
        input.tenantId,
        input.userId,
        account.accountId,
        input.userId,
        passkeyId,
        JSON.stringify({
          linkVersion: observedVersion,
          tokenHashPrefix: tokenHashPrefix(value.tokenSha256),
          passkeyId,
          allowAdditional: value.allowAdditional,
        }),
        input.now,
        input.now,
        ...consumedRowParams,
      ],
    },
  ];

  let failure: Error | undefined;
  try {
    await adapter.batch(statements, { retry: false });
  } catch (error) {
    failure = error instanceof Error ? error : new Error('database_batch_failed', { cause: error });
  }

  const current = await readEnrolmentLink(adapter, input.tenantId, input.userId);
  if (current?.status === 'consumed' && current.correlationId === input.operationId)
    return { ok: true, passkeyId };

  if (failure !== undefined && isUniqueViolation(failure)) {
    const registered = await adapter.queryOne<{ id: string }>(
      'SELECT id FROM passkeys WHERE tenant_id = ? AND credential_id = ?',
      [input.tenantId, input.passkey.credentialId],
      { consistencyClass: 'primary_required' }
    );
    if (registered && registered.id !== passkeyId)
      return { ok: false, reason: 'credential_already_registered' };
  }

  const reason = await refusalReason(adapter, input, current);
  if (reason) return { ok: false, reason };
  if (failure !== undefined) throw failure;
  // Every condition holds again on the read-back: something moved and moved back in between.
  return { ok: false, reason: 'account_busy' };
}

async function refusalReason(
  adapter: DatabaseAdapter,
  input: ConsumeEnrolmentLinkInput,
  current: Awaited<ReturnType<typeof readEnrolmentLink>>
): Promise<ConsumeEnrolmentLinkRefusal | null> {
  const observed = input.observed.link;
  if (!current || !observed) return 'not_found';
  if (current.status === 'consumed') return 'enrolment_link_used';
  if (current.status === 'revoked') return 'enrolment_link_revoked';
  // Re-issued since it was observed: the token in hand belongs to a replaced link.
  if (current.version !== observed.version) return 'enrolment_link_revoked';
  if (current.expiresAtMs === null || current.expiresAtMs <= input.now)
    return 'enrolment_link_expired';
  if (current.issuedAtMs < input.minIssuedAtMs) return 'enrolment_link_fenced';
  const account = await readAccountGateSnapshot(adapter, input.tenantId, input.userId);
  if (!account) return 'not_found';
  if (!accountActive(account)) return 'account_not_active';
  if (!enrolmentLinkBoundToAccount(observed, account)) return 'enrolment_link_revoked';
  if (
    account.accountId !== input.observed.account.accountId ||
    account.metadataJson !== input.observed.account.metadataJson ||
    account.accountRouteGeneration !== input.observed.account.accountRouteGeneration
  )
    return 'account_busy';
  if (
    !(observed.value?.allowAdditional ?? false) &&
    (await passkeyExists(adapter, input.tenantId, input.userId))
  )
    return 'user_already_has_passkey';
  return null;
}
