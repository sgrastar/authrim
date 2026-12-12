import type { DatabaseAdapter, PreparedStatement, ExecuteResult } from './adapter';

let lastAccountWebhookTimestampMs = 0;

function nextAccountWebhookTimestampMs(): number {
  const nowMs = Date.now();
  lastAccountWebhookTimestampMs =
    nowMs > lastAccountWebhookTimestampMs ? nowMs : lastAccountWebhookTimestampMs + 1;
  return lastAccountWebhookTimestampMs;
}

export interface LegalHoldMutationIdentity {
  tenantId: string;
  accountId: string;
  holdId: string;
  eventId: string;
  operationId: string;
  actor: string;
  reasonCode: string;
  now: number;
}
export interface CreateLegalHoldInput extends LegalHoldMutationIdentity {
  caseReference: string | null;
  expiresAt: number | null;
}
export interface ReleaseLegalHoldInput extends LegalHoldMutationIdentity {
  expectedVersion: number;
}
export interface AccountGovernanceMutationCapability {
  createLegalHold(input: CreateLegalHoldInput): Promise<ExecuteResult[]>;
  releaseLegalHold(input: ReleaseLegalHoldInput): Promise<ExecuteResult[]>;
  transitionAccountDeletion(input: AccountDeletionInput): Promise<boolean>;
  putSupportContext(input: PutSupportContextInput): Promise<ExecuteResult>;
}

export interface PutSupportContextInput {
  tenantId: string;
  accountId: string;
  actor: string;
  expectedVersion: number;
  contextJson: string;
  now: number;
}

export function supportContextStatement(input: PutSupportContextInput): PreparedStatement {
  if (
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 0 ||
    !Number.isSafeInteger(input.now) ||
    input.now < 1 ||
    [input.tenantId, input.accountId, input.actor].some(
      (value) =>
        typeof value !== 'string' ||
        !value ||
        value.length > 256 ||
        [...value].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
    )
  )
    throw new Error('account_governance_input_invalid');
  let document: unknown;
  try {
    document = JSON.parse(input.contextJson) as unknown;
  } catch {
    throw new Error('account_governance_input_invalid');
  }
  if (
    !document ||
    typeof document !== 'object' ||
    Array.isArray(document) ||
    new TextEncoder().encode(input.contextJson).length > 32768
  )
    throw new Error('account_governance_input_invalid');
  const { tenantId, accountId, actor, expectedVersion, contextJson, now } = input;
  return expectedVersion === 0
    ? {
        sql: `UPDATE identity_accounts
                 SET support_context_json = ?,
                     support_context_version = 1,
                     support_context_created_by = ?,
                     support_context_updated_by = ?,
                     support_context_created_at = ?,
                     support_context_updated_at = ?
               WHERE tenant_id = ? AND id = ? AND support_context_version = 0
                 AND legal_hold_state = 'inactive'
                 AND legal_hold_active = 0
                 AND active_legal_hold_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM legal_holds h
                    WHERE h.tenant_id = ? AND h.subject_id = ?
                      AND h.subject_type = 'account' AND h.state = 'active'
                 )`,
        params: [contextJson, actor, actor, now, now, tenantId, accountId, tenantId, accountId],
      }
    : {
        sql: `UPDATE identity_accounts
                 SET support_context_json = ?,
                     support_context_version = support_context_version + 1,
                     support_context_updated_by = ?,
                     support_context_updated_at = ?
               WHERE tenant_id = ? AND id = ? AND support_context_version = ?`,
        params: [contextJson, actor, now, tenantId, accountId, expectedVersion],
      };
}

export interface DeleteSupportContextInput {
  tenantId: string;
  accountId: string;
  expectedVersion: number;
  now: number;
}

