/**
 * The second admin of a step-up L3 operation: who may approve it, and how the approval is stored.
 *
 * An approver is another admin of the target tenant who can sign in to it, holds
 * `admin:approvals:approve`, has a second factor the tenant allows and ranks high enough. Which
 * role assignments count, and what they add up to, is read through the same helpers as session
 * authentication (`middleware/admin-auth.ts`), so nobody can approve on a role that would not
 * let them act.
 *
 * Ranks are role levels in the target tenant, capped at the tenant's own highest (`tenantTop`): a
 * platform admin working in a tenant ranks with its top admins, not above them. Every level is
 * read from the database, the operator's too, never from a request.
 *
 * The approval is one `approval_requests` row with one step, bound to the operation hash, the
 * target tenant and the operator. The operator's session is not in it: its ID is the session
 * cookie's value.
 */

import type { DatabaseAdapter } from '../db/adapter';
import { chunkForBoundParameters, sqlPlaceholders } from '../db/bound-parameters';
import {
  DEFAULT_ADMIN_SIGN_IN_ROLES,
  applicableAdminRoleAssignmentSql,
  resolveAdminRoleGrants,
  type AdminAuthRoleRow,
} from '../middleware/admin-auth';
import type {
  ApprovalRequestCancellation,
  StepUpRequestRow,
} from '../repositories/admin/admin-approval-request';
import { AdminSecondFactorRepository } from '../repositories/admin/admin-second-factor';
import type { AdminAuthContext } from '../types/admin';
import { ADMIN_PERMISSIONS, hasAdminPermission } from '../types/admin-user';
import type {
  ApprovalRequestApprovalCreateInput,
  ApprovalRequestCreateInput,
  ApprovalRequestStatus,
} from '../types/approval';
import { SECURITY_DEFAULTS, SECURITY_SETTINGS_META } from '../types/settings/security';
import { canonicalizeApprovalScope, generateInvestigationId } from './approval-governance';
import {
  ADMIN_STEP_UP_L3_APPLIES_TO_ROLES_KEY,
  ADMIN_STEP_UP_L3_APPROVER_RANK_KEY,
  ADMIN_STEP_UP_L3_APPROVER_SCOPE_KEY,
  ADMIN_STEP_UP_L3_INCLUDE_TOP_RANK_KEY,
  ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS_KEY,
  ADMIN_STEP_UP_L3_REQUEST_TTL_KEY,
  ADMIN_STEP_UP_L3_USE_WINDOW_KEY,
  adminStepUpL3AppliesToRolesProblem,
  isAdminSecondFactorKindAllowed,
  isAdminStepUpOperation,
  resolveAdminSecondFactorAllowedKinds,
  type AdminStepUpBinding,
  type AdminStepUpOperation,
} from './admin-step-up';

export const ADMIN_STEP_UP_APPROVAL_SURFACE = 'admin_step_up';
export const ADMIN_STEP_UP_APPROVAL_RESOURCE_CLASS = 'admin_step_up_operation';
export const ADMIN_STEP_UP_APPROVAL_PRESET = 'admin_step_up_l3';
export const ADMIN_STEP_UP_APPROVAL_REFERENCE_SYSTEM = 'admin_step_up_operation_hash';
export const ADMIN_STEP_UP_APPROVAL_STEP_KEY = 'second_admin';

const REASON_CODE = 'admin_step_up_l3';
const RELATION_SOURCE = 'admin_hierarchy';
const PROOF_METHOD = 'admin_step_up_l2';

/** `escalation`: the approver ranks higher than the operator; `peer`: they rank the same. */
export type AdminStepUpApprovalForm = 'escalation' | 'peer';
/** How an approver proves who they are: their own session with fresh L2 evidence. */
export type AdminStepUpApprovalProofMethod = 'admin_step_up_l2';

// =============================================================================
// Policy
// =============================================================================

export interface AdminStepUpL3Policy {
  appliesToRoles: 'all' | ReadonlySet<string>;
  includeTopRank: boolean;
  approverRank: 'higher_only' | 'peers_allowed';
  approverScope: 'tenant' | 'operator_groups';
  requestTtlSeconds: number;
  useWindowSeconds: number;
  maxOpenRequests: number;
}

function integerSetting(
  settings: Record<string, unknown>,
  key:
    | typeof ADMIN_STEP_UP_L3_REQUEST_TTL_KEY
    | typeof ADMIN_STEP_UP_L3_USE_WINDOW_KEY
    | typeof ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS_KEY
): number {
  const value = settings[key];
  const { min, max } = SECURITY_SETTINGS_META[key];
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= (min ?? 1) &&
    value <= (max ?? SECURITY_DEFAULTS[key])
    ? value
    : SECURITY_DEFAULTS[key];
}

