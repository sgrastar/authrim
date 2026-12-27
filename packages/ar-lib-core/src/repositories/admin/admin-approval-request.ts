/**
 * Approval / Elevation Repository
 *
 * Stores approval requests, per-approver decisions, and short-lived elevation
 * grant metadata in DB_ADMIN.
 */

import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { sqlPlaceholders } from '../../db/bound-parameters';
import { requireTenantId } from '../tenant';
import { BaseRepository, type BaseEntity, generateId, getCurrentTimestamp } from '../base';
import type {
  ApprovalDecisionStatus,
  ApprovalRequest,
  ApprovalRequestApproval,
  ApprovalRequestApprovalCreateInput,
  ApprovalRequestApprovalUpdateInput,
  ApprovalRequestCreateInput,
  ApprovalRequestStatus,
  ElevationGrant,
  ElevationGrantCreateInput,
  ElevationGrantStatus,
  StructuredReference,
} from '../../types/approval';
import {
  generatePublicApprovalRequestId,
  generatePublicElevationGrantId,
} from '../../services/approval-governance';
import { dbInteger } from '../../utils/db-row-values';

interface ApprovalRequestEntity extends BaseEntity {
  public_request_id: string;
  tenant_id: string;
  investigation_id: string;
  requester_subject_type: string;
  requester_subject_id: string;
  target_subject_type: string;
  target_subject_id: string;
  request_surface: string;
  requested_action: string;
  redaction_level: string;
  status: string;
  scope_canonical: string;
  scope_json: string;
  reason_code: string;
  reason_note: string | null;
  reference_system: string | null;
  reference_value: string | null;
  reference_url: string | null;
  ticket_reference_system: string | null;
  ticket_reference_value: string | null;
  ticket_reference_url: string | null;
  reuse_scope: string;
  policy_preset: string;
  partial_access_allowed: number;
  requested_at: number;
  expires_at: number;
  decided_at: number | null;
  detail_object_catalog_id: string | null;
  approvals_json?: string;
}

interface ApprovalRequestApprovalEntity extends BaseEntity {
  approval_request_id: string;
  step_key: string;
  side: string;
  subject_type: string;
  subject_id: string | null;
  relation_type: string | null;
  relation_source: string | null;
  status: string;
  method: string | null;
  transport_channel: string | null;
  reason_code: string | null;
  reason_note: string | null;
  last_notification_action: string | null;
  last_notified_at: number | null;
  notification_count: number;
  requested_at: number;
  decided_at: number | null;
  expires_at: number;
  /** On a step a cancellation ended: who cancelled the request and why. Not part of the API. */
  cancelled_by?: ApprovalRequestCancellation;
  /** When an admin step-up approval was spent; other surfaces never set it. */
  used_at?: number | null;
}

/** Who cancelled a request and why, kept in the write that cancels it. */
export interface ApprovalRequestCancellation {
  subject_type: string | null;
  subject_id: string | null;
  reason_code: string | null;
  reason_note: string | null;
}

interface ElevationGrantEntity extends BaseEntity {
  public_grant_id: string;
  approval_request_id: string;
  tenant_id: string;
  status: string;
  target_audience: string;
  resource_class: string;
  redaction_level: string;
  scope_canonical: string;
  scope_json: string;
  authorization_details_json: string | null;
  requester_subject_type: string;
  requester_subject_id: string;
  actor_subject_type: string;
  actor_subject_id: string;
  issued_at: number;
  expires_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
}

function parseReference(
  system: string | null,
  value: string | null,
  url: string | null
): StructuredReference | null {
  if (!system || !value) {
    return null;
  }

  return {
    system,
    id: value,
    ...(url ? { url } : {}),
  };
}

/** A new approval step as `approvals_json` holds it. */
function approvalStepEntity(
  input: ApprovalRequestApprovalCreateInput,
  now: number
): ApprovalRequestApprovalEntity {
  return {
    id: generateId(),
    approval_request_id: input.approval_request_id,
    step_key: input.step_key,
    side: input.side,
    subject_type: input.subject_type,
    subject_id: input.subject_id ?? null,
    relation_type: input.relation_type ?? null,
    relation_source: input.relation_source ?? null,
    status: input.status ?? 'pending',
    method: input.method ?? null,
    transport_channel: input.transport_channel ?? null,
    reason_code: input.reason_code ?? null,
    reason_note: input.reason_note ?? null,
    last_notification_action: input.last_notification_action ?? null,
    last_notified_at: input.last_notified_at ?? null,
    notification_count: input.notification_count ?? 0,
    requested_at: input.requested_at ?? now,
    decided_at: input.decided_at ?? null,
    expires_at: input.expires_at,
    created_at: now,
    updated_at: now,
  };
}

