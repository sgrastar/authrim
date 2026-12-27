/**
 * Admin User Management API
 *
 * Endpoints for managing Admin users (stored in DB_ADMIN).
 * These are separate from EndUser management (stored in DB_CORE).
 *
 * Requires the admin:admin_users:* permission.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, AdminAuthContext } from '@authrim/ar-lib-core';

// Define context type with adminAuth variable
type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;
import {
  AdminUserRepository,
  AdminRoleRepository,
  AdminRoleAssignmentRepository,
  AdminGroupRepository,
  AdminPasskeyRepository,
  createErrorResponse,
  AR_ERROR_CODES,
  getDefaultTenantId,
  getTenantIdFromContext,
  adminAuthMiddleware,
  ADMIN_PERMISSIONS,
  hasAdminPermission,
  hasGlobalAdminPermission,
  ADMIN_ROLES,
  allOfGuards,
  type AdminWriteGuard,
  type DatabaseAdapter,
  requireDedicatedAdminDatabaseAdapter,
  type AdminUser,
  createAuthContextFromHono,
} from '@authrim/ar-lib-core';
import { resolveAaguidAuthenticator } from '@authrim/ar-lib-core/webauthn/aaguid-metadata';
import { writeAdminAuditLog, type AdminAuditRowInput } from '../../admin-shared';
import { runAuditedAdminMutation } from '../../admin-audited-mutation';
import { requireAdminStepUp } from '../../admin-step-up-gate';
import { sendAdminEmailChangeNotices } from './admin-email-change-notice';
import {
  endedRevoked,
  listRevocableAdminCredentialIds,
  retireKeyringFactorsOfRevokedCredentials,
  revokeAdminCredential,
  type RevocationResult,
} from './admin-wallet-credential-store';
import { adminSummary, roleSummary } from './approval-summary';
import { ensureCrossTenantPlacement } from './cross-tenant-placement';
import {
  callerOutranks,
  callerOutranksGlobally,
  loadAdminStanding,
  isScopeAllowedForRole,
  mayActOnAdminAccount,
  mayRemoveAssignment,
} from './admin-role-authority';
import {
  ensureTenantKeepsAdmin,
  lastTenantAdminResponse,
  tenantKeepsAdminGuard,
} from './last-tenant-admin';
import {
  lastPlatformAdminResponse,
  platformAdminKeptGuard,
  roleKeepsHolderGuard,
  wouldLeaveNoPlatformAdmin,
} from './last-platform-admin';

// Create router
export const adminUsersRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

// Apply admin authentication to all routes
adminUsersRouter.use(
  '*',
  adminAuthMiddleware({
    requirePermissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ],
  })
);

/**
 * Helper to get DB_ADMIN adapter
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getAdminAdapter(c: Context<any, any, any>) {
  return requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management');
}

/**
 * Helper to check write permission
 */
function hasWritePermission(authContext: AdminAuthContext): boolean {
  const permissions = authContext.permissions || [];
  return hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_USERS_WRITE);
}

/**
 * Helper to check delete permission
 */
function hasDeletePermission(authContext: AdminAuthContext): boolean {
  const permissions = authContext.permissions || [];
  return hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_USERS_DELETE);
}

function isPlatformAdminRole(roleName: string | undefined): boolean {
  return roleName === ADMIN_ROLES.SUPER_ADMIN;
}

function normalizeAdminAssignmentScope(
  scopeType: 'global' | 'tenant' | 'org' | undefined,
  scopeId: string | undefined,
  tenantId: string
): { scopeType: 'global' | 'tenant'; scopeId: string | null } | null {
  const normalizedScopeType = scopeType ?? 'tenant';

  // Admin org-scoped assignments are reserved until Admin resources have target-org enforcement.
  if (normalizedScopeType !== 'global' && normalizedScopeType !== 'tenant') {
    return null;
  }

  if (normalizedScopeType === 'global') {
    return { scopeType: 'global', scopeId: null };
  }

  const normalizedScopeId = scopeId?.trim() || tenantId;
  if (normalizedScopeId !== tenantId) {
    return null;
  }

  return { scopeType: 'tenant', scopeId: normalizedScopeId };
}

async function userPlatformAdminRoleStatus(
  adapter: ReturnType<typeof getAdminAdapter>,
  tenantId: string,
  adminUserId: string
): Promise<{ active: boolean; permanent: boolean }> {
  const now = Date.now();
  const row = await adapter.queryOne<{ id: string; expires_at?: number | null }>(
    `SELECT ra.id, ra.expires_at
     FROM admin_role_assignments ra
     JOIN admin_roles r
       ON r.id = ra.admin_role_id
      AND (
        r.tenant_id = ra.tenant_id
        OR (r.tenant_id = 'default' AND r.is_system = 1)
      )
     WHERE ra.tenant_id = ?
       AND ra.admin_user_id = ?
       AND r.name = ?
       AND ra.scope_type = 'global'
       AND (ra.expires_at IS NULL OR ra.expires_at > ?)
     ORDER BY CASE WHEN ra.expires_at IS NULL THEN 0 ELSE 1 END
     LIMIT 1`,
    [tenantId, adminUserId, ADMIN_ROLES.SUPER_ADMIN, now]
  );
  if (!row) {
    return { active: false, permanent: false };
  }
  return { active: true, permanent: row.expires_at === null || row.expires_at === undefined };
}