/** The L3 policy in a tenant's effective settings. Anything unreadable counts as its default. */
export function resolveAdminStepUpL3Policy(settings: Record<string, unknown>): AdminStepUpL3Policy {
  const roles = settings[ADMIN_STEP_UP_L3_APPLIES_TO_ROLES_KEY];
  return {
    appliesToRoles:
      adminStepUpL3AppliesToRolesProblem(roles) !== null || (roles as string[]).includes('*')
        ? 'all'
        : new Set(roles as string[]),
    includeTopRank: settings[ADMIN_STEP_UP_L3_INCLUDE_TOP_RANK_KEY] === true,
    approverRank:
      settings[ADMIN_STEP_UP_L3_APPROVER_RANK_KEY] === 'peers_allowed'
        ? 'peers_allowed'
        : 'higher_only',
    approverScope:
      settings[ADMIN_STEP_UP_L3_APPROVER_SCOPE_KEY] === 'operator_groups'
        ? 'operator_groups'
        : 'tenant',
    requestTtlSeconds: integerSetting(settings, ADMIN_STEP_UP_L3_REQUEST_TTL_KEY),
    useWindowSeconds: integerSetting(settings, ADMIN_STEP_UP_L3_USE_WINDOW_KEY),
    maxOpenRequests: integerSetting(settings, ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS_KEY),
  };
}

/**
 * Whether L3 applies to an operator holding these roles in the target tenant (`operatorRoles` of
 * the approver lookup, never the session's own list: that one is for the tenant the request was
 * authenticated for). Only the role part: an operator of the tenant's top rank is also left out
 * unless `includeTopRank` (see `operatorIsTop`).
 */
export function adminStepUpL3RoleApplies(
  operatorRoles: readonly string[],
  policy: AdminStepUpL3Policy
): boolean {
  const { appliesToRoles } = policy;
  return appliesToRoles === 'all' || operatorRoles.some((role) => appliesToRoles.has(role));
}

// =============================================================================
// Who may approve
// =============================================================================

export interface AdminStepUpApproverCandidate {
  adminUserId: string;
  /** The highest role level the admin holds in the target tenant, not yet capped. */
  level: number;
  /** Holds a role assigned for the target tenant, not only platform-wide ones. */
  tenantScoped: boolean;
  groupIds: readonly string[];
  canApprove: boolean;
  hasAllowedSecondFactor: boolean;
}

export interface ClassifyAdminStepUpApproverInput {
  operatorId: string;
  operatorLevel: number;
  operatorGroupIds: readonly string[];
  /** The highest level among the tenant's own admins. */
  tenantTop: number;
  candidate: AdminStepUpApproverCandidate;
  policy: AdminStepUpL3Policy;
}

/** Why an admin may not approve. `scope`: not an admin of the tenant, or outside the range. */
export type AdminStepUpApproverRefusal = 'self' | 'rank' | 'scope' | 'permission' | 'second_factor';

export type AdminStepUpApproverVerdict =
  | { form: AdminStepUpApprovalForm; refusal: null }
  | { form: null; refusal: AdminStepUpApproverRefusal };

/** Whether a candidate may approve the operator's operation, and as what, or why not. */
export function explainAdminStepUpApprover(
  input: ClassifyAdminStepUpApproverInput
): AdminStepUpApproverVerdict {
  const { candidate, policy, tenantTop } = input;
  const refuse = (refusal: AdminStepUpApproverRefusal): AdminStepUpApproverVerdict => ({
    form: null,
    refusal,
  });
  if (candidate.adminUserId === input.operatorId) return refuse('self');
  if (!candidate.tenantScoped) return refuse('scope');
  if (!candidate.canApprove) return refuse('permission');

  const operatorRank = Math.min(input.operatorLevel, tenantTop);
  const rank = Math.min(candidate.level, tenantTop);
  let form: AdminStepUpApprovalForm;
  if (rank > operatorRank) {
    form = 'escalation';
  } else if (
    rank === operatorRank &&
    // Nobody ranks above the tenant's top, so there a peer is the only second person there is.
    (policy.approverRank === 'peers_allowed' || operatorRank === tenantTop)
  ) {
    form = 'peer';
  } else {
    return refuse('rank');
  }

  if (
    policy.approverScope === 'operator_groups' &&
    rank !== tenantTop &&
    !candidate.groupIds.some((id) => input.operatorGroupIds.includes(id))
  ) {
    return refuse('scope');
  }
  if (!candidate.hasAllowedSecondFactor) return refuse('second_factor');
  return { form, refusal: null };
}

/** The form an approval by this candidate would take, or null when they may not approve. */
export function classifyAdminStepUpApprover(
  input: ClassifyAdminStepUpApproverInput
): AdminStepUpApprovalForm | null {
  return explainAdminStepUpApprover(input).form;
}

/** The most role assignments read when looking for approvers in a tenant. */
export const ADMIN_STEP_UP_APPROVER_ROW_LIMIT = 500;

/** The assignments of active admins that count in the target tenant (three parameters). */
const APPLICABLE_ASSIGNMENTS_SQL = `FROM admin_effective_role_assignments ra
       JOIN admin_roles r ON ra.admin_role_id = r.id
       JOIN admin_users au ON au.id = ra.admin_user_id AND au.tenant_id = ra.tenant_id
      WHERE au.is_active = 1
        AND au.status = 'active'
        AND ${applicableAdminRoleAssignmentSql('au.tenant_id')}`;