function parseApprovalsJson(raw: unknown): ApprovalRequestApprovalEntity[] {
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ApprovalRequestApprovalEntity[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? (raw as ApprovalRequestApprovalEntity[]) : [];
}

function deriveApprovalRequestStatus(
  steps: readonly ApprovalRequestApprovalEntity[]
): ApprovalRequestStatus {
  if (steps.some((step) => step.status === 'denied')) return 'denied';
  if (steps.some((step) => step.status === 'cancelled')) return 'cancelled';
  if (steps.some((step) => step.status === 'expired')) return 'expired';
  if (steps.length > 0 && steps.every((step) => step.status === 'approved')) return 'approved';
  if (steps.some((step) => step.status === 'approved')) return 'partially_approved';
  return 'pending';
}

/**
 * Whether two approval subjects are the same one. A machine credential is recorded as an
 * `admin_user` or a `service_principal` depending on the route, with the same principal id, so
 * the two admin-side types are compared by id alone.
 */
export function isSameApprovalSubject(
  leftType: string | null | undefined,
  leftId: string | null | undefined,
  rightType: string | null | undefined,
  rightId: string | null | undefined
): boolean {
  if (!leftId || !rightId || leftId !== rightId) {
    return false;
  }
  const adminSide = (type: string | null | undefined) =>
    type === 'admin_user' || type === 'service_principal';
  return leftType === rightType || (adminSide(leftType) && adminSide(rightType));
}

/** A request in one of these states can still be cancelled; the others have already ended. */
const CANCELLABLE_REQUEST_STATUSES: readonly string[] = [
  'pending',
  'partially_approved',
  'approved',
];

/**
 * An admin step-up request as stored: `approvals_json` and `scope_json` are the raw text, which
 * the compare-and-set writes below need and `readAdminStepUpApproval` reads.
 */
export interface StepUpRequestRow {
  id: string;
  public_request_id: string;
  tenant_id: string;
  requester_subject_type: string;
  requester_subject_id: string;
  target_subject_type: string;
  target_subject_id: string;
  request_surface: string;
  requested_action: string;
  status: string;
  scope_json: string;
  reason_note: string | null;
  reference_system: string | null;
  reference_value: string | null;
  policy_preset: string;
  requested_at: number;
  expires_at: number;
  decided_at: number | null;
  approvals_json: string;
}

export interface DecideSingleStepRequestInput {
  id: string;
  /** The `approvals_json` the decision was made on. */
  expectedApprovalsJson: string;
  nextApprovalsJson: string;
  status: 'approved' | 'denied';
  now: number;
}

export interface MarkStepUsedInput {
  id: string;
  /** The `approvals_json` the use was judged on. */
  expectedApprovalsJson: string;
  nextApprovalsJson: string;
  /** Only an approval given after this moment may still be used (now minus the use window). */
  decidedAfter: number;
  now: number;
}

export interface CancelSingleStepRequestInput {
  id: string;
  /** The `approvals_json` and status the cancellation was judged on. */
  expectedApprovalsJson: string;
  expectedStatus: 'pending' | 'approved';
  nextApprovalsJson: string;
  now: number;
}

/** The columns of a new request, in the order `prepareApprovalRequest` binds them. */
const APPROVAL_REQUEST_INSERT_COLUMNS = [
  'id',
  'public_request_id',
  'tenant_id',
  'investigation_id',
  'requester_subject_type',
  'requester_subject_id',
  'target_subject_type',
  'target_subject_id',
  'request_surface',
  'requested_action',
  'redaction_level',
  'status',
  'scope_canonical',
  'scope_json',
  'reason_code',
  'reason_note',
  'reference_system',
  'reference_value',
  'reference_url',
  'ticket_reference_system',
  'ticket_reference_value',
  'ticket_reference_url',
  'reuse_scope',
  'policy_preset',
  'partial_access_allowed',
  'requested_at',
  'expires_at',
  'decided_at',
  'detail_object_catalog_id',
  'approvals_json',
  'created_at',
  'updated_at',
] as const;

const APPROVAL_REQUEST_INTEGER_COLUMNS: ReadonlySet<string> = new Set([
  'partial_access_allowed',
  'requested_at',
  'expires_at',
  'decided_at',
  'created_at',
  'updated_at',
]);

/** An operator's step-up requests in a tenant that wait for a decision (operator, tenant, now). */
const OPEN_STEP_UP_REQUESTS_SQL = `FROM approval_requests
        WHERE requester_subject_type = 'admin_user' AND requester_subject_id = ?
          AND tenant_id = ? AND request_surface = 'admin_step_up'
          AND status = 'pending' AND expires_at > ?`;

const STEP_UP_REQUEST_COLUMNS = `id, public_request_id, tenant_id, requester_subject_type,
       requester_subject_id, target_subject_type, target_subject_id, request_surface,
       requested_action, status, scope_json, reason_note, reference_system, reference_value,
       policy_preset, requested_at, expires_at, decided_at, approvals_json`;

function toStepUpRequestRow(row: StepUpRequestRow): StepUpRequestRow {
  return {
    ...row,
    requested_at: dbInteger(row.requested_at),
    expires_at: dbInteger(row.expires_at),
    decided_at: dbInteger(row.decided_at),
  };
}

/**
 * Decides a pending single-step request: one write, made only if the step is as it was read, the
 * request is still pending and has not expired. Of two deciders at once, one changes a row.
 */
export function decideSingleStepRequestStatement(
  input: DecideSingleStepRequestInput
): PreparedStatement {
  return {
    sql: `UPDATE approval_requests
             SET approvals_json = ?, status = ?, decided_at = ?, updated_at = ?
           WHERE id = ? AND approvals_json = ? AND status = 'pending' AND expires_at > ?`,
    params: [
      input.nextApprovalsJson,
      input.status,
      input.now,
      input.now,
      input.id,
      input.expectedApprovalsJson,
      input.now,
    ],
  };
}

/**
 * Spends an approved single-step request: one write, made only if the step is as it was read, the
 * request is still approved and the approval is within its use window. The request's own deadline
 * is for deciding it: one approved just before it still has the whole window.
 */
export function markStepUsedStatement(input: MarkStepUsedInput): PreparedStatement {
  return {
    sql: `UPDATE approval_requests
             SET approvals_json = ?, updated_at = ?
           WHERE id = ? AND approvals_json = ? AND status = 'approved' AND decided_at > ?`,
    params: [
      input.nextApprovalsJson,
      input.now,
      input.id,
      input.expectedApprovalsJson,
      input.decidedAfter,
    ],
  };
}

/**
 * Cancels a pending or approved single-step request: one write, made only if the step and the
 * status are as they were read. Unlike `cancelApprovalRequest` it does not read again and retry,
 * so a request decided or used in between keeps that outcome.
 */
export function cancelSingleStepRequestStatement(
  input: CancelSingleStepRequestInput
): PreparedStatement {
  return {
    sql: `UPDATE approval_requests
             SET approvals_json = ?, status = 'cancelled', decided_at = ?, updated_at = ?
           WHERE id = ? AND approvals_json = ? AND status = ?`,
    params: [
      input.nextApprovalsJson,
      input.now,
      input.now,
      input.id,
      input.expectedApprovalsJson,
      input.expectedStatus,
    ],
  };
}

export class ApprovalRequestRepository extends BaseRepository<ApprovalRequestEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'approval_requests',
      primaryKey: 'id',
      softDelete: false,
      allowedFields: [
        'public_request_id',
        'tenant_id',
        'investigation_id',
        'requester_subject_type',
        'requester_subject_id',
        'target_subject_type',
        'target_subject_id',
        'request_surface',
        'requested_action',
        'redaction_level',
        'status',
        'scope_canonical',
        'reason_code',
        'requested_at',
        'expires_at',
        'decided_at',
        'approvals_json',
      ],
    });
  }

  async createApprovalRequest(input: ApprovalRequestCreateInput): Promise<ApprovalRequest> {
    const { request, statement } = this.prepareApprovalRequest(input);
    await this.adapter.execute(statement.sql, statement.params);
    return request;
  }

  /**
   * The request as `createApprovalRequest` stores it and the statement that inserts it, not run:
   * for a caller that writes it together with other rows. With `steps` the request carries its
   * approval steps from the start, so it never exists without them.
   */
  prepareApprovalRequest(
    input: ApprovalRequestCreateInput,
    steps: ReadonlyArray<Omit<ApprovalRequestApprovalCreateInput, 'approval_request_id'>> = []
  ): { request: ApprovalRequest; statement: PreparedStatement } {
    const id = generateId();
    const now = getCurrentTimestamp();
    const requestedAt = input.requested_at ?? now;

    const entity: ApprovalRequestEntity = {
      id,
      public_request_id: input.public_request_id ?? generatePublicApprovalRequestId(),
      tenant_id: requireTenantId(input.tenant_id, 'Repository create'),
      investigation_id: input.investigation_id,
      requester_subject_type: input.requester_subject_type,
      requester_subject_id: input.requester_subject_id,
      target_subject_type: input.target_subject_type,
      target_subject_id: input.target_subject_id,
      request_surface: input.request_surface,
      requested_action: input.requested_action,
      redaction_level: input.redaction_level ?? 'masked',
      status: input.status ?? 'pending',
      scope_canonical: input.scope_canonical,
      scope_json: JSON.stringify(input.scope_json),
      reason_code: input.reason_code,
      reason_note: input.reason_note ?? null,
      reference_system: input.reference?.system ?? null,
      reference_value: input.reference?.id ?? null,
      reference_url: input.reference?.url ?? null,
      ticket_reference_system: input.ticket_reference?.system ?? null,
      ticket_reference_value: input.ticket_reference?.id ?? null,
      ticket_reference_url: input.ticket_reference?.url ?? null,
      reuse_scope: input.reuse_scope ?? 'request',
      policy_preset: input.policy_preset,
      partial_access_allowed: input.partial_access_allowed ? 1 : 0,
      requested_at: requestedAt,
      expires_at: input.expires_at,
      decided_at: input.decided_at ?? null,
      detail_object_catalog_id: input.detail_object_catalog_id ?? null,
      approvals_json: JSON.stringify(
        steps.map((step) => approvalStepEntity({ ...step, approval_request_id: id }, now))
      ),
      created_at: now,
      updated_at: now,
    };

    const statement: PreparedStatement = {
      sql: `INSERT INTO approval_requests (${APPROVAL_REQUEST_INSERT_COLUMNS.join(', ')})
            VALUES (${sqlPlaceholders(APPROVAL_REQUEST_INSERT_COLUMNS.length)})`,
      params: [
        entity.id,
        entity.public_request_id,
        entity.tenant_id,
        entity.investigation_id,
        entity.requester_subject_type,
        entity.requester_subject_id,
        entity.target_subject_type,
        entity.target_subject_id,
        entity.request_surface,
        entity.requested_action,
        entity.redaction_level,
        entity.status,
        entity.scope_canonical,
        entity.scope_json,
        entity.reason_code,
        entity.reason_note,
        entity.reference_system,
        entity.reference_value,
        entity.reference_url,
        entity.ticket_reference_system,
        entity.ticket_reference_value,
        entity.ticket_reference_url,
        entity.reuse_scope,
        entity.policy_preset,
        entity.partial_access_allowed,
        entity.requested_at,
        entity.expires_at,
        entity.decided_at,
        entity.detail_object_catalog_id,
        entity.approvals_json ?? '[]',
        entity.created_at,
        entity.updated_at,
      ],
    };

    return { request: this.entityToApprovalRequest(entity), statement };
  }

  /**
   * `prepareApprovalRequest` for a step-up request, inserted only while the operator has fewer
   * than `maxOpen` open requests in the tenant and none for the same operation (the request's
   * reference value). Nothing is inserted otherwise: `rowsAffected` is 0.
   *
   * One statement, so where writes run one at a time (D1, SQLite) both hold strictly. On
   * PostgreSQL (READ COMMITTED) two concurrent transactions could each miss the other's row; they
   * hold there only when the caller's transactions take turns, as `runAuditedAdminMutation`'s do
   * by the administration row lock they take first.
   */
  prepareStepUpApprovalRequest(
    input: ApprovalRequestCreateInput,
    steps: ReadonlyArray<Omit<ApprovalRequestApprovalCreateInput, 'approval_request_id'>>,
    limits: { maxOpen: number; now: number }
  ): { request: ApprovalRequest; statement: PreparedStatement } {
    const { request, statement } = this.prepareApprovalRequest(input, steps);
    // The integers are cast: PostgreSQL reads a bare parameter in a SELECT list as text.
    const values = APPROVAL_REQUEST_INSERT_COLUMNS.map((column) =>
      APPROVAL_REQUEST_INTEGER_COLUMNS.has(column) ? 'CAST(? AS BIGINT)' : '?'
    ).join(', ');
    const open = [request.requester_subject_id, request.tenant_id, limits.now];
    return {
      request,
      statement: {
        sql: `INSERT INTO approval_requests (${APPROVAL_REQUEST_INSERT_COLUMNS.join(', ')})
              SELECT ${values}
               WHERE (SELECT COUNT(*) ${OPEN_STEP_UP_REQUESTS_SQL}) < ?
                 AND NOT EXISTS (SELECT 1 ${OPEN_STEP_UP_REQUESTS_SQL} AND reference_value = ?)`,
        params: [
          ...(statement.params ?? []),
          ...open,
          limits.maxOpen,
          ...open,
          request.reference?.id ?? null,
        ],
      },
    };
  }

  async getApprovalRequestById(id: string): Promise<ApprovalRequest | null> {
    const row = await this.findById(id);
    return row ? this.entityToApprovalRequest(row) : null;
  }

  /**
   * A request belongs to one tenant, and its public ID is not a secret (it appears in
   * notifications, receipts and audit entries), so it is only ever looked up within a tenant.
   */
  async getApprovalRequestByPublicId(
    publicRequestId: string,
    tenantId: string
  ): Promise<ApprovalRequest | null> {
    const row = await this.adapter.queryOne<ApprovalRequestEntity>(
      'SELECT * FROM approval_requests WHERE public_request_id = ? AND tenant_id = ?',
      [publicRequestId, requireTenantId(tenantId, 'Approval request lookup')]
    );
    return row ? this.entityToApprovalRequest(row) : null;
  }

  async updateApprovalRequestStatus(
    id: string,
    status: ApprovalRequestStatus,
    options?: { decidedAt?: number | null }
  ): Promise<ApprovalRequest | null> {
    const now = getCurrentTimestamp();
    const decidedAt =
      options?.decidedAt ?? (status === 'approved' || status === 'denied' ? now : null);

    await this.adapter.execute(
      `UPDATE approval_requests
       SET status = ?, decided_at = ?, updated_at = ?
       WHERE id = ?`,
      [status, decidedAt, now, id]
    );

    return this.getApprovalRequestById(id);
  }

  /**
   * Works the request's status out from its inline `approvals_json` steps with optimistic CAS on
   * `approvals_json` (same precedence as `syncApprovalRequestStatus`: denied, cancelled, expired,
   * all approved, some approved, pending). Two steps decided together each end with a recompute,
   * and CAS ensures a stale reading never overwrites a newer step decision.
   */
  async recomputeApprovalRequestStatus(id: string): Promise<ApprovalRequest | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.adapter.queryOne<{ approvals_json?: string | null }>(
        'SELECT id, approvals_json FROM approval_requests WHERE id = ?',
        [id]
      );
      if (!current) {
        return null;
      }
      const rawApprovals =
        typeof current.approvals_json === 'string' ? current.approvals_json : '[]';
      const steps = parseApprovalsJson(rawApprovals);
      const derived = deriveApprovalRequestStatus(steps);
      const now = getCurrentTimestamp();
      const decidedAt = derived === 'approved' || derived === 'denied' ? now : null;
      const result =
        current.approvals_json === undefined
          ? await this.adapter.execute(
              `UPDATE approval_requests
                  SET status = ?, decided_at = ?, updated_at = ?
                WHERE id = ?`,
              [derived, decidedAt, now, id]
            )
          : await this.adapter.execute(
              `UPDATE approval_requests
                  SET status = ?, decided_at = ?, updated_at = ?
                WHERE id = ? AND approvals_json = ?`,
              [derived, decidedAt, now, id, rawApprovals]
            );
      if (result.rowsAffected > 0) {
        break;
      }
    }
    return this.getApprovalRequestById(id);
  }

  /**
   * Cancels a request that has not ended: its pending and approved steps and its own status
   * change in one write, made only if neither the steps nor the status changed since they were
   * read. A request already denied, expired or cancelled keeps its outcome (`null`). Who
   * cancelled it is written onto the steps in the same write, so the record made afterwards can
   * be made again from it.
   */
  async cancelApprovalRequest(
    id: string,
    cancelledAt: number,
    cancelledBy: ApprovalRequestCancellation
  ): Promise<ApprovalRequest | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.adapter.queryOne<{
        status: string;
        approvals_json?: string | null;
      }>('SELECT id, status, approvals_json FROM approval_requests WHERE id = ?', [id]);
      if (!current || !CANCELLABLE_REQUEST_STATUSES.includes(String(current.status))) {
        return null;
      }
      const rawApprovals =
        typeof current.approvals_json === 'string' ? current.approvals_json : '[]';
      const now = getCurrentTimestamp();
      const nextJson = JSON.stringify(
        parseApprovalsJson(rawApprovals).map((step) =>
          step.status === 'pending' || step.status === 'approved'
            ? {
                ...step,
                status: 'cancelled',
                decided_at: cancelledAt,
                updated_at: now,
                cancelled_by: cancelledBy,
              }
            : step
        )
      );
      const result = await this.adapter.execute(
        `UPDATE approval_requests
            SET approvals_json = ?, status = 'cancelled', decided_at = ?, updated_at = ?
          WHERE id = ?
            AND approvals_json = ?
            AND status = ?`,
        [nextJson, cancelledAt, now, id, rawApprovals, current.status]
      );
      if (result.rowsAffected > 0) {
        return this.getApprovalRequestById(id);
      }
    }
    return null;
  }

  /** An operator's step-up requests for one exact operation in a tenant, newest first. */
  async findStepUpRequests(input: {
    operatorId: string;
    tenantId: string;
    operationHash: string;
    limit: number;
  }): Promise<StepUpRequestRow[]> {
    const rows = await this.adapter.query<StepUpRequestRow>(
      `SELECT ${STEP_UP_REQUEST_COLUMNS}
         FROM approval_requests
        WHERE requester_subject_type = 'admin_user' AND requester_subject_id = ?
          AND tenant_id = ? AND request_surface = 'admin_step_up' AND reference_value = ?
        ORDER BY requested_at DESC, id DESC
        LIMIT ?`,
      [
        input.operatorId,
        requireTenantId(input.tenantId, 'Step-up request lookup'),
        input.operationHash,
        Math.max(1, Math.min(input.limit, 100)),
      ]
    );
    return rows.map(toStepUpRequestRow);
  }

  /** One step-up request of a tenant by its public ID, with what a compare-and-set needs. */
  async getStepUpRequestByPublicId(
    publicRequestId: string,
    tenantId: string
  ): Promise<StepUpRequestRow | null> {
    const row = await this.adapter.queryOne<StepUpRequestRow>(
      `SELECT ${STEP_UP_REQUEST_COLUMNS}
         FROM approval_requests
        WHERE public_request_id = ? AND tenant_id = ? AND request_surface = 'admin_step_up'`,
      [publicRequestId, requireTenantId(tenantId, 'Step-up request lookup')]
    );
    return row ? toStepUpRequestRow(row) : null;
  }

  /** Several of a tenant's step-up requests by their public IDs; unknown ones are left out. */
  async getStepUpRequestsByPublicIds(
    publicRequestIds: readonly string[],
    tenantId: string
  ): Promise<StepUpRequestRow[]> {
    const tenant = requireTenantId(tenantId, 'Step-up request lookup');
    const rows: StepUpRequestRow[] = [];
    // D1 takes at most 100 bound values in a statement.
    for (let start = 0; start < publicRequestIds.length; start += 90) {
      const ids = publicRequestIds.slice(start, start + 90);
      const found = await this.adapter.query<StepUpRequestRow>(
        `SELECT ${STEP_UP_REQUEST_COLUMNS}
           FROM approval_requests
          WHERE tenant_id = ? AND request_surface = 'admin_step_up'
            AND public_request_id IN (${ids.map(() => '?').join(', ')})`,
        [tenant, ...ids]
      );
      rows.push(...found.map(toStepUpRequestRow));
    }
    return rows;
  }

  /**
   * An operator's own step-up request by its public ID, in whichever tenant it acts on (an
   * operation can target another tenant than the one the operator is signed in to).
   */
  async getOwnStepUpRequest(
    publicRequestId: string,
    operatorId: string
  ): Promise<StepUpRequestRow | null> {
    const row = await this.adapter.queryOne<StepUpRequestRow>(
      `SELECT ${STEP_UP_REQUEST_COLUMNS}
         FROM approval_requests
        WHERE public_request_id = ? AND request_surface = 'admin_step_up'
          AND requester_subject_type = 'admin_user' AND requester_subject_id = ?`,
      [publicRequestId, operatorId]
    );
    return row ? toStepUpRequestRow(row) : null;
  }

  /** How many step-up requests of an operator still wait for a decision in a tenant. */
  async countOpenStepUpRequests(input: {
    operatorId: string;
    tenantId: string;
    now: number;
  }): Promise<number> {
    const row = await this.adapter.queryOne<{ total: number | string }>(
      `SELECT COUNT(*) AS total
         ${OPEN_STEP_UP_REQUESTS_SQL}`,
      [input.operatorId, requireTenantId(input.tenantId, 'Step-up request count'), input.now]
    );
    return Number(row?.total ?? 0);
  }

  /** Runs `decideSingleStepRequestStatement`; false when another write came first or it expired. */
  async decideSingleStepRequest(input: DecideSingleStepRequestInput): Promise<boolean> {
    const statement = decideSingleStepRequestStatement(input);
    const result = await this.adapter.execute(statement.sql, statement.params);
    return result.rowsAffected === 1;
  }

  /** Runs `markStepUsedStatement`; false when it was used already or is no longer usable. */
  async markStepUsed(input: MarkStepUsedInput): Promise<boolean> {
    const statement = markStepUsedStatement(input);
    const result = await this.adapter.execute(statement.sql, statement.params);
    return result.rowsAffected === 1;
  }

  /** Who cancelled the request, as its cancellation wrote it; `null` if that was not kept. */
  async getApprovalRequestCancellation(id: string): Promise<ApprovalRequestCancellation | null> {
    const row = await this.adapter.queryOne<{ approvals_json?: string | null }>(
      'SELECT approvals_json FROM approval_requests WHERE id = ?',
      [id]
    );
    return (
      parseApprovalsJson(row?.approvals_json).find((step) => step.cancelled_by)?.cancelled_by ??
      null
    );
  }

  async updateApprovalRequestDetailObjectCatalogId(
    id: string,
    detailObjectCatalogId: string | null
  ): Promise<ApprovalRequest | null> {
    const now = getCurrentTimestamp();
    await this.adapter.execute(
      `UPDATE approval_requests
       SET detail_object_catalog_id = ?, updated_at = ?
       WHERE id = ?`,
      [detailObjectCatalogId, now, id]
    );

    return this.getApprovalRequestById(id);
  }

  async listApprovalRequestsByInvestigation(investigationId: string): Promise<ApprovalRequest[]> {
    const rows = await this.adapter.query<ApprovalRequestEntity>(
      `SELECT * FROM approval_requests
       WHERE investigation_id = ?
       ORDER BY created_at DESC`,
      [investigationId]
    );
    return rows.map((row) => this.entityToApprovalRequest(row));
  }

  async listApprovalRequests(filters?: {
    tenantId?: string;
    status?: ApprovalRequestStatus;
    investigationId?: string;
    requestSurface?: string;
    limit?: number;
  }): Promise<ApprovalRequest[]> {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filters?.tenantId) {
      where.push('tenant_id = ?');
      params.push(filters.tenantId);
    }
    if (filters?.status) {
      where.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.investigationId) {
      where.push('investigation_id = ?');
      params.push(filters.investigationId);
    }
    if (filters?.requestSurface) {
      where.push('request_surface = ?');
      params.push(filters.requestSurface);
    }

    const sql = `
      SELECT * FROM approval_requests
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC
      LIMIT ${Math.max(1, Math.min(filters?.limit ?? 50, 200))}
    `;

    const rows = await this.adapter.query<ApprovalRequestEntity>(sql, params);
    return rows.map((row) => this.entityToApprovalRequest(row));
  }

  private entityToApprovalRequest(entity: ApprovalRequestEntity): ApprovalRequest {
    // PostgreSQL drivers return BIGINT as text.
    return {
      id: entity.id,
      public_request_id: entity.public_request_id,
      tenant_id: entity.tenant_id,
      investigation_id: entity.investigation_id,
      requester_subject_type:
        entity.requester_subject_type as ApprovalRequest['requester_subject_type'],
      requester_subject_id: entity.requester_subject_id,
      target_subject_type: entity.target_subject_type as ApprovalRequest['target_subject_type'],
      target_subject_id: entity.target_subject_id,
      request_surface: entity.request_surface,
      requested_action: entity.requested_action,
      redaction_level: entity.redaction_level as ApprovalRequest['redaction_level'],
      status: entity.status as ApprovalRequest['status'],
      scope_canonical: entity.scope_canonical,
      scope_json: JSON.parse(entity.scope_json) as ApprovalRequest['scope_json'],
      reason_code: entity.reason_code,
      reason_note: entity.reason_note,
      reference: parseReference(
        entity.reference_system,
        entity.reference_value,
        entity.reference_url
      ),
      ticket_reference: parseReference(
        entity.ticket_reference_system,
        entity.ticket_reference_value,
        entity.ticket_reference_url
      ),
      reuse_scope: entity.reuse_scope as ApprovalRequest['reuse_scope'],
      policy_preset: entity.policy_preset,
      partial_access_allowed: Number(entity.partial_access_allowed) === 1,
      requested_at: dbInteger(entity.requested_at),
      expires_at: dbInteger(entity.expires_at),
      decided_at: dbInteger(entity.decided_at),
      detail_object_catalog_id: entity.detail_object_catalog_id,
      created_at: dbInteger(entity.created_at),
      updated_at: dbInteger(entity.updated_at),
    };
  }
}

