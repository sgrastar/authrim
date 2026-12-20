/**
 * VP Response Route
 *
 * Receives the VP token from the wallet via direct_post.
 * Verifies the VP and extracts claims.
 *
 * Uses region-aware sharding for Durable Object routing:
 * - Request ID format: g{gen}:{region}:{shard}:vp_{uuid}
 * - Self-routing: shard info embedded in ID, no external lookup needed
 * - Region-aware DO placement with locationHint
 */

import { isConfiguredShard } from '../../utils/configured-shard';
import type { Context } from 'hono';
import type { Env, VPRequestState } from '../../types';
import {
  createErrorResponse,
  AR_ERROR_CODES,
  getLogger,
  getTenantIdFromContext,
  base64UrlToBytes,
} from '@authrim/ar-lib-core';
import { calculateJwkThumbprint, type JWK } from 'jose';
import { verifyVPToken } from '../services/vp-verifier';
import { getVPRequestStoreById } from '../../utils/vp-request-sharding';
import { sha256Base64url } from '../../utils/crypto';
import { decryptHaipLoginResponse } from '../haip-login/haip-login-protocol';

interface VPResponseRequest {
  /** VP token (SD-JWT VC string or OID4VP 1.0 DCQL object mapping query ID to token(s)) */
  vp_token?: unknown;

  /** Encrypted JWE response for direct_post.jwt */
  response?: string;

  /** State parameter (echoed from authorization request) */
  state?: string;

  /** Presentation submission */
  presentation_submission?: object;
}