interface AssignmentRow extends AdminAuthRoleRow {
  admin_user_id: string;
  home_tenant_id: string;
  has_tenant_scope: number;
}

interface RankedAdmin {
  adminUserId: string;
  level: number;
  tenantScoped: boolean;
  canApprove: boolean;
}

interface LookupInput {
  targetTenantId: string;
  now: number;
}

/** The applicable assignments of the given admins, or of every admin up to `limit` rows. */
async function readAssignments(
  adapter: DatabaseAdapter,
  input: LookupInput,
  selection: { adminUserIds: readonly string[] } | { limit: number }
): Promise<AssignmentRow[]> {
  const byId = 'adminUserIds' in selection;
  return adapter.query<AssignmentRow>(
    `SELECT au.id AS admin_user_id,
            au.tenant_id AS home_tenant_id,
            r.id AS id,
            r.name AS name,
            r.permissions_json AS permissions_json,
            COALESCE(r.hierarchy_level, 0) AS hierarchy_level,
            r.inherits_from AS inherits_from,
            MAX(CASE WHEN ra.scope_type = 'global' THEN 1 ELSE 0 END) AS has_global_scope,
            MAX(CASE WHEN ra.scope_type = 'tenant' THEN 1 ELSE 0 END) AS has_tenant_scope
       ${APPLICABLE_ASSIGNMENTS_SQL}
        ${byId ? `AND au.id IN (${sqlPlaceholders(selection.adminUserIds.length)})` : ''}
      GROUP BY au.id, au.tenant_id, r.id, r.name, r.permissions_json, r.hierarchy_level,
               r.inherits_from
      ORDER BY COALESCE(r.hierarchy_level, 0) DESC, au.id, r.id
      ${byId ? '' : 'LIMIT ?'}`,
    [
      input.targetTenantId,
      input.targetTenantId,
      input.now,
      ...(byId ? selection.adminUserIds : [selection.limit]),
    ]
  );
}

/** Every role of each home tenant and the built-in ones: what the inheritance walk looks in. */
async function readRolesByHomeTenant(
  adapter: DatabaseAdapter,
  homeTenantIds: readonly string[]
): Promise<Map<string, Map<string, AdminAuthRoleRow>>> {
  const byTenant = new Map<string, Map<string, AdminAuthRoleRow>>();
  for (const ids of chunkForBoundParameters(homeTenantIds)) {
    const rows = await adapter.query<
      AdminAuthRoleRow & { tenant_id: string; is_system: number | string | null }
    >(
      `SELECT id, tenant_id, is_system, name, permissions_json, hierarchy_level, inherits_from
         FROM admin_roles
        WHERE tenant_id IN (${sqlPlaceholders(ids.length)})
           OR (tenant_id = 'default' AND is_system = 1)`,
      ids
    );
    for (const id of ids) {
      byTenant.set(
        id,
        new Map(
          rows
            .filter(
              (row) =>
                row.tenant_id === id || (row.tenant_id === 'default' && Number(row.is_system) === 1)
            )
            .map((row) => [row.id, row])
        )
      );
    }
  }
  return byTenant;
}

/**
 * What the assignments make of each admin. Left out, as session authentication would refuse
 * them: an admin with none of the roles that may sign in, and one of another tenant without a
 * platform-wide role.
 */
async function rankAdmins(
  adapter: DatabaseAdapter,
  input: LookupInput,
  rows: readonly AssignmentRow[]
): Promise<Map<string, RankedAdmin>> {
  const byAdmin = new Map<string, AssignmentRow[]>();
  for (const row of rows) {
    const known = byAdmin.get(row.admin_user_id);
    if (known) known.push(row);
    else byAdmin.set(row.admin_user_id, [row]);
  }
  const roles = await readRolesByHomeTenant(adapter, [
    ...new Set(rows.map((row) => row.home_tenant_id)),
  ]);
  const admins = new Map<string, RankedAdmin>();
  for (const [adminUserId, assigned] of byAdmin) {
    const homeTenantId = assigned[0].home_tenant_id;
    const grants = resolveAdminRoleGrants(
      assigned,
      roles.get(homeTenantId) ?? new Map<string, AdminAuthRoleRow>()
    );
    if (!grants.roles.some((role) => DEFAULT_ADMIN_SIGN_IN_ROLES.includes(role))) continue;
    if (homeTenantId !== input.targetTenantId && !grants.hasGlobalScope) continue;
    admins.set(adminUserId, {
      adminUserId,
      level: grants.hierarchyLevel,
      tenantScoped: assigned.some((row) => Number(row.has_tenant_scope) > 0),
      canApprove: hasAdminPermission(
        Array.from(grants.permissions),
        ADMIN_PERMISSIONS.APPROVALS_APPROVE
      ),
    });
  }
  return admins;
}

