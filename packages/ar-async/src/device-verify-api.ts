import { getClientCached } from '@authrim/ar-lib-core';
/**
 * Device Verification API Handler
 * RFC 8628: Device User Authorization (Headless API)
 *
 * JSON API for device verification - used by SvelteKit UI or custom WebSDK implementations
 */

import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  normalizeUserCode,
  validateUserCodeFormat,
  isMockAuthEnabled,
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  buildDOInstanceName,
} from '@authrim/ar-lib-core';
import { resolveAsyncTenantId } from './tenant';
import { getAuthenticatedAsyncUser } from './authenticated-session';
import {
  CONSENT_WITHDRAWN_DESCRIPTION,
  readApprovalConsentWithdrawal,
  requestPredatesConsentWithdrawal,
} from './consent-withdrawal';
import {
  USER_CODE_GUARD_UNAVAILABLE,
  checkUserCodeRateLimit,
  lookUpAndSettle,
  userCodeBlockedResponse,
} from './user-code-guard';

/**
 * POST /api/devices/verify
 * Headless JSON API for device verification
 *
 * Request:
 *   POST /api/devices/verify
 *   Content-Type: application/json
 *
 *   {
 *     "user_code": "WDJB-MJHT",
 *     "approve": true,      // Optional: true to approve, false to deny (default: true)
 *     "user_id": "user_123",  // Optional: Will be set by session in production
 *     "sub": "user@example.com" // Optional: Will be set by session in production
 *   }
 *
 * Response:
 *   Success (200):
 *   {
 *     "success": true,
 *     "message": "Device authorized successfully"
 *   }
 *
 *   Error (400/404):
 *   {
 *     "success": false,
 *     "error": "invalid_code",
 *     "error_description": "Invalid or expired user code"
 *   }
 */