export class ApprovalRequestApprovalRepository extends BaseRepository<ApprovalRequestApprovalEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'approval_requests',
      primaryKey: 'id',
      softDelete: false,
      allowedFields: [
        'approval_request_id',
        'step_key',
        'side',
        'subject_type',
        'subject_id',
        'relation_type',
        'status',
        'requested_at',
        'expires_at',
        'decided_at',
      ],
    });
  }

  async createApproval(
    input: ApprovalRequestApprovalCreateInput
  ): Promise<ApprovalRequestApproval> {
    const now = getCurrentTimestamp();
    const entity = approvalStepEntity(input, now);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const requestRow = await this.adapter.queryOne<{
        id: string;
        approvals_json?: string | null;
      }>('SELECT id, approvals_json FROM approval_requests WHERE id = ?', [
        entity.approval_request_id,
      ]);
      if (!requestRow) {
        throw new Error('FOREIGN KEY constraint failed: approval_requests.id');
      }
      const rawApprovals =
        typeof requestRow.approvals_json === 'string' ? requestRow.approvals_json : '[]';
      const steps = parseApprovalsJson(rawApprovals);
      if (steps.some((step) => step.step_key === entity.step_key)) {
        throw new Error('UNIQUE constraint failed: approval_requests.approvals_json.step_key');
      }
      const nextJson = JSON.stringify([...steps, entity]);
      const result =
        requestRow.approvals_json === undefined
          ? await this.adapter.execute(
              'UPDATE approval_requests SET approvals_json = ?, updated_at = ? WHERE id = ?',
              [nextJson, now, entity.approval_request_id]
            )
          : await this.adapter.execute(
              'UPDATE approval_requests SET approvals_json = ?, updated_at = ? WHERE id = ? AND approvals_json = ?',
              [nextJson, now, entity.approval_request_id, rawApprovals]
            );
      if (result.rowsAffected > 0) {
        return this.entityToApproval(entity);
      }
    }

    throw new Error('approval_request_approval_create_conflict');
  }

  async listApprovalsForRequest(approvalRequestId: string): Promise<ApprovalRequestApproval[]> {
    const row = await this.adapter.queryOne<{ approvals_json?: string | null }>(
      'SELECT approvals_json FROM approval_requests WHERE id = ?',
      [approvalRequestId]
    );
    const steps = parseApprovalsJson(row?.approvals_json);
    return [...steps]
      .sort((a, b) => Number(a.created_at) - Number(b.created_at))
      .map((step) => this.entityToApproval(step));
  }

  async getApprovalById(id: string): Promise<ApprovalRequestApproval | null> {
    const found = await this.findRequestContainingStep(id);
    return found ? this.entityToApproval(found.step) : null;
  }

  async updateApproval(
    id: string,
    input: ApprovalRequestApprovalUpdateInput,
    options?: {
      expectedStatus?: ApprovalDecisionStatus;
      /**
       * Decide only if, at this moment and as the write lands, the step has not expired and its
       * request is still open (pending or partially approved) and not past its deadline. A
       * request denied or cancelled through another step in the meantime takes no more decisions.
       */
      openAt?: number;
      /**
       * Decide only if this subject has approved no other step of the request, as the write
       * lands: of two steps the same person approves together, one is refused.
       */
      notAlreadyApprovedBy?: { subjectType: string | null; subjectId: string };
    }
  ): Promise<ApprovalRequestApproval | null> {
    const hasFieldUpdate =
      input.status !== undefined ||
      input.subject_id !== undefined ||
      input.method !== undefined ||
      input.transport_channel !== undefined ||
      input.reason_code !== undefined ||
      input.reason_note !== undefined ||
      input.last_notification_action !== undefined ||
      input.last_notified_at !== undefined ||
      input.notification_count !== undefined ||
      input.decided_at !== undefined ||
      input.expires_at !== undefined;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const found = await this.findRequestContainingStep(id);
      if (!found) {
        return null;
      }

      if (!hasFieldUpdate) {
        return this.entityToApproval(found.step);
      }

      if (options?.expectedStatus !== undefined && found.step.status !== options.expectedStatus) {
        return null;
      }
      const approver = options?.notAlreadyApprovedBy;
      if (
        approver &&
        found.steps.some(
          (step, index) =>
            index !== found.stepIndex &&
            step.status === 'approved' &&
            isSameApprovalSubject(
              step.subject_type,
              step.subject_id,
              approver.subjectType,
              approver.subjectId
            )
        )
      ) {
        return null;
      }
      if (options?.openAt !== undefined) {
        if (Number(found.step.expires_at) <= options.openAt) {
          return null;
        }
        if (!['pending', 'partially_approved'].includes(String(found.request.status))) {
          return null;
        }
        if (Number(found.request.expires_at) <= options.openAt) {
          return null;
        }
      }

      const now = getCurrentTimestamp();
      const updatedStep: ApprovalRequestApprovalEntity = {
        ...found.step,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.subject_id !== undefined ? { subject_id: input.subject_id } : {}),
        ...(input.method !== undefined ? { method: input.method } : {}),
        ...(input.transport_channel !== undefined
          ? { transport_channel: input.transport_channel }
          : {}),
        ...(input.reason_code !== undefined ? { reason_code: input.reason_code } : {}),
        ...(input.reason_note !== undefined ? { reason_note: input.reason_note } : {}),
        ...(input.last_notification_action !== undefined
          ? { last_notification_action: input.last_notification_action }
          : {}),
        ...(input.last_notified_at !== undefined
          ? { last_notified_at: input.last_notified_at }
          : {}),
        ...(input.notification_count !== undefined
          ? { notification_count: input.notification_count }
          : {}),
        ...(input.decided_at !== undefined ? { decided_at: input.decided_at } : {}),
        ...(input.expires_at !== undefined ? { expires_at: input.expires_at } : {}),
        updated_at: now,
      };

      const nextSteps = found.steps.map((step, index) =>
        index === found.stepIndex ? updatedStep : step
      );
      const nextJson = JSON.stringify(nextSteps);

      let result: { rowsAffected: number };
      if (options?.openAt !== undefined && this.adapter.getType() !== 'mock') {
        result = await this.adapter.execute(
          `UPDATE approval_requests
              SET approvals_json = ?, updated_at = ?
            WHERE id = ?
              AND approvals_json = ?
              AND status IN ('pending', 'partially_approved')
              AND expires_at > ?`,
          [nextJson, now, found.request.id, found.rawApprovals, options.openAt]
        );
      } else if (found.request.approvals_json !== undefined) {
        result = await this.adapter.execute(
          `UPDATE approval_requests
              SET approvals_json = ?, updated_at = ?
            WHERE id = ? AND approvals_json = ?`,
          [nextJson, now, found.request.id, found.rawApprovals]
        );
      } else {
        result = await this.adapter.execute(
          'UPDATE approval_requests SET approvals_json = ?, updated_at = ? WHERE id = ?',
          [nextJson, now, found.request.id]
        );
      }

      if (result.rowsAffected > 0) {
        return this.entityToApproval(updatedStep);
      }
    }

    return null;
  }

  private async findRequestContainingStep(stepId: string): Promise<{
    request: {
      id: string;
      status: string;
      expires_at: number | string;
      approvals_json?: string | null;
    };
    rawApprovals: string;
    steps: ApprovalRequestApprovalEntity[];
    stepIndex: number;
    step: ApprovalRequestApprovalEntity;
  } | null> {
    const rows = await this.adapter.query<{
      id: string;
      status: string;
      expires_at: number | string;
      approvals_json?: string | null;
    }>(
      'SELECT id, status, expires_at, approvals_json FROM approval_requests WHERE approvals_json LIKE ?',
      [`%${stepId}%`]
    );
    for (const row of rows) {
      const rawApprovals = typeof row.approvals_json === 'string' ? row.approvals_json : '[]';
      const steps = parseApprovalsJson(rawApprovals);
      const stepIndex = steps.findIndex((step) => step.id === stepId);
      if (stepIndex >= 0) {
        return {
          request: row,
          rawApprovals,
          steps,
          stepIndex,
          step: steps[stepIndex],
        };
      }
    }
    return null;
  }

  private entityToApproval(entity: ApprovalRequestApprovalEntity): ApprovalRequestApproval {
    return {
      id: entity.id,
      approval_request_id: entity.approval_request_id,
      step_key: entity.step_key,
      side: entity.side as ApprovalRequestApproval['side'],
      subject_type: entity.subject_type as ApprovalRequestApproval['subject_type'],
      subject_id: entity.subject_id,
      relation_type: entity.relation_type,
      relation_source: entity.relation_source,
      status: entity.status as ApprovalDecisionStatus,
      method: entity.method as ApprovalRequestApproval['method'],
      transport_channel: entity.transport_channel,
      reason_code: entity.reason_code,
      reason_note: entity.reason_note,
      last_notification_action:
        entity.last_notification_action as ApprovalRequestApproval['last_notification_action'],
      last_notified_at: entity.last_notified_at,
      notification_count: entity.notification_count,
      requested_at: entity.requested_at,
      decided_at: entity.decided_at,
      expires_at: entity.expires_at,
      ...(entity.used_at === undefined ? {} : { used_at: entity.used_at }),
      created_at: entity.created_at,
      updated_at: entity.updated_at,
    };
  }
}

