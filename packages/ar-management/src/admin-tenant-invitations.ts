/**
 * Admin Tenant Invitations API Endpoints
 *
 * Token-based invitation flow for tenant-specific signup routing.
 *
 * - POST   /api/admin/tenants/:id/invitations          - Create invitation
 * - GET    /api/admin/tenants/:id/invitations          - List invitations
 * - DELETE /api/admin/tenants/:id/invitations/:inv_id  - Cancel invitation
 *
 * @packageDocumentation
 */

import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  createAuthContextFromHono,
  createErrorResponse,
  AR_ERROR_CODES,
  createLookupAliasIndex,
  getLogger,
  produceNotificationDelivery,
  resolveTenantLoginOrigin,
} from '@authrim/ar-lib-core';
import { z } from './zod';
import { ensureSupportedTenantId } from './single-tenant-guard';
import { getCanonicalTenantBaseUrl } from './request-issuer';
import { getAdminAuth, requireTenantResourceAccess } from './admin-tenant-access';
import {
  mayManageEndUserRole,
  ROLE_TIER_BELOW_WILDCARD,
  roleTierCoversWildcards,
} from './role-delegation';
import { canManageGroupMembership } from './group-role-management';
import { refuseWhileCapabilityOff } from './capability-authorization';
import {
  disableTenantDiscoveryAliasDirectory,
  ensureActiveTenantDiscoveryAliasDirectory,
  prepareTenantDiscoveryAliasDirectory,
  resolveTenantDiscoveryAliasDirectoryInput,
} from './tenant-alias-directory';
import { recordAdminOperationAudit } from './admin-operation-audit';
import { BATCH_ROWS_AFFECTED_MISMATCH } from './admin-audited-core-batch';
import {
  adminDirectoryAuditCoCommitEnabled,
  runAdminDirectoryAuditedWrite,
} from './admin-directory-audited-mutation';

// =============================================================================
// Constants
// =============================================================================

/** Default invitation expiry: 72 hours */
const DEFAULT_EXPIRES_IN_HOURS = 72;
const MAX_EXPIRES_IN_HOURS = 720; // 30 days

// =============================================================================
// Types
// =============================================================================

interface TenantInvitationRow {
  id: string;
  token: string;
  tenant_id: string;
  invited_email: string | null;
  invited_by: string;
  role_id: string | null;
  group_id: string | null;
  max_uses: number;
  use_count: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

// =============================================================================
// Validation
// =============================================================================

const CreateInvitationSchema = z.object({
  invited_email: z.email().optional().nullable(),
  role_id: z.string().min(1).max(63).optional().nullable(),
  group_id: z.string().min(1).max(63).optional().nullable(),
  max_uses: z.number().int().min(-1).max(1000).optional().default(1),
  expires_in_hours: z
    .number()
    .int()
    .min(1)
    .max(MAX_EXPIRES_IN_HOURS)
    .optional()
    .default(DEFAULT_EXPIRES_IN_HOURS),
});

// =============================================================================
// Helpers
// =============================================================================

/** Generate a 256-bit entropy token (two UUIDs concatenated, hyphens removed) */
function generateInvitationToken(): string {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
}

function formatInvitation(row: TenantInvitationRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    invited_email: row.invited_email,
    invited_by: row.invited_by,
    role_id: row.role_id,
    group_id: row.group_id ?? null,
    // A PostgreSQL driver returns a BIGINT column as a string.
    max_uses: Number(row.max_uses),
    use_count: Number(row.use_count),
    expires_at: Number(row.expires_at),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    // token is intentionally omitted from list responses
  };
}

/**
 * The origin an invitation link opens. Where each host serves one tenant, the origin of the
 * tenant's sign-in pages: a passkey made there is bound to it.
 */
async function invitationLinkOrigin(env: Env, tenantId: string): Promise<string> {
  return env.RUNTIME_DATA_PORTS?.invitationTenant === 'host_tenant'
    ? resolveTenantLoginOrigin(env, tenantId)
    : getCanonicalTenantBaseUrl(env, tenantId);
}

function getAdminUserId(c: Context<{ Bindings: Env }>): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (c as any).get('adminAuth')?.adminId ?? 'unknown';
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * POST /api/admin/tenants/:id/invitations
 * Create a new invitation for the tenant
 */
