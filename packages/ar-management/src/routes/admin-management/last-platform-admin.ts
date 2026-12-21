/**
 * The platform administrator is kept in the same way as the tenant administrator
 * (`last-tenant-admin.ts`): a count read before a change does not stop two requests that each
 * leave "one other" from removing both, so the change carries the count as a condition of its
 * own statement (`AdminWriteGuard`) as well.
 *
 * Two invariants are kept:
 * 1. At least one currently active platform administrator must remain when any exists.
 * 2. When at least one permanent (`expires_at IS NULL`) platform administrator exists, a permanent
 *    platform administrator cannot be replaced solely by expiring ones (nor given an expiry).
 */

import type { Context } from 'hono';
import {
  adminGuardNowMs,
  ADMIN_ROLES,
  allOfGuards,
  type AdminWriteGuard,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';

/** A role given as SQL: the ID itself, or a sub-select that finds it. */
interface RoleRef {
  sql: string;
  params: unknown[];
}

export type LastPlatformAdminExclusion =
  | {
      assignmentId: string;
      /** True when the assignment is not removed, only given a future expiry. */
      stillCurrent?: boolean;
      newExpiresAt?: number;
    }
  | { adminUserId: string };

/** The standard platform role, which is the system role of the `default` tenant. */
const PLATFORM_ROLE: RoleRef = {
  sql: "(SELECT id FROM admin_roles WHERE tenant_id = 'default' AND name = ? AND is_system = 1 LIMIT 1)",
  params: [ADMIN_ROLES.SUPER_ADMIN],
};

/**
 * The count of active accounts holding a role, as a SELECT. `globalOnly` counts the global
 * assignments alone, which is how the platform role is held.
 */
function activeRoleHolders(
  adapter: Pick<DatabaseAdapter, 'getType'>,
  tenantId: string,
  role: RoleRef,
  globalOnly: boolean,
  options: {
    permanentOnly?: boolean;
    exclusion?: LastPlatformAdminExclusion;
    clock?: 'request' | 'database';
  } = {}
): { sql: string; params: unknown[] } {
  const permanentOnly = options.permanentOnly === true;
  const clock = options.clock ?? 'request';
  const params: unknown[] = [tenantId, ...role.params];
  let lifetime = 'AND ra.expires_at IS NULL';
  if (!permanentOnly) {
    // A guard is decided when the write runs, so it reads the clock there, not the request's.
    const now = clock === 'database' ? adminGuardNowMs(adapter) : '?';
    lifetime = `AND (ra.expires_at IS NULL OR ra.expires_at > ${now})`;
    if (clock === 'request') {
      params.push(Date.now());
    }
  }
  let exclude = '';
  if (options.exclusion) {
    if ('assignmentId' in options.exclusion) {
      exclude = 'AND ra.id <> ?';
      params.push(options.exclusion.assignmentId);
    } else {
      exclude = 'AND au.id <> ?';
      params.push(options.exclusion.adminUserId);
    }
  }
  return {
    sql: `SELECT COUNT(DISTINCT au.id) AS count
     FROM admin_role_assignments ra
     JOIN admin_users au
       ON au.id = ra.admin_user_id
      AND au.tenant_id = ra.tenant_id
     WHERE ra.tenant_id = ?
       AND ra.admin_role_id = ${role.sql}
       ${globalOnly ? "AND ra.scope_type = 'global'" : ''}
       AND au.is_active = 1
       AND au.status = 'active'
       ${lifetime}
       ${exclude}`,
    params,
  };
}

export async function countActiveRoleHolders(
  adapter: DatabaseAdapter,
  tenantId: string,
  roleId: string,
  globalOnly: boolean,
  options: { permanentOnly?: boolean; exclusion?: LastPlatformAdminExclusion } = {}
): Promise<number> {
  const { sql, params } = activeRoleHolders(
    adapter,
    tenantId,
    { sql: '?', params: [roleId] },
    globalOnly,
    options
  );
  const row = await adapter.queryOne<{ count: number }>(sql, params);
  return Number(row?.count ?? 0);
}

/**
 * Whether removing or expiring `exclusion` would leave no active holder (or no permanent holder
 * when `affectsPermanent` is true and a permanent holder currently exists).
 */
export async function wouldLeaveNoPlatformAdmin(
  adapter: DatabaseAdapter,
  tenantId: string,
  roleId: string,
  globalOnly: boolean,
  exclusion: LastPlatformAdminExclusion,
  affectsPermanent: boolean
): Promise<boolean> {
  const newExpiresAt = 'assignmentId' in exclusion ? exclusion.newExpiresAt : undefined;
  const stillCurrent =
    ('assignmentId' in exclusion && exclusion.stillCurrent === true) ||
    (newExpiresAt !== undefined && newExpiresAt > Date.now());
  if (!stillCurrent) {
    const activeTotal = await countActiveRoleHolders(adapter, tenantId, roleId, globalOnly);
    if (activeTotal <= 1) {
      return activeTotal > 0;
    }
    const remainingActive = await countActiveRoleHolders(adapter, tenantId, roleId, globalOnly, {
      exclusion,
    });
    if (remainingActive === 0) {
      return true;
    }
  }
  if (affectsPermanent) {
    const remainingPermanent = await countActiveRoleHolders(adapter, tenantId, roleId, globalOnly, {
      permanentOnly: true,
      exclusion,
    });
    if (remainingPermanent === 0) {
      return (
        (await countActiveRoleHolders(adapter, tenantId, roleId, globalOnly, {
          permanentOnly: true,
        })) > 0
      );
    }
  }
  return false;
}

/**
 * Holds while at least one active account (and at least one permanent account if one exists now)
 * keeps the role after the change.
 */
export function roleKeepsHolderGuard(
  adapter: Pick<DatabaseAdapter, 'getType'>,
  tenantId: string,
  roleId: string,
  globalOnly: boolean,
  exclusion?: LastPlatformAdminExclusion
): AdminWriteGuard {
  const role: RoleRef = { sql: '?', params: [roleId] };
  if (!exclusion) {
    const current = activeRoleHolders(adapter, tenantId, role, globalOnly, { clock: 'database' });
    const permanent = activeRoleHolders(adapter, tenantId, role, globalOnly, {
      permanentOnly: true,
      clock: 'database',
    });
    return {
      sql: `(${current.sql}) > 1 AND (expires_at IS NOT NULL OR (${permanent.sql}) > 1)`,
      params: [...current.params, ...permanent.params],
    };
  }
  const keeps = (permanentOnly: boolean): AdminWriteGuard => {
    const others = activeRoleHolders(adapter, tenantId, role, globalOnly, {
      permanentOnly,
      exclusion,
      clock: 'database',
    });
    const all = activeRoleHolders(adapter, tenantId, role, globalOnly, {
      permanentOnly,
      clock: 'database',
    });
    return {
      sql: `(${others.sql}) >= 1 OR (${all.sql}) = 0`,
      params: [...others.params, ...all.params],
    };
  };
  const newExpiresAt = 'assignmentId' in exclusion ? exclusion.newExpiresAt : undefined;
  const stillCurrent = 'assignmentId' in exclusion && exclusion.stillCurrent === true;
  let current: AdminWriteGuard | undefined;
  if (newExpiresAt !== undefined) {
    const others = keeps(false);
    current = {
      sql: `CAST(? AS BIGINT) > ${adminGuardNowMs(adapter)} OR ${others.sql}`,
      params: [newExpiresAt, ...others.params],
    };
  } else if (!stillCurrent) {
    current = keeps(false);
  }
  return allOfGuards(current, keeps(true)) ?? { sql: '1 = 1', params: [] };
}

/**
 * Holds unless the account is a current platform administrator and removing it would leave no
 * active platform administrator or replace the last permanent platform administrator with
 * expiring ones.
 */
export function platformAdminKeptGuard(
  adapter: Pick<DatabaseAdapter, 'getType'>,
  tenantId: string,
  adminUserId: string
): AdminWriteGuard {
  const exclusion: LastPlatformAdminExclusion = { adminUserId };
  const keeps = (permanentOnly: boolean): AdminWriteGuard => {
    const others = activeRoleHolders(adapter, tenantId, PLATFORM_ROLE, true, {
      permanentOnly,
      exclusion,
      clock: 'database',
    });
    const all = activeRoleHolders(adapter, tenantId, PLATFORM_ROLE, true, {
      permanentOnly,
      clock: 'database',
    });
    return {
      sql: `(${others.sql}) >= 1 OR (${all.sql}) = 0`,
      params: [...others.params, ...all.params],
    };
  };
  return allOfGuards(keeps(false), keeps(true)) ?? { sql: '1 = 1', params: [] };
}

/** The 409 answer for an operation that would take the last platform administrator away. */
export function lastPlatformAdminResponse(c: Context, change: 'role' | 'account'): Response {
  return c.json(
    {
      error: 'last_platform_admin',
      error_description: `At least one active platform administrator must remain. Assign another platform administrator before ${
        change === 'role' ? 'removing this role' : 'changing this account'
      }.`,
    },
    409
  );
}
