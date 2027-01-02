/**
 * Signing Keys Admin API Handlers
 *
 * Provides admin endpoints for managing signing keys:
 * - GET /api/admin/signing-keys/status - Get status of all keys
 * - POST /api/admin/signing-keys/rotate - Perform normal key rotation
 * - POST /api/admin/signing-keys/emergency-rotate - Perform emergency rotation
 * - POST /api/admin/signing-keys/vc/:kid/revoke - Revoke one VC issuer key by kid
 */

import { requireAdminStepUp } from './admin-step-up-gate';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  getTenantIdFromContext,
  SigningKeyAdminConflictError,
} from '@authrim/ar-lib-core';
import type {
  AdminAuthContext,
  SigningKeysStatusResponse,
  KeyRotationResponse,
  EmergencyRotationRequest,
} from '@authrim/ar-lib-core';
import { recordAdminOperationAudit } from './admin-operation-audit';

/**
 * Update the cross-worker cache-bust signal for signing keys.
 * Workers check this KV key to decide whether to invalidate their in-memory cache.
 *
 * @param env - Cloudflare Workers environment bindings
 * @param tenantId - Tenant whose signing key was rotated
 */
async function bumpKeyVersion(env: Env, tenantId: string): Promise<void> {
  await env.AUTHRIM_CONFIG?.put(`v1:key-version:${tenantId}`, Date.now().toString()).catch(
    () => {}
  );
}

/**
 * Invalidate the per-tenant JWKS KV cache entry.
 */
async function invalidateJwksKvCache(env: Env, tenantId: string): Promise<void> {
  await env.AUTHRIM_CONFIG?.delete(`cache:jwks:${tenantId}`).catch(() => {});
}

/** The administrator a runtime's own key change record names. */
function actorIdOf(c: Context<{ Bindings: Env }>): string | undefined {
  return (c as unknown as Context<{ Variables: { adminAuth?: AdminAuthContext } }>).get('adminAuth')
    ?.userId;
}

function tenantKeyManager(env: Env, tenantId: string) {
  return env.KEY_MANAGER.get(env.KEY_MANAGER.idFromName(`${tenantId}-v3`));
}

/**
 * GET /api/admin/signing-keys/status
 *
 * Get status of all signing keys (active, overlap, revoked)
 * Requires admin authentication (Bearer token or session)
 */
export async function adminSigningKeysStatusHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    // The runtime's own port where it has one, else the per-tenant KeyManager DO
    const port = c.env.SIGNING_KEY_ADMIN;
    const data = (
      port
        ? await port.getStatus({ tenantId })
        : await tenantKeyManager(c.env, tenantId).getStatusRpc()
    ) as SigningKeysStatusResponse;

    // Record audit log (info severity for read operations)
    await recordAdminOperationAudit(c, {
      action: 'signing_keys.status.read',
      resourceType: 'signing_keys',
      resourceId: data.activeKeyId || 'none',
      metadata: { keyCount: data.keys.length },
      severity: 'info',
    });

    return c.json(data);
  } catch (error) {
    const log = getLogger(c).module('SIGNING-KEYS');
    log.error('Failed to get signing keys status', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/signing-keys/rotate
 *
 * Perform normal key rotation with 24-hour overlap period
 * Requires admin authentication (Bearer token or session)
 */
export async function adminSigningKeysRotateHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    // Perform normal rotation
    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'signing_key.rotate',
      targetTenantId: tenantId,
      params: { mode: 'normal' },
    });
    if (stepUpRefused) return stepUpRefused;
    const port = c.env.SIGNING_KEY_ADMIN;
    const rotationResult = port
      ? await port.rotate({ tenantId, actorId: actorIdOf(c) })
      : await tenantKeyManager(c.env, tenantId).rotateKeysRpc();

    if (!rotationResult || !rotationResult.kid) {
      const log = getLogger(c).module('SIGNING-KEYS');
      log.error('Failed to perform key rotation: no key returned', {});
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    const data = { success: true, key: { kid: rotationResult.kid } };

    // Get old active key for audit log
    const oldKeyId = 'previous-key'; // We don't have this info from the response, but it's in overlap now

    // Invalidate JWKS KV cache and bump version signal before returning. A runtime with its own
    // port has neither: it reads the key state itself.
    if (!port) {
      await Promise.allSettled([
        invalidateJwksKvCache(c.env, tenantId),
        bumpKeyVersion(c.env, tenantId),
      ]);
    }

    // Record audit log (warning severity for key rotation)
    await recordAdminOperationAudit(c, {
      action: 'signing_keys.rotate.normal',
      resourceType: 'signing_keys',
      resourceId: data.key.kid,
      metadata: { oldKeyId, newKeyId: data.key.kid, overlapPeriod: '24h' },
      severity: 'warning',
    });

    const result: KeyRotationResponse = {
      success: true,
      message: 'Normal key rotation completed successfully',
      revokedKeyId: oldKeyId,
      newKeyId: data.key.kid,
      warning: 'Old key will remain valid for 24 hours (overlap period)',
    };

    return c.json(result);
  } catch (error) {
    const log = getLogger(c).module('SIGNING-KEYS');
    log.error('Failed to perform key rotation', {}, error as Error);
    return createErrorResponse(
      c,
      error instanceof SigningKeyAdminConflictError
        ? AR_ERROR_CODES.ADMIN_CONFLICT
        : AR_ERROR_CODES.INTERNAL_ERROR
    );
  }
}