export function deleteSupportContextStatement(input: DeleteSupportContextInput): PreparedStatement {
  if (
    !Number.isSafeInteger(input.expectedVersion) ||
    input.expectedVersion < 1 ||
    !Number.isSafeInteger(input.now) ||
    input.now < 1 ||
    [input.tenantId, input.accountId].some(
      (value) =>
        typeof value !== 'string' ||
        !value ||
        value.length > 256 ||
        [...value].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
    )
  )
    throw new Error('account_governance_input_invalid');
  const { tenantId, accountId, expectedVersion, now } = input;
  return {
    sql: `UPDATE identity_accounts
             SET support_context_json = NULL,
                 support_context_version = 0,
                 support_context_created_by = NULL,
                 support_context_updated_by = NULL,
                 support_context_created_at = NULL,
                 support_context_updated_at = NULL,
                 updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
           WHERE tenant_id = ? AND id = ? AND support_context_version = ?
             AND legal_hold_state = 'inactive'
             AND legal_hold_active = 0
             AND active_legal_hold_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM legal_holds h
                WHERE h.tenant_id = ? AND h.subject_id = ?
                  AND h.subject_type = 'account' AND h.state = 'active'
             )`,
    params: [now, now, tenantId, accountId, expectedVersion, tenantId, accountId],
  };
}

export async function putAccountSupportContext(
  adapter: DatabaseAdapter,
  input: PutSupportContextInput
): Promise<ExecuteResult> {
  const statement = supportContextStatement(input);
  if (adapter.accountGovernanceMutations)
    return adapter.accountGovernanceMutations.putSupportContext(input);
  assertNativeGovernanceBackend(adapter);
  const result = await adapter.execute(statement.sql, statement.params);
  return nativePointWriteResult(adapter, result);
}

export interface AccountDeletionInput {
  tenantId: string;
  accountId: string;
  state: 'deleting' | 'deleted';
  now: number;
}

export function accountDeletionPlan(input: AccountDeletionInput): PreparedStatement[] {
  if (
    !['deleting', 'deleted'].includes(input.state) ||
    !Number.isSafeInteger(input.now) ||
    input.now < 1 ||
    [input.tenantId, input.accountId].some(
      (value) =>
        typeof value !== 'string' ||
        !value ||
        value.length > 256 ||
        [...value].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
    )
  )
    throw new Error('account_governance_input_invalid');
  const { tenantId, accountId, state, now } = input;
  return [
    {
      sql: `UPDATE identity_accounts
               SET updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
             WHERE tenant_id = ? AND id = ?
               AND legal_hold_state = 'inactive'
               AND legal_hold_active = 0
               AND active_legal_hold_id IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM legal_holds h
                  WHERE h.tenant_id = ? AND h.subject_id = ?
                    AND h.subject_type = 'account' AND h.state = 'active'
               )`,
      params: [now, now, tenantId, accountId, tenantId, accountId],
    },
    {
      sql: `UPDATE identity_accounts
               SET lifecycle_state = ?,
                   updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END,
                   deleted_at = CASE WHEN deleted_at IS NULL THEN ? ELSE deleted_at END
             WHERE tenant_id = ? AND id = ?
               AND lifecycle_state <> ? ${state === 'deleting' ? "AND lifecycle_state <> 'deleted'" : ''}
               AND legal_hold_state = 'inactive'
               AND legal_hold_active = 0
               AND active_legal_hold_id IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM legal_holds h
                  WHERE h.tenant_id = ? AND h.subject_id = ?
                    AND h.subject_type = 'account' AND h.state = 'active'
               )`,
      params: [state, now, now, now, tenantId, accountId, state, tenantId, accountId],
    },
  ];
}

function accountDeletionWebhookStatement(input: AccountDeletionInput): PreparedStatement {
  const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
  const occurredAtMs = nextAccountWebhookTimestampMs();
  const guestPayload = JSON.stringify({
    event_type: 'account.deleted',
    registration_state: 'guest',
    previous_registration_state: null,
    changed_field: null,
    occurred_at: occurredAtMs,
  });
  const registeredPayload = JSON.stringify({
    event_type: 'account.deleted',
    registration_state: 'registered',
    previous_registration_state: null,
    changed_field: null,
    occurred_at: occurredAtMs,
  });
  return {
    sql: `INSERT INTO core_event_outbox (
            id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
            status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
          )
          SELECT ?, a.tenant_id, 'account_webhook', 'account.webhook', 'account.deleted',
                 'user', a.user_id, 'pending', 0, 0,
                 CASE WHEN a.registration_state = 'guest' THEN ? ELSE ? END,
                 ?, ?
            FROM identity_accounts a
           WHERE a.tenant_id = ? AND a.id = ?
             AND a.account_type = 'user' AND a.user_id IS NOT NULL
             AND a.lifecycle_state <> 'deleted'
             AND a.legal_hold_state = 'inactive'
             AND a.legal_hold_active = 0
             AND a.active_legal_hold_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM legal_holds h
                WHERE h.tenant_id = ? AND h.subject_id = ?
                  AND h.subject_type = 'account' AND h.state = 'active'
             )
          ON CONFLICT (id) DO NOTHING`,
    params: [
      eventId,
      guestPayload,
      registeredPayload,
      occurredAtMs,
      occurredAtMs,
      input.tenantId,
      input.accountId,
      input.tenantId,
      input.accountId,
    ],
  };
}