/** Every admin who can act in the tenant with their level, uncapped (see `rankedAdminsParams`). */
const RANKED_ADMINS_SQL = `FROM (
         SELECT au.id AS admin_user_id,
                au.tenant_id AS home_tenant_id,
                MAX(COALESCE(r.hierarchy_level, 0)) AS admin_level,
                MAX(CASE WHEN ra.scope_type = 'global' THEN 1 ELSE 0 END) AS global_scoped,
                MAX(CASE WHEN ra.scope_type = 'tenant' THEN 1 ELSE 0 END) AS tenant_scoped,
                MAX(CASE WHEN r.name IN (${sqlPlaceholders(DEFAULT_ADMIN_SIGN_IN_ROLES.length)})
                         THEN 1 ELSE 0 END) AS may_sign_in
           ${APPLICABLE_ASSIGNMENTS_SQL}
          GROUP BY au.id, au.tenant_id
       ) ranked
      WHERE may_sign_in = 1 AND (home_tenant_id = ? OR global_scoped = 1)`;

function rankedAdminsParams(input: LookupInput): unknown[] {
  return [
    ...DEFAULT_ADMIN_SIGN_IN_ROLES,
    input.targetTenantId,
    input.targetTenantId,
    input.now,
    input.targetTenantId,
  ];
}

/**
 * The highest level among the admins with a role in the tenant itself, or among all who can act
 * in it when there are none (`ownAdmins` false). Computed over every admin whatever the row limit:
 * too low a top would let an operator pass for the tenant's highest rank.
 */
async function readTenantTop(
  adapter: DatabaseAdapter,
  input: LookupInput
): Promise<{ tenantTop: number; ownAdmins: boolean }> {
  const row = await adapter.queryOne<{
    tenant_top: number | string | null;
    any_top: number | string | null;
  }>(
    `SELECT MAX(CASE WHEN tenant_scoped = 1 THEN admin_level END) AS tenant_top,
            MAX(admin_level) AS any_top
       ${RANKED_ADMINS_SQL}`,
    rankedAdminsParams(input)
  );
  const own = row?.tenant_top ?? null;
  return { tenantTop: Number(own ?? row?.any_top ?? 0), ownAdmins: own !== null };
}

/**
 * The admins of the tenant's highest rank, at most `limit` of them in ID order: those with a role
 * in the tenant itself, or all who can act in it when it has none of its own. Whether they may
 * approve is not looked at. Throws when the database cannot be read.
 */
export async function listAdminStepUpTenantTopAdmins(
  adapter: DatabaseAdapter,
  input: { targetTenantId: string; now: number; limit: number }
): Promise<string[]> {
  const { tenantTop, ownAdmins } = await readTenantTop(adapter, input);
  const rows = await adapter.query<{ admin_user_id: string }>(
    `SELECT admin_user_id
       ${RANKED_ADMINS_SQL}
        AND admin_level = ?
        ${ownAdmins ? 'AND tenant_scoped = 1' : ''}
      ORDER BY admin_user_id
      LIMIT ?`,
    [
      ...rankedAdminsParams(input),
      tenantTop,
      Math.max(1, Math.min(input.limit, ADMIN_STEP_UP_APPROVER_ROW_LIMIT)),
    ]
  );
  return rows.map((row) => row.admin_user_id);
}

/** For each of the given admins, the target tenant's groups they share with the operator. */
async function readSharedGroups(
  adapter: DatabaseAdapter,
  targetTenantId: string,
  operatorId: string,
  adminUserIds: readonly string[]
): Promise<Map<string, string[]>> {
  const shared = new Map<string, string[]>();
  for (const ids of chunkForBoundParameters(adminUserIds, 2)) {
    const rows = await adapter.query<{ admin_user_id: string; admin_group_id: string }>(
      `SELECT m.admin_user_id AS admin_user_id, m.admin_group_id AS admin_group_id
         FROM admin_group_members o
         JOIN admin_groups grp ON grp.id = o.admin_group_id AND grp.tenant_id = o.tenant_id
         JOIN admin_group_members m
           ON m.admin_group_id = grp.id AND m.tenant_id = grp.tenant_id
        WHERE o.admin_user_id = ? AND o.tenant_id = ?
          AND m.admin_user_id IN (${sqlPlaceholders(ids.length)})`,
      [operatorId, targetTenantId, ...ids]
    );
    for (const row of rows) {
      shared.set(row.admin_user_id, [...(shared.get(row.admin_user_id) ?? []), row.admin_group_id]);
    }
  }
  return shared;
}

export interface FindEligibleAdminStepUpApproversInput {
  targetTenantId: string;
  /** Only the ID is read: the operator's level comes from the database. */
  operator: Pick<AdminAuthContext, 'userId'>;
  policy: AdminStepUpL3Policy;
  /** The raw `security.admin_second_factor_allowed_kinds` of the target tenant. */
  allowedKinds: unknown;
  now: number;
}

/** An admin and the form their approval takes. */
export interface AdminStepUpApproverEntry {
  adminUserId: string;
  form: AdminStepUpApprovalForm;
}

