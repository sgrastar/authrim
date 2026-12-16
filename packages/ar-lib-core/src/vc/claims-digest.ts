/**
 * The digest an issued end-user identity credential records of the claims it was issued with, so
 * a later check can tell whether the profile still says the same (the credential's own
 * `included_claims`, under the key generation it was made with).
 *
 * digest = hex(HMAC-SHA-256(tenantKey, stableStringify({name: value, ...included, sorted})))
 * tenantKey = HKDF-SHA-256(ikm = the generation's secret,
 *                          salt = "authrim:vc-claims-digest:v1",
 *                          info = "authrim:vc-claims-digest:v1:tenant:<tenantId>")
 *
 * Only the included claims count: a claim added to the profile later, or one the credential never
 * carried, does not change the digest.
 */
import { stableStringify } from '../utils/stable-json';
import { timingSafeEqual } from '../utils/crypto';
import {
  parseGenerationalHmacKeyring,
  type TombstoneHmacKeys,
} from '../services/tombstone-hmac-keyring';

export type ClaimsDigestKeys = TombstoneHmacKeys;

export type ClaimsDigestMatch = 'match' | 'changed' | 'generation_missing';

export const CLAIMS_DIGEST_KEYRING_INVALID = 'vc_claims_digest_hmac_keyring_invalid';
export const CLAIMS_DIGEST_GENERATION_MISSING = 'vc_claims_digest_generation_missing';

const SALT = 'authrim:vc-claims-digest:v1';
const INFO_PREFIX = 'authrim:vc-claims-digest:v1:tenant:';
const encoder = new TextEncoder();

/** Raised when a digest names a key generation the keyring no longer holds: retry and alert. */
export class ClaimsDigestGenerationMissingError extends Error {
  constructor(readonly generation: number) {
    super(CLAIMS_DIGEST_GENERATION_MISSING);
    this.name = 'ClaimsDigestGenerationMissingError';
  }
}

/**
 * The environment's claims digest keys; null when the secret is not set. Throws
 * `vc_claims_digest_hmac_keyring_invalid` when malformed.
 */
export function loadClaimsDigestKeysFromEnv(env: {
  VC_CLAIMS_DIGEST_HMAC_KEYRING?: string;
}): ClaimsDigestKeys | null {
  const value = env.VC_CLAIMS_DIGEST_HMAC_KEYRING;
  if (typeof value !== 'string' || value.trim() === '') return null;
  return parseGenerationalHmacKeyring(value, CLAIMS_DIGEST_KEYRING_INVALID);
}

export interface ComputeClaimsDigestInput {
  keys: ClaimsDigestKeys;
  tenantId: string;
  claims: Readonly<Record<string, string | undefined>>;
  includedClaims: readonly string[];
  /** Default: the keyring's write generation. */
  generation?: number;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function selectKey(keys: ClaimsDigestKeys, generation?: number) {
  if (generation === undefined) return keys.writeKey;
  const key = keys.readKeys.find((candidate) => candidate.generation === generation);
  if (!key) throw new ClaimsDigestGenerationMissingError(generation);
  return key;
}

function canonicalIncludedClaims(
  claims: Readonly<Record<string, string | undefined>>,
  includedClaims: readonly string[]
): string {
  const subset: Record<string, string | null> = {};
  for (const name of [...new Set(includedClaims)].sort()) {
    // A name with no value digests as null, so a claim that vanished reads as changed.
    subset[name] = claims[name] ?? null;
  }
  return stableStringify(subset);
}

export async function computeClaimsDigest(
  input: ComputeClaimsDigestInput
): Promise<{ digest: string; generation: number }> {
  const key = selectKey(input.keys, input.generation);
  const secret = typeof key.secret === 'string' ? encoder.encode(key.secret) : key.secret;
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const tenantKeyBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(SALT),
      info: encoder.encode(`${INFO_PREFIX}${input.tenantId}`),
    },
    material,
    256
  );
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    tenantKeyBits,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    hmacKey,
    encoder.encode(canonicalIncludedClaims(input.claims, input.includedClaims))
  );
  return { digest: toHex(new Uint8Array(mac)), generation: key.generation };
}

export interface ClaimsDigestMatchInput extends Omit<ComputeClaimsDigestInput, 'generation'> {
  digest: string;
  /** The generation the stored digest was made under. */
  generation: number;
}

/**
 * Whether the claims still digest to the stored value: the stored credential's own included claims
 * and generation. A generation the keyring no longer holds is `generation_missing`, never
 * `changed`: the caller retries and alerts instead of treating the credential as stale.
 */
export async function claimsDigestMatches(
  input: ClaimsDigestMatchInput
): Promise<ClaimsDigestMatch> {
  if (!input.keys.readKeys.some((key) => key.generation === input.generation)) {
    return 'generation_missing';
  }
  const { digest } = await computeClaimsDigest({
    keys: input.keys,
    tenantId: input.tenantId,
    claims: input.claims,
    includedClaims: input.includedClaims,
    generation: input.generation,
  });
  return timingSafeEqual(digest, input.digest) ? 'match' : 'changed';
}
