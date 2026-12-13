/**
 * My PassKey Management API
 *
 * Endpoints for managing the current admin user's own PassKeys.
 * Each admin can only manage their own PassKeys (not other users').
 *
 * Endpoints:
 * - GET    /api/admin/me/passkeys           - List own PassKeys
 * - POST   /api/admin/me/passkeys/options   - Get registration options (WebAuthn challenge)
 * - POST   /api/admin/me/passkeys/complete  - Complete PassKey registration
 * - PATCH  /api/admin/me/passkeys/:id       - Update device name
 * - DELETE /api/admin/me/passkeys/:id       - Delete a PassKey
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, AdminAuthContext } from '@authrim/ar-lib-core';
import {
  AdminPasskeyNotFirstError,
  AdminPasskeyRepository,
  createErrorResponse,
  AR_ERROR_CODES,
  getTenantIdFromContext,
  adminAuthMiddleware,
  generateId,
  requireDedicatedAdminDatabaseAdapter,
  ADMIN_UI_BFF_MODE_HEADER,
  ADMIN_UI_FORWARDED_ORIGIN_HEADER,
  adminWebAuthnOriginMatchesRpId,
  requireAdminWebAuthnChallengeStore,
  resolveAdminWebAuthnChallengeStore,
  getAdminWebAuthnRpIdForOrigin,
  normalizeWebAuthnOrigin,
  resolveAdminWebAuthnBrowserOrigin,
} from '@authrim/ar-lib-core';
import { resolveAaguidAuthenticator } from '@authrim/ar-lib-core/webauthn/aaguid-metadata';
import { generateRegistrationOptions, verifyRegistrationResponse } from '@simplewebauthn/server';
import { writeAdminAuditLog, type AdminAuditRowInput } from '../../admin-shared';
import { runAuditedAdminMutation } from '../../admin-audited-mutation';
import { requireAdminStepUp } from '../../admin-step-up-gate';
import type { RegistrationResponseJSON, AuthenticatorTransport } from '@simplewebauthn/server';

// Context type with adminAuth variable
type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;

// Create router
export const myPasskeysRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

// Apply admin authentication to all routes (no special permissions required - only managing own passkeys)
myPasskeysRouter.use('*', adminAuthMiddleware({}));

const RP_NAME = 'Authrim Admin';

// Valid WebAuthn transports
const VALID_TRANSPORTS = ['usb', 'nfc', 'ble', 'internal', 'hybrid', 'smart-card'];

// Helper type for credential ID conversion
type CredentialIDLike = string | ArrayBuffer | ArrayBufferView;

/**
 * Convert various credential ID formats to base64url string
 */