export class ElevationGrantRepository extends BaseRepository<ElevationGrantEntity> {
  constructor(adapter: DatabaseAdapter) {
    super(adapter, {
      tableName: 'elevation_grants',
      primaryKey: 'id',
      softDelete: false,
      allowedFields: [
        'public_grant_id',
        'approval_request_id',
        'tenant_id',
        'status',
        'target_audience',
        'resource_class',
        'redaction_level',
        'issued_at',
        'expires_at',
        'revoked_at',
      ],
    });
  }

  async createElevationGrant(input: ElevationGrantCreateInput): Promise<ElevationGrant>;
  async createElevationGrant(
    input: ElevationGrantCreateInput,
    options: { onlyIfNoActiveGrant: true }
  ): Promise<ElevationGrant | null>;
  async createElevationGrant(
    input: ElevationGrantCreateInput,
    options?: { onlyIfNoActiveGrant?: boolean }
  ): Promise<ElevationGrant | null> {
    const id = generateId();
    const now = getCurrentTimestamp();
    const issuedAt = input.issued_at ?? now;
    const entity: ElevationGrantEntity = {
      id,
      public_grant_id: input.public_grant_id ?? generatePublicElevationGrantId(),
      approval_request_id: input.approval_request_id,
      tenant_id: input.tenant_id,
      status: input.status ?? 'active',
      target_audience: input.target_audience,
      resource_class: input.resource_class,
      redaction_level: input.redaction_level,
      scope_canonical: input.scope_canonical,
      scope_json: JSON.stringify(input.scope_json),
      authorization_details_json: input.authorization_details_json
        ? JSON.stringify(input.authorization_details_json)
        : null,
      requester_subject_type: input.requester_subject_type,
      requester_subject_id: input.requester_subject_id,
      actor_subject_type: input.actor_subject_type,
      actor_subject_id: input.actor_subject_id,
      issued_at: issuedAt,
      expires_at: input.expires_at,
      revoked_at: input.revoked_at ?? null,
      revoke_reason: input.revoke_reason ?? null,
      created_at: now,
      updated_at: now,
    };

    // D1 has no interactive transaction, so the INSERT itself decides that there is no active
    // grant yet and that the request is still approved: two approvers finishing a request
    // together cannot both create one, and a request cancelled in the meantime gets none.
    const columns = `id, public_grant_id, approval_request_id, tenant_id, status,
        target_audience, resource_class, redaction_level,
        scope_canonical, scope_json, authorization_details_json,
        requester_subject_type, requester_subject_id,
        actor_subject_type, actor_subject_id,
        issued_at, expires_at, revoked_at, revoke_reason,
        created_at, updated_at`;
    const placeholders = '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?';
    const guard = options?.onlyIfNoActiveGrant
      ? ` WHERE NOT EXISTS (
          SELECT 1 FROM elevation_grants
           WHERE approval_request_id = ? AND status = 'active'
             AND revoked_at IS NULL AND expires_at > ?
        ) AND EXISTS (
          SELECT 1 FROM approval_requests
           WHERE id = ? AND tenant_id = ? AND status = 'approved' AND expires_at > ?
        )`
      : '';
    const result = await this.adapter.execute(
      options?.onlyIfNoActiveGrant
        ? `INSERT INTO elevation_grants (${columns}) SELECT ${placeholders}${guard}`
        : `INSERT INTO elevation_grants (${columns}) VALUES (${placeholders})`,
      [
        entity.id,
        entity.public_grant_id,
        entity.approval_request_id,
        entity.tenant_id,
        entity.status,
        entity.target_audience,
        entity.resource_class,
        entity.redaction_level,
        entity.scope_canonical,
        entity.scope_json,
        entity.authorization_details_json,
        entity.requester_subject_type,
        entity.requester_subject_id,
        entity.actor_subject_type,
        entity.actor_subject_id,
        entity.issued_at,
        entity.expires_at,
        entity.revoked_at,
        entity.revoke_reason,
        entity.created_at,
        entity.updated_at,
        ...(options?.onlyIfNoActiveGrant
          ? [entity.approval_request_id, now, entity.approval_request_id, entity.tenant_id, now]
          : []),
      ]
    );

    if (options?.onlyIfNoActiveGrant && result.rowsAffected === 0) {
      return null;
    }
    return this.entityToGrant(entity);
  }

