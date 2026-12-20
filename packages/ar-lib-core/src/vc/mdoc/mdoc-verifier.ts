/**
 * ISO/IEC 18013-5 (mso_mdoc) DeviceResponse Verifier for OpenID4VP 1.0 + HAIP 1.0
 *
 * Verifies:
 * 1. DeviceResponse CBOR structure
 * 2. IssuerAuth COSE_Sign1 (ES256 + x5chain leaf signature)
 * 3. MobileSecurityObject (MSO) version, digestAlgorithm, docType, validityInfo
 * 4. ValueDigests for every disclosed IssuerSignedItem
 * 5. DeviceSigned DeviceSignature (COSE_Sign1) over OpenID4VP 1.0 §B.2.6.1 SessionTranscript
 *    using MSO deviceKeyInfo.deviceKey
 */

import { importJWK, importX509 } from 'jose';
import { CborTag, cborDecode, cborEncode, cborMapGet } from './cbor';
import {
  base64UrlToBytes,
  coseKeyToJwk,
  mdocBytesToBase64,
  parseCoseSign1,
  verifyCoseSign1WithKey,
} from './cose';

export interface OpenID4VPHandoverInput {
  clientId: string;
  nonce: string;
  /** Raw 32-byte SHA-256 JWK thumbprint of the verifier's encryption key (for direct_post.jwt), or null. */
  jwkThumbprintBytes: Uint8Array | null;
  responseUri: string;
}

export interface MdocVerifyOptions {
  expectedDocType?: string;
  handover: OpenID4VPHandoverInput;
  now?: Date;
  /** Optional custom issuer certificate verifier (receives DER chain leaf-first). */
  verifyIssuerChain?: (x5chainDer: Uint8Array[]) => Promise<boolean>;
}

export interface MdocVerifiedDocument {
  docType: string;
  /** Disclosed claims keyed by namespace -> elementIdentifier -> value. */
  namespaces: Record<string, Record<string, unknown>>;
  /** Flattened claims (elementIdentifier -> value) for convenience. */
  claims: Record<string, unknown>;
  /** Issuer certificate chain (DER, leaf first) from issuerAuth x5chain. */
  x5chainDer: Uint8Array[];
  /** Optional Token Status List reference from MSO. */
  statusList?: { idx: number; uri: string };
  /** Optional ISO/IEC 18013-5 §12.3.6 Identifier List reference from MSO. */
  identifierList?: { id: Uint8Array; uri: string };
  validFrom: Date;
  validUntil: Date;
}

export interface MdocVerifyResult {
  valid: boolean;
  error?: string;
  document?: MdocVerifiedDocument;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function derToPem(der: Uint8Array): string {
  const b64 = mdocBytesToBase64(der);
  const lines = b64.match(/.{1,64}/gu) ?? [b64];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

function unwrapTag(value: unknown, expectedTag?: number): unknown {
  if (value instanceof CborTag) {
    if (expectedTag !== undefined && value.tag !== expectedTag) {
      throw new Error(`Expected CBOR tag ${expectedTag}, got ${value.tag}`);
    }
    return value.value;
  }
  if (expectedTag !== undefined) {
    throw new Error(`Expected CBOR tag ${expectedTag}`);
  }
  return value;
}

function normalizeClaimValue(value: unknown): unknown {
  if (value instanceof CborTag) {
    // Unwrap Tag 1004 (full-date) and Tag 0 (tdate) to their string values.
    return normalizeClaimValue(value.value);
  }
  if (value instanceof Map) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) {
      obj[String(k)] = normalizeClaimValue(v);
    }
    return obj;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeClaimValue);
  }
  return value;
}

/**
 * Build OpenID4VP 1.0 Final §B.2.6.1 SessionTranscript:
 *   OpenID4VPHandoverInfo = [clientId, nonce, jwkThumbprint, responseUri]
 *   OpenID4VPHandover = ["OpenID4VPHandover", SHA-256(cborEncode(OpenID4VPHandoverInfo))]
 *   SessionTranscript = [null, null, OpenID4VPHandover]
 */
export async function buildOpenID4VPSessionTranscript(
  handover: OpenID4VPHandoverInput
): Promise<unknown[]> {
  const handoverInfo = [
    handover.clientId,
    handover.nonce,
    handover.jwkThumbprintBytes,
    handover.responseUri,
  ];
  const handoverInfoHash = await sha256(cborEncode(handoverInfo));
  const openid4vpHandover = ['OpenID4VPHandover', handoverInfoHash];
  return [null, null, openid4vpHandover];
}

