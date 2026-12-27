/**
 * The admin step-up gate for one operation: what it needs (the catalog, raised by the target
 * tenant's `security.admin_step_up_overrides`) and whether this request meets it.
 *
 * - L1: a fresh passkey on the session. Otherwise 403 `admin_fresh_auth_required`, which the
 *   console answers with an in-session passkey re-authentication.
 * - L2: a receipt in `authrim-step-up-receipt` for exactly this operation, while the second factor
 *   the session verified is still active. Otherwise 403 `step_up_required` with a `step_up_id` to
 *   issue the receipt against.
 * - L3: an L2 receipt that also carries another admin's approval of exactly this operation. Asked
 *   for only where the tenant raised the operation to L3, of the operators its L3 settings cover,
 *   and only while the tenant has another admin whose rank, scope and permission let them approve.
 *   One who only lacks a second factor of an allowed kind counts: the operation waits until they
 *   have one, so narrowing the allowed kinds never lifts L3. An operator the settings leave out
 *   needs L2; so does one with no such admin, once the caller has recorded that
 *   (`AdminStepUpGateHooks`). While a tenant uses L3 for anything, the operations that can take an
 *   approver away or relax this policy need it too (`ADMIN_STEP_UP_APPROVER_PROTECTING`).
 *
 * The level is worked out again on every call and a receipt counts only at the level it was issued
 * for, so an L2 receipt stops working once L3 applies, and the reverse.
 *
 * Only human admin sessions can meet any level. A machine principal goes ahead only with the
 * operation's own exemption permission (`admin:step_up_exempt:<operation>`, by exact name). The
 * platform's `security.admin_step_up_enforced` turns the gate off for a migration, except for
 * the operations that are always enforced. Settings are read strictly: when they cannot be read
 * the operation is refused, never run under a level the tenant may have raised.
 *
 * Shared by every worker that serves the Admin API (ar-management, ar-saml).
 */

import type { Context } from 'hono';
import type { Env } from '../types/env';
import type { AdminAuthContext } from '../types/admin';
import { AdminSecondFactorRepository } from '../repositories/admin/admin-second-factor';
import { requireDedicatedAdminDatabaseAdapter } from './admin-database-adapter';
import { resolveEffectiveSettings } from './effective-settings';
import { markIdempotentResponseRetryable } from '../middleware/idempotency';
import {
  ADMIN_SECOND_FACTOR_ALLOWED_KINDS_KEY,
  ADMIN_STEP_UP_ALWAYS_ENFORCED,
  ADMIN_STEP_UP_ENFORCED_KEY,
  ADMIN_STEP_UP_L3_APPLIES_TO_ROLES_KEY,
  ADMIN_STEP_UP_L3_APPROVER_RANK_KEY,
  ADMIN_STEP_UP_L3_APPROVER_SCOPE_KEY,
  ADMIN_STEP_UP_L3_INCLUDE_TOP_RANK_KEY,
  ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS_KEY,
  ADMIN_STEP_UP_L3_REQUEST_TTL_KEY,
  ADMIN_STEP_UP_L3_USE_WINDOW_KEY,
  ADMIN_STEP_UP_OVERRIDES_KEY,
  ADMIN_STEP_UP_RECEIPT_HEADER,
  AdminStepUpError,
  adminStepUpDisplayList,
  adminStepUpExemptPermission,
  consumeAdminStepUpReceipt,
  createAdminStepUpOperationHash,
  createAdminStepUpRequirement,
  evaluateAdminStepUpEvidence,
  isAdminSecondFactorKindAllowed,
  isAdminStepUpHumanSession,
  maxAdminStepUpLevel,
  resolveAdminSecondFactorAllowedKinds,
  resolveAdminStepUpLevel,
  type AdminStepUpBinding,
  type AdminStepUpLevel,
  type AdminStepUpOperation,
  type AdminStepUpOperationDescriptor,
} from './admin-step-up';
import {
  adminStepUpL3RoleApplies,
  findEligibleAdminStepUpApprovers,
  resolveAdminStepUpL3Policy,
  type AdminStepUpApprovalForm,
} from './admin-step-up-approval';

/** Any worker's Hono context with `adminAuth` set. */
export type AdminStepUpGateContext = Context<
  { Bindings: Env; Variables: { adminAuth?: AdminAuthContext } },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- whatever the route's path is
  any