/** Extract a single SD-JWT VC string from either a string vp_token or an OID4VP 1.0 DCQL map. */
function extractSingleVpTokenString(
  rawVpToken: unknown,
  dcqlQuery?: VPRequestState['dcqlQuery']
): string | null {
  if (typeof rawVpToken === 'string') {
    const trimmed = rawVpToken.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (rawVpToken && typeof rawVpToken === 'object' && !Array.isArray(rawVpToken)) {
    const map = rawVpToken as Record<string, unknown>;
    const expectedId = (dcqlQuery as { credentials?: Array<{ id?: string }> } | undefined)
      ?.credentials?.[0]?.id;
    const entry = expectedId !== undefined ? map[expectedId] : Object.values(map)[0];
    if (typeof entry === 'string' && entry.trim().length > 0) return entry.trim();
    if (Array.isArray(entry) && entry.length === 1 && typeof entry[0] === 'string') {
      const trimmed = entry[0].trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

/** Extract requested (namespace, elementIdentifier) claims and optional claim_sets from an mso_mdoc DCQL query. */
function extractRequestedMdocClaims(dcqlQuery?: VPRequestState['dcqlQuery']):
  | {
      claims: Array<{
        id?: string;
        namespace: string;
        elementIdentifier: string;
        values?: unknown[];
      }>;
      claimSets?: string[][];
    }
  | undefined {
  if (!dcqlQuery || typeof dcqlQuery !== 'object') return undefined;
  const creds = (dcqlQuery as { credentials?: unknown[] }).credentials;
  if (!Array.isArray(creds)) return undefined;
  for (const cred of creds) {
    if (!cred || typeof cred !== 'object') continue;
    const obj = cred as { format?: unknown; claims?: unknown; claim_sets?: unknown };
    if (obj.format !== 'mso_mdoc') continue;
    if (!Array.isArray(obj.claims)) return undefined;
    const claims: Array<{
      id?: string;
      namespace: string;
      elementIdentifier: string;
      values?: unknown[];
    }> = [];
    for (const claim of obj.claims) {
      if (!claim || typeof claim !== 'object') continue;
      const cObj = claim as { id?: unknown; path?: unknown; values?: unknown };
      if (
        Array.isArray(cObj.path) &&
        cObj.path.length === 2 &&
        typeof cObj.path[0] === 'string' &&
        typeof cObj.path[1] === 'string'
      ) {
        claims.push({
          ...(typeof cObj.id === 'string' ? { id: cObj.id } : {}),
          namespace: cObj.path[0],
          elementIdentifier: cObj.path[1],
          ...(Array.isArray(cObj.values) ? { values: cObj.values } : {}),
        });
      }
    }
    const claimSets = Array.isArray(obj.claim_sets)
      ? (obj.claim_sets as unknown[]).filter(
          (set): set is string[] =>
            Array.isArray(set) && set.every((item) => typeof item === 'string')
        )
      : undefined;
    return {
      claims,
      ...(claimSets && claimSets.length > 0 ? { claimSets } : {}),
    };
  }
  return undefined;
}

/** Extract expected VCT values from the request's DCQL query, if any. */
function extractExpectedVcts(dcqlQuery?: VPRequestState['dcqlQuery']): string[] | undefined {
  const vcts = (
    dcqlQuery as { credentials?: Array<{ meta?: { vct_values?: unknown } }> } | undefined
  )?.credentials?.[0]?.meta?.vct_values;
  if (!Array.isArray(vcts)) return undefined;
  const strings = vcts.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return strings.length > 0 ? strings : undefined;
}

/** Extract expected ISO/IEC 18013-5 doctype from the request's DCQL query, if any. */
function extractExpectedDocType(dcqlQuery?: VPRequestState['dcqlQuery']): string | undefined {
  const doctype = (
    dcqlQuery as { credentials?: Array<{ meta?: { doctype_value?: unknown } }> } | undefined
  )?.credentials?.[0]?.meta?.doctype_value;
  return typeof doctype === 'string' && doctype.length > 0 ? doctype : undefined;
}

async function computeEncryptionKeyThumbprintBytes(privateJwk?: JWK): Promise<Uint8Array | null> {
  if (!privateJwk) return null;
  try {
    const thumbprint = await calculateJwkThumbprint(privateJwk, 'sha256');
    return base64UrlToBytes(thumbprint);
  } catch {
    return null;
  }
}

/**
 * POST /vp/response
 *
 * Receives the VP token from the wallet.
 * Verifies the SD-JWT VC and Key Binding JWT.
 */
export async function vpResponseRoute(c: Context<{ Bindings: Env }>): Promise<Response> {
  const log = getLogger(c).module('VC-VERIFIER');
  let reservation:
    | { stub: DurableObjectStub; id: string; tenantId: string; reservationId: string }
    | undefined;
  try {
    // Parse form data or JSON
    let body: VPResponseRequest;
    const contentType = c.req.header('Content-Type') || '';

    if (contentType.includes('application/x-www-form-urlencoded')) {
      const formData = await c.req.parseBody();

      // SECURITY: Safely parse presentation_submission JSON
      let presentationSubmission: object | undefined;
      if (formData['presentation_submission']) {
        try {
          presentationSubmission = JSON.parse(
            formData['presentation_submission'] as string
          ) as object;
        } catch {
          return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
        }
      }

      let parsedVpToken: unknown = formData['vp_token'];
      if (typeof parsedVpToken === 'string' && parsedVpToken.trim().startsWith('{')) {
        try {
          parsedVpToken = JSON.parse(parsedVpToken);
        } catch {
          // Keep raw string if not valid JSON
        }
      }

      body = {
        vp_token: parsedVpToken,
        response: typeof formData['response'] === 'string' ? formData['response'] : undefined,
        state: typeof formData['state'] === 'string' ? formData['state'] : undefined,
        presentation_submission: presentationSubmission,
      };
    } else {
      body = await c.req.json<VPResponseRequest>();
    }

    const isEncryptedResponse =
      typeof body.response === 'string' && body.response.trim().length > 0;
    const pathRequestId = typeof c.req.param === 'function' ? c.req.param('id') : undefined;

    if (!isEncryptedResponse) {
      // Validate vp_token (non-empty string or non-empty DCQL map)
      if (extractSingleVpTokenString(body.vp_token) === null) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
          variables: { field: 'vp_token' },
        });
      }
    }

    // Look up the VP request by path :id (direct_post.jwt) or state (direct_post)
    const requestId = isEncryptedResponse ? pathRequestId : body.state;
    if (!requestId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'state' },
      });
    }

    // Get the DO stub using region-aware sharding (self-routing from ID)
    const tenantId = getTenantIdFromContext(c);
    const { stub, resolution } = getVPRequestStoreById(c.env, requestId, tenantId);
    if (!(await isConfiguredShard(c.env, tenantId, resolution))) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const fingerprintSource = isEncryptedResponse
      ? (body.response ?? '')
      : typeof body.vp_token === 'string'
        ? body.vp_token
        : JSON.stringify(body.vp_token);
    const reserveResponse = await stub.fetch(
      new Request('https://internal/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: requestId,
          tenantId,
          responseFingerprint: await sha256Base64url(fingerprintSource),
          now: Date.now(),
        }),
      })
    );
    const reserveResult = reserveResponse.ok
      ? ((await reserveResponse.json()) as {
          reserved: boolean;
          reservationId?: string;
          request?: VPRequestState;
        })
      : null;
    if (!reserveResult?.reserved || !reserveResult.reservationId || !reserveResult.request) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
    const vpRequest = reserveResult.request;
    reservation = { stub, id: requestId, tenantId, reservationId: reserveResult.reservationId };

    let rawVpToken: unknown = body.vp_token;
    if (vpRequest.responseMode === 'direct_post.jwt') {
      if (!isEncryptedResponse || !vpRequest.encryptionPrivateJwk || !vpRequest.encryptionKeyId) {
        await stub.fetch(
          new Request('https://internal/fail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: requestId,
              tenantId,
              reservationId: reservation.reservationId,
              errorCode: 'invalid_response',
              errorDescription: 'Encrypted response is required for direct_post.jwt',
            }),
          })
        );
        reservation = undefined;
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
      try {
        rawVpToken = await decryptHaipLoginResponse(
          body.response,
          JSON.stringify(vpRequest.encryptionPrivateJwk),
          { state: vpRequest.id, encryptionKid: vpRequest.encryptionKeyId }
        );
      } catch (err) {
        await stub.fetch(
          new Request('https://internal/fail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: requestId,
              tenantId,
              reservationId: reservation.reservationId,
              errorCode: 'invalid_response',
              errorDescription: err instanceof Error ? err.message : 'Decryption failed',
            }),
          })
        );
        reservation = undefined;
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
      }
    }

    const vpTokenString = extractSingleVpTokenString(rawVpToken, vpRequest.dcqlQuery);
    if (!vpTokenString) {
      await stub.fetch(
        new Request('https://internal/fail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            errorCode: 'invalid_vp_token',
            errorDescription: 'VP token missing or unsupported format',
          }),
        })
      );
      reservation = undefined;
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }

    // Verify the VP token
    const expectedDocType = extractExpectedDocType(vpRequest.dcqlQuery);
    const requestedMdocClaims = expectedDocType
      ? extractRequestedMdocClaims(vpRequest.dcqlQuery)
      : undefined;
    const jwkThumbprintBytes = expectedDocType
      ? await computeEncryptionKeyThumbprintBytes(vpRequest.encryptionPrivateJwk as JWK | undefined)
      : null;
    const verificationResult = await verifyVPToken(c.env, vpTokenString, {
      nonce: vpRequest.nonce,
      audience: vpRequest.clientId,
      tenantId: vpRequest.tenantId,
      expectedVcts: extractExpectedVcts(vpRequest.dcqlQuery),
      ...(expectedDocType
        ? {
            expectedDocType,
            responseUri: vpRequest.responseUri,
            jwkThumbprintBytes,
            ...(requestedMdocClaims
              ? {
                  requestedMdocClaims: requestedMdocClaims.claims,
                  ...(requestedMdocClaims.claimSets
                    ? { requestedMdocClaimSets: requestedMdocClaims.claimSets }
                    : {}),
                }
              : {}),
          }
        : {}),
    });

    // Update the request with the result
    if (verificationResult.verified) {
      const completeResponse = await stub.fetch(
        new Request('https://internal/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            verifiedClaimNames: Object.keys(verificationResult.disclosedClaims ?? {}),
          }),
        })
      );
      const completed = completeResponse.ok
        ? ((await completeResponse.json()) as { completed?: boolean }).completed
        : false;
      if (!completed) throw new Error('vp_response_completion_failed');
      reservation = undefined;

      if (vpRequest.responseMode === 'direct_post.jwt') {
        const redirectOrigin = new URL(vpRequest.responseUri).origin;
        return c.json({
          redirect_uri: `${redirectOrigin}/vp/complete?request_id=${encodeURIComponent(requestId)}`,
        });
      }

      return c.json({
        success: true,
        request_id: requestId,
        verified_claim_names: Object.keys(verificationResult.disclosedClaims ?? {}),
        haip_compliant: verificationResult.haipCompliant,
      });
    } else {
      const failResponse = await stub.fetch(
        new Request('https://internal/fail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: requestId,
            tenantId,
            reservationId: reservation.reservationId,
            errorCode: 'verification_failed',
            errorDescription: verificationResult.errors.join('; '),
          }),
        })
      );
      const failed = failResponse.ok
        ? ((await failResponse.json()) as { failed?: boolean }).failed
        : false;
      if (!failed) throw new Error('vp_response_failure_transition_failed');
      reservation = undefined;

      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE);
    }
  } catch (error) {
    if (reservation) {
      await reservation.stub
        .fetch(
          new Request('https://internal/release', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: reservation.id,
              tenantId: reservation.tenantId,
              reservationId: reservation.reservationId,
            }),
          })
        )
        .catch(() => undefined);
    }
    log.error('VP response processing failed', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
