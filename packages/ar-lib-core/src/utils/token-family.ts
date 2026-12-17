/**
 * The deployment token family (AUTHRIM_TOKEN_FAMILY_ID) and the own-token header markers.
 *
 * Every token-shaped JWS this deployment signs (class T) carries `authrim_own: <family id>` in its
 * protected header, set at the signing primitive. Marked access tokens also carry `authrim_gb: 1`
 * and the server-owned claim `authrim_grant_bound_ms`. The header is covered by the signature, so
 * it cannot be removed under any key, issuer or trust entry. `crit` is never set: verifiers that
 * do not know the members ignore them (RFC 7515 §4).
 */

/** Protected-header member naming the deployment token family of an own token. */
export const OWN_TOKEN_HEADER = 'authrim_own';
/** Protected-header member marking an access token whose grant bound claim is server-owned. */
export const GRANT_BOUND_HEADER = 'authrim_gb';
/** Server-owned claim (integer ms) a marked access token carries; ignored without the header. */
export const GRANT_BOUND_CLAIM = 'authrim_grant_bound_ms';
/** The family id signers write when AUTHRIM_TOKEN_FAMILY_ID is not configured. */
export const TOKEN_FAMILY_ID_UNSET = 'unset';

export const TOKEN_FAMILY_ID_INVALID = 'token_family_id_invalid';

const TOKEN_FAMILY_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;

export interface TokenFamilyEnv {
  AUTHRIM_TOKEN_FAMILY_ID?: string;
}

export type TokenFamilyIds = { kind: 'configured'; ids: string[] } | { kind: 'unset' };

/**
 * The configured family ids, strictly validated: a non-empty comma-separated list of distinct
 * 22-character base64url values (128 random bits), none `unset`. The first entry is minted; every
 * entry is refused as an assertion. Throws `token_family_id_invalid` on any violation.
 */
export function tokenFamilyIds(env: TokenFamilyEnv | undefined): TokenFamilyIds {
  const raw = env?.AUTHRIM_TOKEN_FAMILY_ID;
  if (raw === undefined || raw === null) return { kind: 'unset' };
  if (typeof raw !== 'string') throw new Error(TOKEN_FAMILY_ID_INVALID);
  const ids = raw.split(',');
  if (
    ids.length === 0 ||
    ids.some((id) => !TOKEN_FAMILY_ID_PATTERN.test(id) || id === TOKEN_FAMILY_ID_UNSET) ||
    new Set(ids).size !== ids.length
  ) {
    throw new Error(TOKEN_FAMILY_ID_INVALID);
  }
  return { kind: 'configured', ids };
}

/** The family id an own token is signed with: the first configured entry, else `unset`. */
export function mintedTokenFamilyId(env: TokenFamilyEnv | undefined): string {
  const family = tokenFamilyIds(env);
  return family.kind === 'configured' ? family.ids[0] : TOKEN_FAMILY_ID_UNSET;
}

/**
 * The protected header of a class-T own JWS: the signer's existing header with `authrim_own`
 * added. Every existing member (`alg`, `kid`, `typ`, `x5c`, `authrim_gb`) is kept as it is; the
 * header is never rebuilt. A header carrying `crit` or its own `authrim_own` is refused.
 */
export function ownProtectedHeader<H extends { alg: string }>(
  env: TokenFamilyEnv | undefined,
  header: H
): H & { [OWN_TOKEN_HEADER]: string } {
  if (Object.prototype.hasOwnProperty.call(header, 'crit')) {
    throw new Error('own_protected_header_crit_forbidden');
  }
  if (Object.prototype.hasOwnProperty.call(header, OWN_TOKEN_HEADER)) {
    throw new Error('own_protected_header_marker_preset');
  }
  return { ...header, [OWN_TOKEN_HEADER]: mintedTokenFamilyId(env) };
}