export async function createTenantInvitationHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-TENANT-INVITATIONS');
  const tenantId = c.req.param('id')!;
  const blocked = await ensureSupportedTenantId(c, tenantId);
  if (blocked) {
    return blocked;
  }
  const accessError = await requireTenantResourceAccess(c, tenantId);
  if (accessError) {
    return accessError;
  }

  try {
    const body = await c.req.json();
    const parsed = CreateInvitationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', details: z.flattenError(parsed.error) }, 400);
    }

    const { invited_email, role_id, group_id, max_uses, expires_in_hours } = parsed.data;

    // An invitation addressed to an e-mail address is mailed: refused, before anything is written,
    // while admin_sent_email is off. One without an address sends nothing and stays possible.
    if (invited_email) {
      const capabilityOff = await refuseWhileCapabilityOff(c, 'admin_sent_email');
      if (capabilityOff) return capabilityOff;
    }

    // Verify tenant exists
    const adapter = createAuthContextFromHono(c, tenantId).coreAdapter;
    const tenant = await adapter.queryOne<{ id: string; name: string }>(
      'SELECT id, name FROM tenants WHERE id = ?',
      [tenantId]
    );
    if (!tenant) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    if (role_id) {
      const role = await adapter.queryOne<{
        id: string;
        grant_tier: number;
        permissions_json: string;
      }>(
        'SELECT id, grant_tier, permissions_json FROM roles WHERE id = ? AND tenant_id = ? AND is_assignable = 1',
        [role_id, tenantId]
      );
      if (!role) {
        return c.json({ error: 'invalid_request', message: 'role_id is not assignable' }, 400);
      }
      // A role below the tier its wildcards need is not given by an invitation either (409).
      if (!roleTierCoversWildcards(role)) {
        return c.json(
          {
            error: ROLE_TIER_BELOW_WILDCARD,
            error_description: 'The role holds a wildcard its grant_tier does not allow',
          },
          409
        );
      }
      // Redeeming the invitation assigns the role, so the inviter needs the same standing as when
      // assigning it to a user: the role's grant tier within their ceiling, and only roles below
      // their own level.
      if (!mayManageEndUserRole(getAdminAuth(c) ?? null, role)) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
      }
    }

    if (group_id) {
      const group = await adapter.queryOne<{ id: string }>(
        `SELECT id FROM "groups" WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'active'`,
        [group_id, tenantId]
      );
      if (!group) {
        return c.json({ error: 'invalid_request', message: 'group_id is not active' }, 400);
      }
      // Redeeming the invitation adds the new account to the group, and so grants the roles the
      // group and its ancestors carry: the inviter needs the standing to add a member to it.
      if (!(await canManageGroupMembership(adapter, tenantId, getAdminAuth(c) ?? null, group_id))) {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + expires_in_hours * 3600;
    const invitationId = crypto.randomUUID();
    const token = generateInvitationToken();
    const adminId = getAdminUserId(c);
    const discoveryAlias = await resolveTenantDiscoveryAliasDirectoryInput(c.env, {
      tenantId,
      aliasKind: 'invitation_token',
      aliasValue: token,
      now,
    });

    const inviteUrl = `${await invitationLinkOrigin(c.env, tenantId)}/discover?invite_token=${token}`;

    const insert = {
      sql: `INSERT INTO tenant_invitations
        (id, token, tenant_id, invited_email, invited_by, role_id, group_id, max_uses, use_count, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      params: [
        invitationId,
        token,
        tenantId,
        invited_email ?? null,
        adminId,
        role_id ?? null,
        group_id ?? null,
        max_uses,
        expiresAt,
        now,
        now,
      ],
    };
    const coCommit = adminDirectoryAuditCoCommitEnabled(c.env);
    if (coCommit) {
      // The invitation and its audit marker in one batch. The record is settled before the mail is
      // sent, so it says that one was asked for, not that it left.
      const metadata = {
        tenant_id: tenantId,
        invited_email,
        role_id,
        group_id,
        email_requested: Boolean(invited_email),
      };
      await runAdminDirectoryAuditedWrite(c, {
        action: 'tenant_invitation.create',
        resourceId: invitationId,
        tenantId,
        core: adapter,
        intentMetadata: metadata,
        change: async (marker) => {
          await prepareTenantDiscoveryAliasDirectory(c.env, discoveryAlias);
          await adapter.batch([insert, marker().statement]);
          return { value: undefined, applied: true, metadata };
        },
      });
    } else {
      await prepareTenantDiscoveryAliasDirectory(c.env, discoveryAlias);
      await adapter.execute(insert.sql, insert.params);
      await ensureActiveTenantDiscoveryAliasDirectory(c.env, discoveryAlias);
    }

    // Conditionally enqueue email if invited_email is specified.
    let emailSent = false;
    if (invited_email) {
      try {
        const delivery = await produceNotificationDelivery(c.env, {
          owner: { owner: 'tenant', tenantId },
          intentId: `tenant-invitation:${invitationId}`,
          outboxId: `notification:${invitationId}`,
          notificationKind: 'admin.tenant-invitation',
          idempotencyKey: `tenant-invitation:${invitationId}`,
          expiresAt,
          payload: {
            channel: 'email',
            to: invited_email,
            from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
            subject: `You've been invited to ${sanitizeEmailHeader(tenant.name)}`,
            body: getInvitationEmailHtml({
              tenantName: tenant.name,
              inviteUrl,
              expiresInHours: expires_in_hours,
            }),
            metadata: {
              textBody: getInvitationEmailText({
                tenantName: tenant.name,
                inviteUrl,
                expiresInHours: expires_in_hours,
              }),
            },
          },
        });

        emailSent = delivery.delivery !== 'permanent_failure';
        if (!emailSent) {
          log.warn('Failed to enqueue invitation email', {
            tenant_id: tenantId,
          });
        }
      } catch (error) {
        log.warn('Invitation email delivery failed', {
          tenant_id: tenantId,
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
      }
    }

    if (!coCommit) {
      await recordAdminOperationAudit(c, {
        action: 'tenant_invitation.create',
        resourceType: 'tenant_invitation',
        resourceId: invitationId,
        metadata: {
          tenant_id: tenantId,
          invited_email,
          role_id,
          group_id,
          email_sent: emailSent,
        },
      });
    }

    return c.json(
      {
        id: invitationId,
        invite_url: inviteUrl,
        token,
        expires_at: expiresAt,
        group_id: group_id ?? null,
        email_sent: emailSent,
      },
      201
    );
  } catch (error) {
    log.error('Failed to create tenant invitation', { tenant_id: tenantId, error: String(error) });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/tenants/:id/invitations
 * List invitations for the tenant
 */
export async function listTenantInvitationsHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-TENANT-INVITATIONS');
  const tenantId = c.req.param('id')!;
  const blocked = await ensureSupportedTenantId(c, tenantId);
  if (blocked) {
    return blocked;
  }
  const accessError = await requireTenantResourceAccess(c, tenantId);
  if (accessError) {
    return accessError;
  }

  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 100);
  const offset = parseInt(c.req.query('offset') || '0', 10);
  const includeExpired = c.req.query('include_expired') === 'true';

  try {
    const adapter = createAuthContextFromHono(c, tenantId).coreAdapter;

    // Verify tenant exists
    const tenant = await adapter.queryOne<{ id: string }>('SELECT id FROM tenants WHERE id = ?', [
      tenantId,
    ]);
    if (!tenant) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const now = Math.floor(Date.now() / 1000);
    const expiryFilter = includeExpired ? '' : ` AND expires_at > ${now}`;

    const total = await adapter.queryOne<{ count: number }>(
      `SELECT COUNT(*) as count FROM tenant_invitations WHERE tenant_id = ?${expiryFilter}`,
      [tenantId]
    );

    const rows = await adapter.query<TenantInvitationRow>(
      `SELECT * FROM tenant_invitations WHERE tenant_id = ?${expiryFilter}
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [tenantId, limit, offset]
    );

    return c.json({
      items: rows.map(formatInvitation),
      total: Number(total?.count ?? 0),
      limit,
      offset,
    });
  } catch (error) {
    log.error('Failed to list tenant invitations', { tenant_id: tenantId, error: String(error) });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * DELETE /api/admin/tenants/:id/invitations/:inv_id
 * Cancel (delete) an invitation
 */
export async function cancelTenantInvitationHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN-TENANT-INVITATIONS');
  const tenantId = c.req.param('id')!;
  const invId = c.req.param('inv_id')!;
  const blocked = await ensureSupportedTenantId(c, tenantId);
  if (blocked) {
    return blocked;
  }
  const accessError = await requireTenantResourceAccess(c, tenantId);
  if (accessError) {
    return accessError;
  }

  try {
    const adapter = createAuthContextFromHono(c, tenantId).coreAdapter;

    const invitation = await adapter.queryOne<{ id: string; token: string }>(
      'SELECT id, token FROM tenant_invitations WHERE id = ? AND tenant_id = ?',
      [invId, tenantId]
    );
    if (!invitation) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    if (adminDirectoryAuditCoCommitEnabled(c.env)) {
      const cancelled = await runAdminDirectoryAuditedWrite(c, {
        action: 'tenant_invitation.cancel',
        resourceId: invId,
        tenantId,
        core: adapter,
        intentMetadata: { tenant_id: tenantId },
        // The alias is disabled by the follow-up, once the row is gone: an invitation that stays
        // keeps its alias. The row holds the token, so what names the alias is taken from it now.
        discoveryAlias: await createLookupAliasIndex('invitation_token', invitation.token),
        change: async (marker) => {
          let applied = true;
          try {
            await adapter.batch([
              {
                sql: 'DELETE FROM tenant_invitations WHERE id = ? AND tenant_id = ?',
                params: [invId, tenantId],
                expectedRowsAffected: 1,
              },
              marker().statement,
            ]);
          } catch (error) {
            // A concurrent cancellation took the row first: nothing was written here.
            if (!(error instanceof Error && error.message === BATCH_ROWS_AFFECTED_MISMATCH))
              throw error;
            applied = false;
          }
          return { value: applied, applied, metadata: { tenant_id: tenantId } };
        },
      });
      return cancelled
        ? c.json({ success: true })
        : createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    await disableTenantDiscoveryAliasDirectory(
      c.env,
      await resolveTenantDiscoveryAliasDirectoryInput(c.env, {
        tenantId,
        aliasKind: 'invitation_token',
        aliasValue: invitation.token,
      })
    );
    await adapter.execute('DELETE FROM tenant_invitations WHERE id = ? AND tenant_id = ?', [
      invId,
      tenantId,
    ]);

    await recordAdminOperationAudit(c, {
      action: 'tenant_invitation.cancel',
      resourceType: 'tenant_invitation',
      resourceId: invId,
      metadata: {
        tenant_id: tenantId,
      },
    });

    return c.json({ success: true });
  } catch (error) {
    log.error('Failed to cancel tenant invitation', {
      tenant_id: tenantId,
      inv_id: invId,
      error: String(error),
    });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// Email Templates
// =============================================================================

interface InvitationEmailParams {
  tenantName: string;
  inviteUrl: string;
  expiresInHours: number;
}

function getInvitationEmailHtml(params: InvitationEmailParams): string {
  const { tenantName, inviteUrl, expiresInHours } = params;
  const safeTenantName = escapeHtml(tenantName);
  const safeInviteUrl = escapeHtml(inviteUrl);
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="referrer" content="no-referrer"></head>
<body style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2>You've been invited to ${safeTenantName}</h2>
  <p>Click the link below to accept your invitation and create your account:</p>
  <p><a href="${safeInviteUrl}" style="display:inline-block;padding:12px 24px;background:#4f46e5;color:#fff;text-decoration:none;border-radius:6px;">Accept Invitation</a></p>
  <p style="color:#666;font-size:14px;">This invitation link expires in ${expiresInHours} hours.</p>
  <p style="color:#999;font-size:12px;">If you did not expect this invitation, you can safely ignore this email.</p>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function sanitizeEmailHeader(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/gu, ' ').trim();
}

function getInvitationEmailText(params: InvitationEmailParams): string {
  const { tenantName, inviteUrl, expiresInHours } = params;
  return `You've been invited to ${tenantName}

Accept your invitation and create your account:
${inviteUrl}

This invitation link expires in ${expiresInHours} hours.

If you did not expect this invitation, you can safely ignore this email.`;
}
