/**
 * Administrator operations on the end-user credential revocation outbox (Phase 1C, C12):
 * list the dead-lettered events, requeue one, and ask for a re-evaluation of every credential
 * (what a tenant restore needs). Each write is one atomic unit with its audit row (D1: one batch;
 * PostgreSQL: one transaction). Listings never return the payload.
 */
import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';

export const END_USER_EVENT_REQUEUED_AUDIT_EVENT = 'credential_issuance.end_user.event.requeued';
export const END_USER_REEVALUATE_REQUESTED_AUDIT_EVENT =
  'credential_issuance.end_user.reevaluate.requested';
export const END_USER_EVENT_LIST_LIMIT = 100;

const int = (placeholder = '?') => `CAST(${placeholder} AS INTEGER)`;
const bigint = (placeholder = '?') => `CAST(${placeholder} AS BIGINT)`;
const text = (placeholder = '?') => `CAST(${placeholder} AS TEXT)`;

export interface EndUserDeadLetterEvent {
  id: string;
  eventType: string;
  lastErrorCode: string | null;
  attemptCount: number;
  /** Epoch seconds. */
  createdAt: number;
  deadLetteredAt: number | null;
}

export function isValidEndUserEventId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    ![...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  );
}

/** Where the next page of the dead-letter list starts: after this (created_at, id). */
export interface EndUserDeadLetterCursor {
  createdAt: number;
  id: string;
}

export function encodeEndUserDeadLetterCursor(cursor: EndUserDeadLetterCursor): string {
  return btoa(JSON.stringify([cursor.createdAt, cursor.id]))
    .replace(/\+/gu, '-')
    .replace(/\//gu, '_')
    .replace(/=+$/u, '');
}

export function decodeEndUserDeadLetterCursor(value: string): EndUserDeadLetterCursor | null {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/u.test(value)) return null;
    const parsed = JSON.parse(atob(value.replace(/-/gu, '+').replace(/_/gu, '/'))) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      Number.isSafeInteger(parsed[0]) &&
      isValidEndUserEventId(parsed[1])
    ) {
      return { createdAt: parsed[0] as number, id: parsed[1] };
    }
  } catch {
    // fall through
  }
  return null;
}

/** One dead-lettered event of the tenant's credential revocation queue by id, direct lookup. */
export async function findEndUserCredentialDeadLetter(
  adapter: DatabaseAdapter,
  tenantId: string,
  eventId: string
): Promise<boolean> {
  if (!isValidEndUserEventId(eventId)) return false;
  return (
    (await adapter.queryOne<{ one: number }>(
      `SELECT 1 AS one FROM core_event_outbox
        WHERE tenant_id = ? AND outbox_kind = 'credential_revocation'
          AND status IN ('dead_letter', 'dead_lettered') AND id = ?`,
      [tenantId, eventId]
    )) !== null
  );
}

/** The tenant's dead-lettered credential revocation events, oldest first (no payload). */
export async function listEndUserCredentialDeadLetters(
  adapter: DatabaseAdapter,
  tenantId: string,
  limit: number = END_USER_EVENT_LIST_LIMIT,
  after?: EndUserDeadLetterCursor
): Promise<EndUserDeadLetterEvent[]> {
  const rows = await adapter.query<{
    id: string;
    event_type: string;
    last_error_code: string | null;
    attempt_count: number;
    created_at: number;
    dead_lettered_at: number | null;
  }>(
    `SELECT id, event_type, last_error_code, attempt_count, created_at, dead_lettered_at
       FROM core_event_outbox
      WHERE tenant_id = ? AND outbox_kind = 'credential_revocation'
        AND status IN ('dead_letter', 'dead_lettered')
        ${after ? 'AND (created_at > ? OR (created_at = ? AND id > ?))' : ''}
      ORDER BY created_at, id LIMIT ?`,
    [
      tenantId,
      ...(after ? [after.createdAt, after.createdAt, after.id] : []),
      Math.min(Math.max(Math.trunc(limit) || END_USER_EVENT_LIST_LIMIT, 1), 500),
    ]
  );
  return rows.map((row) => ({
    id: row.id,
    eventType: row.event_type,
    lastErrorCode: row.last_error_code ?? null,
    attemptCount: Number(row.attempt_count),
    createdAt: Number(row.created_at),
    deadLetteredAt: row.dead_lettered_at === null ? null : Number(row.dead_lettered_at),
  }));
}

