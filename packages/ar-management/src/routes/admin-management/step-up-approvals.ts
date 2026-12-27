/**
 * Two-person approval of an admin operation (step-up L3): filing a request, showing and
 * withdrawing one's own, deciding another admin's, and spending an approval on a receipt.
 *
 * Rules that hold throughout:
 * - Who the approver is, whether they may approve, as what (`escalation` or `peer`) and how they
 *   proved who they are come from the session and the database, never from the request body.
 * - Every change of a request is one compare-and-set on the row as it was read, in one
 *   `adapter.batch()` with its notices. The notices carry a condition on the row that only the
 *   winning write makes true, so a filing or a decision that lost writes none.
 * - An approval rests on the second factor the approver used. Which one is stored with it, never
 *   shown, and checked again when the approval is spent.
 * - The record: where audit records commit with the change (PostgreSQL) they are one transaction.
 *   Elsewhere (D1, whose audit log store is another Worker) a `*_started` record is written before
 *   a request is filed, decided or cancelled, and nothing happens without it; the outcome's record
 *   follows.
 * - Every record belongs to the tenant the operation acts on, whose rule this is, whichever tenant
 *   the request was made in (`request_tenant_id` when it is another).
 * - The admin session ID in a step-up binding is never stored: only what
 *   `buildAdminStepUpApprovalRequest` takes from the binding is.
 */
import type { Context } from 'hono';
import {
  ADMIN_PERMISSIONS,
  AR_ERROR_CODES,
  AdminSecondFactorRepository,
  AdminStepUpError,
  ApprovalRequestRepository,
  adminStepUpApprovalStateOf,
  adminStepUpApprovalStatus,
  adminStepUpApprovalUseBefore,
  buildAdminStepUpApprovalRequest,
  cancelSingleStepRequestStatement,
  cancelledAdminStepUpApprovalsJson,
  createErrorResponse,
  createLogger,
  decideSingleStepRequestStatement,
  decidedAdminStepUpApprovalsJson,
  effectiveAdminStepUpLevel,
  evaluateAdminStepUpApprover,
  evaluateAdminStepUpEvidence,
  findCurrentAdminStepUpApproval,
  findEligibleAdminStepUpApprovers,
  getTenantIdFromContext,
  hasAdminPermission,
  isAdminSecondFactorKindAllowed,
  isAdminStepUpHumanSession,
  listAdminStepUpTenantTopAdmins,
  peekAdminStepUpRequirement,
  readAdminStepUpApproval,
  readAdminStepUpPeople,
  readAdminStepUpPolicy,
  requireDedicatedAdminDatabaseAdapter,
  resolveAdminSecondFactorAllowedKinds,
  resolveAdminStepUpL3Policy,
  resolveAdminStepUpLevelForActor,
  usedAdminStepUpApprovalsJson,
  type AdminAuthContext,
  type AdminNoticeGuard,
  type AdminStepUpApprovalFacts,
  type AdminStepUpApprovalForm,
  type AdminStepUpApprovalState,
  type AdminStepUpApprovalUse,
  type AdminStepUpBinding,
  type AdminStepUpFactor,
  type AdminStepUpPerson,
  type AdminStepUpPolicy,
  type DatabaseAdapter,
  type Env,
  type StepUpRequestRow,
} from '@authrim/ar-lib-core';
import { adminAuditRequestWait } from '../../admin-audit-wait';
import { adminAuditCoCommitEnabled, runAuditedAdminMutation } from '../../admin-audited-mutation';
import {
  buildAdminAuditRow,
  writeAdminAuditRowOrThrow,
  type AdminAuditRowInput,
} from '../../admin-shared';
import { requireAdminStepUp } from '../../admin-step-up-gate';
import {
  STEP_UP_APPROVER_NOTICE_LIMIT,
  STEP_UP_COMPLETED_NOTICE_LIMIT,
  approvalCompletedNotices,
  approvalDeniedNotice,
  approvalRequestedNotices,
  resolveApprovalRequestedNotices,
} from '../../admin-step-up-l3-notices';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any admin route's context
type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }, any>;

const NOTE_MAX_LENGTH = 500;
const REASON_CODE_MAX_LENGTH = 100;

function adminDatabase(env: Env): DatabaseAdapter {
  return requireDedicatedAdminDatabaseAdapter(env, 'admin-step-up-approvals');
}

function refuse(
  c: AdminContext,
  status: 400 | 403 | 404 | 409 | 429 | 503,
  error: string,
  description: string,
  extra: Record<string, unknown> = {}
): Response {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, error_description: description, ...extra }, status);
}