>;

function refuse(
  c: AdminStepUpGateContext,
  body: Record<string, unknown>,
  status: 403 | 503
): Response {
  c.header('Cache-Control', 'no-store');
  // Nothing was done: a repeat with the same Idempotency-Key (and a receipt or a fresh sign-in)
  // must reach the handler again, not get this refusal back from the idempotency store.
  markIdempotentResponseRetryable(c);
  return c.json(body, status);
}

/** The L1 refusal: the console answers it with an in-session passkey re-authentication. */
export function refuseAdminFreshAuth(c: AdminStepUpGateContext): Response {
  return refuse(
    c,
    {
      error: 'admin_fresh_auth_required',
      error_description: 'Re-authenticate with a passkey to continue',
      fresh_auth_required: true,
      required_level: 'L1',
    },
    403
  );
}

/** Whether the principal holds this exact permission (wildcards do not count). */
function holdsExactly(auth: AdminAuthContext, permission: string): boolean {
  return (
    (auth.permissions ?? []).includes(permission) ||
    (auth.globalPermissions ?? []).includes(permission)
  );
}

/**
 * Whether the second factor the session verified is still active (not revoked since) and of a
 * kind the tenant being acted on allows: a factor whose kind the tenant has since removed from
 * its allowed list no longer counts, even though its row is still there.
 */
async function sessionFactorActive(
  env: Env,
  auth: AdminAuthContext,
  allowedKinds: unknown
): Promise<boolean> {
  if (!auth.secondFactorId) return false;
  const adapter = requireDedicatedAdminDatabaseAdapter(env, 'admin-step-up-gate');
  const factor = await new AdminSecondFactorRepository(adapter).findActive(
    auth.userId,
    auth.secondFactorId
  );
  return (
    factor !== null &&
    isAdminSecondFactorKindAllowed(factor.kind, resolveAdminSecondFactorAllowedKinds(allowedKinds))
  );
}

/** The step-up settings that apply to a tenant: its raised levels and the platform's switch. */
export interface AdminStepUpPolicy {
  overrides: unknown;
  enforced: unknown;
  /** The second-factor strengths the tenant allows for L2 (anything unreadable means hardware). */
  allowedKinds: unknown;
  /** The tenant's L3 settings as stored, by key (`resolveAdminStepUpL3Policy` reads them). */
  l3: Record<string, unknown>;
}

const L3_SETTING_KEYS = [
  ADMIN_STEP_UP_L3_APPLIES_TO_ROLES_KEY,
  ADMIN_STEP_UP_L3_INCLUDE_TOP_RANK_KEY,
  ADMIN_STEP_UP_L3_APPROVER_RANK_KEY,
  ADMIN_STEP_UP_L3_APPROVER_SCOPE_KEY,
  ADMIN_STEP_UP_L3_REQUEST_TTL_KEY,
  ADMIN_STEP_UP_L3_USE_WINDOW_KEY,
  ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS_KEY,
] as const;

/** Reads the step-up policy for a tenant. Throws when the settings cannot be read. */
export async function readAdminStepUpPolicy(
  env: Env,
  tenantId: string
): Promise<AdminStepUpPolicy> {
  // Not from the per-isolate cache: this decides what satisfies L2, so a tightening (a kind taken
  // out of the allowed list, a level raised) applies to the next operation, not a minute later.
  const settings = await resolveEffectiveSettings(env, 'security', { tenantId, fresh: true });
  return {
    overrides: settings[ADMIN_STEP_UP_OVERRIDES_KEY],
    enforced: settings[ADMIN_STEP_UP_ENFORCED_KEY],
    allowedKinds: settings[ADMIN_SECOND_FACTOR_ALLOWED_KINDS_KEY],
    l3: Object.fromEntries(L3_SETTING_KEYS.map((key) => [key, settings[key]])),
  };
}

/**
 * The level the gate asks of a human session for one operation under a policy: L0 when the
 * platform switched enforcement off (except for the operations that are always enforced). Without
 * `actor` an operation raised to L3 is L3; with it, L2 for an operator L3 does not apply to or
 * who has no approver (`approverAvailable` is false only for `fallback_no_approver`).
 */
