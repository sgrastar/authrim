import { runTenantBackupCoveredMutation } from '../../tenant-backup-writer';
/**
 * Settings History API Handlers
 *
 * Provides configuration versioning and rollback capabilities.
 *
 * Endpoints:
 * - GET /api/admin/settings/:category/history - List version history
 * - GET /api/admin/settings/:category/history/:version - Get specific version
 * - POST /api/admin/settings/:category/rollback - Rollback to previous version
 *
 * Supported Categories:
 * - oauth - Token expiration, refresh token settings
 * - rate_limit - Rate limiting configuration
 * - logout - Logout settings
 * - webhook - Webhook configuration
 * - feature_flags - Feature flags
 *
 * @packageDocumentation
 */

import type { Context } from 'hono';
import type { Env, AdminAuthContext } from '@authrim/ar-lib-core';
import { requireAdminStepUp } from '../../admin-step-up-gate';
import { refuseUnsettledStepUpPolicy } from './step-up-settings';
import { hasPlatformAuthorityForTenantEdit } from './settings-authorization';
import {
  createAuthContextFromHono,
  createSettingsHistoryManager,
  type SettingsHistoryManager,
  type ListVersionsOptions,
  type RollbackInput,
  // Event System
  publishEvent,
  SETTINGS_EVENTS,
  type SettingsEventData,
  getLogger,
  getTenantIdFromContext,
  // Authorization
  getScopedCategoryMeta,
  type CategoryName,
  type SettingScopeLevel,
  ADMIN_ROLES,
} from '@authrim/ar-lib-core';

// =============================================================================
// Types
// =============================================================================

/**
 * Admin user context (set by admin auth middleware)
 */
interface AdminUser {
  id: string;
  email?: string;
  role?: string;
}

/**
 * Base context type for publishEvent compatibility
 */
type BaseContext = Context<{ Bindings: Env }>;

/**
 * Context type with admin user variables
 */
type SettingsContext = Context<{
  Bindings: Env;
  Variables: {
    adminUser?: AdminUser;
    adminAuth?: AdminAuthContext;
  };
}>;

// =============================================================================
// Authorization Helpers (mirrored from index.ts for consistency)
// =============================================================================

/**
 * Check if user has permission for a category at a given scope level
 */
function checkRolePermission(
  userRoles: string[],
  category: CategoryName,
  scopeLevel: SettingScopeLevel,
  action: 'view' | 'edit'
): boolean {
  // The super admin always has access
  if (userRoles.includes(ADMIN_ROLES.SUPER_ADMIN)) {
    return true;
  }

  const scopedMeta = getScopedCategoryMeta(category);
  const perms = scopedMeta.scopePermissions[scopeLevel];

  if (action === 'edit') {
    return perms.editRoles.some((role) => userRoles.includes(role));
  }
  return perms.viewRoles.some((role) => userRoles.includes(role));
}

/**
 * Check if user can access a specific tenant's data
 * The super admin and the tenant admin can access the tenant they hold the role for
 */
function canAccessTenant(adminAuth: AdminAuthContext | undefined, _tenantId: string): boolean {
  if (!adminAuth) return false;

  const userRoles = adminAuth.roles;

  if (userRoles.includes(ADMIN_ROLES.SUPER_ADMIN) || userRoles.includes(ADMIN_ROLES.TENANT_ADMIN)) {
    return true;
  }

  // viewer (the request is already scoped to the tenant)
  if (userRoles.includes(ADMIN_ROLES.VIEWER)) {
    return true;
  }

  return false;
}

// =============================================================================
// Constants
// =============================================================================

// Valid settings categories
const VALID_CATEGORIES = [
  'oauth',
  'rate_limit',
  'logout',
  'webhook',
  'feature_flags',
  'security',
  'session',
  'consent',
  'scim',
  'saml',
  'federation',
] as const;

type SettingsCategory = (typeof VALID_CATEGORIES)[number];

// =============================================================================
// Helpers
// =============================================================================

