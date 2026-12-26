/**
 * VP Token Verifier Service
 *
 * Verifies VP tokens (SD-JWT VCs with Key Binding JWTs).
 * Implements HAIP-compliant verification.
 */

import {
  parseSDJWTVC,
  verifySDJWTVC,
  processNestedDisclosures,
  verifyMdocDeviceResponse,
  fetchAndVerifyCwtStatusList,
  fetchAndVerifyCwtIdentifierList,
  parseCertificate,
  verifyCertificateSignature,
  base64ToBytes,
  bytesToBase64Url,
  HaipPolicyEvaluator,
  getHaipPolicy,
  type HaipClientIdScheme,
  getCredentialStatusValue,
  TSL_STATUS_SUSPENDED,
  resolveAuthCorePersistenceAdapterFromEnv,
  TrustedIssuerRepository,
  decodeBase64Url,
  createLogger,
} from '@authrim/ar-lib-core';

const log = createLogger().module('VC-VP-VERIFIER');
import type { StatusListKeyResolver } from '@authrim/ar-lib-core';
import { importJWK, importX509 } from 'jose';
import type { Env, VPVerificationResult } from '../../types';
import { checkIssuerTrust, getIssuerPublicKey } from './issuer-trust';
import { createVCConfigManager } from '../../utils/vc-config';

/** The `kid` of a compact JWS header, or undefined when absent or unreadable. */
function headerKid(jwt: string): string | undefined {
  try {
    const header = JSON.parse(decodeBase64Url(jwt.split('.')[0] ?? '')) as { kid?: unknown };
    return typeof header.kid === 'string' && header.kid ? header.kid : undefined;
  } catch {
    return undefined;
  }
}