export function effectiveAdminStepUpLevel(
  operation: AdminStepUpOperation,
  policy: AdminStepUpPolicy,
  actor?: { applies: boolean; approverAvailable: boolean }
): AdminStepUpLevel {
  // Off only when the platform said so in so many words; anything else enforces.
  if (policy.enforced === false && !ADMIN_STEP_UP_ALWAYS_ENFORCED.has(operation)) return 'L0';
  const level = resolveAdminStepUpLevel(operation, policy.overrides);
  return level === 'L3' && actor && !(actor.applies && actor.approverAvailable) ? 'L2' : level;
}

/** The highest level the tenant configured among the operations a request performs. */
function configuredLevel(
  operations: AdminStepUpOperation[],
  overrides: unknown,
  affectsOnlyOperator = false
): AdminStepUpLevel {
  return operations
    .map((operation) => resolveAdminStepUpLevel(operation, overrides, { affectsOnlyOperator }))
    .reduce((highest, next) => maxAdminStepUpLevel(highest, next));
}

export interface AdminStepUpActorResolution {
  /** What this operator must meet. */
  level: AdminStepUpLevel;
  /** What the tenant configured for the operations. */
  configured: AdminStepUpLevel;
  /**
   * Why L3 is or is not asked for: no operation is raised to it, the operator is left out by the
   * tenant's L3 settings, it is required, or no other admin has the rank, scope and permission to
   * approve (`level` is then L2, and whoever acts on it must record that). `required` does not mean
   * someone can approve this minute: those who could may still need an allowed second factor.
   */
  l3: 'not_configured' | 'not_applicable' | 'required' | 'fallback_no_approver';
}

/**
 * The level one operator needs now for everything a request performs. Reads nothing unless an
 * operation is raised to L3; throws when the approvers cannot be looked up. For a human session:
 * the enforcement switch and machine exemptions are the caller's to apply first.
 */
export async function resolveAdminStepUpLevelForActor(
  env: Env,
  input: {
    operations: AdminStepUpOperation[];
    policy: AdminStepUpPolicy;
    auth: AdminAuthContext;
    targetTenantId: string;
    now: number;
    /** The operations are known to touch nobody but this operator (`onlyAffectsAdminId`). */
    affectsOnlyOperator?: boolean;
  }
): Promise<AdminStepUpActorResolution> {
  const configured = configuredLevel(
    input.operations,
    input.policy.overrides,
    input.affectsOnlyOperator
  );
  if (configured !== 'L3') return { level: configured, configured, l3: 'not_configured' };

  const l3Policy = resolveAdminStepUpL3Policy(input.policy.l3);
  // An empty list of roles applies to nobody, whatever the lookup would say.
  if (l3Policy.appliesToRoles !== 'all' && l3Policy.appliesToRoles.size === 0) {
    return { level: 'L2', configured, l3: 'not_applicable' };
  }
  const { approvers, awaitingFactor, operatorIsTop, operatorRoles, truncated } =
    await findEligibleAdminStepUpApprovers(
      requireDedicatedAdminDatabaseAdapter(env, 'admin-step-up-gate'),
      {
        targetTenantId: input.targetTenantId,
        operator: { userId: input.auth.userId },
        policy: l3Policy,
        allowedKinds: input.policy.allowedKinds,
        now: input.now,
      }
    );
  // By the roles the operator holds in the target tenant, which can differ from the session's
  // (those are for the tenant the request was authenticated for).
  if (
    !adminStepUpL3RoleApplies(operatorRoles, l3Policy) ||
    (operatorIsTop && !l3Policy.includeTopRank)
  ) {
    return { level: 'L2', configured, l3: 'not_applicable' };
  }
  // An approver without an allowed second factor is waited for, not passed over. A truncated
  // lookup may have missed the approvers: it never shows that there are none.
  if (approvers.length === 0 && awaitingFactor.length === 0 && !truncated) {
    return { level: 'L2', configured, l3: 'fallback_no_approver' };
  }
  return { level: 'L3', configured, l3: 'required' };
}

/** What the gate says about the approval of an operation it refused for want of an L3 receipt. */
export interface AdminStepUpApprovalState {
  status: 'none' | 'pending' | 'approved';
  request_id: string | null;
  expires_at: number | null;
  form: AdminStepUpApprovalForm | null;
}

/**
 * What the worker serving the Admin API does around L3. Never called below L3, nor for an
 * operator L3 does not apply to. A hook that throws refuses the operation (503).
 */
