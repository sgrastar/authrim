import { getClientCached, getRequestCache } from '@authrim/ar-lib-core';
/**
 * CIBA Request Approval API Handler
 * OpenID Connect CIBA Core 1.0
 *
 * Approves a CIBA authentication request
 */

import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  isMockAuthEnabled,
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  buildDOInstanceName,
  parseCIBARequestId,
  getCIBARequestStoreById,
  checkRateLimit,
  getCloudProvider,
  getClientIP,
  RateLimitProfiles,
} from '@authrim/ar-lib-core';
import { sendPingNotification } from '@authrim/ar-lib-core/notifications';
import { resolveAsyncTenantId } from './tenant';
import { resolvePingTimeoutMs } from './ciba-ping-timeout';
import { cibaStoreUnavailable, readCibaRequest, sendCibaDecision } from './ciba-store';
import {
  cibaRequestMatchesAuthenticatedUser,
  getAuthenticatedAsyncUser,
} from './authenticated-session';
import {
  CONSENT_WITHDRAWN_DESCRIPTION,
  readApprovalConsentWithdrawal,
  requestPredatesConsentWithdrawal,
} from './consent-withdrawal';

/**
 * POST /api/ciba/approve
 * Approve a CIBA authentication request
 *
 * Request:
 *   {
 *     "auth_req_id": "1c266114-a1be-4252-8ad1-04986c5b9ac1",
 *     "user_id": "user123",  // Optional: Will be set by session in production
 *     "sub": "user@example.com",  // Optional: Will be set by session in production
 *     "nonce": "nonce123"  // Optional: For ID Token binding
 *   }
 *
 * Response:
 *   {
 *     "success": true,
 *     "message": "Authentication request approved"
 *   }
 */