/**
 * Verify a base64url-encoded ISO/IEC 18013-5 `DeviceResponse` presentation.
 */
export async function verifyMdocDeviceResponse(
  deviceResponseBase64Url: string,
  options: MdocVerifyOptions
): Promise<MdocVerifyResult> {
  try {
    const rawBytes = base64UrlToBytes(deviceResponseBase64Url);
    const decoded = cborDecode(rawBytes);

    const version = cborMapGet(decoded, 'version');
    if (version !== '1.0') {
      return { valid: false, error: `Unsupported DeviceResponse version: ${String(version)}` };
    }
    const status = cborMapGet(decoded, 'status');
    if (status !== undefined && status !== 0) {
      return {
        valid: false,
        error: `DeviceResponse error status: ${typeof status === 'number' || typeof status === 'string' ? status : 'non-zero'}`,
      };
    }
    const documents = cborMapGet(decoded, 'documents');
    if (!Array.isArray(documents) || documents.length === 0) {
      return { valid: false, error: 'DeviceResponse contains no documents' };
    }

    const doc: unknown = documents[0];
    const docType = cborMapGet(doc, 'docType');
    if (typeof docType !== 'string' || docType.length === 0) {
      return { valid: false, error: 'Document missing docType' };
    }
    if (options.expectedDocType && docType !== options.expectedDocType) {
      return {
        valid: false,
        error: `Document docType mismatch: expected ${options.expectedDocType}, got ${docType}`,
      };
    }

    const issuerSigned = cborMapGet(doc, 'issuerSigned');
    const deviceSigned = cborMapGet(doc, 'deviceSigned');
    if (!issuerSigned || !deviceSigned) {
      return { valid: false, error: 'Document missing issuerSigned or deviceSigned' };
    }

    // 1. Parse and verify issuerAuth (COSE_Sign1)
    const issuerAuthRaw = cborMapGet(issuerSigned, 'issuerAuth');
    const issuerAuth = parseCoseSign1(issuerAuthRaw);
    if (issuerAuth.x5chain.length === 0) {
      return { valid: false, error: 'issuerAuth missing x5chain certificate' };
    }
    if (options.verifyIssuerChain) {
      const trusted = await options.verifyIssuerChain(issuerAuth.x5chain);
      if (!trusted) {
        return { valid: false, error: 'issuerAuth certificate chain is not trusted' };
      }
    }

    const leafPem = derToPem(issuerAuth.x5chain[0]);
    const issuerPublicKey = await importX509(leafPem, 'ES256');
    const issuerSigValid = await verifyCoseSign1WithKey(issuerAuth, issuerPublicKey);
    if (!issuerSigValid) {
      return { valid: false, error: 'issuerAuth COSE_Sign1 signature verification failed' };
    }

    // 2. Decode & validate MSO (Tag 24 wrapped inside issuerAuth payload)
    if (!issuerAuth.payload) {
      return { valid: false, error: 'issuerAuth payload is empty' };
    }
    const msoOuter = cborDecode(issuerAuth.payload);
    const msoInnerBytes = unwrapTag(msoOuter, 24);
    if (!(msoInnerBytes instanceof Uint8Array)) {
      return { valid: false, error: 'MSO Tag 24 value is not bstr' };
    }
    const mso = cborDecode(msoInnerBytes);

    if (cborMapGet(mso, 'version') !== '1.0') {
      return { valid: false, error: 'Unsupported MSO version' };
    }
    if (cborMapGet(mso, 'digestAlgorithm') !== 'SHA-256') {
      return { valid: false, error: 'Unsupported MSO digestAlgorithm (expected SHA-256)' };
    }
    if (cborMapGet(mso, 'docType') !== docType) {
      return { valid: false, error: 'MSO docType does not match Document docType' };
    }

    // 3. Validate validityInfo
    const validityInfo = cborMapGet(mso, 'validityInfo');
    const validFromRaw = unwrapTag(cborMapGet(validityInfo, 'validFrom'));
    const validUntilRaw = unwrapTag(cborMapGet(validityInfo, 'validUntil'));
    if (typeof validFromRaw !== 'string' || typeof validUntilRaw !== 'string') {
      return { valid: false, error: 'MSO validityInfo missing validFrom or validUntil' };
    }
    const validFrom = new Date(validFromRaw);
    const validUntil = new Date(validUntilRaw);
    const now = options.now ?? new Date();
    if (Number.isNaN(validFrom.getTime()) || Number.isNaN(validUntil.getTime())) {
      return { valid: false, error: 'MSO validityInfo has invalid dates' };
    }
    if (now < validFrom) {
      return { valid: false, error: 'Credential is not yet valid' };
    }
    if (now > validUntil) {
      return { valid: false, error: 'Credential has expired' };
    }

    // 4. Verify disclosed IssuerSignedItems against MSO valueDigests
    const valueDigests = cborMapGet(mso, 'valueDigests');
    const nameSpacesRaw = cborMapGet(issuerSigned, 'nameSpaces');
    const namespaces: Record<string, Record<string, unknown>> = {};
    const claims: Record<string, unknown> = {};
    const setOwn = <T>(target: Record<string, T>, key: string, value: T): void => {
      Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };

    if (nameSpacesRaw instanceof Map) {
      for (const [nsKey, itemsRaw] of nameSpacesRaw.entries()) {
        if (typeof nsKey !== 'string' || !Array.isArray(itemsRaw)) {
          return { valid: false, error: 'Malformed issuerSigned.nameSpaces' };
        }
        const nsDigests = cborMapGet(valueDigests, nsKey);
        if (!(nsDigests instanceof Map)) {
          return { valid: false, error: `No valueDigests for namespace ${nsKey}` };
        }
        const nsClaims: Record<string, unknown> = {};
        for (const taggedItem of itemsRaw) {
          const itemBytes = unwrapTag(taggedItem, 24);
          if (!(itemBytes instanceof Uint8Array)) {
            return { valid: false, error: 'IssuerSignedItemBytes must be Tag 24 bstr' };
          }
          const item = cborDecode(itemBytes);
          const digestId = cborMapGet(item, 'digestID');
          const elementIdentifier = cborMapGet(item, 'elementIdentifier');
          const elementValue = cborMapGet(item, 'elementValue');
          if (
            !(item instanceof Map) ||
            typeof digestId !== 'number' ||
            typeof elementIdentifier !== 'string' ||
            !item.has('elementValue') ||
            elementValue === undefined
          ) {
            return { valid: false, error: 'Malformed IssuerSignedItem' };
          }
          const expectedDigest: unknown = nsDigests.get(digestId);
          if (!(expectedDigest instanceof Uint8Array)) {
            return { valid: false, error: `Missing digest for ${nsKey}.${elementIdentifier}` };
          }
          const actualDigest = await sha256(cborEncode(new CborTag(24, itemBytes)));
          if (!bytesEqual(actualDigest, expectedDigest)) {
            return { valid: false, error: `Digest mismatch for ${nsKey}.${elementIdentifier}` };
          }
          const normalized = normalizeClaimValue(elementValue);
          setOwn(nsClaims, elementIdentifier, normalized);
          setOwn(claims, elementIdentifier, normalized);
        }
        setOwn(namespaces, nsKey, nsClaims);
      }
    }

    // 5. Verify deviceSigned.deviceAuth.deviceSignature using MSO deviceKeyInfo.deviceKey
    const deviceKeyInfo = cborMapGet(mso, 'deviceKeyInfo');
    const deviceKeyRaw = cborMapGet(deviceKeyInfo, 'deviceKey');
    const deviceJwk = coseKeyToJwk(deviceKeyRaw);
    const devicePublicKey = (await importJWK(deviceJwk, 'ES256')) as CryptoKey;

    const deviceNameSpacesRaw = cborMapGet(deviceSigned, 'nameSpaces');
    const deviceNameSpacesBytes =
      deviceNameSpacesRaw instanceof CborTag && deviceNameSpacesRaw.tag === 24
        ? deviceNameSpacesRaw
        : new CborTag(24, cborEncode(new Map()));

    const deviceAuth = cborMapGet(deviceSigned, 'deviceAuth');
    const deviceSignatureRaw = cborMapGet(deviceAuth, 'deviceSignature');
    if (!deviceSignatureRaw) {
      return { valid: false, error: 'deviceSigned.deviceAuth.deviceSignature is required' };
    }
    const deviceSig = parseCoseSign1(deviceSignatureRaw);

    const sessionTranscript = await buildOpenID4VPSessionTranscript(options.handover);
    const deviceAuthentication = [
      'DeviceAuthentication',
      sessionTranscript,
      docType,
      deviceNameSpacesBytes,
    ];
    const deviceAuthenticationBytes = cborEncode(new CborTag(24, cborEncode(deviceAuthentication)));

    const deviceSigValid = await verifyCoseSign1WithKey(
      deviceSig,
      devicePublicKey,
      deviceAuthenticationBytes
    );
    if (!deviceSigValid) {
      return { valid: false, error: 'deviceSignature COSE_Sign1 verification failed' };
    }

    // 6. Extract optional status_list and identifier_list references
    let statusList: { idx: number; uri: string } | undefined;
    let identifierList: { id: Uint8Array; uri: string } | undefined;
    const statusRaw = cborMapGet(mso, 'status');
    const statusListRaw = cborMapGet(statusRaw, 'status_list');
    if (statusListRaw) {
      const idx = cborMapGet(statusListRaw, 'idx');
      const uri = cborMapGet(statusListRaw, 'uri');
      if (typeof idx === 'number' && typeof uri === 'string') {
        statusList = { idx, uri };
      }
    }
    const identifierListRaw = cborMapGet(statusRaw, 'identifier_list');
    if (identifierListRaw) {
      const id = cborMapGet(identifierListRaw, 'id');
      const uri = cborMapGet(identifierListRaw, 'uri');
      if (id instanceof Uint8Array && typeof uri === 'string') {
        identifierList = { id, uri };
      }
    }

    return {
      valid: true,
      document: {
        docType,
        namespaces,
        claims,
        x5chainDer: issuerAuth.x5chain,
        statusList,
        identifierList,
        validFrom,
        validUntil,
      },
    };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'mdoc verification failed',
    };
  }
}