async function ensureNotRemovingLastPlatformAdmin(
  c: AdminContext,
  adapter: ReturnType<typeof getAdminAdapter>,
  tenantId: string,
  adminUserId: string
): Promise<Response | null> {
  const status = await userPlatformAdminRoleStatus(adapter, tenantId, adminUserId);
  if (!status.active) {
    return null;
  }

  const platformRole = await adapter.queryOne<{ id: string }>(
    "SELECT id FROM admin_roles WHERE tenant_id = 'default' AND name = ? AND is_system = 1 LIMIT 1",
    [ADMIN_ROLES.SUPER_ADMIN]
  );
  if (!platformRole) {
    return null;
  }

  if (
    !(await wouldLeaveNoPlatformAdmin(
      adapter,
      tenantId,
      platformRole.id,
      true,
      { adminUserId },
      status.permanent
    ))
  ) {
    return null;
  }

  return lastPlatformAdminResponse(c, 'account');
}

/**
 * The answer for a guarded write of an account that did not apply: the account is gone (404), or
 * it was the last administrator by the time the write ran, which another request got to first.
 */
/**
 * A refusal decided inside an audited change that the row is gone. Its response is built after the
 * change has ended (`refusalResponse`): the error response reads settings, which on PostgreSQL
 * come from the same database on another connection and would wait for the open transaction.
 */
const NOT_FOUND_REFUSAL = Symbol('not_found');
type Refusal = Response | typeof NOT_FOUND_REFUSAL;

function refusalResponse(c: AdminContext, refusal: Refusal): Response | Promise<Response> {
  return refusal === NOT_FOUND_REFUSAL
    ? createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND)
    : refusal;
}

async function refusedAccountWrite(
  c: AdminContext,
  adapter: ReturnType<typeof getAdminAdapter>,
  userRepo: AdminUserRepository,
  tenantId: string,
  adminUserId: string
): Promise<Refusal> {
  if (!(await userRepo.findByTenantAndId(tenantId, adminUserId))) {
    return NOT_FOUND_REFUSAL;
  }
  return (
    (await ensureNotRemovingLastPlatformAdmin(c, adapter, tenantId, adminUserId)) ??
    lastTenantAdminResponse(c)
  );
}

/**
 * What stops an account from being taken out of service, decided by the write itself. An account
 * that is not in service when the write runs has nothing to lose, so the guard holds for it: the
 * state read before the request is not what decides whether to guard (it may have been
 * re-activated since), the write is.
 */
function accountKeptGuard(
  adapter: Pick<DatabaseAdapter, 'getType'>,
  tenantId: string,
  adminUserId: string
): AdminWriteGuard {
  const kept = allOfGuards(
    platformAdminKeptGuard(adapter, tenantId, adminUserId),
    tenantKeepsAdminGuard(adapter, tenantId, { adminUserId })
  ) as AdminWriteGuard;
  return {
    sql: `NOT EXISTS (
        SELECT 1 FROM admin_users WHERE id = ? AND is_active = 1 AND status = 'active'
      ) OR (${kept.sql})`,
    params: [adminUserId, ...kept.params],
  };
}

/**
 * An account that holds a global assignment, or a role above the caller's own, is acted on with
 * the permission and the hierarchy of the caller's global assignments. Acting on oneself keeps its
 * own rules.
 */
async function requireAuthorityOverAccount(
  c: AdminContext,
  adapter: ReturnType<typeof getAdminAdapter>,
  tenantId: string,
  authContext: AdminAuthContext,
  targetId: string,
  permission: string
): Promise<Response | null> {
  if (targetId === authContext.userId) {
    return null;
  }
  const standing = await loadAdminStanding(adapter, tenantId, targetId);
  if (mayActOnAdminAccount(authContext, standing, permission)) {
    return null;
  }
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
}

/**
 * Sanitize admin user for response (remove sensitive fields)
 */
function sanitizeAdminUser(
  user: AdminUser
): Omit<AdminUser, 'password_hash' | 'totp_secret_encrypted'> {
  const { password_hash, totp_secret_encrypted, ...sanitized } = user;
  return sanitized;
}

/**
 * Create audit log entry
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function createAuditLog(
  c: Context<any, any, any>,
  action: string,
  resourceId: string,
  result: 'success' | 'failure',
  metadata?: Record<string, unknown>
): Promise<void> {
  await writeAdminAuditLog(c, {
    action,
    resourceType: 'admin_user',
    resourceId,
    result,
    metadata,
  });
}

/** The audit record of a successful change of an Admin account (what `createAuditLog` writes). */
function adminUserAudit(
  action: string,
  resourceId: string,
  metadata?: Record<string, unknown>
): AdminAuditRowInput {
  return { action, resourceType: 'admin_user', resourceId, result: 'success', metadata };
}