interface Judgement {
  verdicts: Map<string, AdminStepUpApproverVerdict>;
  /** Those refused for their second factor alone, with the form their approval would take. */
  awaitingFactor: AdminStepUpApproverEntry[];
  tenantTop: number;
  operatorRank: number;
  operatorIsTop: boolean;
}

/** Judges the candidates, reading groups and second factors only for those still in question. */
async function judgeCandidates(
  adapter: DatabaseAdapter,
  input: FindEligibleAdminStepUpApproversInput,
  operator: RankedAdmin | undefined,
  candidates: readonly RankedAdmin[]
): Promise<Judgement> {
  const operatorId = input.operator.userId;
  const { tenantTop } = await readTenantTop(adapter, input);
  const operatorLevel = operator?.level ?? 0;

  const judge = (
    candidate: RankedAdmin,
    policy: AdminStepUpL3Policy,
    groupIds: readonly string[],
    hasAllowedSecondFactor: boolean
  ) =>
    explainAdminStepUpApprover({
      operatorId,
      operatorLevel,
      // Only shared groups are read, so what the candidate has of them the operator has too.
      operatorGroupIds: groupIds,
      tenantTop,
      candidate: { ...candidate, groupIds, hasAllowedSecondFactor },
      policy,
    });

  // First what the roles alone decide, with the group range and the second factor taken as met.
  const inQuestion = candidates
    .filter(
      (candidate) =>
        judge(candidate, { ...input.policy, approverScope: 'tenant' }, [], true).form !== null
    )
    .map((candidate) => candidate.adminUserId);
  const sharedGroups =
    input.policy.approverScope === 'operator_groups' && inQuestion.length > 0
      ? await readSharedGroups(adapter, input.targetTenantId, operatorId, inQuestion)
      : new Map<string, string[]>();
  const kinds = await new AdminSecondFactorRepository(adapter).listActiveKindsByUsers(inQuestion);
  const allowed = resolveAdminSecondFactorAllowedKinds(input.allowedKinds);

  const verdicts = new Map<string, AdminStepUpApproverVerdict>();
  const awaitingFactor: AdminStepUpApproverEntry[] = [];
  for (const candidate of candidates) {
    const { adminUserId } = candidate;
    const groupIds = sharedGroups.get(adminUserId) ?? [];
    const verdict = judge(
      candidate,
      input.policy,
      groupIds,
      (kinds.get(adminUserId) ?? []).some((kind) => isAdminSecondFactorKindAllowed(kind, allowed))
    );
    verdicts.set(adminUserId, verdict);
    if (verdict.refusal === 'second_factor') {
      const { form } = judge(candidate, input.policy, groupIds, true);
      if (form !== null) awaitingFactor.push({ adminUserId, form });
    }
  }

  return {
    verdicts,
    awaitingFactor,
    tenantTop,
    operatorRank: Math.min(operatorLevel, tenantTop),
    // An operator with no standing in the tenant is never its top, whatever the top is.
    operatorIsTop: operator !== undefined && operatorLevel >= tenantTop,
  };
}

/**
 * The admins who may approve the operator's operation now (`approvers`), and those who meet every
 * condition except an active second factor of a kind the tenant allows (`awaitingFactor`). The
 * latter may not approve until they have one, but they are approvers the tenant has: only when both
 * lists are empty is there nobody to wait for. Otherwise narrowing the allowed kinds, which needs
 * no step-up, would do away with the second admin.
 *
 * At most `limit` role assignments are read (highest level first); when there are more,
 * `truncated` is set, both lists may be incomplete, and the caller must take it that an approver
 * exists even if they are empty.
 * `tenantTop`, `operatorRank`, `operatorIsTop` and `operatorRoles` (the names of the roles assigned
 * to the operator that count in the target tenant) are exact either way.
 *
 * To judge one known admin use `evaluateAdminStepUpApprover`: absence from a truncated list says
 * nothing. Throws when the database cannot be read.
 */
export async function findEligibleAdminStepUpApprovers(
  adapter: DatabaseAdapter,
  input: FindEligibleAdminStepUpApproversInput & { limit?: number }
): Promise<{
  approvers: AdminStepUpApproverEntry[];
  awaitingFactor: AdminStepUpApproverEntry[];
  tenantTop: number;
  operatorRank: number;
  operatorIsTop: boolean;
  operatorRoles: string[];
  truncated: boolean;
}> {
  const limit = Math.max(
    1,
    Math.min(input.limit ?? ADMIN_STEP_UP_APPROVER_ROW_LIMIT, ADMIN_STEP_UP_APPROVER_ROW_LIMIT)
  );
  const rows = await readAssignments(adapter, input, { limit: limit + 1 });
  const truncated = rows.length > limit;
  const admins = await rankAdmins(adapter, input, rows.slice(0, limit));
  const operatorId = input.operator.userId;
  // Past the limit some of the operator's own rows may be among those not read.
  const operatorRows = truncated
    ? await readAssignments(adapter, input, { adminUserIds: [operatorId] })
    : rows.filter((row) => row.admin_user_id === operatorId);
  const operator = truncated
    ? (await rankAdmins(adapter, input, operatorRows)).get(operatorId)
    : admins.get(operatorId);

  const { verdicts, awaitingFactor, tenantTop, operatorRank, operatorIsTop } =
    await judgeCandidates(adapter, input, operator, [...admins.values()]);
  const approvers: AdminStepUpApproverEntry[] = [];
  for (const [adminUserId, verdict] of verdicts) {
    if (verdict.form !== null) approvers.push({ adminUserId, form: verdict.form });
  }
  return {
    approvers,
    awaitingFactor,
    tenantTop,
    operatorRank,
    operatorIsTop,
    operatorRoles: [...new Set(operatorRows.map((row) => row.name))],
    truncated,
  };
}

