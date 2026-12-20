/**
 * ISO/IEC 18013-5 (mso_mdoc) Credential Issuer Builder
 *
 * Builds an `IssuerSigned` CBOR structure with `MobileSecurityObject` (MSO) signed
 * as a `COSE_Sign1` (ES256 + x5chain), encoded as base64url for OpenID4VCI 1.0 Appendix A.2.
 */

import type { JWK } from 'jose';
import { CborTag, cborEncode } from './cbor';
import {
  COSE_ALG_ES256,
  COSE_HEADER_ALG,
  COSE_HEADER_X5CHAIN,
  bytesToBase64Url,
  createCoseSign1,
  jwkToCoseKey,
} from './cose';

export interface MdocStatusReference {
  status_list: {
    idx: number;
    uri: string;
  };
}

export interface MdocCreateInput {
  docType: string;
  /** Map of namespace -> { elementIdentifier: elementValue }. Use CborTag(1004, 'YYYY-MM-DD') for full-date fields. */
  namespaces: Record<string, Record<string, unknown>>;
  /** Holder's EC P-256 public key bound into MSO `deviceKeyInfo.deviceKey`. */
  devicePublicJwk: JWK;
  /** DER-encoded issuer certificate chain (leaf first) placed in COSE unprotected header 33 (`x5chain`). */
  issuerCertChainDer?: Uint8Array[];
  /** Validity timestamps (UTC). */
  signedAt: Date;
  validFrom: Date;
  validUntil: Date;
  /** Optional draft-ietf-oauth-status-list CBOR status reference. */
  status?: MdocStatusReference;
  /**
   * Signer for the `COSE_Sign1` `issuerAuth` over the Tag(24)-wrapped MSO bytes.
   * Either provide `signSigStructure` (which signs raw RFC 9052 Sig_structure bytes)
   * OR `signMso` (which delegates COSE_Sign1 creation to KeyManager DO and returns the encoded COSE_Sign1 array).
   */
  signSigStructure?: (sigStructureBytes: Uint8Array) => Promise<Uint8Array>;
  signMso?: (msoTag24Bytes: Uint8Array) => Promise<unknown[]>;
}

export interface MdocIssuedCredential {
  /** Base64url-encoded CBOR of `IssuerSigned` (OpenID4VCI Appendix A.2.3). */
  credential: string;
  /** Raw CBOR bytes of `IssuerSigned`. */
  issuerSignedBytes: Uint8Array;
  /** Raw CBOR bytes of `Tag(24, cborEncode(mso))`. */
  msoBytes: Uint8Array;
}

/** ISO/IEC 18013-5 tdate format: RFC 3339 UTC without fractional seconds (`YYYY-MM-DDTHH:MM:SSZ`). */
export function formatMdocTDate(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

/** Full-date CBOR Tag 1004 (`YYYY-MM-DD`) per ISO/IEC 18013-5 §7.2.1. */
export function mdocFullDate(isoDate: string): CborTag {
  return new CborTag(1004, isoDate);
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

/**
 * Create an ISO/IEC 18013-5 `IssuerSigned` credential for OpenID4VCI `mso_mdoc` issuance.
 */
export async function createMdocIssuerSigned(
  input: MdocCreateInput
): Promise<MdocIssuedCredential> {
  if (!input.signMso && !input.signSigStructure) {
    throw new Error('Either signMso or signSigStructure must be provided');
  }

  const nameSpaces: Record<string, CborTag[]> = {};
  const valueDigests: Record<string, Map<number, Uint8Array>> = {};

  for (const [namespace, elements] of Object.entries(input.namespaces)) {
    const items: CborTag[] = [];
    const digests = new Map<number, Uint8Array>();
    let digestId = 0;

    for (const [elementIdentifier, elementValue] of Object.entries(elements)) {
      if (elementValue === undefined) continue;
      const random = new Uint8Array(32);
      crypto.getRandomValues(random);

      const issuerSignedItem = {
        digestID: digestId,
        random,
        elementIdentifier,
        elementValue,
      };
      const itemBytes = cborEncode(issuerSignedItem);
      const taggedItem = new CborTag(24, itemBytes);
      // ISO/IEC 18013-5 §9.1.2.5: digest is computed over the CBOR-encoded IssuerSignedItemBytes (including tag 24).
      const digest = await sha256(cborEncode(taggedItem));

      items.push(taggedItem);
      digests.set(digestId, digest);
      digestId += 1;
    }

    if (items.length > 0) {
      nameSpaces[namespace] = items;
      valueDigests[namespace] = digests;
    }
  }

  const mso: Record<string, unknown> = {
    version: '1.0',
    digestAlgorithm: 'SHA-256',
    valueDigests,
    deviceKeyInfo: {
      deviceKey: jwkToCoseKey(input.devicePublicJwk),
    },
    docType: input.docType,
    validityInfo: {
      signed: new CborTag(0, formatMdocTDate(input.signedAt)),
      validFrom: new CborTag(0, formatMdocTDate(input.validFrom)),
      validUntil: new CborTag(0, formatMdocTDate(input.validUntil)),
    },
  };

  if (input.status) {
    mso.status = {
      status_list: {
        idx: input.status.status_list.idx,
        uri: input.status.status_list.uri,
      },
    };
  }

  const msoBytes = cborEncode(new CborTag(24, cborEncode(mso)));

  let issuerAuth: unknown[];
  if (input.signMso) {
    issuerAuth = await input.signMso(msoBytes);
  } else {
    const unprotectedHeaders = new Map<number, unknown>();
    if (input.issuerCertChainDer && input.issuerCertChainDer.length > 0) {
      unprotectedHeaders.set(
        COSE_HEADER_X5CHAIN,
        input.issuerCertChainDer.length === 1
          ? input.issuerCertChainDer[0]
          : input.issuerCertChainDer
      );
    }
    issuerAuth = await createCoseSign1({
      protectedHeaders: new Map<number, unknown>([[COSE_HEADER_ALG, COSE_ALG_ES256]]),
      unprotectedHeaders,
      payload: msoBytes,
      sign: input.signSigStructure!,
    });
  }

  const issuerSigned = {
    nameSpaces,
    issuerAuth,
  };
  const issuerSignedBytes = cborEncode(issuerSigned);

  return {
    credential: bytesToBase64Url(issuerSignedBytes),
    issuerSignedBytes,
    msoBytes,
  };
}
