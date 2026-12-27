/**
 * Admin step-up receipts
 *
 * An operation refused with 403 `step_up_required` returns a `step_up_id`. Once the session's
 * evidence is fresh enough for the operation's level, the admin exchanges it here for a
 * single-use receipt, then repeats the operation with the receipt in `authrim-step-up-receipt`.
 *
 * An operation at L3 also needs another admin's approval of exactly that operation: the admin
 * files a request here, and the receipt is issued once it is approved.
 *
 * Endpoints:
 * - GET  /api/admin/me/step-up/requirements - The level each operation needs in the selected tenant
 * - POST /api/admin/me/step-up/receipts - Issue the receipt for a step-up request
 * - POST /api/admin/me/step-up/approvals - Ask another admin to approve the operation (L3)
 * - GET  /api/admin/me/step-up/approvals/:requestId - One of the admin's own requests
 * - POST /api/admin/me/step-up/approvals/:requestId/cancel - Withdraw it
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  ADMIN_STEP_UP_ALWAYS_ENFORCED,
  ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
  ADMIN_STEP_UP_OPERATIONS,
  AR_ERROR_CODES,
  AdminSecondFactorRepository,
  AdminStepUpError,
  adminAuthMiddleware,
  adminSessionAuditDigest,
  createErrorResponse,
  describeAdminStepUpFreshness,
  effectiveAdminStepUpLevel,
  getLogger,
  isAdminSecondFactorKindAllowed,
  isAdminStepUpHumanSession,
  issueAdminStepUpReceipt,
  readAdminStepUpPolicy,
  resolveAdminSecondFactorAllowedKinds,
  resolveAdminStepUpLevelForActor,
  requireDedicatedAdminDatabaseAdapter,
  type AdminStepUpLevel,
  type AdminStepUpOperation,
  type AdminStepUpPolicy,
} from '@authrim/ar-lib-core';
import { runAuditedAdminMutation } from '../../admin-audited-mutation';
import {
  AdminStepUpApprovalRequiredError,
  cancelOwnAdminStepUpApproval,
  fileAdminStepUpApproval,
  redeemAdminStepUpApproval,
  showOwnAdminStepUpApproval,
} from './step-up-approvals';

type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;

export const myStepUpRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

// The receipt is for the caller's own session; what it allows is checked by the operation.
myStepUpRouter.use('*', adminAuthMiddleware({}));

function noStore(c: AdminContext): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function stepUpLog(c: AdminContext) {
  return getLogger(c as unknown as Context<{ Bindings: Env }>).module('ADMIN-STEP-UP');
}

/**
 * Whether L3 is asked of this admin, for the operations the tenant raised to it (the answer is the
 * same for all of them: it depends on the admin and on who can approve). Undefined when it cannot
 * be determined; the operations then show the level the tenant configured.
 */