/**
 * Whether one admin may approve the operator's operation now, and as what, or why not. Reads that
 * admin's own assignments, so it is exact in a tenant of any size.
 */
export async function evaluateAdminStepUpApprover(
  adapter: DatabaseAdapter,
  input: FindEligibleAdminStepUpApproversInput & { approverId: string }
): Promise<AdminStepUpApproverVerdict & { approverRank: number; operatorRank: number }> {
  const operatorId = input.operator.userId;
  const admins = await rankAdmins(
    adapter,
    input,
    await readAssignments(adapter, input, {
      adminUserIds: [...new Set([operatorId, input.approverId])],
    })
  );
  const approver = admins.get(input.approverId);
  const { verdicts, tenantTop, operatorRank } = await judgeCandidates(
    adapter,
    input,
    admins.get(operatorId),
    approver ? [approver] : []
  );
  const verdict: AdminStepUpApproverVerdict = verdicts.get(input.approverId) ?? {
    form: null,
    refusal: input.approverId === operatorId ? 'self' : 'scope',
  };
  return { ...verdict, approverRank: Math.min(approver?.level ?? 0, tenantTop), operatorRank };
}

// =============================================================================
// The stored request
// =============================================================================

type Display = Record<string, string | number | boolean>;

export interface BuildAdminStepUpApprovalRequestInput {
  /** What the operator wants to do. The session ID in a binding is never read or stored. */
  binding: Omit<AdminStepUpBinding, 'sessionId' | 'level' | 'approval'>;
  alsoCovers?: readonly AdminStepUpOperation[];
  /** `operatorRank` from the eligibility lookup. */
  operatorRank: number;
  policy: AdminStepUpL3Policy;
  note?: string | null;
  now: number;
}

/**
 * The request row and its one pending step, for
 * `ApprovalRequestRepository.prepareStepUpApprovalRequest`.
 * The step names no approver: whoever is eligible when they decide may decide it.
 */
export function buildAdminStepUpApprovalRequest(input: BuildAdminStepUpApprovalRequestInput): {
  request: ApprovalRequestCreateInput;
  steps: Array<Omit<ApprovalRequestApprovalCreateInput, 'approval_request_id'>>;
} {
  const { binding, policy, now } = input;
  const expiresAt = now + policy.requestTtlSeconds * 1000;
  const scope = canonicalizeApprovalScope({
    version: 1,
    surface: ADMIN_STEP_UP_APPROVAL_SURFACE,
    action: binding.operation,
    tenant_id: binding.targetTenantId,
    resource_class: ADMIN_STEP_UP_APPROVAL_RESOURCE_CLASS,
    resource_ids: [binding.operationHash],
    attributes: {
      operation_hash: binding.operationHash,
      home_tenant_id: binding.homeTenantId,
      also_covers: [...new Set(input.alsoCovers ?? [])].sort(),
      operator_level: input.operatorRank,
      display: { ...(binding.display ?? {}) },
      policy: { approver_rank: policy.approverRank, approver_scope: policy.approverScope },
    },
  });
  return {
    request: {
      tenant_id: binding.targetTenantId,
      investigation_id: generateInvestigationId(),
      requester_subject_type: 'admin_user',
      requester_subject_id: binding.adminUserId,
      target_subject_type: 'tenant_resource',
      target_subject_id: binding.targetTenantId,
      request_surface: ADMIN_STEP_UP_APPROVAL_SURFACE,
      requested_action: binding.operation,
      redaction_level: 'summary_only',
      status: 'pending',
      scope_json: scope.normalized,
      scope_canonical: scope.canonical,
      reason_code: REASON_CODE,
      reason_note: input.note?.trim() || null,
      reference: { system: ADMIN_STEP_UP_APPROVAL_REFERENCE_SYSTEM, id: binding.operationHash },
      policy_preset: ADMIN_STEP_UP_APPROVAL_PRESET,
      requested_at: now,
      expires_at: expiresAt,
    },
    steps: [
      {
        step_key: ADMIN_STEP_UP_APPROVAL_STEP_KEY,
        side: 'admin_operator',
        subject_type: 'admin_user',
        subject_id: null,
        status: 'pending',
        requested_at: now,
        expires_at: expiresAt,
      },
    ],
  };
}

