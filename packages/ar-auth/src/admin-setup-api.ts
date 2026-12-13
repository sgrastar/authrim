/**
 * Admin UI Setup API
 *
 * Provides endpoints for Admin UI passkey registration during initial setup.
 * These endpoints are called by Admin UI after the initial setup on Router.
 *
 * Flow:
 * 1. Initial setup on Router creates admin user + setup token
 * 2. User is redirected to Admin UI /setup/complete?token=xxx
 * 3. Admin UI calls these APIs to verify token and register passkey
 * 4. Passkey is registered with Admin UI's RP ID (domain)
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { Env } from '@authrim/ar-lib-core';
import {
  requireAdminWebAuthnChallengeStore,
  resolveAdminWebAuthnChallengeStore,
  generateId,
  createLogger,
  AdminUserRepository,
  AdminPasskeyRepository,
  AdminSessionRepository,
  getDefaultTenantId,
  getAdminCookieSameSite,
  requireDedicatedAdminDatabaseAdapter,
  scheduleAdminAuthenticationAudit,
  timingSafeEqual,
  ADMIN_UI_BFF_MODE_HEADER,
  ADMIN_UI_FORWARDED_ORIGIN_HEADER,
  adminWebAuthnOriginMatchesRpId,
  getAdminWebAuthnRpIdForOrigin,
  normalizeWebAuthnOrigin,
  resolveAdminWebAuthnBrowserOrigin as resolveAdminWebAuthnBrowserOriginFromHeaders,
} from '@authrim/ar-lib-core';

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server';
import { resolveSessionTtl } from './session-ttl';

const logger = createLogger().module('ADMIN_SETUP_API');
const RP_NAME = 'Authrim Admin';

// Helper type for credential ID conversion
type CredentialIDLike = string | ArrayBuffer | ArrayBufferView;

export function resolveAdminWebAuthnBrowserOrigin(c: Context<{ Bindings: Env }>): string | null {
  return resolveAdminWebAuthnBrowserOriginFromHeaders({
    env: c.env,
    originHeader: c.req.header('origin'),
    bffModeHeader: c.req.header(ADMIN_UI_BFF_MODE_HEADER),
    forwardedOriginHeader: c.req.header(ADMIN_UI_FORWARDED_ORIGIN_HEADER),
  });
}

/**
 * Convert various credential ID formats to base64url string
 */