function isValidCategory(category: string): category is SettingsCategory {
  return VALID_CATEGORIES.includes(category as SettingsCategory);
}

function resolveTenantId(c: SettingsContext): string {
  return getTenantIdFromContext(c);
}

function getHistoryManager(c: SettingsContext): SettingsHistoryManager {
  const tenantId = resolveTenantId(c);
  return createSettingsHistoryManager(
    createAuthContextFromHono(c as unknown as BaseContext, tenantId).coreAdapter,
    tenantId
  );
}

/**
 * Get current settings snapshot for a category
 */
async function getCurrentSnapshot(
  c: SettingsContext,
  category: SettingsCategory
): Promise<Record<string, unknown>> {
  // Read current settings from KV
  const kvPrefix = `settings:${category}:`;
  const kv = c.env.KV;

  if (!kv) {
    throw new Error('KV namespace not available');
  }

  // List all keys for this category
  const keyNames = await listCategoryKeyNames(kv, kvPrefix);
  const snapshot: Record<string, unknown> = {};

  for (const keyName of keyNames) {
    const value = await kv.get(keyName);
    if (value !== null) {
      const shortKey = keyName.replace(kvPrefix, '');
      try {
        snapshot[shortKey] = JSON.parse(value);
      } catch {
        snapshot[shortKey] = value;
      }
    }
  }

  return snapshot;
}

/**
 * Apply a settings snapshot to KV
 */
async function applySnapshot(
  c: SettingsContext,
  category: SettingsCategory,
  snapshot: Record<string, unknown>
): Promise<void> {
  const kvPrefix = `settings:${category}:`;
  const kv = c.env.KV;

  if (!kv) {
    throw new Error('KV namespace not available');
  }

  // Write the snapshot's keys first, then delete only the keys it does not have: a failure part
  // way leaves the category with its old or new values, never emptied.
  const existingKeyNames = await listCategoryKeyNames(kv, kvPrefix);
  const snapshotKeyNames = new Set<string>();
  for (const [key, value] of Object.entries(snapshot)) {
    const kvKey = `${kvPrefix}${key}`;
    snapshotKeyNames.add(kvKey);
    const kvValue = typeof value === 'string' ? value : JSON.stringify(value);
    await kv.put(kvKey, kvValue);
  }
  for (const keyName of existingKeyNames) {
    if (!snapshotKeyNames.has(keyName)) {
      await kv.delete(keyName);
    }
  }
}