/** Beginning deletion fences future holds before any cross-database PII cleanup can start. */
export async function transitionCanonicalAccountDeletion(
  adapter: DatabaseAdapter,
  input: AccountDeletionInput
): Promise<boolean> {
  const statements = accountDeletionPlan(input);
  if (adapter.accountGovernanceMutations)
    return adapter.accountGovernanceMutations.transitionAccountDeletion(input);
  const tail =
    input.state === 'deleted'
      ? [accountDeletionWebhookStatement(input), ...statements.slice(1)]
      : statements.slice(1);
  const results = await executeGuardedNativePlan(adapter, statements[0], tail);
  if (results.length !== tail.length || results.some((result) => !result.success))
    throw new Error('account_deletion_result_unknown');
  if (results[results.length - 1].rowsAffected === 1) return true;
  const same = await adapter.queryOne<{ id: string }>(
    `SELECT a.id FROM identity_accounts a
      WHERE a.tenant_id = ? AND a.id = ? AND a.lifecycle_state = ?
        AND a.legal_hold_state = 'inactive'
        AND a.legal_hold_active = 0
        AND a.active_legal_hold_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM legal_holds h
           WHERE h.tenant_id = a.tenant_id AND h.subject_id = a.id
             AND h.subject_type = 'account' AND h.state = 'active'
        )`,
    [input.tenantId, input.accountId, input.state]
  );
  return same !== null;
}

export function assertLegalHoldMutation(input: CreateLegalHoldInput | ReleaseLegalHoldInput): void {
  for (const value of [
    input.tenantId,
    input.accountId,
    input.holdId,
    input.eventId,
    input.operationId,
    input.actor,
  ]) {
    if (
      typeof value !== 'string' ||
      !value ||
      value.length > 256 ||
      [...value].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
      )
    )
      throw new Error('account_governance_input_invalid');
  }
  if (
    !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(input.reasonCode) ||
    !Number.isSafeInteger(input.now) ||
    input.now < 1
  )
    throw new Error('account_governance_input_invalid');
  if (
    'expectedVersion' in input &&
    (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)
  )
    throw new Error('account_governance_input_invalid');
  if (
    'caseReference' in input &&
    input.caseReference !== null &&
    (typeof input.caseReference !== 'string' ||
      !input.caseReference ||
      input.caseReference.length > 256 ||
      [...input.caseReference].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
      ))
  )
    throw new Error('account_governance_input_invalid');
  if (
    'expiresAt' in input &&
    input.expiresAt !== null &&
    (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= input.now)
  )
    throw new Error('account_governance_input_invalid');
}

/** An actual write to the authority row serializes hold creation with destructive transitions.
 * All following statements must execute in the same atomic batch/transaction.
 */
export function legalHoldGuardStatement(
  tenantId: string,
  accountId: string,
  now: number
): PreparedStatement {
  return {
    sql: `UPDATE identity_accounts
             SET updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
           WHERE tenant_id = ? AND id = ?
             AND legal_hold_state = 'inactive'
             AND legal_hold_active = 0
             AND active_legal_hold_id IS NULL
             AND lifecycle_state NOT IN ('deleting', 'deleted')
             AND NOT EXISTS (
               SELECT 1 FROM legal_holds h
                WHERE h.tenant_id = ? AND h.subject_id = ?
                  AND h.subject_type = 'account' AND h.state = 'active'
             )`,
    params: [now, now, tenantId, accountId, tenantId, accountId],
  };
}

