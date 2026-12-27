/**
 * What an approver is shown (step-up L3) about an operation on an admin, a role or an admin group.
 * Names are looked up from the IDs the operation's hash holds. A role is shown by its name, which
 * cannot be changed, not by its display name.
 */

import {
  AdminGroupRepository,
  AdminUserRepository,
  type AdminStepUpApprovalSummary,
  type AdminUser,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';

export function adminSummary(user: Pick<AdminUser, 'id' | 'email'>): AdminStepUpApprovalSummary {
  return { admin_email: user.email, admin_id: user.id };
}

export async function readAdminSummary(
  adapter: DatabaseAdapter,
  tenantId: string,
  adminUserId: string
): Promise<AdminStepUpApprovalSummary> {
  const user = await new AdminUserRepository(adapter).findByTenantAndId(tenantId, adminUserId);
  return user ? adminSummary(user) : { admin_id: adminUserId };
}

export function roleSummary(role: { id: string; name: string }): AdminStepUpApprovalSummary {
  return { role: role.name, role_id: role.id };
}

export async function readGroupSummary(
  adapter: DatabaseAdapter,
  tenantId: string,
  groupId: string
): Promise<AdminStepUpApprovalSummary> {
  const group = await new AdminGroupRepository(adapter, tenantId).get(groupId);
  return {
    ...(group ? { admin_group: group.display_name } : {}),
    admin_group_id: groupId,
  };
}

/** When a role ends, as an approver is shown it. */
export function expirySummary(expiresAt: number | null): string {
  if (expiresAt === null) return '-';
  const date = new Date(expiresAt);
  return Number.isNaN(date.getTime()) ? String(expiresAt) : date.toISOString();
}