/** Every key under the prefix, following the list cursor (one list returns at most 1000). */
async function listCategoryKeyNames(kv: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    names.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * GET /api/admin/settings/:category/history
 * List version history for a settings category
 */
export async function listSettingsHistory(c: SettingsContext) {
  const log = getLogger(c as unknown as BaseContext).module('SettingsHistoryAPI');
  const category = c.req.param('category')!;

  if (!isValidCategory(category)) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Invalid category: ${category}. Valid categories: ${VALID_CATEGORIES.join(', ')}`,
      },
      400
    );
  }

  // Authorization check
  const adminAuth = c.get('adminAuth');
  const userRoles = adminAuth?.roles || [];
  const tenantId = resolveTenantId(c);

  if (!checkRolePermission(userRoles, category as CategoryName, 'tenant', 'view')) {
    return c.json({ error: 'forbidden', error_description: 'Insufficient permissions' }, 403);
  }

  if (!canAccessTenant(adminAuth, tenantId)) {
    return c.json({ error: 'forbidden', error_description: 'Cannot access this tenant' }, 403);
  }

  // Parse and validate pagination parameters
  const rawLimit = parseInt(c.req.query('limit') || '50', 10);
  const rawOffset = parseInt(c.req.query('offset') || '0', 10);

  // Validate pagination values
  if (isNaN(rawLimit) || isNaN(rawOffset)) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Invalid pagination parameters: limit and offset must be numbers',
      },
      400
    );
  }

  // Clamp values to safe bounds (prevent DoS via extreme values)
  const limit = Math.max(1, Math.min(rawLimit, 100)); // 1-100
  const offset = Math.max(0, rawOffset); // >= 0

  try {
    const historyManager = getHistoryManager(c);
    const result = await historyManager.listVersions(category, { limit, offset });

    return c.json({
      category,
      versions: result.versions,
      total: result.total,
      limit,
      offset,
    });
  } catch (error) {
    log.error('List error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to list settings history',
      },
      500
    );
  }
}

/**
 * GET /api/admin/settings/:category/history/:version
 * Get a specific version's snapshot
 */
export async function getSettingsVersion(c: SettingsContext) {
  const log = getLogger(c as unknown as BaseContext).module('SettingsHistoryAPI');
  const category = c.req.param('category')!;
  const versionStr = c.req.param('version')!;

  if (!isValidCategory(category)) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Invalid category: ${category}`,
      },
      400
    );
  }

  // Authorization check
  const adminAuth = c.get('adminAuth');
  const userRoles = adminAuth?.roles || [];
  const tenantId = resolveTenantId(c);

  if (!checkRolePermission(userRoles, category as CategoryName, 'tenant', 'view')) {
    return c.json({ error: 'forbidden', error_description: 'Insufficient permissions' }, 403);
  }

  if (!canAccessTenant(adminAuth, tenantId)) {
    return c.json({ error: 'forbidden', error_description: 'Cannot access this tenant' }, 403);
  }

  const version = parseInt(versionStr, 10);
  if (isNaN(version) || version < 1) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Invalid version number',
      },
      400
    );
  }

  try {
    const historyManager = getHistoryManager(c);
    const entry = await historyManager.getVersion(category, version);

    if (!entry) {
      return c.json(
        {
          error: 'not_found',
          error_description: `Version ${version} not found for category ${category}`,
        },
        404
      );
    }

    return c.json({
      category,
      version: entry.version,
      snapshot: entry.snapshot,
      changes: entry.changes,
      actor: {
        id: entry.actorId,
        type: entry.actorType,
      },
      changeReason: entry.changeReason,
      changeSource: entry.changeSource,
      createdAt: entry.createdAt,
    });
  } catch (error) {
    log.error('Get version error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get settings version',
      },
      500
    );
  }
}

/**
 * POST /api/admin/settings/:category/rollback
 * Rollback to a previous version
 *
 * Request body:
 * {
 *   "targetVersion": 5,
 *   "reason": "Optional reason for rollback"
 * }
 */
/** Rollbackable categories that hold a step-up policy (`security`); the retention ones are not rollbackable. */
const ROLLBACK_STEP_UP_OPERATIONS: Record<string, 'admin_step_up.policy.relax' | undefined> = {
  security: 'admin_step_up.policy.relax',
};