async function resolveL3ForCaller(
  c: AdminContext,
  auth: AdminAuthContext,
  tenantId: string,
  policy: AdminStepUpPolicy
): Promise<{ applies: boolean; approverAvailable: boolean } | undefined> {
  const raised = (Object.keys(ADMIN_STEP_UP_OPERATIONS) as AdminStepUpOperation[]).filter(
    (operation) => effectiveAdminStepUpLevel(operation, policy) === 'L3'
  );
  if (raised.length === 0) return undefined;
  try {
    const { l3 } = await resolveAdminStepUpLevelForActor(c.env, {
      operations: raised,
      policy,
      auth,
      targetTenantId: tenantId,
      now: Date.now(),
    });
    return { applies: l3 !== 'not_applicable', approverAvailable: l3 !== 'fallback_no_approver' };
  } catch (error) {
    stepUpLog(c).warn('Whether an operation needs a second admin could not be determined', {
      action: 'admin_step_up_requirements',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return undefined;
  }
}

/**
 * GET /api/admin/me/step-up/requirements
 *
 * What the console needs to tell an admin, before they act, that an operation will ask for a
 * passkey (L1), a passkey and a security key (L2), or those and a second admin (L3): every catalog
 * operation's level for this admin in the selected tenant, and how fresh the session's own factors are. A hint only: each operation's
 * gate decides on its own, and an operation that acts on another tenant (its own second factors
 * act on the admin's home tenant) is judged against that tenant's settings.
 */
myStepUpRouter.get('/requirements', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  const auth = c.get('adminAuth');
  if (!auth?.tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_AUTH_REQUIRED);
  }
  // A hint for a signed-in admin's console. Machine and agent callers cannot meet a step-up and
  // have no console to show it in, so they are not shown the tenant's policy either.
  if (!isAdminStepUpHumanSession(auth)) {
    return c.json(
      {
        error: 'step_up_human_required',
        error_description: 'Step-up requirements are for a signed-in admin',
      },
      403
    );
  }

  let policy: AdminStepUpPolicy;
  try {
    policy = await readAdminStepUpPolicy(c.env, auth.tenantId);
  } catch {
    // Same answer as the gate: a level the tenant may have raised is never guessed.
    return c.json(
      {
        error: 'step_up_unavailable',
        error_description: 'The step-up policy could not be read',
      },
      503
    );
  }

  const operations: Record<
    string,
    {
      level: AdminStepUpLevel;
      catalog_level: Exclude<AdminStepUpLevel, 'L3'>;
      always_enforced: boolean;
    }
  > = {};
  const actor = await resolveL3ForCaller(c, auth, auth.tenantId, policy);
  for (const operation of Object.keys(ADMIN_STEP_UP_OPERATIONS) as AdminStepUpOperation[]) {
    operations[operation] = {
      level: effectiveAdminStepUpLevel(operation, policy, actor),
      catalog_level: ADMIN_STEP_UP_OPERATIONS[operation],
      always_enforced: ADMIN_STEP_UP_ALWAYS_ENFORCED.has(operation),
    };
  }

  const freshness = describeAdminStepUpFreshness(auth, Date.now());
  const allowedKinds = resolveAdminSecondFactorAllowedKinds(policy.allowedKinds);
  let secondFactorRegistered: boolean;
  try {
    const factors = await new AdminSecondFactorRepository(
      requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management')
    ).listActiveByUser(auth.userId);
    // Only a factor this tenant accepts can satisfy L2 here.
    secondFactorRegistered = factors.some((factor) =>
      isAdminSecondFactorKindAllowed(factor.kind, allowedKinds)
    );
  } catch (error) {
    stepUpLog(c).error('Failed to read second factors for step-up requirements', {
      action: 'admin_step_up_requirements',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }

  return c.json({
    tenant_id: auth.tenantId,
    enforced: policy.enforced !== false,
    evidence_window_seconds: ADMIN_STEP_UP_EVIDENCE_WINDOW_MS / 1000,
    evidence: {
      passkey_fresh_until: freshness.passkeyFreshUntil,
      second_factor_fresh_until: freshness.secondFactorFreshUntil,
    },
    second_factor_registered: secondFactorRegistered,
    allowed_second_factor_kinds: [...allowedKinds],
    operations,
  });
});

/**
 * POST /api/admin/me/step-up/receipts
 * Body: { step_up_id: string }
 */
myStepUpRouter.post('/receipts', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  const auth = c.get('adminAuth');
  if (!auth) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_AUTH_REQUIRED);
  }

  let body: { step_up_id?: unknown };
  try {
    const parsed: unknown = await c.req.json();
    if (!parsed || typeof parsed !== 'object') throw new Error('Body is not an object');
    body = parsed;
  } catch {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
  }
  if (typeof body.step_up_id !== 'string' || body.step_up_id.length === 0) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
  }

  try {
    const adapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management');
    // Issued before the audit transaction, not inside it: the receipt lives in the challenge
    // store, and the policy read below goes through the settings store, which on a deployment
    // that keeps settings in the Admin database would wait for the transaction's own connection.
    const issued = await issueAdminStepUpReceipt(c.env, {
      stepUpId: body.step_up_id,
      auth,
      isSecondFactorActive: async (adminUserId, secondFactorId, binding) => {
        const factor = await new AdminSecondFactorRepository(adapter).findActive(
          adminUserId,
          secondFactorId
        );
        if (!factor) return false;
        // The receipt is for the tenant being acted on, and so is the list of kinds it accepts.
        const policy = await readAdminStepUpPolicy(c.env, binding.targetTenantId);
        return isAdminSecondFactorKindAllowed(
          factor.kind,
          resolveAdminSecondFactorAllowedKinds(policy.allowedKinds)
        );
      },
      redeemApproval: (binding) => redeemAdminStepUpApproval(c, auth, binding),
    });
    const { approval } = issued.binding;
    // The session ID is the session cookie's value: the record names the session by its digest,
    // like every other admin audit record.
    const session = await adminSessionAuditDigest(issued.binding.sessionId);
    // Where the record commits with the change, a receipt whose record cannot be written is not
    // handed out: the helper throws, and the stored receipt expires unused.
    await runAuditedAdminMutation(c, adapter, async () => ({
      value: undefined,
      audit: {
        action: 'admin.step_up.receipt_issued',
        // Issued on an approval: with the approval's own records, in the tenant acted on.
        ...(approval ? { tenantId: issued.binding.targetTenantId } : {}),
        resourceType: 'admin_session',
        resourceId: session,
        result: 'success' as const,
        metadata: {
          operation: issued.binding.operation,
          level: issued.binding.level,
          target_tenant_id: issued.binding.targetTenantId,
          ...(approval
            ? {
                approval_request_id: approval.requestId,
                approver_id: approval.approverId,
                approval_form: approval.form,
              }
            : {}),
        },
      },
    }));
    return c.json({
      step_up_receipt: issued.receipt,
      expires_at: issued.expiresAt,
      level: issued.level,
    });
  } catch (error) {
    if (error instanceof AdminStepUpError) {
      if (error.code === 'step_up_evidence_required') {
        return c.json(
          {
            error: 'step_up_evidence_required',
            error_description: 'Verify the missing factors, then ask again',
            missing: error.missing ?? [],
          },
          403
        );
      }
      if (error.code === 'step_up_approval_required') {
        return c.json(
          {
            error: error.code,
            error_description: 'Another admin must approve this operation first',
            approval:
              error instanceof AdminStepUpApprovalRequiredError
                ? error.approval
                : { status: 'none', request_id: null, expires_at: null, form: null },
          },
          409
        );
      }
      if (
        error.code === 'step_up_approval_stale' ||
        error.code === 'step_up_approval_not_required'
      ) {
        return c.json({ error: error.code, error_description: error.message }, 409);
      }
      if (error.code === 'step_up_unavailable') {
        return c.json({ error: error.code, error_description: error.message }, 503);
      }
      return c.json(
        { error: 'invalid_step_up', error_description: 'Step-up request was not found' },
        400
      );
    }
    stepUpLog(c).error('Failed to issue a step-up receipt', {
      action: 'admin_step_up_receipt',
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/me/step-up/approvals
 * Body: { step_up_id: string, note?: string }
 */
myStepUpRouter.post('/approvals', async (c) => {
  noStore(c);
  return fileAdminStepUpApproval(c);
});

/** GET /api/admin/me/step-up/approvals/:requestId */
myStepUpRouter.get('/approvals/:requestId', async (c) => {
  noStore(c);
  return showOwnAdminStepUpApproval(c, c.req.param('requestId'));
});

/** POST /api/admin/me/step-up/approvals/:requestId/cancel */
myStepUpRouter.post('/approvals/:requestId/cancel', async (c) => {
  noStore(c);
  return cancelOwnAdminStepUpApproval(c, c.req.param('requestId'));
});