export function createLegalHoldPlan(input: CreateLegalHoldInput): PreparedStatement[] {
  assertLegalHoldMutation(input);
  const {
    holdId,
    tenantId,
    accountId,
    reasonCode,
    caseReference,
    expiresAt,
    actor,
    now,
    eventId,
    operationId,
  } = input;
  const auditPayload = JSON.stringify({
    case_reference: caseReference,
    expires_at: expiresAt,
    effective_at: now,
  });
  const outboxPayload = JSON.stringify({
    hold_id: holdId,
    hold_version: 1,
    projection_state: 'active',
  });
  const caseReferenceClause =
    caseReference === null ? 'hold.case_reference IS NULL' : 'hold.case_reference = ?';
  const expiresAtClause = expiresAt === null ? 'hold.expires_at IS NULL' : 'hold.expires_at = ?';
  return [
    {
      sql: `INSERT INTO legal_holds (
                id, tenant_id, subject_type, subject_id, state, reason_code, case_reference,
                expires_at, version, created_by, created_at, updated_at
              ) SELECT ?, ?, 'account', ?, 'active', ?, ?, ?, 1, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM identity_accounts a
                 WHERE a.tenant_id = ? AND a.id = ?
                   AND a.legal_hold_state = 'inactive'
                   AND a.legal_hold_active = 0
                   AND a.active_legal_hold_id IS NULL
                   AND a.lifecycle_state NOT IN ('deleting', 'deleted')
              )
              AND NOT EXISTS (
                SELECT 1 FROM legal_holds h
                 WHERE h.tenant_id = ? AND h.subject_id = ?
                   AND h.subject_type = 'account' AND h.state = 'active'
              )
              ON CONFLICT (id) DO NOTHING`,
      params: [
        holdId,
        tenantId,
        accountId,
        reasonCode,
        caseReference,
        expiresAt,
        actor,
        now,
        now,
        tenantId,
        accountId,
        tenantId,
        accountId,
      ],
    },
    {
      sql: `UPDATE identity_accounts
               SET legal_hold_active = 1,
                   legal_hold_state = 'active',
                   active_legal_hold_id = ?,
                   legal_hold_generation = legal_hold_generation + 1,
                   updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
             WHERE tenant_id = ? AND id = ?
               AND legal_hold_state = 'inactive'
               AND legal_hold_active = 0
               AND active_legal_hold_id IS NULL
               AND lifecycle_state NOT IN ('deleting', 'deleted')
               AND EXISTS (
                 SELECT 1 FROM legal_holds h
                  WHERE h.id = ? AND h.tenant_id = ? AND h.subject_id = ?
                    AND h.state = 'active' AND h.version = 1
                    AND h.reason_code = ?
               )`,
      params: [holdId, now, now, tenantId, accountId, holdId, tenantId, accountId, reasonCode],
    },
    {
      sql: `INSERT INTO core_audit_events (
                id, tenant_id, event_category, event_type, actor_id, account_id,
                subject_id, subject_type, resource_type, resource_id, reason_code,
                hold_version, projection_generation, payload_json, event_at, created_at
              )
              SELECT ?, hold.tenant_id, 'legal_hold', 'created', ?, hold.subject_id,
                     hold.subject_id, 'account', 'legal_hold', hold.id, hold.reason_code,
                     hold.version, authority.legal_hold_generation, ?, hold.created_at, ?
                FROM legal_holds hold
                JOIN identity_accounts authority
                  ON authority.tenant_id = hold.tenant_id
                 AND authority.id = hold.subject_id
               WHERE hold.id = ? AND hold.tenant_id = ? AND hold.subject_id = ?
                 AND hold.state = 'active' AND hold.version = 1 AND hold.reason_code = ?
                 AND authority.legal_hold_state = 'active'
                 AND authority.legal_hold_active = 1
                 AND authority.active_legal_hold_id = hold.id
                 AND ${caseReferenceClause}
                 AND ${expiresAtClause}
              ON CONFLICT DO NOTHING`,
      params: [
        eventId,
        actor,
        auditPayload,
        now,
        holdId,
        tenantId,
        accountId,
        reasonCode,
        ...(caseReference === null ? [] : [caseReference]),
        ...(expiresAt === null ? [] : [expiresAt]),
      ],
    },
    {
      sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, event_version,
                subject_type, subject_id, operation_id, sequence_number,
                status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ?, hold.tenant_id, 'legal_hold_projection', 'legal_hold.projection',
                     'legal_hold.created', hold.version, 'account', hold.subject_id, ?,
                     authority.legal_hold_generation, 'pending', 0, ?, ?, ?, ?
                FROM legal_holds hold
                JOIN identity_accounts authority
                  ON authority.tenant_id = hold.tenant_id
                 AND authority.id = hold.subject_id
               WHERE hold.id = ? AND hold.tenant_id = ?
                 AND hold.subject_id = ? AND hold.state = 'active'
                 AND hold.version = 1
                 AND authority.legal_hold_state = 'active'
                 AND authority.legal_hold_active = 1
                 AND authority.active_legal_hold_id = hold.id
                 AND EXISTS (
                   SELECT 1 FROM core_audit_events event
                    WHERE event.id = ? AND event.event_category = 'legal_hold'
                 )
              ON CONFLICT (id) DO NOTHING`,
      params: [
        operationId,
        operationId,
        now,
        outboxPayload,
        now,
        now,
        holdId,
        tenantId,
        accountId,
        eventId,
      ],
    },
  ];
}

export function releaseLegalHoldPlan(input: ReleaseLegalHoldInput): PreparedStatement[] {
  assertLegalHoldMutation(input);
  const {
    holdId,
    tenantId,
    accountId,
    reasonCode,
    expectedVersion,
    actor,
    now,
    eventId,
    operationId,
  } = input;
  const nextVersion = expectedVersion + 1;
  const auditPayload = JSON.stringify({
    effective_at: now,
    release_reason: reasonCode,
  });
  const outboxPayload = JSON.stringify({
    hold_id: holdId,
    hold_version: nextVersion,
    projection_state: 'inactive',
  });
  return [
    {
      sql: `UPDATE legal_holds
                  SET state = 'released', released_by = ?, released_at = ?, release_reason = ?,
                      version = version + 1, updated_at = ?
                WHERE id = ? AND tenant_id = ? AND subject_type = 'account' AND subject_id = ?
                  AND state = 'active' AND version = ?`,
      params: [actor, now, reasonCode, now, holdId, tenantId, accountId, expectedVersion],
    },
    {
      sql: `UPDATE identity_accounts
               SET legal_hold_active = 0,
                   legal_hold_state = 'inactive',
                   active_legal_hold_id = NULL,
                   legal_hold_generation = legal_hold_generation + 1,
                   updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
             WHERE tenant_id = ? AND id = ?
               AND legal_hold_state = 'active'
               AND active_legal_hold_id = ?
               AND EXISTS (
                 SELECT 1 FROM legal_holds h
                  WHERE h.id = ? AND h.tenant_id = ? AND h.subject_id = ?
                    AND h.state = 'released' AND h.version = ?
               )`,
      params: [now, now, tenantId, accountId, holdId, holdId, tenantId, accountId, nextVersion],
    },
    {
      sql: `INSERT INTO core_audit_events (
                id, tenant_id, event_category, event_type, actor_id, account_id,
                subject_id, subject_type, resource_type, resource_id, reason_code,
                hold_version, projection_generation, payload_json, event_at, created_at
              )
              SELECT ?, hold.tenant_id, 'legal_hold', 'released', ?, hold.subject_id,
                     hold.subject_id, 'account', 'legal_hold', hold.id, ?, hold.version,
                     authority.legal_hold_generation, ?, ?, ?
                FROM legal_holds hold
                JOIN identity_accounts authority
                  ON authority.tenant_id = hold.tenant_id
                 AND authority.id = hold.subject_id
               WHERE hold.id = ? AND hold.tenant_id = ? AND hold.subject_id = ?
                 AND hold.state = 'released' AND hold.version = ?
                 AND authority.legal_hold_state = 'inactive'
                 AND authority.legal_hold_active = 0
                 AND authority.active_legal_hold_id IS NULL
              ON CONFLICT DO NOTHING`,
      params: [
        eventId,
        actor,
        reasonCode,
        auditPayload,
        now,
        now,
        holdId,
        tenantId,
        accountId,
        nextVersion,
      ],
    },
    {
      sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, event_version,
                subject_type, subject_id, operation_id, sequence_number,
                status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ?, hold.tenant_id, 'legal_hold_projection', 'legal_hold.projection',
                     'legal_hold.released', hold.version, 'account', hold.subject_id, ?,
                     authority.legal_hold_generation, 'pending', 0, ?, ?, ?, ?
                FROM legal_holds hold
                JOIN identity_accounts authority
                  ON authority.tenant_id = hold.tenant_id
                 AND authority.id = hold.subject_id
               WHERE hold.id = ? AND hold.tenant_id = ? AND hold.subject_id = ?
                 AND hold.state = 'released' AND hold.version = ?
                 AND authority.legal_hold_state = 'inactive'
                 AND authority.legal_hold_active = 0
                 AND authority.active_legal_hold_id IS NULL
                 AND EXISTS (
                   SELECT 1 FROM core_audit_events event
                    WHERE event.id = ? AND event.event_category = 'legal_hold'
                 )
              ON CONFLICT (id) DO NOTHING`,
      params: [
        operationId,
        operationId,
        now,
        outboxPayload,
        now,
        now,
        holdId,
        tenantId,
        accountId,
        nextVersion,
        eventId,
      ],
    },
  ];
}

