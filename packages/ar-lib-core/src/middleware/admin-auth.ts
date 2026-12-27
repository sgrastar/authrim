/**
 * Admin Authentication Middleware
 *
 * This middleware provides Admin UI session authentication for admin endpoints.
 * Machine/Admin API bearer access is intentionally not backed by static root
 * secrets; it is added through scoped Admin Machine Access tokens.
 *
 * Admin/EndUser Separation:
 * - Admin users are stored in DB_ADMIN (separate from EndUsers in DB_CORE)
 * - Admin sessions are stored in admin_sessions table (not Durable Objects)
 * - Admin roles/permissions are from admin_effective_role_assignments (own and group
 *   assignments) + admin_roles
 *
 * Security features:
 * - Admin role verification for session auth
 * - Sets adminAuth context for downstream handlers
 * - Configurable role requirements via requireRoles option
 * - IP restriction support (via admin_ip_allowlist)
 */

import type { Context, Next } from 'hono';
import type { Env } from '../types/env';
import type { AdminAuthContext } from '../types/admin';
import type { DatabaseAdapter } from '../db/adapter';
import { requireAdminDatabaseAdapter } from '../services/admin-database-adapter';
import { createLogger } from '../utils/logger';
import { hasAdminPermission } from '../types/admin-user';
import { ADMIN_ROLE_GROUPS, adminMaxGrantTier } from '../constants/admin-roles';
import { buildRequestIssuerUrl, getDefaultTenantId } from '../utils/issuer';
import { resolveTenantFromRequest } from '../utils/tenant-context';
import { parseTokenHeader, verifyToken } from '../utils/jwt';
import { AdminMachineAccessRepository } from '../repositories/admin/admin-machine-access';
import {
  intersectMachinePermissionSets,
  isPlatformMachinePrincipal,
  PLATFORM_MACHINE_PRINCIPAL_TYPES,
  resolveMachineExplicitTenantScope,
  resolveMachineTenantScope,
} from '../repositories/admin/admin-machine-grant';
import {
  classifyTenantRequestPath,
  resolveAdminPathTargetTenant,
} from '../utils/tenant-request-policy';
import {
  allScopeExcludesTenant,
  isAllScopeNonPlatformMachine,
  machineExcludedTenantsOf,
  machineTenantRefusal,
  type MachineExclusionContext,
} from '../services/machine-excluded-tenants';

export {
  intersectMachinePermissionSets,
  isPlatformMachinePrincipal,
  PLATFORM_MACHINE_PRINCIPAL_TYPES,
  resolveMachineExplicitTenantScope,
  resolveMachineTenantScope,
};
import { adminIpMatchesRange, getAdminRequestClientIp } from '../utils/admin-ip-match';
import { dbFlag, dbInteger } from '../utils/db-row-values';
import { importJWK, type CryptoKey, type JWK, type JWTPayload } from 'jose';

const log = createLogger().module('ADMIN-AUTH');
const ADMIN_API_AUDIENCE = 'authrim:admin-api';
const ADMIN_UI_BFF_MODE_HEADER = 'X-Authrim-Admin-UI-Api-Mode';
const ADMIN_UI_BFF_MODE_VALUE = 'cross-site-proxy-bff';

/** A role as admin authentication reads it, through an assignment or for its inheritance. */
export interface AdminAuthRoleRow {
  id: string;
  name: string;
  permissions_json: string;
  hierarchy_level: number;
  inherits_from: string | null;
  has_global_scope?: number;
}

/**
 * Options for admin authentication middleware
 */
export interface AdminAuthOptions {
  /**
   * Admin authentication plane.
   *
   * tenant: session tenant must match the request tenant resolved from host/context.
   * platform: system/internal endpoints are not tied to a tenant host.
   *
   * Default: tenant
   */
  plane?: 'tenant' | 'platform';

  /**
   * Optional same-origin login redirect for browser GET journeys. The caller owns validation of
   * the returned location. API and mutation routes should leave this unset.
   */
  unauthenticatedRedirect?: (
    c: Context<{ Bindings: Env }>
  ) => string | undefined | Promise<string | undefined>;

  /**
   * Required roles for access. User must have at least one of these roles.
   * Default: every standard Admin role (`ADMIN_ROLE_GROUPS.anyAdmin`)
   */
  requireRoles?: string[];

  /**
   * Required permissions for access. User must have all of these permissions.
   * If specified, this takes precedence over requireRoles.
   * Example: ['admin:users:read', 'admin:users:write']
   */
  requirePermissions?: string[];

  /**
   * Skip IP allowlist check (default: false)
   * Set to true for endpoints that need to work from any IP (e.g., initial setup)
   */
  skipIpCheck?: boolean;

  /**
   * Require MFA to be verified for this session (default: false)
   */
  requireMfa?: boolean;

  /**
   * Require an Admin UI session to establish the actor (default: false).
   *
   * This is intended for browser authorization journeys such as Admin Agent OAuth. A scoped
   * machine bearer token may still be used as BFF transport authentication, but it can never
   * replace the human admin session as the primary actor.
   */
  sessionOnly?: boolean;

  /**
   * Optional owner-package verifier for a signed bearer token type that ar-lib-core must not
   * depend on directly. The callback must fully verify the token and return a bounded context.
   */
  authenticateBearer?: (
    c: Context<{ Bindings: Env }>,
    token: string,
    tenantId: string
  ) => Promise<AdminAuthContext | null>;
}

function parsePermissionsJson(value: string): string[] {
  try {
    const permissions = JSON.parse(value) as unknown;
    return Array.isArray(permissions)
      ? permissions.filter((permission): permission is string => typeof permission === 'string')
      : [];
  } catch {
    return [];
  }
}

function collectInheritedRolePermissions(
  role: AdminAuthRoleRow,
  rolesById: Map<string, AdminAuthRoleRow>,
  permissions: Set<string>,
  visitedIds: Set<string> = new Set()
): void {
  if (visitedIds.has(role.id)) {
    return;
  }
  visitedIds.add(role.id);

  for (const permission of parsePermissionsJson(role.permissions_json)) {
    permissions.add(permission);
  }

  if (!role.inherits_from) {
    return;
  }
  const parent = rolesById.get(role.inherits_from);
  if (parent) {
    collectInheritedRolePermissions(parent, rolesById, permissions, visitedIds);
  }
}