export async function rollbackSettings(c: SettingsContext) {
  const log = getLogger(c as unknown as BaseContext).module('SettingsHistoryAPI');
  const category = c.req.param('category')!;
  const tenantId = resolveTenantId(c);

  if (!isValidCategory(category)) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Invalid category: ${category}`,
      },
      400
    );
  }

  // Authorization check (requires edit permission for rollback)
  const adminAuth = c.get('adminAuth');
  const userRoles = adminAuth?.roles || [];

  if (
    !checkRolePermission(userRoles, category as CategoryName, 'tenant', 'edit') ||
    !hasPlatformAuthorityForTenantEdit(adminAuth, category as CategoryName)
  ) {
    return c.json(
      { error: 'forbidden', error_description: 'Insufficient permissions to rollback settings' },
      403
    );
  }

  if (!canAccessTenant(adminAuth, tenantId)) {
    return c.json(
      { error: 'forbidden', error_description: 'Cannot modify settings for this tenant' },
      403
    );
  }

  let body: { targetVersion: number; reason?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Invalid request body',
      },
      400
    );
  }

  if (
    typeof body.targetVersion !== 'number' ||
    !Number.isSafeInteger(body.targetVersion) ||
    body.targetVersion < 1
  ) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'targetVersion must be a positive integer',
      },
      400
    );
  }

  return runTenantBackupCoveredMutation({
    env: c.env,
    scope: 'environment',
    run: async () => {
      // Get actor info from context (set by admin auth middleware)
      const actorId = c.get('adminUser')?.id;

      try {
        const historyManager = getHistoryManager(c);

        // Validate the target before anything can be spent: it must exist and hold a snapshot
        // that can be restored.
        const target = await historyManager.getVersion(category, body.targetVersion);
        if (!target) {
          return c.json(
            {
              error: 'not_found',
              error_description: `Version ${body.targetVersion} not found for category ${category}`,
            },
            404
          );
        }
        if (
          !target.snapshot ||
          typeof target.snapshot !== 'object' ||
          Array.isArray(target.snapshot)
        ) {
          return c.json(
            {
              error: 'invalid_request',
              error_description: `Version ${body.targetVersion} cannot be restored`,
            },
            400
          );
        }

        // A rollback restores a whole earlier document, which may carry a weaker step-up policy:
        // for the category that holds it, it is gated as relaxing the policy.
        const guardedOperation = ROLLBACK_STEP_UP_OPERATIONS[category];
        if (guardedOperation) {
          const unsettled = await refuseUnsettledStepUpPolicy(c, tenantId);
          if (unsettled) return unsettled;
          const refused = await requireAdminStepUp(c, {
            operation: guardedOperation,
            targetTenantId: tenantId,
            params: {
              kind: 'settings.rollback',
              category,
              target_version: body.targetVersion,
            },
            // What a second admin is shown when the tenant asks for one (L3).
            approvalSummary: { category, target_version: body.targetVersion },
          });
          if (refused) return refused;
        }

        // Publish rollback started event
        await publishEvent(c as unknown as BaseContext, {
          type: SETTINGS_EVENTS.ROLLBACK_STARTED,
          tenantId,
          data: {
            category,
            targetVersion: body.targetVersion,
            actorId,
            changeSource: 'admin_api',
          } satisfies SettingsEventData,
        }).catch((err: unknown) => {
          log.warn(
            'Failed to publish event',
            { event: SETTINGS_EVENTS.ROLLBACK_STARTED },
            err as Error
          );
        });

        const result = await historyManager.rollback(
          category,
          {
            targetVersion: body.targetVersion,
            actorId,
            actorType: 'admin',
            changeReason: body.reason,
          },
          async () => getCurrentSnapshot(c, category),
          async (snapshot) => applySnapshot(c, category, snapshot)
        );

        // Publish rollback completed event
        await publishEvent(c as unknown as BaseContext, {
          type: SETTINGS_EVENTS.ROLLBACK_COMPLETED,
          tenantId,
          data: {
            category,
            currentVersion: result.currentVersion,
            targetVersion: body.targetVersion,
            actorId,
            changeSource: 'admin_api',
          } satisfies SettingsEventData,
        }).catch((err: unknown) => {
          log.warn(
            'Failed to publish event',
            { event: SETTINGS_EVENTS.ROLLBACK_COMPLETED },
            err as Error
          );
        });

        log.info('Settings rolled back', {
          category,
          previousVersion: result.previousVersion,
          targetVersion: body.targetVersion,
          currentVersion: result.currentVersion,
        });

        return c.json({
          success: true,
          category,
          previousVersion: result.previousVersion,
          currentVersion: result.currentVersion,
          restoredFromVersion: body.targetVersion,
        });
      } catch (error) {
        // Publish rollback failed event
        await publishEvent(c as unknown as BaseContext, {
          type: SETTINGS_EVENTS.ROLLBACK_FAILED,
          tenantId,
          data: {
            category,
            targetVersion: body.targetVersion,
            actorId,
            changeSource: 'admin_api',
            errorMessage: error instanceof Error ? error.message : 'Unknown error',
          } satisfies SettingsEventData,
        }).catch((err: unknown) => {
          log.warn(
            'Failed to publish event',
            { event: SETTINGS_EVENTS.ROLLBACK_FAILED },
            err as Error
          );
        });

        log.error('Rollback error', {}, error as Error);
        return c.json(
          {
            error: 'server_error',
            error_description:
              error instanceof Error ? error.message : 'Failed to rollback settings',
          },
          500
        );
      }
    },
  });
}

/**
 * GET /api/admin/settings/:category/current
 * Get current settings for a category (for comparison with history)
 */
export async function getCurrentSettings(c: SettingsContext) {
  const log = getLogger(c as unknown as BaseContext).module('SettingsHistoryAPI');
  const category = c.req.param('category')!;

  if (!isValidCategory(category)) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Invalid category: ${category}`,
      },
      400
    );
  }

  // Authorization check
  const adminAuth = c.get('adminAuth');
  const userRoles = adminAuth?.roles || [];
  const tenantId = resolveTenantId(c);

  if (!checkRolePermission(userRoles, category as CategoryName, 'tenant', 'view')) {
    return c.json({ error: 'forbidden', error_description: 'Insufficient permissions' }, 403);
  }

  if (!canAccessTenant(adminAuth, tenantId)) {
    return c.json({ error: 'forbidden', error_description: 'Cannot access this tenant' }, 403);
  }

  try {
    const snapshot = await getCurrentSnapshot(c, category);
    const historyManager = getHistoryManager(c);
    const latestEntry = await historyManager.getLatestVersion(category);

    return c.json({
      category,
      currentVersion: latestEntry?.version ?? 0,
      settings: snapshot,
      lastModified: latestEntry?.createdAt,
      lastModifiedBy: latestEntry?.actorId,
    });
  } catch (error) {
    log.error('Get current error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get current settings',
      },
      500
    );
  }
}