function unavailable(c: AdminContext, action: string, error: unknown): Response {
  createLogger()
    .module('ADMIN-STEP-UP')
    .error('A step-up approval could not be handled', {
      action,
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
  return refuse(
    c,
    503,
    'step_up_unavailable',
    'Two-person approval is not available now; nothing was changed'
  );
}

const refuseNonHuman = (c: AdminContext) =>
  refuse(c, 403, 'step_up_human_required', 'This operation needs a signed-in admin');

function humanSession(c: AdminContext): AdminAuthContext | null {
  const auth = c.get('adminAuth');
  return auth && isAdminStepUpHumanSession(auth) && auth.sessionTenantId ? auth : null;
}

/** True only in the batch that wrote exactly this state of the request. */
function wroteState(requestId: string, status: string, approvalsJson: string): AdminNoticeGuard {
  return {
    sql: `EXISTS (SELECT 1 FROM approval_requests r
                   WHERE r.id = ? AND r.status = ? AND r.approvals_json = ?)`,
    params: [requestId, status, approvalsJson],
  };
}

/** True only in the batch that inserted this request, or after it. */
function requestExists(requestId: string): AdminNoticeGuard {
  return {
    sql: 'EXISTS (SELECT 1 FROM approval_requests r WHERE r.id = ?)',
    params: [requestId],
  };
}

/** Whether this very second factor is still active and of a kind the tenant allows now. */
async function secondFactorCounts(
  adapter: DatabaseAdapter,
  adminUserId: string,
  factorId: string | null | undefined,
  policy: AdminStepUpPolicy
): Promise<boolean> {
  if (!factorId) return false;
  const factor = await new AdminSecondFactorRepository(adapter).findActive(adminUserId, factorId);
  return (
    factor !== null &&
    isAdminSecondFactorKindAllowed(
      factor.kind,
      resolveAdminSecondFactorAllowedKinds(policy.allowedKinds)
    )
  );
}

function auditOf(
  c: AdminContext,
  action: string,
  facts: Pick<
    AdminStepUpApprovalFacts,
    'publicRequestId' | 'operation' | 'operationHash' | 'operatorId' | 'targetTenantId'
  >,
  metadata: Record<string, unknown> = {},
  result: 'success' | 'failure' = 'success'
): AdminAuditRowInput {
  const requestTenantId = getTenantIdFromContext(c);
  return {
    action,
    tenantId: facts.targetTenantId,
    resourceType: 'approval_request',
    resourceId: facts.publicRequestId,
    result,
    metadata: {
      operation: facts.operation,
      operation_hash: facts.operationHash,
      operator_id: facts.operatorId,
      target_tenant_id: facts.targetTenantId,
      ...(requestTenantId === facts.targetTenantId ? {} : { request_tenant_id: requestTenantId }),
      ...metadata,
    },
  };
}

/**
 * The record that a request is about to be filed, decided or cancelled, where the outcome's own
 * record cannot commit with the change. Throws when it cannot be stored: the caller then changes nothing.
 */
async function recordStart(c: AdminContext, input: AdminAuditRowInput): Promise<void> {
  if (adminAuditCoCommitEnabled(c.env)) return;
  await writeAdminAuditRowOrThrow(
    c.env,
    await buildAdminAuditRow(c, input),
    adminAuditRequestWait(c)
  );
}

// =============================================================================
// Whether an operation needs a second admin now
// =============================================================================

/** The same decision as the gate's, for the operation of a step-up requirement. */
async function resolveL3Need(
  env: Env,
  auth: AdminAuthContext,
  policy: AdminStepUpPolicy,
  binding: AdminStepUpBinding,
  now: number
): Promise<'required' | 'not_required' | 'unavailable'> {
  const operations = [...new Set([binding.operation, ...(binding.alsoCovers ?? [])])];
  if (operations.every((operation) => effectiveAdminStepUpLevel(operation, policy) === 'L0')) {
    return 'not_required';
  }
  const { l3 } = await resolveAdminStepUpLevelForActor(env, {
    operations,
    policy,
    auth,
    targetTenantId: binding.targetTenantId,
    now,
  });
  if (l3 === 'required') return 'required';
  return l3 === 'fallback_no_approver' ? 'unavailable' : 'not_required';
}

// =============================================================================
// Filing
// =============================================================================

/** The operator's own missing L2 checks, with the second factor as it is registered now. */
async function missingOwnEvidence(
  adapter: DatabaseAdapter,
  auth: AdminAuthContext,
  policy: AdminStepUpPolicy,
  now: number
): Promise<AdminStepUpFactor[]> {
  const { missing } = evaluateAdminStepUpEvidence(auth, 'L3', now);
  if (missing.length > 0) return missing;
  return (await secondFactorCounts(adapter, auth.userId, auth.secondFactorId, policy))
    ? []
    : ['second_factor'];
}

/** POST /api/admin/me/step-up/approvals */
export async function fileAdminStepUpApproval(c: AdminContext): Promise<Response> {
  const auth = humanSession(c);
  if (!auth) return refuseNonHuman(c);

  const body: unknown = await c.req.json().catch(() => null);
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const { step_up_id: stepUpId, note } = input;
  if (typeof stepUpId !== 'string' || stepUpId.length === 0) {
    return refuse(c, 400, 'invalid_step_up', 'step_up_id is required');
  }
  if (
    note !== undefined &&
    note !== null &&
    (typeof note !== 'string' || note.length > NOTE_MAX_LENGTH)
  ) {
    return refuse(
      c,
      400,
      'invalid_request',
      `note must be text of at most ${NOTE_MAX_LENGTH} characters`
    );
  }

  try {
    const now = Date.now();
    const binding = await peekAdminStepUpRequirement(c.env, { stepUpId, auth, now });
    if (binding.level !== 'L3') {
      return refuse(
        c,
        409,
        'step_up_approval_not_required',
        'This operation does not need another admin'
      );
    }
    const adapter = adminDatabase(c.env);
    const policy = await readAdminStepUpPolicy(c.env, binding.targetTenantId);
    const l3Policy = resolveAdminStepUpL3Policy(policy.l3);

    const missing = await missingOwnEvidence(adapter, auth, policy, now);
    if (missing.length > 0) {
      return refuse(
        c,
        403,
        'step_up_evidence_required',
        'Verify the missing factors, then ask again',
        { missing }
      );
    }

    const need = await resolveL3Need(c.env, auth, policy, binding, now);
    if (need === 'not_required') {
      return refuse(
        c,
        409,
        'step_up_approval_not_required',
        'This operation does not need another admin now'
      );
    }
    if (need === 'unavailable') {
      return refuse(
        c,
        409,
        'step_up_approval_unavailable',
        'No admin can approve this operation now'
      );
    }

    const found = await findEligibleAdminStepUpApprovers(adapter, {
      targetTenantId: binding.targetTenantId,
      operator: { userId: auth.userId },
      policy: l3Policy,
      allowedKinds: policy.allowedKinds,
      now,
    });
    const answer = (
      facts: Pick<AdminStepUpApprovalFacts, 'publicRequestId' | 'operation' | 'targetTenantId'>,
      status: 'pending' | 'approved',
      expiresAt: number | null,
      httpStatus: 200 | 201
    ) =>
      c.json(
        {
          approval_request_id: facts.publicRequestId,
          status,
          expires_at: expiresAt,
          operation: facts.operation,
          target_tenant_id: facts.targetTenantId,
          approver_count: found.approvers.length,
        },
        httpStatus
      );

    const answerCurrent = async (): Promise<Response | null> => {
      const current = await findCurrentAdminStepUpApproval(adapter, {
        operatorId: auth.userId,
        targetTenantId: binding.targetTenantId,
        operation: binding.operation,
        operationHash: binding.operationHash,
        useWindowSeconds: l3Policy.useWindowSeconds,
        now: Date.now(),
      });
      if (!current) return null;
      const state = adminStepUpApprovalStateOf(current, l3Policy.useWindowSeconds);
      return answer(current.facts, current.status, state.expires_at, 200);
    };
    const refuseLimit = () =>
      refuse(
        c,
        429,
        'step_up_approval_limit',
        'Too many of your requests are waiting for a decision'
      );

    // These two reads answer the usual cases before anything is recorded. Filings at the same
    // moment can all pass them; the insert below checks both again in its own statement, so they
    // leave one request for an operation and never more than the limit. That holds on D1, which
    // runs one write at a time, and on PostgreSQL, where `runAuditedAdminMutation` first takes a
    // row lock that makes these transactions take turns (without that lock, READ COMMITTED would
    // let two of them miss each other's row).
    const already = await answerCurrent();
    if (already) return already;
    const requests = new ApprovalRequestRepository(adapter);
    const open = await requests.countOpenStepUpRequests({
      operatorId: auth.userId,
      tenantId: binding.targetTenantId,
      now,
    });
    if (open >= l3Policy.maxOpenRequests) return refuseLimit();

    const built = buildAdminStepUpApprovalRequest({
      binding,
      alsoCovers: binding.alsoCovers,
      operatorRank: found.operatorRank,
      policy: l3Policy,
      note: note ?? null,
      now,
    });
    const { request, statement } = requests.prepareStepUpApprovalRequest(
      built.request,
      built.steps,
      { maxOpen: l3Policy.maxOpenRequests, now }
    );
    // Those who only lack an allowed second factor are told too: the request may be waiting for
    // one of them to register it.
    const notified = [...found.approvers, ...found.awaitingFactor].slice(
      0,
      STEP_UP_APPROVER_NOTICE_LIMIT
    );
    const people = await readAdminStepUpPeople(adapter, [
      auth.userId,
      ...notified.map((approver) => approver.adminUserId),
    ]);
    const facts = {
      publicRequestId: request.public_request_id,
      operation: binding.operation,
      operationHash: binding.operationHash,
      operatorId: auth.userId,
      targetTenantId: binding.targetTenantId,
    };
    const metadata = {
      also_covers: binding.alsoCovers ?? [],
      approver_count: found.approvers.length,
      awaiting_factor_count: found.awaitingFactor.length,
      approvers_truncated: found.truncated,
      approver_rank: l3Policy.approverRank,
      approver_scope: l3Policy.approverScope,
      expires_at: request.expires_at,
    };
    const notices = approvalRequestedNotices({
      request: {
        requestId: request.id,
        publicRequestId: request.public_request_id,
        operation: binding.operation,
        targetTenantId: binding.targetTenantId,
        expiresAt: request.expires_at,
      },
      operatorLabel: people.get(auth.userId)?.label ?? auth.userId,
      approvers: notified.flatMap((approver) => people.get(approver.adminUserId) ?? []),
      now,
      guard: requestExists(request.id),
    });

    await recordStart(c, auditOf(c, 'admin.step_up.approval_request_started', facts, metadata));
    const inserted = await runAuditedAdminMutation(c, adapter, async (db) => {
      const [insert] = await db.batch([statement, ...notices]);
      const changed = insert?.rowsAffected === 1;
      return {
        value: changed,
        changed,
        audit: changed ? auditOf(c, 'admin.step_up.approval_requested', facts, metadata) : null,
      };
    });
    // Another filing came first: for this operation, or for the last free place.
    if (!inserted) return (await answerCurrent()) ?? refuseLimit();
    return answer(facts, 'pending', request.expires_at, 201);
  } catch (error) {
    if (error instanceof AdminStepUpError && error.code === 'invalid_step_up') {
      return refuse(c, 400, 'invalid_step_up', 'Step-up request was not found');
    }
    return unavailable(c, 'admin_step_up_approval_request', error);
  }
}

// =============================================================================
// The operator's own request
// =============================================================================

interface OwnRequest {
  row: StepUpRequestRow;
  facts: AdminStepUpApprovalFacts;
  status: ReturnType<typeof adminStepUpApprovalStatus>;
  useWindowSeconds: number;
}

async function readOwnRequest(
  c: AdminContext,
  adapter: DatabaseAdapter,
  auth: AdminAuthContext,
  publicRequestId: string
): Promise<OwnRequest | null> {
  const row = await new ApprovalRequestRepository(adapter).getOwnStepUpRequest(
    publicRequestId,
    auth.userId
  );
  const facts = row ? readAdminStepUpApproval(row) : null;
  if (!row || !facts) return null;
  const policy = await readAdminStepUpPolicy(c.env, facts.targetTenantId);
  const { useWindowSeconds } = resolveAdminStepUpL3Policy(policy.l3);
  return {
    row,
    facts,
    status: adminStepUpApprovalStatus(facts, useWindowSeconds, Date.now()),
    useWindowSeconds,
  };
}

/** GET /api/admin/me/step-up/approvals/:requestId */
export async function showOwnAdminStepUpApproval(
  c: AdminContext,
  publicRequestId: string
): Promise<Response> {
  const auth = humanSession(c);
  if (!auth) return refuseNonHuman(c);
  try {
    const adapter = adminDatabase(c.env);
    const own = await readOwnRequest(c, adapter, auth, publicRequestId);
    if (!own) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const { facts, status } = own;
    const approver = facts.approverId
      ? (await readAdminStepUpPeople(adapter, [facts.approverId])).get(facts.approverId)
      : undefined;
    return c.json({
      approval_request_id: facts.publicRequestId,
      status,
      operation: facts.operation,
      expires_at: facts.expiresAt,
      decided_at: facts.decidedAt,
      use_before:
        facts.status === 'approved'
          ? adminStepUpApprovalUseBefore(facts, own.useWindowSeconds)
          : null,
      form: facts.form,
      approver: facts.approverId ? { id: facts.approverId, email: approver?.email ?? null } : null,
    });
  } catch (error) {
    return unavailable(c, 'admin_step_up_approval_read', error);
  }
}

/**
 * One compare-and-set; false when the request was decided, used or closed in between. Throws, with
 * nothing changed, when the record cannot be written.
 */
async function cancelRequest(
  c: AdminContext,
  adapter: DatabaseAdapter,
  row: StepUpRequestRow,
  facts: AdminStepUpApprovalFacts,
  by: {
    subjectType: 'admin_user' | null;
    subjectId: string | null;
    reasonCode: string | null;
    reasonNote: string | null;
  }
): Promise<boolean> {
  const now = Date.now();
  const nextApprovalsJson = cancelledAdminStepUpApprovalsJson(
    row,
    {
      subject_type: by.subjectType,
      subject_id: by.subjectId,
      reason_code: by.reasonCode,
      reason_note: by.reasonNote,
    },
    now
  );
  if (nextApprovalsJson === null || (facts.status !== 'pending' && facts.status !== 'approved')) {
    return false;
  }
  const expectedStatus = facts.status;
  const metadata = {
    cancelled_by: by.subjectId ?? 'system',
    reason_code: by.reasonCode,
    was: expectedStatus,
  };
  await recordStart(c, auditOf(c, 'admin.step_up.approval_cancel_started', facts, metadata));
  return runAuditedAdminMutation(c, adapter, async (db) => {
    const [cancelled] = await db.batch([
      cancelSingleStepRequestStatement({
        id: row.id,
        expectedApprovalsJson: row.approvals_json,
        expectedStatus,
        nextApprovalsJson,
        now,
      }),
      resolveApprovalRequestedNotices(
        row.id,
        now,
        wroteState(row.id, 'cancelled', nextApprovalsJson)
      ),
    ]);
    const changed = cancelled?.rowsAffected === 1;
    return {
      value: changed,
      changed,
      audit: changed ? auditOf(c, 'admin.step_up.approval_cancelled', facts, metadata) : null,
    };
  });
}

const refuseNotCancellable = (c: AdminContext) =>
  refuse(
    c,
    409,
    'approval_request_not_cancellable',
    'Only a request that is waiting, or approved and not yet used, can be withdrawn.'
  );

/** POST /api/admin/me/step-up/approvals/:requestId/cancel */
export async function cancelOwnAdminStepUpApproval(
  c: AdminContext,
  publicRequestId: string
): Promise<Response> {
  const auth = humanSession(c);
  if (!auth) return refuseNonHuman(c);
  try {
    const adapter = adminDatabase(c.env);
    const own = await readOwnRequest(c, adapter, auth, publicRequestId);
    if (!own) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    if (own.status !== 'pending' && own.status !== 'approved') return refuseNotCancellable(c);
    const cancelled = await cancelRequest(c, adapter, own.row, own.facts, {
      subjectType: 'admin_user',
      subjectId: auth.userId,
      reasonCode: 'withdrawn_by_operator',
      reasonNote: null,
    });
    return cancelled
      ? c.json({ approval_request_id: own.facts.publicRequestId, status: 'cancelled' })
      : refuseNotCancellable(c);
  } catch (error) {
    return unavailable(c, 'admin_step_up_approval_cancel', error);
  }
}

/**
 * `POST /api/admin/approvals/:requestId/cancel` for this surface: an admin who manages the
 * tenant's approvals closes someone's request, under the same rules. Returns null once cancelled.
 */
export async function cancelAdminStepUpApproval(
  c: AdminContext,
  input: {
    publicRequestId: string;
    tenantId: string;
    reasonCode: string | null;
    reasonNote: string | null;
  }
): Promise<Response | null> {
  try {
    const adapter = adminDatabase(c.env);
    const row = await new ApprovalRequestRepository(adapter).getStepUpRequestByPublicId(
      input.publicRequestId,
      input.tenantId
    );
    if (!row) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const facts = readAdminStepUpApproval(row);
    if (!facts) return refuseNotCancellable(c);
    const { l3 } = await readAdminStepUpPolicy(c.env, facts.targetTenantId);
    const status = adminStepUpApprovalStatus(
      facts,
      resolveAdminStepUpL3Policy(l3).useWindowSeconds,
      Date.now()
    );
    if (status !== 'pending' && status !== 'approved') return refuseNotCancellable(c);
    const cancelled = await cancelRequest(c, adapter, row, facts, {
      subjectType: 'admin_user',
      subjectId: c.get('adminAuth')?.userId ?? null,
      reasonCode: input.reasonCode,
      reasonNote: input.reasonNote,
    });
    return cancelled ? null : refuseNotCancellable(c);
  } catch (error) {
    return unavailable(c, 'admin_step_up_approval_cancel', error);
  }
}

// =============================================================================
// Deciding
// =============================================================================

/**
 * `approve` and `deny` of an `admin_step_up` request, for `updateApprovalDecision`. Returns null
 * once the decision is stored, or the response refusing it.
 */
export async function decideAdminStepUpApproval(
  c: AdminContext,
  input: {
    publicRequestId: string;
    tenantId: string;
    approvalId: string;
    decision: 'approved' | 'denied';
    body: unknown;
  }
): Promise<Response | null> {
  const auth = humanSession(c);
  if (!auth) return refuseNonHuman(c);

  // How the approver proves who they are is decided here; a caller that names a way is refused
  // rather than ignored.
  const body = (
    input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body : {}
  ) as Record<string, unknown>;
  const reserved = Object.keys(body).find(
    (key) => key === 'method' || key.startsWith('transport_')
  );
  if (reserved) {
    return refuse(
      c,
      400,
      'invalid_request',
      `${reserved} cannot be given for this request: the approval is proven by your own step-up`
    );
  }
  const { reason_code: reasonCode = null, reason_note: reasonNote = null } = body;
  if (
    (reasonCode !== null &&
      (typeof reasonCode !== 'string' || reasonCode.length > REASON_CODE_MAX_LENGTH)) ||
    (reasonNote !== null && (typeof reasonNote !== 'string' || reasonNote.length > NOTE_MAX_LENGTH))
  ) {
    return refuse(c, 400, 'invalid_request', 'reason_code or reason_note is not valid');
  }

  try {
    const adapter = adminDatabase(c.env);
    const row = await new ApprovalRequestRepository(adapter).getStepUpRequestByPublicId(
      input.publicRequestId,
      input.tenantId
    );
    if (!row) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    const facts = readAdminStepUpApproval(row);
    if (!facts) throw new Error('admin_step_up_approval_malformed');
    if (facts.stepId !== input.approvalId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const refuseSelf = () =>
      refuse(
        c,
        409,
        'self_approval_not_allowed',
        'This request must be approved by a different admin operator.'
      );
    if (facts.operatorId === auth.userId) return refuseSelf();
    const refuseExpired = () =>
      refuse(c, 409, 'approval_request_expired', 'The approval request has expired.');
    if (facts.status !== 'pending') {
      return refuse(
        c,
        409,
        'approval_request_not_pending',
        'Only pending or partially approved requests can be decided.'
      );
    }
    if (facts.expiresAt <= Date.now()) return refuseExpired();

    // Under the tenant's rules as they are now, not as they were when the request was filed.
    const policy = await readAdminStepUpPolicy(c.env, facts.targetTenantId);
    const verdict = await evaluateAdminStepUpApprover(adapter, {
      targetTenantId: facts.targetTenantId,
      operator: { userId: facts.operatorId },
      approverId: auth.userId,
      policy: resolveAdminStepUpL3Policy(policy.l3),
      allowedKinds: policy.allowedKinds,
      now: Date.now(),
    });
    const { form } = verdict;
    if (form === null) {
      if (verdict.refusal === 'self') return refuseSelf();
      return refuse(
        c,
        403,
        'step_up_approver_not_eligible',
        'You cannot decide this request under the current rules',
        { reason: verdict.refusal }
      );
    }

    if (input.decision === 'approved') {
      const refused = await requireAdminStepUp(c, {
        operation: 'admin_step_up.approval.decide',
        targetTenantId: facts.targetTenantId,
        targetIds: [facts.publicRequestId],
        params: { decision: 'approved', operation_hash: facts.operationHash },
      });
      if (refused) return refused;
      // The gate accepts no receipt without it; an approval that could not name it is not stored.
      if (!auth.secondFactorId) {
        return refuse(
          c,
          403,
          'step_up_evidence_required',
          'Verify your second factor, then approve again',
          { missing: ['second_factor'] }
        );
      }
    }
    const approverFactorId = input.decision === 'approved' ? (auth.secondFactorId ?? null) : null;

    const topAdmins =
      input.decision === 'approved'
        ? await listAdminStepUpTenantTopAdmins(adapter, {
            targetTenantId: facts.targetTenantId,
            now: Date.now(),
            limit: STEP_UP_COMPLETED_NOTICE_LIMIT,
          })
        : [];
    const people = await readAdminStepUpPeople(adapter, [
      facts.operatorId,
      auth.userId,
      ...topAdmins,
    ]);
    const metadata = {
      approver_id: auth.userId,
      form,
      method: input.decision === 'approved' ? 'admin_step_up_l2' : null,
      approver_level: verdict.approverRank,
      operator_level: verdict.operatorRank,
      reason_code: reasonCode,
      ...(approverFactorId ? { approver_factor_id: approverFactorId } : {}),
    };
    await recordStart(
      c,
      auditOf(
        c,
        input.decision === 'approved'
          ? 'admin.step_up.approval_approve_started'
          : 'admin.step_up.approval_deny_started',
        facts,
        metadata
      )
    );

    const decided = await storeDecision(c, adapter, {
      row,
      facts,
      decision: input.decision,
      approverId: auth.userId,
      form,
      approverRank: verdict.approverRank,
      operatorRank: verdict.operatorRank,
      approverFactorId,
      reasonCode,
      reasonNote,
      people,
      topAdmins,
      metadata,
    });
    if (decided) return null;
    if (facts.expiresAt <= Date.now()) return refuseExpired();
    return refuse(
      c,
      409,
      'approval_step_not_pending',
      'Only pending approval steps can be decided.'
    );
  } catch (error) {
    return unavailable(c, 'admin_step_up_approval_decide', error);
  }
}

/**
 * The decision, the end of the approvers' notices, the notices of the outcome and the record. One
 * batch; of two deciders at once, one gets true and the other wrote nothing.
 */
async function storeDecision(
  c: AdminContext,
  adapter: DatabaseAdapter,
  input: {
    row: StepUpRequestRow;
    facts: AdminStepUpApprovalFacts;
    decision: 'approved' | 'denied';
    approverId: string;
    form: AdminStepUpApprovalForm;
    approverRank: number;
    operatorRank: number;
    approverFactorId: string | null;
    reasonCode: string | null;
    reasonNote: string | null;
    people: Map<string, AdminStepUpPerson>;
    topAdmins: string[];
    metadata: Record<string, unknown>;
  }
): Promise<boolean> {
  const { row, facts, people } = input;
  const now = Date.now();
  const nextApprovalsJson = decidedAdminStepUpApprovalsJson(row, {
    decision: input.decision,
    approverId: input.approverId,
    form: input.form,
    approverRank: input.approverRank,
    operatorRank: input.operatorRank,
    approverFactorId: input.approverFactorId,
    reasonCode: input.reasonCode,
    reasonNote: input.reasonNote,
    now,
  });
  if (nextApprovalsJson === null) return false;

  const guard = wroteState(row.id, input.decision, nextApprovalsJson);
  const operator = people.get(facts.operatorId);
  const operatorLabel = operator?.label ?? facts.operatorId;
  const approverLabel = people.get(input.approverId)?.label ?? input.approverId;
  const outcome =
    input.decision === 'approved'
      ? approvalCompletedNotices({
          request: facts,
          operatorLabel,
          approverLabel,
          form: input.form,
          recipients: [...new Set([facts.operatorId, ...input.topAdmins])].flatMap(
            (id) => people.get(id) ?? []
          ),
          now,
          guard,
        })
      : operator
        ? [approvalDeniedNotice({ request: facts, operator, approverLabel, now, guard })]
        : [];

  return runAuditedAdminMutation(c, adapter, async (db) => {
    const [decision] = await db.batch([
      decideSingleStepRequestStatement({
        id: row.id,
        expectedApprovalsJson: row.approvals_json,
        nextApprovalsJson,
        status: input.decision,
        now,
      }),
      resolveApprovalRequestedNotices(row.id, now, guard),
      ...outcome,
    ]);
    const changed = decision?.rowsAffected === 1;
    return {
      value: changed,
      changed,
      audit: auditOf(
        c,
        input.decision === 'approved'
          ? 'admin.step_up.approval_approved'
          : 'admin.step_up.approval_denied',
        facts,
        changed ? input.metadata : { ...input.metadata, reason: 'request_no_longer_pending' },
        changed ? 'success' : 'failure'
      ),
    };
  });
}

// =============================================================================
// Spending an approval on a receipt
// =============================================================================

/** `step_up_approval_required`, with where the approval stands for the response. */
export class AdminStepUpApprovalRequiredError extends AdminStepUpError {
  constructor(readonly approval: AdminStepUpApprovalState) {
    super('step_up_approval_required', 'Another admin must approve this operation');
  }
}

/**
 * `redeemApproval` of `issueAdminStepUpReceipt`: spend the approval of exactly this operation.
 * The approver must still be eligible under the tenant's current rules, and the second factor they
 * approved with still active and of a kind allowed now (another factor of theirs does not stand in
 * for it). Otherwise the approval is cancelled, and the operator asks again.
 */
export async function redeemAdminStepUpApproval(
  c: AdminContext,
  auth: AdminAuthContext,
  binding: AdminStepUpBinding
): Promise<AdminStepUpApprovalUse> {
  try {
    const now = Date.now();
    const adapter = adminDatabase(c.env);
    const policy = await readAdminStepUpPolicy(c.env, binding.targetTenantId);
    const l3Policy = resolveAdminStepUpL3Policy(policy.l3);
    const lookup = () =>
      findCurrentAdminStepUpApproval(adapter, {
        operatorId: auth.userId,
        targetTenantId: binding.targetTenantId,
        operation: binding.operation,
        operationHash: binding.operationHash,
        useWindowSeconds: l3Policy.useWindowSeconds,
        now: Date.now(),
      });
    const current = await lookup();

    if (current?.status === 'approved') {
      const { approverId, approverFactorId } = current.facts;
      const { form } = approverId
        ? await evaluateAdminStepUpApprover(adapter, {
            targetTenantId: binding.targetTenantId,
            operator: { userId: auth.userId },
            approverId,
            policy: l3Policy,
            allowedKinds: policy.allowedKinds,
            now,
          })
        : { form: null };
      if (
        !approverId ||
        form === null ||
        !(await secondFactorCounts(adapter, approverId, approverFactorId, policy))
      ) {
        await cancelRequest(c, adapter, current.row, current.facts, {
          subjectType: null,
          subjectId: null,
          reasonCode: 'approver_no_longer_eligible',
          reasonNote: null,
        });
        throw new AdminStepUpError(
          'step_up_approval_stale',
          'The approver may no longer approve this operation'
        );
      }
    }
    // An L3 receipt would not be accepted then; the approval is kept, and the operation asks for
    // what it needs now.
    if ((await resolveL3Need(c.env, auth, policy, binding, now)) !== 'required') {
      throw new AdminStepUpError(
        'step_up_approval_not_required',
        'This operation does not need another admin now'
      );
    }
    if (current?.status !== 'approved') {
      throw new AdminStepUpApprovalRequiredError(
        adminStepUpApprovalStateOf(current, l3Policy.useWindowSeconds)
      );
    }

    const { row, facts } = current;
    const usedAt = Date.now();
    const nextApprovalsJson = usedAdminStepUpApprovalsJson(row, usedAt);
    const { approverId, form, method } = facts;
    if (nextApprovalsJson === null || !approverId || !form || !method) {
      throw new Error('admin_step_up_approval_malformed');
    }
    const spent = await runAuditedAdminMutation(c, adapter, async (db) => {
      const changed = await new ApprovalRequestRepository(db).markStepUsed({
        id: row.id,
        expectedApprovalsJson: row.approvals_json,
        nextApprovalsJson,
        decidedAfter: usedAt - l3Policy.useWindowSeconds * 1000,
        now: usedAt,
      });
      return {
        value: changed,
        changed,
        audit: changed
          ? auditOf(c, 'admin.step_up.approval_redeemed', facts, {
              approver_id: approverId,
              form,
              method,
            })
          : null,
      };
    });
    if (!spent) {
      throw new AdminStepUpApprovalRequiredError(
        adminStepUpApprovalStateOf(await lookup(), l3Policy.useWindowSeconds)
      );
    }
    return { requestId: facts.publicRequestId, approverId, form, method };
  } catch (error) {
    if (error instanceof AdminStepUpError) throw error;
    createLogger()
      .module('ADMIN-STEP-UP')
      .error('A step-up approval could not be redeemed', {
        action: 'admin_step_up_approval_redeem',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    throw new AdminStepUpError('step_up_unavailable', 'The approval could not be checked');
  }
}

// =============================================================================
// What the approvals page shows about a request
// =============================================================================

export interface AdminStepUpApprovalDetail {
  operation: string;
  operator: { id: string; email: string | null };
  display: Record<string, string | number | boolean>;
  can_approve: boolean;
  form_if_approved: AdminStepUpApprovalForm | null;
  refusal_reason: 'self' | 'rank' | 'scope' | 'permission' | 'second_factor' | null;
  /**
   * Where the approval stands now, by the tenant's current use window. Left out, with
   * `use_before`, when that window cannot be read.
   */
  status?: ReturnType<typeof adminStepUpApprovalStatus>;
  /** Until when (epoch ms) an approval may be used; null when there is none. */
  use_before?: number | null;
}

/** The `step_up` part of a request in the list: where its approval stands now. */
export type AdminStepUpApprovalStanding = Required<
  Pick<AdminStepUpApprovalDetail, 'status' | 'use_before'>
>;

/**
 * Where a tenant's step-up requests stand, by public ID. One policy read and no look at who may
 * approve, however many requests. A request that is not well-formed is left out; so are all of
 * them when the tenant's use window, or the requests, cannot be read.
 */
export async function describeAdminStepUpApprovalStandings(
  c: AdminContext,
  adapter: DatabaseAdapter,
  publicRequestIds: readonly string[],
  tenantId: string
): Promise<Map<string, AdminStepUpApprovalStanding>> {
  const standings = new Map<string, AdminStepUpApprovalStanding>();
  if (publicRequestIds.length === 0) return standings;
  try {
    const policy = await readAdminStepUpPolicy(c.env, tenantId);
    const { useWindowSeconds } = resolveAdminStepUpL3Policy(policy.l3);
    const rows = await new ApprovalRequestRepository(adapter).getStepUpRequestsByPublicIds(
      publicRequestIds,
      tenantId
    );
    const now = Date.now();
    for (const row of rows) {
      const facts = readAdminStepUpApproval(row);
      if (!facts) continue;
      standings.set(facts.publicRequestId, {
        status: adminStepUpApprovalStatus(facts, useWindowSeconds, now),
        use_before:
          facts.status === 'approved'
            ? adminStepUpApprovalUseBefore(facts, useWindowSeconds)
            : null,
      });
    }
  } catch (error) {
    createLogger()
      .module('ADMIN-STEP-UP')
      .warn('Where the step-up approvals stand could not be determined', {
        action: 'admin_step_up_approval_list',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
  }
  return standings;
}

/**
 * The `step_up` part of a request's detail, for the admin who asks. A hint for the console: the
 * decision checks again. Null when the row is not a well-formed step-up request.
 */
export async function describeAdminStepUpApproval(
  c: AdminContext,
  adapter: DatabaseAdapter,
  publicRequestId: string,
  tenantId: string
): Promise<AdminStepUpApprovalDetail | null> {
  const row = await new ApprovalRequestRepository(adapter).getStepUpRequestByPublicId(
    publicRequestId,
    tenantId
  );
  const facts = row ? readAdminStepUpApproval(row) : null;
  if (!facts) return null;
  const operator = (await readAdminStepUpPeople(adapter, [facts.operatorId])).get(facts.operatorId);
  const now = Date.now();
  // The use window only matters to an approval.
  let useWindowSeconds: number | null = 0;
  if (facts.status === 'approved') {
    try {
      const policy = await readAdminStepUpPolicy(c.env, facts.targetTenantId);
      useWindowSeconds = resolveAdminStepUpL3Policy(policy.l3).useWindowSeconds;
    } catch (error) {
      useWindowSeconds = null;
      createLogger()
        .module('ADMIN-STEP-UP')
        .warn('Whether an approval can still be used could not be determined', {
          action: 'admin_step_up_approval_detail',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
    }
  }
  const detail: AdminStepUpApprovalDetail = {
    operation: facts.operation,
    operator: { id: facts.operatorId, email: operator?.email ?? null },
    display: facts.display,
    can_approve: false,
    form_if_approved: null,
    refusal_reason: null,
    ...(useWindowSeconds === null
      ? {}
      : {
          status: adminStepUpApprovalStatus(facts, useWindowSeconds, now),
          use_before:
            facts.status === 'approved'
              ? adminStepUpApprovalUseBefore(facts, useWindowSeconds)
              : null,
        }),
  };
  const auth = humanSession(c);
  if (!auth || facts.status !== 'pending' || facts.expiresAt <= now) return detail;
  // The route's own permission check goes by the session, so its answer is said here as well.
  if (!hasAdminPermission(auth.permissions ?? [], ADMIN_PERMISSIONS.APPROVALS_APPROVE)) {
    return { ...detail, refusal_reason: 'permission' };
  }
  try {
    const policy = await readAdminStepUpPolicy(c.env, facts.targetTenantId);
    const { form, refusal } = await evaluateAdminStepUpApprover(adapter, {
      targetTenantId: facts.targetTenantId,
      operator: { userId: facts.operatorId },
      approverId: auth.userId,
      policy: resolveAdminStepUpL3Policy(policy.l3),
      allowedKinds: policy.allowedKinds,
      now,
    });
    return {
      ...detail,
      can_approve: form !== null,
      form_if_approved: form,
      refusal_reason: form === null ? refusal : null,
    };
  } catch (error) {
    createLogger()
      .module('ADMIN-STEP-UP')
      .warn('Whether the caller may approve a step-up request could not be determined', {
        action: 'admin_step_up_approval_detail',
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
    return detail;
  }
}