export async function cibaApproveHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('CIBA');
  const tenantId = resolveAsyncTenantId(c);
  if (!tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tenant context' },
    });
  }
  const internalHeaders = {
    'Content-Type': 'application/json',
    'X-Authrim-Tenant-Id': tenantId,
  };
  try {
    // Get client IP for rate limiting using cloud provider configuration
    const cloudProvider = await getCloudProvider(c.env);
    const clientIp = getClientIP(c, cloudProvider);

    // Check rate limiting for CIBA approval requests (strict profile: 10 requests/minute)
    // This prevents brute-force attacks on auth_req_id
    const rateLimitResult = await checkRateLimit(
      c.env,
      `ciba-approve:${clientIp}`,
      {
        ...RateLimitProfiles.strict,
      },
      tenantId
    );

    if (!rateLimitResult.allowed) {
      log.warn('CIBA approve rate limit exceeded', {
        clientIp: clientIp.substring(0, 10) + '...',
        remaining: rateLimitResult.remaining,
        resetAt: rateLimitResult.resetAt,
      });
      const retryAfter = rateLimitResult.resetAt - Math.floor(Date.now() / 1000);
      c.header('Retry-After', retryAfter.toString());
      c.header('X-RateLimit-Limit', RateLimitProfiles.strict.maxRequests.toString());
      c.header('X-RateLimit-Remaining', rateLimitResult.remaining.toString());
      c.header('X-RateLimit-Reset', rateLimitResult.resetAt.toString());
      return c.json(
        {
          error: 'rate_limit_exceeded',
          error_description: 'Too many approval requests. Please try again later.',
          retry_after: retryAfter,
        },
        429
      );
    }

    // Parse JSON request body
    const body = await c.req.json();
    const authReqId = body.auth_req_id as string;
    const userId = body.user_id as string | undefined;
    const sub = body.sub as string | undefined;
    const nonce = body.nonce as string | undefined;

    // Validate auth_req_id is present
    if (!authReqId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'auth_req_id' },
      });
    }

    // Get CIBA request metadata from CIBARequestStore
    const parsedCibaId = parseCIBARequestId(authReqId);
    const cibaRequestStore = parsedCibaId
      ? getCIBARequestStoreById(c.env, authReqId, tenantId).stub
      : c.env.CIBA_REQUEST_STORE.get(
          c.env.CIBA_REQUEST_STORE.idFromName(buildDOInstanceName('ciba', tenantId))
        );

    // First, verify the request exists and is pending
    const read = await readCibaRequest(cibaRequestStore, internalHeaders, authReqId);
    if (read.kind === 'unavailable') {
      if (read.error) log.error('CIBA request store unavailable', {}, read.error as Error);
      return cibaStoreUnavailable(c, 'The request cannot be read right now. Try again.');
    }
    if (read.kind === 'missing') {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const metadata = read.metadata;

    // Check if request is still pending
    if (metadata.status !== 'pending') {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    const authenticatedUser = await getAuthenticatedAsyncUser(c, tenantId);
    if (authenticatedUser instanceof Response) return authenticatedUser;
    const mockAuthEnabled = await isMockAuthEnabled(c.env);

    if (!authenticatedUser && !mockAuthEnabled) {
      return createErrorResponse(c, AR_ERROR_CODES.AUTH_LOGIN_REQUIRED);
    }
    if (authenticatedUser) {
      if (!cibaRequestMatchesAuthenticatedUser(metadata, authenticatedUser)) {
        return createErrorResponse(c, AR_ERROR_CODES.POLICY_INSUFFICIENT_PERMISSIONS);
      }
    } else {
      log.warn('Mock authentication is enabled. This should NEVER be used in production!');
    }

    if ((userId || sub) && !mockAuthEnabled) {
      log.warn('Ignoring caller-supplied CIBA approval subject', {
        action: 'approval_subject_ignored',
      });
    }

    const finalUserId = authenticatedUser?.userId || userId || 'user_' + Date.now();
    const finalSub = authenticatedUser?.sub || sub || finalUserId;

    // A request made before the user withdrew the client's consent cannot be approved: the client
    // has to start again. The approval records the consent generation it is given under, so a
    // withdrawal completing afterwards refuses it at the token endpoint.
    let consentWithdrawal;
    try {
      consentWithdrawal = await readApprovalConsentWithdrawal(c, {
        tenantId,
        userId: finalSub,
        clientId: metadata.client_id,
      });
    } catch (error) {
      log.error('Failed to read consent withdrawals for a CIBA approval', {}, error as Error);
      return c.json(
        {
          error: 'temporarily_unavailable',
          error_description: 'Consent state is unavailable. Try again.',
        },
        503
      );
    }
    if (requestPredatesConsentWithdrawal(metadata.created_at, consentWithdrawal)) {
      return c.json(
        { error: 'consent_withdrawn', error_description: CONSENT_WITHDRAWN_DESCRIPTION },
        400
      );
    }

    if (
      (await getClientCached(c, c.env, metadata.client_id, { includeDisabled: true }))?.enabled ===
      false
    )
      return c.json({ error: 'invalid_client' }, 400);

    // Approve the request
    const approved = await sendCibaDecision(cibaRequestStore, internalHeaders, 'approve', {
      auth_req_id: authReqId,
      user_id: finalUserId,
      sub: finalSub,
      nonce: nonce || null,
      consent_generation: consentWithdrawal.generation,
    });
    if (!approved.ok) {
      // The store did not confirm the approval; it may or may not have been saved.
      if (approved.error)
        log.error('CIBA request store failed to approve', {}, approved.error as Error);
      return cibaStoreUnavailable(c, 'The approval could not be confirmed. Check the request.');
    }

    // Send ping mode notification if required
    if (metadata.delivery_mode === 'ping' && metadata.client_notification_endpoint) {
      getRequestCache(c).clients.delete(`${tenantId}:${metadata.client_id}`);
      getRequestCache(c).clients.delete(`${tenantId}:${metadata.client_id}:include-disabled`);
      if (
        (await getClientCached(c, c.env, metadata.client_id, { includeDisabled: true }))
          ?.enabled === false
      )
        return c.json({ error: 'invalid_client' }, 400);
      try {
        // Awaited inline: the approving person's request is held open until the client's endpoint
        // answers or the tenant's ping timeout (ciba.ping_notification_timeout_ms) runs out.
        const timeoutMs = await resolvePingTimeoutMs(c.env, tenantId, log);
        await sendPingNotification(
          metadata.client_notification_endpoint,
          metadata.client_notification_token!,
          authReqId,
          { timeoutMs }
        );
      } catch (error) {
        log.error('Failed to send ping notification', {}, error as Error);
        // Continue even if notification fails - client can still poll
      }
    }

    return c.json(
      {
        success: true,
        message: 'Authentication request approved',
      },
      200
    );
  } catch (error) {
    log.error('CIBA approval API error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