export async function createAccountLegalHold(
  adapter: DatabaseAdapter,
  input: CreateLegalHoldInput
): Promise<ExecuteResult[]> {
  assertLegalHoldMutation(input);
  if (adapter.accountGovernanceMutations)
    return adapter.accountGovernanceMutations.createLegalHold(input);
  const statements = createLegalHoldPlan(input);
  return executeGuardedNativePlan(
    adapter,
    legalHoldGuardStatement(input.tenantId, input.accountId, input.now),
    statements
  );
}
export async function releaseAccountLegalHold(
  adapter: DatabaseAdapter,
  input: ReleaseLegalHoldInput
): Promise<ExecuteResult[]> {
  assertLegalHoldMutation(input);
  if (adapter.accountGovernanceMutations)
    return adapter.accountGovernanceMutations.releaseLegalHold(input);
  assertNativeGovernanceBackend(adapter);
  return (await adapter.batch(releaseLegalHoldPlan(input))).map((result) =>
    nativePointWriteResult(adapter, result)
  );
}

/** These reviewed statements target at most one row by a primary/unique key.
 * D1's aggregate changes includes native trigger writes; PostgreSQL returns direct row counts.
 * Normalize only this point-write contract, never an arbitrary DatabaseAdapter batch.
 */
function nativePointWriteResult(adapter: DatabaseAdapter, result: ExecuteResult): ExecuteResult {
  if (
    !result.success ||
    !Number.isSafeInteger(result.rowsAffected) ||
    result.rowsAffected < 0 ||
    (adapter.getType() !== 'd1' && result.rowsAffected > 1)
  )
    throw new Error('account_governance_write_failed');
  return adapter.getType() === 'd1'
    ? { ...result, rowsAffected: result.rowsAffected > 0 ? 1 : result.rowsAffected }
    : result;
}

function assertNativeGovernanceBackend(adapter: DatabaseAdapter): void {
  if (!['d1', 'postgres'].includes(adapter.getType()))
    throw new Error('account_governance_capability_required');
}

async function executeGuardedNativePlan(
  adapter: DatabaseAdapter,
  guard: PreparedStatement,
  statements: PreparedStatement[]
): Promise<ExecuteResult[]> {
  assertNativeGovernanceBackend(adapter);
  if (adapter.getType() === 'd1') {
    // D1's callback transaction is not atomic. Batch is atomic and each statement retains
    // the same authority predicates, evaluated without interleaving another writer.
    return (await adapter.batch([guard, ...statements]))
      .slice(1)
      .map((result) => nativePointWriteResult(adapter, result));
  }
  return adapter.transaction(async (tx) => {
    const guarded = await tx.execute(guard.sql, guard.params);
    if (!guarded.success) throw new Error('account_governance_guard_failed');
    if (guarded.rowsAffected !== 1)
      return statements.map(() => ({ success: true, rowsAffected: 0 }));
    const results = [];
    for (const statement of statements)
      results.push(await tx.execute(statement.sql, statement.params));
    if (results.some((result) => !result.success))
      throw new Error('account_governance_write_failed');
    return results;
  });
}