/**
 * Which rows of `admin_effective_role_assignments ra` joined to `admin_roles r` count for a tenant:
 * a role of the admin's home tenant (or a built-in one), assigned for every tenant or for the
 * target tenant, and not expired. A legacy tenant assignment without a scope applies to the
 * tenant it was made in. The one statement of this rule: session authentication and the choice
 * of step-up approvers both read through it.
 *
 * `homeTenant` is a bound parameter for one admin, or `au.tenant_id` when the statement joins
 * `admin_users au`. Parameters, in order: the home tenant (only when bound), the target tenant
 * twice, the current time.
 */
export function applicableAdminRoleAssignmentSql(homeTenant: '?' | 'au.tenant_id'): string {
  return `(
           r.tenant_id = ${homeTenant}
           OR (r.tenant_id = 'default' AND r.is_system = 1)
         )
         AND (
           ra.scope_type = 'global'
           OR (
             ra.scope_type = 'tenant'
             AND (
               ra.scope_id = ?
               OR (ra.scope_id IS NULL AND ? = ra.tenant_id)
             )
           )
         )
         AND (ra.expires_at IS NULL OR ra.expires_at > ?)`;
}

/** What an admin's applicable role rows add up to for the target tenant. */
export interface AdminRoleGrants {
  roles: string[];
  permissions: Set<string>;
  hierarchyLevel: number;
  /**
   * What only the global assignments give. `roles` and `permissions` add up every assignment
   * that applies to the target tenant (global ones and the tenant's), so a tenant-only role is
   * among them; a decision that needs a role to hold for every tenant reads these.
   */
  globalRoles: string[];
  globalPermissions: Set<string>;
  globalHierarchyLevel: number;
  hasGlobalScope: boolean;
}

/**
 * Adds up one admin's applicable roles. `rolesById` holds every role of the admin's home tenant
 * and the built-in ones, for the inheritance walk.
 */
export function resolveAdminRoleGrants(
  assignedRoles: readonly AdminAuthRoleRow[],
  rolesById: Map<string, AdminAuthRoleRow>
): AdminRoleGrants {
  const grants: AdminRoleGrants = {
    roles: [],
    permissions: new Set(),
    hierarchyLevel: 0,
    globalRoles: [],
    globalPermissions: new Set(),
    globalHierarchyLevel: 0,
    hasGlobalScope: false,
  };
  for (const role of assignedRoles) {
    grants.roles.push(role.name);
    grants.hierarchyLevel = Math.max(grants.hierarchyLevel, role.hierarchy_level);
    collectInheritedRolePermissions(role, rolesById, grants.permissions);
    if (Number(role.has_global_scope ?? 0) > 0) {
      grants.hasGlobalScope = true;
      grants.globalHierarchyLevel = Math.max(grants.globalHierarchyLevel, role.hierarchy_level);
      grants.globalRoles.push(role.name);
      collectInheritedRolePermissions(role, rolesById, grants.globalPermissions);
    }
  }
  return grants;
}

async function getAdminAccessTokenVerificationKey(
  env: Env,
  tenantId: string,
  kid?: string
): Promise<CryptoKey> {
  const publicJwkJson = env.PUBLIC_JWK_JSON;
  if (publicJwkJson) {
    const publicJwk = JSON.parse(publicJwkJson) as JWK;
    if (!kid || !publicJwk.kid || publicJwk.kid === kid) {
      return importJWK(publicJwk, 'RS256') as Promise<CryptoKey>;
    }
  }

  if (!env.KEY_MANAGER) {
    throw new Error('KEY_MANAGER binding not available');
  }

  const keyManagerId = env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
  const keyManager = env.KEY_MANAGER.get(keyManagerId);
  const publicKeys = (await keyManager.getAllPublicKeysRpc()) as JWK[];
  const publicJwk = kid
    ? publicKeys.find((key) => key.kid === kid)
    : publicKeys.find((key) => key.kty);
  if (!publicJwk) {
    throw new Error('No matching Admin API token verification key found');
  }
  return importJWK(publicJwk, 'RS256') as Promise<CryptoKey>;
}

export function adminAuthContextHasTenantScope(
  authContext: AdminAuthContext,
  tenantId: string
): boolean {
  const tenantScope = authContext.tenantScope ?? [];
  return tenantScope.includes('*') || tenantScope.includes(tenantId);
}

/**
 * Whether `permission` is an exact name (no pattern) in the caller's CURRENT STORED grant, as
 * authentication read it: the principal's permissions narrowed by the credential's own. Not what
 * the token's scope says: asked for a name a stored wildcard covers, the token endpoint puts that
 * exact name in the scope. A caller with no stored set (anything that is not a machine token read
 * from a stored grant) holds nothing by exact name.
 */
export function holdsStoredExactPermission(
  authContext: AdminAuthContext | undefined,
  permission: string
): boolean {
  return (
    authContext !== undefined &&
    !permission.includes('*') &&
    (authContext.storedExactPermissions ?? []).includes(permission)
  );
}

/**
 * Whether the caller holds `permission` for every tenant: a global tenant scope, and the
 * permission among what the global assignments (or a global token) give. `authContext.permissions`
 * adds up every assignment that applies to the request, so a permission held only for this tenant
 * is in it too; an operation that takes effect across tenants (granting a global role, say) must
 * not be allowed on that sum.
 *
 * While the platform excludes tenants from an all-tenants machine scope
 * (`machine_access.all_scope_excluded_tenants`) and the caller is a non-platform all-tenants
 * machine (`tenantExclusionActive`, set by `adminAuthMiddleware`), a wildcard (`*`, `admin:*`,
 * `x:*`) does not count here: only the permission held by its exact name. This is the one place
 * every platform-authority check goes through (`hasGlobalMachinePermission`,
 * `hasGlobalPlatformAuthority`, `hasSystemAdminAuthority`, the handlers' own wrappers).
 */
export function hasGlobalAdminPermission(
  authContext: AdminAuthContext | undefined,
  permission: string
): boolean {
  if (authContext?.tenantExclusionActive === true) {
    // While tenants are excluded from an all-tenants machine scope, such a caller gets no
    // cross-tenant authority from a wildcard: only a permission it holds by its exact name.
    return (
      (authContext.tenantScope ?? []).includes('*') &&
      holdsStoredExactPermission(authContext, permission) &&
      (authContext.globalPermissions ?? []).includes(permission)
    );
  }
  return (
    authContext !== undefined &&
    (authContext.tenantScope ?? []).includes('*') &&
    hasAdminPermission(authContext.globalPermissions ?? [], permission)
  );
}