  async getElevationGrantByPublicId(
    publicGrantId: string,
    tenantId: string
  ): Promise<ElevationGrant | null> {
    const row = await this.adapter.queryOne<ElevationGrantEntity>(
      'SELECT * FROM elevation_grants WHERE public_grant_id = ? AND tenant_id = ?',
      [publicGrantId, requireTenantId(tenantId, 'Elevation grant lookup')]
    );
    return row ? this.entityToGrant(row) : null;
  }

  async listElevationGrantsForRequest(approvalRequestId: string): Promise<ElevationGrant[]> {
    const rows = await this.adapter.query<ElevationGrantEntity>(
      `SELECT * FROM elevation_grants
       WHERE approval_request_id = ?
       ORDER BY created_at ASC`,
      [approvalRequestId]
    );
    return rows.map((row) => this.entityToGrant(row));
  }

  async listActiveElevationGrants(filters: {
    tenantId: string;
    actorSubjectType: string;
    actorSubjectId: string;
    resourceClass?: string;
    targetAudience?: string;
    now?: number;
  }): Promise<ElevationGrant[]> {
    const now = filters.now ?? getCurrentTimestamp();
    const where = ['tenant_id = ?', 'status = ?', 'actor_subject_type = ?', 'actor_subject_id = ?'];
    const params: unknown[] = [
      filters.tenantId,
      'active',
      filters.actorSubjectType,
      filters.actorSubjectId,
    ];

    if (filters.resourceClass) {
      where.push('resource_class = ?');
      params.push(filters.resourceClass);
    }

    if (filters.targetAudience) {
      where.push('target_audience = ?');
      params.push(filters.targetAudience);
    }

    where.push('expires_at > ?');
    params.push(now);

    const rows = await this.adapter.query<ElevationGrantEntity>(
      `SELECT * FROM elevation_grants
       WHERE ${where.join(' AND ')}
       ORDER BY issued_at DESC, created_at DESC`,
      params
    );
    return rows
      .filter((row) => row.revoked_at === null || row.revoked_at === 0)
      .map((row) => this.entityToGrant(row));
  }

