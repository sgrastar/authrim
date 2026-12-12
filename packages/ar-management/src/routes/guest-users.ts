/**
 * Browser Guest Account Admin API
 *
 * Provides admin endpoints for managing browser guest accounts.
 *
 * Guest Account Management APIs:
 * GET    /api/admin/guest-users              - List guest accounts
 * GET    /api/admin/guest-users/:id          - Get a guest account
 * GET    /api/admin/guest-users/:id/upgrades - Get upgrade history
 * DELETE /api/admin/guest-users/:id          - Delete a guest account
 * POST   /api/admin/guest-users/cleanup      - Cleanup expired guest accounts
 *
 * @see architecture-decisions.md §17 for design details
 */

import type { Context } from 'hono';
import {
  compareGuestCleanupKey,
  decodeGuestCleanupCursor,
  encodeGuestCleanupCursor,
  guestCleanupInventoryDigest,
} from '../guest-cleanup-cursor';
import {
  GUEST_READ_DEFAULT_LIMIT,
  GUEST_READ_MAX_LIMIT,
  guestReadInteger,
  guestReadNullableInteger,
  guestReadLastLoginAt,
  guestReadFailure,
  readGuestPage,
} from '../guest-read-pagination';
import { createGuestPiiErasurePort } from '@authrim/ar-lib-core/services/guest-pii-erasure';
import {
  guestStoresFromContext,
  guestMapStores,
  findGuestCoreOwner,
  resolveGuestOwnerStorage,
  type GuestCoreOwner,
  type GuestCoreStore,
} from '../guest-account-storage';
import {
  parseGuestDeletionRoute,
  verifyGuestDeletionPins,
  guestErasureBoundaryId,
} from '../guest-deletion-route';
import {
  GuestLifecycleRepository,
  derivePrimaryGuestDevice,
  parseGuestDevicesJson,
  parseGuestUpgradesJson,
  runtimeTimestampToIso,
  getTenantIdFromContext,
  getLogger,
  getSessionRevocationStore,
  createAuditLogFromContext,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { findActiveAccountLegalHold } from '../account-legal-hold-guard';
import { createGuestDeletionRoute, deleteOneGuestAccount } from '../guest-lifecycle-scheduled';
import {
  createGuestDeletionAuditTaskFromContext,
  GuestDeletionAuditOutboxRepository,
  requireGuestDeletionAuditTask,
  writeGuestDeletionAudit,
} from '../guest-deletion-audit-outbox';
import { recordAdminOperationAudit } from '../admin-operation-audit';

function parseIntegerQuery(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum?: number
): number | null {
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) return null;
  return maximum === undefined ? parsed : Math.min(parsed, maximum);
}

function invalidRequest(c: Context<{ Bindings: Env }>, description: string): Response {
  return c.json({ error: 'invalid_request', error_description: description }, 400);
}

/**
 * GET /api/admin/guest-users
 * List guest accounts with pagination
 *
 * Query params:
 * - limit: number (default: 50, max: 100)
 * - offset: number (default: 0, direct storage only)
 * - cursor: opaque persisted continuation for routed storage
 * - include_expired: boolean (default: false)
 */