/**
 * Whether the caller holds one of `roleNames` for every tenant: a global tenant scope and the
 * role among those given by the global assignments. `authContext.roles` adds up every assignment
 * that applies to the request, and a role is only a name an Admin of a tenant can give a custom
 * role, so a decision that reaches across tenants must not be made on it.
 */
export function hasGlobalAdminRole(
  authContext: AdminAuthContext | undefined,
  roleNames: readonly string[]
): boolean {
  return (
    authContext !== undefined &&
    (authContext.tenantScope ?? []).includes('*') &&
    (authContext.globalRoles ?? []).some((role) => roleNames.includes(role))
  );
}

/**
 * Whether the caller is a platform administrator: the wildcard, or the super admin role, held through a global assignment. This is what a platform-wide operation asks for (the
 * control plane, platform logging, the database connections), and it is not read from `roles` or
 * `permissions`, which also hold what is given for one tenant only.
 *
 * `machinePermission` also accepts a machine token that holds that permission for every tenant
 * (see `hasGlobalMachinePermission`): a token with a global scope but without it is not a platform
 * administrator, whatever else it holds. A gate that has no permission of its own to name asks for
 * `admin:*`.
 */
export function hasGlobalPlatformAuthority(
  authContext: AdminAuthContext | undefined,
  machinePermission?: string
): boolean {
  if (!authContext) {
    return false;
  }
  if (
    hasGlobalAdminPermission(authContext, '*') ||
    hasGlobalAdminRole(authContext, ADMIN_ROLE_GROUPS.platform)
  ) {
    return true;
  }
  return (
    machinePermission !== undefined && hasGlobalMachinePermission(authContext, machinePermission)
  );
}

/** The fixed principal ID the setup bootstrap writes; an Admin API request cannot choose an ID. */
export const SETUP_MACHINE_PRINCIPAL_ID = 'amp_authrim_setup';
export const SETUP_MACHINE_CLIENT_ID = 'authrim-setup';

/**
 * Whether the token is the setup tool the bootstrap wrote (not one created through the Admin API,
 * which always gets a generated ID). Its tenant scope is the default tenant, so it is trusted for
 * platform operations by what it is, and not by a global scope.
 */
export function isBootstrapSetupMachine(authContext: AdminAuthContext | undefined): boolean {
  return (
    authContext !== undefined &&
    authContext.authMethod === 'machine_access_token' &&
    authContext.actorType === 'machine' &&
    authContext.principalType === 'setup_tool' &&
    authContext.clientId === SETUP_MACHINE_CLIENT_ID &&
    authContext.actorId === SETUP_MACHINE_PRINCIPAL_ID
  );
}

/**
 * Whether a machine token holds `permission` for every tenant: its tenant scope is global, and a
 * token has one scope, so then its permissions are global ones. A token limited to some tenants
 * holds nothing for the platform, whatever its permissions are.
 */
export function hasGlobalMachinePermission(
  authContext: AdminAuthContext | undefined,
  permission: string
): boolean {
  return (
    authContext !== undefined &&
    authContext.authMethod === 'machine_access_token' &&
    hasGlobalAdminPermission(authContext, permission)
  );
}