  async updateElevationGrantStatus(
    id: string,
    status: ElevationGrantStatus,
    options?: { revokedAt?: number | null; revokeReason?: string | null }
  ): Promise<ElevationGrant | null> {
    const now = getCurrentTimestamp();
    await this.adapter.execute(
      `UPDATE elevation_grants
       SET status = ?, revoked_at = ?, revoke_reason = ?, updated_at = ?
       WHERE id = ?`,
      [status, options?.revokedAt ?? null, options?.revokeReason ?? null, now, id]
    );
    const updated = await this.findById(id);
    return updated ? this.entityToGrant(updated) : null;
  }

  private entityToGrant(entity: ElevationGrantEntity): ElevationGrant {
    return {
      id: entity.id,
      public_grant_id: entity.public_grant_id,
      approval_request_id: entity.approval_request_id,
      tenant_id: entity.tenant_id,
      status: entity.status as ElevationGrantStatus,
      target_audience: entity.target_audience,
      resource_class: entity.resource_class,
      redaction_level: entity.redaction_level as ElevationGrant['redaction_level'],
      scope_canonical: entity.scope_canonical,
      scope_json: JSON.parse(entity.scope_json) as ElevationGrant['scope_json'],
      authorization_details_json: entity.authorization_details_json
        ? (JSON.parse(entity.authorization_details_json) as Record<string, unknown>)
        : null,
      requester_subject_type:
        entity.requester_subject_type as ElevationGrant['requester_subject_type'],
      requester_subject_id: entity.requester_subject_id,
      actor_subject_type: entity.actor_subject_type as ElevationGrant['actor_subject_type'],
      actor_subject_id: entity.actor_subject_id,
      issued_at: entity.issued_at,
      expires_at: entity.expires_at,
      revoked_at: entity.revoked_at,
      revoke_reason: entity.revoke_reason,
      created_at: entity.created_at,
      updated_at: entity.updated_at,
    };
  }
}
