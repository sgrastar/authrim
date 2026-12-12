import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  ADMIN_PERMISSIONS,
  AdminGroupRepository,
  AdminRoleRepository,
  AdminUserRepository,
  generateAdminInvitationCode,
  generateId,
  produceNotificationDelivery,
  getTenantIdFromContext,
  hashAdminInvitationCode,
  hasAdminPermission,
  hasGlobalAdminPermission,
  normalizeAdminInvitationIpRanges,
  requireDedicatedAdminDatabaseAdapter,
  adminAuthMiddleware,
  ADMIN_ROLES,
} from '@authrim/ar-lib-core';
import { ensureCrossTenantPlacement } from './cross-tenant-placement';
import { writeAdminAuditLog } from '../../admin-shared';
import { requireAdminStepUp } from '../../admin-step-up-gate';
import { refuseWhileCapabilityOff } from '../../capability-authorization';
import {
  NO_STORE_HEADERS,
  handoffPreconditionRefusal,
  holdsCodeHandoffPermission,
  readCodeDelivery,
  resendByHandoff,
  roleAllowedForHandoff,
  type CodeDelivery,
} from './admin-invitation-code-handoff';
import {
  callerOutranks,
  callerOutranksGlobally,
  mayRemoveAssignment,
} from './admin-role-authority';

const DEFAULT_INVITATION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EMAIL_LENGTH = 320;
const MAX_ADMIN_NAME_LENGTH = 200;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_INVITATION_GROUPS = 10;

/** The admin groups named by an invitation: distinct IDs, at most a few; null when malformed. */
function readGroupIds(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_INVITATION_GROUPS) return null;
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > MAX_IDENTIFIER_LENGTH)
      return null;
    ids.add(item.trim());
  }
  return [...ids];
}

interface AdminInvitationGroupJsonEntry {
  id: string;
  admin_group_id: string;
  group_display_name: string;
  group_revision: number;
  created_at?: number;
}

function parseInvitationGroupsJson(
  raw: string | null | undefined
): AdminInvitationGroupJsonEntry[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Record<string, unknown> =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).admin_group_id === 'string'
      )
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : String(item.admin_group_id),
        admin_group_id: String(item.admin_group_id),
        group_display_name:
          typeof item.group_display_name === 'string'
            ? item.group_display_name
            : String(item.admin_group_id),
        group_revision: Number(item.group_revision ?? 1),
        ...(item.created_at !== undefined ? { created_at: Number(item.created_at) } : {}),
      }))
      .sort((a, b) => a.admin_group_id.localeCompare(b.admin_group_id));
  } catch {
    return [];
  }
}

interface AdminInvitationRow {
  id: string;
  tenant_id: string;
  email: string;
  name: string | null;
  code_hash: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  admin_role_id: string;
  role_name: string;
  role_display_name: string | null;
  scope_type: 'global' | 'tenant';
  scope_id: string | null;
  role_expires_at: number | null;
  ip_restriction_enabled: number;
  allowed_ip_ranges_json: string;
  groups_json?: string | null;
  expires_at: number;
  last_sent_at: number;
  last_delivery_status: 'pending' | 'sent' | 'failed';
  /** How the code reached the person invited; absent on a database without the column ('email'). */
  code_delivery?: CodeDelivery;
  accepted_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export const adminInvitationsRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

type AdminInvitationContext = Context<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>;

adminInvitationsRouter.use(
  '*',
  adminAuthMiddleware({ requirePermissions: [ADMIN_PERMISSIONS.ADMIN_USERS_READ] })
);

function getAdapter(c: AdminInvitationContext) {
  return requireDedicatedAdminDatabaseAdapter(c.env, 'admin-invitations');
}

function hasInvitationWritePermission(auth: AdminAuthContext): boolean {
  const permissions = auth.permissions ?? [];
  return (
    hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_USERS_WRITE) &&
    hasAdminPermission(permissions, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE)
  );
}

/**
 * Whether the caller may hand out `role` by invitation, for `scopeType`: the role ranks below
 * them, and a global one below their global rank. The one exception is a peer `ar_super_admin`
 * invitation from a caller holding the wildcard from a global assignment. Creating and resending
 * an invitation both ask it (a resend brings the invitation back, so it grants the role again).
 */