function stringArrayClaim(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function isSubsetOfTenantScope(claimTenantScope: string[], currentTenantScope: string[]): boolean {
  if (claimTenantScope.includes('*')) {
    return currentTenantScope.includes('*');
  }
  if (currentTenantScope.includes('*')) {
    return true;
  }
  const current = new Set(currentTenantScope);
  return claimTenantScope.every((tenantId) => current.has(tenantId));
}

function isAdminUiBffTransportRequest(c: Context<{ Bindings: Env }>): boolean {
  return c.req.header(ADMIN_UI_BFF_MODE_HEADER) === ADMIN_UI_BFF_MODE_VALUE;
}

function toTransportAuthContext(
  authContext: AdminAuthContext
): NonNullable<AdminAuthContext['transportAuth']> {
  return {
    authMethod: 'machine_access_token',
    actorType: 'machine',
    actorId: authContext.actorId ?? authContext.userId,
    principalType: authContext.principalType,
    credentialId: authContext.credentialId ?? '',
    clientId: authContext.clientId,
    clientAuthMethod: authContext.clientAuthMethod,
    credentialStrength: authContext.credentialStrength,
    senderConstrained: authContext.senderConstrained,
    tenantScope: authContext.tenantScope,
    permissions: authContext.permissions,
  };
}

async function authenticateMachineAccessToken(
  c: Context<{ Bindings: Env }>,
  token: string,
  tenantId: string
): Promise<AdminAuthContext | null> {
  try {
    const header = parseTokenHeader(token);
    // Admin machine credentials live in the platform Admin database and may be scoped to more than
    // one tenant. Their access tokens are therefore signed by the platform/default Key Manager,
    // rather than by the tenant selected for an individual Admin API request.
    const publicKey = await getAdminAccessTokenVerificationKey(
      c.env,
      getDefaultTenantId(c.env),
      header.kid
    );
    const issuer = buildRequestIssuerUrl(c.req.raw, c.env, tenantId);
    const payload = (await verifyToken(token, publicKey, issuer, {
      audience: ADMIN_API_AUDIENCE,
    })) as JWTPayload & Record<string, unknown>;

    if (payload.actor_type !== 'machine') {
      return null;
    }
    if (typeof payload.actor_id !== 'string' || !payload.actor_id) {
      return null;
    }
    if (typeof payload.credential_id !== 'string' || !payload.credential_id) {
      return null;
    }
    if (typeof payload.scope !== 'string') {
      return null;
    }

    const adminAdapter: DatabaseAdapter = requireAdminDatabaseAdapter(
      c.env,
      'admin-machine-access'
    );
    const machineRepo = new AdminMachineAccessRepository(adminAdapter);
    // The principal, the credential and their permissions and tenant scopes are read as one
    // snapshot: read one by one, a change between the reads can give a combination that was never
    // stored (the permissions before it with the scope after it).
    const snapshot = await machineRepo.loadMachineGrantSnapshot(
      payload.actor_id,
      payload.credential_id
    );
    if (!snapshot) {
      return null;
    }
    const { principal, credential } = snapshot;
    if (principal.status !== 'active') {
      return null;
    }
    if (credential.status !== 'active' && credential.status !== 'rotating') {
      return null;
    }

    const tokenPermissions = payload.scope.split(/\s+/).filter((scope) => scope.length > 0);
    if (tokenPermissions.some((scope) => !hasAdminPermission(snapshot.permissions, scope))) {
      return null;
    }

    const tenantScope = stringArrayClaim(payload.tenant_scope);
    if (!isSubsetOfTenantScope(tenantScope, snapshot.tenantScope)) {
      return null;
    }

    return {
      userId: principal.id,
      actorType: 'machine',
      actorId: principal.id,
      principalType: principal.principalType,
      clientId: principal.clientId,
      credentialId: credential.id,
      authMethod: 'machine_access_token',
      roles: [],
      // The token has one tenant scope, so its permissions are global exactly when that scope is.
      globalRoles: [],
      globalPermissions: tenantScope.includes('*') ? tokenPermissions : [],
      globalHierarchyLevel: 0,
      tenantId,
      permissions: tokenPermissions,
      hierarchyLevel: 0,
      mfaVerified: false,
      clientAuthMethod:
        payload.client_auth_method === 'private_key_jwt' ? 'private_key_jwt' : undefined,
      credentialStrength:
        payload.credential_strength === 'asymmetric_key' ? 'asymmetric_key' : undefined,
      senderConstrained: payload.sender_constrained === true,
      tenantScope,
      // Read from the stored grant on every use, not from the token: a tenant named (or no longer
      // named) after the token was issued counts from the next request.
      tenantScopeExplicit: tenantScope.includes('*') ? snapshot.explicitTenantScope : tenantScope,
      storedExactPermissions: snapshot.permissions.filter((entry) => !entry.includes('*')),
    };
  } catch (error) {
    log.debug('Admin machine access token authentication failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** The roles an admin needs (one of) to use the Admin API unless a route asks for others. */
export const DEFAULT_ADMIN_SIGN_IN_ROLES: readonly string[] = ADMIN_ROLE_GROUPS.anyAdmin;

/**
 * Authenticate using session cookie
 *
 * Validates session from DB_ADMIN and checks for admin roles.
 * Uses admin_sessions and admin_effective_role_assignments (own and group assignments).
 *
 * @param c - Hono context
 * @param sessionId - Session ID from cookie
 * @param requiredRoles - Roles required for access (user must have at least one)
 * @returns AdminAuthContext if valid, null otherwise
 */
export async function authenticateAdminSessionForTenant(
  c: Context<{ Bindings: Env }>,
  sessionId: string,
  requiredRoles: readonly string[] = DEFAULT_ADMIN_SIGN_IN_ROLES,
  targetTenantId?: string
): Promise<AdminAuthContext | null> {
  try {
    const adminAdapter: DatabaseAdapter = requireAdminDatabaseAdapter(c.env, 'admin-auth');
    const now = Date.now();

    // Fetch session from admin_sessions
    const sessionRow = await adminAdapter.queryOne<{
      id: string;
      tenant_id: string;
      admin_user_id: string;
      expires_at: number;
      mfa_verified: number;
      mfa_verified_at: number | null;
      passkey_verified_at?: number | null;
      passkey_credential_id?: string | null;
      second_factor_id?: string | null;
      second_factor_verified_at?: number | null;
      created_at: number;
      parent_session_id?: string | null;
      derived_target_tenant_id?: string | null;
    }>('SELECT * FROM admin_sessions WHERE id = ? AND expires_at > ?', [sessionId, now]);
    // One place reads the integer columns, so every use below sees what D1 returns whatever the
    // database: numbers for the times and 0/1 for the flag (a PostgreSQL driver returns strings).
    const session = sessionRow && {
      ...sessionRow,
      expires_at: dbInteger(sessionRow.expires_at),
      mfa_verified: dbFlag(sessionRow.mfa_verified) ? 1 : 0,
      mfa_verified_at: dbInteger(sessionRow.mfa_verified_at),
      passkey_verified_at: dbInteger(sessionRow.passkey_verified_at),
      second_factor_verified_at: dbInteger(sessionRow.second_factor_verified_at),
      created_at: dbInteger(sessionRow.created_at),
    };

    if (!session) {
      log.debug('Admin session not found or expired', { sessionId: sessionId.substring(0, 8) });
      return null;
    }

    if (session.parent_session_id) {
      if (
        !session.derived_target_tenant_id ||
        (targetTenantId && targetTenantId !== session.derived_target_tenant_id)
      ) {
        log.warn('Derived Admin session target is invalid', {
          sessionId: session.id.substring(0, 8),
        });
        return null;
      }
      const parent = await adminAdapter.queryOne<{
        id: string;
        tenant_id: string;
        admin_user_id: string;
        expires_at: number;
        parent_session_id?: string | null;
      }>('SELECT * FROM admin_sessions WHERE id = ? AND expires_at > ?', [
        session.parent_session_id,
        now,
      ]);
      if (
        !parent ||
        parent.parent_session_id ||
        parent.tenant_id !== session.tenant_id ||
        parent.admin_user_id !== session.admin_user_id ||
        dbInteger(parent.expires_at) < session.expires_at
      ) {
        log.warn('Derived Admin session parent is invalid', {
          sessionId: session.id.substring(0, 8),
        });
        return null;
      }
    }

    // Fetch admin user
    const adminUser = await adminAdapter.queryOne<{
      id: string;
      tenant_id: string;
      email: string;
      is_active: number;
      status: string;
    }>('SELECT * FROM admin_users WHERE id = ? AND tenant_id = ? AND is_active = 1', [
      session.admin_user_id,
      session.tenant_id,
    ]);

    if (!adminUser) {
      log.debug('Admin user not found or inactive', { userId: session.admin_user_id });
      return null;
    }

    // Check if account is locked or suspended
    if (adminUser.status !== 'active') {
      log.warn('Admin account is not active', { userId: adminUser.id, status: adminUser.status });
      return null;
    }

    const effectiveTargetTenantId =
      targetTenantId || session.derived_target_tenant_id || session.tenant_id;

    // Fetch effective roles for this Admin user: their own assignments and their groups'.
    // Global assignments are platform-wide (a group gives tenant roles only).
    // Tenant assignments only apply to the requested tenant; legacy NULL scope_id only
    // applies to the assignment tenant for backward compatibility.
    const rolesResult = await adminAdapter.query<AdminAuthRoleRow>(
      `SELECT
         r.id,
         r.name,
         r.permissions_json,
         r.hierarchy_level,
         r.inherits_from,
         MAX(CASE WHEN ra.scope_type = 'global' THEN 1 ELSE 0 END) as has_global_scope
       FROM admin_effective_role_assignments ra
       JOIN admin_roles r ON ra.admin_role_id = r.id
       WHERE ra.admin_user_id = ?
         AND ra.tenant_id = ?
         AND ${applicableAdminRoleAssignmentSql('?')}
       GROUP BY r.id, r.name, r.permissions_json, r.hierarchy_level, r.inherits_from
       ORDER BY r.hierarchy_level DESC`,
      [
        session.admin_user_id,
        session.tenant_id,
        session.tenant_id,
        effectiveTargetTenantId,
        effectiveTargetTenantId,
        now,
      ]
    );
    const allTenantRoles = await adminAdapter.query<AdminAuthRoleRow>(
      `SELECT id, name, permissions_json, hierarchy_level, inherits_from
         FROM admin_roles
        WHERE tenant_id = ?
           OR (tenant_id = 'default' AND is_system = 1)`,
      [session.tenant_id]
    );
    const rolesById = new Map<string, AdminAuthRoleRow>();
    for (const role of allTenantRoles) {
      rolesById.set(role.id, role);
    }

    const grants = resolveAdminRoleGrants(rolesResult, rolesById);
    const roles = grants.roles;

    // Check if user has any of the required roles
    const hasRequiredRole = roles.some((role) => requiredRoles.includes(role));

    if (!hasRequiredRole) {
      log.debug('Admin user lacks required roles', {
        userId: adminUser.id,
        userRoles: roles,
        requiredRoles,
      });
      return null;
    }

    // Update session activity (fire and forget)
    adminAdapter
      .execute('UPDATE admin_sessions SET last_activity_at = ? WHERE id = ? AND tenant_id = ?', [
        now,
        sessionId,
        session.tenant_id,
      ])
      .catch(() => {
        // Ignore errors
      });

    return {
      userId: adminUser.id,
      authMethod: 'session',
      roles,
      globalRoles: grants.globalRoles,
      globalPermissions: Array.from(grants.globalPermissions),
      globalHierarchyLevel: grants.globalHierarchyLevel,
      tenantId: session.tenant_id,
      sessionTenantId: session.tenant_id,
      email: adminUser.email,
      permissions: Array.from(grants.permissions),
      hierarchyLevel: grants.hierarchyLevel,
      maxGrantTier: adminMaxGrantTier(roles),
      mfaVerified: Boolean(session.mfa_verified),
      // The last verified passkey (sign-in or in-session re-authentication). A session created
      // before passkey evidence was recorded falls back to its sign-in time.
      authenticationTimeMs:
        session.passkey_verified_at ??
        (session.mfa_verified_at && session.mfa_verified_at > session.created_at
          ? session.mfa_verified_at
          : session.created_at),
      passkeyCredentialId: session.passkey_credential_id ?? undefined,
      // Only the second-factor verification path writes these; revoking the factor clears them.
      ...(session.second_factor_id && typeof session.second_factor_verified_at === 'number'
        ? {
            secondFactorId: session.second_factor_id,
            secondFactorVerifiedAtMs: session.second_factor_verified_at,
          }
        : {}),
      sessionId: session.id,
      sessionExpiresAt: session.expires_at,
      tenantScope: grants.hasGlobalScope
        ? ['*']
        : [session.derived_target_tenant_id ?? session.tenant_id],
    };
  } catch (error) {
    log.error('Admin session authentication failed', {}, error as Error);
    return null;
  }
}

/**
 * Check if client IP is allowed (from admin_ip_allowlist)
 *
 * @param c - Hono context
 * @param tenantId - Tenant ID
 * @returns true if allowed (or if no allowlist entries exist)
 */
export async function isAdminRequestIpAllowedForTenant(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): Promise<boolean> {
  try {
    const adminAdapter: DatabaseAdapter = requireAdminDatabaseAdapter(c.env, 'admin-auth');

    // Check if any enabled entries exist
    const entries = await adminAdapter.query<{
      ip_range: string;
      ip_version: number;
    }>('SELECT ip_range, ip_version FROM admin_ip_allowlist WHERE tenant_id = ? AND enabled = 1', [
      tenantId,
    ]);

    // If no entries, allow all IPs (default behavior)
    if (entries.length === 0) {
      return true;
    }

    // Get client IP from Cloudflare header after determining that an allowlist is active.
    const clientIp = getAdminRequestClientIp((name) => c.req.header(name));

    if (!clientIp) {
      log.warn('Could not determine client IP for active allowlist check');
      return false;
    }

    // Check if client IP matches any entry
    for (const entry of entries) {
      if (adminIpMatchesRange(clientIp, entry.ip_range)) {
        return true;
      }
    }

    log.warn('Client IP not in allowlist', { clientIp, tenantId });
    return false;
  } catch (error) {
    log.error('IP allowlist check failed', {}, error as Error);
    return false;
  }
}

function resolveAdminRequestTenantId(c: Context<{ Bindings: Env }>): string | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contextTenantId = (c as any).get('tenantId') as string | undefined;
  if (contextTenantId) {
    return contextTenantId;
  }

  const tenantResult = resolveTenantFromRequest(c.req.raw, c.env);
  if (tenantResult.success) {
    return tenantResult.tenantId;
  }

  return c.env.BASE_DOMAIN ? null : getDefaultTenantId(c.env);
}

function isPlatformAdminSessionPath(path: string): boolean {
  return (
    path === '/api/admin/me/session' ||
    path === '/api/admin/me/session/' ||
    // Read beside the session, before a tenant is chosen.
    path === '/api/admin/me/api-surface' ||
    path === '/api/admin/me/api-surface/' ||
    // Logout revokes the current session in its home tenant, regardless of tenant selection.
    path === '/api/admin/logout' ||
    path === '/api/admin/logout/' ||
    // Re-authentication records on the session row, and step-up requirements, receipts and
    // second-factor enrollment challenges are kept, under the session's own tenant.
    /^\/api\/admin\/me\/reauth\/(?:passkey|second-factor)\/(?:options|verify)\/?$/u.test(path) ||
    /^\/api\/admin\/me\/step-up\/receipts\/?$/u.test(path) ||
    // A request for another admin's approval (L3) belongs to the admin who filed it; the tenant it
    // acts on comes from the stored step-up requirement or request, not from the selection.
    /^\/api\/admin\/me\/step-up\/approvals(?:\/[^/]+(?:\/cancel)?)?\/?$/u.test(path) ||
    /^\/api\/admin\/me\/second-factors(?:\/webauthn\/(?:options|verify)|\/totp\/(?:enroll(?:\/verify)?|verify)|\/[^/]+)?\/?$/u.test(
      path
    ) ||
    /^\/api\/admin\/me\/second-factor-recovery(?:\/(?:complete|cancel))?\/?$/u.test(path) ||
    // Keyring as a second factor or for recovery: the same admin-own routes, under the session's tenant.
    /^\/api\/admin\/me\/keyring\/(?:step-up|enroll)(?:\/[^/]+(?:\/response)?)?\/?$/u.test(path) ||
    // The admin's own passkeys and administrator credentials (wallet): kept under the session's tenant.
    /^\/api\/admin\/me\/passkeys(?:\/[^/]+)?\/?$/u.test(path) ||
    // The record of wallets the home tenant refused is read there too (settings permission).
    /^\/api\/admin\/me\/wallet-credentials(?:\/(?:offers(?:\/[^/]+)?|haip-offer|refusals(?:\/capture)?|[^/]+\/revoke))?\/?$/u.test(
      path
    ) ||
    // Each admin's notice email choices, under the session's own tenant.
    /^\/api\/admin\/me\/notice-preferences\/?$/u.test(path) ||
    /^\/api\/admin\/agent-login-handoffs\/alh_[A-Za-z0-9_-]{32}\/approve\/?$/u.test(path)
  );
}

/**
 * Refuses an all-tenants machine token on a tenant the platform excludes from that scope
 * (`machine_access.all_scope_excluded_tenants`), unless the principal and credential name the
 * tenant in their own allow-lists. Two tenants are judged, by the router's own path
 * (`c.req.path`, never the raw URL):
 * - the tenant a tenant-scoped Admin API route runs in (its `X-Tenant-Id`), so every route
 *   that works on a tenant's data, an admin invitation and its code hand-off included, is covered;
 * - the tenant a path names as its target (`/api/admin/tenants/{id}/...`), whatever the class of
 *   the route, so a tenant inventory operation (delete, provisioning clean-up, lifecycle) on a
 *   protected tenant is refused too. Inventory and platform operations that name no excluded
 *   tenant (creating a tenant, reading another one, platform settings) are not affected.
 * The refusal is the one a tenant scope that does not include the tenant gives, so it says nothing
 * more than that. A human session, an agent token, a token limited to named tenants and the
 * platform principal types (setup tool, Admin console relay, internal service) never get here.
 */
async function refuseExcludedAllScopeMachine(
  c: Context<{ Bindings: Env }>,
  authContext: AdminAuthContext,
  requestTenantId: string | null
): Promise<Response | null> {
  if (!isAllScopeNonPlatformMachine(authContext)) return null;
  // The decision is made on the context, so the handlers that call the shared helper afterwards
  // reuse this read (one per request).
  const ctx = c as unknown as MachineExclusionContext;
  if (!ctx.get('adminAuth')) ctx.set('adminAuth', authContext);
  const excluded = await machineExcludedTenantsOf(ctx);
  if (excluded.kind === 'none') return null;
  // From here the exclusion is in force for this caller (see `hasGlobalAdminPermission`).
  authContext.tenantExclusionActive = true;

  const path = c.req.path;
  const requestClass = classifyTenantRequestPath(path);
  const target = resolveAdminPathTargetTenant(path);
  const judged: Array<string | null> = [];
  if (target.kind === 'tenant') judged.push(target.tenantId);
  if (target.kind === 'unresolvable') judged.push(null);
  // The request tenant is judged wherever the request runs in a tenant. Platform and tenant
  // inventory operations run on the host's tenant without being about it (creating a tenant,
  // reading another tenant's provisioning, platform settings): they are judged on what they
  // name, below.
  if (requestClass === 'tenant_scoped_admin' || requestClass === 'public_protocol_or_rest') {
    judged.push(requestTenantId ?? authContext.tenantId ?? null);
  }
  // A platform route may take its tenant from the X-Tenant-Id header (plugin configuration does).
  if (requestClass === 'platform_admin') {
    const header = c.req.header('X-Tenant-Id')?.trim();
    if (header) judged.push(header);
  }
  // Tenants the request names in its query string or its JSON body, whatever its class.
  const named = await namedTenantsOfRequest(c);
  if (named === 'unreadable') judged.push(null);
  else judged.push(...named);

  if (!judged.some((tenantId) => allScopeExcludesTenant(authContext, excluded, tenantId))) {
    return null;
  }
  log.warn('Admin all-tenants machine token refused: tenant excluded from the all-tenants scope', {
    actorId: authContext.actorId,
    credentialId: authContext.credentialId,
    method: c.req.method,
    requestTenantId,
    unreadableSetting: excluded.kind === 'all',
  });
  return machineTenantRefusal(ctx);
}

/**
 * Reads a clone of the request body as text, counting BYTES, and stops as soon as the limit is
 * passed (the rest is never read or buffered here; the original body is untouched, so the handler
 * still reads all of it when it is within the limit). `too_large` when the limit was passed, null
 * when there is no body or it cannot be read.
 */
async function readBodyUpTo(
  request: Request,
  limit: number
): Promise<{ text: string } | 'too_large' | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.clone().body?.getReader();
  } catch {
    return null;
  }
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        // Not awaited: the cancel of one branch of a cloned body settles only when the other
        // branch is cancelled too.
        void reader.cancel().catch(() => undefined);
        return 'too_large';
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes) };
}