function auditInsert(input: {
  operationId: string;
  tenantId: string;
  eventType: string;
  actorId: string;
  resourceType: string;
  resourceId: string;
  payload: Record<string, unknown>;
  nowMs: number;
  guardSql?: string;
  guardParams?: unknown[];
}): PreparedStatement {
  return {
    sql: `INSERT INTO core_audit_events (
            id, tenant_id, event_category, event_type, result, severity, actor_type, actor_id,
            resource_type, resource_id, payload_json, event_at, created_at
          )
          SELECT ${text()}, ${text()}, 'credential_issuance', ${text()}, 'success', 'info',
                 'admin', ${text()}, ${text()}, ${text()}, ${text()}, ${bigint()}, ${bigint()}
           ${input.guardSql ? `WHERE ${input.guardSql}` : ''}
          ON CONFLICT DO NOTHING`,
    params: [
      input.operationId,
      input.tenantId,
      input.eventType,
      input.actorId,
      input.resourceType,
      input.resourceId,
      JSON.stringify(input.payload),
      input.nowMs,
      input.nowMs,
      ...(input.guardParams ?? []),
    ],
  };
}

/** Every statement must change exactly one row, or nothing is written. */
async function runUnit(
  adapter: DatabaseAdapter,
  statements: PreparedStatement[],
  failure: string
): Promise<void> {
  const exact = statements.map((statement) => ({ ...statement, expectedRowsAffected: 1 }));
  const type = adapter.getType();
  if (type === 'd1') {
    const results = await adapter.batch(exact, { retry: false });
    if (!results.every((result) => result.rowsAffected === 1)) throw new Error(failure);
    return;
  }
  if (type === 'postgres') {
    await adapter.transaction(async (tx) => {
      for (const statement of exact) {
        const result = await tx.execute(statement.sql, statement.params);
        if (!result.success || result.rowsAffected !== 1) throw new Error(failure);
      }
    });
    return;
  }
  throw new Error(`${failure}_capability_required`);
}

export interface RequeueEndUserEventInput {
  tenantId: string;
  eventId: string;
  actorId: string;
  /** Unique per request: the audit row's id. */
  operationId: string;
  /** Epoch milliseconds. */
  nowMs: number;
}

/**
 * Runs a dead-lettered event again from the start, with its audit row. False (nothing written)
 * when the event is not dead-lettered in this tenant's credential revocation queue.
 */