/**
 * POST /api/admin/signing-keys/emergency-rotate
 *
 * Perform emergency key rotation with immediate revocation
 * Use this when a key has been compromised
 * Requires admin authentication (Bearer token or session)
 *
 * Request body:
 * {
 *   "reason": "Key compromise detected - [details]" (minimum 10 characters)
 * }
 */
export async function adminSigningKeysEmergencyRotateHandler(c: Context<{ Bindings: Env }>) {
  try {
    // Parse request body
    const body = (await c.req.json()) as EmergencyRotationRequest;

    // Validate reason (required, minimum 10 characters; a runtime's own port also takes only a
    // string, of at most 2048 UTF-8 bytes)
    const port = c.env.SIGNING_KEY_ADMIN;
    if (
      (port && typeof (body as { reason?: unknown } | null)?.reason !== 'string') ||
      !body.reason ||
      body.reason.length < 10 ||
      (port && new TextEncoder().encode(body.reason).byteLength > 2048)
    ) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'reason' },
      });
    }

    const tenantId = getTenantIdFromContext(c);
    // Execute emergency rotation
    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'signing_key.rotate',
      targetTenantId: tenantId,
      params: { mode: 'emergency', reason: body.reason },
    });
    if (stepUpRefused) return stepUpRefused;
    let result: { oldKid: string; newKid: string };
    try {
      result = port
        ? await port.emergencyRotate({ tenantId, reason: body.reason, actorId: actorIdOf(c) })
        : await tenantKeyManager(c.env, tenantId).emergencyRotateKeysRpc(body.reason);
    } catch (error) {
      const log = getLogger(c).module('SIGNING-KEYS');
      log.error('Failed to perform emergency rotation', {}, error as Error);
      return createErrorResponse(
        c,
        error instanceof SigningKeyAdminConflictError
          ? AR_ERROR_CODES.ADMIN_CONFLICT
          : AR_ERROR_CODES.INTERNAL_ERROR
      );
    }

    // Invalidate JWKS KV cache and bump version signal immediately
    const log = getLogger(c).module('SIGNING-KEYS');
    if (!port) {
      try {
        await samlDrAll([invalidateJwksKvCache(c.env, tenantId), bumpKeyVersion(c.env, tenantId)]);
        log.info('Emergency rotation: JWKS cache and version signal updated', { tenantId });
      } catch (error) {
        log.error('Failed to invalidate JWKS cache after emergency rotation', {}, error as Error);
        // This is critical - log as error but don't fail the operation
      }
    }

    // Record CRITICAL audit log
    await recordAdminOperationAudit(c, {
      action: 'signing_keys.rotate.emergency',
      resourceType: 'signing_keys',
      resourceId: result.newKid,
      metadata: { reason: body.reason, oldKid: result.oldKid, newKid: result.newKid },
      severity: 'critical',
    });

    const response_data: KeyRotationResponse = {
      success: true,
      message: 'Emergency key rotation completed successfully',
      revokedKeyId: result.oldKid,
      newKeyId: result.newKid,
      warning: 'Old key has been immediately revoked and removed from JWKS',
    };

    return c.json(response_data);
  } catch (error) {
    const log = getLogger(c).module('SIGNING-KEYS');
    log.error('Failed to perform emergency key rotation', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/signing-keys/vc/:kid/revoke
 *
 * Revoke a VC issuer (EC) signing key by kid, including a key already retired by normal rotation
 * whose public half is still published for credential verification. Use when a key is known to be
 * compromised; every credential it signed stops verifying.
 *
 * Request body: { "reason": "Key compromise detected - [details]" } (10 characters to 2048 bytes)
 */
export async function adminVcIssuerKeyRevokeHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('SIGNING-KEYS');
  try {
    const kid = c.req.param('kid');
    const body = (await c.req.json().catch(() => null)) as { reason?: unknown } | null;
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!kid || kid.length > 256) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'kid' },
      });
    }
    // The stored reason must stay within what the DR backup of KeyManager state accepts
    if (reason.length < 10 || new TextEncoder().encode(reason).byteLength > 2048) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'reason' },
      });
    }

    const tenantId = getTenantIdFromContext(c);
    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'signing_key.rotate',
      targetTenantId: tenantId,
      targetIds: [kid],
      params: { mode: 'vc_issuer_revoke', reason },
    });
    if (stepUpRefused) return stepUpRefused;
    const keyManager = c.env.KEY_MANAGER.get(c.env.KEY_MANAGER.idFromName(`${tenantId}-v3`));
    const result = await keyManager.revokeVcIssuerKeyRpc(kid, reason);
    if (!result.revoked) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    await recordAdminOperationAudit(c, {
      action: 'signing_keys.vc_issuer.revoke',
      resourceType: 'signing_keys',
      resourceId: kid,
      metadata: { reason, ...(result.replacedBy ? { replacedBy: result.replacedBy } : {}) },
      severity: 'critical',
    });

    return c.json({
      success: true,
      revokedKeyId: kid,
      ...(result.replacedBy ? { newKeyId: result.replacedBy } : {}),
      warning:
        'Credentials signed with this key no longer verify once cached issuer metadata expires (up to 5 minutes)',
    });
  } catch (error) {
    log.error('Failed to revoke VC issuer key', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
