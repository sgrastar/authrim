/**
 * The access token of an administrator credential grant.
 *
 * A wallet (attestation-authenticated client) redeems a code that /authorize issued after an
 * ADMINISTRATOR signed in (`subjectType: 'admin_user'`, `userId` = `admin_users.id`). That grant is
 * not an OIDC login: there is no end-user account behind it, so none of the end-user steps of the
 * authorization code grant (account route, authentication state, consent withdrawal, assurance,
 * RBAC and PII claims, ID token, refresh token) apply. What is left is a short-lived, DPoP-bound
 * access token whose `sub` is the administrator, which ar-vc turns into a credential after its own
 * eligibility check.
 */

import type { Context } from 'hono';
import {
  createAccessToken,
  generateRegionAwareJti,
  revokeToken,
  type Env,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';

/** The one scope this grant carries (the wallet-only scope; nothing else may ride along). */
export const ADMIN_CREDENTIAL_GRANT_SCOPE = 'authrim_admin_credential';

export interface AdminCredentialGrantInput {
  tenantId: string;
  clientId: string;
  /** The access token audience: the credential issuer (the wallet's resource). */
  audience: string | string[];
  code: {
    /** `admin_users.id`, as the authorization endpoint recorded it. */
    userId: string;
    scope: string;
    dpopJkt: string | undefined;
  };
  privateKey: CryptoKey;
  keyId: string;
  expiresIn: number;
  tokenType: 'Bearer' | 'DPoP';
  /** Records the token against its code, so a replay of the code revokes it (RFC 6749 4.1.2). */
  registerIssuedToken: (jti: string) => Promise<boolean>;
}

export type AdminCredentialGrantResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: 'invalid_grant' | 'server_error'; description: string; status: 400 | 500 };

/** True when the code's scope is exactly the administrator credential scope. */
export function isAdminCredentialGrantScope(scope: string | undefined): boolean {
  const scopes = (scope ?? '').split(' ').filter(Boolean);
  return scopes.length === 1 && scopes[0] === ADMIN_CREDENTIAL_GRANT_SCOPE;
}

export async function issueAdminCredentialGrantToken(
  c: Context<{ Bindings: Env }>,
  input: AdminCredentialGrantInput
): Promise<AdminCredentialGrantResult> {
  const refuse = (): AdminCredentialGrantResult => ({
    ok: false,
    error: 'invalid_grant',
    description: 'Authorization code is not valid for this client',
    status: 400,
  });
  // The credential grant is sender-constrained to the wallet's key and for this scope alone.
  if (
    !input.code.userId ||
    !input.code.dpopJkt ||
    input.tokenType !== 'DPoP' ||
    !isAdminCredentialGrantScope(input.code.scope)
  ) {
    return refuse();
  }

  let token: string;
  let jti: string;
  try {
    const { jti: regionAwareJti } = await generateRegionAwareJti(c.env, input.tenantId);
    const claims = {
      iss: getRequestIssuer(c),
      sub: input.code.userId,
      aud: input.audience,
      scope: input.code.scope,
      client_id: input.clientId,
      token_use: 'access',
      // Reserved: set here for a wallet that authenticated with its attestation, and for nobody else.
      attestation_authenticated: true,
      cnf: { jkt: input.code.dpopJkt },
    };
    const created = await createAccessToken(
      claims,
      input.privateKey,
      input.keyId,
      input.expiresIn,
      regionAwareJti
    );
    token = created.token;
    jti = created.jti;
  } catch {
    return {
      ok: false,
      error: 'server_error',
      description: 'Failed to create access token',
      status: 500,
    };
  }

  let accepted: boolean;
  try {
    accepted = await input.registerIssuedToken(jti);
  } catch {
    accepted = false;
  }
  if (!accepted) {
    // A replay raced the issuance, or the record could not be written: the token must not live.
    await revokeToken(
      c.env,
      jti,
      input.expiresIn,
      'Authorization code replay raced token issuance',
      input.tenantId
    ).catch(() => undefined);
    return refuse();
  }

  return {
    ok: true,
    body: {
      access_token: token,
      token_type: input.tokenType,
      expires_in: input.expiresIn,
      scope: input.code.scope,
    },
  };
}