export async function deviceVerifyApiHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('DEVICE');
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
  // The reservation held from the rate limit check until the lookup settles it (see
  // user-code-guard.ts); released on every other way out, so no slot is left in flight.
  let held: { release(): Promise<unknown> } | undefined;
  try {
    const mockAuthEnabled = await isMockAuthEnabled(c.env);

    // Parse JSON request body
    const body = await c.req.json();
    let userCode = body.user_code as string;
    const approve = body.approve !== undefined ? body.approve : true;
    const userId = body.user_id as string | undefined;
    const sub = body.sub as string | undefined;

    // Validate user_code is present
    if (typeof userCode !== 'string' || !userCode) {
      return c.json(
        {
          success: false,
          error: 'invalid_request',
          error_description: 'user_code is required',
        },
        400
      );
    }

    // Canonical form (upper case, separators removed) and a format check only: the alphabet and
    // length are not checked, because the tenant's settings may have changed since the code was
    // issued. The store decides whether the code exists; the per-IP limiter counts the misses.
    userCode = normalizeUserCode(userCode);

    if (!validateUserCodeFormat(userCode)) {
      return c.json(
        {
          success: false,
          error: 'invalid_code',
          error_description:
            'Invalid user code format. Enter the code as shown on the device (4 to 16 letters and digits).',
        },
        400
      );
    }

    // Per-IP user code rate limiting, fails closed (see user-code-guard.ts). Only now is a guess
    // taken from the budget: the body is already read, so nothing slow that the client controls
    // happens between the reservation and its settling, and what the lookup finds is disclosed
    // only for a reservation that is still live.
    const rateLimit = await checkUserCodeRateLimit(c, tenantId, { mockAuthEnabled });
    if (rateLimit.status === 'unavailable') {
      return c.json(USER_CODE_GUARD_UNAVAILABLE, 503);
    }
    if (rateLimit.status === 'blocked') {
      return userCodeBlockedResponse(c, rateLimit.retryAfter);
    }
    held = rateLimit;

    // Get device code metadata from DeviceCodeStore. A store that cannot answer is not "no such
    // code": it neither reports invalid_code nor counts a failure.
    const lookup = await lookUpAndSettle(c, tenantId, userCode, rateLimit);
    if (lookup.status === 'unavailable') {
      return c.json(USER_CODE_GUARD_UNAVAILABLE, 503);
    }
    if (lookup.status === 'absent') {
      return c.json(
        {
          success: false,
          error: 'invalid_code',
          error_description: 'Invalid or expired user code',
        },
        404
      );
    }
    const { metadata } = lookup;
    const deviceCodeStore = c.env.DEVICE_CODE_STORE.get(
      c.env.DEVICE_CODE_STORE.idFromName(buildDOInstanceName('device', tenantId))
    );

    // Check if code is still pending
    if (metadata.status !== 'pending') {
      return c.json(
        {
          success: false,
          error: 'invalid_code',
          error_description: `This code has already been ${metadata.status}`,
        },
        400
      );
    }

    const authenticatedUser = await getAuthenticatedAsyncUser(c, tenantId);
    if (authenticatedUser instanceof Response) return authenticatedUser;
    if (!authenticatedUser && !mockAuthEnabled) {
      return c.json(
        {
          success: false,
          error: 'authentication_required',
          error_description: 'A valid browser session is required to decide a device code.',
        },
        401
      );
    }

    // Handle approval or denial
    if (approve) {
      if (
        (await getClientCached(c, c.env, metadata.client_id, { includeDisabled: true }))
          ?.enabled === false
      )
        return c.json({ error: 'invalid_client' }, 400);

      if ((userId || sub) && !mockAuthEnabled) {
        log.warn('Ignoring caller-supplied device approval subject', {
          action: 'approval_subject_ignored',
        });
      }

      if (!authenticatedUser) {
        log.warn('Mock authentication is enabled. This should NEVER be used in production!');
      }

      const finalUserId = authenticatedUser?.userId || userId || 'user_' + Date.now();
      const finalSub = authenticatedUser?.sub || sub || finalUserId;

      // A code requested before the user withdrew the client's consent cannot be approved: the
      // device has to start again. The approval records the consent generation it is given under,
      // so a withdrawal completing afterwards refuses it at the token endpoint.
      let consentWithdrawal;
      try {
        consentWithdrawal = await readApprovalConsentWithdrawal(c, {
          tenantId,
          userId: finalSub,
          clientId: metadata.client_id,
        });
      } catch (error) {
        log.error('Failed to read consent withdrawals for a device approval', {}, error as Error);
        return c.json(
          {
            success: false,
            error: 'temporarily_unavailable',
            error_description: 'Consent state is unavailable. Try again.',
          },
          503
        );
      }
      if (requestPredatesConsentWithdrawal(metadata.created_at, consentWithdrawal)) {
        return c.json(
          {
            success: false,
            error: 'consent_withdrawn',
            error_description: CONSENT_WITHDRAWN_DESCRIPTION,
          },
          400
        );
      }

      const approveResponse = await deviceCodeStore.fetch(
        new Request('https://internal/approve', {
          method: 'POST',
          headers: internalHeaders,
          body: JSON.stringify({
            user_code: userCode,
            user_id: finalUserId,
            sub: finalSub,
            consent_generation: consentWithdrawal.generation,
          }),
        })
      );

      if (!approveResponse.ok) {
        const error = await approveResponse.json<{ error_description?: string }>();
        return c.json(
          {
            success: false,
            error: 'server_error',
            error_description: error.error_description || 'Failed to approve device',
          },
          500
        );
      }

      // The failure budget is NOT cleared by a successful approval: an IP that guesses codes could
      // otherwise issue a code of its own, approve it, and start over (4 guesses, one approval,
      // 4 guesses, ...). Failures age out of the limiter's window by themselves (see
      // UserCodeRateLimiter.ts).

      return c.json(
        {
          success: true,
          message: 'Device authorized successfully',
        },
        200
      );
    } else {
      // User denied the authorization
      const denyResponse = await deviceCodeStore.fetch(
        new Request('https://internal/deny', {
          method: 'POST',
          headers: internalHeaders,
          body: JSON.stringify({ user_code: userCode }),
        })
      );

      if (!denyResponse.ok) {
        const error = await denyResponse.json<{ error_description?: string }>();
        return c.json(
          {
            success: false,
            error: 'server_error',
            error_description: error.error_description || 'Failed to deny device',
          },
          500
        );
      }

      return c.json(
        {
          success: true,
          message: 'Device authorization denied',
        },
        200
      );
    }
  } catch (error) {
    log.error('Device verification API error', {}, error as Error);
    // SECURITY: Do not expose internal error details in response
    return c.json(
      {
        success: false,
        error: 'server_error',
        error_description: 'Internal server error',
      },
      500
    );
  } finally {
    await held?.release();
  }
}