/**
 * GET /api/admin/admins
 * List Admin users with pagination and filtering
 */
adminUsersRouter.get('/', async (c) => {
  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);
    const tenantId = getTenantIdFromContext(c);

    // Parse query parameters
    const page = parseInt(c.req.query('page') || '1', 10);
    const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
    const status = c.req.query('status') as 'active' | 'suspended' | 'locked' | undefined;
    const email = c.req.query('email');
    const mfaEnabled = c.req.query('mfa_enabled');

    const result = await userRepo.searchAdminUsers(
      {
        tenant_id: tenantId,
        status,
        email,
        mfa_enabled: mfaEnabled === 'true' ? true : mfaEnabled === 'false' ? false : undefined,
      },
      {
        page,
        limit,
        sortBy: 'created_at',
        sortOrder: 'desc',
      }
    );

    return c.json({
      items: result.items.map(sanitizeAdminUser),
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
    });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * GET /api/admin/admins/cross-tenant-exceptions
 * Legacy cross-tenant administrators: admins with a current global assignment whose home tenant
 * is not the deployment default tenant (admin credential design D9). Read-only; callers without
 * the global wildcard only see their own tenant's admins.
 */
adminUsersRouter.get('/cross-tenant-exceptions', async (c) => {
  try {
    const authContext = c.get('adminAuth') as AdminAuthContext;
    const adapter = getAdminAdapter(c);
    const tenantId = getTenantIdFromContext(c);
    const defaultTenantId = getDefaultTenantId(c.env);
    const allTenants = hasGlobalAdminPermission(authContext, '*');

    const rows = await adapter.query<{
      id: string;
      email: string;
      tenant_id: string;
      assignment_id: string;
    }>(
      `SELECT u.id, u.email, u.tenant_id, ra.id AS assignment_id
         FROM admin_users u
         JOIN admin_role_assignments ra ON ra.admin_user_id = u.id
        WHERE ra.scope_type = 'global'
          AND (ra.expires_at IS NULL OR ra.expires_at > ?)
          AND u.tenant_id <> ?
          ${allTenants ? '' : 'AND u.tenant_id = ?'}
        ORDER BY u.tenant_id, u.email, ra.id
        LIMIT 1000`,
      allTenants ? [Date.now(), defaultTenantId] : [Date.now(), defaultTenantId, tenantId]
    );

    const byAdmin = new Map<
      string,
      { id: string; email: string; tenant_id: string; assignment_ids: string[] }
    >();
    for (const row of rows) {
      const entry = byAdmin.get(row.id) ?? {
        id: row.id,
        email: row.email,
        tenant_id: row.tenant_id,
        assignment_ids: [],
      };
      entry.assignment_ids.push(row.assignment_id);
      byAdmin.set(row.id, entry);
    }
    const items = [...byAdmin.values()];
    return c.json({ items, total: items.length, default_tenant_id: defaultTenantId });
  } catch {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * GET /api/admin/admins/:id
 * Get Admin user details
 */
adminUsersRouter.get('/:id', async (c) => {
  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);
    const passkeyRepo = new AdminPasskeyRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);
    const roleAssignmentRepo = new AdminRoleAssignmentRepository(adapter, tenantId);

    const user = await userRepo.findByTenantAndId(tenantId, id);
    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Every role the admin holds: their own assignments (which can be removed one by one) and
    // the ones their groups give (changed through the group: no assignment_id).
    const [roleAssignments, groups] = await Promise.all([
      roleAssignmentRepo.getEffectiveAssignmentsByUser(id),
      new AdminGroupRepository(adapter, tenantId).groupsOfUser(id),
    ]);
    const roles = roleAssignments.map((ra) => ({
      id: ra.admin_role_id,
      assignment_id: ra.source === 'direct' ? ra.id : null,
      role_id: ra.admin_role_id,
      name: ra.role.name,
      display_name: ra.role.display_name,
      scope_type: ra.scope_type,
      scope_id: ra.scope_id,
      assigned_at: ra.created_at,
      expires_at: ra.expires_at,
      assigned_by: ra.assigned_by,
      source: ra.source,
      admin_group_id: ra.admin_group_id,
      admin_group_name: ra.admin_group_name,
    }));

    // Get passkeys
    const passkeys = await passkeyRepo.getPasskeysByUser(id);

    return c.json({
      ...sanitizeAdminUser(user),
      roles,
      groups,
      passkey_count: passkeys.length,
      passkeys: passkeys.map((passkey) => ({
        id: passkey.id,
        device_name: passkey.device_name,
        aaguid: passkey.aaguid,
        provider: resolveAaguidAuthenticator(passkey.aaguid),
        created_at: passkey.created_at,
        last_used_at: passkey.last_used_at,
      })),
    });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/admins
 * Direct Admin creation is disabled. Use /api/admin/admin-invitations so every new Admin
 * proves possession of a newly registered Passkey before the account becomes active.
 */
adminUsersRouter.post('/', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasWritePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  return c.json(
    {
      error: 'admin_invitation_required',
      error_description:
        'Direct Admin creation is disabled. Create an invitation at /api/admin/admin-invitations.',
    },
    409
  );
});

/**
 * PATCH /api/admin/admins/:id
 * Update an Admin user
 */
adminUsersRouter.patch('/:id', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasWritePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);

    // Check if user exists
    const existing = await userRepo.findByTenantAndId(tenantId, id);
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const authorityResponse = await requireAuthorityOverAccount(
      c,
      adapter,
      tenantId,
      authContext,
      id,
      ADMIN_PERMISSIONS.ADMIN_USERS_WRITE
    );
    if (authorityResponse) {
      return authorityResponse;
    }

    const body = await c.req.json<{
      name?: string;
      email?: string;
      status?: 'active' | 'suspended';
      mfa_enabled?: boolean;
    }>();

    // The account is active or suspended through this route; any other value is refused.
    if (body.status !== undefined && body.status !== 'active' && body.status !== 'suspended') {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // A new email address redirects the account's notices (recovery requests among them), so it
    // is checked, must be free in the tenant, and needs L2 below.
    let newEmail: string | undefined;
    if (body.email !== undefined) {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
      }
      if (email !== existing.email.toLowerCase()) {
        const taken = await adapter.queryOne<{ id: string }>(
          'SELECT id FROM admin_users WHERE tenant_id = ? AND email = ? AND id <> ?',
          [tenantId, email, id]
        );
        if (taken) {
          return c.json(
            { error: 'email_in_use', error_description: 'Another admin account uses this address' },
            409
          );
        }
        newEmail = email;
      }
    }

    // Making an account unable to sign in is held to the same protections as the suspend route.
    const suspending = body.status === 'suspended' && existing.status === 'active';
    if (suspending) {
      const lastPlatformAdminResponse = await ensureNotRemovingLastPlatformAdmin(
        c,
        adapter,
        tenantId,
        id
      );
      if (lastPlatformAdminResponse) {
        return lastPlatformAdminResponse;
      }
      const tenantAdminRefusal = await ensureTenantKeepsAdmin(c, adapter, tenantId, {
        adminUserId: id,
      });
      if (tenantAdminRefusal) {
        return tenantAdminRefusal;
      }
    }

    // Any account not suspended yet: one that is locked could sign in (and approve) again later.
    const suspends = body.status === 'suspended' && existing.status !== 'suspended';
    // The receipt is spent here, after every check that can still refuse the request.
    if (newEmail !== undefined || suspends) {
      const stepUpRefused = await requireAdminStepUp(c as never, {
        operation: newEmail !== undefined ? 'admin.email.update' : 'admin.account.suspend',
        targetTenantId: tenantId,
        targetIds: [id],
        params: newEmail !== undefined ? { email: newEmail } : undefined,
        alsoCovers: newEmail !== undefined && suspends ? ['admin.account.suspend'] : undefined,
        onlyAffectsAdminId: id,
        approvalSummary: {
          ...adminSummary(existing),
          ...(newEmail !== undefined ? { new_email: newEmail, suspends_account: suspends } : {}),
        },
      });
      if (stepUpRefused) return stepUpRefused;
    }

    const updated = await runAuditedAdminMutation(
      c,
      adapter,
      async (
        db
      ): Promise<{
        value: { user: AdminUser | null; refusal: Refusal | null };
        audit: AdminAuditRowInput | null;
      }> => {
        const txUserRepo = new AdminUserRepository(db);
        const user = await txUserRepo.updateAdminUser(
          id,
          {
            name: body.name,
            email: newEmail,
            status: body.status,
            mfa_enabled: body.mfa_enabled,
          },
          body.status === 'suspended' ? accountKeptGuard(db, tenantId, id) : undefined
        );
        if (!user) {
          const refusal =
            body.status === 'suspended'
              ? await refusedAccountWrite(c, db, txUserRepo, tenantId, id)
              : NOT_FOUND_REFUSAL;
          return { value: { user: null, refusal }, audit: null };
        }
        return {
          value: { user, refusal: null },
          audit: adminUserAudit('admin_user.update', id, { changes: body }),
        };
      }
    );
    const user = updated.user;
    if (!user) {
      return refusalResponse(c, updated.refusal as Refusal);
    }

    // The old address hears about the change (and the new one), after it took effect.
    if (newEmail !== undefined) {
      try {
        await sendAdminEmailChangeNotices(c.env, {
          tenantId,
          adminUserId: id,
          previousEmail: existing.email,
          newEmail,
          changedBy: authContext.userId,
        });
      } catch {
        // The change stands; its notices are best effort.
      }
    }

    return c.json(sanitizeAdminUser(user));
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * DELETE /api/admin/admins/:id
 * Delete (deactivate) an Admin user
 */
adminUsersRouter.delete('/:id', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasDeletePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);

    // Check if user exists
    const existing = await userRepo.findByTenantAndId(tenantId, id);
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const authorityResponse = await requireAuthorityOverAccount(
      c,
      adapter,
      tenantId,
      authContext,
      id,
      ADMIN_PERMISSIONS.ADMIN_USERS_DELETE
    );
    if (authorityResponse) {
      return authorityResponse;
    }

    // Prevent self-deletion
    if (id === authContext.userId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    const lastPlatformAdminResponse = await ensureNotRemovingLastPlatformAdmin(
      c,
      adapter,
      tenantId,
      id
    );
    if (lastPlatformAdminResponse) {
      return lastPlatformAdminResponse;
    }

    const tenantAdminRefusal = await ensureTenantKeepsAdmin(c, adapter, tenantId, {
      adminUserId: id,
    });
    if (tenantAdminRefusal) {
      return tenantAdminRefusal;
    }

    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'admin.account.delete',
      targetTenantId: tenantId,
      targetIds: [id],
      approvalSummary: adminSummary(existing),
    });
    if (stepUpRefused) return stepUpRefused;

    // Soft delete (deactivate)
    const deleteRefusal = await runAuditedAdminMutation(
      c,
      adapter,
      async (db): Promise<{ value: Refusal | null; audit: AdminAuditRowInput | null }> => {
        const txUserRepo = new AdminUserRepository(db);
        if (!(await txUserRepo.deactivateAccount(id, accountKeptGuard(db, tenantId, id)))) {
          return {
            value: await refusedAccountWrite(c, db, txUserRepo, tenantId, id),
            audit: null,
          };
        }
        return {
          value: null,
          audit: adminUserAudit('admin_user.delete', id, { email: existing.email }),
        };
      }
    );
    if (deleteRefusal) {
      return refusalResponse(c, deleteRefusal);
    }

    return c.json({ success: true, message: 'Admin user deleted' });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/admins/:id/suspend
 * Suspend an Admin user
 */
adminUsersRouter.post('/:id/suspend', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasWritePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);

    // Check if user exists
    const existing = await userRepo.findByTenantAndId(tenantId, id);
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const authorityResponse = await requireAuthorityOverAccount(
      c,
      adapter,
      tenantId,
      authContext,
      id,
      ADMIN_PERMISSIONS.ADMIN_USERS_WRITE
    );
    if (authorityResponse) {
      return authorityResponse;
    }

    // Prevent self-suspension
    if (id === authContext.userId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    const lastPlatformAdminResponse = await ensureNotRemovingLastPlatformAdmin(
      c,
      adapter,
      tenantId,
      id
    );
    if (lastPlatformAdminResponse) {
      return lastPlatformAdminResponse;
    }

    const tenantAdminRefusal = await ensureTenantKeepsAdmin(c, adapter, tenantId, {
      adminUserId: id,
    });
    if (tenantAdminRefusal) {
      return tenantAdminRefusal;
    }

    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'admin.account.suspend',
      targetTenantId: tenantId,
      targetIds: [id],
      approvalSummary: adminSummary(existing),
    });
    if (stepUpRefused) return stepUpRefused;

    const suspendRefusal = await runAuditedAdminMutation(
      c,
      adapter,
      async (db): Promise<{ value: Refusal | null; audit: AdminAuditRowInput | null }> => {
        const txUserRepo = new AdminUserRepository(db);
        if (!(await txUserRepo.suspendAccount(id, accountKeptGuard(db, tenantId, id)))) {
          return {
            value: await refusedAccountWrite(c, db, txUserRepo, tenantId, id),
            audit: null,
          };
        }
        return { value: null, audit: adminUserAudit('admin_user.suspend', id) };
      }
    );
    if (suspendRefusal) {
      return refusalResponse(c, suspendRefusal);
    }

    return c.json({ success: true, message: 'Admin user suspended' });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/admins/:id/wallet-credentials/revoke
 * Revoke every pending, active or suspended wallet (Keyring) credential of an Admin user.
 *
 * Idempotent and retryable at any time, for an active, suspended or deactivated admin. Responds
 * 200 only when every credential ended revoked (already revoked counts); 503 with Retry-After when
 * any revocation hit a concurrent change or an error (retry); 409 when a credential cannot be
 * revoked from its state. The body always lists per-credential results.
 */
adminUsersRouter.post('/:id/wallet-credentials/revoke', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasWritePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);

    // One's own credentials are revoked one by one under the second-factor rules (the minimum,
    // admin.second_factor.remove), on /api/admin/me/wallet-credentials.
    if (id === authContext.userId) {
      return c.json(
        {
          error: 'use_own_wallet_credential_route',
          error_description: 'Revoke your own credentials from My account',
        },
        403
      );
    }

    // The admin's home tenant is the tenant the account is stored under. A deactivated (soft
    // deleted) account is included: its credentials must still be revocable.
    const existing = await adapter.queryOne<{ id: string }>(
      'SELECT id FROM admin_users WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const authorityResponse = await requireAuthorityOverAccount(
      c,
      adapter,
      tenantId,
      authContext,
      id,
      ADMIN_PERMISSIONS.ADMIN_USERS_WRITE
    );
    if (authorityResponse) {
      return authorityResponse;
    }

    // The receipt is spent here, after every check that can still refuse the request.
    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'admin_credential.revoke',
      targetTenantId: tenantId,
      targetIds: [id],
      params: { scope: 'wallet_credentials' },
    });
    if (stepUpRefused) {
      return stepUpRefused;
    }

    const coreAdapter = createAuthContextFromHono(
      c as unknown as Context<{ Bindings: Env }>,
      tenantId
    ).coreAdapter;
    const credentialIds = await listRevocableAdminCredentialIds(coreAdapter, tenantId, id);

    const results: RevocationResult[] = [];
    for (const credentialId of credentialIds) {
      results.push({
        id: credentialId,
        outcome: await revokeAdminCredential(coreAdapter, tenantId, credentialId),
      });
    }
    const allRevoked = results.every((result) => endedRevoked(result.outcome));
    // Every revoked credential takes its Keyring factor with it, including ones an earlier call
    // revoked but could not finish: a failure here is reported for a retry.
    let factorsRetired = true;
    try {
      await retireKeyringFactorsOfRevokedCredentials(coreAdapter, adapter, tenantId, id);
    } catch {
      factorsRetired = false;
    }

    await createAuditLog(
      c,
      'admin_wallet_credential.revoked_all',
      id,
      allRevoked ? 'success' : 'failure',
      {
        credential_ids: credentialIds,
        revoked_count: results.filter((result) => endedRevoked(result.outcome)).length,
      }
    );

    c.header('Cache-Control', 'no-store');
    if (allRevoked && factorsRetired) {
      return c.json({ results, allRevoked }, 200);
    }
    if (!factorsRetired) {
      c.header('Retry-After', '1');
      return c.json({ results, allRevoked }, 503);
    }
    if (results.some((result) => result.outcome === 'conflict' || result.outcome === 'error')) {
      c.header('Retry-After', '1');
      return c.json({ results, allRevoked }, 503);
    }
    return c.json({ results, allRevoked }, 409);
  } catch {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/admins/:id/activate
 * Activate a suspended Admin user
 */
adminUsersRouter.post('/:id/activate', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasWritePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);

    // Check if user exists
    const existing = await userRepo.findByTenantAndId(tenantId, id);
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const authorityResponse = await requireAuthorityOverAccount(
      c,
      adapter,
      tenantId,
      authContext,
      id,
      ADMIN_PERMISSIONS.ADMIN_USERS_WRITE
    );
    if (authorityResponse) {
      return authorityResponse;
    }

    await runAuditedAdminMutation(c, adapter, async (db) => {
      const changed = await new AdminUserRepository(db).activateAccount(id);
      return { value: undefined, changed, audit: adminUserAudit('admin_user.activate', id) };
    });

    return c.json({ success: true, message: 'Admin user activated' });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/admins/:id/unlock
 * Unlock a locked Admin user
 */
adminUsersRouter.post('/:id/unlock', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  if (!hasWritePermission(authContext)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);

    // Check if user exists
    const existing = await userRepo.findByTenantAndId(tenantId, id);
    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const authorityResponse = await requireAuthorityOverAccount(
      c,
      adapter,
      tenantId,
      authContext,
      id,
      ADMIN_PERMISSIONS.ADMIN_USERS_WRITE
    );
    if (authorityResponse) {
      return authorityResponse;
    }

    await runAuditedAdminMutation(c, adapter, async (db) => {
      const changed = await new AdminUserRepository(db).unlockAccount(id);
      return { value: undefined, changed, audit: adminUserAudit('admin_user.unlock', id) };
    });

    return c.json({ success: true, message: 'Admin user unlocked' });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/admins/:id/roles
 * Assign a role to an Admin user
 */
adminUsersRouter.post('/:id/roles', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;
  const permissions = authContext.permissions || [];

  if (!hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);
    const roleRepo = new AdminRoleRepository(adapter);

    const id = c.req.param('id');
    const tenantId = getTenantIdFromContext(c);
    const roleAssignmentRepo = new AdminRoleAssignmentRepository(adapter, tenantId);

    // Check if user exists
    const user = await userRepo.findByTenantAndId(tenantId, id);
    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const body = await c.req.json<{
      role_id: string;
      scope_type?: 'global' | 'tenant' | 'org';
      scope_id?: string;
      expires_at?: number;
    }>();

    if (!body.role_id) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // Check if role exists
    const role = await roleRepo.getRole(body.role_id);
    if (!role) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Prevent cross-tenant role assignment while still allowing shared system roles.
    if (role.tenant_id !== tenantId && !(role.tenant_id === 'default' && role.is_system)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Check hierarchy - can only assign roles with lower hierarchy level
    if (!callerOutranks(authContext, role.hierarchy_level)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    const normalizedScope = normalizeAdminAssignmentScope(body.scope_type, body.scope_id, tenantId);
    if (!normalizedScope) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // The super admin is held through a global assignment only.
    if (!isScopeAllowedForRole(role.name, normalizedScope.scopeType)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // A global assignment is measured by the caller's global hierarchy, not the sum.
    if (
      normalizedScope.scopeType === 'global' &&
      !callerOutranksGlobally(authContext, role.hierarchy_level)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    if (normalizedScope.scopeType === 'global' && !hasGlobalAdminPermission(authContext, '*')) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    if (
      body.expires_at !== undefined &&
      (!Number.isFinite(body.expires_at) || body.expires_at <= 0)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    const placementRefusal = ensureCrossTenantPlacement(c, c.env, {
      scopeType: normalizedScope.scopeType,
      homeTenantId: user.tenant_id,
    });
    if (placementRefusal) {
      return placementRefusal;
    }

    const duplicate = await roleAssignmentRepo.assignmentExists({
      adminUserId: id,
      adminRoleId: body.role_id,
      scopeType: normalizedScope.scopeType,
      scopeId: normalizedScope.scopeId,
    });
    if (duplicate) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_CONFLICT);
    }

    // Validated and not a duplicate: the receipt is spent here, right before the grant.
    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'admin.role.grant',
      targetTenantId: tenantId,
      targetIds: [id, body.role_id],
      params: {
        role: body.role_id,
        scope_type: normalizedScope.scopeType,
        scope_id: normalizedScope.scopeId ?? null,
        expires_at: body.expires_at ?? null,
      },
    });
    if (stepUpRefused) return stepUpRefused;

    // Create assignment
    const assignment = await runAuditedAdminMutation(c, adapter, async (db) => ({
      value: await new AdminRoleAssignmentRepository(db, tenantId).assignRole({
        tenant_id: tenantId,
        admin_user_id: id,
        admin_role_id: body.role_id,
        scope_type: normalizedScope.scopeType,
        scope_id: normalizedScope.scopeId ?? undefined,
        expires_at: body.expires_at,
        assigned_by: authContext.userId,
      }),
      audit: adminUserAudit('admin_user.role_assign', id, {
        role_id: body.role_id,
        role_name: role.name,
        scope_type: normalizedScope.scopeType,
        scope_id: normalizedScope.scopeId,
      }),
    }));

    return c.json(assignment, 201);
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * DELETE /api/admin/admins/:id/role-assignments/:assignmentId
 * Remove a specific role assignment from an Admin user.
 */
adminUsersRouter.delete('/:id/role-assignments/:assignmentId', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;
  const permissions = authContext.permissions || [];

  if (!hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);
    const roleRepo = new AdminRoleRepository(adapter);

    const id = c.req.param('id');
    const assignmentId = c.req.param('assignmentId');
    const tenantId = getTenantIdFromContext(c);
    const roleAssignmentRepo = new AdminRoleAssignmentRepository(adapter, tenantId);

    const user = await userRepo.findByTenantAndId(tenantId, id);
    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const assignment = await roleAssignmentRepo.getAssignment(assignmentId);
    if (!assignment || assignment.admin_user_id !== id) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const role = await roleRepo.getRole(assignment.admin_role_id);
    if (!role) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    if (!mayRemoveAssignment(authContext, assignment.scope_type, role.hierarchy_level)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    if (isPlatformAdminRole(role.name)) {
      const assignmentPermanent =
        assignment.expires_at === null || assignment.expires_at === undefined;
      if (
        await wouldLeaveNoPlatformAdmin(
          adapter,
          tenantId,
          role.id,
          true,
          { assignmentId },
          assignmentPermanent
        )
      ) {
        return lastPlatformAdminResponse(c, 'role');
      }
      if (id === authContext.userId) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
      }
    }

    const tenantAdminRefusal = await ensureTenantKeepsAdmin(c, adapter, tenantId, {
      assignmentId,
    });
    if (tenantAdminRefusal) {
      return tenantAdminRefusal;
    }

    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'admin.role.revoke',
      targetTenantId: tenantId,
      targetIds: [id, role.id],
      params: {
        role: role.id,
        assignment_id: assignmentId,
        scope_type: assignment.scope_type,
        scope_id: assignment.scope_id ?? null,
      },
      onlyAffectsAdminId: id,
      approvalSummary: {
        ...adminSummary(user),
        ...roleSummary(role),
        role_scope: assignment.scope_type,
      },
    });
    if (stepUpRefused) return stepUpRefused;

    const assignmentRefusal = await runAuditedAdminMutation(
      c,
      adapter,
      async (db): Promise<{ value: Refusal | null; audit: AdminAuditRowInput | null }> => {
        const txAssignmentRepo = new AdminRoleAssignmentRepository(db, tenantId);
        const removed = await txAssignmentRepo.removeAssignmentById(
          assignmentId,
          allOfGuards(
            isPlatformAdminRole(role.name)
              ? roleKeepsHolderGuard(db, tenantId, role.id, true, { assignmentId })
              : undefined,
            role.name === ADMIN_ROLES.TENANT_ADMIN
              ? tenantKeepsAdminGuard(db, tenantId, { assignmentId })
              : undefined
          )
        );
        if (!removed) {
          // Gone, or the last administrator by the time the write ran: another request got there first.
          if (!(await txAssignmentRepo.getAssignment(assignmentId))) {
            return {
              value: NOT_FOUND_REFUSAL,
              audit: null,
            };
          }
          return {
            value:
              isPlatformAdminRole(role.name) &&
              (await wouldLeaveNoPlatformAdmin(
                db,
                tenantId,
                role.id,
                true,
                { assignmentId },
                assignment.expires_at === null || assignment.expires_at === undefined
              ))
                ? lastPlatformAdminResponse(c, 'role')
                : lastTenantAdminResponse(c),
            audit: null,
          };
        }
        return {
          value: null,
          audit: adminUserAudit('admin_user.role_assignment_remove', id, {
            assignment_id: assignmentId,
            role_id: role.id,
            role_name: role.name,
            scope_type: assignment.scope_type,
            scope_id: assignment.scope_id,
          }),
        };
      }
    );
    if (assignmentRefusal) {
      return refusalResponse(c, assignmentRefusal);
    }

    return c.json({ success: true, message: 'Role assignment removed' });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * DELETE /api/admin/admins/:id/roles/:roleId
 * Remove a role from an Admin user
 */
adminUsersRouter.delete('/:id/roles/:roleId', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;
  const permissions = authContext.permissions || [];

  if (!hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE)) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
  }

  try {
    const adapter = getAdminAdapter(c);
    const userRepo = new AdminUserRepository(adapter);
    const roleRepo = new AdminRoleRepository(adapter);

    const id = c.req.param('id');
    const roleId = c.req.param('roleId');
    const tenantId = getTenantIdFromContext(c);
    const roleAssignmentRepo = new AdminRoleAssignmentRepository(adapter, tenantId);

    // Check if user exists
    const user = await userRepo.findByTenantAndId(tenantId, id);
    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const role = await roleRepo.getRole(roleId);
    if (!role) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // This removes the role under every scope the user holds it in: each is judged as removing
    // that assignment by its ID would be.
    const held = (await roleAssignmentRepo.getAssignmentsByUser(id, true)).filter(
      (assignment) => assignment.admin_role_id === roleId
    );
    if (
      !held.every((assignment) =>
        mayRemoveAssignment(authContext, assignment.scope_type, role.hierarchy_level)
      )
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    if (isPlatformAdminRole(role.name)) {
      const heldPermanent =
        held.length === 0 ||
        held.some((item) => item.expires_at === null || item.expires_at === undefined);
      if (
        await wouldLeaveNoPlatformAdmin(
          adapter,
          tenantId,
          roleId,
          true,
          { adminUserId: id },
          heldPermanent
        )
      ) {
        return lastPlatformAdminResponse(c, 'role');
      }
    }

    // Prevent removing own ar_super_admin role
    if (id === authContext.userId) {
      if (isPlatformAdminRole(role.name)) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
      }
    }

    // Only the role's own assignments go; what the admin holds through a group stays.
    if (role.name === ADMIN_ROLES.TENANT_ADMIN) {
      const tenantAdminRefusal = await ensureTenantKeepsAdmin(c, adapter, tenantId, {
        adminUserId: id,
        directOnly: true,
      });
      if (tenantAdminRefusal) {
        return tenantAdminRefusal;
      }
    }

    if (held.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'admin.role.revoke',
      targetTenantId: tenantId,
      targetIds: [id, roleId],
      params: { role: roleId },
      onlyAffectsAdminId: id,
      approvalSummary: { ...adminSummary(user), ...roleSummary(role) },
    });
    if (stepUpRefused) return stepUpRefused;

    const roleRefusal = await runAuditedAdminMutation(
      c,
      adapter,
      async (db): Promise<{ value: Refusal | null; audit: AdminAuditRowInput | null }> => {
        const txAssignmentRepo = new AdminRoleAssignmentRepository(db, tenantId);
        const removed = await txAssignmentRepo.removeAssignment(
          id,
          roleId,
          undefined,
          undefined,
          allOfGuards(
            isPlatformAdminRole(role.name)
              ? roleKeepsHolderGuard(db, tenantId, roleId, true, { adminUserId: id })
              : undefined,
            role.name === ADMIN_ROLES.TENANT_ADMIN
              ? tenantKeepsAdminGuard(db, tenantId, { adminUserId: id, directOnly: true })
              : undefined
          )
        );

        if (!removed) {
          // Nothing held (404), or the last administrator by the time the write ran.
          const stillHeld = (await txAssignmentRepo.getAssignmentsByUser(id, true)).some(
            (assignment) => assignment.admin_role_id === roleId
          );
          if (!stillHeld) {
            return {
              value: NOT_FOUND_REFUSAL,
              audit: null,
            };
          }
          return {
            value:
              isPlatformAdminRole(role.name) &&
              (await wouldLeaveNoPlatformAdmin(
                db,
                tenantId,
                roleId,
                true,
                { adminUserId: id },
                true
              ))
                ? lastPlatformAdminResponse(c, 'role')
                : lastTenantAdminResponse(c),
            audit: null,
          };
        }
        return {
          value: null,
          audit: adminUserAudit('admin_user.role_remove', id, { role_id: roleId }),
        };
      }
    );
    if (roleRefusal) {
      return refusalResponse(c, roleRefusal);
    }

    return c.json({ success: true, message: 'Role removed' });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

export default adminUsersRouter;