const QUERY_TENANT_KEYS = ['tenant_id', 'tenantId', 'filter[tenant_id]', 'tenant'] as const;
const BODY_TENANT_KEYS = ['tenant_id', 'tenantId'] as const;
const BODY_TENANT_LIST_KEYS = ['tenant_ids', 'tenantIds'] as const;
/** The most of a JSON body read to find the tenants it names. A larger one is not read: refused. */
const MAX_PEEKED_BODY_BYTES = 1024 * 1024;

/** Splits query values that are lists ("a,b") into tenant IDs. */
function splitTenantValues(values: string[]): string[] {
  return values.flatMap((value) => value.split(',')).map((value) => value.trim());
}

/**
 * The tenant IDs a request names outside its path: well-known query keys, and top-level
 * `tenant_id` / `tenantId` / `tenant_ids` / `tenantIds` of a JSON body. `unreadable` when a body
 * that would have to be read is too large (a padded body must not hide a tenant). Only called for
 * the callers the exclusion applies to.
 */
async function namedTenantsOfRequest(
  c: Context<{ Bindings: Env }>
): Promise<string[] | 'unreadable'> {
  const tenants: string[] = [];
  let params: URLSearchParams;
  try {
    params = new URL(c.req.url).searchParams;
  } catch {
    return 'unreadable';
  }
  for (const key of QUERY_TENANT_KEYS) tenants.push(...splitTenantValues(params.getAll(key)));

  const method = c.req.method.toUpperCase();
  // Whatever the Content-Type says: a handler's `c.req.json()` parses any body as JSON.
  if (method === 'GET' || method === 'HEAD') {
    return tenants.filter((tenant) => tenant !== '');
  }
  const declared = Number(c.req.header('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_PEEKED_BODY_BYTES) return 'unreadable';
  const read = await readBodyUpTo(c.req.raw, MAX_PEEKED_BODY_BYTES);
  if (read === 'too_large') return 'unreadable';
  if (read === null) return tenants.filter((tenant) => tenant !== '');
  const text = read.text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return tenants.filter((tenant) => tenant !== '');
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const body = parsed as Record<string, unknown>;
    for (const key of BODY_TENANT_KEYS) {
      if (typeof body[key] === 'string') tenants.push(body[key]);
    }
    for (const key of BODY_TENANT_LIST_KEYS) {
      const list = body[key];
      if (Array.isArray(list)) {
        for (const item of list) if (typeof item === 'string') tenants.push(item);
      }
    }
  }
  return tenants.map((tenant) => tenant.trim()).filter((tenant) => tenant !== '');
}

/**
 * Admin authentication middleware
 *
 * Supports Admin UI session authentication:
 * - Session Cookie: authrim_admin_session=<id>
 *
 * Static Admin API root bearer secrets are not accepted. Machine access must use
 * scoped Admin Machine Access tokens once that path is enabled.
 *
 * Sets adminAuth context on successful authentication:
 * - c.get('adminAuth') => { userId, authMethod, roles, permissions, ... }
 *
 * Returns 401 if authentication fails.
 * Returns 403 if IP is not allowed or MFA required but not verified.
 *
 * @param options - Optional configuration for role/permission requirements
 */
export function adminAuthMiddleware(options: AdminAuthOptions = {}) {
  const plane = options.plane || 'tenant';
  const requiredRoles = options.requireRoles || DEFAULT_ADMIN_SIGN_IN_ROLES;

  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const existingAuthContext = (c as unknown as { get?: (key: string) => unknown }).get?.(
      'adminAuth'
    );
    let authContext: AdminAuthContext | null =
      existingAuthContext && typeof existingAuthContext === 'object'
        ? (existingAuthContext as AdminAuthContext)
        : null;
    const effectivePlane = isPlatformAdminSessionPath(c.req.path) ? 'platform' : plane;
    const authHeader = c.req.header('Authorization');
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    const requiresBffTransportAuth = isAdminUiBffTransportRequest(c);
    const requestTenantIdForSession =
      effectivePlane === 'tenant' ? resolveAdminRequestTenantId(c) : undefined;

    // Try session-based authentication.
    if (!authContext) {
      let sessionId: string | undefined;

      const cookieHeader = c.req.header('Cookie');
      if (cookieHeader) {
        const sessionMatch = cookieHeader.match(/authrim_admin_session=([^;]+)/);
        if (sessionMatch) {
          try {
            sessionId = decodeURIComponent(sessionMatch[1]);
          } catch {
            return c.json(
              {
                error: 'invalid_token',
                error_description: 'Admin authentication required. Use a valid session.',
              },
              401
            );
          }
        }
      }

      if (sessionId) {
        authContext = await authenticateAdminSessionForTenant(
          c,
          sessionId,
          requiredRoles,
          requestTenantIdForSession ?? undefined
        );
      }
    }

    if (requiresBffTransportAuth) {
      const tokenTenantId =
        effectivePlane === 'tenant'
          ? resolveAdminRequestTenantId(c)
          : ((c as unknown as { get?: (key: string) => unknown }).get?.('tenantId') as
              | string
              | undefined) || getDefaultTenantId(c.env);
      if (!tokenTenantId) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Tenant context is required for tenant admin routes.',
          },
          400
        );
      }

      if (!bearerToken) {
        return c.json(
          {
            error: 'invalid_token',
            error_description: 'Admin UI BFF transport credential is required.',
          },
          401
        );
      }

      const transportAuthContext = await authenticateMachineAccessToken(
        c,
        bearerToken,
        tokenTenantId
      );
      if (!transportAuthContext) {
        return c.json(
          {
            error: 'invalid_token',
            error_description: 'Admin UI BFF transport credential is invalid.',
          },
          401
        );
      }
      if (transportAuthContext.principalType !== 'admin_ui_bff') {
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Machine credential is not authorized for Admin UI BFF transport.',
          },
          403
        );
      }
      if (!adminAuthContextHasTenantScope(transportAuthContext, tokenTenantId)) {
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Admin UI BFF credential is not valid for this tenant.',
          },
          403
        );
      }
      if (!authContext) {
        return c.json(
          {
            error: 'invalid_token',
            error_description: 'Admin UI BFF requests require a valid admin session.',
          },
          401
        );
      }

      authContext = {
        ...authContext,
        transportAuth: toTransportAuthContext(transportAuthContext),
      };
    }

    if (!options.sessionOnly && !authContext && bearerToken) {
      const tokenTenantId =
        effectivePlane === 'tenant'
          ? resolveAdminRequestTenantId(c)
          : ((c as unknown as { get?: (key: string) => unknown }).get?.('tenantId') as
              | string
              | undefined) || getDefaultTenantId(c.env);
      if (!tokenTenantId) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Tenant context is required for tenant admin routes.',
          },
          400
        );
      }
      if (options.authenticateBearer) {
        try {
          authContext = await options.authenticateBearer(c, bearerToken, tokenTenantId);
        } catch {
          authContext = null;
        }
      }
      authContext ??= await authenticateMachineAccessToken(c, bearerToken, tokenTenantId);
      if (authContext?.principalType === 'admin_ui_bff') {
        return c.json(
          {
            error: 'invalid_token',
            error_description: 'Admin UI BFF credential cannot be used as primary Admin API auth.',
          },
          401
        );
      }
    }

    // Authentication failed
    if (!authContext) {
      const redirectLocation = await options.unauthenticatedRedirect?.(c);
      if (redirectLocation) return c.redirect(redirectLocation, 302);
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Admin authentication required. Use a valid session.',
        },
        401
      );
    }

    if (effectivePlane === 'tenant') {
      const requestTenantId = requestTenantIdForSession ?? resolveAdminRequestTenantId(c);
      if (!requestTenantId) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Tenant context is required for tenant admin routes.',
          },
          400
        );
      }

      if (
        authContext.authMethod === 'session' &&
        authContext.tenantId !== requestTenantId &&
        !adminAuthContextHasTenantScope(authContext, requestTenantId)
      ) {
        log.warn('Admin session tenant does not match request tenant', {
          userId: authContext.userId,
          sessionTenantId: authContext.tenantId,
          requestTenantId,
        });
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Admin session is not valid for this tenant.',
          },
          403
        );
      }

      if (authContext.authMethod === 'session' && authContext.tenantId !== requestTenantId) {
        authContext = {
          ...authContext,
          tenantId: requestTenantId,
        };
      }

      if (!adminAuthContextHasTenantScope(authContext, requestTenantId)) {
        log.warn('Admin machine token tenant scope does not allow request tenant', {
          userId: authContext.userId,
          requestTenantId,
          tenantScope: authContext.tenantScope,
        });
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Admin machine credential is not valid for this tenant.',
          },
          403
        );
      }
    }

    // Platform setting `machine_access.all_scope_excluded_tenants`: a machine token whose scope is
    // all tenants does not reach the listed tenants unless its principal and credential name them.
    const exclusionRefusal = await refuseExcludedAllScopeMachine(
      c,
      authContext,
      requestTenantIdForSession ?? resolveAdminRequestTenantId(c)
    );
    if (exclusionRefusal) return exclusionRefusal;

    // Check IP allowlist (unless skipped)
    if (!options.skipIpCheck && authContext.authMethod === 'session') {
      const tenantId = authContext.tenantId?.trim();
      if (!tenantId) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Admin session tenant context is required.',
          },
          400
        );
      }
      const ipAllowed = await isAdminRequestIpAllowedForTenant(c, tenantId);
      if (!ipAllowed) {
        return c.json(
          {
            error: 'access_denied',
            error_description: 'Access denied. Your IP address is not allowed.',
          },
          403
        );
      }
    }

    // Check MFA requirement
    if (options.requireMfa && !authContext.mfaVerified) {
      return c.json(
        {
          error: 'mfa_required',
          error_description: 'Multi-factor authentication is required for this operation.',
        },
        403
      );
    }

    // Check required permissions (if specified)
    if (options.requirePermissions && options.requirePermissions.length > 0) {
      const userPermissions = authContext.permissions || [];
      const hasAllPermissions = options.requirePermissions.every((perm) =>
        hasAdminPermission(userPermissions, perm)
      );

      if (!hasAllPermissions) {
        log.debug('Admin lacks required permissions', {
          userId: authContext.userId,
          requiredPermissions: options.requirePermissions,
          userPermissions,
        });
        return c.json(
          {
            error: 'insufficient_permissions',
            error_description: 'You do not have the required permissions for this operation.',
          },
          403
        );
      }
    }

    // Set authenticated context
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (c as any).set('adminAuth', authContext);
    // Set tenantId for downstream handlers
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (c as any).set('tenantId', authContext.tenantId);
    return next();
  };
}

