/**
 * What a worker serving the Admin API does around L3 (two-person approval), shared by
 * ar-management and ar-saml: which stored request stands for an operation now, and the gate hooks
 * that record its use and its absence (`requireAdminStepUp`).
 *
 * The records are written before the operation runs, and a record that cannot be written refuses
 * it. They belong to the tenant acted on, whose rule this is. A binding carries the admin session
 * ID, which is the session cookie's value: only its digest is ever stored.
 */

import type { DatabaseAdapter } from '../db/adapter';
import { sqlPlaceholders } from '../db/bound-parameters';
import { getClientIP, getCloudProvider } from '../middleware/rate-limit';
import {
  ApprovalRequestRepository,
  type StepUpRequestRow,
} from '../repositories/admin/admin-approval-request';
import { AdminAuditLogRepository } from '../repositories/admin/admin-audit-log';
import { AdminNoticeRepository, type AdminNoticeInput } from '../repositories/admin/admin-notice';
import { adminAuditCommitsWithReceipt } from './admin-audit-co-commit';
import { adminSessionAuditDigest } from './admin-authentication-audit';
import { requireDedicatedAdminDatabaseAdapter } from './admin-database-adapter';
import type { AdminStepUpBinding, AdminStepUpOperation } from './admin-step-up';
import {
  readAdminStepUpApproval,
  resolveAdminStepUpL3Policy,
  type AdminStepUpApprovalFacts,
} from './admin-step-up-approval';
import {
  readAdminStepUpPolicy,
  type AdminStepUpApprovalState,
  type AdminStepUpGateContext,
  type AdminStepUpGateHooks,
} from './admin-step-up-gate';

export const ADMIN_STEP_UP_NOTICE_CATEGORY = 'admin_step_up';

/** The audit actions the hooks write. */
export const ADMIN_STEP_UP_APPROVAL_USED_ACTION = 'admin.step_up.approval_used';
export const ADMIN_STEP_UP_APPROVAL_FALLBACK_ACTION = 'admin.step_up.approval_fallback';

/** How long a hook waits for its audit record; past it the operation is refused. */
const AUDIT_WAIT_MS = 10_000;

/**
 * How many of an operator's requests for one operation are looked at. A new one is filed only
 * when none is open, so an open one is among the newest.
 */
const REQUEST_LOOKUP_LIMIT = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The state of a step-up request as people see it, with its deadlines applied. */
export type AdminStepUpApprovalStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'cancelled'
  | 'used';

/** Until when an approval may be used, or null when it is not an approval. */
export function adminStepUpApprovalUseBefore(
  facts: AdminStepUpApprovalFacts,
  useWindowSeconds: number
): number | null {
  return facts.approverId !== null && facts.form !== null && facts.method !== null
    ? (facts.decidedAt ?? 0) + useWindowSeconds * 1000
    : null;
}

export function adminStepUpApprovalStatus(
  facts: AdminStepUpApprovalFacts,
  useWindowSeconds: number,
  now: number
): AdminStepUpApprovalStatus {
  if (facts.status === 'pending') return facts.expiresAt > now ? 'pending' : 'expired';
  if (facts.status === 'approved') {
    if (facts.usedAt !== null) return 'used';
    // The same strict bound as the write that spends it.
    return (facts.decidedAt ?? 0) > now - useWindowSeconds * 1000 ? 'approved' : 'expired';
  }
  return facts.status;
}

export interface CurrentAdminStepUpApproval {
  status: 'pending' | 'approved';
  row: StepUpRequestRow;
  facts: AdminStepUpApprovalFacts;
}

/**
 * The request that stands for exactly this operation now: an approval that can still be used,
 * otherwise an open request, otherwise null. Expired, cancelled and used requests, and rows that
 * are not well-formed, count as none; a denial also ends whatever was filed before it. Throws when the
 * database cannot be read.
 */