function toBase64URLString(input: CredentialIDLike): string {
  if (typeof input === 'string') {
    // Check if it's already base64
    if (/^[A-Za-z0-9+/]+=*$/.test(input)) {
      return input.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    return input;
  }

  let bytes: Uint8Array;
  if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }

  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Helper to get DB_ADMIN adapter
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getAdminAdapter(c: Context<any, any, any>) {
  return requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management');
}

/**
 * The audit record of a passkey change, committed with the change by `runAuditedAdminMutation`.
 */
function passkeyAudit(
  action: string,
  resourceId: string,
  metadata?: Record<string, unknown>
): AdminAuditRowInput {
  return {
    action,
    resourceType: 'admin_passkey',
    resourceId,
    result: 'success',
    metadata,
  };
}

/**
 * Sanitize passkey for response (remove sensitive fields)
 */
function sanitizePasskey(passkey: {
  id: string;
  device_name: string | null;
  aaguid?: string | null;
  created_at: number;
  last_used_at: number | null;
}) {
  const provider = resolveAaguidAuthenticator(passkey.aaguid);
  return {
    id: passkey.id,
    device_name: passkey.device_name,
    aaguid: provider?.aaguid ?? passkey.aaguid ?? null,
    provider,
    created_at: passkey.created_at,
    last_used_at: passkey.last_used_at,
  };
}

/**
 * GET /api/admin/me/passkeys
 * List own PassKeys
 */
myPasskeysRouter.get('/', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  try {
    const adapter = getAdminAdapter(c);
    const passkeyRepo = new AdminPasskeyRepository(adapter);

    const passkeys = await passkeyRepo.getPasskeysByUser(authContext.userId);

    return c.json({
      passkeys: passkeys.map(sanitizePasskey),
      total: passkeys.length,
    });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * POST /api/admin/me/passkeys/options
 * Get registration options (WebAuthn challenge)
 */
myPasskeysRouter.post('/options', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  try {
    const body = await c.req.json<{
      rp_id: string;
      device_name?: string;
    }>();

    if (!body.rp_id) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }
    if (!resolveAdminWebAuthnChallengeStore(c.env)) {
      return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
    }

    const browserOrigin = resolveAdminWebAuthnBrowserOrigin({
      env: c.env,
      originHeader: c.req.header('origin'),
      bffModeHeader: c.req.header(ADMIN_UI_BFF_MODE_HEADER),
      forwardedOriginHeader: c.req.header(ADMIN_UI_FORWARDED_ORIGIN_HEADER),
    });
    if (!browserOrigin || !adminWebAuthnOriginMatchesRpId(browserOrigin, body.rp_id)) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }
    const rpID = getAdminWebAuthnRpIdForOrigin(browserOrigin)!;

    const adapter = getAdminAdapter(c);
    const passkeyRepo = new AdminPasskeyRepository(adapter);

    // Get existing passkeys to exclude from registration
    const existingPasskeys = await passkeyRepo.getPasskeysByUser(authContext.userId);
    const excludeCredentials = existingPasskeys.map((pk) => ({
      id: pk.credential_id,
      type: 'public-key' as const,
      transports: pk.transports as AuthenticatorTransport[] | undefined,
    }));

    // Adding a passkey needs a fresh passkey sign-in, unless the admin has none yet: the first
    // registration (invitation, setup) has no passkey to prove, and the session is all there is.
    if (existingPasskeys.length > 0) {
      const refused = await requireAdminStepUp(c, {
        operation: 'admin.passkey.add',
        targetTenantId: authContext.sessionTenantId ?? getTenantIdFromContext(c),
        targetIds: [authContext.userId],
      });
      if (refused) return refused;
    }

    // Generate passkey registration options
    const encoder = new TextEncoder();
    const userName = authContext.email || authContext.userId;
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      userName,
      userDisplayName: userName,
      // @ts-ignore - TextEncoder.encode() returns compatible Uint8Array
      userID: encoder.encode(authContext.userId),
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
      timeout: 60000,
      excludeCredentials,
    });

    // Store challenge for verification
    const challengeId = generateId();
    await requireAdminWebAuthnChallengeStore(c.env).put(
      'admin_passkey',
      challengeId,
      JSON.stringify({
        challenge: options.challenge,
        rpID,
        origin: browserOrigin,
        userId: authContext.userId,
        sessionId: authContext.sessionId ?? null,
        deviceName: body.device_name || null,
      }),
      300 // seconds (5 minutes)
    );

    return c.json({
      options,
      challenge_id: challengeId,
    });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * POST /api/admin/me/passkeys/complete
 * Complete PassKey registration
 */
myPasskeysRouter.post('/complete', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;

  try {
    const body = await c.req.json<{
      challenge_id: string;
      passkey_response: RegistrationResponseJSON;
      origin: string;
      device_name?: string;
    }>();

    if (!body.challenge_id || !body.passkey_response || !body.origin) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // Retrieve stored challenge
    const storedChallengeJson = await resolveAdminWebAuthnChallengeStore(c.env)?.get(
      'admin_passkey',
      body.challenge_id
    );

    if (!storedChallengeJson) {
      return c.json(
        { error: 'invalid_challenge', error_description: 'Challenge not found or expired' },
        400
      );
    }

    const storedChallenge = JSON.parse(storedChallengeJson) as {
      challenge: string;
      rpID: string;
      origin?: string;
      userId: string;
      sessionId?: string | null;
      deviceName: string | null;
    };

    // Verify user ID and session match: the challenge was issued to this session (whose step-up
    // was checked), not to another session of the same admin.
    if (
      storedChallenge.userId !== authContext.userId ||
      (storedChallenge.sessionId ?? null) !== (authContext.sessionId ?? null)
    ) {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
      return c.json({ error: 'invalid_challenge', error_description: 'User mismatch' }, 401);
    }
    const normalizedOrigin = normalizeWebAuthnOrigin(body.origin);
    if (
      !storedChallenge.origin ||
      !normalizedOrigin ||
      normalizedOrigin !== storedChallenge.origin
    ) {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // Verify passkey registration
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: body.passkey_response,
        expectedChallenge: storedChallenge.challenge,
        expectedOrigin: storedChallenge.origin,
        expectedRPID: storedChallenge.rpID,
        requireUserVerification: true,
      });
    } catch (error) {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
      return c.json(
        { error: 'verification_failed', error_description: 'Passkey verification failed' },
        400
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
      return c.json(
        { error: 'verification_failed', error_description: 'Passkey was not verified' },
        400
      );
    }

    // Extract credential data (handle both old and new SimpleWebAuthn API)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const registrationInfoAny = verification.registrationInfo as any;
    const credentialID = registrationInfoAny.credentialID || registrationInfoAny.credential?.id;
    const credentialPublicKey =
      registrationInfoAny.credentialPublicKey || registrationInfoAny.credential?.publicKey;
    const counter = registrationInfoAny.counter || registrationInfoAny.credential?.counter || 0;

    if (!credentialID || !credentialPublicKey) {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
      return c.json(
        { error: 'verification_failed', error_description: 'Invalid credential data' },
        400
      );
    }

    // Convert credential ID and public key to base64url
    const credentialIdB64 = toBase64URLString(credentialID);
    const publicKeyB64 = Buffer.from(credentialPublicKey).toString('base64');

    const adapter = getAdminAdapter(c);
    const passkeyRepo = new AdminPasskeyRepository(adapter);

    // Check if credential already exists
    const existingCredential = await passkeyRepo.credentialExists(credentialIdB64);
    if (existingCredential) {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
      return c.json(
        { error: 'credential_exists', error_description: 'This passkey is already registered' },
        409
      );
    }

    // Get transports from response
    const transports = (body.passkey_response.response.transports || []).filter((t: string) =>
      VALID_TRANSPORTS.includes(t)
    );

    // Use device name from completion request, fallback to options request, or generate default
    const deviceName = body.device_name || storedChallenge.deviceName || `Passkey ${Date.now()}`;

    // The step-up is checked again here, right before the passkey is saved: the options call
    // may be minutes old, and other challenges may have been issued while the admin had none.
    // The first passkey needs no step-up, so it is inserted only while there is still none.
    const passkeyInput = {
      admin_user_id: authContext.userId,
      credential_id: credentialIdB64,
      public_key: publicKeyB64,
      counter,
      transports,
      device_name: deviceName,
      attestation_type: verification.registrationInfo.attestationObject ? 'direct' : 'none',
      aaguid: registrationInfoAny.aaguid || null,
    };
    // Bound to the key being saved (if a tenant raises this to L2, a receipt for one
    // registration does not save another).
    const credentialDigest = await sha256Hex(`${credentialIdB64}\u0000${publicKeyB64}`);
    const requireAddStepUp = () =>
      requireAdminStepUp(c, {
        operation: 'admin.passkey.add',
        targetTenantId: authContext.sessionTenantId ?? getTenantIdFromContext(c),
        targetIds: [authContext.userId],
        params: {
          phase: 'complete',
          challenge_id: body.challenge_id,
          credential_sha256: credentialDigest,
        },
      });
    // The challenge is used up once the passkey is stored. Where the record is written after the
    // change, that stays between the two, as it always was; where they commit together, it
    // follows the commit.
    const cleanUpChallenge = async () => {
      await resolveAdminWebAuthnChallengeStore(c.env)?.delete('admin_passkey', body.challenge_id);
    };
    const savePasskey = async (options?: { onlyIfFirst?: boolean }) => {
      let cleaned = false;
      const created = await runAuditedAdminMutation(
        c,
        adapter,
        async (db) => {
          const row = await new AdminPasskeyRepository(db).createPasskey(passkeyInput, options);
          return {
            value: row,
            audit: passkeyAudit('passkey.created', row.id, {
              device_name: deviceName,
            }),
          };
        },
        {
          writeAfter: async (input) => {
            await cleanUpChallenge();
            cleaned = true;
            await writeAdminAuditLog(c, input);
          },
        }
      );
      if (!cleaned) await cleanUpChallenge();
      return created;
    };
    let passkey;
    if ((await passkeyRepo.getPasskeysByUser(authContext.userId)).length > 0) {
      const refused = await requireAddStepUp();
      if (refused) return refused;
      passkey = await savePasskey();
    } else {
      try {
        passkey = await savePasskey({ onlyIfFirst: true });
      } catch (error) {
        if (!(error instanceof AdminPasskeyNotFirstError)) throw error;
        // Another registration got in first: this one is an added passkey after all.
        const refused = await requireAddStepUp();
        if (refused) return refused;
        passkey = await savePasskey();
      }
    }

    return c.json(
      {
        success: true,
        passkey: sanitizePasskey(passkey),
      },
      201
    );
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * PATCH /api/admin/me/passkeys/:id
 * Update device name
 */
myPasskeysRouter.patch('/:id', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;
  const passkeyId = c.req.param('id');

  try {
    const body = await c.req.json<{
      device_name: string;
    }>();

    if (!body.device_name || typeof body.device_name !== 'string') {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST);
    }

    // Validate device name length
    if (body.device_name.length > 100) {
      return c.json(
        { error: 'invalid_request', error_description: 'Device name too long (max 100 chars)' },
        400
      );
    }

    const adapter = getAdminAdapter(c);
    const passkeyRepo = new AdminPasskeyRepository(adapter);

    // Get the passkey
    const passkey = await passkeyRepo.getPasskey(passkeyId);
    if (!passkey) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Verify ownership
    if (passkey.admin_user_id !== authContext.userId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    // Update device name
    await runAuditedAdminMutation(c, adapter, async (db) => {
      const changed = await new AdminPasskeyRepository(db).updateDeviceName(
        passkeyId,
        body.device_name
      );
      return {
        value: undefined,
        changed,
        audit: passkeyAudit('passkey.updated', passkeyId, {
          old_device_name: passkey.device_name,
          new_device_name: body.device_name,
        }),
      };
    });

    return c.json({
      success: true,
      passkey: sanitizePasskey({
        id: passkey.id,
        device_name: body.device_name,
        created_at: passkey.created_at,
        last_used_at: passkey.last_used_at,
      }),
    });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * DELETE /api/admin/me/passkeys/:id
 * Delete a PassKey
 */
myPasskeysRouter.delete('/:id', async (c) => {
  const authContext = c.get('adminAuth') as AdminAuthContext;
  const passkeyId = c.req.param('id');

  try {
    const adapter = getAdminAdapter(c);
    const passkeyRepo = new AdminPasskeyRepository(adapter);

    // Get the passkey
    const passkey = await passkeyRepo.getPasskey(passkeyId);
    if (!passkey) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Verify ownership
    if (passkey.admin_user_id !== authContext.userId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS);
    }

    // Delete only when another passkey remains. The repository performs this
    // as one conditional DELETE to avoid concurrent last-key deletion races.
    const deleted = await runAuditedAdminMutation(c, adapter, async (db) => {
      const removed = await new AdminPasskeyRepository(db).deletePasskeyIfUserHasAnother(
        passkeyId,
        authContext.userId
      );
      return {
        value: removed,
        audit: removed
          ? passkeyAudit('passkey.deleted', passkeyId, {
              device_name: passkey.device_name,
            })
          : null,
      };
    });
    if (!deleted) {
      return c.json(
        {
          error: 'last_passkey',
          error_description:
            'Cannot delete the last passkey. You need at least one passkey to sign in.',
        },
        400
      );
    }

    return c.json({
      success: true,
      message: 'Passkey deleted successfully',
    });
  } catch (error) {
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

export default myPasskeysRouter;