/** A step-up approval request as its row says it, checked. */
export interface AdminStepUpApprovalFacts {
  requestId: string;
  publicRequestId: string;
  targetTenantId: string;
  operation: AdminStepUpOperation;
  operationHash: string;
  alsoCovers: AdminStepUpOperation[];
  operatorId: string;
  operatorHomeTenantId: string;
  /** The operator's rank when the request was filed. */
  operatorLevel: number;
  display: Display;
  /** The approver rules when the request was filed. A decision goes by the current ones. */
  policy: Pick<AdminStepUpL3Policy, 'approverRank' | 'approverScope'>;
  note: string | null;
  /** The state of the request and of its step, which are the same. Expiry is not in it. */
  status: Exclude<ApprovalRequestStatus, 'partially_approved'>;
  stepId: string;
  /** Who decided it (approved or denied), as what, and their rank then. */
  approverId: string | null;
  approverLevel: number | null;
  form: AdminStepUpApprovalForm | null;
  /** How the approver proved who they are; null for a denial, which asks for no proof. */
  method: AdminStepUpApprovalProofMethod | null;
  /**
   * The second factor the approver's session had verified when they approved. Null for anything but
   * an approval; an approval without it cannot be used. Server-side only: never in a response.
   */
  approverFactorId: string | null;
  requestedAt: number;
  expiresAt: number;
  decidedAt: number | null;
  usedAt: number | null;
}

