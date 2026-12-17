/**
 * The protected header a signature verification parsed, carried on the payload it returned, so
 * a check that must read the same parse as the signature (the grant bound, §4.1) never parses
 * the token again. Non-enumerable: invisible to spreads, JSON and equality checks.
 */
import type { JWTHeaderParameters } from 'jose';

const VERIFIED_PROTECTED_HEADER = Symbol.for('authrim.verifiedProtectedHeader');

export function attachVerifiedProtectedHeader(payload: object, header: JWTHeaderParameters): void {
  Object.defineProperty(payload, VERIFIED_PROTECTED_HEADER, { value: header });
}

/**
 * The protected header `verifyToken` parsed and verified for this payload; undefined for any
 * other object (one not returned by `verifyToken`, or a copy of one).
 */
export function verifiedProtectedHeader(
  payload: unknown
): Readonly<JWTHeaderParameters> | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const header = (payload as { [VERIFIED_PROTECTED_HEADER]?: unknown })[VERIFIED_PROTECTED_HEADER];
  return typeof header === 'object' && header !== null
    ? (header as JWTHeaderParameters)
    : undefined;
}