function toBase64URLString(input: CredentialIDLike): string {
  if (typeof input === 'string') {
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
  const base64 = btoa(binary);
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Create Hono app for admin setup API routes
export const adminSetupApiApp = new Hono<{ Bindings: Env }>();

/**
 * Verify setup token and return admin user info
 * POST /api/admin/setup-token/verify
 *
 * Request:
 * { token: string }
 *
 * Response:
 * { valid: true, user: { id, email, name } }
 */
adminSetupApiApp.post('/api/admin/setup-token/verify', async (c) => {
  try {
    const body = await c.req.json<{ token: string }>();
    const { token } = body;

    if (!token) {
      return c.json({ error: 'invalid_request', error_description: 'token is required' }, 400);
    }

    if (!c.env.DB_ADMIN) {
      return c.json(
        { error: 'server_error', error_description: 'Admin database not configured' },
        500
      );
    }
    const adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-setup-api');

    // Find the setup token
    const tokenResult = await adminAdapter.queryOne<{
      id: string;
      admin_user_id: string;
      status: string;
      expires_at: number;
    }>('SELECT id, admin_user_id, status, expires_at FROM admin_setup_tokens WHERE id = ?', [
      token,
    ]);

    if (!tokenResult) {
      return c.json({ error: 'invalid_token', error_description: 'Setup token not found' }, 401);
    }

    // Check token status
    if (tokenResult.status !== 'pending') {
      return c.json(
        { error: 'token_used', error_description: 'Setup token has already been used' },
        401
      );
    }

    // Check expiration
    if (tokenResult.expires_at < Date.now()) {
      return c.json({ error: 'token_expired', error_description: 'Setup token has expired' }, 401);
    }

    // Get admin user info
    const adminUserRepo = new AdminUserRepository(adminAdapter);
    const adminUser = await adminUserRepo.findById(tokenResult.admin_user_id);

    if (!adminUser) {
      return c.json({ error: 'user_not_found', error_description: 'Admin user not found' }, 404);
    }

    return c.json({
      valid: true,
      user: {
        id: adminUser.id,
        email: adminUser.email,
        name: adminUser.name || null,
      },
    });
  } catch (error) {
    logger.error('Setup token verification failed', { action: 'verify_token' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Verification failed' }, 500);
  }
});

/**
 * Get passkey registration options for Admin UI
 * POST /api/admin/setup-token/passkey/options
 *
 * Request:
 * { token: string, rp_id: string }
 *
 * Response:
 * { options: PublicKeyCredentialCreationOptionsJSON, challenge_id: string }
 */
adminSetupApiApp.post('/api/admin/setup-token/passkey/options', async (c) => {
  try {
    const body = await c.req.json<{ token: string; rp_id: string }>();
    const { token, rp_id } = body;

    if (!token || !rp_id) {
      return c.json(
        { error: 'invalid_request', error_description: 'token and rp_id are required' },
        400
      );
    }

    if (!c.env.DB_ADMIN) {
      return c.json(
        { error: 'server_error', error_description: 'Admin database not configured' },
        500
      );
    }
    if (!resolveAdminWebAuthnChallengeStore(c.env)) {
      return c.json(
        { error: 'server_error', error_description: 'Challenge storage not configured' },
        500
      );
    }

    const browserOrigin = resolveAdminWebAuthnBrowserOrigin(c);
    if (!browserOrigin || !adminWebAuthnOriginMatchesRpId(browserOrigin, rp_id)) {
      return c.json(
        { error: 'invalid_request', error_description: 'Admin WebAuthn origin is not allowed' },
        400
      );
    }
    const rpID = getAdminWebAuthnRpIdForOrigin(browserOrigin)!;

    const adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-setup-api');

    // Verify token (same as above)
    const tokenResult = await adminAdapter.queryOne<{
      id: string;
      admin_user_id: string;
      status: string;
      expires_at: number;
    }>('SELECT id, admin_user_id, status, expires_at FROM admin_setup_tokens WHERE id = ?', [
      token,
    ]);

    if (!tokenResult || tokenResult.status !== 'pending' || tokenResult.expires_at < Date.now()) {
      return c.json({ error: 'invalid_token', error_description: 'Invalid or expired token' }, 401);
    }

    // Get admin user
    const adminUserRepo = new AdminUserRepository(adminAdapter);
    const adminUser = await adminUserRepo.findById(tokenResult.admin_user_id);

    if (!adminUser) {
      return c.json({ error: 'user_not_found', error_description: 'Admin user not found' }, 404);
    }

    // Generate passkey registration options with Admin UI's RP ID
    const encoder = new TextEncoder();
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID,
      userName: adminUser.email,
      userDisplayName: adminUser.name || adminUser.email,
      // @ts-ignore - TextEncoder.encode() returns compatible Uint8Array
      userID: encoder.encode(adminUser.id),
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
        // Allow both platform and cross-platform authenticators
      },
      timeout: 60000,
    });

    // Store challenge for verification
    const challengeId = generateId();
    await requireAdminWebAuthnChallengeStore(c.env).put(
      'admin_setup',
      challengeId,
      JSON.stringify({
        challenge: options.challenge,
        rpID,
        origin: browserOrigin,
        userId: adminUser.id,
        token,
      }),
      300 // seconds (5 minutes)
    );

    return c.json({
      options,
      challenge_id: challengeId,
    });
  } catch (error) {
    logger.error(
      'Passkey options generation failed',
      { action: 'passkey_options' },
      error as Error
    );
    return c.json({ error: 'server_error', error_description: 'Failed to generate options' }, 500);
  }
});

/**
 * Complete passkey registration for Admin UI
 * POST /api/admin/setup-token/passkey/complete
 *
 * Request:
 * {
 *   token: string,
 *   challenge_id: string,
 *   passkey_response: RegistrationResponseJSON,
 *   origin: string
 * }
 *
 * Response:
 * { success: true, user: { id, email, name } }
 */
adminSetupApiApp.post('/api/admin/setup-token/passkey/complete', async (c) => {
  try {
    const body = await c.req.json<{
      token: string;
      challenge_id: string;
      passkey_response: RegistrationResponseJSON;
      origin: string;
    }>();

    const { token, challenge_id, passkey_response, origin } = body;

    if (!token || !challenge_id || !passkey_response || !origin) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'token, challenge_id, passkey_response, and origin are required',
        },
        400
      );
    }

    if (!c.env.DB_ADMIN || !resolveAdminWebAuthnChallengeStore(c.env)) {
      return c.json(
        { error: 'server_error', error_description: 'Configuration not available' },
        500
      );
    }

    // Get stored challenge
    const challengeData = await requireAdminWebAuthnChallengeStore(c.env).get(
      'admin_setup',
      challenge_id
    );
    if (!challengeData) {
      return c.json(
        { error: 'invalid_request', error_description: 'Challenge expired or not found' },
        400
      );
    }

    const {
      challenge,
      rpID,
      origin: storedOrigin,
      userId,
      token: storedToken,
    } = JSON.parse(challengeData) as {
      challenge: string;
      rpID: string;
      origin?: string;
      userId: string;
      token: string;
    };

    // Verify token matches
    if (!timingSafeEqual(storedToken, token)) {
      return c.json({ error: 'invalid_token', error_description: 'Token mismatch' }, 401);
    }
    const normalizedOrigin = normalizeWebAuthnOrigin(origin);
    if (!storedOrigin || !normalizedOrigin || normalizedOrigin !== storedOrigin) {
      return c.json({ error: 'invalid_request', error_description: 'Origin mismatch' }, 400);
    }

    const adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-setup-api');

    // Verify token is still valid
    const tokenResult = await adminAdapter.queryOne<{
      id: string;
      admin_user_id: string;
      status: string;
      expires_at: number;
    }>('SELECT id, admin_user_id, status, expires_at FROM admin_setup_tokens WHERE id = ?', [
      token,
    ]);

    if (!tokenResult || tokenResult.status !== 'pending' || tokenResult.expires_at < Date.now()) {
      return c.json({ error: 'invalid_token', error_description: 'Invalid or expired token' }, 401);
    }

    // Verify passkey registration
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: passkey_response,
        expectedChallenge: challenge,
        expectedOrigin: storedOrigin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch (error) {
      logger.error('Passkey verification failed', { action: 'verify_passkey' }, error as Error);
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_setup', challenge_id);
      return c.json(
        { error: 'verification_failed', error_description: 'Passkey verification failed' },
        400
      );
    }

    if (!verification.verified || !verification.registrationInfo) {
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_setup', challenge_id);
      return c.json(
        { error: 'verification_failed', error_description: 'Passkey was not verified' },
        400
      );
    }

    // Extract credential data (handle both old and new SimpleWebAuthn API)
    const registrationInfoAny = verification.registrationInfo as any;
    const credentialID = registrationInfoAny.credentialID || registrationInfoAny.credential?.id;
    const credentialPublicKey =
      registrationInfoAny.credentialPublicKey || registrationInfoAny.credential?.publicKey;
    const counter = registrationInfoAny.counter || registrationInfoAny.credential?.counter || 0;

    if (!credentialID || !credentialPublicKey) {
      return c.json({ error: 'server_error', error_description: 'Missing credential data' }, 500);
    }

    // Convert to storage format
    const credentialIdB64 = toBase64URLString(credentialID as CredentialIDLike);
    const publicKeyB64 = Buffer.from(credentialPublicKey).toString('base64');

    // Filter transports
    const validTransports = ['usb', 'nfc', 'ble', 'internal', 'hybrid'] as const;
    type AuthenticatorTransport = (typeof validTransports)[number];
    const rawTransports = passkey_response.response.transports || [];
    const transports: AuthenticatorTransport[] = rawTransports.filter(
      (t): t is AuthenticatorTransport => validTransports.includes(t as AuthenticatorTransport)
    );

    // Store the passkey, consume the token and complete the admin in one atomic batch, the token
    // claim keyed on this request's own credential row: of two concurrent completions for one
    // token only one enrols a credential, and a refused one leaves the token pending.
    const now = Date.now();
    const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || null;
    const adminPasskeyRepo = new AdminPasskeyRepository(adminAdapter);
    const created = await adminPasskeyRepo.createFirstPasskeyConsumingSetupToken(
      {
        admin_user_id: userId,
        credential_id: credentialIdB64,
        public_key: publicKeyB64,
        counter,
        transports,
        aaguid: verification.registrationInfo.aaguid || undefined,
        device_name: 'Admin UI Setup Passkey',
      },
      { id: token, usedAt: now, usedIp: clientIp }
    );

    // Clean up challenge
    await requireAdminWebAuthnChallengeStore(c.env).delete('admin_setup', challenge_id);

    if (!created) {
      return c.json({ error: 'invalid_token', error_description: 'Invalid or expired token' }, 401);
    }

    // Get updated user info
    const adminUserRepo = new AdminUserRepository(adminAdapter);
    const adminUser = await adminUserRepo.findById(userId);

    logger.info('Admin UI passkey registration completed', {
      action: 'passkey_registered',
      userId: userId.substring(0, 8) + '...',
    });

    return c.json({
      success: true,
      user: {
        id: adminUser!.id,
        email: adminUser!.email,
        name: adminUser!.name || null,
      },
    });
  } catch (error) {
    logger.error('Passkey registration failed', { action: 'passkey_complete' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Registration failed' }, 500);
  }
});