async function zlibDecompress(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  void writer.write(compressed);
  void writer.close();
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function isAuthorizedListSigner(
  listChainDer: Uint8Array[],
  credentialCertDer?: Uint8Array,
  verifyListSignerChain?: (chainDer: Uint8Array[]) => Promise<boolean>
): Promise<boolean> {
  const listCertDer = listChainDer[0];
  if (!listCertDer) return false;
  if (credentialCertDer && bytesEqual(listCertDer, credentialCertDer)) return true;
  if (verifyListSignerChain) {
    return verifyListSignerChain(listChainDer);
  }
  return !credentialCertDer;
}

/**
 * Fetch and verify a CWT Token Status List (draft-ietf-oauth-status-list §5.2, `application/statuslist+cwt`).
 * Returns `{ valid: true, status }` where `status === 0` means VALID, `1` = INVALID/REVOKED, `2` = SUSPENDED.
 */
export async function fetchAndVerifyCwtStatusList(
  uri: string,
  idx: number,
  fallbackCertDer?: Uint8Array,
  now: Date = new Date(),
  verifyListSignerChain?: (chainDer: Uint8Array[]) => Promise<boolean>
): Promise<{ valid: boolean; status?: number; error?: string }> {
  try {
    const res = await fetch(uri, {
      method: 'GET',
      headers: { Accept: 'application/statuslist+cwt' },
    });
    if (!res.ok) {
      return { valid: false, error: `Status list HTTP ${res.status}` };
    }
    const raw = new Uint8Array(await res.arrayBuffer());
    let decoded = cborDecode(raw);
    // Unwrap CWT Tag 61 if present
    if (decoded instanceof CborTag && decoded.tag === 61) {
      decoded = decoded.value;
    }
    const cose = parseCoseSign1(decoded);
    const listChain =
      cose.x5chain.length > 0 ? cose.x5chain : fallbackCertDer ? [fallbackCertDer] : [];
    const certDer = listChain[0];
    if (!certDer) {
      return { valid: false, error: 'CWT status list missing signing certificate' };
    }
    if (!(await isAuthorizedListSigner(listChain, fallbackCertDer, verifyListSignerChain))) {
      return {
        valid: false,
        error: 'CWT status list signer is not authorized by a trusted certificate chain',
      };
    }
    const pubKey = await importX509(derToPem(certDer), 'ES256');
    const sigOk = await verifyCoseSign1WithKey(cose, pubKey);
    if (!sigOk || !cose.payload) {
      return { valid: false, error: 'CWT status list signature invalid' };
    }
    const claims = cborDecode(cose.payload);
    const sub = cborMapGet(claims, 2);
    if (typeof sub !== 'string' || sub !== uri) {
      return { valid: false, error: 'CWT status list sub does not match requested URI' };
    }
    const exp = cborMapGet(claims, 4);
    if (typeof exp === 'number' && exp * 1000 < now.getTime()) {
      return { valid: false, error: 'CWT status list has expired' };
    }
    const sl = cborMapGet(claims, 65533);
    const bits = cborMapGet(sl, 'bits');
    const lst = cborMapGet(sl, 'lst');
    if (typeof bits !== 'number' || ![1, 2, 4, 8].includes(bits) || !(lst instanceof Uint8Array)) {
      return { valid: false, error: 'Malformed CWT status_list claim' };
    }
    const bitstring = await zlibDecompress(lst);
    const entriesPerByte = 8 / bits;
    const byteIndex = Math.floor(idx / entriesPerByte);
    if (byteIndex < 0 || byteIndex >= bitstring.length) {
      return { valid: false, error: 'Status list index out of bounds' };
    }
    const bitOffset = (idx % entriesPerByte) * bits;
    const mask = (1 << bits) - 1;
    const status = (bitstring[byteIndex] >> bitOffset) & mask;
    return { valid: true, status };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'CWT status list verification failed',
    };
  }
}