/**
 * Compare two versions of settings
 *
 * GET /api/admin/settings/:category/compare?from=5&to=10
 */
export async function compareSettingsVersions(c: SettingsContext) {
  const log = getLogger(c as unknown as BaseContext).module('SettingsHistoryAPI');
  const category = c.req.param('category')!;
  const fromStr = c.req.query('from');
  const toStr = c.req.query('to');

  if (!isValidCategory(category)) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: `Invalid category: ${category}`,
      },
      400
    );
  }

  // Authorization check
  const adminAuth = c.get('adminAuth');
  const userRoles = adminAuth?.roles || [];
  const tenantId = resolveTenantId(c);

  if (!checkRolePermission(userRoles, category as CategoryName, 'tenant', 'view')) {
    return c.json({ error: 'forbidden', error_description: 'Insufficient permissions' }, 403);
  }

  if (!canAccessTenant(adminAuth, tenantId)) {
    return c.json({ error: 'forbidden', error_description: 'Cannot access this tenant' }, 403);
  }

  if (!fromStr || !toStr) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Both from and to version parameters are required',
      },
      400
    );
  }

  const fromVersion = parseInt(fromStr, 10);
  const toVersion = parseInt(toStr, 10);

  if (isNaN(fromVersion) || isNaN(toVersion) || fromVersion < 1 || toVersion < 1) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Invalid version numbers',
      },
      400
    );
  }

  try {
    const historyManager = getHistoryManager(c);

    const fromEntry = await historyManager.getVersion(category, fromVersion);
    const toEntry = await historyManager.getVersion(category, toVersion);

    if (!fromEntry) {
      return c.json(
        {
          error: 'not_found',
          error_description: `Version ${fromVersion} not found`,
        },
        404
      );
    }

    if (!toEntry) {
      return c.json(
        {
          error: 'not_found',
          error_description: `Version ${toVersion} not found`,
        },
        404
      );
    }

    // Calculate diff between the two snapshots
    const { calculateChanges } = await import('@authrim/ar-lib-core/services/settings-history');
    const diff = calculateChanges(fromEntry.snapshot, toEntry.snapshot);

    return c.json({
      category,
      from: {
        version: fromVersion,
        createdAt: fromEntry.createdAt,
      },
      to: {
        version: toVersion,
        createdAt: toEntry.createdAt,
      },
      diff,
    });
  } catch (error) {
    log.error('Compare error', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to compare settings versions',
      },
      500
    );
  }
}