/** The `x5c` certificate chain of a compact JWS header, or undefined when absent or invalid. */
function headerX5c(jwt: string): string[] | undefined {
  try {
    const header = JSON.parse(decodeBase64Url(jwt.split('.')[0] ?? '')) as { x5c?: unknown };
    if (
      Array.isArray(header.x5c) &&
      header.x5c.length > 0 &&
      header.x5c.every((entry) => typeof entry === 'string' && entry.length > 0)
    ) {
      return header.x5c as string[];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function derBase64ToPem(derBase64: string): string {
  const clean = derBase64.replace(/\s+/gu, '');
  const lines = clean.match(/.{1,64}/gu) ?? [clean];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

export interface VPVerifyOptions {
  /** Nonce from the authorization request */
  nonce: string;

  /** Expected audience (verifier identifier) */
  audience: string;

  /** Tenant ID */
  tenantId: string;

  /** Expected VCT values from DCQL query (when present, credential vct must match one) */
  expectedVcts?: string[];

  /** Expected ISO/IEC 18013-5 doctype from DCQL query (for mso_mdoc verification) */
  expectedDocType?: string;

  /** Verifier response_uri used in OpenID4VP 1.0 §B.2.6.1 SessionTranscript */
  responseUri?: string;

  /** Raw 32-byte SHA-256 JWK thumbprint of the verifier encryption key (for direct_post.jwt mdoc handover) */
  jwkThumbprintBytes?: Uint8Array | null;

  /** Requested (namespace, elementIdentifier) claims from the DCQL query for mso_mdoc */
  requestedMdocClaims?: Array<{
    id?: string;
    namespace: string;
    elementIdentifier: string;
    values?: unknown[];
  }>;

  /** Optional DCQL claim_sets alternatives for mso_mdoc */
  requestedMdocClaimSets?: string[][];

  /** Requested OpenID4VP 1.0 §7.1 Claims Path Pointers for dc+sd-jwt DCQL queries */
  requestedSdJwtClaimPaths?: Array<Array<string | number | null>>;

  /** Requested OpenID4VP 1.0 `trusted_authorities` AKI values (base64url) */
  expectedAuthorityKeyIds?: string[];

  /** Whether the authorization request was sent as a signed JAR request object */
  usedRequestObject?: boolean;

  /** OpenID4VP client_id_scheme used for the authorization request */
  clientIdScheme?: HaipClientIdScheme;
}

/**
 * Verify a VP token (SD-JWT VC with optional KB-JWT, or ISO/IEC 18013-5 mso_mdoc DeviceResponse)
 */
export async function verifyVPToken(
  env: Env,
  vpToken: string,
  options: VPVerifyOptions
): Promise<VPVerificationResult> {
  // Route ISO/IEC 18013-5 mso_mdoc DeviceResponse when DCQL expects a doctype.
  // Kept outside the outer catch so DB/KV infrastructure errors propagate and allow retry.
  if (options.expectedDocType) {
    return verifyMdocPresentation(env, vpToken, options);
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    // 1. Parse the SD-JWT VC
    const parsed = await parseSDJWTVC(vpToken);

    if (!parsed) {
      return {
        verified: false,
        holderBindingVerified: false,
        issuerTrusted: false,
        statusValid: false,
        errors: ['Invalid SD-JWT VC format'],
        warnings: [],
        haipCompliant: false,
      };
    }

    const { payload, kbJwt } = parsed;
    const issuerDid = payload.iss;
    const vct = payload.vct;
    if (
      options.expectedVcts &&
      options.expectedVcts.length > 0 &&
      !options.expectedVcts.includes(vct)
    ) {
      errors.push('Credential vct does not match requested credential type');
    }
    // After a rotation the issuer publishes several keys: the header's kid names the signing one.
    const issuerKid = headerKid(parsed.issuerJwt);
    const issuerX5c = headerX5c(parsed.issuerJwt);
    const algorithm = extractAlgorithmFromVPToken(vpToken);

    // 2. Get HAIP policy from config strictly (KV > env > default) so transient KV failures
    // propagate and allow vpResponseRoute to release the reservation for retry.
    const configManager = createVCConfigManager(env);
    let haipVersion: Awaited<ReturnType<typeof configManager.getHaipPolicyVersionStrict>>;
    try {
      haipVersion = await configManager.getHaipPolicyVersionStrict();
    } catch (policyErr) {
      throw new VerifierInfrastructureError('Failed to load HAIP policy version', policyErr);
    }
    const policy = getHaipPolicy(haipVersion);
    const evaluator = new HaipPolicyEvaluator(policy);

    // 3. Check issuer trust using repository
    const adapter = await resolveAuthCorePersistenceAdapterFromEnv(
      env,
      `vc-vp-verifier:${options.tenantId}`,
      { tenantId: options.tenantId }
    );
    const trustedIssuerRepo = new TrustedIssuerRepository(adapter);
    const trustResult = await checkIssuerTrust(trustedIssuerRepo, issuerDid, options.tenantId);
    const issuerTrusted = trustResult.trusted;

    if (!issuerTrusted && policy.requireIssuerTrust) {
      // SECURITY: Do not expose DID value in error message to prevent enumeration
      errors.push('Issuer is not trusted');
    }

    // 4. Get issuer public key (prefer x5c leaf cert per HAIP 1.0 §5.1 / SD-JWT VC §3.5)
    let issuerPublicKey: CryptoKey | null = null;
    try {
      if (issuerX5c) {
        const alg =
          algorithm && ['ES256', 'ES384', 'ES512'].includes(algorithm) ? algorithm : 'ES256';
        const imported = await importX509(derBase64ToPem(issuerX5c[0]), alg);
        issuerPublicKey = imported instanceof CryptoKey ? imported : null;
        if (!issuerPublicKey) {
          errors.push('Failed to import issuer public key from x5c certificate');
        }
      } else {
        issuerPublicKey = await getIssuerPublicKey(env, issuerDid, trustResult.jwksUri, issuerKid);
      }
    } catch (e) {
      errors.push(`Failed to get issuer public key: ${e instanceof Error ? e.message : 'Unknown'}`);
    }

    // 5. Verify SD-JWT VC signature
    let signatureValid = false;
    let disclosedClaims: Record<string, unknown> = {};
    let holderBindingVerified = false;

    if (issuerPublicKey) {
      try {
        // The holder key the issuer bound the credential to (`cnf.jwk`): only with it is the
        // key binding JWT checked, and only then is the presenter shown to hold the credential.
        const holderKey = await importHolderKey(payload.cnf);
        const verifyResult = await verifySDJWTVC(vpToken, issuerPublicKey, holderKey, {
          issuer: issuerDid,
          vct,
          nonce: options.nonce,
          audience: options.audience,
        });

        signatureValid = verifyResult.verified;
        disclosedClaims = verifyResult.disclosedClaims;
        holderBindingVerified = verifyResult.holderBindingVerified;
      } catch (e) {
        errors.push(`Signature verification failed: ${e instanceof Error ? e.message : 'Unknown'}`);
      }
    }

    // 6. Check credential status. The credential's signed claim decides the list format
    // (`status.status_list` -> Token Status List, W3C `credentialStatus` -> Bitstring Status List);
    // there is no fallback between them.
    // SECURITY: Status List JWT signature is verified to prevent MITM attacks
    let statusValid = true;
    const statusInfo = extractStatusInfo(payload);
    const statusCheckedAt = Date.now();

    if (statusInfo) {
      // A credential that carries a status claim is rejected on any failure to obtain or validate
      // its status, whatever `requireStatusCheck` says: that policy only decides whether a
      // credential WITHOUT a status claim is acceptable.
      statusValid = false;
      if ('error' in statusInfo) {
        errors.push(`Status check failed: ${statusInfo.error}`);
      } else {
        try {
          // Create a key resolver that uses the issuer's JWKS or trusted issuer config
          // SECURITY: Status List issuer MUST match credential issuer to prevent cache poisoning
          const statusKeyResolver: StatusListKeyResolver = async (statusIssuer, kid) => {
            // CRITICAL: Reject status lists from different issuers
            // This prevents attackers from hosting their own status list that always returns "valid"
            if (statusIssuer !== issuerDid) {
              // SECURITY: Do not expose DID values in error message
              throw new Error(
                'Status List issuer mismatch: credential and status list have different issuers'
              );
            }
            // The credential's key when the list names no other one (an older credential and a list
            // signed after a rotation have different keys)
            if (
              issuerPublicKey &&
              (kid === undefined || kid === issuerKid || issuerX5c !== undefined)
            ) {
              return issuerPublicKey;
            }
            // Otherwise the issuer's key the list names (same issuer, so this is safe)
            return getIssuerPublicKey(env, statusIssuer, trustResult.jwksUri, kid);
          };

          const statusValue = await getCredentialStatusValue(statusInfo.uri, statusInfo.index, {
            cacheTtlMs: 5 * 60 * 1000, // 5 minute cache (never beyond the token's ttl / exp)
            verifySignature: true, // SECURITY: Always verify Status List JWT signature
            keyResolver: statusKeyResolver,
            format: statusInfo.format,
            expectedIssuer: issuerDid,
          });
          // Only status 0 is valid; 1 (invalid), 2 (suspended) and any other value are refused.
          statusValid = statusValue === 0;
          if (!statusValid) {
            errors.push(
              statusValue === TSL_STATUS_SUSPENDED || statusInfo.purpose === 'suspension'
                ? 'Credential has been suspended'
                : 'Credential has been revoked'
            );
          }
        } catch (e) {
          errors.push(`Status check failed: ${e instanceof Error ? e.message : 'Unknown'}`);
        }
      }
    } else if (policy.requireStatusCheck) {
      // HAIP requires status claim to be present
      errors.push('Status claim required but not present in credential');
      statusValid = false;
    }

    // 7. Check holder binding
    if (policy.requireHolderBinding && !holderBindingVerified) {
      if (kbJwt) {
        errors.push('Key Binding JWT verification failed');
      } else {
        errors.push('Key Binding JWT required but not present');
      }
    }

    // 7.5. Verify requested SD-JWT DCQL Claims Path Pointers (OpenID4VP 1.0 §7.1).
    // Always preserve array element positions (even with zero disclosures) so undisclosed
    // leading array markers do not shift subsequent elements into lower indices.
    if (options.requestedSdJwtClaimPaths && options.requestedSdJwtClaimPaths.length > 0) {
      const positionalClaims = processNestedDisclosures(
        payload as Record<string, unknown>,
        parsed.disclosures,
        { preserveArrayPositions: true }
      ).result;
      for (const path of options.requestedSdJwtClaimPaths) {
        if (!matchesDcqlClaimPath(positionalClaims, path)) {
          errors.push(`Missing requested SD-JWT claim path: ${JSON.stringify(path)}`);
        }
      }
      const hasIndexedPath = options.requestedSdJwtClaimPaths.some((p) =>
        p.some((seg) => typeof seg === 'number')
      );
      if (hasIndexedPath) {
        const syncedClaims: Record<string, unknown> = {};
        for (const key of Object.keys(disclosedClaims)) {
          const val = Object.prototype.hasOwnProperty.call(positionalClaims, key)
            ? positionalClaims[key]
            : disclosedClaims[key];
          Object.defineProperty(syncedClaims, key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        disclosedClaims = syncedClaims;
      }
    }

    // 7.6. Evaluate x5c certificate chain trust against configured anchors when required by
    // HAIP policy or when a DCQL trusted_authorities AKI filter is present, binding HTTPS
    // and did:web issuer identities to the leaf certificate's SAN DNS names before reporting trust.
    const needsSdJwtChainEval =
      policy.requireTrustChain ||
      (options.expectedAuthorityKeyIds !== undefined && options.expectedAuthorityKeyIds.length > 0);
    let sdJwtTrustChainVerified: boolean | undefined = policy.requireTrustChain ? false : undefined;
    let sdJwtValidatedAkis = new Set<string>();
    if (needsSdJwtChainEval && issuerX5c && issuerX5c.length > 0) {
      let x5cChainDer: Uint8Array[] | null = null;
      try {
        x5cChainDer = issuerX5c.map((b64) => base64ToBytes(b64));
      } catch {
        sdJwtTrustChainVerified = false;
      }
      if (x5cChainDer) {
        let anchors: PinnedTrustAnchors;
        try {
          anchors = await loadPinnedTrustAnchors(env, options.tenantId);
        } catch (anchorErr) {
          throw new VerifierInfrastructureError('Failed to load pinned trust anchors', anchorErr);
        }
        const x5cEval = await evaluateX5cCertChain(x5cChainDer, anchors, new Date(), {
          requireMdlEku: false,
        });
        let issuerHostMatches = true;
        if (
          x5cEval.trustChainVerified &&
          (issuerDid.startsWith('https://') || issuerDid.startsWith('did:web:'))
        ) {
          const issuerHost = extractIssuerHost(issuerDid);
          issuerHostMatches = issuerHost !== null && x5cEval.leafDnsNames?.has(issuerHost) === true;
        }
        if (x5cEval.trustChainVerified && !issuerHostMatches) {
          sdJwtTrustChainVerified = false;
          sdJwtValidatedAkis = new Set();
          errors.push('Issuer certificate does not match credential issuer host');
        } else {
          sdJwtTrustChainVerified = x5cEval.trustChainVerified;
          sdJwtValidatedAkis = x5cEval.validatedAuthorityKeyIds;
        }
      }
    }
    if (options.expectedAuthorityKeyIds && options.expectedAuthorityKeyIds.length > 0) {
      const allowedAkis = new Set(options.expectedAuthorityKeyIds);
      const akiMatched = Array.from(sdJwtValidatedAkis).some((aki) => allowedAkis.has(aki));
      if (!akiMatched) {
        errors.push(
          'Presentation certificate chain does not match requested trusted_authorities AKI'
        );
      }
    }

    // 8. Validate against HAIP policy (core checks affect `verified`; full-flow checks set `haipCompliant`)
    const corePolicyResult = evaluator.validateVerificationResult({
      algorithm,
      format: 'dc+sd-jwt',
      holderBindingVerified,
      issuerTrusted,
      statusValid,
      ...(sdJwtTrustChainVerified !== undefined
        ? { trustChainVerified: sdJwtTrustChainVerified }
        : {}),
    });

    if (!corePolicyResult.valid) {
      errors.push(...corePolicyResult.errors);
    }
    warnings.push(...corePolicyResult.warnings);

    const fullHaipResult =
      options.usedRequestObject !== undefined || options.clientIdScheme !== undefined
        ? evaluator.validateVerificationResult({
            algorithm,
            format: 'dc+sd-jwt',
            holderBindingVerified,
            issuerTrusted,
            statusValid,
            ...(sdJwtTrustChainVerified !== undefined
              ? { trustChainVerified: sdJwtTrustChainVerified }
              : {}),
            usedRequestObject: options.usedRequestObject,
            clientIdScheme: options.clientIdScheme,
          })
        : corePolicyResult;

    // 10. Build result
    const verified = signatureValid && errors.length === 0;

    return {
      verified,
      issuerDid,
      credentialType: vct,
      format: 'dc+sd-jwt',
      disclosedClaims,
      holderBindingVerified,
      issuerTrusted,
      statusValid,
      credentialExpiresAt:
        typeof payload.exp === 'number' ? Math.max(0, payload.exp * 1000) : undefined,
      statusCheckedAt,
      statusFreshUntil: statusInfo ? statusCheckedAt + 5 * 60 * 1000 : statusCheckedAt,
      errors,
      warnings,
      haipCompliant: fullHaipResult.haipCompliant && errors.length === 0,
    };
  } catch (error) {
    if (error instanceof VerifierInfrastructureError) {
      throw error;
    }
    log.error('VP token verification failed', {}, error as Error);
    // SECURITY: Do not expose internal error details in response
    return {
      verified: false,
      holderBindingVerified: false,
      issuerTrusted: false,
      statusValid: false,
      errors: ['Verification failed'],
      warnings,
      haipCompliant: false,
    };
  }
}

const HOLDER_CURVE_ALGORITHMS: Record<string, string> = {
  'P-256': 'ES256',
  'P-384': 'ES384',
  'P-521': 'ES512',
};

/**
 * Evaluate an OpenID4VP 1.0 §7.1 Claims Path Pointer (`string | number | null` segments)
 * against a disclosed JSON claims object.
 */
function matchesDcqlClaimPath(
  current: unknown,
  path: Array<string | number | null>,
  index = 0
): boolean {
  if (index === path.length) {
    return current !== undefined;
  }
  const segment = path[index];
  if (typeof segment === 'string') {
    if (
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return false;
    }
    return matchesDcqlClaimPath((current as Record<string, unknown>)[segment], path, index + 1);
  }
  if (typeof segment === 'number') {
    if (
      !Array.isArray(current) ||
      !Number.isSafeInteger(segment) ||
      segment < 0 ||
      segment >= current.length
    ) {
      return false;
    }
    return matchesDcqlClaimPath(current[segment], path, index + 1);
  }
  if (segment === null) {
    if (!Array.isArray(current) || current.length === 0) {
      return false;
    }
    return current.some((item) => matchesDcqlClaimPath(item, path, index + 1));
  }
  return false;
}

/**
 * The public EC holder key of `cnf.jwk`, or null when the credential binds none (or binds a key
 * that is not a public EC key on a supported curve).
 */
async function importHolderKey(cnf: unknown): Promise<CryptoKey | null> {
  const jwk = (cnf as { jwk?: Record<string, unknown> } | undefined)?.jwk;
  if (!jwk || jwk.kty !== 'EC' || 'd' in jwk) return null;
  const alg = HOLDER_CURVE_ALGORITHMS[String(jwk.crv)];
  if (!alg || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
  // The issuer may restrict the key (RFC 7517 section 4): only a signing key may bind.
  if (jwk.alg !== undefined && jwk.alg !== alg) return null;
  if (jwk.use !== undefined && jwk.use !== 'sig') return null;
  if (
    jwk.key_ops !== undefined &&
    !(Array.isArray(jwk.key_ops) && (jwk.key_ops as unknown[]).includes('verify'))
  ) {
    return null;
  }
  try {
    const key = await importJWK({ kty: 'EC', crv: jwk.crv as string, x: jwk.x, y: jwk.y }, alg);
    return key instanceof CryptoKey ? key : null;
  } catch {
    return null;
  }
}

/**
 * Extract the signing algorithm from a VP token (SD-JWT VC)
 */
function extractAlgorithmFromVPToken(vpToken: string): string {
  try {
    // SD-JWT VC format: header.payload.signature~disclosure1~...~kb-jwt
    const parts = vpToken.split('~');
    const issuerJwt = parts[0];
    const jwtParts = issuerJwt.split('.');

    if (jwtParts.length < 2) {
      return 'ES256'; // Default fallback
    }

    // Decode header (base64url) - use shared utility for proper padding handling
    const headerStr = decodeBase64Url(jwtParts[0]);
    const header = JSON.parse(headerStr) as { alg?: string };

    return header.alg || 'ES256';
  } catch {
    return 'ES256'; // Default fallback on parse error
  }
}

/**
 * Status info extracted from credential payload
 */
interface StatusInfo {
  format: 'w3c_bitstring_v1' | 'ietf_tsl_v1';
  uri: string;
  index: number;
  purpose: 'revocation' | 'suspension';
}

/**
 * Extract status information from credential payload
 *
 * Two claim formats, each bound to its own list format:
 * 1. IETF Status List (SD-JWT VC profile) - status.status_list -> Token Status List
 * 2. W3C VC Data Model 2.0 - credentialStatus (BitstringStatusListEntry) -> Bitstring Status List
 *
 * A claim that is present but unusable (or both claims at once) is an error, never "no status".
 */
function extractStatusInfo(
  payload: Record<string, unknown>
): StatusInfo | { error: string } | null {
  const hasStatus = payload.status !== undefined;
  const hasCredentialStatus = payload.credentialStatus !== undefined;
  if (!hasStatus && !hasCredentialStatus) return null;
  if (hasStatus && hasCredentialStatus) return { error: 'Ambiguous status claim' };

  if (hasStatus) {
    const statusList = (payload.status as { status_list?: { uri?: unknown; idx?: unknown } } | null)
      ?.status_list;
    if (
      typeof statusList?.uri === 'string' &&
      statusList.uri.length > 0 &&
      Number.isInteger(statusList.idx) &&
      (statusList.idx as number) >= 0
    ) {
      return {
        format: 'ietf_tsl_v1',
        uri: statusList.uri,
        index: statusList.idx as number,
        purpose: 'revocation',
      };
    }
    return { error: 'Malformed status claim' };
  }

  const credentialStatus = payload.credentialStatus as {
    type?: string;
    statusPurpose?: string;
    statusListIndex?: number;
    statusListCredential?: string;
  } | null;
  if (
    credentialStatus?.type === 'BitstringStatusListEntry' &&
    typeof credentialStatus.statusListCredential === 'string' &&
    credentialStatus.statusListCredential &&
    typeof credentialStatus.statusListIndex === 'number'
  ) {
    return {
      format: 'w3c_bitstring_v1',
      uri: credentialStatus.statusListCredential,
      index: credentialStatus.statusListIndex,
      purpose: credentialStatus.statusPurpose === 'suspension' ? 'suspension' : 'revocation',
    };
  }
  return { error: 'Malformed credentialStatus claim' };
}

function parseConfiguredMdocAnchors(
  raw: string | undefined | null
): ReturnType<typeof parseCertificate>[] {
  if (!raw || raw.trim().length === 0) return [];
  const trimmed = raw.trim();
  const candidates: string[] = [];

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim().length > 0) {
            candidates.push(item.trim());
          }
        }
      }
    } catch {
      // Fall through to PEM / raw base64 parsing
    }
  }

  if (candidates.length === 0) {
    const pemMatches = trimmed.match(
      /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu
    );
    if (pemMatches && pemMatches.length > 0) {
      candidates.push(...pemMatches);
    } else {
      candidates.push(trimmed);
    }
  }

  const anchors: ReturnType<typeof parseCertificate>[] = [];
  for (const candidate of candidates) {
    const b64 = candidate.replace(/-----(BEGIN|END) CERTIFICATE-----/gu, '').replace(/\s+/gu, '');
    if (!b64) continue;
    try {
      anchors.push(parseCertificate(base64ToBytes(b64), { profile: 'mdoc' }));
    } catch {
      // Ignore malformed optional anchor entry
    }
  }
  return anchors;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** ISO/IEC 18013-5 Table B.3 mDL Document Signer Extended Key Usage OID. */
const OID_MDL_DOCUMENT_SIGNER_EKU = '1.0.18013.5.1.2';

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseTrustedCaFingerprints(raw: string | undefined): Set<string> | null {
  if (!raw || raw.trim().length === 0) return null;
  const set = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = part.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/u.test(clean)) set.add(clean);
  }
  return set;
}

function extractIssuerHost(issuer: string): string | null {
  if (issuer.startsWith('did:web:')) {
    const rest = issuer.slice('did:web:'.length);
    const hostSegment = rest.split(':')[0];
    if (!hostSegment) return null;
    try {
      const decoded = decodeURIComponent(hostSegment);
      const url = new URL(`https://${decoded}`);
      return url.hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  if (issuer.startsWith('https://')) {
    try {
      const url = new URL(issuer);
      return url.protocol === 'https:' ? url.hostname.toLowerCase() : null;
    } catch {
      return null;
    }
  }
  return null;
}

class VerifierInfrastructureError extends Error {
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'VerifierInfrastructureError';
    this.cause = cause;
  }
}

interface PinnedTrustAnchors {
  pinnedAnchorCerts: Array<{
    cert: ReturnType<typeof parseCertificate>;
    fingerprint: string;
  }>;
  localCaFingerprints: Set<string> | null;
}

interface X5cChainEval {
  trusted: boolean;
  trustChainVerified: boolean;
  anchorFingerprints: Set<string>;
  validatedAuthorityKeyIds: Set<string>;
  leafIssuerName?: Uint8Array;
  leafHosts?: Set<string>;
  leafDnsNames?: Set<string>;
}

async function loadPinnedTrustAnchors(env: Env, tenantId: string): Promise<PinnedTrustAnchors> {
  // Load pinned X.509 trust anchors from persisted configuration sources:
  // tenant KV (`vc:mdoc:trust_anchors:<tenantId>`), global KV (`vc:mdoc:trust_anchors`),
  // env `VC_MDOC_TRUST_ANCHORS`, and optional local issuing CA (`VC_ISSUING_CA_CERTIFICATE`)
  // gated by `VC_X5C_ISSUING_CA_SHA256` during rollover.
  const pinnedAnchorCerts: PinnedTrustAnchors['pinnedAnchorCerts'] = [];
  const addAnchors = async (certs: ReturnType<typeof parseCertificate>[]): Promise<void> => {
    for (const cert of certs) {
      pinnedAnchorCerts.push({ cert, fingerprint: await sha256Hex(cert.der) });
    }
  };
  if (env.AUTHRIM_CONFIG) {
    const tenantAnchors = await env.AUTHRIM_CONFIG.get(`vc:mdoc:trust_anchors:${tenantId}`);
    await addAnchors(parseConfiguredMdocAnchors(tenantAnchors));
    const globalAnchors = await env.AUTHRIM_CONFIG.get('vc:mdoc:trust_anchors');
    await addAnchors(parseConfiguredMdocAnchors(globalAnchors));
  }
  await addAnchors(parseConfiguredMdocAnchors(env.VC_MDOC_TRUST_ANCHORS));

  const localCaFingerprints = parseTrustedCaFingerprints(env.VC_X5C_ISSUING_CA_SHA256);
  if (localCaFingerprints) {
    for (const localCa of parseConfiguredMdocAnchors(env.VC_ISSUING_CA_CERTIFICATE)) {
      const fp = await sha256Hex(localCa.der);
      if (localCaFingerprints.has(fp)) {
        pinnedAnchorCerts.push({ cert: localCa, fingerprint: fp });
      }
    }
  }
  return { pinnedAnchorCerts, localCaFingerprints };
}

async function evaluateX5cCertChain(
  chainDer: Uint8Array[],
  anchors: PinnedTrustAnchors,
  now: Date,
  options: { requireMdlEku: boolean }
): Promise<X5cChainEval> {
  const empty: X5cChainEval = {
    trusted: false,
    trustChainVerified: false,
    anchorFingerprints: new Set(),
    validatedAuthorityKeyIds: new Set(),
  };
  if (chainDer.length === 0) return empty;
  try {
    const leaf = parseCertificate(chainDer[0], { profile: 'mdoc' });
    // Leaf signer must be an end-entity signing certificate.
    if (leaf.isCA || !leaf.digitalSignature) {
      return empty;
    }
    // For ISO 18013-5 mdoc, when EKU is present it must authorize mDL Document Signing.
    if (
      options.requireMdlEku &&
      leaf.hasExtendedKeyUsage &&
      !leaf.extendedKeyUsageOids?.includes(OID_MDL_DOCUMENT_SIGNER_EKU)
    ) {
      return empty;
    }
    if (now < leaf.notBefore || now > leaf.notAfter) {
      return empty;
    }

    const leafDnsNames = new Set<string>(leaf.dnsNames.map((d) => d.toLowerCase()));
    const leafHosts = new Set<string>([
      ...leafDnsNames,
      ...leaf.subjectCommonNames.map((cn) => cn.toLowerCase()),
    ]);
    const matchedAnchors = new Set<string>();

    const checkAnchorsAt = async (
      certAtK: ReturnType<typeof parseCertificate>,
      k: number,
      nonSelfIssuedIntermediatesBelowAnchor: number
    ): Promise<boolean> => {
      let matchedAtThisDepth = false;
      for (const { cert: anchor, fingerprint } of anchors.pinnedAnchorCerts) {
        if (now < anchor.notBefore || now > anchor.notAfter) continue;
        if (bytesEqual(certAtK.der, anchor.der)) {
          matchedAnchors.add(fingerprint);
          matchedAtThisDepth = true;
          continue;
        }
        if (
          anchor.isCA &&
          anchor.keyCertSign &&
          bytesEqual(certAtK.issuerName, anchor.subjectName) &&
          (anchor.pathLength === undefined ||
            nonSelfIssuedIntermediatesBelowAnchor <= anchor.pathLength) &&
          (await verifyCertificateSignature(certAtK, anchor.publicPoint))
        ) {
          matchedAnchors.add(fingerprint);
          matchedAtThisDepth = true;
        }
      }
      // Local CA rollover support: if `VC_X5C_ISSUING_CA_SHA256` pins a CA cert in the chain
      // (`k >= 1`), trust that pinned CA fingerprint.
      if (anchors.localCaFingerprints && k >= 1 && certAtK.isCA && certAtK.keyCertSign) {
        const caFp = await sha256Hex(certAtK.der);
        if (anchors.localCaFingerprints.has(caFp)) {
          matchedAnchors.add(caFp);
          matchedAtThisDepth = true;
        }
      }
      return matchedAtThisDepth;
    };

    // Validate incrementally from leaf upwards so an already-matched pinned anchor is not
    // invalidated by an expired or unsupported certificate higher up in the supplied chain.
    // Per RFC 5280 §4.2.1.9 / §6.1.4(l), pathLenConstraint counts only non-self-issued
    // intermediate CA certificates below the constraining CA.
    const verifiedPathCerts: Array<ReturnType<typeof parseCertificate>> = [leaf];
    let matchedDepth = 0;
    let nonSelfIssuedIntermediateCount = 0;
    if (await checkAnchorsAt(leaf, 0, 0)) matchedDepth = 1;
    let prevCert = leaf;
    for (let k = 1; k < chainDer.length; k++) {
      let certAtK: ReturnType<typeof parseCertificate>;
      try {
        certAtK = parseCertificate(chainDer[k], { profile: 'mdoc' });
      } catch {
        break;
      }
      if (now < certAtK.notBefore || now > certAtK.notAfter) break;
      if (!certAtK.isCA || !certAtK.keyCertSign) break;
      if (!bytesEqual(prevCert.issuerName, certAtK.subjectName)) break;
      if (certAtK.pathLength !== undefined && nonSelfIssuedIntermediateCount > certAtK.pathLength) {
        break;
      }
      if (!(await verifyCertificateSignature(prevCert, certAtK.publicPoint))) break;
      verifiedPathCerts.push(certAtK);
      if (!bytesEqual(certAtK.subjectName, certAtK.issuerName)) {
        nonSelfIssuedIntermediateCount += 1;
      }
      if (await checkAnchorsAt(certAtK, k, nonSelfIssuedIntermediateCount)) {
        matchedDepth = verifiedPathCerts.length;
      }
      prevCert = certAtK;
    }

    if (matchedAnchors.size > 0) {
      const validatedAuthorityKeyIds = new Set<string>();
      for (let i = 0; i < matchedDepth; i++) {
        const aki = verifiedPathCerts[i].authorityKeyIdentifier;
        if (aki) validatedAuthorityKeyIds.add(bytesToBase64Url(aki));
      }
      return {
        trusted: true,
        trustChainVerified: true,
        anchorFingerprints: matchedAnchors,
        validatedAuthorityKeyIds,
        leafIssuerName: leaf.issuerName,
        leafHosts,
        leafDnsNames,
      };
    }

    // Never trust unanchored certificates on CN/DNS name match alone.
    return empty;
  } catch {
    return empty;
  }
}

/**
 * Verify an ISO/IEC 18013-5 mso_mdoc DeviceResponse presentation.
 */
async function verifyMdocPresentation(
  env: Env,
  vpToken: string,
  options: VPVerifyOptions
): Promise<VPVerificationResult> {
  // Strict HAIP policy lookup so transient KV failures propagate and release the reservation for retry.
  const configManager = createVCConfigManager(env);
  const haipVersion = await configManager.getHaipPolicyVersionStrict();
  const policy = getHaipPolicy(haipVersion);
  const evaluator = new HaipPolicyEvaluator(policy);

  const anchors = await loadPinnedTrustAnchors(env, options.tenantId);
  const { localCaFingerprints } = anchors;
  const now = new Date();
  const evaluateMdocChain = (chainDer: Uint8Array[]): Promise<X5cChainEval> =>
    evaluateX5cCertChain(chainDer, anchors, now, { requireMdlEku: true });

  let issuerTrusted = false;
  let trustChainVerified = false;
  let verifiedCredentialAnchorFingerprints = new Set<string>();
  let verifiedCredentialAuthorityKeyIds = new Set<string>();
  let verifiedCredentialLeafIssuerName: Uint8Array | undefined;
  let verifiedCredentialLeafHosts: Set<string> | undefined;

  const verifyRotatedListSignerChain = async (chainDer: Uint8Array[]): Promise<boolean> => {
    // Bind rotated status/identifier list signers to the same verified issuer:
    // - For local issuing CAs (`VC_X5C_ISSUING_CA_SHA256`), always require matching issuer host
    //   even when the CA has not rotated, because multiple tenant hosts share one issuing CA.
    // - For external IACAs, require matching issuing CA subject and a shared pinned anchor.
    if (verifiedCredentialAnchorFingerprints.size === 0 || !verifiedCredentialLeafIssuerName) {
      return false;
    }
    const res = await evaluateX5cCertChain(chainDer, anchors, now, { requireMdlEku: false });
    if (
      !res.trusted ||
      !res.trustChainVerified ||
      res.anchorFingerprints.size === 0 ||
      !res.leafIssuerName
    ) {
      return false;
    }
    const credHasLocal =
      localCaFingerprints !== null &&
      [...verifiedCredentialAnchorFingerprints].some((fp) => localCaFingerprints.has(fp));
    const listHasLocal =
      localCaFingerprints !== null &&
      [...res.anchorFingerprints].some((fp) => localCaFingerprints.has(fp));
    if (credHasLocal || listHasLocal) {
      if (!credHasLocal || !listHasLocal || !verifiedCredentialLeafHosts || !res.leafHosts) {
        return false;
      }
      for (const host of verifiedCredentialLeafHosts) {
        if (res.leafHosts.has(host)) return true;
      }
      return false;
    }
    if (bytesEqual(res.leafIssuerName, verifiedCredentialLeafIssuerName)) {
      for (const fp of res.anchorFingerprints) {
        if (verifiedCredentialAnchorFingerprints.has(fp)) return true;
      }
    }
    return false;
  };

  const mdocResult = await verifyMdocDeviceResponse(vpToken, {
    expectedDocType: options.expectedDocType,
    handover: {
      clientId: options.audience,
      nonce: options.nonce,
      jwkThumbprintBytes: options.jwkThumbprintBytes ?? null,
      responseUri: options.responseUri ?? '',
    },
    now,
    verifyIssuerChain: async (chainDer) => {
      const chainRes = await evaluateMdocChain(chainDer);
      issuerTrusted = chainRes.trusted;
      trustChainVerified = chainRes.trustChainVerified;
      verifiedCredentialAnchorFingerprints = chainRes.anchorFingerprints;
      verifiedCredentialAuthorityKeyIds = chainRes.validatedAuthorityKeyIds;
      verifiedCredentialLeafIssuerName = chainRes.leafIssuerName;
      verifiedCredentialLeafHosts = chainRes.leafHosts;
      if (policy.requireTrustChain && !trustChainVerified) return false;
      return policy.requireIssuerTrust ? issuerTrusted : true;
    },
  });

  if (!mdocResult.valid || !mdocResult.document) {
    return {
      verified: false,
      holderBindingVerified: false,
      issuerTrusted,
      statusValid: false,
      errors: [mdocResult.error ?? 'Failed to verify mso_mdoc DeviceResponse'],
      warnings: [],
      haipCompliant: false,
    };
  }

  const doc = mdocResult.document;
  let statusValid = true;
  const errors: string[] = [];

  if (!issuerTrusted && policy.requireIssuerTrust) {
    errors.push('Issuer is not trusted');
  }

  // Verify requested DCQL trusted_authorities AKI filter against the cryptographically verified chain only
  if (options.expectedAuthorityKeyIds && options.expectedAuthorityKeyIds.length > 0) {
    const allowedAkis = new Set(options.expectedAuthorityKeyIds);
    const akiMatched = [...verifiedCredentialAuthorityKeyIds].some((aki) => allowedAkis.has(aki));
    if (!akiMatched) {
      errors.push(
        'Presentation certificate chain does not match requested trusted_authorities AKI'
      );
    }
  }

  // 2. Verify DCQL-requested claims (including claim_sets alternatives) against doc.namespaces
  //    and record only the claims that satisfied the matched paths/values.
  let reportedClaims: Record<string, unknown> = doc.claims;
  if (options.requestedMdocClaims && options.requestedMdocClaims.length > 0) {
    const checkClaim = (req: {
      namespace: string;
      elementIdentifier: string;
      values?: unknown[];
    }): boolean => {
      if (!Object.prototype.hasOwnProperty.call(doc.namespaces, req.namespace)) return false;
      const nsMap = doc.namespaces[req.namespace];
      if (!nsMap || !Object.prototype.hasOwnProperty.call(nsMap, req.elementIdentifier)) {
        return false;
      }
      const actual = nsMap[req.elementIdentifier];
      if (actual === undefined) {
        return false;
      }
      if (req.values && req.values.length > 0) {
        if (!req.values.some((v) => v === actual)) return false;
      }
      return true;
    };

    const elementNamespaces = new Map<string, Set<string>>();
    for (const req of options.requestedMdocClaims) {
      let nsSet = elementNamespaces.get(req.elementIdentifier);
      if (!nsSet) {
        nsSet = new Set<string>();
        elementNamespaces.set(req.elementIdentifier, nsSet);
      }
      nsSet.add(req.namespace);
    }
    const claimKey = (req: { namespace: string; elementIdentifier: string }): string =>
      (elementNamespaces.get(req.elementIdentifier)?.size ?? 0) > 1
        ? `${req.namespace}.${req.elementIdentifier}`
        : req.elementIdentifier;

    const satisfiedClaims: Record<string, unknown> = {};
    const setOwnClaim = (key: string, value: unknown): void => {
      Object.defineProperty(satisfiedClaims, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };
    if (options.requestedMdocClaimSets && options.requestedMdocClaimSets.length > 0) {
      const byId = new Map<
        string,
        { id?: string; namespace: string; elementIdentifier: string; values?: unknown[] }
      >();
      for (const req of options.requestedMdocClaims) {
        if (req.id) byId.set(req.id, req);
      }
      const matchedSet = options.requestedMdocClaimSets.find((setIds) => {
        if (setIds.length === 0) return false;
        return setIds.every((id) => {
          const req = byId.get(id);
          return req ? checkClaim(req) : false;
        });
      });
      if (!matchedSet) {
        errors.push('Presentation does not satisfy any requested DCQL claim_set');
      } else {
        for (const id of matchedSet) {
          const req = byId.get(id);
          if (req) {
            setOwnClaim(claimKey(req), doc.namespaces[req.namespace]?.[req.elementIdentifier]);
          }
        }
      }
    } else {
      for (const req of options.requestedMdocClaims) {
        if (!checkClaim(req)) {
          errors.push(
            `Missing or mismatched requested mdoc claim: ${req.namespace}.${req.elementIdentifier}`
          );
        } else {
          setOwnClaim(claimKey(req), doc.namespaces[req.namespace]?.[req.elementIdentifier]);
        }
      }
    }
    reportedClaims = satisfiedClaims;
  }

  if (doc.statusList) {
    const cwtResult = await fetchAndVerifyCwtStatusList(
      doc.statusList.uri,
      doc.statusList.idx,
      doc.x5chainDer[0],
      now,
      verifyRotatedListSignerChain
    );
    if (!cwtResult.valid) {
      statusValid = false;
      errors.push(`Status list verification failed: ${cwtResult.error ?? 'unknown error'}`);
    } else if (cwtResult.status !== 0) {
      statusValid = false;
      errors.push(
        cwtResult.status === TSL_STATUS_SUSPENDED
          ? 'Credential is suspended'
          : 'Credential is revoked'
      );
    }
  } else if (doc.identifierList) {
    const idListResult = await fetchAndVerifyCwtIdentifierList(
      doc.identifierList.uri,
      doc.identifierList.id,
      doc.x5chainDer[0],
      now,
      verifyRotatedListSignerChain
    );
    if (!idListResult.valid) {
      statusValid = false;
      errors.push(`Identifier list verification failed: ${idListResult.error ?? 'unknown error'}`);
    } else if (idListResult.revoked) {
      statusValid = false;
      errors.push('Credential is revoked (identifier list)');
    }
  } else if (policy.requireStatusCheck) {
    statusValid = false;
    errors.push('Status check required by HAIP policy but credential has no status claim');
  }

  // Core credential policy checks (affect `verified`)
  const corePolicyResult = evaluator.validateVerificationResult({
    algorithm: 'ES256',
    format: 'mso_mdoc',
    holderBindingVerified: true,
    issuerTrusted,
    statusValid,
    trustChainVerified,
  });
  if (!corePolicyResult.valid) {
    for (const err of corePolicyResult.errors) {
      if (!errors.includes(err)) errors.push(err);
    }
  }

  // Full HAIP flow compliance (also checks signed request object and client_id_scheme)
  const fullHaipResult = evaluator.validateVerificationResult({
    algorithm: 'ES256',
    format: 'mso_mdoc',
    holderBindingVerified: true,
    issuerTrusted,
    statusValid,
    trustChainVerified,
    ...(options.usedRequestObject !== undefined
      ? { usedRequestObject: options.usedRequestObject }
      : {}),
    ...(options.clientIdScheme !== undefined ? { clientIdScheme: options.clientIdScheme } : {}),
  });

  return {
    verified: statusValid && errors.length === 0,
    holderBindingVerified: true,
    issuerTrusted,
    statusValid,
    format: 'mso_mdoc',
    disclosedClaims: reportedClaims,
    errors,
    warnings: fullHaipResult.warnings,
    haipCompliant: fullHaipResult.haipCompliant && errors.length === 0,
  };
}