/**
 * Require specific permissions for an endpoint
 *
 * Use this after adminAuthMiddleware to check for specific permissions.
 *
 * @example
 * app.delete('/api/admin/users/:id',
 *   adminAuthMiddleware(),
 *   requireAdminPermissions(['admin:users:delete']),
 *   deleteUserHandler
 * )
 */
export function requireAdminPermissions(permissions: string[]) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const authContext = (c as any).get('adminAuth') as AdminAuthContext | undefined;

    if (!authContext) {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Admin authentication required.',
        },
        401
      );
    }

    const userPermissions = authContext.permissions || [];
    const hasAllPermissions = permissions.every((perm) =>
      hasAdminPermission(userPermissions, perm)
    );

    if (!hasAllPermissions) {
      log.warn('Admin permission middleware denied request', {
        method: c.req.method,
        path: new URL(c.req.url).pathname,
        authMethod: authContext.authMethod,
        requiredPermissions: permissions,
        actualPermissions: userPermissions,
      });
      return c.json(
        {
          error: 'insufficient_permissions',
          error_description: 'You do not have the required permissions for this operation.',
        },
        403
      );
    }

    return next();
  };
}

/**
 * Require MFA verification for an endpoint
 *
 * Use this after adminAuthMiddleware to require MFA.
 *
 * @example
 * app.post('/api/admin/security/rotate-keys',
 *   adminAuthMiddleware(),
 *   requireMfa(),
 *   rotateKeysHandler
 * )
 */
export function requireMfa() {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const authContext = (c as any).get('adminAuth') as AdminAuthContext | undefined;

    if (!authContext) {
      return c.json(
        {
          error: 'invalid_token',
          error_description: 'Admin authentication required.',
        },
        401
      );
    }

    if (!authContext.mfaVerified) {
      return c.json(
        {
          error: 'mfa_required',
          error_description: 'Multi-factor authentication is required for this operation.',
        },
        403
      );
    }

    return next();
  };
}
