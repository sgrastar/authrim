/**
 * The access token of a wallet credential grant.
 *
 * A wallet (attestation-authenticated client) redeems a code that /authorize issued for one of the
 * wallet grants (`wallet-grants.ts`): an ADMINISTRATOR's sign-in for the administrator credential
 * (`subjectType: 'admin_user'`, `userId` = `admin_users.id`), or, once end-user issuance is
 * available, an end user's for the identity credential. The grant is not an OIDC login: none of the
 * end-user steps of the authorization code grant (account route, authentication state, consent
 * withdrawal, assurance, RBAC and PII claims, ID token, refresh token) apply. What is left is a
 * short-lived, DPoP-bound access token which ar-vc turns into a credential after its own checks.
 * The token names the grant it belongs to (`authrim_grant_purpose`, `authrim_grant_subject_type`),
 * so the credential endpoint can tell the two apart.
 */

import type { Context } from 'hono';
import {
  ADMIN_CREDENTIAL_SCOPE,
  WALLET_GRANT_END_USER_CLAIM,
  WALLET_GRANT_PURPOSE_CLAIM,
  WALLET_GRANT_SUBJECT_TYPE_CLAIM,
  createAccessToken,
  endUserGrantClaimValue,
  generateRegionAwareJti,
  mintBoundOptions,
  parseEndUserGrantClaim,
  revokeToken,
  walletGrantForScope,
  type EndUserGrantClaim,
  type Env,
  type MintBoundDecision,
  type WalletGrantPurpose,
  type WalletGrantSubjectType,
} from '@authrim/ar-lib-core';
import { getRequestIssuer } from './issuer';

/** The one scope this grant carries (the wallet-only scope; nothing else may ride along). */
export const ADMIN_CREDENTIAL_GRANT_SCOPE = ADMIN_CREDENTIAL_SCOPE;

export interface WalletCredentialGrantInput {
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
  /** What the code is for and whose sign-in produced it; must be one of the enabled combinations. */
  purpose: WalletGrantPurpose;
  subjectType: WalletGrantSubjectType;
  /**
   * What the end user consented to, from the consumed code: carried by the identity purpose only
   * (the credential endpoint cannot read the code), never by the administrator credential.
   */
  endUserGrant?: EndUserGrantClaim;
  /**
   * The grant bound decision the token is minted with: `none_non_account` for an administrator,
   * the admitted code bound for an end user (A0).
   */
  mintBound: MintBoundDecision;
  /** The admission again, after the mint and before the token is registered or returned. */
  recheck?: () => Promise<'allow' | 'deny' | 'unavailable'>;
  /**
   * Records the token against its code, so a replay of the code revokes it (RFC 6749 4.1.2):
   * `refused` for a replay or an unknown code, `unavailable` when the store could not answer.
   */
  registerIssuedToken: (
    jti: string,
    accessTokenExpiresAtMs: number
  ) => Promise<'registered' | 'refused' | 'unavailable'>;
  /**
   * A token that will not be returned: runs `revoke` and, where the code store supports it, hands
   * the JTI to the store as a pending obligation. Without it, `revoke` alone runs.
   */
  abandonIssuedToken?: (
    jti: string,
    accessTokenExpiresAtMs: number,
    revoke: () => Promise<boolean>
  ) => Promise<void>;
}

export type WalletCredentialGrantResult =
  | { ok: true; body: Record<string, unknown> }
  | {
      ok: false;
      error: 'invalid_grant' | 'server_error' | 'temporarily_unavailable';
      description: string;
      status: 400 | 500 | 503;
    };

/** True when the code's scope is exactly the administrator credential scope. */
export function isAdminCredentialGrantScope(scope: string | undefined): boolean {
  const scopes = (scope ?? '').split(' ').filter(Boolean);
  return scopes.length === 1 && scopes[0] === ADMIN_CREDENTIAL_GRANT_SCOPE;
}

export async function issueWalletCredentialGrantToken(
  c: Context<{ Bindings: Env }>,
  input: WalletCredentialGrantInput
): Promise<WalletCredentialGrantResult> {
  const refuse = (): WalletCredentialGrantResult => ({
    ok: false,
    error: 'invalid_grant',
    description: 'Authorization code is not valid for this client',
    status: 400,
  });
  // The credential grant is sender-constrained to the wallet's key, for exactly one wallet scope,
  // and only for an enabled (scope, subject type, purpose) combination.
  const combination = walletGrantForScope(input.code.scope);
  if (
    !input.code.userId ||
    !input.code.dpopJkt ||
    input.tokenType !== 'DPoP' ||
    !combination ||
    combination.purpose !== input.purpose ||
    combination.subjectType !== input.subjectType
  ) {
    return refuse();
  }
  // The consent details ride with the identity purpose and only with it; a grant the reader would
  // not accept is never signed.
  const endUserGrantClaim =
    input.purpose === 'end_user_identity_credential' && input.endUserGrant
      ? endUserGrantClaimValue(input.endUserGrant)
      : undefined;
  if (
    input.purpose === 'end_user_identity_credential'
      ? !endUserGrantClaim || parseEndUserGrantClaim(endUserGrantClaim) === undefined
      : input.endUserGrant !== undefined
  ) {
    return refuse();
  }

  let token: string;
  let jti: string;
  let expiresAtMs: number;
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
      // What the grant is for, so the credential endpoint can tell the credentials apart.
      [WALLET_GRANT_PURPOSE_CLAIM]: input.purpose,
      [WALLET_GRANT_SUBJECT_TYPE_CLAIM]: input.subjectType,
      ...(endUserGrantClaim ? { [WALLET_GRANT_END_USER_CLAIM]: endUserGrantClaim } : {}),
      cnf: { jkt: input.code.dpopJkt },
    };
    const created = await createAccessToken(
      claims,
      input.privateKey,
      input.keyId,
      input.expiresIn,
      regionAwareJti,
      { ...mintBoundOptions(input.mintBound), tokenFamily: c.env }
    );
    token = created.token;
    jti = created.jti;
    expiresAtMs = Date.now() + input.expiresIn * 1000;
  } catch {
    return {
      ok: false,
      error: 'server_error',
      description: 'Failed to create access token',
      status: 500,
    };
  }

  const recheck = input.recheck
    ? await input.recheck().catch(() => 'unavailable' as const)
    : 'allow';
  let registration: 'registered' | 'refused' | 'unavailable' = 'refused';
  if (recheck === 'allow') {
    try {
      registration = await input.registerIssuedToken(jti, expiresAtMs);
    } catch {
      registration = 'refused';
    }
  }
  if (recheck !== 'allow' || registration !== 'registered') {
    // A replay raced the issuance, the grant was revoked meanwhile, or the record could not be
    // written: the token must not live.
    const revoke = async () => {
      await revokeToken(
        c.env,
        jti,
        input.expiresIn,
        'Authorization code replay raced token issuance',
        input.tenantId
      );
      return true;
    };
    if (input.abandonIssuedToken) {
      await input.abandonIssuedToken(jti, expiresAtMs, revoke).catch(() => undefined);
    } else {
      await revoke().catch(() => undefined);
    }
    if (recheck === 'unavailable' || registration === 'unavailable') {
      return {
        ok: false,
        error: 'temporarily_unavailable',
        description: 'Authorization code store is unavailable',
        status: 503,
      };
    }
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