export async function findCurrentAdminStepUpApproval(
  adapter: DatabaseAdapter,
  input: {
    operatorId: string;
    targetTenantId: string;
    operation: AdminStepUpOperation;
    operationHash: string;
    useWindowSeconds: number;
    now: number;
  }
): Promise<CurrentAdminStepUpApproval | null> {
  const rows = await new ApprovalRequestRepository(adapter).findStepUpRequests({
    operatorId: input.operatorId,
    tenantId: input.targetTenantId,
    operationHash: input.operationHash,
    limit: REQUEST_LOOKUP_LIMIT,
  });
  let pending: CurrentAdminStepUpApproval | null = null;
  for (const row of rows) {
    const facts = readAdminStepUpApproval(row);
    if (!facts || facts.operation !== input.operation) continue;
    const status = adminStepUpApprovalStatus(facts, input.useWindowSeconds, input.now);
    if (status === 'denied') break;
    if (status === 'approved') return { status, row, facts };
    if (status === 'pending') pending ??= { status, row, facts };
  }
  return pending;
}

/** `findCurrentAdminStepUpApproval` as the gate's refusal and the receipt route report it. */
export function adminStepUpApprovalStateOf(
  current: CurrentAdminStepUpApproval | null,
  useWindowSeconds: number
): AdminStepUpApprovalState {
  if (!current) return { status: 'none', request_id: null, expires_at: null, form: null };
  return {
    status: current.status,
    request_id: current.facts.publicRequestId,
    expires_at:
      current.status === 'approved'
        ? adminStepUpApprovalUseBefore(current.facts, useWindowSeconds)
        : current.facts.expiresAt,
    form: current.facts.form,
  };
}

export interface AdminStepUpPerson {
  id: string;
  email: string | null;
  /** The display name, or the email address, or the ID. */
  label: string;
  homeTenantId: string;
}

/** Who these admins are, for notices and responses. An ID that names no admin is left out. */
export async function readAdminStepUpPeople(
  adapter: DatabaseAdapter,
  adminUserIds: readonly (string | null)[]
): Promise<Map<string, AdminStepUpPerson>> {
  const ids = [...new Set(adminUserIds.filter((id): id is string => !!id))];
  const people = new Map<string, AdminStepUpPerson>();
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    const rows = await adapter.query<{
      id: string;
      tenant_id: string;
      email: string | null;
      name: string | null;
    }>(
      `SELECT id, tenant_id, email, name FROM admin_users WHERE id IN (${sqlPlaceholders(batch.length)})`,
      batch
    );
    for (const row of rows) {
      people.set(row.id, {
        id: row.id,
        email: row.email,
        label: row.name?.trim() || row.email || row.id,
        homeTenantId: row.tenant_id,
      });
    }
  }
  return people;
}

/**
 * The notice that an operation set to need a second admin went ahead without one. One a day for
 * each operator and operation while it is open; the audit log has every occurrence.
 */
export function adminStepUpFallbackNotice(input: {
  targetTenantId: string;
  operatorId: string;
  operatorLabel: string;
  operation: AdminStepUpOperation;
  now: number;
}): AdminNoticeInput {
  const day = new Date(input.now).toISOString().slice(0, 10);
  return {
    scope_type: 'tenant',
    tenant_id: input.targetTenantId,
    severity: 'high',
    source: 'system',
    category: ADMIN_STEP_UP_NOTICE_CATEGORY,
    message_key: 'step_up_approval_fallback',
    params: { operator: input.operatorLabel, operation: input.operation },
    title: 'An operation that needs two-person approval went ahead without an approver',
    required_permission: 'admin:admin_users:read',
    deduplication_key: `asu-fallback:${input.targetTenantId}:${input.operatorId}:${input.operation}:${day}`,
    expires_at: input.now + 30 * DAY_MS,
  };
}

