/**
 * The output contract of class-S signers (internal signed state: runtime-registry snapshots,
 * Lookup shard registries, Lookup HMAC-key state, plugin-runner registries, runtime smoke and
 * bootstrap proofs). Such a JWS stays markerless (its strict reader allows only its own header
 * members), so it must never be usable as an assertion: both assertion entries (JWT bearer and
 * ID-JAG) require a top-level `sub`, and a class-S signer refuses any JSON object payload that
 * carries one. The check runs at the byte-signing boundary, on the exact bytes to be signed.
 *
 * A payload that is not a JSON object (for example a key-verification probe over fixed bytes) is
 * not a JWT payload: neither entry can parse claims from it, and it passes unchanged.
 */

export const INTERNAL_SIGNED_STATE_SUB_FORBIDDEN = 'internal_signed_state_sub_forbidden';

const decoder = new TextDecoder();

/** Throws `internal_signed_state_sub_forbidden` when the bytes are a JSON object with `sub`. */
export function assertInternalSignedStatePayload(payload: Uint8Array): void {
  let parsed: unknown;
  try {
    // The same decoding a JWS verifier applies to the payload segment before reading claims.
    parsed = JSON.parse(decoder.decode(payload));
  } catch {
    return;
  }
  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, 'sub')
  ) {
    throw new Error(INTERNAL_SIGNED_STATE_SUB_FORBIDDEN);
  }
}

/** Encodes a class-S claims object for signing, refusing a top-level `sub`. */
export function encodeInternalSignedStateClaims(claims: object): Uint8Array {
  const bytes = new TextEncoder().encode(JSON.stringify(claims));
  assertInternalSignedStatePayload(bytes);
  return bytes;
}
