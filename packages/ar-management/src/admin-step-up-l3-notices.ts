/**
 * The console notices of two-person approval (admin step-up L3): who is asked to approve, and who
 * learns what was decided. Each builder returns statements for the batch that files or decides the
 * request, so a notice never says something the database does not. The notice that an operation
 * went ahead without an approver is the gate's (`adminStepUpFallbackNotice` in ar-lib-core).
 *
 * A notice only points at the request: opening it approves nothing.
 */
import {
  ADMIN_STEP_UP_NOTICE_CATEGORY,
  adminNoticeInsertStatement,
  adminNoticeResolveStatement,
  type AdminNoticeGuard,
  type AdminNoticeInput,
  type AdminStepUpApprovalForm,
  type AdminStepUpOperation,
  type AdminStepUpPerson,
  type PreparedStatement,
} from '@authrim/ar-lib-core';

/** The most approvers told about one request; the others still find it in the approvals list. */
export const STEP_UP_APPROVER_NOTICE_LIMIT = 50;

/** The most admins of the tenant's highest rank told about one approval. */
export const STEP_UP_COMPLETED_NOTICE_LIMIT = 20;

/** Information nobody put away leaves the list after this long. */
const OUTCOME_NOTICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface StepUpNoticeRequest {
  requestId: string;
  publicRequestId: string;
  operation: AdminStepUpOperation;
  /** The tenant the request belongs to: the console reads a request by tenant and ID. */
  targetTenantId: string;
  expiresAt: number;
}

function noticeTo(
  person: AdminStepUpPerson,
  request: StepUpNoticeRequest
): Pick<
  AdminNoticeInput,
  | 'scope_type'
  | 'tenant_id'
  | 'admin_user_id'
  | 'source'
  | 'category'
  | 'link'
  | 'required_permission'
> {
  return {
    scope_type: 'admin_user',
    tenant_id: person.homeTenantId,
    admin_user_id: person.id,
    source: 'system',
    category: ADMIN_STEP_UP_NOTICE_CATEGORY,
    // The recipient may be looking at another tenant, so the link names the request's.
    link: `/admin/approvals/${request.publicRequestId}?tenant=${encodeURIComponent(request.targetTenantId)}`,
    required_permission: null,
  };
}

/** Ask each approver, until the request is decided, withdrawn or expires. */
export function approvalRequestedNotices(input: {
  request: StepUpNoticeRequest;
  operatorLabel: string;
  approvers: readonly AdminStepUpPerson[];
  now: number;
  guard: AdminNoticeGuard;
}): PreparedStatement[] {
  const { request } = input;
  return input.approvers.slice(0, STEP_UP_APPROVER_NOTICE_LIMIT).map((person) =>
    adminNoticeInsertStatement(
      {
        ...noticeTo(person, request),
        severity: 'high',
        message_key: 'step_up_approval_requested',
        params: { operator: input.operatorLabel, operation: request.operation },
        title: 'Another admin asks you to approve an operation',
        source_ref: request.requestId,
        deduplication_key: `asu:${request.requestId}:${person.id}`,
        expires_at: request.expiresAt,
      },
      input.now,
      input.guard
    )
  );
}

/** Take the request out of every approver's list. */
export function resolveApprovalRequestedNotices(
  requestId: string,
  now: number,
  guard: AdminNoticeGuard
): PreparedStatement {
  return adminNoticeResolveStatement(requestId, now, guard);
}

/** Tell the operator and the tenant's highest admins that an operation was approved. */
export function approvalCompletedNotices(input: {
  request: StepUpNoticeRequest;
  operatorLabel: string;
  approverLabel: string;
  form: AdminStepUpApprovalForm;
  recipients: readonly AdminStepUpPerson[];
  now: number;
  guard: AdminNoticeGuard;
}): PreparedStatement[] {
  const { request } = input;
  return input.recipients.map((person) =>
    adminNoticeInsertStatement(
      {
        ...noticeTo(person, request),
        severity: 'info',
        message_key: 'step_up_approval_completed',
        params: {
          operator: input.operatorLabel,
          approver: input.approverLabel,
          operation: request.operation,
          form: input.form,
        },
        title: 'An operation was approved by a second admin',
        // Not the request's own reference: closing the request must not take these away.
        source_ref: `${request.requestId}:decided`,
        deduplication_key: `asu-decided:${request.requestId}:${person.id}`,
        expires_at: input.now + OUTCOME_NOTICE_TTL_MS,
      },
      input.now,
      input.guard
    )
  );
}

/** Tell the operator that the request was denied. */
export function approvalDeniedNotice(input: {
  request: StepUpNoticeRequest;
  operator: AdminStepUpPerson;
  approverLabel: string;
  now: number;
  guard: AdminNoticeGuard;
}): PreparedStatement {
  const { request, operator } = input;
  return adminNoticeInsertStatement(
    {
      ...noticeTo(operator, request),
      severity: 'info',
      message_key: 'step_up_approval_denied',
      params: {
        operator: operator.label,
        approver: input.approverLabel,
        operation: request.operation,
      },
      title: 'Your request for approval was denied',
      source_ref: `${request.requestId}:decided`,
      deduplication_key: `asu-decided:${request.requestId}:${operator.id}`,
      expires_at: input.now + OUTCOME_NOTICE_TTL_MS,
    },
    input.now,
    input.guard
  );
}