/** Waits for an audit record up to the limit; past it, throws and lets the write end by itself. */
async function boundedWrite(c: AdminStepUpGateContext, write: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        c.executionCtx.waitUntil(write.catch(() => undefined));
      } catch {
        // No execution context (tests): the write is running anyway.
        void write.catch(() => undefined);
      }
      reject(new Error('admin_step_up_audit_timeout'));
    }, AUDIT_WAIT_MS);
  });
  try {
    await Promise.race([write, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/** Writes one audit record of the signed-in operator, or throws. */
async function writeAudit(
  c: AdminStepUpGateContext,
  adapter: DatabaseAdapter,
  input: {
    tenantId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    severity: 'info' | 'warn';
    metadata: Record<string, unknown>;
  }
): Promise<void> {
  const auth = c.get('adminAuth');
  if (!auth?.userId) throw new Error('admin_step_up_audit_actor_required');
  const repository = new AdminAuditLogRepository(adapter, c.env);
  const row = {
    tenant_id: input.tenantId,
    admin_user_id: auth.userId,
    admin_email: auth.email ?? undefined,
    action: input.action,
    resource_type: input.resourceType,
    resource_id: input.resourceId,
    result: 'success' as const,
    severity: input.severity,
    ip_address: getClientIP(c, await getCloudProvider(c.env)),
    user_agent: c.req.header('User-Agent') || 'unknown',
    request_id:
      c.req.header('X-Request-Id') ||
      c.req.header('X-Correlation-Id') ||
      c.req.header('CF-Ray') ||
      undefined,
    session_id: auth.sessionId ? await adminSessionAuditDigest(auth.sessionId) : undefined,
    metadata: input.metadata,
  };
  await boundedWrite(
    c,
    adminAuditCommitsWithReceipt(c.env)
      ? repository.commitAuditLogWithReceipt(row)
      : repository.createAuditLog(row)
  );
}

/** The L3 hooks for `requireAdminStepUp`, the same in every worker. */
export function createAdminStepUpGateHooks(): AdminStepUpGateHooks {
  const adminDatabase = (c: AdminStepUpGateContext) =>
    requireDedicatedAdminDatabaseAdapter(c.env, 'admin-step-up-l3');
  return {
    async findApproval(c, binding: AdminStepUpBinding) {
      const policy = await readAdminStepUpPolicy(c.env, binding.targetTenantId);
      const { useWindowSeconds } = resolveAdminStepUpL3Policy(policy.l3);
      const current = await findCurrentAdminStepUpApproval(adminDatabase(c), {
        operatorId: binding.adminUserId,
        targetTenantId: binding.targetTenantId,
        operation: binding.operation,
        operationHash: binding.operationHash,
        useWindowSeconds,
        now: Date.now(),
      });
      return adminStepUpApprovalStateOf(current, useWindowSeconds);
    },

    async onApprovalUsed(c, { binding }) {
      const { approval } = binding;
      if (!approval) throw new Error('admin_step_up_approval_missing');
      await writeAudit(c, adminDatabase(c), {
        tenantId: binding.targetTenantId,
        action: ADMIN_STEP_UP_APPROVAL_USED_ACTION,
        resourceType: 'approval_request',
        resourceId: approval.requestId,
        severity: 'info',
        metadata: {
          description: 'operation performed with two-person approval',
          operation: binding.operation,
          also_covers: binding.alsoCovers ?? [],
          operation_hash: binding.operationHash,
          operator_id: binding.adminUserId,
          approver_id: approval.approverId,
          form: approval.form,
          method: approval.method,
          request_id: approval.requestId,
          target_tenant_id: binding.targetTenantId,
        },
      });
    },

    async onApprovalFallback(c, info) {
      const adapter = adminDatabase(c);
      const now = Date.now();
      const operator = (await readAdminStepUpPeople(adapter, [info.operatorId])).get(
        info.operatorId
      );
      // The notice first: the audit record says the operation went ahead, so it is written last,
      // once nothing else can stop it.
      await new AdminNoticeRepository(adapter).create(
        adminStepUpFallbackNotice({
          targetTenantId: info.targetTenantId,
          operatorId: info.operatorId,
          operatorLabel: operator?.label ?? info.operatorId,
          operation: info.operation,
          now,
        }),
        now
      );
      await writeAudit(c, adapter, {
        tenantId: info.targetTenantId,
        action: ADMIN_STEP_UP_APPROVAL_FALLBACK_ACTION,
        resourceType: 'admin_step_up_operation',
        resourceId: info.operation,
        severity: 'warn',
        metadata: {
          reason: 'no_eligible_approver',
          operation: info.operation,
          operations: info.operations,
          operator_id: info.operatorId,
          configured_level: info.configured,
          applied_level: 'L2',
          target_tenant_id: info.targetTenantId,
        },
      });
      return true;
    },
  };
}