export interface AdminStepUpGateHooks {
  /**
   * Record that the operation goes ahead on L2 because the tenant has no approver for it (see
   * `AdminStepUpActorResolution.l3`). Called once per
   * operation, on the pass that lets it through (its L2 receipt was just spent), never on the one
   * that asks for the receipt. When it does not answer `true` the operation is refused; without
   * this hook it is refused before anything is asked for.
   */
  onApprovalFallback?(
    c: AdminStepUpGateContext,
    info: {
      operation: AdminStepUpOperation;
      /** Everything the request performs, `operation` first. */
      operations: AdminStepUpOperation[];
      targetTenantId: string;
      operatorId: string;
      configured: 'L3';
    }
  ): Promise<boolean>;
  /**
   * Record that an approval was used, before the operation runs. `binding.approval` names it.
   * Without this hook no L3 receipt is accepted.
   */
  onApprovalUsed?(c: AdminStepUpGateContext, info: { binding: AdminStepUpBinding }): Promise<void>;
  /** The open or approved request for this exact operation, for the refusal's `approval`. */
  findApproval?(
    c: AdminStepUpGateContext,
    binding: AdminStepUpBinding
  ): Promise<AdminStepUpApprovalState>;
}

const NO_APPROVAL: AdminStepUpApprovalState = {
  status: 'none',
  request_id: null,
  expires_at: null,
  form: null,
};

/** What an approver is shown: the operation's own summary, or without one the targets in its hash. */
async function approvalDisplay(
  descriptor: AdminStepUpOperationDescriptor
): Promise<AdminStepUpBinding['display'] | undefined> {
  const { approvalSummary: summary } = descriptor;
  const approvalSummary = typeof summary === 'function' ? await summary() : summary;
  if (approvalSummary && Object.keys(approvalSummary).length > 0) return approvalSummary;
  const targets = [...new Set(descriptor.targetIds ?? [])];
  return targets.length > 0 ? { target: adminStepUpDisplayList(targets) } : undefined;
}

function refuseUnavailable(c: AdminStepUpGateContext, description: string): Response {
  return refuse(c, { error: 'step_up_unavailable', error_description: description }, 503);
}

/**
 * Returns null when the request may go ahead, or the response refusing it. An L2 or L3 receipt is
 * spent here, so call this once, after the request has been validated and just before acting.
 */