export async function listGuestUsers(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('GuestUsersAPI');
  try {
    const tenantId = getTenantIdFromContext(c);

    const limit = parseIntegerQuery(
      c.req.query('limit'),
      GUEST_READ_DEFAULT_LIMIT,
      1,
      GUEST_READ_MAX_LIMIT
    );
    const offset = parseIntegerQuery(c.req.query('offset'), 0, 0);
    const includeExpiredValue = c.req.query('include_expired');
    if (
      limit === null ||
      offset === null ||
      (includeExpiredValue !== undefined &&
        includeExpiredValue !== 'true' &&
        includeExpiredValue !== 'false')
    ) {
      return invalidRequest(c, 'Invalid pagination query');
    }
    const includeExpired = includeExpiredValue === 'true';

    const stores = await guestStoresFromContext(c, tenantId);
    if (!stores.length) throw new Error('guest_read_inventory_unavailable');
    const paged = stores.some((store) => store.pin !== null) || c.req.query('cursor') !== undefined;
    if (paged && offset !== 0)
      return invalidRequest(c, 'Use cursor pagination for routed guest accounts');
    stores.sort((left, right) => compareGuestCleanupKey(left.bindingRef, right.bindingRef));
    const now = Date.now();

    const counts: number[] = [];
    type GuestListRow = {
      user_id: string;
      credential_count: number;
      active_credential_count: number;
      next_credential_expiry: number | null;
      created_at: number;
      last_used_at: number;
    };
    const read = async (
      store: GuestCoreStore,
      after: { at: number; id: string } | null,
      observedAt: number
    ) => {
      const guestRows = await store.adapter.query<{
        user_id: string;
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT ga.user_id, ga.primary_device_id, ga.primary_resume_credential_hash,
                ga.devices_json, ga.created_at, ga.updated_at
           FROM guest_accounts ga
           INNER JOIN identity_accounts uc
             ON uc.tenant_id = ga.tenant_id AND uc.user_id = ga.user_id
          WHERE ga.tenant_id = ?
            AND uc.account_type = 'user'
            AND uc.registration_state = 'guest'
            AND uc.deleted_at IS NULL`,
        [tenantId],
        { consistencyClass: 'primary_required' }
      );
      const aggregated: GuestListRow[] = [];
      for (const ga of guestRows) {
        const allDevices = parseGuestDevicesJson(ga.devices_json, ga);
        const matching = includeExpired
          ? allDevices
          : allDevices.filter(
              (d) => d.is_active === 1 && (d.expires_at === null || d.expires_at > observedAt)
            );
        if (matching.length === 0) continue;
        const activeCount = matching.filter(
          (d) => d.is_active === 1 && (d.expires_at === null || d.expires_at > observedAt)
        ).length;
        const activeExpiries = matching
          .filter((d) => d.is_active === 1 && d.expires_at !== null)
          .map((d) => d.expires_at!);
        aggregated.push({
          user_id: ga.user_id,
          credential_count: guestReadInteger(matching.length),
          active_credential_count: guestReadInteger(activeCount),
          next_credential_expiry:
            activeExpiries.length > 0
              ? guestReadNullableInteger(Math.min(...activeExpiries))
              : null,
          created_at: guestReadInteger(Math.min(...matching.map((d) => d.created_at))),
          last_used_at: guestReadInteger(Math.max(...matching.map((d) => d.last_used_at))),
        });
      }
      counts.push(guestReadInteger(aggregated.length));
      aggregated.sort(
        (left, right) =>
          right.last_used_at - left.last_used_at ||
          compareGuestCleanupKey(left.user_id, right.user_id)
      );
      const filtered = after
        ? aggregated.filter(
            (row) =>
              row.last_used_at < after.at ||
              (row.last_used_at === after.at && compareGuestCleanupKey(row.user_id, after.id) > 0)
          )
        : aggregated;
      const sliced = paged ? filtered.slice(0, limit + 1) : filtered.slice(offset, offset + limit);
      return sliced.map((value) => ({
        at: value.last_used_at,
        id: value.user_id,
        value,
      }));
    };
    const page = paged
      ? await readGuestPage(
          c,
          stores,
          { kind: 'users', filter: String(includeExpired), limit },
          read
        )
      : { items: (await read(stores[0], null, now)).map((row) => row.value), nextCursor: null };
    const users = page.items;

    return c.json({
      total: guestReadInteger(counts.reduce((total, count) => total + count, 0)),
      ...(paged ? { next_cursor: page.nextCursor } : {}),
      limit,
      offset,
      users: users.map((u) => ({
        user_id: u.user_id,
        credential_count: u.credential_count,
        active_credential_count: u.active_credential_count,
        next_credential_expiry: u.next_credential_expiry,
        has_active_resume_credential: u.active_credential_count > 0,
        created_at: u.created_at,
        last_used_at: u.last_used_at,
      })),
    });
  } catch (error) {
    log.error('Error listing users', {}, error as Error);
    return guestReadFailure(c, error);
  }
}

/**
 * GET /api/admin/guest-users/:id
 * Get a specific guest account
 */
export async function getGuestUser(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('GuestUsersAPI');
  try {
    const tenantId = getTenantIdFromContext(c);
    const userId = c.req.param('id');

    if (!userId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'User ID is required',
        },
        400
      );
    }

    const stores = await guestStoresFromContext(c, tenantId);
    if (!stores.length) throw new Error('guest_read_inventory_unavailable');
    const candidates = await guestMapStores(stores, async (store) => {
      const user = await store.adapter.queryOne<{
        account_type: string;
        registration_state: string;
        created_at: number | string;
        last_login_at: number | string | null;
        metadata_json: string | null;
      }>(
        `SELECT account_type, registration_state, created_at, last_login_at, metadata_json
           FROM identity_accounts
          WHERE tenant_id = ? AND user_id = ? LIMIT 1`,
        [tenantId, userId],
        { consistencyClass: 'primary_required' }
      );
      return user ? { user, core: store.adapter } : null;
    });
    const owners = candidates.filter((candidate) => candidate !== null);
    if (owners.length > 1) throw new Error('guest_read_owner_ambiguous');
    const user = owners[0]?.user;
    const core = owners[0]?.core;

    if (!user || !core) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Guest account not found',
        },
        404
      );
    }

    if (user.account_type !== 'user' || user.registration_state !== 'guest') {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'User is not a guest account',
        },
        400
      );
    }

    const guestRecord = await core.queryOne<{
      user_id: string;
      upgrade_operation_id: string | null;
      upgraded_user_id: string | null;
      upgrade_method: string | null;
      upgrade_provider_id: string | null;
      preserve_sub: number;
      upgraded_at: number | string | null;
      data_migrated: number;
      primary_device_id: string | null;
      primary_resume_credential_hash: string | null;
      devices_json: string;
      upgrades_json: string;
      created_at: number | string;
      updated_at: number | string;
    }>(
      `SELECT user_id, upgrade_operation_id, upgraded_user_id, upgrade_method, upgrade_provider_id,
              preserve_sub, upgraded_at, data_migrated, primary_device_id,
              primary_resume_credential_hash, devices_json, upgrades_json, created_at, updated_at
         FROM guest_accounts
        WHERE tenant_id = ? AND user_id = ?`,
      [tenantId, userId],
      { consistencyClass: 'primary_required' }
    );

    const resumeCredentials = guestRecord
      ? parseGuestDevicesJson(guestRecord.devices_json, guestRecord).sort(
          (left, right) => right.last_used_at - left.last_used_at
        )
      : [];

    const upgrades = guestRecord
      ? parseGuestUpgradesJson(guestRecord.upgrades_json, guestRecord)
          .filter((entry) => entry.guest_user_id === userId)
          .sort(
            (left, right) =>
              right.upgraded_at - left.upgraded_at || compareGuestCleanupKey(left.id, right.id)
          )
      : [];
    const upgrade = upgrades[0] ?? null;

    const now = Date.now();
    const resolvedLastLoginAt =
      user.last_login_at !== null && user.last_login_at !== undefined
        ? guestReadInteger(user.last_login_at)
        : guestReadLastLoginAt(user.metadata_json);

    return c.json({
      user_id: userId,
      user_type: 'end_user',
      registration_state: 'guest',
      created_at: Date.parse(runtimeTimestampToIso(user.created_at)),
      last_login_at: resolvedLastLoginAt,
      resume_credentials: resumeCredentials.map((credential) => ({
        id: credential.id,
        expires_at: guestReadNullableInteger(credential.expires_at),
        is_expired: credential.expires_at !== null && guestReadInteger(credential.expires_at) < now,
        created_at: guestReadInteger(credential.created_at),
        last_used_at: guestReadInteger(credential.last_used_at),
        is_active: Number(credential.is_active) === 1,
      })),
      upgrade: upgrade
        ? {
            upgraded_user_id: upgrade.upgraded_user_id,
            method: upgrade.upgrade_method,
            upgraded_at: guestReadInteger(upgrade.upgraded_at),
            preserve_sub: Number(upgrade.preserve_sub) === 1,
          }
        : null,
    });
  } catch (error) {
    log.error('Error getting user', {}, error as Error);
    return guestReadFailure(c, error);
  }
}

/**
 * GET /api/admin/guest-users/:id/upgrades
 * Get upgrade history for a guest account (audit trail)
 */
export async function getGuestUserUpgrades(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('GuestUsersAPI');
  try {
    const tenantId = getTenantIdFromContext(c);
    const userId = c.req.param('id');

    if (!userId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'User ID is required',
        },
        400
      );
    }

    const limit = parseIntegerQuery(
      c.req.query('limit'),
      GUEST_READ_DEFAULT_LIMIT,
      1,
      GUEST_READ_MAX_LIMIT
    );
    if (limit === null) return invalidRequest(c, 'Invalid pagination query');
    const stores = await guestStoresFromContext(c, tenantId);
    stores.sort((left, right) => compareGuestCleanupKey(left.bindingRef, right.bindingRef));
    const page = await readGuestPage(
      c,
      stores,
      { kind: 'upgrades', filter: userId, limit },
      async (store, after) => {
        const guestRows = await store.adapter.query<{
          user_id: string;
          upgrade_operation_id: string | null;
          upgraded_user_id: string | null;
          upgrade_method: string | null;
          upgrade_provider_id: string | null;
          preserve_sub: number;
          upgraded_at: number | string | null;
          data_migrated: number;
          upgrades_json: string;
        }>(
          `SELECT user_id, upgrade_operation_id, upgraded_user_id, upgrade_method,
                  upgrade_provider_id, preserve_sub, upgraded_at, data_migrated, upgrades_json
             FROM guest_accounts
            WHERE tenant_id = ?
              AND (user_id = ? OR upgraded_user_id = ? OR upgrades_json <> '[]')`,
          [tenantId, userId, userId],
          { consistencyClass: 'primary_required' }
        );
        const upgrades = guestRows
          .flatMap((row) => parseGuestUpgradesJson(row.upgrades_json, row))
          .filter((entry) => entry.guest_user_id === userId || entry.upgraded_user_id === userId)
          .map((entry) => ({
            ...entry,
            upgraded_at: guestReadInteger(entry.upgraded_at),
          }))
          .sort(
            (left, right) =>
              right.upgraded_at - left.upgraded_at || compareGuestCleanupKey(left.id, right.id)
          );
        const filtered = after
          ? upgrades.filter(
              (row) =>
                row.upgraded_at < after.at ||
                (row.upgraded_at === after.at && compareGuestCleanupKey(row.id, after.id) > 0)
            )
          : upgrades;
        return filtered.slice(0, limit + 1).map((row) => ({
          at: row.upgraded_at,
          id: row.id,
          value: row,
        }));
      }
    );
    const upgrades = page.items;

    return c.json({
      user_id: userId,
      next_cursor: page.nextCursor,
      upgrades: upgrades.map((u) => ({
        id: u.id,
        guest_user_id: u.guest_user_id,
        upgraded_user_id: u.upgraded_user_id,
        method: u.upgrade_method,
        provider_id: u.provider_id,
        preserve_sub: Number(u.preserve_sub) === 1,
        upgraded_at: guestReadInteger(u.upgraded_at),
        data_migrated: Number(u.data_migrated) === 1,
      })),
    });
  } catch (error) {
    log.error('Error getting upgrades', {}, error as Error);
    return guestReadFailure(c, error);
  }
}

/**
 * DELETE /api/admin/guest-users/:id
 * Delete a guest account and its browser-resume records
 */
function guestFailure(c: Context<{ Bindings: Env }>, error: unknown): Response {
  const code =
    error instanceof Error && /^guest_[a-z0-9_]+$/u.test(error.message)
      ? error.message
      : 'server_error';
  return c.json(
    { error: code, error_description: 'Guest operation could not be verified or completed' },
    code === 'server_error' ? 500 : 503
  );
}

async function guestTerminalProof(
  c: Context<{ Bindings: Env }>,
  core: DatabaseAdapter,
  route: import('../guest-deletion-route').GuestDeletionRouteV2
): Promise<boolean> {
  const row = await new GuestLifecycleRepository(core, route.tenantId).get(route.userId);
  if (
    !row ||
    row.phase !== 'deleted' ||
    row.deletion_operation_id !== route.operationId ||
    !row.deleted_at ||
    row.deletion_route_json !== JSON.stringify(route) ||
    route.execution.phase !== 'erasure_started' ||
    route.execution.boundaryId !== (await guestErasureBoundaryId(route.operationId)) ||
    route.execution.erasureStartedAtMs === null
  )
    return false;
  const account = await core.queryOne<{ id: string }>(
    `SELECT account.id FROM identity_accounts account
      WHERE account.tenant_id = ? AND account.id = ? AND account.user_id = ?
        AND account.account_route_generation = ? AND account.lifecycle_state = 'deleted'
        AND account.legal_hold_state = 'inactive'
        AND account.legal_hold_active = 0
        AND account.active_legal_hold_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM legal_holds hold
           WHERE hold.tenant_id = account.tenant_id
             AND hold.subject_id = account.id
             AND hold.subject_type = 'account'
             AND hold.state = 'active'
        )`,
    [route.tenantId, route.accountId, route.userId, route.accountRouteGeneration],
    { consistencyClass: 'primary_required' }
  );
  if (!account) return false;
  const authentication = await getSessionRevocationStore(
    c.env,
    route.tenantId,
    route.userId
  ).getAccountStateRpc(route.tenantId, route.userId, `account:${route.userId}`);
  if (
    authentication.lifecycle !== 'deleted' ||
    authentication.lifecycleOperationId !== `${route.operationId}:complete` ||
    authentication.lifecycleVersionMs !== route.execution.erasureStartedAtMs + 1
  )
    throw new Error('guest_deletion_authentication_unverified');
  const verified = await verifyGuestDeletionPins(c.env, route);
  const marker = await createGuestPiiErasurePort(verified.pii, route.piiPin).get({
    tenantId: route.tenantId,
    userId: route.userId,
    accountId: route.accountId,
    accountRouteGeneration: route.accountRouteGeneration,
    operationId: route.operationId,
    boundaryId: route.execution.boundaryId,
    sourceStartedAtMs: route.execution.erasureStartedAtMs,
    piiPin: route.piiPin,
  });
  return marker?.state === 'deleted';
}

/** One request resumes only the original immutable operation/actor, never replaces its task. */
async function performGuestDeletion(
  c: Context<{ Bindings: Env }>,
  owner: GuestCoreOwner,
  reason: 'admin_action' | 'manual_cleanup'
): Promise<'deleted' | 'pending' | 'held'> {
  const tenantId = getTenantIdFromContext(c);
  if (!owner.pin || owner.adapter.getType() !== 'd1')
    throw new Error('guest_deletion_backend_unsupported');
  let lifecycle = new GuestLifecycleRepository(owner.adapter, tenantId),
    row = await lifecycle.get(owner.userId);
  if (!row) throw new Error('guest_deletion_source_unverified');
  if (await findActiveAccountLegalHold(owner.adapter, tenantId, owner.userId)) return 'held';
  if (row.phase === 'active') {
    if (
      !owner.account ||
      owner.account.account_type !== 'user' ||
      owner.account.registration_state !== 'guest'
    )
      throw new Error('guest_deletion_conflict');
    const operationId = crypto.randomUUID(),
      auditId = `account-guest-deleted-${operationId}`;
    const route = await createGuestDeletionRoute(c.env, {
      tenantId,
      userId: owner.userId,
      operationId,
      completionAuditId: auditId,
      origin: 'admin',
      owner,
    });
    const metadata = {
      guestDeletionVersion: 2,
      operationId,
      registration_state: 'guest',
      reason,
      source: reason === 'admin_action' ? 'guest_admin_api' : 'guest_cleanup_api',
    };
    const task = createGuestDeletionAuditTaskFromContext(c, {
      auditId,
      userId: owner.userId,
      operationId,
      metadata,
    });
    await createAuditLogFromContext(
      c,
      'account.guest.deletion_started',
      'user',
      owner.userId,
      metadata,
      'info',
      `account-guest-delete-started-${operationId}`
    );
    const at = Date.now();
    task.createdAt = Math.floor(at / 1000);
    row = await lifecycle.admitDeletion({
      userId: owner.userId,
      accountId: route.accountId,
      operationId,
      routeJson: JSON.stringify(route),
      expectedRevision: row.revision,
      accountRouteGeneration: route.accountRouteGeneration,
      now: task.createdAt,
      startedAtMs: at,
      origin: 'admin',
      task,
    });
    if (!row) {
      if (await findActiveAccountLegalHold(owner.adapter, tenantId, owner.userId)) return 'held';
      throw new Error('guest_deletion_conflict');
    }
  }
  if (!row.deletion_operation_id || !['deleting', 'deleted'].includes(row.phase))
    throw new Error('guest_deletion_conflict');
  const route = parseGuestDeletionRoute(row.deletion_route_json, {
    tenantId,
    userId: owner.userId,
    operationId: row.deletion_operation_id,
  });
  const verified = await verifyGuestDeletionPins(c.env, route);
  lifecycle = new GuestLifecycleRepository(verified.core, tenantId);
  const outbox = new GuestDeletionAuditOutboxRepository(verified.core, tenantId);
  const existing = await outbox.get(route.completionAuditId);
  if (!existing) {
    if (await guestTerminalProof(c, verified.core, route)) return 'deleted';
    throw new Error('guest_deletion_source_unverified');
  }
  const result = await deleteOneGuestAccount(c.env, {
    tenantId,
    core: verified.core,
    coreBindingRef: route.corePin.bindingRef,
    candidate: row,
    now: Math.floor(Date.now() / 1000),
  });
  if (result === 'held') return 'held';
  if (result !== 'deleted') return 'pending';
  if (!(await guestTerminalProof(c, verified.core, route)))
    throw new Error('guest_deletion_completion_unknown');
  const terminal = await lifecycle.get(owner.userId);
  if (!terminal?.deleted_at) throw new Error('guest_deletion_completion_unknown');
  const task = await requireGuestDeletionAuditTask(verified.core, route);
  try {
    await writeGuestDeletionAudit(c.env, task, terminal.deleted_at * 1000);
    await outbox.acknowledgeV2(task);
  } catch {
    await outbox.markRetry(task, Math.floor(Date.now() / 1000), 'guest_deletion_audit_pending');
  }
  return 'deleted';
}

export async function deleteGuestUser(c: Context<{ Bindings: Env }>): Promise<Response> {
  try {
    const tenantId = getTenantIdFromContext(c),
      requested = c.req.param('id');
    if (!requested) return invalidRequest(c, 'User ID is required');
    const owner = await findGuestCoreOwner(
      await guestStoresFromContext(c, tenantId),
      tenantId,
      requested
    );
    if (!owner)
      return c.json({ error: 'not_found', error_description: 'Guest account not found' }, 404);
    if (
      owner.account &&
      (owner.account.account_type !== 'user' || owner.account.registration_state !== 'guest')
    )
      return invalidRequest(c, 'User is not a guest account. Use regular user deletion.');
    const result = await performGuestDeletion(c, owner, 'admin_action');
    if (result === 'held')
      return c.json(
        {
          error: 'legal_hold_active',
          error_description:
            'Guest deletion is paused by an active legal hold; the original request is retained',
        },
        409
      );
    if (result === 'pending') {
      c.header('Retry-After', '5');
      return c.json(
        {
          error: 'guest_deletion_pending',
          error_description: 'Guest deletion is in progress; retry resumes the same request',
        },
        503
      );
    }
    return c.json({
      success: true,
      deleted_user_id: owner.userId,
      note: 'Upgrade history preserved for audit purposes.',
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'guest_deletion_conflict')
      return c.json({ error: 'conflict', error_description: 'Guest lifecycle changed' }, 409);
    return guestFailure(c, error);
  }
}

/**
 * POST /api/admin/guest-users/cleanup
 * Cleanup expired guest accounts
 *
 * Request body:
 * {
 *   "dry_run": boolean (default: true),
 *   "limit": number (default: 100, max: 1000)
 * }
 */
export async function cleanupExpiredGuestUsers(c: Context<{ Bindings: Env }>): Promise<Response> {
  try {
    const tenantId = getTenantIdFromContext(c);
    const body = await c.req
      .json<{ dry_run?: unknown; limit?: unknown; cursor?: unknown }>()
      .catch(() => ({ dry_run: true, limit: 100, cursor: undefined }));
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') ||
      (body.limit !== undefined &&
        (typeof body.limit !== 'number' || !Number.isSafeInteger(body.limit) || body.limit < 1))
    )
      return invalidRequest(c, 'Invalid cleanup request');
    const limit = Math.min(typeof body.limit === 'number' ? body.limit : 100, 1000),
      now = Date.now();
    const stores = (await guestStoresFromContext(c, tenantId)).sort((a, b) =>
      compareGuestCleanupKey(a.pin?.databaseId ?? a.bindingRef, b.pin?.databaseId ?? b.bindingRef)
    );
    const inventoryDigest = await guestCleanupInventoryDigest(stores);
    let cursor: ReturnType<typeof decodeGuestCleanupCursor>;
    try {
      cursor = decodeGuestCleanupCursor(body.cursor, tenantId, inventoryDigest);
    } catch {
      return invalidRequest(c, 'Invalid or stale cleanup cursor');
    }
    if (cursor && cursor.source >= stores.length)
      return invalidRequest(c, 'Invalid cleanup cursor');
    type Candidate = {
      user_id: string;
      credential_id: string | null;
      expires_at: number;
      store: GuestCoreStore;
    };
    const pageSize = Math.min(limit, 16);
    // Accepted/started/terminal-but-unacknowledged jobs survive deletion of the last credential.
    const pendingSql = `SELECT guest.user_id, NULL AS credential_id, guest.updated_at AS expires_at
      FROM guest_accounts guest WHERE guest.tenant_id = ? AND
        (guest.phase = 'deleting' OR (guest.phase = 'deleted' AND EXISTS (
          SELECT 1 FROM core_event_outbox task
           WHERE task.tenant_id = guest.tenant_id
             AND task.outbox_kind = 'guest_deletion_audit'
             AND task.subject_id = guest.user_id
             AND task.operation_id = guest.deletion_operation_id
             AND task.status IN ('pending', 'retry'))))
      ORDER BY guest.updated_at, guest.user_id LIMIT ?`;
    const listExpiredForStore = async (
      store: GuestCoreStore,
      storeIndex: number,
      maxRows: number
    ): Promise<Candidate[]> => {
      const rows = await store.adapter.query<{
        user_id: string;
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT guest.user_id, guest.primary_device_id, guest.primary_resume_credential_hash,
                guest.devices_json, guest.created_at, guest.updated_at
           FROM guest_accounts guest
           JOIN identity_accounts account
             ON account.tenant_id = guest.tenant_id AND account.user_id = guest.user_id
          WHERE guest.tenant_id = ?
            AND guest.phase NOT IN ('deleting', 'deleted')
            AND account.account_type = 'user'
            AND account.registration_state = 'guest'
            AND account.deleted_at IS NULL`,
        [tenantId],
        { consistencyClass: 'primary_required' }
      );
      const candidates: Candidate[] = [];
      for (const row of rows) {
        const devices = parseGuestDevicesJson(row.devices_json, row);
        for (const device of devices) {
          if (device.is_active !== 1 || device.expires_at === null || device.expires_at >= now) {
            continue;
          }
          if (cursor?.phase === 'expired') {
            const afterAt = device.expires_at > cursor.at;
            const sameAtAfterId =
              device.expires_at === cursor.at &&
              (compareGuestCleanupKey(device.id, cursor.id) > 0 ||
                (device.id === cursor.id && storeIndex > cursor.source));
            if (!afterAt && !sameAtAfterId) continue;
          }
          candidates.push({
            user_id: row.user_id,
            credential_id: device.id,
            expires_at: device.expires_at,
            store,
          });
        }
      }
      candidates.sort(
        (a, b) =>
          a.expires_at - b.expires_at ||
          compareGuestCleanupKey(a.credential_id ?? '', b.credential_id ?? '')
      );
      return candidates.slice(0, maxRows);
    };
    const pendingPages =
      cursor?.phase === 'expired'
        ? []
        : await guestMapStores(stores, async (store) =>
            (
              await store.adapter.query<Omit<Candidate, 'store'>>(
                cursor?.phase === 'pending'
                  ? pendingSql.replace(
                      'ORDER BY',
                      `AND (guest.updated_at > ? OR (guest.updated_at = ? AND (guest.user_id > ? OR (guest.user_id = ? AND ? > ?)))) ORDER BY`
                    )
                  : pendingSql,
                cursor?.phase === 'pending'
                  ? [
                      tenantId,
                      cursor.at,
                      cursor.at,
                      cursor.id,
                      cursor.id,
                      stores.indexOf(store),
                      cursor.source,
                      pageSize + 1,
                    ]
                  : [tenantId, pageSize + 1],
                {
                  consistencyClass: 'primary_required',
                }
              )
            ).map((row) => ({ ...row, store }))
          );
    const expiredPages = await guestMapStores(stores, (store) =>
      listExpiredForStore(store, stores.indexOf(store), pageSize + 1)
    );
    const pendingCandidates = pendingPages
      .flat()
      .sort(
        (a, b) =>
          a.expires_at - b.expires_at ||
          compareGuestCleanupKey(a.user_id, b.user_id) ||
          stores.indexOf(a.store) - stores.indexOf(b.store)
      );
    const expiredCandidates = expiredPages
      .flat()
      .sort(
        (a, b) =>
          a.expires_at - b.expires_at ||
          compareGuestCleanupKey(a.credential_id ?? '', b.credential_id ?? '') ||
          stores.indexOf(a.store) - stores.indexOf(b.store)
      );
    const selected = [...pendingCandidates, ...expiredCandidates].slice(0, pageSize);
    let hasMore = pendingCandidates.length + expiredCandidates.length > selected.length;
    const cursorFor = (candidate: Candidate | null) =>
      candidate
        ? encodeGuestCleanupCursor({
            version: 1,
            tenantId,
            inventoryDigest,
            phase: candidate.credential_id === null ? 'pending' : 'expired',
            at: candidate.expires_at,
            id: candidate.credential_id ?? candidate.user_id,
            source: stores.indexOf(candidate.store),
          })
        : null;
    if (body.dry_run !== false)
      return c.json({
        dry_run: true,
        expired_count: selected.filter((row) => row.credential_id !== null).length,
        pending_users: selected.filter((row) => row.credential_id === null).length,
        expired_credentials: selected
          .filter((row) => row.credential_id !== null)
          .map((row) => ({
            user_id: row.user_id,
            credential_id: row.credential_id,
            expired_at: row.expires_at,
            expired_since_hours: Math.floor((now - row.expires_at) / 3600000),
          })),
        has_more: hasMore,
        next_cursor: hasMore ? cursorFor(selected.at(-1) ?? null) : null,
        note: 'Set dry_run=false to resume deletions and clean expired credentials.',
      });
    let deletedUsers = 0,
      deletedCredentials = 0,
      deactivated = 0,
      pending = 0,
      held = 0;
    const deadline = Date.now() + 5000,
      seen = new Set<string>();
    const resume = async (owner: GuestCoreOwner, credentialCount: number) => {
      const result = await performGuestDeletion(c, owner, 'manual_cleanup');
      if (result === 'deleted') {
        deletedUsers++;
        deletedCredentials += credentialCount;
      } else if (result === 'held') held++;
      else pending++;
    };
    let lastVisited: Candidate | null = null;
    for (const candidate of selected) {
      if (seen.has(candidate.user_id)) {
        lastVisited = candidate;
        continue;
      }
      if (Date.now() >= deadline) {
        hasMore = true;
        break;
      }
      lastVisited = candidate;
      seen.add(candidate.user_id);
      const owner = await findGuestCoreOwner(stores, tenantId, candidate.user_id);
      if (!owner || !owner.pin || owner.pin.databaseId !== candidate.store.pin?.databaseId)
        throw new Error('guest_account_owner_unverified');
      const lifecycle = new GuestLifecycleRepository(owner.adapter, tenantId);
      const current = await lifecycle.get(owner.userId);
      const credentials = selected.filter(
        (entry) => entry.user_id === owner.userId && entry.credential_id !== null
      );
      // A previously accepted intent always resumes; active credentials cannot divert it.
      if (current && ['deleting', 'deleted'].includes(current.phase)) {
        await resume(owner, credentials.length);
        continue;
      }
      if (!current || current.phase !== 'active') throw new Error('guest_deletion_conflict');
      const guestDeviceRow = await owner.adapter.queryOne<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts
          WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, owner.userId],
        { consistencyClass: 'primary_required' }
      );
      const parsedOwnerDevices = guestDeviceRow
        ? parseGuestDevicesJson(guestDeviceRow.devices_json, guestDeviceRow)
        : [];
      const active = parsedOwnerDevices.find(
        (d) => d.is_active === 1 && (d.expires_at === null || d.expires_at > now)
      );
      if (!active) {
        await resume(owner, credentials.length);
        continue;
      }
      if (await findActiveAccountLegalHold(owner.adapter, tenantId, owner.userId)) {
        held++;
        continue;
      }
      const verified = await resolveGuestOwnerStorage(c.env, owner, tenantId);
      const ids = credentials.flatMap((entry) =>
        entry.credential_id === null ? [] : [entry.credential_id]
      );
      if (!ids.length || !guestDeviceRow) {
        pending++;
        continue;
      }
      const idSet = new Set(ids);
      const nextDevices = parsedOwnerDevices.map((d) =>
        idSet.has(d.id) && d.is_active === 1 && d.expires_at !== null && d.expires_at < now
          ? { ...d, is_active: 0 as const }
          : d
      );
      const { primaryDeviceId, primaryResumeCredentialHash } =
        derivePrimaryGuestDevice(nextDevices);
      const prevPrimaryClause =
        guestDeviceRow.primary_resume_credential_hash === null
          ? 'primary_resume_credential_hash IS NULL'
          : 'primary_resume_credential_hash = ?';
      const updated = await owner.adapter.execute(
        `UPDATE guest_accounts
            SET devices_json = ?,
                primary_device_id = ?,
                primary_resume_credential_hash = ?
          WHERE tenant_id = ? AND user_id = ?
            AND phase = 'active'
            AND devices_json = ?
            AND ${prevPrimaryClause}
            AND EXISTS (
              SELECT 1 FROM identity_accounts account
               WHERE account.tenant_id = guest_accounts.tenant_id
                 AND account.user_id = guest_accounts.user_id
                 AND account.id = ?
                 AND account.account_route_generation = ?
                 AND account.account_type = 'user'
                 AND account.registration_state = 'guest'
                 AND account.lifecycle_state = 'active'
                 AND account.deleted_at IS NULL
                 AND account.legal_hold_state = 'inactive'
                 AND account.legal_hold_active = 0
                 AND account.active_legal_hold_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM legal_holds hold
                    WHERE hold.tenant_id = account.tenant_id
                      AND hold.subject_type = 'account'
                      AND hold.subject_id = account.id
                      AND hold.state = 'active'
                 )
            )`,
        [
          JSON.stringify(nextDevices),
          primaryDeviceId,
          primaryResumeCredentialHash,
          tenantId,
          owner.userId,
          guestDeviceRow.devices_json,
          ...(guestDeviceRow.primary_resume_credential_hash === null
            ? []
            : [guestDeviceRow.primary_resume_credential_hash]),
          verified.account.id,
          verified.account.account_route_generation,
        ]
      );
      if (!updated.success) throw new Error('guest_cleanup_deactivation_unknown');
      const reflectedRow = await owner.adapter.queryOne<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts
          WHERE tenant_id = ? AND user_id = ?`,
        [tenantId, owner.userId],
        { consistencyClass: 'primary_required' }
      );
      const reflected = reflectedRow
        ? parseGuestDevicesJson(reflectedRow.devices_json, reflectedRow).filter((d) =>
            idSet.has(d.id)
          )
        : [];
      if (reflected.length !== ids.length || reflected.some((entry) => entry.is_active !== 0)) {
        if (await findActiveAccountLegalHold(owner.adapter, tenantId, owner.userId)) {
          held++;
          continue;
        }
        const raced = await lifecycle.get(owner.userId);
        if (raced && ['deleting', 'deleted'].includes(raced.phase)) {
          await resume(owner, credentials.length);
          continue;
        }
        throw new Error('guest_cleanup_deactivation_unknown');
      }
      await recordAdminOperationAudit(c, {
        action: 'guest.resume_credentials.deactivated',
        resourceType: 'user',
        resourceId: owner.userId,
        metadata: {
          reason: 'manual_cleanup',
          source: 'guest_cleanup_api',
          expired_credential_count: ids.length,
        },
        endUser: { userId: owner.userId },
      });
      deactivated += ids.length;
    }
    const remaining = await guestMapStores(stores, async (store) => {
      if (
        (
          await store.adapter.query(pendingSql, [tenantId, 1], {
            consistencyClass: 'primary_required',
          })
        ).length > 0
      ) {
        return true;
      }
      const checkRows = await store.adapter.query<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT guest.primary_device_id, guest.primary_resume_credential_hash,
                guest.devices_json, guest.created_at, guest.updated_at
           FROM guest_accounts guest
           JOIN identity_accounts account
             ON account.tenant_id = guest.tenant_id AND account.user_id = guest.user_id
          WHERE guest.tenant_id = ?
            AND guest.phase NOT IN ('deleting', 'deleted')
            AND account.account_type = 'user'
            AND account.registration_state = 'guest'
            AND account.deleted_at IS NULL`,
        [tenantId],
        { consistencyClass: 'primary_required' }
      );
      return checkRows.some((r) =>
        parseGuestDevicesJson(r.devices_json, r).some(
          (d) => d.is_active === 1 && d.expires_at !== null && d.expires_at < now
        )
      );
    });
    hasMore ||=
      remaining.some(Boolean) ||
      pending > 0 ||
      held > 0 ||
      seen.size < new Set(selected.map((entry) => entry.user_id)).size;
    return c.json({
      success: true,
      dry_run: false,
      complete: !hasMore,
      has_more: hasMore,
      next_cursor: hasMore ? cursorFor(lastVisited) : null,
      deleted_users: deletedUsers,
      deleted_credentials: deletedCredentials,
      deactivated_credentials: deactivated,
      pending_users: pending,
      held_users: held,
    });
  } catch (error) {
    return guestFailure(c, error);
  }
}
