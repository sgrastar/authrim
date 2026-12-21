/**
 * RFC 9052 COSE_Sign1 & COSE_Key (ES256 / P-256) Utilities
 *
 * Used for ISO/IEC 18013-5 IssuerAuth and DeviceSignature in mso_mdoc credentials.
 */

import type { JWK } from 'jose';
import { CborTag, cborDecode, cborEncode } from './cbor';
import { base64ToBytes, bytesToBase64 } from '../x509-certificate';

/** COSE Header parameter labels (RFC 9052 / RFC 9360) */
export const COSE_HEADER_ALG = 1;
export const COSE_HEADER_KID = 4;
export const COSE_HEADER_X5CHAIN = 33;

/** COSE Algorithm identifiers */
export const COSE_ALG_ES256 = -7;

/** COSE Key parameters (RFC 9052 §7 / RFC 9053) */
const COSE_KTY = 1;
const COSE_KTY_EC2 = 2;
const COSE_EC2_CRV = -1;
const COSE_CRV_P256 = 1;
const COSE_EC2_X = -2;
const COSE_EC2_Y = -3;

export function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/gu, '+').replace(/_/gu, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export { base64ToBytes as mdocBase64ToBytes, bytesToBase64 as mdocBytesToBase64 };

/**
 * Convert an EC P-256 public JWK to a COSE_Key Map.
 */
export function jwkToCoseKey(jwk: JWK): Map<number, unknown> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new Error('Only EC P-256 public JWKs are supported for COSE_Key conversion');
  }
  const x = base64UrlToBytes(jwk.x);
  const y = base64UrlToBytes(jwk.y);
  if (x.length !== 32 || y.length !== 32) {
    throw new Error('Invalid P-256 JWK coordinate length');
  }
  return new Map<number, unknown>([
    [COSE_KTY, COSE_KTY_EC2],
    [COSE_EC2_CRV, COSE_CRV_P256],
    [COSE_EC2_X, x],
    [COSE_EC2_Y, y],
  ]);
}

/**
 * Convert a COSE_Key Map (EC2 P-256) to a public JWK.
 */
export function coseKeyToJwk(coseKey: unknown): JWK {
  if (!(coseKey instanceof Map)) {
    throw new Error('COSE_Key must be a CBOR map');
  }
  if (coseKey.get(COSE_KTY) !== COSE_KTY_EC2 || coseKey.get(COSE_EC2_CRV) !== COSE_CRV_P256) {
    throw new Error('Only EC2 P-256 COSE_Key is supported');
  }
  const x: unknown = coseKey.get(COSE_EC2_X);
  const y: unknown = coseKey.get(COSE_EC2_Y);
  if (
    !(x instanceof Uint8Array) ||
    !(y instanceof Uint8Array) ||
    x.length !== 32 ||
    y.length !== 32
  ) {
    throw new Error('Invalid COSE_Key P-256 coordinates');
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: bytesToBase64Url(x),
    y: bytesToBase64Url(y),
  };
}

/**
 * Build the RFC 9052 §4.4 Sig_structure for COSE_Sign1:
 *   ["Signature1", body_protected, external_aad, payload]
 */
export function buildCoseSign1SigStructure(
  protectedBytes: Uint8Array,
  payload: Uint8Array,
  externalAad: Uint8Array = new Uint8Array(0)
): Uint8Array {
  return cborEncode(['Signature1', protectedBytes, externalAad, payload]);
}

export interface CoseSign1CreateInput {
  protectedHeaders: Map<number, unknown>;
  unprotectedHeaders?: Map<number, unknown>;
  payload: Uint8Array | null;
  /** Detached payload used when `payload` is `null` (e.g. DeviceSignature). */
  detachedPayload?: Uint8Array;
  /** Must return 64-byte IEEE P1363 raw ES256 signature (`r || s`). */
  sign: (sigStructureBytes: Uint8Array) => Promise<Uint8Array>;
}

/**
 * Create an untagged COSE_Sign1 CBOR array `[protectedBytes, unprotectedMap, payload, signature]`.
 * ISO/IEC 18013-5 uses untagged COSE_Sign1 for both `issuerAuth` and `deviceSignature`.
 */