export async function requireAdminStepUp(
  c: AdminStepUpGateContext,
  descriptor: AdminStepUpOperationDescriptor,
  now: number = Date.now(),
  hooks: AdminStepUpGateHooks = {}
): Promise<Response | null> {
  const auth = c.get('adminAuth');

  let policy: AdminStepUpPolicy;
  try {
    policy = await readAdminStepUpPolicy(c.env, descriptor.targetTenantId);
  } catch {
    return refuseUnavailable(c, 'The step-up policy could not be read');
  }
  // Every operation the request performs: the highest level among them applies, and each must be
  // exempt (or switched off) for the request to go ahead without a step-up.
  const operations = [...new Set([descriptor.operation, ...(descriptor.alsoCovers ?? [])])];
  const affectsOnlyOperator =
    descriptor.onlyAffectsAdminId !== undefined && descriptor.onlyAffectsAdminId === auth?.userId;
  const configured = configuredLevel(operations, policy.overrides, affectsOnlyOperator);
  const anyAlwaysEnforced = operations.some((operation) =>
    ADMIN_STEP_UP_ALWAYS_ENFORCED.has(operation)
  );

  // Off only when the platform said so in so many words; anything else enforces.
  if (policy.enforced === false && !anyAlwaysEnforced) {
    return null;
  }

  // Nothing the request performs needs a step-up in this tenant: any caller the route let in goes on.
  if (configured === 'L0') return null;

  // Only a machine token can be exempted, never from the operations that guard the policy and
  // the admins' own second factors, and only with the exemption for every operation performed
  // that needs a step-up here.
  if (
    auth?.authMethod === 'machine_access_token' &&
    !anyAlwaysEnforced &&
    operations.every(
      (operation) =>
        resolveAdminStepUpLevel(operation, policy.overrides, { affectsOnlyOperator }) === 'L0' ||
        holdsExactly(auth, adminStepUpExemptPermission(operation))
    )
  ) {
    return null;
  }

  if (!auth || !isAdminStepUpHumanSession(auth) || !auth.sessionTenantId) {
    return refuse(
      c,
      {
        error: 'step_up_human_required',
        error_description: 'This operation needs a signed-in admin',
        required_level: configured,
      },
      403
    );
  }

  let level: AdminStepUpBinding['level'] = configured;
  let fallback = false;
  if (configured === 'L3') {
    try {
      const resolution = await resolveAdminStepUpLevelForActor(c.env, {
        operations,
        policy,
        auth,
        targetTenantId: descriptor.targetTenantId,
        now,
        affectsOnlyOperator,
      });
      fallback = resolution.l3 === 'fallback_no_approver';
      level = resolution.l3 === 'required' ? 'L3' : 'L2';
    } catch {
      return refuseUnavailable(c, 'Whether another admin must approve could not be determined');
    }
    // Known now, before a receipt is asked for or spent.
    if (fallback && !hooks.onApprovalFallback) {
      return refuseUnavailable(c, 'Going ahead without an approver could not be recorded');
    }
  }

  if (level === 'L1') {
    const evidence = evaluateAdminStepUpEvidence(auth, 'L1', now);
    if (evidence.missing.length === 0) return null;
    return refuseAdminFreshAuth(c);
  }

  const alsoCovers = operations.slice(1);
  let display: AdminStepUpBinding['display'];
  if (level === 'L3') {
    try {
      display = await approvalDisplay(descriptor);
    } catch {
      return refuseUnavailable(c, 'What the approver is shown could not be read');
    }
  }
  const binding: AdminStepUpBinding = {
    adminUserId: auth.userId,
    sessionId: auth.sessionId,
    homeTenantId: auth.sessionTenantId,
    targetTenantId: descriptor.targetTenantId,
    level,
    operation: descriptor.operation,
    operationHash: await createAdminStepUpOperationHash(descriptor),
    // Only an approval needs these; an L2 requirement stays as it was.
    ...(display ? { display } : {}),
    ...(level === 'L3' && alsoCovers.length > 0 ? { alsoCovers } : {}),
  };

  const receipt = c.req.header(ADMIN_STEP_UP_RECEIPT_HEADER);
  // A receipt counts only while the factor behind it is: a key revoked after the receipt was
  // issued voids it. Checked before spending it, so a refused receipt is not wasted.
  if (receipt && (await sessionFactorActive(c.env, auth, policy.allowedKinds))) {
    // Known before spending the receipt, and with it the approval.
    if (level === 'L3' && !hooks.onApprovalUsed) {
      return refuseUnavailable(c, 'The use of the approval could not be recorded');
    }
    let accepted = false;
    let consumed: AdminStepUpBinding | null = null;
    try {
      consumed = await consumeAdminStepUpReceipt(c.env, receipt, binding);
      accepted = true;
    } catch (error) {
      if (!(error instanceof AdminStepUpError)) throw error;
      // A spent or mismatched receipt asks for a new one below.
    }
    if (accepted && fallback) {
      let recorded: boolean | undefined;
      try {
        recorded = await hooks.onApprovalFallback?.(c, {
          operation: descriptor.operation,
          operations,
          targetTenantId: descriptor.targetTenantId,
          operatorId: auth.userId,
          configured: 'L3',
        });
      } catch {
        recorded = false;
      }
      if (recorded !== true) {
        return refuseUnavailable(c, 'Going ahead without an approver could not be recorded');
      }
    }
    if (accepted && level !== 'L3') return null;
    if (consumed) {
      try {
        await hooks.onApprovalUsed?.(c, { binding: consumed });
      } catch {
        return refuseUnavailable(c, 'The use of the approval could not be recorded');
      }
      return null;
    }
  }

  let approval: AdminStepUpApprovalState | undefined;
  if (level === 'L3') {
    try {
      approval = (await hooks.findApproval?.(c, binding)) ?? NO_APPROVAL;
    } catch {
      return refuseUnavailable(c, 'The approval of this operation could not be read');
    }
  }

  const requirement = await createAdminStepUpRequirement(c.env, binding, now);
  return refuse(
    c,
    {
      error: 'step_up_required',
      error_description: 'This operation needs a step-up receipt',
      required_level: level,
      step_up_id: requirement.stepUpId,
      expires_at: requirement.expiresAt,
      missing: evaluateAdminStepUpEvidence(auth, level, now).missing,
      ...(approval ? { approval } : {}),
    },
    403
  );
}