/**
 * Fetch and verify an ISO/IEC 18013-5 §12.3.6 Identifier List CWT (`application/cwt`).
 * Returns `{ valid: true, revoked }` where `revoked === true` if `id` is present on the list.
 */
export async function fetchAndVerifyCwtIdentifierList(
  uri: string,
  id: Uint8Array,
  fallbackCertDer?: Uint8Array,
  now: Date = new Date(),
  verifyListSignerChain?: (chainDer: Uint8Array[]) => Promise<boolean>
): Promise<{ valid: boolean; revoked?: boolean; error?: string }> {
  try {
    const res = await fetch(uri, {
      method: 'GET',
      headers: { Accept: 'application/cwt, application/identifierlist+cwt' },
    });
    if (!res.ok) {
      return { valid: false, error: `Identifier list HTTP ${res.status}` };
    }
    const raw = new Uint8Array(await res.arrayBuffer());
    let decoded = cborDecode(raw);
    if (decoded instanceof CborTag && decoded.tag === 61) {
      decoded = decoded.value;
    }
    const cose = parseCoseSign1(decoded);
    const listChain =
      cose.x5chain.length > 0 ? cose.x5chain : fallbackCertDer ? [fallbackCertDer] : [];
    const certDer = listChain[0];
    if (!certDer) {
      return { valid: false, error: 'Identifier list missing signing certificate' };
    }
    if (!(await isAuthorizedListSigner(listChain, fallbackCertDer, verifyListSignerChain))) {
      return {
        valid: false,
        error: 'Identifier list signer is not authorized by a trusted certificate chain',
      };
    }
    const pubKey = await importX509(derToPem(certDer), 'ES256');
    const sigOk = await verifyCoseSign1WithKey(cose, pubKey);
    if (!sigOk || !cose.payload) {
      return { valid: false, error: 'Identifier list signature invalid' };
    }
    const claims = cborDecode(cose.payload);
    const sub = cborMapGet(claims, 2);
    if (sub !== undefined && (typeof sub !== 'string' || sub !== uri)) {
      return { valid: false, error: 'Identifier list sub does not match requested URI' };
    }
    const exp = cborMapGet(claims, 4);
    if (typeof exp === 'number' && exp * 1000 < now.getTime()) {
      return { valid: false, error: 'Identifier list has expired' };
    }
    // ISO/IEC 18013-5 §12.3.6.3: explicit identifier_list claim (-65537 / 'identifier_list' / 'identifiers').
    const candidateContainer =
      cborMapGet(claims, -65537) ??
      cborMapGet(claims, 'identifier_list') ??
      cborMapGet(claims, 'identifiers');
    let entries: unknown = candidateContainer;
    if (
      candidateContainer instanceof Map &&
      cborMapGet(candidateContainer, 'identifiers') !== undefined
    ) {
      entries = cborMapGet(candidateContainer, 'identifiers');
    }

    let revoked = false;
    if (entries instanceof Map) {
      for (const [k] of entries.entries()) {
        if (!(k instanceof Uint8Array)) {
          return { valid: false, error: 'Malformed CWT identifier_list map keys' };
        }
        if (bytesEqual(k, id)) {
          revoked = true;
        }
      }
    } else if (Array.isArray(entries)) {
      for (const item of entries) {
        if (!(item instanceof Uint8Array)) {
          return { valid: false, error: 'Malformed CWT identifier_list array entries' };
        }
        if (bytesEqual(item, id)) {
          revoked = true;
        }
      }
    } else {
      return { valid: false, error: 'Malformed CWT identifier_list claim' };
    }
    return { valid: true, revoked };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Identifier list verification failed',
    };
  }
}