function callerMayInviteRole(
  auth: AdminAuthContext,
  role: { name: string; hierarchy_level: number },
  scopeType: 'tenant' | 'global'
): boolean {
  const invitingPeerSuperAdmin =
    role.name === ADMIN_ROLES.SUPER_ADMIN && hasGlobalAdminPermission(auth, '*');
  if (invitingPeerSuperAdmin) return true;
  if (auth.hierarchyLevel !== undefined && role.hierarchy_level >= auth.hierarchyLevel) {
    return false;
  }
  // A machine's level is 0, so a role with a negative level would pass the comparison above; a
  // machine does not hand out such a role by this path (the code handoff has its own rules).
  if (auth.authMethod === 'machine_access_token' && role.hierarchy_level < 0) return false;
  return scopeType !== 'global' || callerOutranksGlobally(auth, role.hierarchy_level);
}

function formatInvitation(row: AdminInvitationRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    email: row.email,
    name: row.name,
    status: row.status,
    role: {
      id: row.admin_role_id,
      name: row.role_name,
      display_name: row.role_display_name,
    },
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    role_expires_at: row.role_expires_at,
    ip_restriction_enabled: Boolean(row.ip_restriction_enabled),
    allowed_ip_ranges: parseRanges(row.allowed_ip_ranges_json),
    expires_at: row.expires_at,
    last_sent_at: row.last_sent_at,
    last_delivery_status: row.last_delivery_status,
    code_delivery: row.code_delivery ?? 'email',
    accepted_at: row.accepted_at,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseRanges(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? (parsed as unknown[]).filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

function resolveJoinUrl(env: Env): string | null {
  if (!env.ADMIN_UI_URL) return null;
  try {
    const url = new URL(env.ADMIN_UI_URL);
    const isLoopback =
      url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
      return null;
    }
    return new URL('/admin/join', url.origin).href;
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    const replacements: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return replacements[character];
  });
}