/**
 * Generate a new setup token (for CLI recovery)
 * POST /api/admin/setup-token/generate
 *
 * This endpoint requires admin authentication or a special recovery key.
 * Used when the initial setup token expires before passkey registration.
 *
 * Request:
 * { admin_user_id: string, recovery_key?: string }
 *
 * Response:
 * { token: string, expires_at: number }
 */
adminSetupApiApp.post('/api/admin/setup-token/generate', async (c) => {
  try {
    const body = await c.req.json<{ admin_user_id: string; recovery_key?: string }>();
    const { admin_user_id, recovery_key } = body;

    if (!admin_user_id) {
      return c.json(
        { error: 'invalid_request', error_description: 'admin_user_id is required' },
        400
      );
    }

    if (!c.env.DB_ADMIN) {
      return c.json(
        { error: 'server_error', error_description: 'Admin database not configured' },
        500
      );
    }

    // Verify recovery key (stored in KV during initial setup). Fail closed when unavailable.
    if (!c.env.AUTHRIM_CONFIG) {
      return c.json({ error: 'unauthorized', error_description: 'Recovery key required' }, 401);
    }

    const storedRecoveryKey = await c.env.AUTHRIM_CONFIG.get('setup:recovery_key');
    if (!storedRecoveryKey || !recovery_key || !timingSafeEqual(recovery_key, storedRecoveryKey)) {
      return c.json({ error: 'unauthorized', error_description: 'Invalid recovery key' }, 401);
    }

    const adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-setup-api');

    // Verify admin user exists and hasn't completed passkey setup
    const adminUserRepo = new AdminUserRepository(adminAdapter);
    const adminUser = await adminUserRepo.findById(admin_user_id);

    if (!adminUser) {
      return c.json({ error: 'user_not_found', error_description: 'Admin user not found' }, 404);
    }

    // Check if passkey is already registered
    const adminPasskeyRepo = new AdminPasskeyRepository(adminAdapter);
    const existingPasskeys = await adminPasskeyRepo.getPasskeysByUser(admin_user_id);
    if (existingPasskeys.length > 0) {
      return c.json(
        { error: 'already_setup', error_description: 'Passkey already registered for this user' },
        409
      );
    }

    // Invalidate any existing pending tokens for this user
    await adminAdapter.execute(
      "UPDATE admin_setup_tokens SET status = 'revoked' WHERE admin_user_id = ? AND status = 'pending'",
      [admin_user_id]
    );

    // Generate new token
    const tokenId = generateId();
    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000; // 24 hours

    await adminAdapter.execute(
      `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
       VALUES (?, ?, ?, 'pending', ?, ?, 'cli')`,
      [tokenId, getDefaultTenantId(c.env), admin_user_id, expiresAt, now]
    );

    logger.info('Setup token generated via CLI', {
      action: 'token_generated',
      userId: admin_user_id.substring(0, 8) + '...',
    });

    return c.json({
      token: tokenId,
      expires_at: expiresAt,
      admin_user: {
        id: adminUser.id,
        email: adminUser.email,
      },
    });
  } catch (error) {
    logger.error('Token generation failed', { action: 'generate_token' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Token generation failed' }, 500);
  }
});

// =============================================================================
// Admin Passkey Login Endpoints
// =============================================================================
// These endpoints handle admin authentication using passkeys stored in admin_credentials.
// Separate from end-user passkey login which uses the passkeys table.
// =============================================================================

/**
 * Get admin passkey login options
 * POST /api/admin/auth/passkey/options
 *
 * Request: {} (empty body, discoverable credentials)
 *
 * Response:
 * { options: PublicKeyCredentialRequestOptionsJSON, challenge_id: string }
 */
adminSetupApiApp.post('/api/admin/auth/passkey/options', async (c) => {
  try {
    const browserOrigin = resolveAdminWebAuthnBrowserOrigin(c);
    if (!browserOrigin) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Admin WebAuthn Origin header is missing or not allowed',
        },
        400
      );
    }

    const originUrl = new URL(browserOrigin);
    const rpID = originUrl.hostname;

    // Generate authentication options (discoverable credentials - no allowCredentials)
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      allowCredentials: [], // Empty for discoverable credentials
    });

    // Add hints for authenticator selection
    options.hints = ['hybrid', 'client-device', 'security-key'];

    // Store challenge for verification
    const challengeId = generateId();
    const challengeStore = resolveAdminWebAuthnChallengeStore(c.env);
    if (challengeStore) {
      await challengeStore.put(
        'admin_auth',
        challengeId,
        JSON.stringify({
          challenge: options.challenge,
          rpID,
          origin: browserOrigin,
        }),
        300 // seconds (5 minutes)
      );
    }

    return c.json({
      options,
      challengeId,
    });
  } catch (error) {
    logger.error('Admin login options failed', { action: 'admin_login_options' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to generate options' }, 500);
  }
});