function parseObject(value: string): Record<string, unknown> | null {
  const parsed = parseJson(value);
  return isObject(parsed) ? parsed : null;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isDisplay(value: unknown): value is Display {
  return (
    isObject(value) &&
    Object.values(value).every((entry) => ['string', 'number', 'boolean'].includes(typeof entry))
  );
}

function isForm(value: unknown): value is AdminStepUpApprovalForm {
  return value === 'escalation' || value === 'peer';
}

const STATUSES: readonly string[] = ['pending', 'approved', 'denied', 'expired', 'cancelled'];

/** The one step of a request, or null when there is not exactly one of the expected shape. */
function singleStep(approvalsJson: string): Record<string, unknown> | null {
  const steps = parseJson(approvalsJson);
  if (!Array.isArray(steps) || steps.length !== 1) return null;
  const step = steps[0] as unknown;
  return isObject(step) &&
    isText(step.id) &&
    step.step_key === ADMIN_STEP_UP_APPROVAL_STEP_KEY &&
    step.side === 'admin_operator' &&
    step.subject_type === 'admin_user'
    ? step
    : null;
}

/**
 * The facts of a stored step-up request, or null when the row is not a well-formed one: its
 * columns, scope and step must agree, and an approval must name another admin and how they
 * proved who they are. Expiry and the use window are for the caller to check.
 */
export function readAdminStepUpApproval(row: StepUpRequestRow): AdminStepUpApprovalFacts | null {
  const scope = parseObject(row.scope_json);
  const attributes = scope?.attributes;
  const step = singleStep(row.approvals_json);
  if (!scope || !isObject(attributes) || !step) return null;

  const operation = row.requested_action;
  const operationHash = row.reference_value;
  const resourceIds = scope.resource_ids;
  if (
    row.request_surface !== ADMIN_STEP_UP_APPROVAL_SURFACE ||
    row.policy_preset !== ADMIN_STEP_UP_APPROVAL_PRESET ||
    row.reference_system !== ADMIN_STEP_UP_APPROVAL_REFERENCE_SYSTEM ||
    row.requester_subject_type !== 'admin_user' ||
    !isText(row.requester_subject_id) ||
    row.target_subject_type !== 'tenant_resource' ||
    row.target_subject_id !== row.tenant_id ||
    !isAdminStepUpOperation(operation) ||
    !isText(operationHash) ||
    scope.version !== 1 ||
    scope.surface !== ADMIN_STEP_UP_APPROVAL_SURFACE ||
    scope.action !== operation ||
    scope.tenant_id !== row.tenant_id ||
    scope.resource_class !== ADMIN_STEP_UP_APPROVAL_RESOURCE_CLASS ||
    !Array.isArray(resourceIds) ||
    resourceIds.length !== 1 ||
    resourceIds[0] !== operationHash ||
    attributes.operation_hash !== operationHash ||
    !isNumber(row.requested_at) ||
    !isNumber(row.expires_at)
  ) {
    return null;
  }

  const { home_tenant_id: homeTenantId, operator_level: operatorLevel, display } = attributes;
  const alsoCovers = attributes.also_covers;
  const policy = attributes.policy;
  if (
    !isText(homeTenantId) ||
    !isNumber(operatorLevel) ||
    !isDisplay(display) ||
    !Array.isArray(alsoCovers) ||
    !alsoCovers.every(
      (entry): entry is AdminStepUpOperation =>
        typeof entry === 'string' && isAdminStepUpOperation(entry)
    ) ||
    !isObject(policy) ||
    (policy.approver_rank !== 'higher_only' && policy.approver_rank !== 'peers_allowed') ||
    (policy.approver_scope !== 'tenant' && policy.approver_scope !== 'operator_groups')
  ) {
    return null;
  }

  // The request's state and its only step's are written together; a row where they differ was
  // not decided here.
  if (!STATUSES.includes(row.status) || step.status !== row.status) return null;
  const status = row.status as AdminStepUpApprovalFacts['status'];
  const approverId = step.subject_id ?? null;
  const approverLevel = step.approver_level ?? null;
  const form = step.relation_type ?? null;
  const method = step.method ?? null;
  const approverFactorId = step.approver_factor_id ?? null;
  const usedAt = step.used_at ?? null;
  const decidedAt = row.decided_at ?? null;
  if (
    (approverId !== null && (!isText(approverId) || approverId === row.requester_subject_id)) ||
    (approverLevel !== null && !isNumber(approverLevel)) ||
    (form !== null && !isForm(form)) ||
    (method !== null && method !== PROOF_METHOD) ||
    (approverFactorId !== null && !isText(approverFactorId)) ||
    (usedAt !== null && !isNumber(usedAt)) ||
    (decidedAt !== null && !isNumber(decidedAt))
  ) {
    return null;
  }
  if (
    status === 'pending' &&
    (approverId !== null || approverFactorId !== null || usedAt !== null || decidedAt !== null)
  ) {
    return null;
  }
  if (
    status === 'approved' &&
    (approverId === null ||
      approverLevel === null ||
      form === null ||
      method === null ||
      decidedAt === null ||
      step.relation_source !== RELATION_SOURCE)
  ) {
    return null;
  }

  return {
    requestId: row.id,
    publicRequestId: row.public_request_id,
    targetTenantId: row.tenant_id,
    operation,
    operationHash,
    alsoCovers,
    operatorId: row.requester_subject_id,
    operatorHomeTenantId: homeTenantId,
    operatorLevel,
    display,
    policy: { approverRank: policy.approver_rank, approverScope: policy.approver_scope },
    note: row.reason_note,
    status,
    stepId: step.id as string,
    approverId,
    approverLevel,
    form,
    method,
    approverFactorId,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt,
    usedAt,
  };
}

function withStep(row: StepUpRequestRow, changes: Record<string, unknown>): string {
  return JSON.stringify([{ ...singleStep(row.approvals_json), ...changes }]);
}

export interface AdminStepUpApprovalDecision {
  decision: 'approved' | 'denied';
  approverId: string;
  form: AdminStepUpApprovalForm;
  /** The ranks the form was judged on (`evaluateAdminStepUpApprover`). */
  approverRank: number;
  operatorRank: number;
  /** The second factor the approver's session verified; an approval needs it, a denial has none. */
  approverFactorId: string | null;
  reasonCode?: string | null;
  reasonNote?: string | null;
  now: number;
}

/**
 * The request's `approvals_json` once decided, for `decideSingleStepRequest`, or null when the
 * row is not a well-formed pending request, the decider is the operator, or an approval names no
 * second factor. Eligibility and expiry
 * are the caller's to check.
 */
export function decidedAdminStepUpApprovalsJson(
  row: StepUpRequestRow,
  decision: AdminStepUpApprovalDecision
): string | null {
  const facts = readAdminStepUpApproval(row);
  if (
    facts?.status !== 'pending' ||
    !isText(decision.approverId) ||
    decision.approverId === facts.operatorId ||
    (decision.decision === 'approved' && !isText(decision.approverFactorId))
  ) {
    return null;
  }
  return withStep(row, {
    status: decision.decision,
    subject_id: decision.approverId,
    // A denial asks for no step-up, so it does not claim one.
    method: decision.decision === 'approved' ? PROOF_METHOD : null,
    approver_factor_id: decision.decision === 'approved' ? decision.approverFactorId : null,
    relation_type: decision.form,
    relation_source: RELATION_SOURCE,
    approver_level: decision.approverRank,
    operator_level: decision.operatorRank,
    reason_code: decision.reasonCode ?? null,
    reason_note: decision.reasonNote ?? null,
    decided_at: decision.now,
    updated_at: decision.now,
  });
}

/**
 * The request's `approvals_json` once cancelled, for `cancelSingleStepRequestStatement`, or null
 * when the row is not a well-formed pending or approved request, or its approval was used.
 */
export function cancelledAdminStepUpApprovalsJson(
  row: StepUpRequestRow,
  cancelledBy: ApprovalRequestCancellation,
  now: number
): string | null {
  const facts = readAdminStepUpApproval(row);
  if (!facts || facts.usedAt !== null) return null;
  if (facts.status !== 'pending' && facts.status !== 'approved') return null;
  return withStep(row, {
    status: 'cancelled',
    decided_at: now,
    updated_at: now,
    cancelled_by: cancelledBy,
  });
}

/**
 * The request's `approvals_json` once used, for `markStepUsed`, or null when the row is not a
 * well-formed approved request or was used already. The use window is checked by the write.
 */
export function usedAdminStepUpApprovalsJson(row: StepUpRequestRow, now: number): string | null {
  const facts = readAdminStepUpApproval(row);
  if (facts?.status !== 'approved' || facts.usedAt !== null) return null;
  return withStep(row, { used_at: now, updated_at: now });
}