function invitationEmail(input: {
  code: string;
  joinUrl: string;
  roleName: string;
  expiresAt: number;
}) {
  const expiresAt = new Date(input.expiresAt).toISOString();
  const text = `You have been invited to administer Authrim.

Open the official Authrim Admin site yourself and enter this one-time enrollment code:
${input.joinUrl}

Enrollment code: ${input.code}
Role: ${input.roleName}
Expires: ${expiresAt}

This code can only bootstrap Passkey registration. Authrim will ask you to authenticate with the newly registered Passkey before activating the administrator account. Do not share this code.`;

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"></head>
<body style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h2>Authrim administrator invitation</h2>
  <p>Open the official Authrim Admin site yourself and enter this one-time enrollment code.</p>
  <p><strong>Official address:</strong><br><code>${escapeHtml(input.joinUrl)}</code></p>
  <p style="font-size:24px;letter-spacing:0.12em"><strong>${escapeHtml(input.code)}</strong></p>
  <p><strong>Role:</strong> ${escapeHtml(input.roleName)}<br><strong>Expires:</strong> ${escapeHtml(expiresAt)}</p>
  <p>This code can only bootstrap Passkey registration. Authrim will ask you to authenticate with the newly registered Passkey before activating the administrator account.</p>
  <p style="color:#666">Do not share this code. If you did not expect this invitation, ignore this email.</p>
</body></html>`;

  return { text, html };
}

async function sendInvitationEmail(
  c: AdminInvitationContext,
  input: {
    deliveryId: string;
    email: string;
    code: string;
    roleName: string;
    expiresAt: number;
  }
): Promise<{ success: boolean; error?: string }> {
  const joinUrl = resolveJoinUrl(c.env);
  if (!joinUrl) return { success: false, error: 'ADMIN_UI_URL is not configured as a safe origin' };

  try {
    const content = invitationEmail({
      code: input.code,
      joinUrl,
      roleName: input.roleName,
      expiresAt: input.expiresAt,
    });
    const delivery = await produceNotificationDelivery(c.env, {
      owner: { owner: 'tenant', tenantId: getTenantIdFromContext(c) },
      intentId: `admin-invitation:${input.deliveryId}`,
      outboxId: `notification:${input.deliveryId}`,
      notificationKind: 'admin.admin-invitation',
      idempotencyKey: `admin-invitation:${input.deliveryId}`,
      expiresAt: Math.floor(input.expiresAt / 1000),
      payload: {
        channel: 'email',
        to: input.email,
        from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
        subject: 'Authrim administrator invitation',
        body: content.html,
        metadata: { textBody: content.text },
      },
    });
    return delivery.delivery !== 'permanent_failure'
      ? { success: true }
      : { success: false, error: 'Email delivery provider rejected the message' };
  } catch {
    return { success: false, error: 'Email delivery provider failed' };
  }
}

adminInvitationsRouter.get('/', async (c) => {
  const adapter = getAdapter(c);
  const tenantId = getTenantIdFromContext(c);
  const includeCompleted = c.req.query('include_completed') === 'true';
  const now = Date.now();
  const rows = await adapter.query<AdminInvitationRow>(
    `SELECT i.*,
            CASE WHEN i.status = 'pending' AND i.expires_at <= ?
                 THEN 'expired' ELSE i.status END AS status,
            i.admin_role_name AS role_name,
            i.admin_role_display_name AS role_display_name
       FROM admin_invitations i
      WHERE i.tenant_id = ? ${includeCompleted ? '' : "AND i.status = 'pending' AND i.expires_at > ?"}
      ORDER BY i.created_at DESC
      LIMIT 100`,
    includeCompleted ? [now, tenantId] : [now, tenantId, now]
  );
  return c.json({ items: rows.map(formatInvitation), total: rows.length });
});

adminInvitationsRouter.post('/', async (c) => {
  const auth = c.get('adminAuth') as AdminAuthContext;
  if (!hasInvitationWritePermission(auth)) {
    return c.json({ error: 'insufficient_permissions' }, 403);
  }

  const body = await c.req.json<Record<string, unknown>>();
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const roleId = typeof body.role_id === 'string' ? body.role_id.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : null;
  const requestedScopeType = body.scope_type;
  const requestedScopeId = typeof body.scope_id === 'string' ? body.scope_id.trim() : null;
  const roleExpiresAt = body.role_expires_at;
  const expiresInHours = body.expires_in_hours;
  const restrictionRequested = body.ip_restriction_enabled;
  const groupIds = readGroupIds(body.group_ids);
  const codeDelivery = readCodeDelivery(body.code_delivery);
  if (
    groupIds === null ||
    codeDelivery === null ||
    // The handoff's own lifetime field means nothing to an e-mailed code.
    (codeDelivery === 'email' && body.expires_in_minutes !== undefined) ||
    !email ||
    email.length > MAX_EMAIL_LENGTH ||
    !/^\S+@\S+\.\S+$/.test(email) ||
    !roleId ||
    roleId.length > MAX_IDENTIFIER_LENGTH ||
    (body.name !== undefined && body.name !== null && typeof body.name !== 'string') ||
    (name !== null && name.length > MAX_ADMIN_NAME_LENGTH) ||
    (requestedScopeType !== undefined &&
      requestedScopeType !== 'global' &&
      requestedScopeType !== 'tenant') ||
    (body.scope_id !== undefined && body.scope_id !== null && typeof body.scope_id !== 'string') ||
    (requestedScopeId !== null && requestedScopeId.length > MAX_IDENTIFIER_LENGTH) ||
    (roleExpiresAt !== undefined && typeof roleExpiresAt !== 'number') ||
    (expiresInHours !== undefined && typeof expiresInHours !== 'number') ||
    (restrictionRequested !== undefined && typeof restrictionRequested !== 'boolean')
  ) {
    return c.json(
      { error: 'invalid_request', error_description: 'email and role_id are required' },
      400
    );
  }

  // An invitation delivered by e-mail makes the deployment send mail on an administrator's
  // request: refused, before anything is written, while admin_sent_email is off. A code handoff
  // sends no e-mail and is not affected.
  if (codeDelivery === 'email') {
    const capabilityOff = await refuseWhileCapabilityOff(c, 'admin_sent_email');
    if (capabilityOff) return capabilityOff;
  }

  // The code handoff: every condition that does not need the role is checked first, before
  // anything is read or written. Only a global machine holding the dedicated permission, with the
  // platform switch on, gets this far (see admin-invitation-code-handoff.ts).
  const handoff = codeDelivery === 'response';
  let handoffTtlMs = 0;
  if (handoff) {
    const precondition = await handoffPreconditionRefusal(c.env, auth, body);
    if ('error' in precondition) return c.json({ error: precondition.error }, precondition.status);
    if (requestedScopeType === 'global') return c.json({ error: 'invalid_scope' }, 400);
    if (groupIds.length > 0) {
      return c.json({ error: 'code_handoff_groups_not_supported' }, 400);
    }
    handoffTtlMs = precondition.ttlMs;
  }

  const adapter = getAdapter(c);
  const tenantId = getTenantIdFromContext(c);
  const now = Date.now();
  const userRepo = new AdminUserRepository(adapter);
  if (await userRepo.findByEmail(tenantId, email)) {
    return c.json(
      { error: 'admin_exists', error_description: 'An Admin already uses this email' },
      409
    );
  }
  const role = await new AdminRoleRepository(adapter).getRole(roleId);
  if (!role || (role.tenant_id !== tenantId && !(role.tenant_id === 'default' && role.is_system))) {
    return c.json({ error: 'role_not_found' }, 404);
  }
  // A global invitation (and an ar_super_admin one is always global) takes effect for every tenant,
  // so it needs the wildcard from a global assignment, not one that is only held for this tenant.
  const wildcardAuthority = hasGlobalAdminPermission(auth, '*');
  // In handoff mode the dedicated permission is the authorization for the role, within the
  // limits `roleAllowedForHandoff` sets; the hierarchy comparison (a machine ranks 0) is for every
  // other caller and mode, and is not weakened for them.
  if (handoff) {
    if (!(await roleAllowedForHandoff(new AdminRoleRepository(adapter), role))) {
      return c.json({ error: 'code_handoff_role_not_allowed' }, 403);
    }
  } else if (!callerMayInviteRole(auth, role, 'tenant')) {
    return c.json({ error: 'insufficient_permissions' }, 403);
  }

  const scopeType =
    requestedScopeType ?? (role.name === ADMIN_ROLES.SUPER_ADMIN ? 'global' : 'tenant');
  const scopeId = scopeType === 'tenant' ? requestedScopeId || tenantId : null;
  if (
    (role.name === ADMIN_ROLES.SUPER_ADMIN && scopeType !== 'global') ||
    (scopeType === 'global' && !wildcardAuthority) ||
    (scopeType === 'tenant' && scopeId !== tenantId)
  ) {
    return c.json({ error: 'invalid_scope' }, 400);
  }
  // A global invitation is a global assignment once accepted, so the role is measured by the
  // caller's global hierarchy (a peer ar_super_admin invitation is the one exception, as above).
  if (!handoff && !callerMayInviteRole(auth, role, scopeType)) {
    return c.json({ error: 'insufficient_permissions' }, 403);
  }
  // The invited admin is homed in this (request) tenant.
  const placementRefusal = ensureCrossTenantPlacement(c, c.env, {
    scopeType,
    homeTenantId: tenantId,
  });
  if (placementRefusal) return placementRefusal;
  // The groups the admin joins on enrolment: the caller must be able to give every role each one
  // gives now, and the invitation keeps the version judged, so a group whose grants change before
  // enrolment is not joined.
  const groups = new AdminGroupRepository(adapter, tenantId);
  const groupRevisions: Array<{ id: string; name: string; revision: number }> = [];
  for (const groupId of groupIds) {
    const [group, snapshot] = await Promise.all([
      groups.get(groupId),
      groups.grantSnapshot(groupId),
    ]);
    if (!group || !snapshot) return c.json({ error: 'admin_group_not_found' }, 404);
    if (!snapshot.grants.every((grant) => callerOutranks(auth, grant.hierarchy_level))) {
      return c.json({ error: 'insufficient_permissions' }, 403);
    }
    groupRevisions.push({ id: groupId, name: group.display_name, revision: snapshot.revision });
  }
  if (roleExpiresAt !== undefined && (!Number.isFinite(roleExpiresAt) || roleExpiresAt <= now)) {
    return c.json({ error: 'invalid_role_expiry' }, 400);
  }

  const restrictionEnabled = restrictionRequested === true;
  const rangeValidation = normalizeAdminInvitationIpRanges(body.allowed_ip_ranges ?? []);
  if (!rangeValidation.valid || (restrictionEnabled && rangeValidation.ranges.length === 0)) {
    return c.json(
      {
        error: 'invalid_ip_ranges',
        error_description: rangeValidation.error ?? 'At least one IP range is required',
      },
      400
    );
  }
  const allowedIpRanges = restrictionEnabled ? rangeValidation.ranges : [];

  const requestedTtl = handoff ? handoffTtlMs : (expiresInHours ?? 24) * 60 * 60 * 1000;
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0 || requestedTtl > MAX_INVITATION_TTL_MS) {
    return c.json({ error: 'invalid_expiry' }, 400);
  }

  // A pending invitation that has run out does not count; it is marked expired only after the
  // step-up, so a refused request changes nothing.
  const pending = await adapter.queryOne<{ id: string }>(
    "SELECT id FROM admin_invitations WHERE tenant_id = ? AND email = ? AND status = 'pending' AND expires_at > ? LIMIT 1",
    [tenantId, email, now]
  );
  if (pending) {
    return c.json(
      { error: 'invitation_exists', error_description: 'A pending invitation already exists' },
      409
    );
  }

  // Redeeming the invitation creates a role assignment, so creating it is a role grant. All checks
  // above have passed; the receipt is spent here, right before the invitation is written. Only
  // request inputs are bound (the TTL, not the absolute expiry), so the console's repeat matches.
  // The handoff is authorized by its dedicated permission, which only a machine can hold, so the
  // human step-up does not apply to it; no other caller or mode skips it.
  const stepUpRefused = handoff
    ? null
    : await requireAdminStepUp(c as never, {
        operation: 'admin.role.grant',
        targetTenantId: tenantId,
        targetIds: [email, role.id],
        params: {
          invitation: 'create',
          email,
          role: role.id,
          scope_type: scopeType,
          scope_id: scopeId,
          role_expires_at: roleExpiresAt ?? null,
          expires_in_hours: expiresInHours ?? null,
          ip_restriction_enabled: restrictionEnabled,
          allowed_ip_ranges: [...allowedIpRanges].sort(),
          ...(groupIds.length > 0 ? { admin_groups: [...groupIds].sort() } : {}),
        },
      });
  if (stepUpRefused) return stepUpRefused;

  await adapter.execute(
    `UPDATE admin_invitations
        SET status = 'expired', pending_email_key = NULL, updated_at = ?
      WHERE tenant_id = ? AND email = ? AND status = 'pending' AND expires_at <= ?`,
    [now, tenantId, email, now]
  );

  const code = generateAdminInvitationCode();
  const codeHash = await hashAdminInvitationCode(code);
  const expiresAt = now + (requestedTtl || DEFAULT_INVITATION_TTL_MS);
  const invitationId = generateId();
  const adminUserId = generateId();

  try {
    const groupsJson = JSON.stringify(
      groupRevisions.map((group) => ({
        id: generateId(),
        admin_group_id: group.id,
        group_display_name: group.name,
        group_revision: group.revision,
        created_at: now,
      }))
    );
    await adapter.execute(
      `INSERT INTO admin_invitations (
         id, tenant_id, admin_user_id, email, name, code_hash, status, admin_role_id,
         scope_type, scope_id, role_expires_at, ip_restriction_enabled,
         allowed_ip_ranges_json, expires_at, last_sent_at,
         last_delivery_status, created_by, created_at, updated_at, pending_email_key,
         admin_role_name, admin_role_display_name, groups_json${handoff ? ', code_delivery' : ''}
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ${
         // Constants, never request input. An e-mailed invitation leaves the column to its
         // default, so it also works against a database the migration has not reached yet.
         handoff ? "'sent'" : "'pending'"
       }, ?, ?, ?, ?, ?, ?, ?${handoff ? ", 'response'" : ''})`,
      [
        invitationId,
        tenantId,
        adminUserId,
        email,
        name || null,
        codeHash,
        role.id,
        scopeType,
        scopeId,
        roleExpiresAt ?? null,
        restrictionEnabled ? 1 : 0,
        JSON.stringify(allowedIpRanges),
        expiresAt,
        now,
        auth.userId,
        now,
        now,
        email,
        role.name,
        role.display_name,
        groupsJson,
      ]
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return c.json(
        { error: 'invitation_exists', error_description: 'A pending invitation already exists' },
        409
      );
    }
    throw error;
  }

  if (handoff) {
    // No e-mail. The code goes back in this response only: it is not logged, audited or stored
    // (the invitation keeps its hash), and the response is kept out of every cache.
    await writeAdminAuditLog(c, {
      action: 'admin_invitation.create',
      resourceType: 'admin_invitation',
      resourceId: invitationId,
      result: 'success',
      severity: 'critical',
      metadata: {
        invited_email: email,
        role_id: role.id,
        scope_type: scopeType,
        ip_restriction_enabled: restrictionEnabled,
        allowed_ip_ranges: allowedIpRanges,
        email_sent: false,
        // The machine actor is recorded with every audit row (admin_actor_*).
        code_delivery: 'response',
      },
    });
    return c.json(
      {
        id: invitationId,
        email,
        expires_at: expiresAt,
        email_sent: false,
        code_delivery: 'response',
        code,
        join_url: resolveJoinUrl(c.env),
      },
      201,
      NO_STORE_HEADERS
    );
  }

  const delivery = await sendInvitationEmail(c, {
    deliveryId: invitationId,
    email,
    code,
    roleName: role.display_name || role.name,
    expiresAt,
  });
  await adapter.execute(
    "UPDATE admin_invitations SET last_delivery_status = ?, last_delivery_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
    [
      delivery.success ? 'sent' : 'failed',
      delivery.error?.slice(0, 500) ?? null,
      Date.now(),
      invitationId,
    ]
  );
  await writeAdminAuditLog(c, {
    action: 'admin_invitation.create',
    resourceType: 'admin_invitation',
    resourceId: invitationId,
    result: delivery.success ? 'success' : 'failure',
    severity: 'critical',
    metadata: {
      invited_email: email,
      role_id: role.id,
      scope_type: scopeType,
      ip_restriction_enabled: restrictionEnabled,
      allowed_ip_ranges: allowedIpRanges,
      email_sent: delivery.success,
      code_delivery: 'email',
    },
  });

  if (!delivery.success) {
    return c.json(
      {
        error: 'email_delivery_failed',
        error_description: delivery.error,
        invitation_id: invitationId,
      },
      502
    );
  }
  return c.json({ id: invitationId, email, expires_at: expiresAt, email_sent: true }, 201);
});

adminInvitationsRouter.post('/:id/resend', async (c) => {
  const auth = c.get('adminAuth') as AdminAuthContext;
  if (!hasInvitationWritePermission(auth))
    return c.json({ error: 'insufficient_permissions' }, 403);

  const adapter = getAdapter(c);
  const tenantId = getTenantIdFromContext(c);
  const invitation = await adapter.queryOne<AdminInvitationRow>(
    `SELECT i.*, i.admin_role_name AS role_name,
            i.admin_role_display_name AS role_display_name
       FROM admin_invitations i
      WHERE i.id = ? AND i.tenant_id = ? AND i.status = 'pending'`,
    [c.req.param('id'), tenantId]
  );
  if (!invitation) return c.json({ error: 'invitation_not_found' }, 404);

  // The way the new code is delivered: by e-mail unless the body asks for a handoff. An invitation
  // whose code was handed over, or a request that asks for a handoff, goes through its own path.
  let resendBody: Record<string, unknown> = {};
  try {
    // Earlier callers sent no body at all; one that cannot be read keeps the e-mail default.
    const parsed: unknown = JSON.parse(await c.req.text());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      resendBody = parsed as Record<string, unknown>;
    }
  } catch {
    resendBody = {};
  }
  const requestedDelivery = readCodeDelivery(resendBody.code_delivery);
  if (requestedDelivery === null) return c.json({ error: 'invalid_request' }, 400);
  if (requestedDelivery === 'response' || (invitation.code_delivery ?? 'email') === 'response') {
    return resendByHandoff({
      c,
      auth,
      adapter,
      tenantId,
      invitation,
      body: resendBody,
      requested: requestedDelivery,
    });
  }

  // The e-mail resend sends mail on an administrator's request (the handoff path above does not).
  {
    const capabilityOff = await refuseWhileCapabilityOff(c, 'admin_sent_email');
    if (capabilityOff) return capabilityOff;
  }

  // A resend gives the invitation a new code and a new 24 hours, which brings an expired one back.
  // An invitation for a global assignment (an ar_super_admin one always is) takes effect for every
  // tenant once accepted, so bringing it back takes the wildcard from a global assignment, as
  // creating it did.
  if (
    (invitation.scope_type === 'global' || invitation.role_name === ADMIN_ROLES.SUPER_ADMIN) &&
    !hasGlobalAdminPermission(auth, '*')
  ) {
    return c.json({ error: 'insufficient_permissions' }, 403);
  }
  // Placement policy (D9): never bring back a global invitation for a non-default home tenant.
  const placementRefusal = ensureCrossTenantPlacement(c, c.env, {
    scopeType: invitation.scope_type,
    homeTenantId: tenantId,
  });
  if (placementRefusal) return placementRefusal;

  // The invitation's own role, as it is now (its rank may have changed since): bringing the
  // invitation back grants it again, so the caller must be allowed to, as when creating it.
  const role = await new AdminRoleRepository(adapter).getRole(invitation.admin_role_id);
  if (!role || (role.tenant_id !== tenantId && !(role.tenant_id === 'default' && role.is_system))) {
    return c.json({ error: 'role_not_found' }, 404);
  }
  if (!callerMayInviteRole(auth, role, invitation.scope_type === 'global' ? 'global' : 'tenant')) {
    return c.json({ error: 'insufficient_permissions' }, 403);
  }

  // The groups the invitation names hand out their roles on enrolment, as long as each is still
  // the version it was made with: bringing it back is giving those roles again, so the caller must
  // outrank them, as when adding a member. A group that changed since will not be joined anyway.
  const invitationGroups = parseInvitationGroupsJson(invitation.groups_json);
  const groups = new AdminGroupRepository(adapter, tenantId);
  for (const named of invitationGroups) {
    const snapshot = await groups.grantSnapshot(named.admin_group_id);
    if (!snapshot || snapshot.revision !== Number(named.group_revision)) continue;
    if (!snapshot.grants.every((grant) => callerOutranks(auth, grant.hierarchy_level))) {
      return c.json({ error: 'insufficient_permissions' }, 403);
    }
  }

  // A resend issues a new code and a new validity window, bringing an expired invitation back, so
  // it is a role grant again. Spent right before the update.
  const stepUpRefused = await requireAdminStepUp(c as never, {
    operation: 'admin.role.grant',
    targetTenantId: tenantId,
    targetIds: [invitation.email, invitation.admin_role_id],
    params: {
      invitation: 'resend',
      invitation_id: invitation.id,
      email: invitation.email,
      role: invitation.admin_role_id,
      scope_type: invitation.scope_type,
      scope_id: invitation.scope_id,
      role_expires_at: invitation.role_expires_at,
      ...(invitationGroups.length > 0
        ? {
            admin_groups: invitationGroups.map(
              (group) => `${group.admin_group_id}@${Number(group.group_revision)}`
            ),
          }
        : {}),
    },
  });
  if (stepUpRefused) return stepUpRefused;

  const code = generateAdminInvitationCode();
  const now = Date.now();
  const expiresAt = now + DEFAULT_INVITATION_TTL_MS;
  const updated = await adapter.execute(
    `UPDATE admin_invitations
        SET code_hash = ?, expires_at = ?, last_sent_at = ?,
            last_delivery_status = 'pending', last_delivery_error = NULL,
            enrollment_token_hash = NULL, enrollment_phase = NULL,
            enrollment_expires_at = NULL, enrollment_json = NULL,
            updated_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'pending' AND code_hash = ?`,
    [
      await hashAdminInvitationCode(code),
      expiresAt,
      now,
      now,
      invitation.id,
      tenantId,
      invitation.code_hash,
    ]
  );
  if (!updated || updated.rowsAffected !== 1) {
    return c.json({ error: 'invitation_resend_conflict' }, 409);
  }
  const delivery = await sendInvitationEmail(c, {
    deliveryId: `${invitation.id}:${now}`,
    email: invitation.email,
    code,
    roleName: invitation.role_display_name || invitation.role_name,
    expiresAt,
  });
  await adapter.execute(
    "UPDATE admin_invitations SET last_delivery_status = ?, last_delivery_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
    [
      delivery.success ? 'sent' : 'failed',
      delivery.error?.slice(0, 500) ?? null,
      Date.now(),
      invitation.id,
    ]
  );
  await writeAdminAuditLog(c, {
    action: 'admin_invitation.resend',
    resourceType: 'admin_invitation',
    resourceId: invitation.id,
    result: delivery.success ? 'success' : 'failure',
    severity: 'warn',
    metadata: { email_sent: delivery.success },
  });
  if (!delivery.success) {
    return c.json({ error: 'email_delivery_failed', error_description: delivery.error }, 502);
  }
  return c.json({ success: true, expires_at: expiresAt });
});

adminInvitationsRouter.delete('/:id', async (c) => {
  const auth = c.get('adminAuth') as AdminAuthContext;
  if (!hasInvitationWritePermission(auth))
    return c.json({ error: 'insufficient_permissions' }, 403);

  const adapter = getAdapter(c);
  const tenantId = getTenantIdFromContext(c);

  // An invitation for a global assignment (an ar_super_admin one always is) is revoked on the wildcard
  // from a global assignment, as creating and resending it are.
  const pending = await adapter.queryOne<{
    scope_type: string;
    role_name: string | null;
    admin_role_id: string;
    code_delivery?: CodeDelivery;
  }>(
    `SELECT *, admin_role_name AS role_name FROM admin_invitations
      WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
    [c.req.param('id'), tenantId]
  );
  if (!pending) return c.json({ error: 'invitation_not_found' }, 404);
  if (
    (pending.scope_type === 'global' || pending.role_name === ADMIN_ROLES.SUPER_ADMIN) &&
    !hasGlobalAdminPermission(auth, '*')
  ) {
    return c.json({ error: 'insufficient_permissions' }, 403);
  }
  // Revoking takes the role away from the person invited, as removing an assignment does, so it
  // is held to the same rule: a role ranked above the caller is not theirs to take. The role as it
  // is now. One that cannot be read (deleted under an expired invitation) is not skipped: only the
  // strongest authority (the wildcard and the roles' write permission from a global assignment)
  // revokes it, so taking it away stays possible without letting a lower admin through.
  // A global machine holding the code handoff permission revokes the tenant-scoped invitations it
  // handed a code out for (only those), which the rank comparison cannot admit: a machine ranks 0.
  const revokesHandedOver =
    pending.code_delivery === 'response' &&
    pending.scope_type === 'tenant' &&
    holdsCodeHandoffPermission(auth);
  const role = revokesHandedOver
    ? null
    : await new AdminRoleRepository(adapter).getRole(pending.admin_role_id);
  const allowed = revokesHandedOver
    ? true
    : role
      ? mayRemoveAssignment(auth, pending.scope_type, role.hierarchy_level)
      : hasGlobalAdminPermission(auth, '*') &&
        hasGlobalAdminPermission(auth, ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE);
  if (!allowed) return c.json({ error: 'insufficient_permissions' }, 403);

  const result = await adapter.execute(
    `UPDATE admin_invitations
        SET status = 'revoked', pending_email_key = NULL,
            enrollment_token_hash = NULL, enrollment_phase = NULL,
            enrollment_expires_at = NULL, enrollment_json = NULL,
            updated_at = ?
      WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
    [Date.now(), c.req.param('id'), tenantId]
  );
  if (result.rowsAffected === 0) return c.json({ error: 'invitation_not_found' }, 404);
  await writeAdminAuditLog(c, {
    action: 'admin_invitation.revoke',
    resourceType: 'admin_invitation',
    resourceId: c.req.param('id'),
    result: 'success',
    severity: 'critical',
  });
  return c.json({ success: true });
});