export async function requeueEndUserCredentialDeadLetter(
  adapter: DatabaseAdapter,
  input: RequeueEndUserEventInput
): Promise<boolean> {
  const { tenantId, eventId, nowMs } = input;
  if (!isValidEndUserEventId(eventId) || !Number.isSafeInteger(nowMs) || nowMs < 1) {
    throw new Error('end_user_event_requeue_input_invalid');
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  const deadLetter = `EXISTS (SELECT 1 FROM core_event_outbox e
                       WHERE e.id = ? AND e.tenant_id = ? AND e.outbox_kind = 'credential_revocation'
                         AND e.status IN ('dead_letter', 'dead_lettered'))`;
  const isDeadLetter = async () =>
    (await adapter.queryOne<{ one: number }>(
      `SELECT 1 AS one FROM core_event_outbox
        WHERE id = ? AND tenant_id = ? AND outbox_kind = 'credential_revocation'
          AND status IN ('dead_letter', 'dead_lettered')`,
      [eventId, tenantId]
    )) !== null;
  if (!(await isDeadLetter())) return false;
  try {
    await runUnit(
      adapter,
      [
        auditInsert({
          operationId: input.operationId,
          tenantId,
          eventType: END_USER_EVENT_REQUEUED_AUDIT_EVENT,
          actorId: input.actorId,
          resourceType: 'credential_revocation_event',
          resourceId: eventId,
          payload: { event_id: eventId },
          nowMs,
          guardSql: deadLetter,
          guardParams: [eventId, tenantId],
        }),
        {
          sql: `UPDATE core_event_outbox
                 SET status = 'pending', attempt_count = 0, next_attempt_at = ${int()},
                     lease_owner = NULL, lease_expires_at = NULL, dead_lettered_at = NULL,
                     last_error_code = NULL, metadata_json = NULL, updated_at = ${int()}
               WHERE id = ? AND tenant_id = ? AND outbox_kind = 'credential_revocation'
                 AND status IN ('dead_letter', 'dead_lettered')`,
          params: [nowSeconds, nowSeconds, eventId, tenantId],
        },
      ],
      'end_user_event_requeue_failed'
    );
    return true;
  } catch (error) {
    // Requeued (or removed) by someone else since the read: nothing was written by this request.
    if (!(await isDeadLetter())) return false;
    throw error;
  }
}

export interface RequestEndUserReevaluationInput {
  tenantId: string;
  actorId: string;
  operationId: string;
  nowMs: number;
  /** The setting revision the re-evaluation is requested at (the worker retries a stale one). */
  revision: number;
}

/**
 * Asks for a re-evaluation of every end-user credential of the tenant (after a restore): one
 * `policy.reevaluate` event at the current setting revision, with its audit row, in one unit.
 * The event's dedupe key carries the operation id, so a request is never swallowed by the event
 * the last setting save wrote at the same revision.
 */
export async function requestEndUserReevaluation(
  adapter: DatabaseAdapter,
  input: RequestEndUserReevaluationInput
): Promise<void> {
  const { tenantId, operationId, nowMs, revision } = input;
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 1 ||
    !isValidEndUserEventId(operationId)
  ) {
    throw new Error('end_user_reevaluation_input_invalid');
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  await runUnit(
    adapter,
    [
      auditInsert({
        operationId,
        tenantId,
        eventType: END_USER_REEVALUATE_REQUESTED_AUDIT_EVENT,
        actorId: input.actorId,
        resourceType: 'credential_issuance_setting',
        resourceId: 'end_user_haip',
        payload: { setting_kind: 'end_user_haip', revision },
        nowMs,
        // The same revision condition as the event: a lost race writes neither.
        guardSql: `EXISTS (SELECT 1 FROM credential_issuance_settings s
                            WHERE s.tenant_id = ? AND s.setting_kind = 'end_user_haip'
                              AND s.revision = ?)`,
        guardParams: [tenantId, revision],
      }),
      {
        sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, event_version, subject_type,
                subject_id, operation_id, dedupe_key, sequence_number, status, attempt_count,
                next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ${text()}, ${text()}, 'credential_revocation', 'credential.revocation',
                     'policy.reevaluate', 1, 'credential_issuance_setting', 'end_user_haip',
                     ${text()}, ${text()}, ${int()}, 'pending', 0, ${int()}, ${text()}, ${int()},
                     ${int()}
               WHERE EXISTS (SELECT 1 FROM core_audit_events a
                              WHERE a.id = ? AND a.tenant_id = ? AND a.event_type = ?)
                 AND EXISTS (SELECT 1 FROM credential_issuance_settings s
                              WHERE s.tenant_id = ? AND s.setting_kind = 'end_user_haip'
                                AND s.revision = ?)
              ON CONFLICT DO NOTHING`,
        params: [
          `${operationId}:outbox`,
          tenantId,
          operationId,
          `end_user_haip:rev:${revision}:reevaluate:${operationId}`,
          revision,
          nowSeconds,
          JSON.stringify({ tenant_id: tenantId, setting_kind: 'end_user_haip', revision }),
          nowSeconds,
          nowSeconds,
          operationId,
          tenantId,
          END_USER_REEVALUATE_REQUESTED_AUDIT_EVENT,
          tenantId,
          revision,
        ],
      },
    ],
    'end_user_reevaluation_request_failed'
  );
}