/**
 * Verify admin passkey login
 * POST /api/admin/auth/passkey/verify
 *
 * Request:
 * { challengeId: string, credential: AuthenticationResponseJSON }
 *
 * Response:
 * { verified: true, userId: string, user: { id, email, name } }
 */
adminSetupApiApp.post('/api/admin/auth/passkey/verify', async (c) => {
  try {
    const body = await c.req.json<{
      challengeId: string;
      credential: AuthenticationResponseJSON;
    }>();

    const { challengeId, credential } = body;

    if (!challengeId || !credential) {
      return c.json(
        { error: 'invalid_request', error_description: 'challengeId and credential required' },
        400
      );
    }

    if (!c.env.DB_ADMIN || !resolveAdminWebAuthnChallengeStore(c.env)) {
      return c.json(
        { error: 'server_error', error_description: 'Configuration not available' },
        500
      );
    }

    // Get stored challenge
    const challengeData = await requireAdminWebAuthnChallengeStore(c.env).get(
      'admin_auth',
      challengeId
    );
    if (!challengeData) {
      return c.json({ error: 'invalid_request', error_description: 'Challenge expired' }, 400);
    }

    const { challenge, rpID, origin } = JSON.parse(challengeData) as {
      challenge: string;
      rpID: string;
      origin: string;
    };

    // Find passkey by credential ID
    const credentialIdB64 = toBase64URLString(credential.id);
    const adminAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-setup-api');
    const adminPasskeyRepo = new AdminPasskeyRepository(adminAdapter);

    const passkey = await adminPasskeyRepo.findByCredentialId(credentialIdB64);

    if (!passkey) {
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_auth', challengeId);
      return c.json({ error: 'auth_failed', error_description: 'Passkey not found' }, 401);
    }

    // Get admin user
    const adminUserRepo = new AdminUserRepository(adminAdapter);
    const adminUser = await adminUserRepo.findById(passkey.admin_user_id);

    if (!adminUser) {
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_auth', challengeId);
      return c.json({ error: 'auth_failed', error_description: 'Admin user not found' }, 401);
    }

    // The shared Admin host does not identify the account's tenant. Keep the same home
    // tenant as invitation enrollment so the session can resolve this user and their roles.
    const tenantId = adminUser.tenant_id;

    // Convert stored public key
    const publicKey = Uint8Array.from(Buffer.from(passkey.public_key, 'base64'));

    // Verify authentication response
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: credential,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: passkey.credential_id,
          publicKey: publicKey,
          counter: passkey.counter,
        },
        // Explicit (the library default): mfa_verified below rests on the user-verified flag.
        requireUserVerification: true,
      });
    } catch (error) {
      logger.error('Admin passkey verification failed', { action: 'admin_verify' }, error as Error);
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_auth', challengeId);
      scheduleAdminAuthenticationAudit(c, {
        tenantId,
        action: 'admin.login_failed',
        method: 'passkey',
        adminUserId: adminUser.id,
        reason: 'passkey_verification_failed',
      });
      return c.json(
        { error: 'auth_failed', error_description: 'Passkey verification failed' },
        401
      );
    }

    if (!verification.verified) {
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_auth', challengeId);
      scheduleAdminAuthenticationAudit(c, {
        tenantId,
        action: 'admin.login_failed',
        method: 'passkey',
        adminUserId: adminUser.id,
        reason: 'passkey_not_verified',
      });
      return c.json({ error: 'auth_failed', error_description: 'Passkey not verified' }, 401);
    }

    // Update passkey counter
    await adminPasskeyRepo.updateCounter(passkey.id, verification.authenticationInfo.newCounter);

    // Create session in D1 admin_sessions table only
    // Admin sessions use D1 (not SessionStore DO) for simpler management
    const sessionId = generateId();
    const now = Date.now();
    const sessionTtl = await resolveSessionTtl(c.env, tenantId, 'admin_passkey');
    const expiresAt = now + sessionTtl.milliseconds;
    const adminSessionRepo = new AdminSessionRepository(adminAdapter, tenantId);

    try {
      await adminSessionRepo.createSession({
        id: sessionId,
        tenant_id: tenantId,
        admin_user_id: adminUser.id,
        ip_address:
          c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || undefined,
        user_agent: c.req.header('user-agent') || undefined,
        expires_at: expiresAt,
        // A verified passkey assertion includes required user verification and
        // is the fresh MFA event used by high-risk Admin operations.
        mfa_verified: true,
        passkey_credential_id: passkey.credential_id,
      });
    } catch (error) {
      logger.error('Failed to create admin session', { action: 'session_create' }, error as Error);
      await requireAdminWebAuthnChallengeStore(c.env).delete('admin_auth', challengeId);
      return c.json({ error: 'server_error', error_description: 'Failed to create session' }, 500);
    }

    // Clean up challenge
    await requireAdminWebAuthnChallengeStore(c.env).delete('admin_auth', challengeId);

    // Set session cookie using Hono's setCookie helper
    // Cookie name must match admin-auth middleware expectation: authrim_admin_session
    setCookie(c, 'authrim_admin_session', sessionId, {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: getAdminCookieSameSite(c.env),
      maxAge: sessionTtl.seconds,
    });

    scheduleAdminAuthenticationAudit(c, {
      tenantId,
      action: 'admin.login',
      method: 'passkey',
      adminUserId: adminUser.id,
      sessionId,
    });

    logger.info('Admin login successful', {
      action: 'admin_login_success',
      userId: adminUser.id.substring(0, 8) + '...',
    });

    return c.json({
      verified: true,
      userId: adminUser.id,
      user: {
        id: adminUser.id,
        email: adminUser.email,
        name: adminUser.name || null,
        email_verified: adminUser.email_verified,
      },
    });
  } catch (error) {
    logger.error('Admin login verify failed', { action: 'admin_login_verify' }, error as Error);
    return c.json({ error: 'server_error', error_description: 'Login verification failed' }, 500);
  }
});