export async function createCoseSign1(input: CoseSign1CreateInput): Promise<unknown[]> {
  const protectedBytes =
    input.protectedHeaders.size > 0 ? cborEncode(input.protectedHeaders) : new Uint8Array(0);
  const unprotected = input.unprotectedHeaders ?? new Map<number, unknown>();
  const signedPayload = input.payload ?? input.detachedPayload;
  if (!signedPayload) {
    throw new Error('COSE_Sign1 requires either payload or detachedPayload');
  }
  const sigStructure = buildCoseSign1SigStructure(protectedBytes, signedPayload);
  const signature = await input.sign(sigStructure);
  if (signature.length !== 64) {
    throw new Error(`Expected 64-byte ES256 signature, got ${signature.length}`);
  }
  return [protectedBytes, unprotected, input.payload, signature];
}

export interface ParsedCoseSign1 {
  protectedBytes: Uint8Array;
  protectedHeaders: Map<unknown, unknown>;
  unprotectedHeaders: Map<unknown, unknown>;
  payload: Uint8Array | null;
  signature: Uint8Array;
  /** DER-encoded certificate chain from header 33 (`x5chain`), if present. */
  x5chain: Uint8Array[];
}

export function parseCoseSign1(value: unknown): ParsedCoseSign1 {
  const raw = value instanceof CborTag && value.tag === 18 ? value.value : value;
  if (!Array.isArray(raw) || raw.length !== 4) {
    throw new Error('COSE_Sign1 must be a 4-element CBOR array');
  }
  const items: unknown[] = raw;
  const [protectedBytes, unprotectedRaw, payloadRaw, signature] = items;
  if (!(protectedBytes instanceof Uint8Array)) {
    throw new Error('COSE_Sign1 protected headers must be a bstr');
  }
  const protectedHeaders =
    protectedBytes.length > 0 ? cborDecode(protectedBytes) : new Map<unknown, unknown>();
  if (!(protectedHeaders instanceof Map)) {
    throw new Error('COSE_Sign1 protected headers must decode to a CBOR map');
  }
  if (!(unprotectedRaw instanceof Map)) {
    throw new Error('COSE_Sign1 unprotected headers must be a CBOR map');
  }
  if (payloadRaw !== null && !(payloadRaw instanceof Uint8Array)) {
    throw new Error('COSE_Sign1 payload must be bstr or null');
  }
  if (!(signature instanceof Uint8Array) || signature.length === 0) {
    throw new Error('COSE_Sign1 signature must be a non-empty bstr');
  }

  const x5raw: unknown =
    protectedHeaders.get(COSE_HEADER_X5CHAIN) ?? unprotectedRaw.get(COSE_HEADER_X5CHAIN);
  const x5chain: Uint8Array[] = [];
  if (x5raw instanceof Uint8Array) {
    x5chain.push(x5raw);
  } else if (Array.isArray(x5raw)) {
    for (const cert of x5raw) {
      if (!(cert instanceof Uint8Array)) {
        throw new Error('Invalid x5chain entry');
      }
      x5chain.push(cert);
    }
  }

  return {
    protectedBytes,
    protectedHeaders,
    unprotectedHeaders: unprotectedRaw,
    payload: payloadRaw instanceof Uint8Array ? payloadRaw : null,
    signature,
    x5chain,
  };
}

/**
 * Verify a COSE_Sign1 ES256 signature with a WebCrypto CryptoKey (ECDSA P-256 public key).
 */
export async function verifyCoseSign1WithKey(
  parsed: ParsedCoseSign1,
  publicKey: CryptoKey,
  detachedPayload?: Uint8Array
): Promise<boolean> {
  if (parsed.protectedHeaders.get(COSE_HEADER_ALG) !== COSE_ALG_ES256) {
    return false;
  }
  // When a detached payload is expected (e.g. ISO 18013-5 DeviceSignature over SessionTranscript),
  // require payload === null and always verify the caller-reconstructed bytes.
  let signedPayload: Uint8Array | null;
  if (detachedPayload !== undefined) {
    if (parsed.payload !== null) {
      return false;
    }
    signedPayload = detachedPayload;
  } else {
    signedPayload = parsed.payload;
  }
  if (!signedPayload) return false;
  const sigStructure = buildCoseSign1SigStructure(parsed.protectedBytes, signedPayload);
  return crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    parsed.signature,
    sigStructure
  );
}
